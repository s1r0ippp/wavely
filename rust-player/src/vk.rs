//! Safe public VK URL/metadata parsing, plus legacy static-import regression fixtures.
use reqwest::Url;
#[cfg(test)]
use reqwest::{blocking::Client, header::LOCATION, redirect::Policy};
use scraper::Html;
#[cfg(test)]
use scraper::{ElementRef, Selector};
use serde_json::{json, Value};
#[cfg(test)]
use std::{
    collections::HashSet,
    io::Read,
    time::{Duration, Instant},
};

#[cfg(test)]
const MAX_BODY: usize = 5 * 1024 * 1024;
#[cfg(test)]
const MAX_TRACKS: usize = 500;
const INVALID: &str = "Expected an HTTPS public VK playlist link.";
pub(crate) const AUTH: &str =
    "VK запросил авторизацию. Анонимный импорт остановлен: вход в аккаунт не выполняется.";
#[cfg(test)]
const EMPTY: &str = "На публичной HTML-странице VK не найдены треки. Возможно, список загружается только JavaScript, плейлист закрыт или изменилась разметка. Вход в аккаунт и выполнение JavaScript не выполнялись.";

#[derive(Debug)]
struct Playlist {
    url: Url,
    key: String,
}

// Claim VK URLs even when malformed, so they cannot fall through to yt-dlp.
pub fn handles(input: &str) -> bool {
    Url::parse(input.trim())
        .ok()
        .and_then(|u| u.host_str().map(trusted_host))
        .unwrap_or(false)
}

fn trusted_host(host: &str) -> bool {
    matches!(
        host,
        "vk.com" | "vk.ru" | "www.vk.com" | "www.vk.ru" | "m.vk.com" | "m.vk.ru"
    )
}

pub(crate) fn auth_url(url: &Url) -> bool {
    url.host_str().is_some_and(|h| {
        h.split('.')
            .any(|p| matches!(p, "id" | "login" | "auth" | "oauth"))
    }) || url
        .path()
        .to_ascii_lowercase()
        .split(['/', '_', '-', '.'])
        .any(|p| {
            matches!(
                p,
                "login" | "signin" | "auth" | "authorize" | "oauth" | "join" | "captcha"
            )
        })
        || url.query_pairs().any(|(k, v)| {
            matches!(k.as_ref(), "act" | "action")
                && matches!(
                    v.to_ascii_lowercase().as_str(),
                    "login" | "auth" | "authorize" | "signin"
                )
        })
}

fn safe_url(raw: &str) -> Result<Url, String> {
    if raw.len() > 4096
        || raw.contains('\\')
        || raw.chars().any(|c| c.is_control() || c.is_whitespace())
    {
        return Err(INVALID.into());
    }
    let (scheme, rest) = raw.split_once("://").ok_or(INVALID)?;
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    if !scheme.eq_ignore_ascii_case("https") || authority.contains(['@', ':']) {
        return Err(INVALID.into());
    }
    let url = Url::parse(raw).map_err(|_| INVALID)?;
    if auth_url(&url) {
        return Err(AUTH.into());
    }
    if url.scheme() != "https"
        || !url.host_str().is_some_and(trusted_host)
        || url.fragment().is_some()
    {
        return Err(INVALID.into());
    }
    Ok(url)
}

fn digits(s: &str) -> bool {
    !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit())
}
fn owner(s: &str) -> bool {
    let n = s.strip_prefix('-').unwrap_or(s);
    digits(n) && !n.starts_with('0') && n.len() <= 20
}
fn token(s: &str) -> Option<(&str, &str)> {
    let mut parts = s.split('_');
    let a = parts.next()?;
    let b = parts.next()?;
    if !owner(a) || !digits(b) || b.len() > 20 {
        return None;
    }
    if let Some(key) = parts.next() {
        if key.is_empty()
            || key.len() > 256
            || !key.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
        {
            return None;
        }
    }
    if parts.next().is_some() {
        return None;
    }
    Some((a, b))
}
fn playlist(input: &str) -> Result<Playlist, String> {
    let url = safe_url(input.trim())?;
    let zs: Vec<_> = url.query_pairs().filter(|(k, _)| k == "z").collect();
    let value = if !zs.is_empty() {
        let path = url.path().trim_matches('/');
        if zs.len() != 1
            || !(matches!(path, "" | "music" | "audio")
                || path.strip_prefix("audios").is_some_and(owner))
        {
            return Err(INVALID.into());
        }
        zs[0]
            .1
            .strip_prefix("audio_playlist")
            .ok_or(INVALID)?
            .to_owned()
    } else {
        let path = url.path().strip_prefix("/music/playlist/").ok_or(INVALID)?;
        path.strip_suffix('/').unwrap_or(path).to_owned()
    };
    let (owner, id) = token(&value).ok_or(INVALID)?;
    let key = format!("public-vk:playlist:{owner}_{id}");
    let canonical = Url::parse(&format!(
        "https://{}/music/playlist/{value}",
        url.host_str().ok_or(INVALID)?
    ))
    .map_err(|_| INVALID)?;
    Ok(Playlist {
        url: canonical,
        key,
    })
}

/// Validate and canonicalize without fetching or exposing authentication state.
pub(crate) fn canonical(input: &str) -> Result<(Url, String), String> {
    let target = playlist(input)?;
    Ok((target.url, target.key))
}

/// Convert an untrusted rendered row into metadata only (never stream URLs).
pub(crate) fn snapshot_row(row: &Value) -> Option<Value> {
    use sha1::{Digest, Sha1};
    let data = match &row["audio"] {
        Value::String(raw) => serde_json::from_str(raw).unwrap_or(Value::Null),
        value => value.clone(),
    };
    let field = |index: usize, name: &str| {
        if data.is_array() {
            &data[index]
        } else {
            &data[name]
        }
    };
    let title = clean(row["title"].as_str().unwrap_or(""));
    let title = if title.is_empty() {
        decoded(field(3, "title").as_str().unwrap_or(""))
    } else {
        title
    };
    let artist = clean(row["artist"].as_str().unwrap_or(""));
    let artist = if artist.is_empty() {
        decoded(
            field(4, "artist")
                .as_str()
                .or_else(|| data["performer"].as_str())
                .unwrap_or(""),
        )
    } else {
        artist
    };
    if title.is_empty() || artist.is_empty() {
        return None;
    }
    let mut seconds = duration(&row["duration"]);
    if seconds == 0 {
        seconds = duration(field(5, "duration"));
    }
    let valid_id = |s: &str| {
        s.split_once('_')
            .is_some_and(|(a, b)| owner(a) && digits(b) && b.len() <= 20)
    };
    let scalar = |v: &Value| {
        v.as_str()
            .map(str::to_owned)
            .unwrap_or_else(|| v.to_string())
    };
    let fallback = format!(
        "{}_{}",
        scalar(field(1, "owner_id")),
        scalar(field(0, "id"))
    );
    let full = row["id"]
        .as_str()
        .filter(|s| valid_id(s))
        .unwrap_or(&fallback);
    let id = if valid_id(full) {
        format!("public-vk:{full}")
    } else {
        let identity = json!([artist.to_lowercase(), title.to_lowercase(), seconds]).to_string();
        format!("public-vk:metadata:{:x}", Sha1::digest(identity.as_bytes()))
    };
    let mut cover = image(row["cover"].as_str().unwrap_or(""));
    if cover.is_empty() {
        cover = field(14, "cover")
            .as_str()
            .unwrap_or("")
            .split(',')
            .rev()
            .map(image)
            .find(|s| !s.is_empty())
            .unwrap_or_default();
    }
    Some(
        json!({"id":id,"source":"public-vk","title":title,"artist":artist,"duration":seconds,"album":"","cover":cover}),
    )
}

pub(crate) fn snapshot_metadata(title: &str, cover: &str) -> (String, String) {
    (clean(title), image(cover))
}

#[cfg(test)]
pub fn import(input: &str) -> Result<Value, String> {
    let target = playlist(input)?;
    let start = Instant::now();
    let client = Client::builder().redirect(Policy::none()).connect_timeout(Duration::from_secs(10))
        .timeout(Duration::from_secs(30)).user_agent("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/130.0.0.0 Safari/537.36")
        .build().map_err(|_| "Не удалось создать клиент импорта VK")?;
    let mut url = target.url.clone();
    for redirects in 0..=3 {
        let remaining = Duration::from_secs(30)
            .checked_sub(start.elapsed())
            .filter(|d| !d.is_zero())
            .ok_or("VK: превышен лимит времени 30 секунд")?;
        let mut response = client
            .get(url.clone())
            .timeout(remaining)
            .send()
            .map_err(|_| "Не удалось загрузить публичную страницу VK: проверьте сеть и HTTPS")?;
        if matches!(response.status().as_u16(), 401 | 403) {
            return Err(AUTH.into());
        }
        if response.status().is_redirection() {
            if redirects == 3 {
                return Err("VK: превышен лимит перенаправлений".into());
            }
            let location = response
                .headers()
                .get(LOCATION)
                .and_then(|v| v.to_str().ok())
                .ok_or("VK: некорректное перенаправление")?;
            let next = url
                .join(location)
                .map_err(|_| "VK: некорректное перенаправление")?;
            // Validate before the next request, including relative auth routes. Do not send
            // even harmless-looking server-selected query parameters to another endpoint.
            safe_url(next.as_str())?;
            let redirected = playlist(next.as_str())?;
            if redirected.key != target.key {
                return Err("VK: перенаправление на другой плейлист заблокировано".into());
            }
            url = redirected.url;
            continue;
        }
        if !response.status().is_success() {
            return Err(format!("VK: ошибка HTTP {}", response.status().as_u16()));
        }
        if response
            .content_length()
            .is_some_and(|n| n > MAX_BODY as u64)
        {
            return Err("VK: страница превышает лимит 5 МиБ".into());
        }
        let mut bytes = Vec::new();
        response
            .by_ref()
            .take((MAX_BODY + 1) as u64)
            .read_to_end(&mut bytes)
            .map_err(|_| "VK: ошибка чтения публичной страницы")?;
        if bytes.len() > MAX_BODY {
            return Err("VK: страница превышает лимит 5 МиБ".into());
        }
        let html = decode_page(&bytes)?;
        return parse_page(&html, &target);
    }
    Err("VK: превышен лимит перенаправлений".into())
}

#[cfg(test)]
fn decode_page(bytes: &[u8]) -> Result<String, String> {
    if let Ok(html) = std::str::from_utf8(bytes) {
        return Ok(html.to_owned());
    }
    // Legacy VK public pages declare windows-1251 in their HTML head.
    let head = String::from_utf8_lossy(&bytes[..bytes.len().min(8192)]).to_ascii_lowercase();
    if !head.contains("windows-1251") && !head.contains("cp1251") {
        return Err("VK: неподдерживаемая кодировка страницы".into());
    }
    let (text, _, errors) = encoding_rs::WINDOWS_1251.decode(bytes);
    if errors {
        return Err("VK: повреждённая кодировка страницы".into());
    }
    Ok(text.into_owned())
}

#[cfg(test)]
fn selector(css: &str) -> Selector {
    Selector::parse(css).expect("constant VK selector")
}
fn clean(s: &str) -> String {
    s.split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .chars()
        .take(1000)
        .collect()
}
fn decoded(s: &str) -> String {
    clean(
        &Html::parse_fragment(s)
            .root_element()
            .text()
            .collect::<String>(),
    )
}
#[cfg(test)]
fn pick(root: ElementRef<'_>, css: &str) -> String {
    root.select(&selector(css))
        .map(|e| clean(&e.text().collect::<String>()))
        .find(|s| !s.is_empty())
        .unwrap_or_default()
}
fn image(raw: &str) -> String {
    Url::parse(raw)
        .ok()
        .filter(|u| {
            u.scheme() == "https"
                && u.username().is_empty()
                && u.password().is_none()
                && u.port().is_none()
        })
        .map(|u| u.to_string())
        .unwrap_or_default()
}
#[cfg(test)]
fn artwork(root: ElementRef<'_>) -> String {
    root.select(&selector("img"))
        .flat_map(|e| [e.value().attr("data-src"), e.value().attr("src")])
        .flatten()
        .map(image)
        .find(|s| !s.is_empty())
        .unwrap_or_default()
}
fn duration(value: &Value) -> u64 {
    if let Some(n) = value.as_f64() {
        return if n.is_finite() && n >= 0.0 {
            n.round() as u64
        } else {
            0
        };
    }
    let s = value.as_str().unwrap_or("").trim();
    if s.contains(':') {
        let parts: Vec<_> = s.split(':').collect();
        if !(2..=3).contains(&parts.len())
            || parts.iter().enumerate().any(|(i, p)| {
                !digits(p) || (i > 0 && (p.len() != 2 || p.parse::<u64>().unwrap_or(60) > 59))
            })
        {
            return 0;
        }
        return parts
            .iter()
            .try_fold(0_u64, |n, p| {
                n.checked_mul(60)?.checked_add(p.parse::<u64>().ok()?)
            })
            .unwrap_or(0);
    }
    s.parse::<f64>()
        .ok()
        .filter(|n| n.is_finite() && *n >= 0.0)
        .map(|n| n.round() as u64)
        .unwrap_or(0)
}
#[cfg(test)]
fn parse_row(row: ElementRef<'_>) -> Option<Value> {
    let data: Value = row
        .value()
        .attr("data-audio")
        .and_then(|s| serde_json::from_str(s).ok())
        .unwrap_or(Value::Null);
    let field = |index: usize, name: &str| {
        if data.is_array() {
            &data[index]
        } else {
            &data[name]
        }
    };
    let title = pick(row, ".audio_row__title_inner, .audio_row__title, [data-testid='audio-title'], [data-testid='track-title'], [class*='AudioCell__title'], [class*='SimpleCell__content']");
    let title = if title.is_empty() {
        decoded(field(3, "title").as_str().unwrap_or(""))
    } else {
        title
    };
    let artist = pick(row, ".audio_row__performers, .audio_row__performer, [data-testid='audio-artist'], [data-testid='track-artist'], [class*='AudioCell__artist'], [class*='SimpleCell__subtitle']");
    let artist = if artist.is_empty() {
        decoded(
            field(4, "artist")
                .as_str()
                .or_else(|| data["performer"].as_str())
                .unwrap_or(""),
        )
    } else {
        artist
    };
    if title.is_empty() || artist.is_empty() {
        return None;
    }
    let dom_duration = pick(
        row,
        ".audio_row__duration, [data-testid='audio-duration'], [data-testid='track-duration']",
    );
    let seconds = if dom_duration.is_empty() {
        duration(field(5, "duration"))
    } else {
        duration(&json!(dom_duration))
    };
    let id_string = |v: &Value| {
        v.as_str()
            .map(str::to_owned)
            .unwrap_or_else(|| v.to_string())
    };
    let fallback = format!(
        "{}_{}",
        id_string(field(1, "owner_id")),
        id_string(field(0, "id"))
    );
    let full = row
        .value()
        .attr("data-full-id")
        .or_else(|| row.value().attr("data-audio-id"))
        .unwrap_or(&fallback);
    let id = full
        .split_once('_')
        .filter(|(a, b)| owner(a) && digits(b))
        .map(|_| format!("public-vk:{full}"))
        .unwrap_or_default();
    let mut cover = artwork(row);
    if cover.is_empty() {
        cover = field(14, "cover")
            .as_str()
            .unwrap_or("")
            .split(',')
            .rev()
            .map(image)
            .find(|s| !s.is_empty())
            .unwrap_or_default();
    }
    Some(
        json!({"id":id,"source":"public-vk","title":title,"artist":artist,"duration":seconds,"album":"","cover":cover}),
    )
}
#[cfg(test)]
fn parse_page(html: &str, target: &Playlist) -> Result<Value, String> {
    if html.len() > MAX_BODY {
        return Err("VK: страница превышает лимит 5 МиБ".into());
    }
    let doc = Html::parse_document(html);
    // Explicit login/challenge controls, not text matches: a public page can contain
    // login links, CSRF fields and a login footer without requiring authentication.
    if doc.select(&selector("input[type='password'], #login_form, form[action*='/login'], form[action*='/authorize'], input[name='captcha_key'], iframe[src*='captcha']")).next().is_some() { return Err(AUTH.into()); }
    let root = doc.root_element();
    let mut title = pick(
        root,
        ".audio_pl__title, .AudioPlaylistSnippet__title, [data-testid='playlist-title'], h1",
    );
    if title.is_empty() {
        title = doc
            .select(&selector("meta[property='og:title']"))
            .next()
            .and_then(|e| e.value().attr("content"))
            .map(clean)
            .unwrap_or_default();
    }
    if title.is_empty() {
        title = "Публичный плейлист VK".into();
    }
    let mut cover = doc
        .select(&selector("meta[property='og:image']"))
        .next()
        .and_then(|e| e.value().attr("content"))
        .map(image)
        .unwrap_or_default();
    if cover.is_empty() {
        cover = doc
            .select(&selector(
                ".audio_pl__cover, .AudioPlaylistSnippet__cover, [data-testid='playlist-cover']",
            ))
            .map(artwork)
            .find(|s| !s.is_empty())
            .unwrap_or_default();
    }
    let mut seen = HashSet::new();
    let mut tracks = Vec::new();
    // Only confirmed audio rows; never extract arbitrary page text or script strings.
    for row in doc.select(&selector("[data-audio], .audio_row, [data-testid='audio-row'], [data-testid='audio-track'], [class*='AudioCellCompositeRowsLayout__root']")) {
        if let Some(mut track) = parse_row(row) {
            let id = track["id"].as_str().unwrap_or("");
            let identity = if id.is_empty() { json!([track["artist"].as_str().unwrap_or("").to_lowercase(), track["title"].as_str().unwrap_or("").to_lowercase(), track["duration"]]).to_string() } else { id.to_owned() };
            if !seen.insert(identity) { continue; }
            if id.is_empty() { track["id"] = json!(format!("{}:metadata:{}", target.key, tracks.len() + 1)); }
            tracks.push(track);
            if tracks.len() == MAX_TRACKS { break; }
        }
    }
    if tracks.is_empty() {
        return Err(EMPTY.into());
    }
    if cover.is_empty() {
        cover = tracks
            .iter()
            .filter_map(|t| t["cover"].as_str())
            .find(|s| !s.is_empty())
            .unwrap_or("")
            .to_owned();
    }
    for track in &mut tracks {
        if track["cover"] == "" {
            track["cover"] = json!(cover);
        }
    }
    let warning = format!("Импорт публичной страницы VK может быть неполным. Читается только статический HTML, без JavaScript и подгрузки. Сверьте количество треков с оригиналом. Найдено треков: {} (лимит 500). Воспроизведение подбирается по названию и исполнителю на YouTube и может отличаться от оригинала.", tracks.len());
    Ok(
        json!({"ok":true,"source":"public-vk","provider":"public-vk","key":target.key,"url":target.url.as_str(),"title":title,"cover":cover,"tracks":tracks,"warning":warning}),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    const LINK: &str = "https://vk.ru/music/playlist/459269185_20_1f7bc64371a3d848fa";
    #[test]
    #[ignore = "requires live VK network access; static public HTML may be unavailable"]
    fn live_public_playlist() {
        let result = import(LINK).unwrap_or_else(|error| panic!("Live VK import: {error}"));
        assert!(!result["tracks"].as_array().unwrap().is_empty());
        println!(
            "Live VK: {} static tracks",
            result["tracks"].as_array().unwrap().len()
        );
    }
    #[test]
    fn legacy_urls_and_access_keys() {
        let p = playlist(&format!("{LINK}?tracking=ignored")).unwrap();
        assert_eq!(p.url.as_str(), LINK);
        assert_eq!(p.key, "public-vk:playlist:459269185_20");
        assert_eq!(
            playlist("https://m.vk.com/audio?z=audio_playlist-123_20_abc-123")
                .unwrap()
                .url
                .as_str(),
            "https://m.vk.com/music/playlist/-123_20_abc-123"
        );
        assert!(playlist("https://vk.ru/?z=audio_playlist1_2_key").is_ok());
    }
    #[test]
    fn unsafe_and_ambiguous_urls() {
        for raw in [
            "http://vk.ru/music/playlist/1_2",
            "https://vk.ru.evil.test/music/playlist/1_2",
            "https://user:pass@vk.ru/music/playlist/1_2",
            "https://vk.ru:443/music/playlist/1_2",
            "https://vk.ru/music/playlist/1_2/extra",
            "https://vk.ru/music/playlist/0_2",
            "https://vk.ru/music/playlist/1_2#login",
            "https://vk.ru/login?z=audio_playlist1_2",
            "https://vk.ru/music?z=audio_playlist1_2/extra",
            "https://vk.ru/music?z=audio_playlist1_2&z=audio_playlist3_4",
            "https://vk.ru/music/playlist/1_2?act=login",
            "https://vk.ru/music/playlist/1_2_bad%2Fkey",
            "https://127.0.0.1/music/playlist/1_2",
            "https://sub.vk.ru/music/playlist/1_2",
        ] {
            assert!(playlist(raw).is_err(), "{raw}");
        }
        assert!(handles("http://vk.com/music/playlist/1_2"));
        assert!(!handles("https://evil.test/?z=audio_playlist1_2"));
        for raw in [
            "https://id.vk.com/",
            "https://vk.ru/auth",
            "https://vk.com/authorize",
        ] {
            assert_eq!(safe_url(raw).unwrap_err(), AUTH);
        }
    }
    // Tuple and DOM fixtures mirror electron/public-playlist.test.cjs, including
    // DOM precedence, entity decoding and metadata-only tracks (no stream URLs).
    #[test]
    fn tuple_object_dom_and_deduplication() {
        let html = r#"<h1>Playlist &amp; mix</h1><meta property="og:image" content="https://sun.example/cover.jpg">
        <a href="/login">Login</a><footer>csrf login</footer><input name="csrf" value="secret">
        <div data-audio='[12,7,"https://secret.example/audio","Song &amp; sound","Artist",123,null,null,null,null,null,null,null,null,"https://sun.example/small.jpg,https://sun.example/large.jpg"]'></div>
        <div data-audio='[12,7,"secret","Duplicate","Artist",123]'></div>
        <div class="audio_row" data-audio='{"owner_id":-7,"id":9,"title":"Tuple","performer":"Name","duration":80}'><span class="audio_row__title_inner"> DOM  title </span><span class="audio_row__duration">1:02:03</span></div>
        <div class="audio_row" data-full-id="-1_2"><span class="audio_row__title">Song</span><span class="audio_row__performers">Artist</span><span class="audio_row__duration">03:21</span></div>"#;
        let result = parse_page(html, &playlist(LINK).unwrap()).unwrap();
        assert_eq!(result["tracks"].as_array().unwrap().len(), 3);
        assert_eq!(result["tracks"][0]["id"], "public-vk:7_12");
        assert_eq!(result["tracks"][0]["title"], "Song & sound");
        assert_eq!(
            result["tracks"][0]["cover"],
            "https://sun.example/large.jpg"
        );
        assert_eq!(result["tracks"][1]["duration"], 3723);
        assert_eq!(result["tracks"][1]["title"], "DOM title");
        assert_eq!(result["tracks"][2]["duration"], 201);
        assert!(!result.to_string().contains("secret"));
        assert!(result["warning"]
            .as_str()
            .unwrap()
            .contains("может быть неполным"));
    }
    #[test]
    fn auth_and_js_shell_fail_closed() {
        for html in [
            "<form id='login_form'></form>",
            "<input type='password'>",
            "<form action='/authorize'></form>",
            "<input name='captcha_key'>",
        ] {
            assert_eq!(
                parse_page(html, &playlist(LINK).unwrap()).unwrap_err(),
                AUTH
            );
        }
        for html in [
            "<script>renderPlaylist()</script>",
            "<div data-audio='[1,2]'></div>",
            "<h1>Private playlist</h1>",
        ] {
            assert_eq!(
                parse_page(html, &playlist(LINK).unwrap()).unwrap_err(),
                EMPTY
            );
        }
        assert!(parse_page(&"x".repeat(MAX_BODY + 1), &playlist(LINK).unwrap()).is_err());
    }
    #[test]
    fn legacy_encoding() {
        let html = "<meta charset='windows-1251'><h1>Плейлист</h1>";
        let (bytes, _, _) = encoding_rs::WINDOWS_1251.encode(html);
        assert_eq!(decode_page(&bytes).unwrap(), html);
        assert!(decode_page(&[0xff, 0xfe, 0x80]).is_err());
    }
    #[test]
    fn bounded_metadata_and_tracks() {
        let row = "<div class='audio_row'><b class='audio_row__title'>Song</b><i class='audio_row__performers'>Artist</i></div>";
        assert_eq!(
            parse_page(&row.repeat(2), &playlist(LINK).unwrap()).unwrap()["tracks"]
                .as_array()
                .unwrap()
                .len(),
            1
        );
        let html: String = (0..510)
            .map(|i| format!("<div data-audio='[{i},7,\"\",\"Song\",\"Artist\",123]'></div>"))
            .collect();
        assert_eq!(
            parse_page(&html, &playlist(LINK).unwrap()).unwrap()["tracks"]
                .as_array()
                .unwrap()
                .len(),
            500
        );
        for value in [json!("abc"), json!("1:99"), json!(-1)] {
            assert_eq!(duration(&value), 0);
        }
        assert_eq!(duration(&json!("12.5")), 13);
        assert_eq!(image("javascript:alert(1)"), "");
    }
}
