//! Worker-decoded PCM foundation; no networking or audio-device ownership.
//!
//! Readers must impose their own finite I/O deadlines: cancellation cannot interrupt
//! an arbitrary blocked `Read`/`Seek`. Drop never joins that worker. Underflow emits
//! silence, so consumers must use telemetry, NOT Sink::get_pos(), for track time.
//! Seeking is asynchronous: Ok means accepted, not successfully decoded; observe
//! telemetry.error for failures.
use rodio::{source::SeekError, Decoder, Source};
use std::io::{Read, Seek};
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc::{self, Receiver, SyncSender, TryRecvError, TrySendError};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::Duration;

const CHUNK_FRAMES: usize = 1024;
const QUEUE_BLOCKS: usize = 4;
const POLL: Duration = Duration::from_millis(2);
const START_TIMEOUT: Duration = Duration::from_secs(5);

struct Shared {
    cancelled: AtomicBool,
    epoch: AtomicU64,
    frames: AtomicU64,
    buffering: AtomicBool,
    ended: AtomicBool,
    error: Mutex<Option<String>>,
}

impl Shared {
    fn new() -> Self {
        Self {
            cancelled: AtomicBool::new(false),
            epoch: AtomicU64::new(0),
            frames: AtomicU64::new(0),
            buffering: AtomicBool::new(true),
            ended: AtomicBool::new(false),
            error: Mutex::new(None),
        }
    }

    // Only worker/control-observer code takes this lock, never Source callbacks.
    fn fail(&self, message: &str) {
        *self.error.lock().unwrap_or_else(|e| e.into_inner()) = Some(message.into());
    }
}

#[derive(Clone)]
pub struct StreamTelemetry {
    shared: Arc<Shared>,
    read_errors: Option<Arc<Mutex<Option<String>>>>,
    sample_rate: u32,
}

#[derive(Debug, Clone)]
pub struct StreamSnapshot {
    pub buffering: bool,
    pub position: f64,
    pub ended: bool,
    pub error: Option<String>,
}

impl StreamTelemetry {
    /// Control-thread observer only (the error field requires a mutex).
    /// Atomic fields are observational, not a transactional multi-field snapshot.
    pub fn snapshot(&self) -> StreamSnapshot {
        StreamSnapshot {
            buffering: self.shared.buffering.load(Ordering::Acquire),
            position: self.shared.frames.load(Ordering::Acquire) as f64
                / f64::from(self.sample_rate),
            ended: self.shared.ended.load(Ordering::Acquire),
            error: self
                .shared
                .error
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .clone()
                .or_else(|| {
                    self.read_errors
                        .as_ref()
                        .and_then(|errors| errors.lock().unwrap_or_else(|e| e.into_inner()).clone())
                }),
        }
    }
}

struct Format {
    channels: u16,
    rate: u32,
    duration: Option<Duration>,
}

struct SeekCommand {
    epoch: u64,
    position: Duration,
}

enum Packet {
    Pcm { epoch: u64, samples: Vec<f32> },
    End { epoch: u64 },
}

pub struct StreamSource {
    read_errors: Option<Arc<Mutex<Option<String>>>>,
    receiver: Receiver<Packet>,
    control: SyncSender<SeekCommand>,
    shared: Arc<Shared>,
    format: Format,
    samples: Vec<f32>,
    offset: usize,
    silence_remaining: usize,
}

/// Initialize and decode exclusively on a named worker. The handshake waits at
/// most five seconds; a timed-out reader remains cancelled until its I/O returns.
pub fn from_reader<R>(reader: R, byte_len: u64, extension: &str) -> Result<StreamSource, String>
where
    R: Read + Seek + Send + Sync + 'static,
{
    if byte_len == 0 {
        return Err("Streaming input must have a nonzero byte length".into());
    }
    if extension.is_empty()
        || extension.len() > 16
        || !extension.bytes().all(|b| b.is_ascii_alphanumeric())
    {
        return Err("Streaming extension must be 1–16 ASCII letters or digits".into());
    }
    let extension = extension.to_owned();
    let shared = Arc::new(Shared::new());
    let worker_shared = shared.clone();
    let (ready_tx, ready_rx) = mpsc::sync_channel(1);
    let (pcm_tx, pcm_rx) = mpsc::sync_channel(QUEUE_BLOCKS);
    // Bound seek requests too. A full mailbox is an explicit retryable error.
    let (control_tx, control_rx) = mpsc::sync_channel(1);
    thread::Builder::new()
        .name("stream-decoder".into())
        .spawn(move || {
            let result = catch_unwind(AssertUnwindSafe(|| {
                let decoder = Decoder::builder()
                    .with_data(reader)
                    .with_byte_len(byte_len)
                    .with_seekable(true)
                    .with_hint(&extension)
                    .build();
                let decoder = match decoder {
                    Ok(decoder) => decoder,
                    Err(_) => {
                        let _ =
                            ready_tx.send(Err("Cannot initialize streaming decoder".to_owned()));
                        return;
                    }
                };
                let format = Format {
                    channels: decoder.channels(),
                    rate: decoder.sample_rate(),
                    duration: decoder.total_duration(),
                };
                if !(1..=8).contains(&format.channels) || !(1..=192_000).contains(&format.rate) {
                    let _ = ready_tx.send(Err(
                        "Unsupported streaming channel count or sample rate".to_owned(),
                    ));
                    return;
                }
                let channels = format.channels;
                let rate = format.rate;
                if ready_tx.send(Ok(format)).is_err() {
                    return;
                }
                decode_worker(decoder, channels, rate, pcm_tx, control_rx, &worker_shared);
            }));
            if result.is_err() {
                worker_shared.fail("Streaming decoder panicked");
            }
        })
        .map_err(|_| "Cannot start streaming decoder worker".to_owned())?;
    let format = match ready_rx.recv_timeout(START_TIMEOUT) {
        Ok(Ok(format)) => format,
        result => {
            shared.cancelled.store(true, Ordering::Release);
            return Err(match result {
                Ok(Err(error)) => error,
                Err(mpsc::RecvTimeoutError::Timeout) => {
                    "Streaming decoder initialization timed out".into()
                }
                _ => "Streaming decoder stopped during initialization".into(),
            });
        }
    };
    Ok(StreamSource {
        read_errors: None,
        receiver: pcm_rx,
        control: control_tx,
        shared,
        format,
        samples: Vec::new(),
        offset: 0,
        silence_remaining: 0,
    })
}

fn decode_worker<S: Source<Item = f32>>(
    mut decoder: S,
    channels: u16,
    rate: u32,
    sender: SyncSender<Packet>,
    control: Receiver<SeekCommand>,
    shared: &Shared,
) {
    let mut epoch = 0;
    let mut pending = None;
    let mut eof = false;
    while !shared.cancelled.load(Ordering::Acquire) {
        match control.try_recv() {
            Ok(command) => {
                epoch = command.epoch;
                pending = None;
                eof = false;
                if decoder.try_seek(command.position).is_err() {
                    shared.fail("Streaming decoder seek failed");
                    pending = Some(Packet::End { epoch });
                    eof = true;
                }
            }
            Err(TryRecvError::Disconnected) => return,
            Err(TryRecvError::Empty) => {}
        }
        // A seek is published after mailbox insertion. Never decode or deliver
        // old PCM while waiting for its command (or race ahead of publication).
        if epoch != shared.epoch.load(Ordering::Acquire) {
            thread::sleep(POLL);
            continue;
        }
        if pending.is_none() && !eof {
            let mut samples = Vec::with_capacity(CHUNK_FRAMES * usize::from(channels));
            for _ in 0..CHUNK_FRAMES * usize::from(channels) {
                if shared.cancelled.load(Ordering::Acquire)
                    || shared.epoch.load(Ordering::Acquire) != epoch
                {
                    break;
                }
                if decoder.channels() != channels || decoder.sample_rate() != rate {
                    shared.fail("Streaming format changed during decoding");
                    break;
                }
                match decoder.next() {
                    Some(sample) => samples.push(if sample.is_finite() { sample } else { 0.0 }),
                    None => break,
                }
            }
            // Never expose an incomplete interleaved frame.
            samples.truncate(samples.len() / usize::from(channels) * usize::from(channels));
            pending = Some(if samples.is_empty() {
                eof = true;
                Packet::End { epoch }
            } else {
                // If this was the last partial chunk, queue its End afterwards.
                eof = false;
                Packet::Pcm { epoch, samples }
            });
        }
        if let Some(packet) = pending.take() {
            match sender.try_send(packet) {
                Ok(()) => {}
                Err(TrySendError::Full(packet)) => pending = Some(packet),
                Err(TrySendError::Disconnected(_)) => return,
            }
        }
        if pending.is_some() || eof {
            // Includes EOF: stay alive to accept a seek back into the track.
            thread::sleep(POLL);
        }
    }
}

impl StreamSource {
    /// Share transport failures with the control observer: decoders may turn
    /// reader errors into EOF rather than returning a separate decode error.
    pub fn with_read_errors(mut self, errors: Arc<Mutex<Option<String>>>) -> Self {
        // Initialization completed before this source can reach the callback.
        self.read_errors = Some(errors);
        self
    }

    pub fn telemetry(&self) -> StreamTelemetry {
        StreamTelemetry {
            read_errors: self.read_errors.clone(),
            shared: self.shared.clone(),
            sample_rate: self.format.rate,
        }
    }

    fn finish(&self) -> Option<f32> {
        self.shared.buffering.store(false, Ordering::Release);
        self.shared.ended.store(true, Ordering::Release);
        None
    }
}

impl Iterator for StreamSource {
    type Item = f32;

    fn next(&mut self) -> Option<f32> {
        if self.shared.ended.load(Ordering::Acquire) {
            return None;
        }
        // Complete a silent frame before switching to real interleaved samples.
        if self.silence_remaining > 0 {
            self.silence_remaining -= 1;
            return Some(0.0);
        }
        if self.offset == self.samples.len() {
            self.samples.clear();
            self.offset = 0;
            let epoch = self.shared.epoch.load(Ordering::Acquire);
            // Finite callback work even when another thread produces stale data.
            for _ in 0..=QUEUE_BLOCKS {
                match self.receiver.try_recv() {
                    Ok(Packet::Pcm {
                        epoch: packet_epoch,
                        samples,
                    }) if packet_epoch == epoch => {
                        self.samples = samples;
                        break;
                    }
                    Ok(Packet::End {
                        epoch: packet_epoch,
                    }) if packet_epoch == epoch => return self.finish(),
                    Ok(_) => continue,
                    Err(TryRecvError::Disconnected) => return self.finish(),
                    Err(TryRecvError::Empty) => break,
                }
            }
            if self.samples.is_empty() {
                self.shared.buffering.store(true, Ordering::Release);
                self.silence_remaining = usize::from(self.format.channels) - 1;
                return Some(0.0);
            }
        }
        let sample = self.samples[self.offset];
        self.offset += 1;
        if self.offset % usize::from(self.format.channels) == 0 {
            self.shared.frames.fetch_add(1, Ordering::Release);
        }
        self.shared.buffering.store(false, Ordering::Release);
        Some(sample)
    }
}

impl Source for StreamSource {
    fn current_span_len(&self) -> Option<usize> {
        // Nonzero during starvation: rodio must continue polling the source.
        Some((self.samples.len() - self.offset).max(usize::from(self.format.channels)))
    }
    fn channels(&self) -> u16 {
        self.format.channels
    }
    fn sample_rate(&self) -> u32 {
        self.format.rate
    }
    fn total_duration(&self) -> Option<Duration> {
        self.format.duration
    }

    fn try_seek(&mut self, position: Duration) -> Result<(), SeekError> {
        let position = self
            .format
            .duration
            .map_or(position, |duration| position.min(duration));
        let epoch = self
            .shared
            .epoch
            .load(Ordering::Acquire)
            .checked_add(1)
            .ok_or_else(|| seek_error("Streaming seek epoch exhausted"))?;
        self.control
            .try_send(SeekCommand { epoch, position })
            .map_err(|_| seek_error("Streaming seek mailbox full or worker stopped"))?;
        self.samples.clear();
        self.offset = 0;
        self.silence_remaining = 0;
        self.shared.frames.store(
            (position.as_secs_f64() * f64::from(self.format.rate)) as u64,
            Ordering::Release,
        );
        self.shared.ended.store(false, Ordering::Release);
        self.shared.buffering.store(true, Ordering::Release);
        self.shared.epoch.store(epoch, Ordering::Release);
        // Leave stale queue packets for bounded disposal in next(). No waiting,
        // decoder work, or error-mutex acquisition occurs on this callback.
        Ok(())
    }
}

fn seek_error(message: &'static str) -> SeekError {
    SeekError::Other(Box::new(std::io::Error::other(message)))
}

impl Drop for StreamSource {
    fn drop(&mut self) {
        self.shared.cancelled.store(true, Ordering::Release);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;
    use std::time::Instant;

    fn wav(frames: u32) -> Vec<u8> {
        let mut bytes = Vec::new();
        bytes.extend(b"RIFF");
        bytes.extend((36 + frames * 4).to_le_bytes());
        bytes.extend(b"WAVEfmt ");
        bytes.extend(16_u32.to_le_bytes());
        bytes.extend(1_u16.to_le_bytes());
        bytes.extend(2_u16.to_le_bytes());
        bytes.extend(48_000_u32.to_le_bytes());
        bytes.extend(192_000_u32.to_le_bytes());
        bytes.extend(4_u16.to_le_bytes());
        bytes.extend(16_u16.to_le_bytes());
        bytes.extend(b"data");
        bytes.extend((frames * 4).to_le_bytes());
        for _ in 0..frames {
            bytes.extend(8192_i16.to_le_bytes());
            bytes.extend((-8192_i16).to_le_bytes());
        }
        bytes
    }

    fn wait_until(mut predicate: impl FnMut() -> bool) {
        let start = Instant::now();
        while !predicate() {
            assert!(start.elapsed() < Duration::from_secs(3), "worker timed out");
            thread::sleep(POLL);
        }
    }

    fn fixture() -> (StreamSource, SyncSender<Packet>, Receiver<SeekCommand>) {
        let (tx, rx) = mpsc::sync_channel(QUEUE_BLOCKS);
        let (control, commands) = mpsc::sync_channel(1);
        (
            StreamSource {
                read_errors: None,
                receiver: rx,
                control,
                shared: Arc::new(Shared::new()),
                format: Format {
                    channels: 2,
                    rate: 48_000,
                    duration: None,
                },
                samples: Vec::new(),
                offset: 0,
                silence_remaining: 0,
            },
            tx,
            commands,
        )
    }

    #[test]
    fn transport_failure_is_visible_even_when_decoder_reports_eof() {
        let (source, _, _) = fixture();
        let errors = Arc::new(Mutex::new(None));
        let source = source.with_read_errors(errors.clone());
        let telemetry = source.telemetry();
        assert!(telemetry.snapshot().error.is_none());
        *errors.lock().unwrap() = Some("Streaming HTTP read failed".into());
        assert_eq!(
            telemetry.snapshot().error.as_deref(),
            Some("Streaming HTTP read failed")
        );
    }

    #[test]
    fn starvation_is_nonblocking_and_does_not_advance_track_time() {
        let (mut source, _tx, _commands) = fixture();
        let telemetry = source.telemetry();
        // Holding the observer mutex proves next() does not acquire it.
        let shared = source.shared.clone();
        let _lock = shared.error.lock().unwrap();
        let start = Instant::now();
        for _ in 0..48_000 {
            assert_eq!(source.next(), Some(0.0));
        }
        assert!(start.elapsed() < Duration::from_secs(1));
        assert_eq!(telemetry.shared.frames.load(Ordering::Acquire), 0);
        assert!(telemetry.shared.buffering.load(Ordering::Acquire));
    }

    #[test]
    fn real_frames_only_and_silence_preserves_channel_alignment() {
        let (mut source, tx, _commands) = fixture();
        assert_eq!(source.next(), Some(0.0));
        tx.send(Packet::Pcm {
            epoch: 0,
            samples: vec![0.25, -0.25],
        })
        .unwrap();
        assert_eq!(source.next(), Some(0.0));
        assert_eq!(source.next(), Some(0.25));
        assert_eq!(source.telemetry().snapshot().position, 0.0);
        assert_eq!(source.next(), Some(-0.25));
        tx.send(Packet::End { epoch: 0 }).unwrap();
        assert!(!source.telemetry().snapshot().ended);
        assert_eq!(source.next(), None);
        let snapshot = source.telemetry().snapshot();
        assert!(snapshot.ended && !snapshot.buffering);
        assert_eq!(snapshot.position, 1.0 / 48_000.0);
    }

    #[test]
    fn seek_fences_local_pcm_queued_pcm_and_old_eof() {
        let (mut source, tx, commands) = fixture();
        tx.send(Packet::Pcm {
            epoch: 0,
            samples: vec![1.0; 4],
        })
        .unwrap();
        assert_eq!(source.next(), Some(1.0));
        tx.send(Packet::Pcm {
            epoch: 0,
            samples: vec![1.0; 4],
        })
        .unwrap();
        tx.send(Packet::End { epoch: 0 }).unwrap();
        source.try_seek(Duration::from_secs(2)).unwrap();
        assert_eq!(commands.recv().unwrap().epoch, 1);
        tx.send(Packet::Pcm {
            epoch: 1,
            samples: vec![0.5; 2],
        })
        .unwrap();
        assert_eq!(source.next(), Some(0.5));
        assert_eq!(source.next(), Some(0.5));
        assert_eq!(source.telemetry().snapshot().position, 2.0 + 1.0 / 48_000.0);
        assert!(!source.telemetry().snapshot().ended);
    }

    #[test]
    fn seek_mailbox_is_bounded_and_failure_does_not_change_epoch() {
        let (mut source, _tx, _commands) = fixture();
        source.try_seek(Duration::from_secs(1)).unwrap();
        assert!(source.try_seek(Duration::from_secs(2)).is_err());
        assert_eq!(source.shared.epoch.load(Ordering::Acquire), 1);
        assert_eq!(source.telemetry().snapshot().position, 1.0);
    }

    #[test]
    fn wav_worker_decodes_finishes_and_can_seek_after_eof() {
        let bytes = wav(2048);
        let length = bytes.len() as u64;
        let mut source = from_reader(Cursor::new(bytes), length, "wav").unwrap();
        assert_eq!(source.channels(), 2);
        assert_eq!(source.sample_rate(), 48_000);
        wait_until(|| {
            for _ in 0..512 {
                if source.next().is_none() {
                    return true;
                }
            }
            false
        });
        assert_eq!(source.telemetry().snapshot().position, 2048.0 / 48_000.0);
        assert!(source.telemetry().snapshot().error.is_none());
        source.try_seek(Duration::ZERO).unwrap();
        wait_until(|| source.next() == Some(0.25));
        assert!(!source.telemetry().snapshot().ended);
    }

    #[test]
    fn drop_cancels_without_joining_full_queue_worker() {
        let bytes = wav(48_000);
        let length = bytes.len() as u64;
        let source = from_reader(Cursor::new(bytes), length, "wav").unwrap();
        let shared = source.shared.clone();
        thread::sleep(Duration::from_millis(30));
        let start = Instant::now();
        drop(source);
        assert!(start.elapsed() < Duration::from_millis(100));
        assert!(shared.cancelled.load(Ordering::Acquire));
    }

    struct GatedReader {
        bytes: Cursor<Vec<u8>>,
        gate: Arc<AtomicBool>,
        blocked: Arc<AtomicBool>,
    }

    impl Read for GatedReader {
        fn read(&mut self, output: &mut [u8]) -> std::io::Result<usize> {
            assert_eq!(thread::current().name(), Some("stream-decoder"));
            while self.gate.load(Ordering::Acquire) {
                self.blocked.store(true, Ordering::Release);
                thread::sleep(POLL);
            }
            self.bytes.read(output)
        }
    }

    impl Seek for GatedReader {
        fn seek(&mut self, position: std::io::SeekFrom) -> std::io::Result<u64> {
            assert_eq!(thread::current().name(), Some("stream-decoder"));
            self.bytes.seek(position)
        }
    }

    #[test]
    fn blocked_reader_does_not_block_callback_or_drop() {
        let bytes = wav(480_000);
        let length = bytes.len() as u64;
        let gate = Arc::new(AtomicBool::new(false));
        let blocked = Arc::new(AtomicBool::new(false));
        let mut source = from_reader(
            GatedReader {
                bytes: Cursor::new(bytes),
                gate: gate.clone(),
                blocked: blocked.clone(),
            },
            length,
            "wav",
        )
        .unwrap();
        gate.store(true, Ordering::Release);
        wait_until(|| {
            for _ in 0..8192 {
                assert!(source.next().is_some());
            }
            blocked.load(Ordering::Acquire) && source.telemetry().snapshot().buffering
        });
        let position = source.telemetry().snapshot().position;
        for _ in 0..1024 {
            assert_eq!(source.next(), Some(0.0));
        }
        assert_eq!(source.telemetry().snapshot().position, position);
        let start = Instant::now();
        drop(source);
        assert!(start.elapsed() < Duration::from_millis(100));
        // Allow the cancelled worker to return from the deliberately blocked read.
        gate.store(false, Ordering::Release);
    }

    #[test]
    fn invalid_reader_and_metadata_are_rejected() {
        assert!(from_reader(Cursor::new(vec![0; 32]), 32, "wav").is_err());
        assert!(from_reader(Cursor::new(Vec::<u8>::new()), 0, "wav").is_err());
        assert!(from_reader(Cursor::new(vec![0; 32]), 32, "../wav").is_err());
    }
}
