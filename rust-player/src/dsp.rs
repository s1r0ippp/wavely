//! Native EQ, night compression and position-based track fades. The caller supplies
//! the frontend's effective EQ curve and per-source normalization gain.
use rodio::{source::SeekError, Source};
use serde::Deserialize;
use serde_json::Value;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

const BANDS: usize = 10;
const MAX_CHANNELS: usize = 32;
const BLOCK_FRAMES: usize = 1024;
const FREQUENCIES: [f64; BANDS] = [
    31., 62., 125., 250., 500., 1000., 2000., 4000., 8000., 16000.,
];
const Q: f64 = 1.1;

pub(crate) fn normalization_gain(gain: f32) -> Result<f32, String> {
    if !gain.is_finite() {
        return Err("Normalization gain must be finite".into());
    }
    Ok(gain.clamp(0.125, 2.82))
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Settings {
    pub eq_enabled: bool,
    /// Effective band gains in dB, bounded to the frontend's +/-12 dB range.
    pub gains: [f32; BANDS],
    pub night_mode: bool,
    /// Track fade length in seconds; zero disables the envelope.
    pub fade: f32,
}

impl Settings {
    /// Parse a frontend effects payload. Unrelated effects fields are ignored;
    /// the caller must resolve dynamic EQ before supplying these gains.
    pub fn parse(value: Value) -> Result<Self, String> {
        if !value.is_object() {
            return Err("DSP settings must be an object".to_owned());
        }
        let mut settings: Self = serde_json::from_value(value)
            .map_err(|error| format!("Invalid DSP settings: {error}"))?;
        settings.sanitize();
        Ok(settings)
    }

    fn sanitize(&mut self) {
        if ![0.0, 2.0, 4.0, 6.0, 8.0, 12.0].contains(&self.fade) {
            self.fade = 0.0;
        }
        for gain in &mut self.gains {
            *gain = if gain.is_finite() {
                gain.clamp(-12.0, 12.0)
            } else {
                0.0
            };
        }
    }
}

#[derive(Clone, Copy)]
struct Coefficients {
    b0: f64,
    b1: f64,
    b2: f64,
    a1: f64,
    a2: f64,
}

impl Coefficients {
    const IDENTITY: Self = Self {
        b0: 1.0,
        b1: 0.0,
        b2: 0.0,
        a1: 0.0,
        a2: 0.0,
    };

    fn new(band: usize, gain: f32, sample_rate: u32) -> Self {
        if gain == 0.0 || sample_rate == 0 {
            return Self::IDENTITY;
        }
        let frequency = FREQUENCIES[band].min(f64::from(sample_rate) * 0.5 * 0.9);
        let omega = std::f64::consts::TAU * frequency / f64::from(sample_rate);
        let (sin, cos) = omega.sin_cos();
        let a = 10.0_f64.powf(f64::from(gain) / 40.0);
        let alpha = sin / (2.0 * Q);
        let beta = 2.0 * a.sqrt() * alpha;
        // RBJ cookbook, with a common Q of 1.1, including the shelf edges.
        let (b0, b1, b2, a0, a1, a2) = match band {
            0 => (
                a * ((a + 1.0) - (a - 1.0) * cos + beta),
                2.0 * a * ((a - 1.0) - (a + 1.0) * cos),
                a * ((a + 1.0) - (a - 1.0) * cos - beta),
                (a + 1.0) + (a - 1.0) * cos + beta,
                -2.0 * ((a - 1.0) + (a + 1.0) * cos),
                (a + 1.0) + (a - 1.0) * cos - beta,
            ),
            9 => (
                a * ((a + 1.0) + (a - 1.0) * cos + beta),
                -2.0 * a * ((a - 1.0) + (a + 1.0) * cos),
                a * ((a + 1.0) + (a - 1.0) * cos - beta),
                (a + 1.0) - (a - 1.0) * cos + beta,
                2.0 * ((a - 1.0) - (a + 1.0) * cos),
                (a + 1.0) - (a - 1.0) * cos - beta,
            ),
            _ => (
                1.0 + alpha * a,
                -2.0 * cos,
                1.0 - alpha * a,
                1.0 + alpha / a,
                -2.0 * cos,
                1.0 - alpha / a,
            ),
        };
        Self {
            b0: b0 / a0,
            b1: b1 / a0,
            b2: b2 / a0,
            a1: a1 / a0,
            a2: a2 / a0,
        }
    }
}

#[derive(Clone, Copy, Default)]
struct Delay {
    z1: f64,
    z2: f64,
}

impl Delay {
    fn process(&mut self, input: f64, c: Coefficients) -> f64 {
        let output = c.b0 * input + self.z1;
        self.z1 = clean(c.b1 * input - c.a1 * output + self.z2);
        self.z2 = clean(c.b2 * input - c.a2 * output);
        if output.is_finite() {
            output
        } else {
            *self = Self::default();
            0.0
        }
    }
}

fn clean(value: f64) -> f64 {
    if value.is_finite() && value.abs() >= 1e-30 {
        value
    } else {
        0.0
    }
}

/// Interleaved f32 source with independent EQ state for up to 32 channels.
/// Unsupported channel counts bypass effects (nonfinite input is still silenced).
/// Control contention never blocks the audio thread: a missed snapshot is retried
/// at the next block, using the last valid settings in the meantime.
pub struct DspSource<S> {
    source: S,
    control: Arc<Mutex<Settings>>,
    settings: Settings,
    gains: [f32; BANDS],
    coefficients: [Coefficients; BANDS],
    delays: [[Delay; BANDS]; MAX_CHANNELS],
    channels: u16,
    sample_rate: u32,
    channel: usize,
    frames: usize,
    position_frames: u64,
    fade_gain: f64,
    envelope: f64,
    frame_peak: f64,
    compressor_gain: f64,
    attack: f64,
    release: f64,
    tap: Option<crate::spectrum::Tap>,
    gain: Arc<AtomicU32>,
    trim: f64,
    trim_easing: f64,
}

impl<S: Source<Item = f32>> DspSource<S> {
    pub fn new(source: S, control: Arc<Mutex<Settings>>) -> Self {
        let channels = source.channels();
        let sample_rate = source.sample_rate();
        let mut result = Self {
            source,
            control,
            settings: Settings::default(),
            gains: [0.0; BANDS],
            coefficients: [Coefficients::IDENTITY; BANDS],
            delays: [[Delay::default(); BANDS]; MAX_CHANNELS],
            channels,
            sample_rate,
            channel: 0,
            frames: 0,
            position_frames: 0,
            fade_gain: 1.0,
            envelope: 0.0,
            frame_peak: 0.0,
            compressor_gain: 1.0,
            attack: 0.0,
            release: 0.0,
            tap: None,
            gain: Arc::new(AtomicU32::new(1.0_f32.to_bits())),
            trim: 1.0,
            trim_easing: 0.0,
        };
        result.configure_rate();
        result.snapshot(true);
        result
    }

    pub fn with_gain(mut self, gain: Arc<AtomicU32>) -> Self {
        self.gain = gain;
        self
    }

    pub fn with_tap(mut self, tap: crate::spectrum::Tap) -> Self {
        self.tap = Some(tap);
        self
    }

    fn configure_rate(&mut self) {
        let rate = f64::from(self.sample_rate.max(1));
        self.trim_easing = 1.0 - (-1.0 / (rate * 1.5)).exp();
        self.attack = (-1.0 / (rate * 0.010)).exp();
        self.release = (-1.0 / (rate * 0.250)).exp();
    }

    fn reset(&mut self) {
        if let Some(tap) = &mut self.tap {
            tap.reset();
        }
        self.delays = [[Delay::default(); BANDS]; MAX_CHANNELS];
        self.channel = 0;
        self.frames = 0;
        self.envelope = 0.0;
        self.frame_peak = 0.0;
        self.compressor_gain = 1.0;
    }

    fn snapshot(&mut self, immediate: bool) {
        if let Ok(settings) = self.control.try_lock() {
            self.settings = settings.clone();
        }
        // Also validate direct Rust writes to the shared public settings.
        self.settings.sanitize();
        let easing = if immediate {
            1.0
        } else {
            1.0 - (-(BLOCK_FRAMES as f64) / (f64::from(self.sample_rate.max(1)) * 0.020)).exp()
        } as f32;
        for band in 0..BANDS {
            let target = if self.settings.eq_enabled {
                self.settings.gains[band]
            } else {
                0.0
            };
            let previous = self.gains[band];
            let mut next = previous + (target - previous) * easing;
            if !self.settings.eq_enabled || (next - target).abs() < 0.001 {
                next = target;
            }
            if immediate || next != previous {
                self.gains[band] = next;
                self.coefficients[band] = Coefficients::new(band, next, self.sample_rate);
                if next == 0.0 {
                    for channel in &mut self.delays {
                        channel[band] = Delay::default();
                    }
                }
            }
        }
        if !self.settings.night_mode {
            self.envelope = 0.0;
            self.compressor_gain = 1.0;
            self.frame_peak = 0.0;
        }
    }

    fn track_fade_gain(&self) -> f64 {
        let seconds = f64::from(self.settings.fade);
        if seconds == 0.0 || self.sample_rate == 0 {
            return 1.0;
        }
        let Some(duration) = self.source.total_duration() else {
            return 1.0;
        };
        let duration = duration.as_secs_f64();
        if duration < 4.0 * seconds {
            return 1.0;
        }
        let position = self.position_frames as f64 / f64::from(self.sample_rate);
        let fade_in = (position / seconds).min(1.0);
        let fade_out = ((duration - position) / seconds).clamp(0.0, 1.0);
        fade_in.min(fade_out).powf(1.5)
    }

    fn finish_frame(&mut self) {
        if self.settings.night_mode {
            let smoothing = if self.frame_peak > self.envelope {
                self.attack
            } else {
                self.release
            };
            self.envelope = clean(smoothing * self.envelope + (1.0 - smoothing) * self.frame_peak);
            const THRESHOLD: f64 = 0.063_095_734_448_019_33; // -24 dBFS
            self.compressor_gain = if self.envelope > THRESHOLD {
                (self.envelope / THRESHOLD).powf(-0.75) // 4:1, no makeup gain
            } else {
                1.0
            };
        }
        self.frame_peak = 0.0;
        self.channel = 0;
        self.frames = (self.frames + 1) % BLOCK_FRAMES;
        self.position_frames = self.position_frames.saturating_add(1);
    }
}

impl<S: Source<Item = f32>> Iterator for DspSource<S> {
    type Item = f32;

    fn next(&mut self) -> Option<f32> {
        // Inspect format before consuming a sample: metadata may advance at a span boundary.
        let channels = self.source.channels();
        let sample_rate = self.source.sample_rate();
        if channels != self.channels || sample_rate != self.sample_rate {
            self.position_frames = (self.position_frames as f64 * f64::from(sample_rate)
                / f64::from(self.sample_rate.max(1))) as u64;
            self.channels = channels;
            self.sample_rate = sample_rate;
            self.reset();
            self.configure_rate();
            self.snapshot(true);
        }
        let input = self.source.next()?;
        if let Some(tap) = &mut self.tap {
            tap.sample(input, self.channel, self.channels, self.sample_rate);
        }
        if self.channel == 0 {
            if self.frames == 0 {
                self.snapshot(false);
            }
            self.fade_gain = self.track_fade_gain();
            let target = normalization_gain(f32::from_bits(self.gain.load(Ordering::Relaxed)))
                .unwrap_or(1.0) as f64;
            self.trim += (target - self.trim) * self.trim_easing;
            if (target - self.trim).abs() < 1e-9 {
                self.trim = target;
            }
        }
        let mut output = if input.is_finite() {
            f64::from(input)
        } else {
            0.0
        };
        let trim_active = self.trim != 1.0;
        if trim_active {
            output *= self.trim;
        }
        let supported = (1..=MAX_CHANNELS).contains(&usize::from(self.channels));
        let eq_active = self.settings.eq_enabled && self.gains.iter().any(|gain| *gain != 0.0);
        if supported {
            if eq_active {
                for band in 0..BANDS {
                    if self.gains[band] != 0.0 {
                        output = self.delays[self.channel][band]
                            .process(output, self.coefficients[band]);
                    }
                }
            }
            if self.settings.night_mode {
                self.frame_peak = self.frame_peak.max(output.abs());
                // Previous complete frame's detector gives identical gain to all channels.
                output *= self.compressor_gain;
            }
            // Keep the detector independent of the fade and retain the final limiter.
            // Unity bypass preserves the previous output bits, including signed zero.
            if self.fade_gain != 1.0 {
                output *= self.fade_gain;
            }
            if eq_active || self.settings.night_mode || trim_active {
                output = if !output.is_finite() {
                    0.0
                } else if output.abs() >= 1.0 {
                    output.signum() * 0.999
                } else {
                    output
                };
            }
        }
        if !supported && trim_active {
            output = if output.is_finite() {
                output.clamp(-0.999, 0.999)
            } else {
                0.0
            };
        }
        self.channel += 1;
        if self.channel >= usize::from(self.channels).max(1) {
            self.finish_frame();
        }
        Some(output as f32)
    }

    fn size_hint(&self) -> (usize, Option<usize>) {
        self.source.size_hint()
    }
}

impl<S: Source<Item = f32>> Source for DspSource<S> {
    fn current_span_len(&self) -> Option<usize> {
        self.source.current_span_len()
    }

    fn channels(&self) -> u16 {
        self.source.channels()
    }

    fn sample_rate(&self) -> u32 {
        self.source.sample_rate()
    }

    fn total_duration(&self) -> Option<Duration> {
        self.source.total_duration()
    }

    fn try_seek(&mut self, position: Duration) -> Result<(), SeekError> {
        let result = self.source.try_seek(position);
        // Even a failed seek may have disturbed the underlying decoder.
        self.reset();
        self.channels = self.source.channels();
        self.sample_rate = self.source.sample_rate();
        self.configure_rate();
        if result.is_ok() {
            let position = self
                .source
                .total_duration()
                .map_or(position, |duration| position.min(duration));
            self.position_frames = (position.as_secs_f64() * f64::from(self.sample_rate)) as u64;
        }
        self.snapshot(true);
        result
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use rodio::buffer::SamplesBuffer;
    use serde_json::json;

    fn wrap(samples: Vec<f32>, channels: u16, settings: Settings) -> DspSource<SamplesBuffer> {
        DspSource::new(
            SamplesBuffer::new(channels, 48000, samples),
            Arc::new(Mutex::new(settings)),
        )
    }

    fn sine(frequency: f64, frames: usize) -> Vec<f32> {
        (0..frames)
            .map(|frame| {
                (0.05 * (std::f64::consts::TAU * frequency * frame as f64 / 48000.0).sin()) as f32
            })
            .collect()
    }

    fn rms(samples: &[f32]) -> f64 {
        (samples.iter().map(|x| f64::from(*x).powi(2)).sum::<f64>() / samples.len() as f64).sqrt()
    }

    #[test]
    fn spectrum_taps_raw_signal_before_eq_compression_and_output_gain() {
        let spectrum = crate::spectrum::Spectrum::new();
        let tap = spectrum.tap(9, 48000);
        let input = sine(1000.0, crate::spectrum::FFT_SIZE);
        let expected = rms(&input);
        let mut gains = [0.0; BANDS];
        gains[5] = 12.0;
        let source = wrap(
            input,
            1,
            Settings {
                eq_enabled: true,
                gains,
                night_mode: true,
                ..Settings::default()
            },
        )
        .with_gain(Arc::new(AtomicU32::new(0.125_f32.to_bits())))
        .with_tap(tap);
        spectrum.set_active(true);
        // Rodio applies user volume/mute outside DspSource.
        let output: Vec<_> = source.amplify(0.0).collect();
        assert!(output.iter().all(|sample| *sample == 0.0));
        let deadline = std::time::Instant::now() + Duration::from_secs(3);
        while spectrum.snapshot().sequence == 0 && std::time::Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(5));
        }
        let snapshot = spectrum.snapshot();
        assert!(snapshot.sequence > 0);
        assert!((f64::from(snapshot.rms) - expected).abs() < 0.00001);
    }

    #[test]
    fn normalization_defaults_are_bit_exact_and_clamps_are_finite() {
        let input = vec![-0.0, 0.0, 0.125, -0.5, 1.5, -1.5];
        let source = wrap(input.clone(), 2, Settings::default());
        assert_eq!(f32::from_bits(source.gain.load(Ordering::Relaxed)), 1.0);
        let output: Vec<_> = source.collect();
        assert_eq!(
            input.iter().map(|x| x.to_bits()).collect::<Vec<_>>(),
            output.iter().map(|x| x.to_bits()).collect::<Vec<_>>()
        );
        assert_eq!(normalization_gain(-10.0).unwrap(), 0.125);
        assert_eq!(normalization_gain(100.0).unwrap(), 2.82);
        for gain in [f32::NAN, f32::INFINITY, f32::NEG_INFINITY] {
            assert!(normalization_gain(gain).is_err());
        }
    }

    #[test]
    fn normalization_smooths_per_frame_and_limits_when_active() {
        let gain = Arc::new(AtomicU32::new(2.0_f32.to_bits()));
        let mut source =
            wrap(vec![0.1; 48000 * 3 * 2], 2, Settings::default()).with_gain(gain.clone());
        let first = source.next().unwrap();
        assert!(first > 0.1 && first < 0.10001);
        assert_eq!(first, source.next().unwrap());
        for _ in 1..72000 {
            let left = source.next().unwrap();
            assert_eq!(left, source.next().unwrap());
        }
        assert!((source.trim - (2.0 - (-1.0_f64).exp())).abs() < 1e-9);
        let mut loud = wrap(vec![10.0; 4], 2, Settings::default()).with_gain(gain.clone());
        assert!(loud.all(|sample| sample.is_finite() && sample.abs() <= 0.999));
        gain.store(f32::NAN.to_bits(), Ordering::Relaxed);
        assert!(source.all(|sample| sample.is_finite()));
    }

    #[test]
    fn normalization_handles_are_per_source_and_new_sources_reset_to_unity() {
        let settings = Arc::new(Mutex::new(Settings::default()));
        let outgoing_gain = Arc::new(AtomicU32::new(0.5_f32.to_bits()));
        let current_gain = Arc::new(AtomicU32::new(1.0_f32.to_bits()));
        let buffer = || SamplesBuffer::new(2, 48000, vec![0.1; 8]);
        let mut outgoing =
            DspSource::new(buffer(), settings.clone()).with_gain(outgoing_gain.clone());
        let mut current =
            DspSource::new(buffer(), settings.clone()).with_gain(current_gain.clone());
        assert_eq!(current.next(), Some(0.1));
        current_gain.store(2.0_f32.to_bits(), Ordering::Relaxed);
        assert!(outgoing.next().unwrap() < 0.1);
        assert_eq!(f32::from_bits(outgoing_gain.load(Ordering::Relaxed)), 0.5);
        assert!(!Arc::ptr_eq(&outgoing.gain, &current.gain));
        assert_eq!(DspSource::new(buffer(), settings).next(), Some(0.1));
    }

    #[test]
    fn parses_effective_payload_and_validates() {
        let parsed = Settings::parse(json!({
            "eqEnabled": true, "gains": [99, -99, 0, 1, 2, 3, 4, 5, 6, 7],
            "nightMode": true, "normalize": true, "dynamic": true, "fade": 4
        }))
        .unwrap();
        assert!(parsed.eq_enabled && parsed.night_mode);
        assert_eq!(parsed.fade, 4.0);
        assert_eq!(Settings::parse(json!({})).unwrap().fade, 0.0);
        for fade in [0.0, 2.0, 4.0, 6.0, 8.0, 12.0] {
            assert_eq!(Settings::parse(json!({"fade": fade})).unwrap().fade, fade);
        }
        for fade in [-2.0, 1.0, 3.0, 13.0, f32::MAX] {
            assert_eq!(Settings::parse(json!({"fade": fade})).unwrap().fade, 0.0);
        }
        for fade in [f32::NAN, f32::INFINITY, f32::NEG_INFINITY] {
            let mut settings = Settings {
                fade,
                ..Settings::default()
            };
            settings.sanitize();
            assert_eq!(settings.fade, 0.0);
        }
        assert_eq!(&parsed.gains[..2], &[12.0, -12.0]);
        assert_eq!(Settings::parse(json!({})).unwrap().gains, [0.0; BANDS]);
        for invalid in [
            json!(null),
            json!([]),
            json!({"gains": [0]}),
            json!({"eqEnabled": 1}),
            json!({"nightMode": null}),
            json!({"fade": "2"}),
            json!({"fade": null}),
        ] {
            assert!(Settings::parse(invalid).is_err());
        }
    }

    #[test]
    fn disabled_and_flat_are_bit_exact() {
        let input = vec![-0.0, 0.0, 0.001, -0.25, 0.98, 0.9999, 1.5, -2.0];
        for enabled in [false, true] {
            let settings = Settings {
                eq_enabled: enabled,
                ..Settings::default()
            };
            let output: Vec<_> = wrap(input.clone(), 2, settings).collect();
            assert_eq!(
                output.iter().map(|x| x.to_bits()).collect::<Vec<_>>(),
                input.iter().map(|x| x.to_bits()).collect::<Vec<_>>()
            );
        }
    }

    #[test]
    fn one_khz_band_boosts_and_cuts() {
        let input = sine(1000.0, 48000);
        for gain in [-6.0, 6.0] {
            let mut settings = Settings {
                eq_enabled: true,
                ..Settings::default()
            };
            settings.gains[5] = gain;
            let output: Vec<_> = wrap(input.clone(), 1, settings).collect();
            let ratio = rms(&output[24000..]) / rms(&input[24000..]);
            assert!(
                (ratio - 10.0_f64.powf(f64::from(gain) / 20.0)).abs() < 0.01,
                "gain {gain}, ratio {ratio}"
            );
        }
    }

    #[test]
    fn shelf_edges_boost_and_cut() {
        for (band, frequency) in [(0, 5.0), (9, 22000.0)] {
            let input = sine(frequency, 96000);
            for gain in [-6.0, 6.0] {
                let mut settings = Settings {
                    eq_enabled: true,
                    ..Settings::default()
                };
                settings.gains[band] = gain;
                let output: Vec<_> = wrap(input.clone(), 1, settings).collect();
                let ratio = rms(&output[48000..]) / rms(&input[48000..]);
                assert!(if gain > 0.0 {
                    ratio > 1.8
                } else {
                    ratio < 0.56
                });
            }
        }
    }

    #[test]
    fn stereo_filters_are_independent() {
        let settings = Settings {
            eq_enabled: true,
            gains: [6.0; BANDS],
            ..Settings::default()
        };
        for excited in [0, 1] {
            let mut input = vec![0.0; 8192];
            input[excited] = 0.1;
            let output: Vec<_> = wrap(input, 2, settings.clone()).collect();
            assert!(output
                .iter()
                .skip(1 - excited)
                .step_by(2)
                .all(|x| *x == 0.0));
            assert!(output.iter().skip(excited).step_by(2).any(|x| *x != 0.0));
        }
    }

    #[test]
    fn compressor_is_linked_and_releases() {
        let mut input = Vec::new();
        for frame in 0..96000 {
            let left = if frame < 48000 { 0.5 } else { 0.0 };
            input.extend([left, left * 0.25]);
        }
        let settings = Settings {
            night_mode: true,
            ..Settings::default()
        };
        let mut dsp = wrap(input, 2, settings);
        for frame in 0..48000 {
            let left = dsp.next().unwrap();
            let right = dsp.next().unwrap();
            assert_eq!(right, left * 0.25);
            if frame == 47999 {
                assert!(left < 0.12 && left > 0.09);
            }
        }
        let envelope = dsp.envelope;
        assert!(dsp.by_ref().all(|x| x == 0.0));
        assert!(dsp.envelope < envelope * 0.02);
    }

    #[test]
    fn controls_are_snapshotted_per_1024_frames_without_blocking() {
        let control = Arc::new(Mutex::new(Settings::default()));
        let source = SamplesBuffer::new(2, 48000, vec![0.5; 8192]);
        let mut dsp = DspSource::new(source, control.clone());
        assert_eq!(dsp.next(), Some(0.5));
        control.lock().unwrap().night_mode = true;
        for _ in 1..BLOCK_FRAMES * 2 {
            assert_eq!(dsp.next(), Some(0.5));
        }
        assert!(!dsp.settings.night_mode);
        dsp.next();
        assert!(dsp.settings.night_mode);
        let guard = control.lock().unwrap();
        for _ in 0..BLOCK_FRAMES * 2 {
            assert!(dsp.next().unwrap().is_finite());
        }
        drop(guard);
    }

    #[test]
    fn gain_changes_ease_and_disabling_is_exact() {
        let control = Arc::new(Mutex::new(Settings {
            eq_enabled: true,
            ..Settings::default()
        }));
        let mut dsp = DspSource::new(
            SamplesBuffer::new(1, 48000, vec![0.01; 4096]),
            control.clone(),
        );
        dsp.next();
        control.lock().unwrap().gains[5] = 12.0;
        for _ in 1..BLOCK_FRAMES {
            dsp.next();
        }
        dsp.next();
        assert!(dsp.gains[5] > 0.0 && dsp.gains[5] < 12.0);
        control.lock().unwrap().eq_enabled = false;
        for _ in 1..BLOCK_FRAMES {
            dsp.next();
        }
        assert_eq!(dsp.next(), Some(0.01));
        assert_eq!(dsp.gains, [0.0; BANDS]);
    }

    #[test]
    fn extremes_low_rates_and_all_supported_channels_stay_finite() {
        for channels in [1, 2, 32, 33] {
            for rate in [1, 8000, 48000, 192000] {
                let settings = Settings {
                    eq_enabled: true,
                    gains: [f32::MAX; BANDS],
                    night_mode: true,
                    ..Settings::default()
                };
                let data = [
                    f32::MAX,
                    -f32::MAX,
                    f32::NAN,
                    f32::INFINITY,
                    f32::NEG_INFINITY,
                    1e-40,
                    0.0,
                ]
                .repeat(1024);
                let source = SamplesBuffer::new(channels, rate, data);
                let dsp = DspSource::new(source, Arc::new(Mutex::new(settings)));
                assert!(dsp.into_iter().all(|x| x.is_finite()));
            }
        }
        let settings = Settings {
            eq_enabled: true,
            gains: [f32::NAN; BANDS],
            ..Settings::default()
        };
        assert_eq!(wrap(vec![0.1], 1, settings).next(), Some(0.1));
    }

    struct TestSource {
        samples: SamplesBuffer,
        duration: Option<Duration>,
        fail_seek: bool,
    }

    impl Iterator for TestSource {
        type Item = f32;
        fn next(&mut self) -> Option<f32> {
            self.samples.next()
        }
    }

    impl Source for TestSource {
        fn current_span_len(&self) -> Option<usize> {
            self.samples.current_span_len()
        }
        fn channels(&self) -> u16 {
            self.samples.channels()
        }
        fn sample_rate(&self) -> u32 {
            self.samples.sample_rate()
        }
        fn total_duration(&self) -> Option<Duration> {
            self.duration
        }
        fn try_seek(&mut self, position: Duration) -> Result<(), SeekError> {
            if self.fail_seek {
                Err(SeekError::NotSupported {
                    underlying_source: "TestSource",
                })
            } else {
                self.samples.try_seek(position)
            }
        }
    }

    fn fade_source(channels: u16, duration: Option<Duration>, fade: f32) -> DspSource<TestSource> {
        DspSource::new(
            TestSource {
                samples: SamplesBuffer::new(
                    channels,
                    1000,
                    vec![0.5; 8000 * usize::from(channels)],
                ),
                duration,
                fail_seek: false,
            },
            Arc::new(Mutex::new(Settings {
                fade,
                ..Settings::default()
            })),
        )
    }

    #[test]
    fn fade_matches_old_envelope_per_interleaved_frame() {
        for channels in [1, 2, 6] {
            let mut dsp = fade_source(channels, Some(Duration::from_secs(8)), 2.0);
            for frame in 0..8000 {
                let position = frame as f64 / 1000.0;
                let expected = (0.5
                    * (position / 2.0)
                        .min(1.0)
                        .min(((8.0 - position) / 2.0).clamp(0.0, 1.0))
                        .powf(1.5)) as f32;
                for _ in 0..channels {
                    assert_eq!(dsp.next(), Some(expected), "frame {frame}");
                }
                assert_eq!(dsp.position_frames, frame + 1);
            }
            assert_eq!(dsp.next(), None);
        }
    }

    #[test]
    fn fade_bypasses_unknown_short_and_disabled_sources_bit_exactly() {
        for (duration, fade) in [
            (None, 2.0),
            (Some(Duration::from_millis(7999)), 2.0),
            (Some(Duration::from_secs(8)), 0.0),
            (Some(Duration::from_secs(8)), 3.0),
        ] {
            let mut dsp = fade_source(2, duration, fade);
            let input = [-0.0_f32, 0.0, 0.9999, -2.0].repeat(100);
            dsp.source.samples = SamplesBuffer::new(2, 1000, input.clone());
            let output: Vec<_> = dsp.map(f32::to_bits).collect();
            assert_eq!(
                output,
                input.into_iter().map(f32::to_bits).collect::<Vec<_>>()
            );
        }
    }

    #[test]
    fn fade_seek_uses_absolute_position_only_on_success() {
        let mut dsp = fade_source(2, Some(Duration::from_secs(8)), 2.0);
        assert_eq!(dsp.next(), Some(0.0));
        assert_eq!(dsp.next(), Some(0.0));
        dsp.try_seek(Duration::from_secs(1)).unwrap();
        assert_eq!(dsp.position_frames, 1000);
        let expected = (0.5 * 0.5_f64.powf(1.5)) as f32;
        assert_eq!(dsp.next(), Some(expected));
        assert_eq!(dsp.next(), Some(expected));
        dsp.try_seek(Duration::from_secs(7)).unwrap();
        assert_eq!(dsp.next(), Some(expected));
        assert_eq!(dsp.next(), Some(expected));
        let position = dsp.position_frames;
        dsp.source.fail_seek = true;
        assert!(dsp.try_seek(Duration::ZERO).is_err());
        assert_eq!(dsp.position_frames, position);
        dsp.source.fail_seek = false;
        dsp.try_seek(Duration::ZERO).unwrap();
        assert_eq!(dsp.next(), Some(0.0));
        assert_eq!(
            fade_source(2, Some(Duration::from_secs(8)), 2.0).position_frames,
            0
        );
    }

    #[test]
    fn fade_updates_at_block_boundary_without_locking_or_channel_skew() {
        let mut dsp = fade_source(2, Some(Duration::from_secs(8)), 0.0);
        assert_eq!(dsp.next(), Some(0.5));
        dsp.control.lock().unwrap().fade = 2.0;
        for _ in 1..BLOCK_FRAMES * 2 {
            assert_eq!(dsp.next(), Some(0.5));
        }
        let expected = (0.5 * (BLOCK_FRAMES as f64 / 2000.0).powf(1.5)) as f32;
        assert_eq!(dsp.next(), Some(expected));
        dsp.control.lock().unwrap().fade = 0.0;
        assert_eq!(dsp.next(), Some(expected));
        let control = dsp.control.clone();
        let guard = control.lock().unwrap();
        for _ in 0..BLOCK_FRAMES * 2 {
            assert!(dsp.next().unwrap().is_finite());
        }
        assert_eq!(dsp.settings.fade, 2.0);
        drop(guard);
        for _ in 1..BLOCK_FRAMES {
            dsp.next();
            dsp.next();
        }
        assert_eq!(dsp.next(), Some(0.5));
        assert_eq!(dsp.settings.fade, 0.0);
    }

    #[test]
    fn delegates_metadata_and_seek_resets_processing() {
        let mut samples = vec![0.0; 96000];
        samples[0] = 0.1;
        let settings = Settings {
            eq_enabled: true,
            gains: [6.0; BANDS],
            night_mode: true,
            ..Settings::default()
        };
        let source = SamplesBuffer::new(2, 48000, samples);
        let span = source.current_span_len();
        let hint = source.size_hint();
        let mut dsp = DspSource::new(source, Arc::new(Mutex::new(settings)));
        assert_eq!(dsp.current_span_len(), span);
        assert_eq!(dsp.size_hint(), hint);
        assert_eq!(dsp.channels(), 2);
        assert_eq!(dsp.sample_rate(), 48000);
        assert_eq!(dsp.total_duration(), Some(Duration::from_secs(1)));
        let first: Vec<_> = dsp.by_ref().take(32).collect();
        dsp.try_seek(Duration::ZERO).unwrap();
        assert_eq!(dsp.by_ref().take(32).collect::<Vec<_>>(), first);
        dsp.try_seek(Duration::from_millis(500)).unwrap();
        assert!(dsp.take(1024).all(|x| x == 0.0));
    }
}
