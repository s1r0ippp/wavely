//! Bounded streaming WSOLA. All channels share one alignment; sample rate and pitch
//! stay unchanged. Windows are 20 ms with 10 ms overlap and a +/-5 ms search.
use rodio::{source::SeekError, Source};
use std::{
    collections::VecDeque,
    sync::{
        atomic::{AtomicU32, Ordering},
        Arc,
    },
    time::Duration,
};

pub fn validate_rate(rate: f64) -> Result<f32, String> {
    if [0.5, 0.75, 1.0, 1.25, 1.5, 2.0].contains(&rate) {
        Ok(rate as f32)
    } else {
        Err("Playback rate must be 0.5, 0.75, 1, 1.25, 1.5 or 2".into())
    }
}

pub struct TempoSource<S> {
    source: S,
    rate: Arc<AtomicU32>,
    channels: usize,
    hop: usize,
    search: usize,
    input: VecDeque<f32>,
    base: usize,
    read: usize,
    eof: bool,
    timeline: f64,
    tail: Vec<f32>,
    output: Vec<f32>,
    cursor: usize,
}

impl<S: Source<Item = f32>> TempoSource<S> {
    pub fn new(source: S, rate: Arc<AtomicU32>) -> Self {
        let channels = source.channels() as usize;
        let hop = (source.sample_rate() as usize / 100).max(1);
        Self {
            source,
            rate,
            channels,
            hop,
            search: hop / 2,
            input: VecDeque::with_capacity(hop * 5 * channels),
            base: 0,
            read: 0,
            eof: false,
            timeline: 0.0,
            tail: Vec::with_capacity(hop * channels),
            output: Vec::with_capacity(hop * channels),
            cursor: 0,
        }
    }

    fn sample(&self, frame: usize, channel: usize) -> f32 {
        if frame < self.base {
            return 0.0;
        }
        self.input
            .get((frame - self.base) * self.channels + channel)
            .copied()
            .unwrap_or(0.0)
    }

    fn fill(&mut self) -> bool {
        self.output.clear();
        self.cursor = 0;
        let rate = f32::from_bits(self.rate.load(Ordering::Relaxed)) as f64;
        // Exact bypass, including decoder sample bits, until stretching is needed.
        if rate == 1.0 && self.tail.is_empty() && self.input.is_empty() {
            for _ in 0..self.hop * self.channels {
                match self.source.next() {
                    Some(x) => self.output.push(x),
                    None => break,
                }
            }
            let frames = self.output.len() / self.channels;
            self.read += frames;
            self.base = self.read;
            self.timeline += frames as f64;
            return !self.output.is_empty();
        }
        let nominal = self.timeline.round() as usize;
        let end = nominal + self.search + self.hop * 2;
        while self.read < end && !self.eof {
            for _ in 0..self.channels {
                if let Some(x) = self.source.next() {
                    self.input.push_back(x);
                } else {
                    self.eof = true;
                    break;
                }
            }
            if !self.eof {
                self.read += 1;
            }
        }
        if self.eof && self.timeline >= self.read as f64 {
            return false;
        }
        let mut selected = nominal;
        if !self.tail.is_empty() && rate != 1.0 {
            let low = nominal.saturating_sub(self.search).max(self.base);
            let high = (nominal + self.search).min(self.read.saturating_sub(self.hop * 2));
            let mut best = f64::NEG_INFINITY;
            // Decimated correlation bounds callback work, even for multichannel audio.
            for candidate in low..=high {
                let mut dot = 0.0_f64;
                let mut energy = 0.0_f64;
                for frame in (0..self.hop).step_by(4) {
                    for channel in 0..self.channels {
                        let a = self.tail[frame * self.channels + channel] as f64;
                        let b = self.sample(candidate + frame, channel) as f64;
                        dot += a * b;
                        energy += b * b;
                    }
                }
                let score = dot / (energy + 1e-20).sqrt();
                // Prefer the nominal position on silence, not the start of the search.
                if score > best
                    || (score == best && candidate.abs_diff(nominal) < selected.abs_diff(nominal))
                {
                    best = score;
                    selected = candidate;
                }
            }
        }
        let frames = if self.eof {
            (((self.read as f64 - self.timeline) / rate).ceil() as usize).min(self.hop)
        } else {
            self.hop
        };
        for frame in 0..frames {
            let weight = frame as f32 / self.hop as f32;
            for channel in 0..self.channels {
                let b = self.sample(selected + frame, channel);
                let value = if self.tail.is_empty() {
                    b
                } else {
                    let a = self.tail[frame * self.channels + channel];
                    if a == b {
                        a
                    } else {
                        a * (1.0 - weight) + b * weight
                    }
                };
                self.output.push(value);
            }
        }
        self.tail.clear();
        for frame in 0..self.hop {
            for channel in 0..self.channels {
                self.tail
                    .push(self.sample(selected + self.hop + frame, channel));
            }
        }
        self.timeline += frames as f64 * rate;
        let keep = (self.timeline.floor() as usize)
            .saturating_sub(self.search)
            .min(self.read);
        let discard = keep.saturating_sub(self.base) * self.channels;
        self.input.drain(..discard.min(self.input.len()));
        self.base = keep;
        !self.output.is_empty()
    }
}

impl<S: Source<Item = f32>> Iterator for TempoSource<S> {
    type Item = f32;
    fn next(&mut self) -> Option<f32> {
        if self.cursor == self.output.len() && !self.fill() {
            return None;
        }
        let sample = self.output[self.cursor];
        self.cursor += 1;
        Some(sample)
    }
}

impl<S: Source<Item = f32>> Source for TempoSource<S> {
    fn current_span_len(&self) -> Option<usize> {
        None
    }
    fn channels(&self) -> u16 {
        self.source.channels()
    }
    fn sample_rate(&self) -> u32 {
        self.source.sample_rate()
    }
    // Dynamic rate has no fixed output duration. The worker retains media duration.
    fn total_duration(&self) -> Option<Duration> {
        None
    }
    fn try_seek(&mut self, pos: Duration) -> Result<(), SeekError> {
        self.source.try_seek(pos)?;
        self.input.clear();
        self.output.clear();
        self.tail.clear();
        self.cursor = 0;
        self.base = 0;
        self.read = 0;
        self.timeline = 0.0;
        self.eof = false;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use rodio::buffer::SamplesBuffer;
    fn sine(channels: u16) -> Vec<f32> {
        (0..48000)
            .flat_map(|i| {
                let x = (i as f32 * 440.0 * std::f32::consts::TAU / 24000.0).sin();
                (0..channels).map(move |c| if c == 0 { x } else { -x })
            })
            .collect()
    }
    fn source(data: Vec<f32>, channels: u16, rate: f32) -> TempoSource<SamplesBuffer> {
        TempoSource::new(
            SamplesBuffer::new(channels, 24000, data),
            Arc::new(AtomicU32::new(rate.to_bits())),
        )
    }
    #[test]
    fn pitch_duration_and_linked_stereo() {
        for rate in [0.5, 0.75, 1.25, 1.5, 2.0] {
            let output: Vec<_> = source(sine(2), 2, rate).collect();
            let frames = output.len() / 2;
            assert!(
                (frames as f64 - 48000.0 / rate as f64).abs() <= 2.0,
                "rate {rate}: {frames}"
            );
            assert!(output.chunks_exact(2).all(|x| x[0] == -x[1]));
            let mono: Vec<_> = output.chunks_exact(2).map(|x| x[0]).collect();
            let middle = &mono[2400..mono.len() - 2400];
            let crossings = middle
                .windows(2)
                .filter(|w| w[0] <= 0.0 && w[1] > 0.0)
                .count();
            let hz = crossings as f64 * 24000.0 / middle.len() as f64;
            assert!((hz - 440.0).abs() < 5.0, "rate {rate}: {hz} Hz");
        }
    }
    #[test]
    fn unity_is_bit_exact() {
        let input = sine(2);
        assert_eq!(source(input.clone(), 2, 1.0).collect::<Vec<_>>(), input);
    }
    #[test]
    fn seek_discards_all_stretch_history() {
        let mut s = source(sine(1), 1, 0.5);
        for _ in 0..1234 {
            s.next();
        }
        s.try_seek(Duration::ZERO).unwrap();
        assert_eq!(
            s.collect::<Vec<_>>(),
            source(sine(1), 1, 0.5).collect::<Vec<_>>()
        );
    }
    #[test]
    fn nonzero_seek_uses_media_time_and_keeps_rate() {
        let data = sine(1);
        let mut s = source(data.clone(), 1, 2.0);
        for _ in 0..1234 {
            s.next();
        }
        s.try_seek(Duration::from_secs(1)).unwrap();
        assert_eq!(s.sample_rate(), 24000);
        assert_eq!(s.channels(), 1);
        assert_eq!(
            s.collect::<Vec<_>>(),
            source(data[24000..].to_vec(), 1, 2.0).collect::<Vec<_>>()
        );
    }
    #[test]
    fn live_rate_changes_keep_expected_duration_and_pitch() {
        for (first, second) in [(1.0_f32, 2.0_f32), (2.0, 0.5), (0.5, 1.0)] {
            let mut s = source(sine(1), 1, first);
            let prefix: Vec<_> = s.by_ref().take(2400).collect();
            s.rate.store(second.to_bits(), Ordering::Relaxed);
            let rest: Vec<_> = s.collect();
            let expected = (48000.0 - prefix.len() as f64 * first as f64) / second as f64;
            assert!((rest.len() as f64 - expected).abs() <= 2.0);
            let middle = &rest[2400..rest.len() - 2400];
            let crossings = middle
                .windows(2)
                .filter(|w| w[0] <= 0.0 && w[1] > 0.0)
                .count();
            let hz = crossings as f64 * 24000.0 / middle.len() as f64;
            assert!((hz - 440.0).abs() < 5.0, "{first} -> {second}: {hz}");
        }
    }
    #[test]
    fn invalid_rates_are_rejected() {
        for rate in [f64::NAN, f64::INFINITY, 0.0, -1.0, 1.1, 3.0] {
            assert!(validate_rate(rate).is_err());
        }
    }
    #[test]
    fn silence_short_input_and_live_changes_are_bounded() {
        for frames in [0, 1, 100, 48000] {
            let mut s = source(vec![0.0; frames], 1, 0.5);
            let mut count = 0;
            while s.next().is_some() {
                count += 1;
                if count == 1000 {
                    s.rate.store(2.0_f32.to_bits(), Ordering::Relaxed);
                }
                assert!(s.input.len() < 2400);
                assert!(count <= frames * 2 + 1);
            }
        }
    }
}
