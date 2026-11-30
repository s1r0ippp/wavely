use crate::dsp::{DspSource, Settings as DspSettings};
use crate::streaming::{StreamSource, StreamTelemetry};
use crate::tempo::{validate_rate, TempoSource};
use rodio::{Decoder, OutputStream, OutputStreamBuilder, Sink, Source};
use serde::Serialize;
use std::fs::File;
use std::io::BufReader;
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use std::sync::mpsc::{self, Sender};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

const REQUEST_TIMEOUT: Duration = Duration::from_secs(5);

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlaybackStatus {
    pub token: u64,
    pub playing: bool,
    pub paused: bool,
    pub ended: bool,
    pub buffering: bool,
    pub error: Option<String>,
    pub position: f64,
    pub duration: Option<f64>,
    pub volume: f32,
}

#[derive(Clone)]
pub struct AudioEngine {
    sender: Sender<Request>,
    startup_error: Option<String>,
    desired: Arc<AtomicU64>,
    spectrum: crate::spectrum::Spectrum,
}

enum Command {
    NativeStreamLoad {
        token: u64,
        source: Box<dyn Source<Item = f32> + Send>,
        telemetry: Option<StreamTelemetry>,
        volume: f32,
        position: Duration,
        autoplay: bool,
        crossfade: Duration,
    },
    NativeLoad {
        token: u64,
        path: PathBuf,
        volume: f32,
        position: Duration,
        autoplay: bool,
        crossfade: Duration,
    },
    NativeControl {
        token: u64,
        command: Box<Command>,
    },
    NativeStop(u64),
    Normalization {
        token: u64,
        gain: f32,
    },
    Play(PathBuf),
    Pause,
    Resume,
    Stop,
    Volume(f32),
    Rate(f32),
    Seek(Duration),
    Status,
    Effects(DspSettings),
}

struct Request {
    command: Command,
    reply: Sender<Result<PlaybackStatus, String>>,
    active: Arc<AtomicBool>,
}

impl AudioEngine {
    pub fn new() -> Self {
        let (sender, receiver) = mpsc::channel::<Request>();
        let desired = Arc::new(AtomicU64::new(0));
        let worker_desired = desired.clone();
        let spectrum = crate::spectrum::Spectrum::new();
        let worker_spectrum = spectrum.clone();
        let startup_error = thread::Builder::new()
            .name("audio-worker".to_owned())
            .spawn(move || {
                // Initialize and retain all device-bound objects on this thread.
                // Keep initialization failures available to every subsequent request.
                let mut audio = Worker::new(worker_desired, worker_spectrum);
                loop {
                    if let Ok(worker) = audio.as_mut() {
                        worker.tick_fade();
                    }
                    let request = match audio.as_ref() {
                        Ok(worker) if worker.outgoing.is_some() => {
                            receiver.recv_timeout(Duration::from_millis(20))
                        }
                        _ => receiver
                            .recv()
                            .map_err(|_| mpsc::RecvTimeoutError::Disconnected),
                    };
                    let request = match request {
                        Ok(request) => request,
                        Err(mpsc::RecvTimeoutError::Timeout) => continue,
                        Err(mpsc::RecvTimeoutError::Disconnected) => break,
                    };
                    let result = match audio.as_mut() {
                        Ok(worker) => guarded(|| worker.execute(request.command, &request.active)),
                        Err(error) => Err(error.clone()),
                    };
                    // A caller may have timed out or dropped its receiver.
                    let _ = request.reply.send(result);
                }
            })
            .err()
            .map(|error| format!("Cannot start audio worker: {error}"));
        Self {
            sender,
            startup_error,
            desired,
            spectrum,
        }
    }

    /// Reserve synchronously at the IPC boundary, never behind decoding work.
    pub fn reserve(&self, token: u64) -> Result<(), String> {
        reserve_generation(&self.desired, token)?;
        self.spectrum.set_active(false);
        Ok(())
    }

    pub fn cancel(&self, token: u64) -> Result<PlaybackStatus, String> {
        self.reserve(token)?;
        self.request(Command::NativeStop(token))
    }

    pub fn load(
        &self,
        token: u64,
        path: PathBuf,
        volume: f32,
        position: f64,
        autoplay: bool,
        crossfade: f64,
    ) -> Result<PlaybackStatus, String> {
        validate_volume(volume)?;
        let position = validate_seek(position)?;
        let crossfade = validate_crossfade(crossfade)?;
        self.request(Command::NativeLoad {
            token,
            path,
            volume,
            position,
            autoplay,
            crossfade,
        })
    }

    pub fn check_token(&self, token: u64) -> Result<(), String> {
        check_generation(&self.desired, token, &AtomicBool::new(true))
    }

    #[allow(clippy::too_many_arguments)]
    pub fn load_stream(
        &self,
        token: u64,
        source: StreamSource,
        volume: f32,
        position: f64,
        autoplay: bool,
        crossfade: f64,
    ) -> Result<PlaybackStatus, String> {
        self.check_token(token)?;
        validate_volume(volume)?;
        let position = validate_seek(position)?;
        let crossfade = validate_crossfade(crossfade)?;
        let telemetry = Some(source.telemetry());
        self.request(Command::NativeStreamLoad {
            token,
            source: Box::new(source),
            telemetry,
            volume,
            position,
            autoplay,
            crossfade,
        })
    }

    pub fn control(
        &self,
        token: u64,
        action: &str,
        value: Option<f64>,
    ) -> Result<PlaybackStatus, String> {
        let command = match action {
            "pause" => Command::Pause,
            "resume" => Command::Resume,
            "stop" => return self.cancel(token),
            "seek" => Command::Seek(validate_seek(value.ok_or("Position is required")?)?),
            "rate" => Command::Rate(validate_rate(value.ok_or("Rate is required")?)?),
            "volume" => {
                let value = value.ok_or("Volume is required")?;
                if !value.is_finite() || !(0.0..=1.0).contains(&value) {
                    return Err("Volume must be finite and between 0 and 1".into());
                }
                Command::Volume(value as f32)
            }
            _ => return Err("Unknown audio action".into()),
        };
        self.request(Command::NativeControl {
            token,
            command: Box::new(command),
        })
    }

    pub fn normalization(&self, token: u64, gain: f32) -> Result<PlaybackStatus, String> {
        let gain = crate::dsp::normalization_gain(gain)?;
        self.request(Command::Normalization { token, gain })
    }

    pub fn play(&self, path: PathBuf) -> Result<(), String> {
        self.request(Command::Play(path)).map(|_| ())
    }

    pub fn pause(&self) -> Result<(), String> {
        self.request(Command::Pause).map(|_| ())
    }

    pub fn resume(&self) -> Result<(), String> {
        self.request(Command::Resume).map(|_| ())
    }

    pub fn stop(&self) -> Result<(), String> {
        self.request(Command::Stop).map(|_| ())
    }

    pub fn volume(&self, value: f32) -> Result<(), String> {
        validate_volume(value)?;
        self.request(Command::Volume(value)).map(|_| ())
    }

    pub fn seek(&self, seconds: f64) -> Result<(), String> {
        let position = validate_seek(seconds)?;
        self.request(Command::Seek(position)).map(|_| ())
    }

    pub fn effects(&self, value: serde_json::Value) -> Result<(), String> {
        self.request(Command::Effects(DspSettings::parse(value)?))
            .map(|_| ())
    }

    pub fn spectrum(&self) -> crate::spectrum::Snapshot {
        self.spectrum.snapshot()
    }

    pub fn status(&self) -> Result<PlaybackStatus, String> {
        self.request(Command::Status)
    }

    fn request(&self, command: Command) -> Result<PlaybackStatus, String> {
        if let Some(error) = &self.startup_error {
            return Err(error.clone());
        }
        let (reply, receiver) = mpsc::channel();
        let active = Arc::new(AtomicBool::new(true));
        self.sender
            .send(Request {
                command,
                reply,
                active: active.clone(),
            })
            .map_err(|_| "Audio worker is unavailable".to_owned())?;
        receiver
            .recv_timeout(REQUEST_TIMEOUT)
            .map_err(|error| match error {
                mpsc::RecvTimeoutError::Timeout => {
                    active.store(false, Ordering::SeqCst);
                    "Audio request timed out after 5 seconds".to_owned()
                }
                mpsc::RecvTimeoutError::Disconnected => "Audio worker disconnected".to_owned(),
            })?
    }
}

impl Default for AudioEngine {
    fn default() -> Self {
        Self::new()
    }
}

// Sink time is output time; retain a media-time anchor across rate changes.
struct MediaClock {
    media: f64,
    output: f64,
    rate: f64,
}
impl Default for MediaClock {
    fn default() -> Self {
        Self {
            media: 0.0,
            output: 0.0,
            rate: 1.0,
        }
    }
}
impl MediaClock {
    fn position(&self, output: f64) -> f64 {
        self.media + (output - self.output).max(0.0) * self.rate
    }
    fn rate(&mut self, output: f64, rate: f32) {
        self.media = self.position(output);
        self.output = output;
        self.rate = rate as f64;
    }
    fn seek(&mut self, media: f64, output: f64) {
        self.media = media;
        self.output = output;
    }
}

struct Worker {
    // Drop the sink before the stream, which must outlive playback.
    sink: Option<Sink>,
    outgoing: Option<Sink>,
    fade_duration: Duration,
    fade_started: Option<Instant>,

    _stream: OutputStream,
    duration: Option<f64>,
    volume: f32,
    effects: Arc<Mutex<DspSettings>>,
    normalization: Option<Arc<AtomicU32>>,
    tempo: Option<Arc<AtomicU32>>,
    clock: MediaClock,
    telemetry: Option<StreamTelemetry>,
    desired: Arc<AtomicU64>,
    token: u64,
    spectrum: crate::spectrum::Spectrum,
}

impl Worker {
    fn new(desired: Arc<AtomicU64>, spectrum: crate::spectrum::Spectrum) -> Result<Self, String> {
        let stream = OutputStreamBuilder::open_default_stream()
            .map_err(|error| format!("Cannot initialize audio output: {error}"))?;
        Ok(Self {
            sink: None,
            outgoing: None,
            fade_duration: Duration::ZERO,
            fade_started: None,

            _stream: stream,
            duration: None,
            volume: 1.0,
            effects: Arc::new(Mutex::new(DspSettings::default())),
            normalization: None,
            tempo: None,
            clock: MediaClock::default(),
            telemetry: None,
            desired,
            token: 0,
            spectrum,
        })
    }

    fn clear_fade(&mut self) {
        if let Some(outgoing) = self.outgoing.take() {
            outgoing.stop();
        }
        self.fade_started = None;
        self.fade_duration = Duration::ZERO;
        if let Some(sink) = &self.sink {
            sink.set_volume(self.volume);
        }
    }

    fn start_fade(&mut self) {
        if self.outgoing.is_some() && self.fade_started.is_none() {
            self.fade_started = Some(Instant::now());
        }
        self.tick_fade();
    }

    fn tick_fade(&mut self) {
        let Some(started) = self.fade_started else {
            return;
        };
        let progress = fade_progress(started.elapsed(), self.fade_duration);
        if progress >= 1.0 || self.outgoing.as_ref().is_none_or(|sink| sink.empty()) {
            self.clear_fade();
            return;
        }
        if let Some(sink) = &self.sink {
            sink.set_volume(self.volume * progress);
        }
        if let Some(sink) = &self.outgoing {
            sink.set_volume(self.volume * (1.0 - progress));
        }
    }

    fn check(&self, token: u64, active: &AtomicBool) -> Result<(), String> {
        check_generation(&self.desired, token, active)
    }

    fn execute(&mut self, command: Command, active: &AtomicBool) -> Result<PlaybackStatus, String> {
        // A cancellation must still stop playback if its caller timed out while
        // a decoder occupied the worker; its generation fence remains binding.
        if !active.load(Ordering::SeqCst) && !matches!(&command, Command::NativeStop(_)) {
            return Err("Audio request expired".into());
        }
        match command {
            Command::NativeLoad {
                token,
                path,
                volume,
                position,
                autoplay,
                crossfade,
            } => {
                self.check(token, active)?;
                let source = Box::new(open_decoder(&path)?);
                return self.execute(
                    Command::NativeStreamLoad {
                        token,
                        source,
                        telemetry: None,
                        volume,
                        position,
                        autoplay,
                        crossfade,
                    },
                    active,
                );
            }
            Command::NativeStreamLoad {
                token,
                source,
                telemetry,
                volume,
                position,
                autoplay,
                crossfade,
            } => {
                self.check(token, active)?;
                let duration = source.total_duration().map(|value| value.as_secs_f64());
                let sink = Sink::connect_new(self._stream.mixer());
                sink.pause();
                sink.set_volume(volume);
                let tap = self.spectrum.tap(token, source.sample_rate());
                let normalization = Arc::new(AtomicU32::new(1.0_f32.to_bits()));
                let tempo = Arc::new(AtomicU32::new(1.0_f32.to_bits()));
                sink.append(TempoSource::new(
                    DspSource::new(source, self.effects.clone())
                        .with_gain(normalization.clone())
                        .with_tap(tap),
                    tempo.clone(),
                ));
                if !position.is_zero() {
                    sink.try_seek(position)
                        .map_err(|error| format!("Cannot seek: {error}"))?;
                }
                self.check(token, active)?;
                self.clear_fade();
                if let Some(previous) = self.sink.take() {
                    if !crossfade.is_zero() && !previous.empty() && !previous.is_paused() {
                        self.outgoing = Some(previous);
                        self.fade_duration = crossfade;
                        sink.set_volume(0.0);
                    } else {
                        previous.stop();
                    }
                }
                self.clock = MediaClock::default();
                self.clock
                    .seek(position.as_secs_f64(), sink.get_pos().as_secs_f64());
                self.telemetry = telemetry;
                self.tempo = Some(tempo);
                self.sink = Some(sink);
                self.duration = duration;
                self.volume = volume;
                self.token = token;
                self.normalization = Some(normalization);
                if autoplay {
                    self.check(token, active)?;
                    self.spectrum.set_active(true);
                    self.sink.as_ref().unwrap().play();
                    self.start_fade();
                }
            }
            Command::Normalization { token, gain } => {
                self.check(token, active)?;
                if self.token != token || self.sink.is_none() {
                    return Err("No track is loaded for this token".into());
                }
                let gain = crate::dsp::normalization_gain(gain)?;
                let normalization = self.normalization.as_ref().ok_or("No track is loaded")?;
                self.check(token, active)?;
                normalization.store(gain.to_bits(), Ordering::Relaxed);
            }
            Command::NativeStop(token) => {
                if self.desired.load(Ordering::SeqCst) != token {
                    return Err("Audio token has been superseded".into());
                }
                self.clear_fade();
                if let Some(sink) = self.sink.take() {
                    sink.stop();
                }
                self.spectrum.set_active(false);
                self.duration = None;
                self.normalization = None;
                self.telemetry = None;
                self.token = token;
            }
            Command::NativeControl { token, command } => {
                self.check(token, active)?;
                if self.token != token {
                    return Err("No track is loaded for this token".into());
                }
                match *command {
                    Command::Pause => {
                        self.clear_fade();
                        if let Some(sink) = &self.sink {
                            self.check(token, active)?;
                            sink.pause();
                            self.spectrum.set_active(false);
                        }
                    }
                    Command::Resume => {
                        if let Some(sink) = &self.sink {
                            self.check(token, active)?;
                            self.spectrum.set_active(true);
                            sink.play();
                        }
                        self.start_fade();
                    }
                    Command::Volume(value) => {
                        self.check(token, active)?;
                        if let Some(sink) = &self.sink {
                            sink.set_volume(value);
                        }
                        self.volume = value;
                        self.tick_fade();
                        if self.fade_started.is_none() && self.outgoing.is_some() {
                            if let Some(sink) = &self.sink {
                                sink.set_volume(0.0);
                            }
                            if let Some(sink) = &self.outgoing {
                                sink.set_volume(value);
                            }
                        }
                    }
                    Command::Rate(rate) => {
                        self.check(token, active)?;
                        let sink = self.sink.as_ref().ok_or("No track is loaded")?;
                        let tempo = self.tempo.as_ref().ok_or("No tempo processor is loaded")?;
                        self.clock.rate(sink.get_pos().as_secs_f64(), rate);
                        tempo.store(rate.to_bits(), Ordering::Relaxed);
                    }
                    Command::Seek(position) => {
                        self.clear_fade();
                        let sink = self.sink.as_ref().ok_or("No track is loaded")?;
                        self.check(token, active)?;
                        self.spectrum.set_active(false);
                        let result = sink.try_seek(position);
                        self.spectrum.set_active(!sink.is_paused());
                        result.map_err(|error| format!("Cannot seek: {error}"))?;
                        self.clock
                            .seek(position.as_secs_f64(), sink.get_pos().as_secs_f64());
                    }
                    _ => return Err("Unsupported native control".into()),
                }
            }
            Command::Play(path) => {
                self.clear_fade();
                let source = open_decoder(&path)?;
                let duration = source.total_duration().map(|value| value.as_secs_f64());
                let sink = Sink::connect_new(self._stream.mixer());
                sink.pause();
                sink.set_volume(self.volume);
                let tap = self.spectrum.tap(self.token, source.sample_rate());
                let normalization = Arc::new(AtomicU32::new(1.0_f32.to_bits()));
                let tempo = Arc::new(AtomicU32::new(1.0_f32.to_bits()));
                sink.append(TempoSource::new(
                    DspSource::new(source, self.effects.clone())
                        .with_gain(normalization.clone())
                        .with_tap(tap),
                    tempo.clone(),
                ));
                // Do not interrupt the current track until its replacement is ready.
                if !active.load(Ordering::SeqCst) {
                    return Err("Audio request expired".into());
                }
                if let Some(previous) = self.sink.take() {
                    previous.stop();
                }
                self.spectrum.set_active(true);
                sink.play();
                self.clock = MediaClock::default();
                self.telemetry = None;
                self.tempo = Some(tempo);
                self.sink = Some(sink);
                self.duration = duration;
                self.normalization = Some(normalization);
            }
            Command::Pause => {
                self.clear_fade();
                if let Some(sink) = &self.sink {
                    sink.pause();
                }
                self.spectrum.set_active(false);
            }
            Command::Resume => {
                if let Some(sink) = &self.sink {
                    self.spectrum.set_active(true);
                    sink.play();
                }
                self.start_fade();
            }
            Command::Stop => {
                self.clear_fade();
                if let Some(sink) = self.sink.take() {
                    sink.stop();
                }
                self.spectrum.set_active(false);
                self.duration = None;
                self.normalization = None;
                self.telemetry = None;
            }
            Command::Volume(value) => {
                if let Some(sink) = &self.sink {
                    sink.set_volume(value);
                }
                self.volume = value;
                self.tick_fade();
            }
            Command::Seek(position) => {
                self.clear_fade();
                let sink = self.sink.as_ref().ok_or("No track is loaded")?;
                self.spectrum.set_active(false);
                let result = sink.try_seek(position);
                self.spectrum.set_active(!sink.is_paused());
                result.map_err(|error| format!("Cannot seek: {error}"))?;
                self.clock
                    .seek(position.as_secs_f64(), sink.get_pos().as_secs_f64());
            }
            Command::Effects(settings) => {
                *self.effects.lock().map_err(|_| "DSP control unavailable")? = settings;
            }
            Command::Rate(_) => return Err("Rate requires a native track token".into()),
            Command::Status => {}
        }
        Ok(self.status())
    }

    fn status(&self) -> PlaybackStatus {
        let stream = self.telemetry.as_ref().map(StreamTelemetry::snapshot);
        let error = stream.as_ref().and_then(|value| value.error.clone());
        PlaybackStatus {
            buffering: stream.as_ref().is_some_and(|value| value.buffering) && error.is_none(),
            error: error.clone(),
            token: self.token,
            paused: self
                .sink
                .as_ref()
                .is_some_and(|sink| sink.is_paused() && !sink.empty()),
            ended: self.sink.as_ref().is_some_and(|sink| sink.empty())
                && error.is_none()
                && stream.as_ref().is_none_or(|value| value.ended),
            playing: self
                .sink
                .as_ref()
                .is_some_and(|sink| !sink.is_paused() && !sink.empty()),
            position: self.sink.as_ref().map_or(0.0, |sink| {
                // Real PCM consumption already includes tempo; never scale it twice.
                let position = stream.as_ref().map_or_else(
                    || self.clock.position(sink.get_pos().as_secs_f64()),
                    |value| value.position,
                );
                self.duration.map_or(position, |duration| {
                    if sink.empty() && error.is_none() {
                        duration
                    } else {
                        position.min(duration)
                    }
                })
            }),
            duration: self.duration,
            volume: self.volume,
        }
    }
}

// File conversion supplies byte length and seekability to Symphonia. The generic
// Read+Seek constructor in rodio 0.20 omitted length, breaking some MP4/M4A files.
fn open_decoder(path: &std::path::Path) -> Result<Decoder<BufReader<File>>, String> {
    guarded(|| {
        let file =
            File::open(path).map_err(|error| format!("Cannot open {}: {error}", path.display()))?;
        Decoder::try_from(file)
            .map_err(|error| format!("Cannot decode {}: {error}", path.display()))
    })
}

fn guarded<T>(operation: impl FnOnce() -> Result<T, String>) -> Result<T, String> {
    catch_unwind(AssertUnwindSafe(operation)).unwrap_or_else(|panic| {
        let detail = panic.downcast_ref::<&str>().copied()
            .or_else(|| panic.downcast_ref::<String>().map(String::as_str))
            .unwrap_or("unknown decoder failure");
        Err(format!("Audio operation failed: {detail}. Try another file; the audio worker remains available."))
    })
}

fn validate_volume(value: f32) -> Result<(), String> {
    if value.is_finite() && (0.0..=1.0).contains(&value) {
        Ok(())
    } else {
        Err("Volume must be finite and between 0 and 1".to_owned())
    }
}

fn fade_progress(elapsed: Duration, duration: Duration) -> f32 {
    if duration.is_zero() {
        1.0
    } else {
        (elapsed.as_secs_f64() / duration.as_secs_f64()).min(1.0) as f32
    }
}

fn validate_crossfade(seconds: f64) -> Result<Duration, String> {
    if !seconds.is_finite() || !(0.0..=30.0).contains(&seconds) {
        return Err("Crossfade must be finite and between 0 and 30 seconds".into());
    }
    Ok(Duration::from_secs_f64(seconds))
}

fn validate_seek(seconds: f64) -> Result<Duration, String> {
    if !seconds.is_finite() || !(0.0..=604_800.0).contains(&seconds) {
        return Err("Seek position must be finite and between 0 and 604800 seconds".to_owned());
    }
    Duration::try_from_secs_f64(seconds)
        .map_err(|_| "Seek position exceeds the supported duration range".to_owned())
}

fn check_generation(desired: &AtomicU64, token: u64, active: &AtomicBool) -> Result<(), String> {
    if active.load(Ordering::SeqCst) && desired.load(Ordering::SeqCst) == token {
        Ok(())
    } else {
        Err("Audio request cancelled or superseded".into())
    }
}

fn reserve_generation(desired: &AtomicU64, token: u64) -> Result<(), String> {
    let previous = desired.fetch_max(token, Ordering::SeqCst);
    if token < previous {
        Err("Audio token has been superseded".into())
    } else {
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn media_clock_tracks_rate_pause_and_seek() {
        let mut clock = MediaClock::default();
        assert_eq!(clock.position(10.0), 10.0);
        clock.rate(10.0, 2.0);
        assert_eq!(clock.position(15.0), 20.0);
        clock.rate(15.0, 0.5);
        assert_eq!(clock.position(19.0), 22.0);
        // Paused sink time is unchanged, regardless of elapsed wall time.
        assert_eq!(clock.position(19.0), 22.0);
        clock.seek(60.0, 60.0);
        assert_eq!(clock.position(64.0), 62.0);
        clock.seek(5.0, 5.0);
        assert_eq!(clock.position(7.0), 6.0);
    }

    #[test]
    fn generation_reservation_is_monotonic_and_reusable_after_cancel() {
        let desired = AtomicU64::new(0);
        assert!(reserve_generation(&desired, 10).is_ok());
        assert!(reserve_generation(&desired, 10).is_ok());
        assert!(reserve_generation(&desired, 9).is_err());
        assert_eq!(desired.load(Ordering::SeqCst), 10);
        assert!(reserve_generation(&desired, 11).is_ok());
        assert!(reserve_generation(&desired, 10).is_err());
        assert_eq!(desired.load(Ordering::SeqCst), 11);
    }

    #[test]
    fn expired_and_superseded_requests_cannot_start_playback() {
        let desired = AtomicU64::new(5);
        let active = AtomicBool::new(true);
        assert!(check_generation(&desired, 5, &active).is_ok());
        assert!(check_generation(&desired, 4, &active).is_err());
        assert!(check_generation(&desired, 6, &active).is_err());
        active.store(false, Ordering::SeqCst);
        assert!(check_generation(&desired, 5, &active).is_err());
        reserve_generation(&desired, 6).unwrap();
        assert!(check_generation(&desired, 5, &AtomicBool::new(true)).is_err());
    }

    #[test]
    fn crossfade_validation_and_linear_progress() {
        assert_eq!(validate_crossfade(0.0), Ok(Duration::ZERO));
        assert_eq!(validate_crossfade(2.5), Ok(Duration::from_millis(2500)));
        for value in [-1.0, 30.001, f64::NAN, f64::INFINITY] {
            assert!(validate_crossfade(value).is_err());
        }
        let duration = Duration::from_secs(2);
        assert_eq!(fade_progress(Duration::ZERO, duration), 0.0);
        assert_eq!(fade_progress(Duration::from_secs(1), duration), 0.5);
        assert_eq!(fade_progress(Duration::from_secs(3), duration), 1.0);
        assert_eq!(fade_progress(Duration::ZERO, Duration::ZERO), 1.0);
    }

    #[test]
    #[ignore = "requires an audio output device; uses only silent samples"]
    fn native_two_sink_transition_lifecycle() {
        use std::io::Write;
        let mut wav = tempfile::NamedTempFile::new().unwrap();
        let samples = vec![0u8; 32000];
        let mut bytes = Vec::new();
        bytes.extend_from_slice(b"RIFF");
        bytes.extend_from_slice(&(36u32 + samples.len() as u32).to_le_bytes());
        bytes.extend_from_slice(b"WAVEfmt ");
        bytes.extend_from_slice(&16u32.to_le_bytes());
        bytes.extend_from_slice(&1u16.to_le_bytes());
        bytes.extend_from_slice(&1u16.to_le_bytes());
        bytes.extend_from_slice(&8000u32.to_le_bytes());
        bytes.extend_from_slice(&16000u32.to_le_bytes());
        bytes.extend_from_slice(&2u16.to_le_bytes());
        bytes.extend_from_slice(&16u16.to_le_bytes());
        bytes.extend_from_slice(b"data");
        bytes.extend_from_slice(&(samples.len() as u32).to_le_bytes());
        bytes.extend_from_slice(&samples);
        wav.write_all(&bytes).unwrap();
        wav.flush().unwrap();
        let desired = Arc::new(AtomicU64::new(1));
        let mut worker = Worker::new(desired.clone(), crate::spectrum::Spectrum::new()).unwrap();
        let active = AtomicBool::new(true);
        let load = |token, crossfade, autoplay| Command::NativeLoad {
            token,
            path: wav.path().to_path_buf(),
            volume: 0.4,
            position: Duration::ZERO,
            autoplay,
            crossfade,
        };
        let control = |token, command| Command::NativeControl {
            token,
            command: Box::new(command),
        };
        worker
            .execute(load(1, Duration::ZERO, true), &active)
            .unwrap();
        assert!(worker.outgoing.is_none());
        let outgoing_gain = worker.normalization.as_ref().unwrap().clone();
        worker
            .execute(
                Command::Normalization {
                    token: 1,
                    gain: 0.5,
                },
                &active,
            )
            .unwrap();
        assert_eq!(f32::from_bits(outgoing_gain.load(Ordering::Relaxed)), 0.5);
        desired.store(2, Ordering::SeqCst);
        assert!(worker
            .execute(
                Command::Normalization {
                    token: 1,
                    gain: 2.0
                },
                &active
            )
            .is_err());
        assert!(worker
            .execute(
                Command::Normalization {
                    token: 2,
                    gain: 2.0
                },
                &active
            )
            .is_err());
        worker
            .execute(load(2, Duration::from_secs(1), false), &active)
            .unwrap();
        assert!(worker.outgoing.is_some());
        let current_gain = worker.normalization.as_ref().unwrap().clone();
        assert!(!Arc::ptr_eq(&outgoing_gain, &current_gain));
        assert_eq!(f32::from_bits(current_gain.load(Ordering::Relaxed)), 1.0);
        worker
            .execute(
                Command::Normalization {
                    token: 2,
                    gain: 9.0,
                },
                &active,
            )
            .unwrap();
        assert_eq!(f32::from_bits(current_gain.load(Ordering::Relaxed)), 2.82);
        assert_eq!(f32::from_bits(outgoing_gain.load(Ordering::Relaxed)), 0.5);
        assert!(worker.sink.as_ref().unwrap().is_paused());
        assert_eq!(worker.sink.as_ref().unwrap().volume(), 0.0);
        assert!(worker.fade_started.is_none());
        worker
            .execute(control(2, Command::Resume), &active)
            .unwrap();
        worker.fade_started = Some(Instant::now() - Duration::from_millis(500));
        worker.tick_fade();
        assert!((worker.sink.as_ref().unwrap().volume() - 0.2).abs() < 0.03);
        worker
            .execute(control(2, Command::Volume(0.0)), &active)
            .unwrap();
        assert_eq!(worker.sink.as_ref().unwrap().volume(), 0.0);
        assert_eq!(worker.outgoing.as_ref().unwrap().volume(), 0.0);
        worker
            .execute(control(2, Command::Volume(0.4)), &active)
            .unwrap();
        // A rapid transition disposes of the older outgoing sink, never adding a third.
        desired.store(3, Ordering::SeqCst);
        worker
            .execute(load(3, Duration::from_secs(1), true), &active)
            .unwrap();
        assert!(worker.outgoing.is_some());
        worker.execute(control(3, Command::Pause), &active).unwrap();
        assert!(worker.outgoing.is_none());
        assert!(worker.sink.as_ref().unwrap().is_paused());
        worker
            .execute(control(3, Command::Resume), &active)
            .unwrap();
        desired.store(4, Ordering::SeqCst);
        worker
            .execute(load(4, Duration::from_secs(1), true), &active)
            .unwrap();
        worker
            .execute(control(4, Command::Seek(Duration::ZERO)), &active)
            .unwrap();
        assert!(worker.outgoing.is_none());
        desired.store(5, Ordering::SeqCst);
        worker
            .execute(load(5, Duration::from_secs(1), true), &active)
            .unwrap();
        worker.fade_started = Some(Instant::now() - Duration::from_secs(2));
        worker.tick_fade();
        assert!(worker.outgoing.is_none());
        assert_eq!(worker.sink.as_ref().unwrap().volume(), 0.4);
        desired.store(6, Ordering::SeqCst);
        worker
            .execute(load(6, Duration::from_secs(1), true), &active)
            .unwrap();
        worker.execute(Command::NativeStop(6), &active).unwrap();
        assert!(worker.normalization.is_none());
        assert!(worker
            .execute(
                Command::Normalization {
                    token: 6,
                    gain: 1.0
                },
                &active
            )
            .is_err());
        assert!(worker.outgoing.is_none());
        assert!(worker.sink.is_none());
        assert!(worker
            .execute(load(5, Duration::from_secs(1), true), &active)
            .is_err());
        desired.store(7, Ordering::SeqCst);
        worker
            .execute(load(7, Duration::ZERO, false), &active)
            .unwrap();
        assert!(worker.outgoing.is_none());
        assert!(worker.sink.as_ref().unwrap().is_paused());
    }

    #[test]
    fn seek_enforces_one_week_limit() {
        assert_eq!(validate_seek(604_800.0), Ok(Duration::from_secs(604_800)));
        assert!(validate_seek(604_800.001).is_err());
    }

    #[test]
    fn decoder_panic_does_not_end_request_processing() {
        assert!(guarded::<()>(|| panic!("simulated decoder failure"))
            .unwrap_err()
            .contains("simulated decoder failure"));
        assert_eq!(guarded(|| Ok(42)), Ok(42));
    }

    #[test]
    fn invalid_file_returns_error_and_valid_wav_still_decodes() {
        use std::io::Write;
        let mut invalid = tempfile::NamedTempFile::new().unwrap();
        invalid.write_all(b"not an audio file").unwrap();
        assert!(open_decoder(invalid.path()).is_err());
        let mut wav = tempfile::NamedTempFile::new().unwrap();
        let mut bytes = Vec::new();
        bytes.extend_from_slice(b"RIFF");
        bytes.extend_from_slice(&40u32.to_le_bytes());
        bytes.extend_from_slice(b"WAVEfmt ");
        bytes.extend_from_slice(&16u32.to_le_bytes());
        bytes.extend_from_slice(&1u16.to_le_bytes());
        bytes.extend_from_slice(&1u16.to_le_bytes());
        bytes.extend_from_slice(&8000u32.to_le_bytes());
        bytes.extend_from_slice(&16000u32.to_le_bytes());
        bytes.extend_from_slice(&2u16.to_le_bytes());
        bytes.extend_from_slice(&16u16.to_le_bytes());
        bytes.extend_from_slice(b"data");
        bytes.extend_from_slice(&4u32.to_le_bytes());
        bytes.extend_from_slice(&[0; 4]);
        wav.write_all(&bytes).unwrap();
        let mut decoder = open_decoder(wav.path()).unwrap();
        assert_eq!(decoder.channels(), 1);
        assert_eq!(decoder.sample_rate(), 8000);
        assert!(decoder.next().is_some());
    }

    // Explicit opt-in: decode real cached M4As without network or an audio device.
    #[test]
    #[ignore = "requires WAVELY_AUDIO_TEST_DIR containing local audio fixtures"]
    fn regression_cached_m4a_decodes_and_seeks() {
        let dir = std::env::var_os("WAVELY_AUDIO_TEST_DIR").expect("set WAVELY_AUDIO_TEST_DIR");
        let mut count = 0;
        for entry in std::fs::read_dir(dir).unwrap() {
            let path = entry.unwrap().path();
            if path.extension().is_some_and(|ext| ext == "m4a") {
                let mut decoder = open_decoder(&path).unwrap_or_else(|error| panic!("{error}"));
                assert!(decoder.next().is_some(), "No samples in {}", path.display());
                decoder.try_seek(Duration::from_secs(1)).unwrap();
                assert!(
                    decoder.next().is_some(),
                    "No samples after seek in {}",
                    path.display()
                );
                count += 1;
            }
        }
        assert!(count > 0, "No M4A fixtures found");
        eprintln!("Decoded and sought {count} cached M4A files");
    }

    #[test]
    fn engine_is_send_sync_and_clone() {
        fn assert_traits<T: Send + Sync + Clone>() {}
        assert_traits::<AudioEngine>();
    }

    #[test]
    fn volume_accepts_boundaries_and_fraction() {
        for value in [0.0, 0.5, 1.0] {
            assert!(validate_volume(value).is_ok());
        }
    }

    #[test]
    fn volume_rejects_invalid_values() {
        for value in [-0.1, 1.1, f32::NAN, f32::INFINITY, f32::NEG_INFINITY] {
            assert!(validate_volume(value).is_err());
        }
    }

    #[test]
    fn seek_accepts_zero_and_fraction() {
        assert_eq!(validate_seek(0.0), Ok(Duration::ZERO));
        assert_eq!(validate_seek(1.25), Ok(Duration::from_millis(1250)));
    }

    #[test]
    fn seek_rejects_invalid_and_overflowing_values() {
        for value in [-0.1, f64::NAN, f64::INFINITY, f64::NEG_INFINITY, f64::MAX] {
            assert!(validate_seek(value).is_err());
        }
    }
}
