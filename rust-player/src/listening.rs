//! In-memory listening accounting only: no Last.fm authentication or scrobbling.
//! The parent owns a `Mutex<Tracker>` and supplies monotonic observation times.
//! `instance` must be unique per actual play request, not merely per track.
use serde_json::{json, Map, Value};
use std::time::Instant;

const MAX_SECONDS: f64 = 7.0 * 24.0 * 60.0 * 60.0;
const MAX_GAP: f64 = 10.0;
const REPLAY_POSITION: f64 = 1.0;

#[derive(Debug)]
struct Playback {
    source: String,
    id: String,
    playback_instance: String,
    title: String,
    artist: String,
    position: f64,
    duration: f64,
    playing: bool,
    buffering: bool,
    seeking: bool,
    received: Instant,
}

impl Playback {
    fn parse(payload: &Value, now: Instant) -> Result<Self, String> {
        let object = payload
            .as_object()
            .ok_or("Listening update must be an object")?;
        let text = |key: &str, limit: usize, required: bool| -> Result<String, String> {
            let value = match object.get(key) {
                None if !required => "",
                Some(Value::String(value)) => value,
                _ => return Err(format!("Listening {key} must be a string")),
            };
            if value.chars().count() > limit || (required && value.trim().is_empty()) {
                return Err(format!("Invalid listening {key}"));
            }
            Ok(value.to_owned())
        };
        Ok(Self {
            source: text("source", 512, true)?,
            id: text("id", 512, true)?,
            playback_instance: text("instance", 512, true)?,
            title: text("title", 500, false)?,
            artist: text("artist", 500, false)?,
            position: seconds(object, "position")?,
            duration: seconds(object, "duration")?,
            playing: boolean(object, "playing")?,
            buffering: boolean(object, "buffering")?,
            seeking: boolean(object, "seeking")?,
            received: now,
        })
    }

    fn active(&self) -> bool {
        self.playing && !self.buffering && !self.seeking
    }
}

fn seconds(object: &Map<String, Value>, key: &str) -> Result<f64, String> {
    match object.get(key) {
        None => Ok(0.0),
        Some(value) => value
            .as_f64()
            .filter(|value| value.is_finite() && (0.0..=MAX_SECONDS).contains(value))
            .ok_or_else(|| format!("Listening {key} must be finite seconds within seven days")),
    }
}

fn boolean(object: &Map<String, Value>, key: &str) -> Result<bool, String> {
    object
        .get(key)
        .and_then(Value::as_bool)
        .ok_or_else(|| format!("Listening {key} must be a boolean"))
}

#[derive(Debug, Default)]
pub struct Tracker {
    current: Option<Playback>,
    listened_seconds: f64,
}

impl Tracker {
    /// Validate the entire update before changing state. Only observed playback
    /// advances earn credit; snapshots do not extrapolate from a running clock.
    pub fn observe(&mut self, payload: &Value, now: Instant) -> Result<Value, String> {
        let next = Playback::parse(payload, now)?;
        if let Some(previous) = &self.current {
            let elapsed = now
                .checked_duration_since(previous.received)
                .ok_or("Listening observation time moved backwards")?
                .as_secs_f64();
            let same_instance = previous.source == next.source
                && previous.id == next.id
                && previous.playback_instance == next.playback_instance;
            let replay = previous.position > 10.0 && next.position <= REPLAY_POSITION;
            if !same_instance || replay {
                self.listened_seconds = 0.0;
            } else {
                let advance = next.position - previous.position;
                if previous.active()
                    && next.active()
                    && elapsed <= MAX_GAP
                    && advance > 0.0
                    && advance <= elapsed * 2.1 + 0.5
                {
                    self.listened_seconds += elapsed.min(advance);
                }
            }
        }
        self.current = Some(next);
        Ok(self.snapshot())
    }

    pub fn snapshot(&self) -> Value {
        let Some(current) = &self.current else {
            return json!({
                "ok": true,
                "trackId": null,
                "source": null,
                "playbackInstance": null,
                "title": "",
                "artist": "",
                "position": 0.0,
                "duration": 0.0,
                "listenedSeconds": 0.0,
                "thresholdSeconds": 0.0,
                "eligible": false,
                "qualified": false,
                "playing": false,
                "buffering": false,
                "seeking": false,
            });
        };
        let threshold = (current.duration / 2.0).min(240.0);
        let eligible = current.duration > 30.0
            && !current.title.trim().is_empty()
            && !current.artist.trim().is_empty();
        json!({
            "ok": true,
            "trackId": format!("{}:{}", current.source, current.id),
            "source": current.source,
            "playbackInstance": current.playback_instance,
            "title": current.title,
            "artist": current.artist,
            "position": current.position,
            "duration": current.duration,
            "listenedSeconds": self.listened_seconds,
            "thresholdSeconds": threshold,
            "eligible": eligible,
            "qualified": eligible && self.listened_seconds >= threshold,
            "playing": current.playing,
            "buffering": current.buffering,
            "seeking": current.seeking,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    fn payload(position: f64) -> Value {
        json!({
            "source": "local", "id": "track", "instance": "request-1",
            "title": "Title", "artist": "Artist", "position": position,
            "duration": 60.0, "playing": true, "buffering": false, "seeking": false,
        })
    }

    fn observe(tracker: &mut Tracker, payload: &Value, start: Instant, seconds: u64) -> Value {
        tracker
            .observe(payload, start + Duration::from_secs(seconds))
            .unwrap()
    }

    #[test]
    fn default_snapshot_is_idle() {
        let snapshot = Tracker::default().snapshot();
        assert_eq!(snapshot["ok"], true);
        assert_eq!(snapshot["trackId"], Value::Null);
        assert_eq!(snapshot["listenedSeconds"], 0.0);
        assert_eq!(snapshot["qualified"], false);
        assert_eq!(snapshot["playing"], false);
    }

    #[test]
    fn credits_only_observed_wall_listening_at_up_to_double_speed() {
        let start = Instant::now();
        let mut tracker = Tracker::default();
        observe(&mut tracker, &payload(0.0), start, 0);
        assert_eq!(
            observe(&mut tracker, &payload(20.0), start, 10)["listenedSeconds"],
            10.0
        );
        assert_eq!(
            observe(&mut tracker, &payload(25.0), start, 20)["listenedSeconds"],
            15.0
        );
        assert_eq!(
            observe(&mut tracker, &payload(25.0), start, 25)["listenedSeconds"],
            15.0
        );
        assert_eq!(
            observe(&mut tracker, &payload(26.0), start, 25)["listenedSeconds"],
            15.0
        );
        assert_eq!(tracker.snapshot()["listenedSeconds"], 15.0);
    }

    #[test]
    fn pause_buffering_and_seeking_block_both_adjacent_intervals() {
        for (flag, inactive) in [("playing", false), ("buffering", true), ("seeking", true)] {
            let start = Instant::now();
            let mut tracker = Tracker::default();
            observe(&mut tracker, &payload(0.0), start, 0);
            observe(&mut tracker, &payload(5.0), start, 5);
            let mut blocked = payload(10.0);
            blocked[flag] = json!(inactive);
            observe(&mut tracker, &blocked, start, 10);
            blocked["position"] = json!(15.0);
            observe(&mut tracker, &blocked, start, 15);
            assert_eq!(
                observe(&mut tracker, &payload(20.0), start, 20)["listenedSeconds"],
                5.0
            );
            assert_eq!(
                observe(&mut tracker, &payload(25.0), start, 25)["listenedSeconds"],
                10.0
            );
        }
    }

    #[test]
    fn stale_gaps_and_large_forward_seeks_do_not_count() {
        let start = Instant::now();
        let mut tracker = Tracker::default();
        observe(&mut tracker, &payload(0.0), start, 0);
        assert_eq!(
            observe(&mut tracker, &payload(11.0), start, 11)["listenedSeconds"],
            0.0
        );
        assert_eq!(
            observe(&mut tracker, &payload(40.0), start, 12)["listenedSeconds"],
            0.0
        );
        assert_eq!(
            observe(&mut tracker, &payload(45.0), start, 17)["listenedSeconds"],
            5.0
        );
        assert_eq!(
            observe(&mut tracker, &payload(20.0), start, 18)["listenedSeconds"],
            5.0
        );
    }

    #[test]
    fn track_source_and_request_changes_reset_credit() {
        for key in ["source", "id", "instance"] {
            let start = Instant::now();
            let mut tracker = Tracker::default();
            observe(&mut tracker, &payload(0.0), start, 0);
            observe(&mut tracker, &payload(10.0), start, 10);
            let mut next = payload(15.0);
            next[key] = json!("different");
            let snapshot = observe(&mut tracker, &next, start, 15);
            assert_eq!(snapshot["listenedSeconds"], 0.0);
            next["position"] = json!(20.0);
            assert_eq!(
                observe(&mut tracker, &next, start, 20)["listenedSeconds"],
                5.0
            );
        }
    }

    #[test]
    fn replay_near_zero_resets_even_with_same_request() {
        let start = Instant::now();
        let mut tracker = Tracker::default();
        observe(&mut tracker, &payload(0.0), start, 0);
        observe(&mut tracker, &payload(10.0), start, 10);
        observe(&mut tracker, &payload(20.0), start, 20);
        assert_eq!(
            observe(&mut tracker, &payload(0.5), start, 21)["listenedSeconds"],
            0.0
        );
        assert_eq!(
            observe(&mut tracker, &payload(5.5), start, 26)["listenedSeconds"],
            5.0
        );
    }

    #[test]
    fn late_metadata_and_duration_recompute_qualification_without_resetting_credit() {
        let start = Instant::now();
        let mut tracker = Tracker::default();
        let mut next = payload(0.0);
        for key in ["title", "artist", "duration"] {
            next.as_object_mut().unwrap().remove(key);
        }
        observe(&mut tracker, &next, start, 0);
        for seconds in [10, 20, 30] {
            next["position"] = json!(seconds);
            assert_eq!(
                observe(&mut tracker, &next, start, seconds)["eligible"],
                false
            );
        }
        let snapshot = observe(&mut tracker, &payload(30.0), start, 30);
        assert_eq!(snapshot["trackId"], "local:track");
        assert_eq!(snapshot["playbackInstance"], "request-1");
        assert_eq!(snapshot["listenedSeconds"], 30.0);
        assert_eq!(snapshot["thresholdSeconds"], 30.0);
        assert_eq!(snapshot["qualified"], true);
        next = payload(30.0);
        next["duration"] = json!(1000.0);
        let snapshot = observe(&mut tracker, &next, start, 30);
        assert_eq!(snapshot["thresholdSeconds"], 240.0);
        assert_eq!(snapshot["qualified"], false);
        next["duration"] = json!(30.0);
        assert_eq!(observe(&mut tracker, &next, start, 30)["eligible"], false);
        next["duration"] = json!(60.0);
        next["artist"] = json!("  ");
        assert_eq!(observe(&mut tracker, &next, start, 30)["eligible"], false);
    }

    #[test]
    fn invalid_updates_are_atomic() {
        let start = Instant::now();
        let mut tracker = Tracker::default();
        observe(&mut tracker, &payload(0.0), start, 0);
        let before = observe(&mut tracker, &payload(5.0), start, 5);
        let mut invalid = vec![Value::Null, json!([]), json!(false), json!({})];
        for key in [
            "source",
            "id",
            "instance",
            "playing",
            "buffering",
            "seeking",
        ] {
            let mut next = payload(10.0);
            next.as_object_mut().unwrap().remove(key);
            invalid.push(next);
        }
        for key in [
            "source",
            "id",
            "instance",
            "title",
            "artist",
            "position",
            "duration",
            "playing",
            "buffering",
            "seeking",
        ] {
            let mut next = payload(10.0);
            next[key] = Value::Null;
            invalid.push(next);
        }
        for key in ["position", "duration"] {
            // JSON cannot represent nonfinite numbers; serde_json converts them
            // to null, which must be rejected rather than treated as missing.
            for value in [
                json!(-1.0),
                json!(MAX_SECONDS + 1.0),
                json!(f64::NAN),
                json!(f64::INFINITY),
                json!(f64::NEG_INFINITY),
                json!("NaN"),
            ] {
                let mut next = payload(10.0);
                next[key] = value;
                invalid.push(next);
            }
        }
        for (key, value) in [
            ("id", "x".repeat(513)),
            ("source", "x".repeat(513)),
            ("instance", "x".repeat(513)),
            ("title", "x".repeat(501)),
            ("artist", "x".repeat(501)),
            ("instance", " ".into()),
            ("playing", "true".into()),
        ] {
            let mut next = payload(10.0);
            next[key] = json!(value);
            invalid.push(next);
        }
        for next in invalid {
            assert!(
                tracker
                    .observe(&next, start + Duration::from_secs(6))
                    .is_err(),
                "accepted {next}"
            );
            assert_eq!(tracker.snapshot(), before);
        }
        assert!(tracker.observe(&payload(6.0), start).is_err());
        assert_eq!(tracker.snapshot(), before);
        assert_eq!(
            observe(&mut tracker, &payload(10.0), start, 10)["listenedSeconds"],
            10.0
        );
    }

    #[test]
    fn bounds_count_unicode_characters_and_accept_seven_days() {
        let start = Instant::now();
        let mut tracker = Tracker::default();
        let mut next = payload(MAX_SECONDS);
        next["id"] = json!("я".repeat(512));
        next["title"] = json!("я".repeat(500));
        next["duration"] = json!(MAX_SECONDS);
        assert!(tracker.observe(&next, start).is_ok());
    }
}
