use rustfft::{num_complex::Complex, FftPlanner};
use serde::Serialize;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc::{self, SyncSender};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

pub const FFT_SIZE: usize = 2048;
const BINS: usize = FFT_SIZE / 2;

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Snapshot {
    pub bins: Vec<u8>,
    pub sample_rate: u32,
    pub fft_size: usize,
    pub rms: f32,
    pub sequence: u64,
    pub token: u64,
}

impl Default for Snapshot {
    fn default() -> Self {
        Self {
            bins: vec![0; BINS],
            sample_rate: 44100,
            fft_size: FFT_SIZE,
            rms: 0.0,
            sequence: 0,
            token: 0,
        }
    }
}

struct State {
    source: AtomicU64,
    revision: AtomicU64,
    active: AtomicBool,
    latest: Mutex<(Snapshot, Instant)>,
}

struct Block {
    samples: [f32; FFT_SIZE],
    rate: u32,
    source: u64,
    revision: u64,
}

#[derive(Clone)]
pub struct Spectrum {
    state: Arc<State>,
    sender: SyncSender<Block>,
}

impl Spectrum {
    pub fn new() -> Self {
        let state = Arc::new(State {
            source: AtomicU64::new(0),
            revision: AtomicU64::new(0),
            active: AtomicBool::new(false),
            latest: Mutex::new((Snapshot::default(), Instant::now())),
        });
        let (sender, receiver) = mpsc::sync_channel::<Block>(2);
        let worker = state.clone();
        // This worker has no device dependency and exits when the last sender is dropped.
        let _ = std::thread::Builder::new()
            .name("spectrum-fft".into())
            .spawn(move || {
                let fft = FftPlanner::<f32>::new().plan_fft_forward(FFT_SIZE);
                let mut buffer = vec![Complex::default(); FFT_SIZE];
                let mut scratch = vec![Complex::default(); fft.get_inplace_scratch_len()];
                let window: Vec<f32> = (0..FFT_SIZE)
                    .map(|i| 0.5 - 0.5 * (std::f32::consts::TAU * i as f32 / FFT_SIZE as f32).cos())
                    .collect();
                for block in receiver {
                    if !worker.accepts(&block) {
                        continue;
                    }
                    let rms = transform(
                        &block.samples,
                        &window,
                        &mut buffer,
                        &mut scratch,
                        fft.as_ref(),
                    );
                    let bins = buffer[..BINS]
                        .iter()
                        .map(|value| {
                            let magnitude = value.norm() * 2.0 / FFT_SIZE as f32;
                            let db = 20.0 * magnitude.max(1e-10).log10();
                            ((db + 100.0) * (255.0 / 70.0)).clamp(0.0, 255.0) as u8
                        })
                        .collect();
                    if let Ok(mut latest) = worker.latest.lock() {
                        if worker.accepts(&block) {
                            let sequence = latest.0.sequence.wrapping_add(1);
                            *latest = (
                                Snapshot {
                                    bins,
                                    sample_rate: block.rate,
                                    fft_size: FFT_SIZE,
                                    rms,
                                    sequence,
                                    token: block.source,
                                },
                                Instant::now(),
                            );
                        }
                    }
                }
            });
        Self { state, sender }
    }

    pub fn tap(&self, token: u64, rate: u32) -> Tap {
        self.state.source.store(token, Ordering::SeqCst);
        self.set_active(false);
        if let Ok(mut latest) = self.state.latest.lock() {
            latest.0.sample_rate = rate;
            latest.0.token = token;
        }
        Tap {
            spectrum: self.clone(),
            source: token,
            revision: 0,
            samples: [0.0; FFT_SIZE],
            length: 0,
            sum: 0.0,
        }
    }

    pub fn set_active(&self, active: bool) {
        self.state.active.store(false, Ordering::SeqCst);
        self.state.revision.fetch_add(1, Ordering::SeqCst);
        if let Ok(mut latest) = self.state.latest.lock() {
            latest.0.bins.fill(0);
            latest.0.rms = 0.0;
        }
        self.state.active.store(active, Ordering::SeqCst);
    }

    pub fn snapshot(&self) -> Snapshot {
        let latest = self.state.latest.lock().unwrap_or_else(|e| e.into_inner());
        let mut snapshot = latest.0.clone();
        if !self.state.active.load(Ordering::SeqCst)
            || latest.1.elapsed() > Duration::from_millis(500)
        {
            snapshot.bins.fill(0);
            snapshot.rms = 0.0;
        }
        snapshot
    }
}

impl State {
    fn accepts(&self, block: &Block) -> bool {
        self.active.load(Ordering::SeqCst)
            && self.source.load(Ordering::SeqCst) == block.source
            && self.revision.load(Ordering::SeqCst) == block.revision
    }
}

fn transform(
    samples: &[f32; FFT_SIZE],
    window: &[f32],
    buffer: &mut [Complex<f32>],
    scratch: &mut [Complex<f32>],
    fft: &dyn rustfft::Fft<f32>,
) -> f32 {
    let mut energy = 0.0;
    for ((value, sample), weight) in buffer.iter_mut().zip(samples).zip(window) {
        energy += sample * sample;
        *value = Complex::new(sample * weight, 0.0);
    }
    fft.process_with_scratch(buffer, scratch);
    (energy / FFT_SIZE as f32).sqrt()
}

pub struct Tap {
    spectrum: Spectrum,
    source: u64,
    revision: u64,
    samples: [f32; FFT_SIZE],
    length: usize,
    sum: f64,
}

impl Tap {
    pub fn reset(&mut self) {
        self.length = 0;
        self.sum = 0.0;
    }

    pub fn sample(&mut self, sample: f32, channel: usize, channels: u16, rate: u32) {
        if channel == 0 {
            let revision = self.spectrum.state.revision.load(Ordering::Relaxed);
            if revision != self.revision {
                self.reset();
                self.revision = revision;
            }
        }
        if !self.spectrum.state.active.load(Ordering::Relaxed)
            || self.source != self.spectrum.state.source.load(Ordering::Relaxed)
        {
            self.reset();
            return;
        }
        self.sum += if sample.is_finite() {
            f64::from(sample)
        } else {
            0.0
        };
        if channel + 1 < usize::from(channels).max(1) {
            return;
        }
        self.samples[self.length] = (self.sum / f64::from(channels.max(1))) as f32;
        self.sum = 0.0;
        self.length += 1;
        if self.length == FFT_SIZE {
            // Fixed-size messages: no heap allocation, waiting, or snapshot lock on the callback.
            let _ = self.spectrum.sender.try_send(Block {
                samples: self.samples,
                rate,
                source: self.source,
                revision: self.revision,
            });
            self.length = 0;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sine_peak_and_snapshot_shape_without_device() {
        let spectrum = Spectrum::new();
        let mut tap = spectrum.tap(7, 48000);
        spectrum.set_active(true);
        for i in 0..FFT_SIZE {
            let value = 0.02 * (std::f32::consts::TAU * 1000.0 * i as f32 / 48000.0).sin();
            tap.sample(value, 0, 2, 48000);
            tap.sample(value, 1, 2, 48000);
        }
        let deadline = Instant::now() + Duration::from_secs(3);
        while spectrum.snapshot().sequence == 0 && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(5));
        }
        let snapshot = spectrum.snapshot();
        assert!(snapshot.sequence > 0);
        assert_eq!(snapshot.bins.len(), BINS);
        assert_eq!(snapshot.sample_rate, 48000);
        assert_eq!(snapshot.fft_size, FFT_SIZE);
        let peak = snapshot
            .bins
            .iter()
            .enumerate()
            .max_by_key(|(_, b)| *b)
            .unwrap()
            .0;
        assert!((peak as f32 * 48000.0 / FFT_SIZE as f32 - 1000.0).abs() < 30.0);
        assert!((snapshot.rms - 0.02 / 2.0_f32.sqrt()).abs() < 0.001);
        spectrum.set_active(false);
        assert!(spectrum.snapshot().bins.iter().all(|b| *b == 0));
        let json = serde_json::to_value(snapshot).unwrap();
        assert_eq!(json["bins"].as_array().unwrap().len(), 1024);
    }

    #[test]
    fn old_source_and_revision_blocks_cannot_publish() {
        let spectrum = Spectrum::new();
        let mut old = spectrum.tap(1, 48000);
        spectrum.set_active(true);
        let block = Block {
            samples: [0.1; FFT_SIZE],
            rate: 48000,
            source: 1,
            revision: spectrum.state.revision.load(Ordering::SeqCst),
        };
        assert!(spectrum.state.accepts(&block));
        spectrum.set_active(false);
        spectrum.set_active(true);
        assert!(!spectrum.state.accepts(&block));
        let _new = spectrum.tap(2, 44100);
        spectrum.set_active(true);
        for _ in 0..FFT_SIZE {
            old.sample(0.1, 0, 1, 48000);
        }
        assert_eq!(old.length, 0);
        let snapshot = spectrum.snapshot();
        assert_eq!(snapshot.token, 2);
        assert_eq!(snapshot.sample_rate, 44100);
        assert!(snapshot.bins.iter().all(|b| *b == 0));
    }

    #[test]
    fn telemetry_is_bounded_and_drops_without_waiting() {
        let spectrum = Spectrum::new();
        let (sender, receiver) = mpsc::sync_channel(2);
        let spectrum = Spectrum {
            sender,
            state: spectrum.state.clone(),
        };
        let mut tap = spectrum.tap(1, 44100);
        spectrum.set_active(true);
        for _ in 0..FFT_SIZE * 10 {
            tap.sample(0.1, 0, 1, 44100);
        }
        assert_eq!(receiver.try_iter().count(), 2);
        assert_eq!(tap.length, 0);
        spectrum.set_active(false);
        for _ in 0..FFT_SIZE {
            tap.sample(0.1, 0, 1, 44100);
        }
        assert!(receiver.try_recv().is_err());
    }
}
