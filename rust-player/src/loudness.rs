//! Bounded, offline EBU R128 analysis; never opens an audio output device.
use ebur128::{Channel, EbuR128, Mode};
use rodio::{Decoder, Source};
use serde_json::{json, Value};
use std::collections::VecDeque;
use std::fs::{self, File};
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime};

const MAX_SECONDS: u64 = 1800;
const TIME_LIMIT: Duration = Duration::from_secs(30);
const CHUNK_FRAMES: usize = 4096;
const CACHE_SIZE: usize = 32;
const TARGET_LUFS: f64 = -16.0;
const HEADROOM_DB: f64 = -1.5;

#[derive(Clone, Debug, PartialEq, Eq)]
struct CacheKey {
    path: PathBuf,
    len: u64,
    modified: SystemTime,
}

impl CacheKey {
    fn read(path: &Path) -> Result<Self, String> {
        let path = fs::canonicalize(path)
            .map_err(|error| format!("Cannot resolve audio file {}: {error}", path.display()))?;
        let metadata = fs::metadata(&path)
            .map_err(|error| format!("Cannot inspect audio file {}: {error}", path.display()))?;
        if !metadata.is_file() {
            return Err(format!(
                "Audio path is not a regular file: {}",
                path.display()
            ));
        }
        let modified = metadata
            .modified()
            .map_err(|error| format!("Cannot read audio modification time: {error}"))?;
        Ok(Self {
            path,
            len: metadata.len(),
            modified,
        })
    }
}

static CACHE: OnceLock<Mutex<VecDeque<(CacheKey, Value)>>> = OnceLock::new();

/// Analyze the entire file, or return an error rather than a partial-track gain.
/// Limits are cooperative: an individual blocking decoder/I/O call cannot be interrupted.
pub fn analyze(path: &Path) -> Result<Value, String> {
    let started = Instant::now();
    catch_unwind(AssertUnwindSafe(|| {
        let key = CacheKey::read(path)?;
        let cache = CACHE.get_or_init(|| Mutex::new(VecDeque::new()));
        {
            let mut entries = cache.lock().unwrap_or_else(|poison| poison.into_inner());
            if let Some(index) = entries.iter().position(|(cached, _)| cached == &key) {
                if let Some(entry) = entries.remove(index) {
                    let result = entry.1.clone();
                    entries.push_back(entry);
                    return Ok(result);
                }
            }
        }
        let result = decode(&key.path, started)?;
        // Do not cache a measurement if the source changed during decoding.
        if CacheKey::read(&key.path)? != key {
            return Err("Audio file changed during loudness analysis".to_owned());
        }
        check_deadline(started)?;
        let mut entries = cache.lock().unwrap_or_else(|poison| poison.into_inner());
        entries.retain(|(cached, _)| cached.path != key.path);
        while entries.len() >= CACHE_SIZE {
            entries.pop_front();
        }
        entries.push_back((key, result.clone()));
        Ok(result)
    }))
    .unwrap_or_else(|panic| {
        let detail = panic
            .downcast_ref::<&str>()
            .copied()
            .or_else(|| panic.downcast_ref::<String>().map(String::as_str))
            .unwrap_or("unknown decoder failure");
        Err(format!("Loudness analysis failed: {detail}"))
    })
}

fn check_deadline(started: Instant) -> Result<(), String> {
    if started.elapsed() >= TIME_LIMIT {
        Err("Loudness analysis exceeded the 30-second processing limit".to_owned())
    } else {
        Ok(())
    }
}

fn decode(path: &Path, started: Instant) -> Result<Value, String> {
    check_deadline(started)?;
    let file = File::open(path)
        .map_err(|error| format!("Cannot open audio file {}: {error}", path.display()))?;
    let mut decoder = Decoder::try_from(file).map_err(|error| {
        format!(
            "Unsupported or invalid audio file {}: {error}",
            path.display()
        )
    })?;
    let channels = decoder.channels();
    let rate = decoder.sample_rate();
    if !(1..=8).contains(&channels) {
        return Err(format!(
            "Unsupported audio channel count {channels}; expected 1..=8"
        ));
    }
    if rate == 0 || rate > 192_000 {
        return Err(format!(
            "Unsupported audio sample rate {rate}; expected 1..=192000 Hz"
        ));
    }
    if decoder
        .total_duration()
        .is_some_and(|duration| duration > Duration::from_secs(MAX_SECONDS))
    {
        return Err("Audio duration exceeds the 30-minute analysis limit".to_owned());
    }
    let mut meter = EbuR128::new(u32::from(channels), rate, Mode::I | Mode::TRUE_PEAK)
        .map_err(|error| format!("Cannot initialize EBU R128 analyzer: {error}"))?;
    // Rodio/Symphonia uses speaker order, not the analyzer's fixed 5.1 default.
    use Channel::*;
    let map: &[Channel] = match channels {
        1 => &[Center],
        2 => &[Left, Right],
        3 => &[Left, Right, Center],
        4 => &[Left, Right, LeftSurround, RightSurround],
        5 => &[Left, Right, Center, LeftSurround, RightSurround],
        6 => &[Left, Right, Center, Unused, LeftSurround, RightSurround],
        7 => &[
            Left,
            Right,
            Center,
            Unused,
            Mp180,
            LeftSurround,
            RightSurround,
        ],
        _ => &[
            Left,
            Right,
            Center,
            Unused,
            LeftSurround,
            RightSurround,
            Mp090,
            Mm090,
        ],
    };
    meter
        .set_channel_map(map)
        .map_err(|error| format!("Cannot configure EBU R128 channel map: {error}"))?;
    let max_frames = u64::from(rate) * MAX_SECONDS;
    let mut frames = 0_u64;
    let mut peak = 0.0_f64;
    let mut chunk = Vec::<f32>::with_capacity(CHUNK_FRAMES * usize::from(channels));
    loop {
        check_deadline(started)?;
        if decoder.channels() != channels || decoder.sample_rate() != rate {
            return Err("Audio channel count or sample rate changed during analysis".to_owned());
        }
        chunk.clear();
        let remaining = (max_frames - frames).min(CHUNK_FRAMES as u64) as usize;
        if remaining == 0 {
            if decoder.next().is_some() {
                return Err("Decoded audio exceeds the 30-minute frame limit".to_owned());
            }
            break;
        }
        for _ in 0..remaining * usize::from(channels) {
            match decoder.next() {
                Some(sample) if sample.is_finite() => {
                    peak = peak.max(f64::from(sample).abs());
                    chunk.push(sample);
                }
                Some(_) => return Err("Audio contains non-finite samples".to_owned()),
                None => break,
            }
        }
        check_deadline(started)?;
        if chunk.is_empty() {
            break;
        }
        if chunk.len() % usize::from(channels) != 0 {
            return Err("Decoded audio ends with an incomplete frame".to_owned());
        }
        meter
            .add_frames_f32(&chunk)
            .map_err(|error| format!("EBU R128 sample processing failed: {error}"))?;
        frames += (chunk.len() / usize::from(channels)) as u64;
    }
    if frames == 0 {
        return Err("Audio file contains no decodable frames".to_owned());
    }
    let lufs = meter
        .loudness_global()
        .map_err(|error| format!("Cannot measure integrated loudness: {error}"))?;
    for channel in 0..u32::from(channels) {
        let true_peak = meter
            .true_peak(channel)
            .map_err(|error| format!("Cannot measure true peak for channel {channel}: {error}"))?;
        if !true_peak.is_finite() || true_peak < 0.0 {
            return Err("EBU R128 returned an invalid true peak".to_owned());
        }
        peak = peak.max(true_peak);
    }
    check_deadline(started)?;
    let peak_db = if peak > 0.0 {
        Some(20.0 * peak.log10())
    } else {
        None
    };
    let gain = normalization_gain(lufs, peak_db);
    Ok(json!({
        "ok": true,
        "lufs": if lufs.is_finite() { Some(lufs) } else { None },
        "gain": gain,
        "peakDb": peak_db,
        "analyzedSeconds": frames as f64 / f64::from(rate),
    }))
}

fn normalization_gain(lufs: f64, peak_db: Option<f64>) -> f64 {
    if peak_db.is_none() {
        return 1.0;
    }
    let desired_db = if lufs.is_finite() {
        (TARGET_LUFS - lufs).clamp(-18.0, 9.0)
    } else {
        0.0
    };
    // Peak safety wins over the attenuation floor for pathological over-range input.
    let gain_db = desired_db.min(HEADROOM_DB - peak_db.unwrap_or(0.0));
    10.0_f64.powf(gain_db / 20.0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    fn wav(amplitude: f64, channels: u16, seconds: u32) -> tempfile::NamedTempFile {
        let rate = 48_000_u32;
        let samples = rate * seconds * u32::from(channels);
        let bytes = samples * 2;
        let mut file = tempfile::Builder::new().suffix(".wav").tempfile().unwrap();
        file.write_all(b"RIFF").unwrap();
        file.write_all(&(36 + bytes).to_le_bytes()).unwrap();
        file.write_all(b"WAVEfmt ").unwrap();
        file.write_all(&16_u32.to_le_bytes()).unwrap();
        file.write_all(&1_u16.to_le_bytes()).unwrap();
        file.write_all(&channels.to_le_bytes()).unwrap();
        file.write_all(&rate.to_le_bytes()).unwrap();
        file.write_all(&(rate * u32::from(channels) * 2).to_le_bytes())
            .unwrap();
        file.write_all(&(channels * 2).to_le_bytes()).unwrap();
        file.write_all(&16_u16.to_le_bytes()).unwrap();
        file.write_all(b"data").unwrap();
        file.write_all(&bytes.to_le_bytes()).unwrap();
        let mut data = Vec::with_capacity(bytes as usize);
        for frame in 0..rate * seconds {
            let sample = (amplitude
                * (std::f64::consts::TAU * 1000.0 * f64::from(frame) / f64::from(rate)).sin()
                * f64::from(i16::MAX))
            .round() as i16;
            for _ in 0..channels {
                data.extend_from_slice(&sample.to_le_bytes());
            }
        }
        file.write_all(&data).unwrap();
        file.flush().unwrap();
        file
    }

    #[test]
    fn synthetic_sine_has_calibrated_integrated_loudness() {
        let file = wav(0.1, 1, 2);
        let result = analyze(file.path()).unwrap();
        assert_eq!(result["ok"], true);
        let lufs = result["lufs"].as_f64().unwrap();
        assert!((lufs - (-23.0)).abs() < 0.2, "{result}");
        assert!(
            (result["peakDb"].as_f64().unwrap() + 20.0).abs() < 0.5,
            "{result}"
        );
        assert!((result["analyzedSeconds"].as_f64().unwrap() - 2.0).abs() < 1e-9);
        let gain_db = 20.0 * result["gain"].as_f64().unwrap().log10();
        assert!((lufs + gain_db - TARGET_LUFS).abs() < 1e-9);
    }

    #[test]
    fn silence_returns_unity_and_null_measurements() {
        let file = wav(0.0, 2, 1);
        let result = analyze(file.path()).unwrap();
        assert_eq!(result["gain"], 1.0);
        assert!(result["lufs"].is_null());
        assert!(result["peakDb"].is_null());
        assert_eq!(result["analyzedSeconds"], 1.0);
    }

    #[test]
    fn stereo_energy_is_three_db_above_mono() {
        let mono = wav(0.1, 1, 1);
        let stereo = wav(0.1, 2, 1);
        let difference = analyze(stereo.path()).unwrap()["lufs"].as_f64().unwrap()
            - analyze(mono.path()).unwrap()["lufs"].as_f64().unwrap();
        assert!((difference - 3.0103).abs() < 0.02);
    }

    #[test]
    fn gain_limits_and_peak_headroom() {
        assert!((20.0 * normalization_gain(-60.0, Some(-50.0)).log10() - 9.0).abs() < 1e-9);
        assert!((20.0 * normalization_gain(10.0, Some(-30.0)).log10() + 18.0).abs() < 1e-9);
        assert!((20.0 * normalization_gain(-30.0, Some(-0.1)).log10() + 1.4).abs() < 1e-9);
        let file = wav(0.95, 1, 1);
        let result = analyze(file.path()).unwrap();
        assert!(
            result["peakDb"].as_f64().unwrap() + 20.0 * result["gain"].as_f64().unwrap().log10()
                <= HEADROOM_DB + 1e-9
        );
    }

    #[test]
    fn cache_reuses_success_and_invalidates_changed_length() {
        let mut file = wav(0.1, 1, 1);
        let first = analyze(file.path()).unwrap();
        assert_eq!(first, analyze(file.path()).unwrap());
        let before = CacheKey::read(file.path()).unwrap();
        file.write_all(&[0, 0]).unwrap();
        file.flush().unwrap();
        assert_ne!(before, CacheKey::read(file.path()).unwrap());
    }

    #[test]
    fn unsupported_missing_empty_and_directory_return_errors() {
        let mut file = tempfile::NamedTempFile::new().unwrap();
        file.write_all(b"not an audio file").unwrap();
        assert!(analyze(file.path()).is_err());
        let directory = tempfile::tempdir().unwrap();
        assert!(analyze(directory.path()).is_err());
        assert!(analyze(&directory.path().join("missing.wav")).is_err());
        let empty = wav(0.0, 1, 0);
        assert!(analyze(empty.path()).is_err());
    }

    #[test]
    fn elapsed_budget_is_enforced() {
        assert!(check_deadline(Instant::now() - TIME_LIMIT).is_err());
    }
}
