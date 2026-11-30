//! Public Spotify/Deezer metadata only; playback is resolved separately.
//! No cookies, credentials, arbitrary pagination URLs, or automatic redirects.

use reqwest::{blocking::Client, header::LOCATION, redirect::Policy, Url};
use serde_json::{json, Value};
use std::{
    io::Read,
    time::{Duration, Instant},
};

const MAX_BODY: usize = 5 * 1024 * 1024;
const MAX_TEXT: usize = 4096;
const MAX_TRACKS: usize = 500;
const UA: &str =
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/130.0.0.0 Safari/537.36";
const SPOTIFY_WARNING: &str = "Spotify exposes only a limited public track list (usually the first 100 tracks); this import may be incomplete.";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Provider {
    Spotify,
    Deezer,
}

impl Provider {
    fn name(self) -> &'static str {
        match self {
            Self::Spotify => "spotify",
            Self::Deezer => "deezer",
        }
    }
}

/// True only for safe HTTPS URLs on the explicitly supported service hosts.
/// The caller retains its existing YouTube routing.
pub fn handles(input: &str) -> bool {
    validated_url(input.trim()).is_ok()
}

pub fn import(input: &str) -> Result<Value, String> {
    let start = Instant::now();
    let (mut url, provider) = validated_url(input.trim())?;
    let client = Client::builder()
        .redirect(Policy::none())
        .timeout(Duration::from_secs(15))
        .connect_timeout(Duration::from_secs(15))
        .user_agent(UA)
        .build()
        .map_err(|_| "Unable to initialize import client")?;
    let mut budget = Budget {
        start,
        limit: Duration::from_secs(90),
        requests: 0,
        max_requests: 16,
    };
    if is_short(&url) {
        url = request(&client, url, provider, &mut budget)?.0;
    }
    let (kind, id) = entity_path(&url, provider)?;
    match provider {
        Provider::Spotify => {
            let embed = Url::parse(&format!("https://open.spotify.com/embed/{kind}/{id}"))
                .map_err(|_| "Invalid Spotify target")?;
            let (_, bytes) = request(&client, embed, provider, &mut budget)?;
            let html = std::str::from_utf8(&bytes).map_err(|_| "Spotify: invalid page encoding")?;
            let data = next_data(html)?;
            spotify_result(&data, &kind, &id)
        }
        Provider::Deezer => {
            // Includes short-link resolution in both the six-request and 60s budget.
            budget.limit = Duration::from_secs(60);
            budget.max_requests = 6;
            let head = deezer_json(&client, api_url(&kind, &id, None)?, &mut budget)?;
            let mut items = if kind == "track" {
                vec![head.clone()]
            } else {
                head.pointer("/tracks/data")
                    .and_then(Value::as_array)
                    .ok_or("Deezer: missing track list")?
                    .iter()
                    .take(MAX_TRACKS)
                    .cloned()
                    .collect()
            };
            let total = deezer_total(&head, items.len());
            let mut incomplete = false;
            while kind != "track" && items.len() < total && items.len() < MAX_TRACKS {
                if budget.requests >= budget.max_requests || budget.remaining().is_err() {
                    incomplete = true;
                    break;
                }
                let page = deezer_json(
                    &client,
                    api_url(&kind, &id, Some(items.len()))?,
                    &mut budget,
                )?;
                let page_items = page
                    .get("data")
                    .and_then(Value::as_array)
                    .ok_or("Deezer: invalid track page")?;
                if page_items.is_empty() {
                    incomplete = true;
                    break;
                }
                items.extend(page_items.iter().take(MAX_TRACKS - items.len()).cloned());
            }
            incomplete |= kind != "track" && items.len() < total;
            deezer_result(&head, &items, &kind, &id, incomplete)
        }
    }
}

fn validated_url(raw: &str) -> Result<(Url, Provider), String> {
    let invalid = || "Unsupported or unsafe import URL".to_owned();
    if raw.is_empty()
        || raw.len() > MAX_TEXT
        || raw.contains('\\')
        || raw.chars().any(|c| c.is_control() || c.is_whitespace())
    {
        return Err(invalid());
    }
    // Check the original authority too: Url normalizes explicit :443 away.
    let (scheme, rest) = raw.split_once("://").ok_or_else(invalid)?;
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    if !scheme.eq_ignore_ascii_case("https") || authority.contains(['@', ':']) {
        return Err(invalid());
    }
    let url = Url::parse(raw).map_err(|_| invalid())?;
    if url.scheme() != "https"
        || !url.username().is_empty()
        || url.password().is_some()
        || url.port().is_some()
    {
        return Err(invalid());
    }
    let provider = match url.host_str() {
        Some("open.spotify.com" | "spotify.link") => Provider::Spotify,
        Some(
            "deezer.com" | "www.deezer.com" | "api.deezer.com" | "link.deezer.com"
            | "deezer.page.link",
        ) => Provider::Deezer,
        _ => return Err(invalid()),
    };
    Ok((url, provider))
}

fn is_short(url: &Url) -> bool {
    matches!(
        url.host_str(),
        Some("spotify.link" | "link.deezer.com" | "deezer.page.link")
    )
}

fn redirect_target(base: &Url, location: &str, provider: Provider) -> Result<Url, String> {
    // Validate absolute and scheme-relative authorities before URL normalization.
    if location.contains("://") {
        validated_url(location)?;
    } else if location.starts_with("//") {
        validated_url(&format!("https:{location}"))?;
    }
    if location.len() > MAX_TEXT
        || location.contains('\\')
        || location
            .chars()
            .any(|c| c.is_control() || c.is_whitespace())
    {
        return Err("Unsafe import redirect".into());
    }
    let joined = base.join(location).map_err(|_| "Invalid import redirect")?;
    let (url, next_provider) = validated_url(joined.as_str())?;
    if provider != next_provider {
        return Err("Cross-provider import redirect rejected".into());
    }
    Ok(url)
}

struct Budget {
    start: Instant,
    limit: Duration,
    requests: usize,
    max_requests: usize,
}
impl Budget {
    fn remaining(&self) -> Result<Duration, String> {
        self.limit
            .checked_sub(self.start.elapsed())
            .filter(|d| !d.is_zero())
            .ok_or_else(|| "Import time limit exceeded".into())
    }
}

fn request(
    client: &Client,
    mut url: Url,
    provider: Provider,
    budget: &mut Budget,
) -> Result<(Url, Vec<u8>), String> {
    for hop in 0..=4 {
        if budget.requests >= budget.max_requests {
            return Err("Import request limit exceeded".into());
        }
        let timeout = budget.remaining()?.min(Duration::from_secs(15));
        let (_, actual_provider) = validated_url(url.as_str())?;
        if actual_provider != provider {
            return Err("Invalid import provider".into());
        }
        budget.requests += 1;
        let response = client
            .get(url.clone())
            .header("Accept-Language", "en-US,en;q=0.9")
            .timeout(timeout)
            .send()
            .map_err(|_| "Import request failed or timed out")?;
        if response.status().is_redirection() {
            if hop == 4 {
                return Err("Too many import redirects".into());
            }
            let location = response
                .headers()
                .get(LOCATION)
                .and_then(|v| v.to_str().ok())
                .ok_or("Import redirect has no valid location")?;
            url = redirect_target(&url, location, provider)?;
            continue;
        }
        if !response.status().is_success() {
            return Err(format!(
                "{}: HTTP {} (resource may be private or unavailable)",
                provider.name(),
                response.status().as_u16()
            ));
        }
        if response
            .content_length()
            .is_some_and(|n| n > MAX_BODY as u64)
        {
            return Err("Import response exceeds 5 MiB".into());
        }
        let mut bytes = Vec::new();
        response
            .take((MAX_BODY + 1) as u64)
            .read_to_end(&mut bytes)
            .map_err(|_| "Unable to read import response")?;
        check_body(&bytes)?;
        budget.remaining()?;
        return Ok((url, bytes));
    }
    Err("Too many import redirects".into())
}

fn check_body(bytes: &[u8]) -> Result<(), String> {
    if bytes.len() > MAX_BODY {
        Err("Import response exceeds 5 MiB".into())
    } else {
        Ok(())
    }
}

fn entity_path(url: &Url, provider: Provider) -> Result<(String, String), String> {
    if is_short(url) {
        return Err("Short link did not resolve to a public resource".into());
    }
    let mut segments: Vec<_> = url
        .path()
        .trim_end_matches('/')
        .split('/')
        .skip(1)
        .collect();
    if provider == Provider::Spotify {
        if segments
            .first()
            .is_some_and(|s| *s == "embed" || s.strip_prefix("intl-").is_some_and(locale))
        {
            segments.remove(0);
        }
    } else if segments.first().is_some_and(|s| locale(s)) {
        segments.remove(0);
    }
    if segments.len() != 2 || !matches!(segments[0], "playlist" | "album" | "track") {
        return Err("Expected a public playlist, album or track link".into());
    }
    let id = segments[1];
    let valid = match provider {
        Provider::Spotify => spotify_id(id),
        Provider::Deezer => decimal_id(id),
    };
    if !valid {
        return Err("Invalid import resource identifier".into());
    }
    Ok((segments[0].into(), id.into()))
}

fn locale(s: &str) -> bool {
    let parts: Vec<_> = s.split('-').collect();
    (parts.len() == 1 || parts.len() == 2)
        && parts
            .iter()
            .all(|s| s.len() == 2 && s.bytes().all(|c| c.is_ascii_alphabetic()))
}
fn spotify_id(s: &str) -> bool {
    s.len() == 22 && s.bytes().all(|c| c.is_ascii_alphanumeric())
}
fn decimal_id(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 20
        && s.bytes().all(|c| c.is_ascii_digit())
        && s.bytes().any(|c| c != b'0')
}

// Scan tags and attributes, rather than depending on attribute order or quoting.
fn next_data(html: &str) -> Result<Value, String> {
    check_body(html.as_bytes())?;
    let lower = html.to_ascii_lowercase();
    let mut pos = 0;
    while let Some(found) = lower[pos..].find("<script") {
        let start = pos + found + 7;
        if !lower
            .as_bytes()
            .get(start)
            .is_some_and(|c| c.is_ascii_whitespace() || *c == b'>')
        {
            pos = start;
            continue;
        }
        let end = tag_end(html, start).ok_or("Spotify: malformed script tag")?;
        let close = lower[end + 1..]
            .find("</script")
            .map(|n| n + end + 1)
            .ok_or("Spotify: unclosed script tag")?;
        if script_id(&html[start..end]) == Some("__NEXT_DATA__") {
            return serde_json::from_str(&html[end + 1..close])
                .map_err(|_| "Spotify: invalid public metadata".into());
        }
        pos = close + 8;
        if pos >= html.len() {
            break;
        }
    }
    Err("Spotify: public metadata not found (page format may have changed)".into())
}
fn tag_end(html: &str, start: usize) -> Option<usize> {
    let mut quote = None;
    for (offset, c) in html.as_bytes()[start..].iter().copied().enumerate() {
        if let Some(q) = quote {
            if c == q {
                quote = None;
            }
        } else if c == b'\'' || c == b'"' {
            quote = Some(c);
        } else if c == b'>' {
            return Some(start + offset);
        }
    }
    None
}
fn script_id(attrs: &str) -> Option<&str> {
    let b = attrs.as_bytes();
    let mut i = 0;
    while i < b.len() {
        while i < b.len() && (b[i].is_ascii_whitespace() || b[i] == b'/') {
            i += 1;
        }
        let start = i;
        while i < b.len() && !b[i].is_ascii_whitespace() && !matches!(b[i], b'=' | b'/') {
            i += 1;
        }
        let name = &attrs[start..i];
        while i < b.len() && b[i].is_ascii_whitespace() {
            i += 1;
        }
        if b.get(i) != Some(&b'=') {
            continue;
        }
        i += 1;
        while i < b.len() && b[i].is_ascii_whitespace() {
            i += 1;
        }
        let quote = b.get(i).copied().filter(|c| matches!(c, b'\'' | b'"'));
        if quote.is_some() {
            i += 1;
        }
        let value_start = i;
        while i < b.len()
            && match quote {
                Some(q) => b[i] != q,
                None => !b[i].is_ascii_whitespace(),
            }
        {
            i += 1;
        }
        let value = &attrs[value_start..i];
        if name.eq_ignore_ascii_case("id") {
            return Some(value);
        }
        if quote.is_some() && i < b.len() {
            i += 1;
        }
    }
    None
}

fn find_entity(node: &Value, depth: usize) -> Option<&Value> {
    if depth > 8 {
        return None;
    }
    if node.get("trackList").is_some_and(Value::is_array) {
        return Some(node);
    }
    match node {
        Value::Object(map) => map.values().find_map(|v| find_entity(v, depth + 1)),
        Value::Array(list) => list.iter().find_map(|v| find_entity(v, depth + 1)),
        _ => None,
    }
}
fn text(value: &Value) -> String {
    value
        .as_str()
        .unwrap_or("")
        .chars()
        .filter(|c| !c.is_control())
        .take(MAX_TEXT)
        .collect::<String>()
        .trim()
        .to_owned()
}
fn first_text(values: &[&Value]) -> String {
    values
        .iter()
        .map(|v| text(v))
        .find(|s| !s.is_empty())
        .unwrap_or_default()
}
fn author(value: &Value) -> String {
    text(value)
        .replace('\u{a0}', " ")
        .split(',')
        .map(|s| s.split_whitespace().collect::<Vec<_>>().join(" "))
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join(", ")
}
fn artists(entity: &Value) -> String {
    let names = entity["artists"]
        .as_array()
        .map(|a| {
            a.iter()
                .map(|v| text(&v["name"]))
                .filter(|s| !s.is_empty())
                .collect::<Vec<_>>()
                .join(", ")
        })
        .unwrap_or_default();
    if names.is_empty() {
        author(&entity["subtitle"])
    } else {
        names
    }
}
fn image(value: &Value) -> String {
    let Some(raw) = value.as_str() else {
        return String::new();
    };
    if raw.len() > MAX_TEXT
        || raw.contains('\\')
        || raw.chars().any(|c| c.is_control() || c.is_whitespace())
    {
        return String::new();
    }
    match Url::parse(raw) {
        Ok(u)
            if u.scheme() == "https"
                && u.host_str().is_some()
                && u.username().is_empty()
                && u.password().is_none()
                && u.port().is_none() =>
        {
            raw.into()
        }
        _ => String::new(),
    }
}
fn best_image(value: &Value) -> String {
    value
        .as_array()
        .and_then(|list| {
            list.iter()
                .filter(|v| !image(&v["url"]).is_empty())
                .max_by_key(|v| v["width"].as_u64().unwrap_or(0))
        })
        .map(|v| image(&v["url"]))
        .unwrap_or_default()
}
fn first_image(values: &[&Value]) -> String {
    values
        .iter()
        .map(|v| image(v))
        .find(|s| !s.is_empty())
        .unwrap_or_default()
}
fn duration(value: &Value, millis: bool) -> u64 {
    let n = value.as_f64().unwrap_or(0.0);
    if !n.is_finite() || n < 0.0 {
        return 0;
    }
    (if millis { n / 1000.0 } else { n })
        .round()
        .min(u32::MAX as f64) as u64
}
fn track(
    source: &str,
    id: &str,
    title: String,
    artist: String,
    album: String,
    cover: &str,
    seconds: u64,
) -> Option<Value> {
    if title.is_empty() || artist.is_empty() {
        return None;
    }
    Some(
        json!({"id": format!("{source}:{id}"), "source": source, "title": title,
        "artist": artist, "album": album, "cover": cover, "duration": seconds}),
    )
}
fn result(
    provider: &str,
    kind: &str,
    id: &str,
    title: String,
    cover: String,
    tracks: Vec<Value>,
    warning: Option<&str>,
) -> Result<Value, String> {
    if tracks.is_empty() {
        return Err(format!("{provider}: no usable public tracks found"));
    }
    Ok(
        json!({"ok": true, "title": title, "tracks": tracks, "cover": cover,
        "provider": provider, "key": if kind == "track" { None } else { Some(format!("{provider}:{kind}:{id}")) }, "warning": warning}),
    )
}
fn spotify_result(data: &Value, kind: &str, id: &str) -> Result<Value, String> {
    let entity = data
        .pointer("/props/pageProps/state/data/entity")
        .filter(|v| v.is_object())
        .or_else(|| find_entity(data, 0))
        .ok_or("Spotify: public entity not found")?;
    let title = first_text(&[&entity["name"], &entity["title"]]);
    let title = if title.is_empty() {
        format!("Spotify {kind}")
    } else {
        title
    };
    let mut cover = best_image(&entity["coverArt"]["sources"]);
    if cover.is_empty() {
        cover = best_image(&entity["images"]);
    }
    let mut tracks = Vec::new();
    let list = entity["trackList"].as_array();
    if kind == "track" && list.is_none() {
        if let Some(t) = track(
            "spotify",
            id,
            first_text(&[&entity["name"], &entity["title"]]),
            artists(entity),
            text(&entity["album"]["name"]),
            &cover,
            duration(&entity["duration"], true),
        ) {
            tracks.push(t);
        }
    } else if let Some(list) = list {
        for item in list.iter().take(MAX_TRACKS) {
            let Some(id) = item["uri"]
                .as_str()
                .and_then(|s| s.strip_prefix("spotify:track:"))
                .filter(|s| spotify_id(s))
            else {
                continue;
            };
            if let Some(t) = track(
                "spotify",
                id,
                first_text(&[&item["title"], &item["name"]]),
                artists(item),
                String::new(),
                &cover,
                duration(&item["duration"], true),
            ) {
                tracks.push(t);
            }
        }
    }
    result(
        "spotify",
        kind,
        id,
        title,
        cover,
        tracks,
        list.filter(|l| l.len() >= 100).map(|_| SPOTIFY_WARNING),
    )
}

fn api_url(kind: &str, id: &str, index: Option<usize>) -> Result<Url, String> {
    if !matches!(kind, "playlist" | "album" | "track")
        || !decimal_id(id)
        || index.is_some_and(|i| i >= MAX_TRACKS)
    {
        return Err("Invalid Deezer API target".into());
    }
    let suffix = index
        .map(|i| format!("/tracks?index={i}&limit=100"))
        .unwrap_or_default();
    Url::parse(&format!("https://api.deezer.com/{kind}/{id}{suffix}"))
        .map_err(|_| "Invalid Deezer API target".into())
}
fn deezer_json(client: &Client, url: Url, budget: &mut Budget) -> Result<Value, String> {
    let (_, bytes) = request(client, url, Provider::Deezer, budget)?;
    let data: Value =
        serde_json::from_slice(&bytes).map_err(|_| "Deezer: invalid public metadata")?;
    validate_deezer(&data)?;
    Ok(data)
}
fn validate_deezer(data: &Value) -> Result<(), String> {
    if !data.is_object() || data.get("error").is_some() {
        return Err("Deezer: public resource unavailable or invalid".into());
    }
    Ok(())
}
fn deezer_total(head: &Value, count: usize) -> usize {
    head["nb_tracks"]
        .as_u64()
        .or_else(|| head.pointer("/tracks/total").and_then(Value::as_u64))
        .map(|n| n.min(usize::MAX as u64) as usize)
        .unwrap_or_else(|| {
            if head
                .pointer("/tracks/next")
                .and_then(Value::as_str)
                .is_some()
            {
                MAX_TRACKS + 1
            } else {
                count
            }
        })
}
fn deezer_result(
    head: &Value,
    items: &[Value],
    kind: &str,
    id: &str,
    incomplete: bool,
) -> Result<Value, String> {
    validate_deezer(head)?;
    let title = text(&head["title"]);
    let title = if title.is_empty() {
        format!("Deezer {kind}")
    } else {
        title
    };
    let cover = first_image(&[
        &head["picture_xl"],
        &head["cover_xl"],
        &head["album"]["cover_xl"],
        &head["picture_big"],
        &head["cover_big"],
    ]);
    let mut tracks = Vec::new();
    for item in items.iter().take(MAX_TRACKS) {
        let item_id = item["id"]
            .as_u64()
            .map(|n| n.to_string())
            .unwrap_or_else(|| text(&item["id"]));
        if !decimal_id(&item_id) {
            continue;
        }
        let artist = first_text(&[&item["artist"]["name"], &head["artist"]["name"]]);
        let album = text(&item["album"]["title"]);
        let album = if album.is_empty() && kind == "album" {
            title.clone()
        } else {
            album
        };
        let art = first_image(&[&item["album"]["cover_xl"], &item["album"]["cover_big"]]);
        if let Some(t) = track(
            "deezer",
            &item_id,
            text(&item["title"]),
            artist,
            album,
            if art.is_empty() { &cover } else { &art },
            duration(&item["duration"], false),
        ) {
            tracks.push(t);
        }
    }
    result("deezer", kind, id, title, cover, tracks,
        incomplete.then_some("Deezer import is incomplete (public pagination, 500-track, six-request or time limit)."))
}

#[cfg(test)]
mod tests {
    use super::*;
    const ID: &str = "1234567890abcdefghijkl";
    fn song() -> Value {
        json!({"uri": format!("spotify:track:{ID}"), "title": "Song", "subtitle": " Artist\u{a0}, Guest ", "duration": 123500})
    }

    #[test]
    fn spotify_next_attributes_and_metadata() {
        let data = json!({"props":{"pageProps":{"state":{"data":{"entity":{
            "name":"Mix", "coverArt":{"sources":[{"width":640,"url":"https://i.scdn.co/image/a"}]},
            "trackList":[song(), {"uri":"spotify:episode:bad","title":"Skip"}]
        }}}}}});
        for attrs in [
            "type='application/json' data-x='>' id = '__NEXT_DATA__'",
            "id=\"__NEXT_DATA__\" type=\"application/json\"",
            "ID=__NEXT_DATA__",
        ] {
            let html = format!(
                "<script data-id='__NEXT_DATA__'>{{}}</script><SCRIPT {attrs}>{data}</SCRIPT>"
            );
            let parsed = next_data(&html).unwrap();
            let output = spotify_result(&parsed, "playlist", ID).unwrap();
            assert_eq!(output["tracks"].as_array().unwrap().len(), 1);
            assert_eq!(output["tracks"][0]["id"], format!("spotify:{ID}"));
            assert_eq!(output["tracks"][0]["artist"], "Artist, Guest");
            assert_eq!(output["tracks"][0]["duration"], 124);
            assert_eq!(output["key"], format!("spotify:playlist:{ID}"));
        }
    }
    #[test]
    fn spotify_single_fallback_depth_and_warning() {
        let single = json!({"props":{"pageProps":{"state":{"data":{"entity":{"name":"Single","artists":[{"name":"Singer"}],"duration":1000}}}}}});
        let output = spotify_result(&single, "track", ID).unwrap();
        assert!(output["key"].is_null());
        assert_eq!(output["tracks"][0]["artist"], "Singer");
        let entity = json!({"trackList": vec![song();100]});
        assert!(
            spotify_result(&json!({"other":[entity.clone()]}), "album", ID).unwrap()["warning"]
                .as_str()
                .unwrap()
                .contains("incomplete")
        );
        let mut nested = entity;
        for _ in 0..8 {
            nested = json!({"child":nested});
        }
        assert!(find_entity(&nested, 0).is_some());
        nested = json!({"child":nested});
        assert!(find_entity(&nested, 0).is_none());
    }
    #[test]
    fn malformed_spotify() {
        for html in [
            "",
            "<script id='__NEXT_DATA__'>{broken}</script>",
            "<script id='__NEXT_DATA__'>{}",
            "<script data-id='__NEXT_DATA__'>{}</script>",
        ] {
            assert!(next_data(html).is_err());
        }
        assert!(spotify_result(
            &json!({"trackList":[{"title":"No identity"}]}),
            "playlist",
            ID
        )
        .is_err());
    }
    #[test]
    fn url_and_redirect_validation() {
        for raw in [
            "http://open.spotify.com/",
            "https://open.spotify.com:443/",
            "https://user:secret@deezer.com/",
            "https://@deezer.com/",
            "https://deezer.com.evil.test/",
            "https://evil.test/",
            "https://open.spotify.com./",
            "https://127.0.0.1/",
            "https://deezer.com\\@evil.test/",
            "https://deezer.com:\n/",
        ] {
            assert!(!handles(raw), "{raw}");
        }
        for host in [
            "open.spotify.com",
            "spotify.link",
            "deezer.com",
            "www.deezer.com",
            "api.deezer.com",
            "link.deezer.com",
            "deezer.page.link",
        ] {
            assert!(handles(&format!("https://{host}/")));
        }
        let base = Url::parse("https://spotify.link/abc").unwrap();
        assert!(redirect_target(
            &base,
            &format!("https://open.spotify.com/playlist/{ID}"),
            Provider::Spotify
        )
        .is_ok());
        for target in [
            "https://example.com/",
            "//open.spotify.com:443/",
            "https://user:secret@open.spotify.com/",
            "http://open.spotify.com/",
            "https://deezer.com/track/1",
        ] {
            assert!(redirect_target(&base, target, Provider::Spotify).is_err());
        }
        assert!(redirect_target(&base, "/relative", Provider::Spotify).is_ok());
    }
    #[test]
    fn exact_entity_paths() {
        for path in [
            format!("/playlist/{ID}"),
            format!("/intl-en/playlist/{ID}"),
            format!("/embed/album/{ID}/"),
        ] {
            assert!(entity_path(
                &Url::parse(&format!("https://open.spotify.com{path}")).unwrap(),
                Provider::Spotify
            )
            .is_ok());
        }
        for path in [
            format!("/junk/playlist/{ID}"),
            format!("/playlist/{ID}/extra"),
            "/playlist/short".into(),
        ] {
            assert!(entity_path(
                &Url::parse(&format!("https://open.spotify.com{path}")).unwrap(),
                Provider::Spotify
            )
            .is_err());
        }
        for path in ["/en/playlist/123", "/pt-br/album/42", "/track/1"] {
            assert!(entity_path(
                &Url::parse(&format!("https://deezer.com{path}")).unwrap(),
                Provider::Deezer
            )
            .is_ok());
        }
        assert!(entity_path(
            &Url::parse("https://deezer.com/track/12evil").unwrap(),
            Provider::Deezer
        )
        .is_err());
    }
    #[test]
    fn deezer_metadata_and_limits() {
        let head = json!({"title":"Album","artist":{"name":"Singer"},"cover_xl":"http://unsafe/image","cover_big":"https://cdn.test/image"});
        let item = json!({"id":42,"title":"Song","album":{"title":"Release"},"duration":240});
        let output = deezer_result(
            &head,
            &[item.clone(), json!({"id":"bad","title":"Skip"})],
            "album",
            "9",
            false,
        )
        .unwrap();
        assert_eq!(output["tracks"].as_array().unwrap().len(), 1);
        assert_eq!(output["tracks"][0]["id"], "deezer:42");
        assert_eq!(output["tracks"][0]["artist"], "Singer");
        assert_eq!(output["tracks"][0]["duration"], 240);
        assert_eq!(output["cover"], "https://cdn.test/image");
        let output = deezer_result(&head, &vec![item; 501], "playlist", "9", true).unwrap();
        assert_eq!(output["tracks"].as_array().unwrap().len(), MAX_TRACKS);
        assert!(output["warning"].is_string());
        assert!(validate_deezer(&json!({"error":{"message":"secret"}})).is_err());
        assert!(validate_deezer(&Value::Null).is_err());
        assert!(deezer_result(&head, &[], "album", "9", false).is_err());
        assert_eq!(
            api_url("playlist", "9", Some(100)).unwrap().as_str(),
            "https://api.deezer.com/playlist/9/tracks?index=100&limit=100"
        );
        assert!(api_url("playlist", "9", Some(500)).is_err());
        assert_eq!(
            deezer_total(&json!({"tracks":{"next":"https://evil.test/"}}), 10),
            501
        );
    }
    #[test]
    fn bounds_and_safe_images() {
        assert!(check_body(&vec![0; MAX_BODY + 1]).is_err());
        assert!(check_body(&vec![0; MAX_BODY]).is_ok());
        for raw in [
            "http://cdn.test/a",
            "https://user:pass@cdn.test/a",
            "javascript:alert(1)",
        ] {
            assert!(image(&json!(raw)).is_empty());
        }
        assert!(image(&json!(format!("https://cdn.test/{}", "a".repeat(MAX_TEXT)))).is_empty());
        assert_eq!(duration(&json!(-2), false), 0);
        let budget = Budget {
            start: Instant::now() - Duration::from_secs(91),
            limit: Duration::from_secs(90),
            requests: 0,
            max_requests: 6,
        };
        assert!(budget.remaining().is_err());
    }
}
