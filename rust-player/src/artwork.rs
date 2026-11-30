//! Bounded artwork fetching for the player's fixed image-CDN allowlist.

use image::{ImageReader, Limits};
use reqwest::{blocking::Client, redirect::Policy, Url};
use serde_json::{json, Value};
use std::{
    collections::VecDeque,
    io::{Cursor, Read},
    path::Path,
    sync::{Mutex, OnceLock},
    time::Duration,
};

const MAX_URL: usize = 4096;
const MAX_BYTES: u64 = 5 * 1024 * 1024;
const MAX_CACHE: usize = 32;
const YOUTUBE_HOSTS: &[&str] = &[
    "i.ytimg.com",
    "yt3.ggpht.com",
    "lh3.googleusercontent.com",
    "yt3.googleusercontent.com",
];
const OTHER_HOSTS: &[&str] = &[
    "i.scdn.co",
    "e-cdns-images.dzcdn.net",
    "cdn-images.dzcdn.net",
];

type Cache = VecDeque<(String, Value)>;
static CACHE: OnceLock<Mutex<Cache>> = OnceLock::new();

/// Return 24 × 24 RGBA bytes. Only YouTube artwork uses the saved proxy.
pub fn pixels(url: &str, dir: &Path) -> Result<Value, String> {
    let parsed = validate_url(url)?;
    let cache = CACHE.get_or_init(|| Mutex::new(VecDeque::new()));
    {
        let entries = cache.lock().map_err(|_| "Artwork cache unavailable")?;
        if let Some((_, value)) = entries.iter().find(|(key, _)| key == url) {
            return Ok(value.clone());
        }
    }

    // Disable environment/system proxies even when an explicit proxy is added.
    let mut builder = Client::builder()
        .no_proxy()
        .redirect(Policy::none())
        .timeout(Duration::from_secs(8));
    if YOUTUBE_HOSTS.contains(&parsed.host_str().unwrap_or_default()) {
        let settings = crate::network::get(dir)
            .map_err(|_| "Unable to read artwork network settings".to_owned())?;
        if settings["settings"]["mode"].as_str() == Some("proxy") {
            let proxy_url = settings["settings"]["proxyUrl"]
                .as_str()
                .ok_or("Invalid artwork proxy settings")?;
            let proxy = reqwest::Proxy::all(proxy_url)
                .map_err(|_| "Invalid artwork proxy settings".to_owned())?;
            builder = builder.proxy(proxy);
        }
    }
    let client = builder
        .build()
        .map_err(|_| "Unable to create artwork client".to_owned())?;
    // Request errors can contain signed URLs; never forward their text.
    let response = client
        .get(parsed)
        .send()
        .map_err(|_| "Artwork request failed".to_owned())?;
    if !response.status().is_success() {
        return Err("Artwork server returned an unsuccessful status".into());
    }
    if response
        .content_length()
        .is_some_and(|size| size > MAX_BYTES)
    {
        return Err("Artwork exceeds 5 MiB".into());
    }
    let mut bytes = Vec::new();
    response
        .take(MAX_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| "Unable to read artwork".to_owned())?;
    if bytes.len() as u64 > MAX_BYTES {
        return Err("Artwork exceeds 5 MiB".into());
    }
    let value = decode(&bytes)?;

    let mut entries = cache.lock().map_err(|_| "Artwork cache unavailable")?;
    // Concurrent requests may have populated this URL while we were decoding.
    if !entries.iter().any(|(key, _)| key == url) {
        if entries.len() >= MAX_CACHE {
            entries.pop_front();
        }
        entries.push_back((url.to_owned(), value.clone()));
    }
    Ok(value)
}

fn validate_url(raw: &str) -> Result<Url, String> {
    if raw.is_empty()
        || raw.len() > MAX_URL
        || raw.chars().any(|c| c.is_control() || c.is_whitespace())
        || raw.contains('\\')
    {
        return Err("Invalid artwork URL".into());
    }
    // Inspect the original authority: URL parsing normalizes away port 443 and
    // empty userinfo, both of which are deliberately forbidden here.
    let (scheme, rest) = raw.split_once("://").ok_or("Invalid artwork URL")?;
    let authority = rest.split(['/', '?', '#']).next().unwrap_or_default();
    if !scheme.eq_ignore_ascii_case("https") || authority.contains(['@', ':', '%']) {
        return Err("Artwork requires HTTPS without credentials or ports".into());
    }
    let url = Url::parse(raw).map_err(|_| "Invalid artwork URL".to_owned())?;
    let host = url.host_str().ok_or("Invalid artwork host")?;
    if url.scheme() != "https"
        || !url.username().is_empty()
        || url.password().is_some()
        || url.port().is_some()
        || !(YOUTUBE_HOSTS.contains(&host) || OTHER_HOSTS.contains(&host))
    {
        return Err("Artwork host is not allowed".into());
    }
    Ok(url)
}

fn decode(bytes: &[u8]) -> Result<Value, String> {
    if bytes.len() as u64 > MAX_BYTES {
        return Err("Artwork exceeds 5 MiB".into());
    }
    let mut reader = ImageReader::new(Cursor::new(bytes))
        .with_guessed_format()
        .map_err(|_| "Invalid artwork image".to_owned())?;
    let mut limits = Limits::default();
    limits.max_image_width = Some(8192);
    limits.max_image_height = Some(8192);
    limits.max_alloc = Some(64 * 1024 * 1024);
    reader.limits(limits);
    let image = reader
        .decode()
        .map_err(|_| "Invalid artwork image or image limits exceeded".to_owned())?;
    let pixels = image.thumbnail_exact(24, 24).to_rgba8().into_raw();
    let mut thumbnail = Cursor::new(Vec::new());
    image
        .thumbnail(144, 144)
        .write_to(&mut thumbnail, image::ImageFormat::Png)
        .map_err(|_| "Cannot encode artwork thumbnail")?;
    use base64::Engine;
    let data_url = format!(
        "data:image/png;base64,{}",
        base64::engine::general_purpose::STANDARD.encode(thumbnail.into_inner())
    );
    Ok(json!({ "ok": true, "pixels": pixels, "dataUrl": data_url }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::{DynamicImage, ImageFormat, Rgba, RgbaImage};

    #[test]
    fn synthetic_png_decodes_to_rgba_thumbnail() {
        let image =
            DynamicImage::ImageRgba8(RgbaImage::from_pixel(48, 32, Rgba([17, 34, 51, 255])));
        let mut bytes = Cursor::new(Vec::new());
        image.write_to(&mut bytes, ImageFormat::Png).unwrap();
        let value = decode(bytes.get_ref()).unwrap();
        assert_eq!(value["ok"], true);
        let pixels = value["pixels"].as_array().unwrap();
        assert_eq!(pixels.len(), 24 * 24 * 4);
        for pixel in pixels.chunks_exact(4) {
            assert_eq!(pixel, &[json!(17), json!(34), json!(51), json!(255)]);
        }
    }

    #[test]
    fn accepts_only_explicit_image_hosts() {
        for host in YOUTUBE_HOSTS.iter().chain(OTHER_HOSTS) {
            assert!(validate_url(&format!("https://{host}/image.png?signature=secret")).is_ok());
        }
    }

    #[test]
    fn rejects_unsafe_urls_without_network_or_leaking_urls() {
        for url in [
            "http://i.ytimg.com/image.png",
            "https://127.0.0.1/image.png",
            "https://[::1]/image.png",
            "https://localhost/image.png",
            "https://169.254.169.254/image.png",
            "https://images.unsplash.com/image.png",
            "https://example.com/image.png?signature=secret",
            "https://i.ytimg.com.evil.example/image.png",
            "https://sub.i.ytimg.com/image.png",
            "https://i.ytimg.com./image.png",
            "https://user:secret@i.ytimg.com/image.png",
            "https://@i.ytimg.com/image.png",
            "https://i.ytimg.com:443/image.png",
            "https://i.ytimg.com:8443/image.png",
            "https://i%2eytimg.com/image.png",
            "https://i.ytimg.com\\@localhost/image.png",
            "https://i.ytimg.com/\nimage.png",
            " https://i.ytimg.com/image.png",
        ] {
            // Validation runs before cache access, settings reads or HTTP.
            let error = pixels(url, Path::new("unused-artwork-test-settings")).unwrap_err();
            assert!(!error.contains("secret"));
            assert!(!error.contains(url));
        }
        assert!(validate_url(&format!("https://i.ytimg.com/{}", "a".repeat(MAX_URL))).is_err());
    }

    #[test]
    fn rejects_invalid_oversized_and_over_dimension_images() {
        assert!(decode(b"not an image").is_err());
        assert!(decode(&vec![0; MAX_BYTES as usize + 1]).is_err());
        let image = DynamicImage::ImageRgba8(RgbaImage::new(8193, 1));
        let mut bytes = Cursor::new(Vec::new());
        image.write_to(&mut bytes, ImageFormat::Png).unwrap();
        assert!(decode(bytes.get_ref()).is_err());
    }
}
