//! Public, unauthenticated YouTube Music Innertube artist pages. Call on a worker thread.
//! Browser cookies are deliberately not read: Rust cannot decrypt browser cookie stores.
//! No channel-video or track-search fallback is used, including on network/parser errors.

use reqwest::blocking::Client;
use serde_json::{json, Value};
use std::{
    collections::HashSet,
    io::Read,
    path::Path,
    time::{Duration, Instant},
};

const MAX_BODY: u64 = 8 * 1024 * 1024;
const ARTIST_TYPE: &str = "MUSIC_PAGE_TYPE_ARTIST";
// This is the literal, percent-escaped filter used by YouTube Music, not a URL query.
const ARTISTS_FILTER: &str = "EgWKAQIgAQ%3D%3D";

pub fn artist(input: &str, dir: &Path) -> Result<Value, String> {
    let input = artist_input(input)?;
    let started = Instant::now();
    let client = client(dir)?;
    let id = if channel_id(input) {
        input.to_owned()
    } else {
        let document = post(
            &client,
            "search",
            json!({"query": input, "params": ARTISTS_FILTER}),
            remaining(started)?,
        )?;
        resolve_artist(input, &document)?
    };
    let document = post(
        &client,
        "browse",
        json!({"browseId": id}),
        remaining(started)?,
    )?;
    let mut result = artist_document(&id, &document)?;
    expand_tracks(&mut result, &document, true, false, |body| {
        post(&client, "browse", body, remaining(started)?)
    })?;
    Ok(result)
}

fn client(dir: &Path) -> Result<Client, String> {
    let settings = crate::network::get(dir)?;
    // Disable environment/system proxies even when an explicit proxy is configured.
    let mut builder = Client::builder()
        .no_proxy()
        .timeout(Duration::from_secs(20))
        .redirect(reqwest::redirect::Policy::none())
        .user_agent("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36");
    if settings["settings"]["mode"].as_str() == Some("proxy") {
        let proxy = settings["settings"]["proxyUrl"]
            .as_str()
            .ok_or("Missing network proxy setting")?;
        builder = builder.proxy(
            reqwest::Proxy::all(proxy).map_err(|_| "Invalid YouTube Music proxy configuration")?,
        );
    }
    builder
        .build()
        .map_err(|_| "Cannot create YouTube Music client".into())
}

fn remaining(started: Instant) -> Result<Duration, String> {
    let left = Duration::from_secs(90)
        .checked_sub(started.elapsed())
        .filter(|left| !left.is_zero())
        .ok_or("YouTube Music total request timeout")?;
    Ok(left.min(Duration::from_secs(20)))
}

fn post(
    client: &Client,
    endpoint: &str,
    mut body: Value,
    timeout: Duration,
) -> Result<Value, String> {
    body["context"] = json!({"client": {
        "clientName": "WEB_REMIX", "clientVersion": "1.20241125.01.00", "hl": "ru", "gl": "US"
    }});
    let response = client
        .post(format!(
            "https://music.youtube.com/youtubei/v1/{endpoint}?prettyPrint=false"
        ))
        .timeout(timeout)
        .header("Origin", "https://music.youtube.com")
        .json(&body)
        .send()
        .map_err(|_| "YouTube Music request failed (network, proxy or timeout)")?;
    if !response.status().is_success() {
        return Err(format!(
            "YouTube Music returned HTTP {}",
            response.status().as_u16()
        ));
    }
    if response
        .content_length()
        .is_some_and(|length| length > MAX_BODY)
    {
        return Err("YouTube Music response exceeds 8 MiB".into());
    }
    let mut bytes = Vec::new();
    response
        .take(MAX_BODY + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| "Cannot read YouTube Music response (network or timeout)")?;
    if bytes.len() as u64 > MAX_BODY {
        return Err("YouTube Music response exceeds 8 MiB".into());
    }
    let document: Value =
        serde_json::from_slice(&bytes).map_err(|_| "YouTube Music returned invalid JSON")?;
    if document.get("error").is_some() {
        return Err("YouTube Music returned an API error".into());
    }
    Ok(document)
}

fn valid_id(id: &str) -> bool {
    !id.is_empty()
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

fn channel_id(id: &str) -> bool {
    id.len() == 24 && id.starts_with("UC") && valid_id(id)
}

fn artist_input(input: &str) -> Result<&str, String> {
    if input.chars().any(char::is_control) {
        return Err("Artist input must not contain control characters".into());
    }
    let input = input
        .trim()
        .strip_prefix("name:")
        .unwrap_or(input.trim())
        .trim();
    if input.is_empty() || input.chars().count() > 200 || input.contains("://") {
        return Err("Enter an artist name or a valid UC artist browse ID".into());
    }
    if input.starts_with("UC") && !channel_id(input) {
        return Err("Invalid UC artist browse ID (expected UC and 22 ID characters)".into());
    }
    Ok(input)
}

fn normalized(name: &str) -> String {
    name.split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_lowercase()
}

fn text(value: &Value) -> String {
    if let Some(text) = value.get("simpleText").and_then(Value::as_str) {
        return text.trim().to_owned();
    }
    array(value, "runs")
        .iter()
        .filter_map(|run| run["text"].as_str())
        .collect::<String>()
        .trim()
        .to_owned()
}

fn array<'a>(value: &'a Value, key: &str) -> &'a [Value] {
    value
        .get(key)
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or(&[])
}

// Only named renderer boundaries are discovered recursively. Items are parsed from
// their shelf's direct contents, never from nested recommendation/menu endpoints.
fn renderers<'a>(value: &'a Value, keys: &[&str], out: &mut Vec<&'a Value>) {
    match value {
        Value::Object(object) => {
            for (key, child) in object {
                if keys.contains(&key.as_str()) {
                    out.push(child);
                } else {
                    renderers(child, keys, out);
                }
            }
        }
        Value::Array(items) => {
            for child in items {
                renderers(child, keys, out);
            }
        }
        _ => {}
    }
}

fn browse(endpoint: &Value) -> Option<(&str, &str)> {
    let endpoint = endpoint.get("browseEndpoint")?;
    Some((
        endpoint["browseId"].as_str()?,
        endpoint
            .pointer(
                "/browseEndpointContextSupportedConfigs/browseEndpointContextMusicConfig/pageType",
            )
            .and_then(Value::as_str)
            .unwrap_or(""),
    ))
}

fn title_value(item: &Value) -> &Value {
    item.pointer("/flexColumns/0/musicResponsiveListItemFlexColumnRenderer/text")
        .unwrap_or(&item["title"])
}

fn resolve_artist(name: &str, document: &Value) -> Result<String, String> {
    let mut items = Vec::new();
    renderers(document, &["musicResponsiveListItemRenderer"], &mut items);
    let wanted = normalized(name);
    let mut ids = HashSet::new();
    for item in items {
        if let Some((id, ARTIST_TYPE)) = browse(&item["navigationEndpoint"]) {
            if channel_id(id) && normalized(&text(title_value(item))) == wanted {
                ids.insert(id.to_owned());
            }
        }
    }
    match ids.len() {
        1 => Ok(ids.into_iter().next().unwrap()),
        0 => Err("No exact YouTube Music artist match; use a UC artist browse ID".into()),
        _ => Err("Artist name is ambiguous; use a UC artist browse ID".into()),
    }
}

fn cover(value: &Value) -> String {
    let mut thumbnails = Vec::new();
    if value.is_array() || value.get("url").is_some() {
        thumbnails.push(value);
    } else {
        renderers(value, &["thumbnails", "thumbnail"], &mut thumbnails);
    }
    // A thumbnail may itself wrap another renderer rather than an array.
    let nested: Vec<String> = thumbnails
        .iter()
        .filter(|v| !v.is_array() && v.get("url").is_none())
        .map(|v| cover(v))
        .filter(|v| !v.is_empty())
        .collect();
    thumbnails
        .iter()
        .flat_map(|list| {
            list.as_array()
                .map(Vec::as_slice)
                .unwrap_or(std::slice::from_ref(*list))
        })
        .rev()
        .filter_map(|item| item["url"].as_str())
        .find(|url| {
            reqwest::Url::parse(url).is_ok_and(|url| {
                url.scheme() == "https"
                    && url.host_str().is_some()
                    && url.username().is_empty()
                    && url.password().is_none()
            })
        })
        .map(str::to_owned)
        .or_else(|| nested.into_iter().next())
        .unwrap_or_default()
}

fn item_cover(item: &Value) -> String {
    ["thumbnailRenderer", "thumbnail", "thumbnails", "background"]
        .iter()
        .map(|key| cover(&item[*key]))
        .find(|image| !image.is_empty())
        .unwrap_or_default()
}

fn track_album(item: &Value) -> String {
    let mut runs = Vec::new();
    for column in array(item, "flexColumns").iter().skip(1) {
        renderers(column, &["runs"], &mut runs);
    }
    renderers(&item["subtitle"], &["runs"], &mut runs);
    runs.iter()
        .flat_map(|runs| runs.as_array().into_iter().flatten())
        .find(|run| {
            browse(&run["navigationEndpoint"])
                .is_some_and(|(id, kind)| id.starts_with("MPR") || kind == "MUSIC_PAGE_TYPE_ALBUM")
        })
        .and_then(|run| run["text"].as_str())
        .unwrap_or("")
        .trim()
        .to_owned()
}

fn duration(text: &str) -> Option<u64> {
    let parts: Vec<_> = text.trim().split(':').collect();
    if !(2..=3).contains(&parts.len())
        || parts
            .iter()
            .any(|p| p.is_empty() || !p.bytes().all(|c| c.is_ascii_digit()))
    {
        return None;
    }
    let mut total = 0u64;
    for (index, part) in parts.iter().enumerate() {
        let number = part.parse::<u64>().ok()?;
        if index > 0 && number >= 60 {
            return None;
        }
        total = total.checked_mul(60)?.checked_add(number)?;
    }
    Some(total)
}

fn track_duration(item: &Value) -> u64 {
    let mut values = Vec::new();
    renderers(&item["fixedColumns"], &["text"], &mut values);
    values
        .iter()
        .find_map(|value| duration(&text(value)))
        .or_else(|| {
            let subtitle = text(&item["subtitle"]);
            subtitle.split(['•', '·']).find_map(duration)
        })
        .unwrap_or(0)
}

fn item_renderer(value: &Value) -> Option<&Value> {
    value
        .get("musicResponsiveListItemRenderer")
        .or_else(|| value.get("musicTwoRowItemRenderer"))
}

fn watch_id(item: &Value) -> Option<&str> {
    // An explicit watch endpoint is required; playlist IDs and browse IDs are not videos.
    ["/navigationEndpoint/watchEndpoint/videoId",
     "/playlistItemData/videoId",
     "/playNavigationEndpoint/watchEndpoint/videoId",
     "/overlay/musicItemThumbnailOverlayRenderer/content/musicPlayButtonRenderer/playNavigationEndpoint/watchEndpoint/videoId"]
        .iter().find_map(|path| item.pointer(path).and_then(Value::as_str)
            .filter(|id| id.len() == 11 && valid_id(id)))
}

fn authors(item: &Value) -> String {
    let mut runs = Vec::new();
    // Restrict credits to displayed text, excluding menus and hidden endpoints.
    for column in array(item, "flexColumns").iter().skip(1) {
        renderers(column, &["runs"], &mut runs);
    }
    for key in [
        "subtitle",
        "straplineTextOne",
        "straplineTextTwo",
        "secondSubtitle",
    ] {
        renderers(&item[key], &["runs"], &mut runs);
    }
    let mut names = Vec::new();
    for run in runs
        .iter()
        .flat_map(|runs| runs.as_array().into_iter().flatten())
    {
        if let Some((id, ARTIST_TYPE)) = browse(&run["navigationEndpoint"]) {
            let name = run["text"].as_str().unwrap_or("").trim();
            if channel_id(id) && !name.is_empty() && !names.contains(&name) {
                names.push(name);
            }
        }
    }
    names.join(", ")
}

fn track(item: &Value, page_name: &str) -> Option<Value> {
    // Artist/album cards can contain a play overlay, but are not song/video cards.
    if browse(&item["navigationEndpoint"]).is_some() {
        return None;
    }
    let id = watch_id(item)?;
    let title = text(title_value(item));
    if title.is_empty() {
        return None;
    }
    let author = authors(item);
    let image = item_cover(item);
    let image = if image.is_empty() {
        format!("https://i.ytimg.com/vi/{id}/hqdefault.jpg")
    } else {
        image
    };
    Some(json!({"id": id, "title": title,
        "artist": if author.is_empty() { page_name } else { &author },
        "cover": image, "source": "youtube",
        "album": track_album(item), "duration": track_duration(item)}))
}

fn collection_card(item: &Value) -> Option<Value> {
    let (id, page_type) = browse(&item["navigationEndpoint"])?;
    let (id, kind) = if id.starts_with("MPR") {
        (id, "album")
    } else {
        (id.strip_prefix("VL")?, "playlist")
    };
    if page_type == ARTIST_TYPE || !valid_id(id) {
        return None;
    }
    let title = text(title_value(item));
    if title.is_empty() {
        return None;
    }
    Some(json!({"id": id, "kind": kind, "title": title,
        "subtitle": text(&item["subtitle"]), "cover": item_cover(item),
        "source": "youtube"}))
}

/// Browse only genuine Music album/playlist cards; never reinterpret a video ID.
pub fn collection(card: &Value, dir: &Path) -> Result<Value, String> {
    let id = collection_id(card)?;
    let started = Instant::now();
    let client = client(dir)?;
    let document = post(
        &client,
        "browse",
        json!({"browseId": id}),
        remaining(started)?,
    )?;
    let mut result = collection_document(&document, card)?;
    expand_tracks(
        &mut result,
        &document,
        false,
        card["kind"] == "album",
        |body| post(&client, "browse", body, remaining(started)?),
    )?;
    Ok(result)
}

fn collection_id(card: &Value) -> Result<String, String> {
    let id = card["id"].as_str().ok_or("Missing Music collection ID")?;
    if !valid_id(id) || id.len() > 256 {
        return Err("Invalid Music collection ID".into());
    }
    match card["kind"].as_str() {
        Some("album") if id.starts_with("MPR") && id.len() > 3 => Ok(id.to_owned()),
        Some("playlist") if !id.starts_with("UC") && !id.starts_with("MPR") => {
            let clean = id.strip_prefix("VL").unwrap_or(id);
            if clean.is_empty() {
                return Err("Invalid Music playlist ID".into());
            }
            Ok(format!("VL{clean}"))
        }
        _ => Err("Expected a Music album or playlist card".into()),
    }
}

fn collection_document(document: &Value, card: &Value) -> Result<Value, String> {
    let mut headers = Vec::new();
    // Responsive album headers live in the primary tab, not always document.header.
    renderers(
        document,
        &[
            "musicResponsiveHeaderRenderer",
            "musicDetailHeaderRenderer",
            "musicEditablePlaylistDetailHeaderRenderer",
        ],
        &mut headers,
    );
    let header = headers
        .iter()
        .find_map(|header| {
            if !text(&header["title"]).is_empty() {
                return Some(*header);
            }
            header
                .pointer("/header/musicDetailHeaderRenderer")
                .filter(|inner| !text(&inner["title"]).is_empty())
        })
        .ok_or("YouTube Music did not return a valid collection header")?;
    let title = text(&header["title"]);
    let author = authors(header);
    let mut image = item_cover(header);
    if image.is_empty() {
        image = item_cover(&document["background"]);
    }
    if image.is_empty() {
        image = cover(&document["background"]);
    }
    let mut result = json!({"ok": true, "title": title, "tracks": [], "cover": image});
    append_tracks(&mut result, document, &author, card["kind"] == "album");
    Ok(result)
}

// The initial artist song shelf is the only source of a 'more' browse endpoint.
// Never infer an endpoint from an artist ID or follow a recommendation carousel.
fn song_shelves(document: &Value) -> Vec<&Value> {
    let mut shelves = Vec::new();
    renderers(
        &document["contents"],
        &["musicShelfRenderer", "musicPlaylistShelfRenderer"],
        &mut shelves,
    );
    shelves
        .into_iter()
        .filter(|shelf| {
            let items: Vec<_> = array(shelf, "contents")
                .iter()
                .filter_map(item_renderer)
                .collect();
            items.iter().any(|item| track(item, "").is_some())
                && !items.iter().any(|item| {
                    browse(&item["navigationEndpoint"]).is_some_and(|(_, kind)| kind == ARTIST_TYPE)
                })
        })
        .collect()
}

fn continuation(container: &Value) -> Option<Value> {
    array(container, "continuations")
        .iter()
        .find_map(|entry| {
            entry
                .pointer("/nextContinuationData/continuation")
                .or_else(|| entry.pointer("/reloadContinuationData/continuation"))
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty() && s.len() <= 16384)
                .map(|token| json!({"continuation": token}))
        })
        .or_else(|| {
            let items = container
                .get("continuationItems")
                .unwrap_or(&container["contents"]);
            items.as_array().into_iter().flatten().find_map(|item| {
                item.pointer(
                    "/continuationItemRenderer/continuationEndpoint/continuationCommand/token",
                )
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty() && s.len() <= 16384)
                .map(|token| json!({"continuation": token}))
            })
        })
}

fn continuation_containers(document: &Value) -> Vec<&Value> {
    let mut containers = Vec::new();
    renderers(
        &document["continuationContents"],
        &["musicShelfContinuation", "musicPlaylistShelfContinuation"],
        &mut containers,
    );
    for key in [
        "onResponseReceivedActions",
        "onResponseReceivedEndpoints",
        "onResponseReceivedCommands",
    ] {
        renderers(
            &document[key],
            &["appendContinuationItemsAction"],
            &mut containers,
        );
    }
    containers
}

fn next_pages(document: &Value, more: bool) -> Vec<Value> {
    let mut next = Vec::new();
    for shelf in song_shelves(document) {
        if more {
            let endpoint = &shelf["bottomEndpoint"]["browseEndpoint"];
            if let Some(id) = endpoint["browseId"].as_str().filter(|id| {
                valid_id(id) && id.len() <= 256 && (id.starts_with("VL") || channel_id(id))
            }) {
                let mut body = json!({"browseId": id});
                if let Some(params) = endpoint["params"].as_str().filter(|p| {
                    !p.is_empty() && p.len() <= 16384 && !p.chars().any(char::is_control)
                }) {
                    body["params"] = json!(params);
                }
                next.push(body);
                continue;
            }
        }
        if let Some(body) = continuation(shelf) {
            next.push(body);
        }
    }
    for container in continuation_containers(document) {
        if let Some(body) = continuation(container) {
            next.push(body);
        }
    }
    next
}

fn append_tracks(result: &mut Value, document: &Value, author: &str, album: bool) {
    let mut containers = song_shelves(document);
    containers.extend(continuation_containers(document));
    let title = result["title"].as_str().unwrap_or("").to_owned();
    let tracks = result["tracks"].as_array_mut().unwrap();
    let mut ids: HashSet<String> = tracks
        .iter()
        .filter_map(|t| t["id"].as_str().map(str::to_owned))
        .collect();
    for container in containers {
        let items = container
            .get("continuationItems")
            .unwrap_or(&container["contents"]);
        for item in items
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(item_renderer)
        {
            if tracks.len() >= 200 {
                return;
            }
            if let Some(mut song) = track(item, author) {
                if album && song["album"].as_str() == Some("") {
                    song["album"] = json!(title);
                }
                if ids.insert(song["id"].as_str().unwrap().to_owned()) {
                    tracks.push(song);
                }
            }
        }
    }
}

fn expand_tracks(
    result: &mut Value,
    document: &Value,
    artist: bool,
    album: bool,
    mut fetch: impl FnMut(Value) -> Result<Value, String>,
) -> Result<(), String> {
    let author = result["name"]
        .as_str()
        .map(str::to_owned)
        .unwrap_or_else(|| {
            // Collection-level credits are only a fallback; per-track authors win.
            let mut headers = Vec::new();
            renderers(
                document,
                &["musicResponsiveHeaderRenderer", "musicDetailHeaderRenderer"],
                &mut headers,
            );
            headers.first().map(|h| authors(h)).unwrap_or_default()
        });

    result["tracks"].as_array_mut().unwrap().truncate(200);
    let mut pending: std::collections::VecDeque<_> = next_pages(document, artist).into();
    let mut seen = HashSet::new();
    // Five fetched pages including the initial browse response; keep initial songs.
    let mut pages = 1;
    while pages < 5 && result["tracks"].as_array().unwrap().len() < 200 {
        let Some(body) = pending.pop_front() else {
            break;
        };
        if !seen.insert(body.to_string()) {
            continue;
        }
        let page = match fetch(body) {
            Ok(page) => page,
            Err(error) if !result["tracks"].as_array().unwrap().is_empty() => {
                result["warning"] = json!(format!(
                    "Загружена часть треков; продолжение недоступно: {error}"
                ));
                break;
            }
            Err(error) => return Err(error),
        };
        pages += 1;
        append_tracks(result, &page, &author, album);
        pending.extend(next_pages(&page, false));
    }
    Ok(())
}

fn artist_document(id: &str, document: &Value) -> Result<Value, String> {
    if !channel_id(id) {
        return Err("Invalid UC artist browse ID".into());
    }
    // Do not accept a header nested in a recommendation card as the page identity.
    let mut headers = Vec::new();
    renderers(
        &document["header"],
        &[
            "musicImmersiveHeaderRenderer",
            "musicVisualHeaderRenderer",
            "musicHeaderRenderer",
        ],
        &mut headers,
    );
    let header = headers
        .into_iter()
        .find(|header| !text(&header["title"]).is_empty())
        .ok_or("YouTube Music did not return a valid artist header")?;
    let name = text(&header["title"]);
    let mut shelves = Vec::new();
    renderers(
        &document["contents"],
        &["musicShelfRenderer", "musicCarouselShelfRenderer"],
        &mut shelves,
    );
    let mut tracks = Vec::new();
    let mut sections = Vec::new();
    let mut track_ids = HashSet::new();
    let mut collection_ids = HashSet::new();
    for shelf in shelves {
        let title = text(&shelf["title"]);
        let title = if title.is_empty() {
            text(&shelf["header"]["musicCarouselShelfBasicHeaderRenderer"]["title"])
        } else {
            title
        };
        let contents = array(shelf, "contents");
        let items: Vec<_> = contents.iter().filter_map(item_renderer).collect();
        // Related-artist carousels are not a source of tracks, even if their
        // artist cards carry a radio/video play overlay. Mixed shelves are skipped too.
        let artist_shelf = items.iter().any(|item| {
            browse(&item["navigationEndpoint"]).is_some_and(|(_, kind)| kind == ARTIST_TYPE)
        });
        let mut collections = Vec::new();
        for item in items {
            if !artist_shelf {
                if let Some(track) = track(item, &name) {
                    if track_ids.insert(track["id"].as_str().unwrap().to_owned()) {
                        tracks.push(track);
                    }
                }
            }
            if let Some(collection) = collection_card(item) {
                let key = format!("{}:{}", collection["kind"], collection["id"]);
                if collection_ids.insert(key) {
                    collections.push(collection);
                }
            }
        }
        if !collections.is_empty() {
            sections.push(json!({"title": title, "items": collections}));
        }
    }
    Ok(
        json!({"ok": true, "id": id, "name": name, "cover": item_cover(header),
        "description": text(&header["description"]), "monthlyListeners": null,
        "totalStreams": null, "genres": [], "tracks": tracks, "sections": sections}),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    const ID: &str = "UCabcdefghijklmnopqrstuv";
    const OTHER: &str = "UCzyxwvutsrqponmlkjihgfe";

    fn endpoint(id: &str, kind: &str) -> Value {
        json!({"browseEndpoint": {"browseId": id,
            "browseEndpointContextSupportedConfigs": {"browseEndpointContextMusicConfig": {"pageType": kind}}}})
    }
    fn label(name: &str) -> Value {
        json!({"runs": [{"text": name}]})
    }
    fn song(id: &str, credits: Value) -> Value {
        json!({"musicResponsiveListItemRenderer": {
        "navigationEndpoint": {"watchEndpoint": {"videoId": id}},
        "flexColumns": [
            {"musicResponsiveListItemFlexColumnRenderer": {"text": label("Song")}},
            {"musicResponsiveListItemFlexColumnRenderer": {"text": {"runs": credits}}}
        ]}})
    }
    fn page(shelves: Value) -> Value {
        json!({"header": {"musicImmersiveHeaderRenderer": {
            "title": label("Page artist"), "description": label("Biography"),
            "thumbnail": {"musicThumbnailRenderer": {"thumbnail": {"thumbnails": [
                {"url": "https://example.org/artist.jpg"}]}}}}},
            "contents": {"sectionListRenderer": {"contents": shelves}}})
    }

    #[test]
    fn collection_ids_are_music_only() {
        for (kind, id, expected) in [
            ("album", "MPREsingle", "MPREsingle"),
            ("playlist", "PLsafe", "VLPLsafe"),
            ("playlist", "VLPLsafe", "VLPLsafe"),
        ] {
            assert_eq!(
                collection_id(&json!({"kind": kind, "id": id})).unwrap(),
                expected
            );
        }
        for card in [
            json!({"kind":"album","id":"abcdefghijk"}),
            json!({"kind":"playlist","id":"../bad"}),
            json!({"kind":"playlist","id":ID}),
            json!({"kind":"video","id":"abcdefghijk"}),
        ] {
            assert!(collection_id(&card).is_err());
        }
    }

    #[test]
    fn thumbnail_shapes_and_video_fallback() {
        let images = json!([{"url":"https://example.org/cover.jpg"}]);
        for thumbnail in [
            images.clone(),
            json!({"thumbnails":images}),
            json!({"musicThumbnailRenderer":{"thumbnail":{"thumbnails":images}}}),
            json!({"croppedSquareThumbnailRenderer":{"thumbnail":{"thumbnails":images}}}),
        ] {
            for key in ["thumbnailRenderer", "thumbnail", "background", "thumbnails"] {
                assert_eq!(
                    item_cover(&json!({key:thumbnail})),
                    "https://example.org/cover.jpg"
                );
            }
        }
        let item = song("abcdefghijk", json!([]));
        assert_eq!(
            track(item_renderer(&item).unwrap(), "").unwrap()["cover"],
            "https://i.ytimg.com/vi/abcdefghijk/hqdefault.jpg"
        );
    }

    #[test]
    fn collection_headers_single_album_and_durations() {
        for renderer in [
            "musicResponsiveHeaderRenderer",
            "musicDetailHeaderRenderer",
            "musicEditablePlaylistDetailHeaderRenderer",
        ] {
            let mut item = song(
                "abcdefghijk",
                json!([{"text":"Featured", "navigationEndpoint":endpoint(OTHER, ARTIST_TYPE)}]),
            );
            item["musicResponsiveListItemRenderer"]["fixedColumns"] =
                json!([{"musicResponsiveListItemFixedColumnRenderer":{"text":label("3:42")}}]);
            let header = json!({"title":label("Single"), "subtitle":{"runs":[{"text":"Lead", "navigationEndpoint":endpoint(ID, ARTIST_TYPE)}]}, "background":{"croppedSquareThumbnailRenderer":{"thumbnail":{"thumbnails":[{"url":"https://example.org/single.jpg"}]}}}});
            let header = if renderer == "musicEditablePlaylistDetailHeaderRenderer" {
                json!({"header":{"musicDetailHeaderRenderer":header}})
            } else {
                header
            };
            let document = json!({"header":{renderer:header}, "contents":{"musicPlaylistShelfRenderer":{"contents":[item]}}});
            let result = collection_document(&document, &json!({"kind":"album"})).unwrap();
            assert_eq!(result["title"], "Single");
            assert_eq!(result["cover"], "https://example.org/single.jpg");
            assert_eq!(result["tracks"][0]["album"], "Single");
            assert_eq!(result["tracks"][0]["artist"], "Featured");
            assert_eq!(result["tracks"][0]["duration"], 222);
        }
        assert_eq!(
            track_duration(&json!({"subtitle":label("Single • 1:02:03")})),
            3723
        );
        assert_eq!(duration("3:99"), None);
    }

    #[test]
    fn more_endpoint_and_all_continuation_containers_keep_initial_songs() {
        let mut document = page(
            json!([{"musicShelfRenderer":{"contents":[song("abcdefghijk",json!([]))], "bottomEndpoint":{"browseEndpoint":{"browseId":"VLartistSongs","params":"exact%3D"}}}}]),
        );
        // A related carousel's endpoint must never be requested.
        document["contents"]["sectionListRenderer"]["contents"].as_array_mut().unwrap().push(json!({"musicCarouselShelfRenderer":{"bottomEndpoint":{"browseEndpoint":{"browseId":"VLrelated"}}}}));
        let mut result = artist_document(ID, &document).unwrap();
        let mut requests = Vec::new();
        expand_tracks(&mut result, &document, true, false, |body| {
            requests.push(body);
            let n = requests.len();
            let contents: Vec<_> = (0..3).map(|i| song(&format!("v{:010}", n * 3 + i), json!([]))).collect();
            let token = json!({"nextContinuationData":{"continuation":format!("token{n}")}});
            Ok(match n {
                1 => json!({"continuationContents":{"musicShelfContinuation":{"contents":contents,"continuations":[token]}}}),
                2 => json!({"continuationContents":{"musicPlaylistShelfContinuation":{"contents":contents,"continuations":[token]}}}),
                _ => {
                    let mut contents = contents;
                    contents.push(json!({"continuationItemRenderer":{"continuationEndpoint":{"continuationCommand":{"token":format!("token{n}")}}}}));
                    json!({"onResponseReceivedActions":[{"appendContinuationItemsAction":{"continuationItems":contents}}]})
                }
            })
        }).unwrap();
        assert_eq!(requests.len(), 4);
        assert_eq!(
            requests[0],
            json!({"browseId":"VLartistSongs","params":"exact%3D"})
        );
        assert_eq!(requests[1], json!({"continuation":"token1"}));
        assert_eq!(result["tracks"].as_array().unwrap().len(), 13);
        assert_eq!(result["tracks"][0]["id"], "abcdefghijk");
        assert_eq!(result["tracks"][1]["artist"], "Page artist");
    }

    #[test]
    fn pagination_song_limit_and_repeated_token() {
        let document = page(
            json!([{"musicShelfRenderer":{"contents":[song("abcdefghijk",json!([]))],"continuations":[{"nextContinuationData":{"continuation":"same"}}]}}]),
        );
        for count in [1, 250] {
            let mut result = artist_document(ID, &document).unwrap();
            let mut calls = 0;
            expand_tracks(&mut result, &document, true, false, |_| {
                calls += 1;
                let songs: Vec<_> = (0..count).map(|i| song(&format!("v{i:010}"), json!([]))).collect();
                Ok(json!({"continuationContents":{"musicShelfContinuation":{"contents":songs,"continuations":[{"nextContinuationData":{"continuation":"same"}}]}}}))
            }).unwrap();
            assert_eq!(calls, 1);
            assert_eq!(
                result["tracks"].as_array().unwrap().len(),
                (count + 1).min(200)
            );
        }
        assert!(remaining(Instant::now() - Duration::from_secs(91)).is_err());
        assert!(remaining(Instant::now()).unwrap() <= Duration::from_secs(20));
    }

    #[test]
    fn validates_uc_and_input() {
        assert!(channel_id(ID));
        for invalid in [
            "UCshort",
            "UCabcdefghijklmnopqrstuvx",
            "UCabcdefghijklmnopqrstu!",
            "VLabcdefghijklmnopqrstuv",
        ] {
            assert!(!channel_id(invalid));
        }
        for invalid in [
            "",
            "UCshort",
            "name:\nTest",
            "https://music.youtube.com/test",
        ] {
            assert!(artist_input(invalid).is_err());
        }
        assert_eq!(artist_input("name: Artist ").unwrap(), "Artist");
    }

    #[test]
    fn exact_unique_artist_search_only() {
        let card = |id: &str, kind: &str, name: &str| {
            json!({"musicResponsiveListItemRenderer": {
            "navigationEndpoint": endpoint(id, kind), "flexColumns": [
                {"musicResponsiveListItemFlexColumnRenderer": {"text": label(name)}}]}})
        };
        let correct = card(ID, ARTIST_TYPE, "  ARTIST   Name ");
        assert_eq!(
            resolve_artist("artist name", &json!([correct.clone(), correct.clone()])).unwrap(),
            ID
        );
        assert!(resolve_artist(
            "artist name",
            &json!([correct.clone(), card(OTHER, ARTIST_TYPE, "Artist Name")])
        )
        .is_err());
        assert!(resolve_artist("artist", &correct).is_err());
        assert!(resolve_artist(
            "Artist Name",
            &card(ID, "MUSIC_PAGE_TYPE_ALBUM", "Artist Name")
        )
        .is_err());
        assert!(resolve_artist(
            "Artist Name",
            &json!({"musicTwoRowItemRenderer": correct["musicResponsiveListItemRenderer"]})
        )
        .is_err());
    }

    #[test]
    fn preserves_featured_authors_and_fills_only_missing_credit() {
        let credits = json!([
            {"text": "Lead", "navigationEndpoint": endpoint(ID, ARTIST_TYPE)},
            {"text": " • "},
            {"text": "Featured", "navigationEndpoint": endpoint(OTHER, ARTIST_TYPE)},
            {"text": "Album", "navigationEndpoint": endpoint("MPREalbum", "MUSIC_PAGE_TYPE_ALBUM")}
        ]);
        let doc = page(
            json!([{"musicShelfRenderer": {"title": label("Песни"), "contents": [
                song("abcdefghijk", credits), song("lmnopqrstuv", json!([])),
                song("abcdefghijk", json!([])), song("invalid", json!([]))
            ]}}]),
        );
        let result = artist_document(ID, &doc).unwrap();
        assert_eq!(result["tracks"].as_array().unwrap().len(), 2);
        assert_eq!(result["tracks"][0]["artist"], "Lead, Featured");
        assert_eq!(result["tracks"][1]["artist"], "Page artist");
        assert_eq!(result["cover"], "https://example.org/artist.jpg");
        assert_eq!(result["description"], "Biography");
    }

    #[test]
    fn excludes_recommended_artist_videos_and_non_shelf_tracks() {
        let doc = page(json!([
            {"musicCarouselShelfRenderer": {"header": {"musicCarouselShelfBasicHeaderRenderer": {
                "title": label("Fans might like")}}, "contents": [
                {"musicTwoRowItemRenderer": {"title": label("Other artist"),
                    "navigationEndpoint": endpoint(OTHER, ARTIST_TYPE),
                    "overlay": {"musicItemThumbnailOverlayRenderer": {"content": {
                        "musicPlayButtonRenderer": {"playNavigationEndpoint": {"watchEndpoint": {"videoId": "abcdefghijk"}}}}}}}},
                song("lmnopqrstuv", json!([]))
            ]}}, song("01234567890", json!([]))
        ]));
        assert!(artist_document(ID, &doc).unwrap()["tracks"]
            .as_array()
            .unwrap()
            .is_empty());
    }

    #[test]
    fn parses_collections_and_two_row_watch_items() {
        let card = |id: &str| {
            json!({"musicTwoRowItemRenderer": {
            "title": label("Collection"), "navigationEndpoint": endpoint(id, "MUSIC_PAGE_TYPE_ALBUM")}})
        };
        let doc = page(json!([{"musicCarouselShelfRenderer": {
        "header": {"musicCarouselShelfBasicHeaderRenderer": {"title": label("Albums")}},
        "contents": [card("MPREalbum"), card("MPREalbum"), card("VLPLplaylist"), card(ID),
            {"musicTwoRowItemRenderer": {"title": label("Video"),
                "navigationEndpoint": {"watchEndpoint": {"videoId": "abcdefghijk"}},
                "subtitle": {"runs": [{"text": "Featured", "navigationEndpoint": endpoint(OTHER, ARTIST_TYPE)}]}}}
        ]}}]));
        let result = artist_document(ID, &doc).unwrap();
        assert_eq!(result["sections"][0]["items"].as_array().unwrap().len(), 2);
        assert_eq!(result["sections"][0]["items"][0]["kind"], "album");
        assert_eq!(result["sections"][0]["items"][1]["id"], "PLplaylist");
        assert_eq!(result["tracks"][0]["artist"], "Featured");
    }

    #[test]
    fn rejects_missing_or_invalid_page_header() {
        for doc in [
            json!({}),
            json!({"header": {"musicImmersiveHeaderRenderer": {"title": label(" ")}}}),
            json!({"contents": page(json!([]))}),
        ] {
            assert!(artist_document(ID, &doc).is_err());
        }
        for renderer in ["musicVisualHeaderRenderer", "musicHeaderRenderer"] {
            let mut doc = page(json!([]));
            doc["header"] = json!({renderer: {"title": label("Artist")}});
            assert_eq!(artist_document(ID, &doc).unwrap()["name"], "Artist");
        }
    }
}
