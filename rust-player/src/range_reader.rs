//! Blocking, bounded reader for internally resolved Googlevideo media URLs.
//! Construct and use only on a worker thread; never expose this as a frontend URL API.

use reqwest::{
    blocking::{Client, Response},
    header::{HeaderMap, ACCEPT_ENCODING, CONTENT_ENCODING, CONTENT_LENGTH, CONTENT_RANGE, RANGE},
    redirect::Policy,
    StatusCode, Url,
};
use std::{
    collections::VecDeque,
    io::{self, Cursor, Read, Seek, SeekFrom},
    path::Path,
    time::Duration,
};

const CHUNK: u64 = 256 * 1024;
const CACHE_CHUNKS: usize = 8;
const MAX_TOTAL: u64 = 64 * 1024 * 1024;
const MAX_FULL: u64 = 512 * 1024;

type Fetch = Box<dyn FnMut(u64, u64) -> io::Result<Fetched> + Send + Sync>;

/// A synchronous reader for a trusted, internally resolved media URL.
/// Errors intentionally omit URLs, response bodies, proxy settings and credentials.
pub struct HttpRangeReader {
    inner: Reader,
    errors: std::sync::Arc<std::sync::Mutex<Option<String>>>,
}

enum Reader {
    Ranged(RangeCache<Fetch>),
    Full(Cursor<Vec<u8>>),
}

impl HttpRangeReader {
    pub fn new(url: &str, user_agent: Option<&str>, dir: &Path) -> Result<(Self, u64), String> {
        let url = validate_url(url)?;
        let settings = crate::network::get(dir)
            .map_err(|_| "Unable to read media network settings".to_owned())?;
        let mut builder = Client::builder()
            .no_proxy()
            .redirect(Policy::none())
            .timeout(Duration::from_secs(10))
            .connect_timeout(Duration::from_secs(5));
        if let Some(agent) = user_agent {
            builder = builder.user_agent(agent);
        }
        if settings["settings"]["mode"].as_str() == Some("proxy") {
            let proxy = settings["settings"]["proxyUrl"]
                .as_str()
                .ok_or("Invalid media proxy settings")?;
            builder = builder.proxy(
                reqwest::Proxy::all(proxy)
                    .map_err(|_| "Invalid media proxy settings".to_owned())?,
            );
        }
        let client = builder
            .build()
            .map_err(|_| "Unable to create media client".to_owned())?;
        let response = request(&client, &url, 0, CHUNK - 1).map_err(|e| e.to_string())?;
        let (inner, total) = if response.status() == StatusCode::OK {
            let bytes = full_response(response).map_err(|e| e.to_string())?;
            let total = bytes.len() as u64;
            (Reader::Full(Cursor::new(bytes)), total)
        } else {
            let first = ranged_response(response, 0, CHUNK - 1, None).map_err(|e| e.to_string())?;
            let total = first.total;
            let fetch: Fetch = Box::new(move |start, end| {
                let response = request(&client, &url, start, end)?;
                ranged_response(response, start, end, Some(total))
            });
            let mut cache = RangeCache::new(total, fetch).map_err(|e| e.to_string())?;
            cache.insert(first).map_err(|e| e.to_string())?;
            (Reader::Ranged(cache), total)
        };
        Ok((
            Self {
                inner,
                errors: Default::default(),
            },
            total,
        ))
    }
}

impl HttpRangeReader {
    pub fn errors(&self) -> std::sync::Arc<std::sync::Mutex<Option<String>>> {
        self.errors.clone()
    }
}

impl Read for HttpRangeReader {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        let result = match &mut self.inner {
            Reader::Ranged(reader) => reader.read(buf),
            Reader::Full(reader) => reader.read(buf),
        };
        if result.is_err() {
            *self.errors.lock().unwrap_or_else(|e| e.into_inner()) =
                Some("Streaming HTTP read failed".into());
        }
        result
    }
}

impl Seek for HttpRangeReader {
    fn seek(&mut self, from: SeekFrom) -> io::Result<u64> {
        match &mut self.inner {
            Reader::Ranged(reader) => reader.seek(from),
            Reader::Full(reader) => {
                let pos = seek_position(reader.position(), reader.get_ref().len() as u64, from)?;
                reader.set_position(pos);
                Ok(pos)
            }
        }
    }
}

fn invalid(message: &'static str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, message)
}

fn validate_url(input: &str) -> Result<Url, String> {
    let bad = || "Invalid media URL".to_owned();
    if input.len() > 8192
        || input.chars().any(|c| c.is_control() || c.is_whitespace())
        || input.contains('\\')
    {
        return Err(bad());
    }
    let (scheme, rest) = input.split_once("://").ok_or_else(bad)?;
    let authority = rest.split(['/', '?', '#']).next().ok_or_else(bad)?;
    // Check the raw authority too: URL parsers erase explicit default ports and empty credentials.
    if !scheme.eq_ignore_ascii_case("https")
        || authority.is_empty()
        || authority.contains(['@', ':', '%'])
    {
        return Err(bad());
    }
    let url = Url::parse(input).map_err(|_| bad())?;
    let host = url.host_str().ok_or_else(bad)?;
    if url.scheme() != "https"
        || !(host == "googlevideo.com" || host.ends_with(".googlevideo.com"))
        || !host.split('.').all(|label| {
            !label.is_empty()
                && !label.starts_with('-')
                && !label.ends_with('-')
                && label
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'-')
        })
        || !url.username().is_empty()
        || url.password().is_some()
        || url.port().is_some()
        || url.fragment().is_some()
    {
        return Err(bad());
    }
    Ok(url)
}

#[derive(Debug, PartialEq, Eq)]
struct ContentRange {
    start: u64,
    end: u64,
    total: u64,
}

fn decimal(value: &str) -> io::Result<u64> {
    if value.is_empty() || !value.bytes().all(|b| b.is_ascii_digit()) {
        return Err(invalid("Invalid media range header"));
    }
    value
        .parse()
        .map_err(|_| invalid("Invalid media range header"))
}

fn parse_content_range(value: &str) -> io::Result<ContentRange> {
    let (range, total) = value
        .strip_prefix("bytes ")
        .and_then(|v| v.split_once('/'))
        .ok_or_else(|| invalid("Invalid media range header"))?;
    let (start, end) = range
        .split_once('-')
        .ok_or_else(|| invalid("Invalid media range header"))?;
    let result = ContentRange {
        start: decimal(start)?,
        end: decimal(end)?,
        total: decimal(total)?,
    };
    if result.total == 0
        || result.total > MAX_TOTAL
        || result.start > result.end
        || result.end >= result.total
    {
        return Err(invalid("Invalid media range bounds"));
    }
    Ok(result)
}

fn single_header<'a>(headers: &'a HeaderMap, name: &str) -> io::Result<Option<&'a str>> {
    let mut values = headers.get_all(name).iter();
    let first = values.next();
    if values.next().is_some() {
        return Err(invalid("Duplicate media header"));
    }
    first
        .map(|v| v.to_str().map_err(|_| invalid("Invalid media header")))
        .transpose()
}

fn response_length(response: &Response) -> io::Result<Option<u64>> {
    if let Some(encoding) = single_header(response.headers(), CONTENT_ENCODING.as_str())? {
        if !encoding.eq_ignore_ascii_case("identity") {
            return Err(invalid("Encoded media response is unsupported"));
        }
    }
    single_header(response.headers(), CONTENT_LENGTH.as_str())?
        .map(decimal)
        .transpose()
}

fn request(client: &Client, url: &Url, start: u64, end: u64) -> io::Result<Response> {
    client
        .get(url.clone())
        .header(ACCEPT_ENCODING, "identity")
        .header(RANGE, format!("bytes={start}-{end}"))
        .send()
        .map_err(|_| io::Error::other("Media range request failed"))
}

fn bounded_body(response: Response, expected: Option<u64>, limit: u64) -> io::Result<Vec<u8>> {
    if expected.is_some_and(|length| length > limit) {
        return Err(invalid("Media body exceeds limit"));
    }
    let mut bytes = Vec::new();
    response
        .take(limit + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| invalid("Unable to read complete media body"))?;
    if bytes.len() as u64 > limit || expected.is_some_and(|n| n != bytes.len() as u64) {
        return Err(invalid("Media body length mismatch"));
    }
    Ok(bytes)
}

fn full_response(response: Response) -> io::Result<Vec<u8>> {
    if single_header(response.headers(), CONTENT_RANGE.as_str())?.is_some() {
        return Err(invalid("Unexpected media range header"));
    }
    let length = response_length(&response)?;
    let bytes = bounded_body(response, length, MAX_FULL)?;
    if bytes.is_empty() {
        return Err(invalid("Empty media response"));
    }
    Ok(bytes)
}

struct Fetched {
    start: u64,
    end: u64,
    total: u64,
    bytes: Vec<u8>,
}

fn ranged_response(
    response: Response,
    start: u64,
    end: u64,
    total: Option<u64>,
) -> io::Result<Fetched> {
    if response.status() != StatusCode::PARTIAL_CONTENT {
        return Err(invalid("Media server did not return a partial response"));
    }
    let range = parse_content_range(
        single_header(response.headers(), CONTENT_RANGE.as_str())?
            .ok_or_else(|| invalid("Missing media range header"))?,
    )?;
    if range.start != start
        || range.end != end.min(range.total - 1)
        || total.is_some_and(|n| n != range.total)
    {
        return Err(invalid("Media range does not match request"));
    }
    let size = range.end - range.start + 1;
    if response_length(&response)?.is_some_and(|n| n != size) {
        return Err(invalid("Media content length does not match range"));
    }
    let bytes = bounded_body(response, Some(size), size)?;
    Ok(Fetched {
        start: range.start,
        end: range.end,
        total: range.total,
        bytes,
    })
}

struct RangeCache<F> {
    total: u64,
    position: u64,
    // Least recently used first. Each entry is one aligned block, at most 256 KiB.
    chunks: VecDeque<(u64, Vec<u8>)>,
    fetch: F,
}

impl<F: FnMut(u64, u64) -> io::Result<Fetched>> RangeCache<F> {
    fn new(total: u64, fetch: F) -> io::Result<Self> {
        if total == 0 || total > MAX_TOTAL {
            return Err(invalid("Invalid media total length"));
        }
        Ok(Self {
            total,
            position: 0,
            chunks: VecDeque::new(),
            fetch,
        })
    }

    fn insert(&mut self, block: Fetched) -> io::Result<()> {
        if block.total != self.total
            || block.start >= self.total
            || block.start % CHUNK != 0
            || block.end != (block.start + CHUNK).min(self.total) - 1
            || block.bytes.len() as u64 != block.end - block.start + 1
        {
            return Err(invalid("Invalid media cache block"));
        }
        if let Some(index) = self
            .chunks
            .iter()
            .position(|(start, _)| *start == block.start)
        {
            self.chunks.remove(index);
        }
        if self.chunks.len() == CACHE_CHUNKS {
            self.chunks.pop_front();
        }
        self.chunks.push_back((block.start, block.bytes));
        Ok(())
    }
}

impl<F: FnMut(u64, u64) -> io::Result<Fetched>> Read for RangeCache<F> {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        if buf.is_empty() || self.position == self.total {
            return Ok(0);
        }
        let start = self.position / CHUNK * CHUNK;
        if let Some(index) = self.chunks.iter().position(|(key, _)| *key == start) {
            let entry = self.chunks.remove(index).expect("existing cache entry");
            self.chunks.push_back(entry);
        } else {
            let end = (start + CHUNK).min(self.total) - 1;
            let block = (self.fetch)(start, end)?;
            if block.start != start {
                return Err(invalid("Media cache block does not match request"));
            }
            self.insert(block)?;
        }
        let bytes = &self.chunks.back().expect("loaded cache entry").1;
        let offset = (self.position - start) as usize;
        // Short reads at block boundaries are intentional; never prefetch the next block.
        let count = buf.len().min(bytes.len() - offset);
        buf[..count].copy_from_slice(&bytes[offset..offset + count]);
        self.position += count as u64;
        Ok(count)
    }
}

fn seek_position(position: u64, total: u64, from: SeekFrom) -> io::Result<u64> {
    let target = match from {
        SeekFrom::Start(n) => i128::from(n),
        SeekFrom::Current(n) => i128::from(position) + i128::from(n),
        SeekFrom::End(n) => i128::from(total) + i128::from(n),
    };
    if target < 0 || target > i128::from(total) {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "Media seek outside bounds",
        ));
    }
    Ok(target as u64)
}

impl<F: FnMut(u64, u64) -> io::Result<Fetched>> Seek for RangeCache<F> {
    fn seek(&mut self, from: SeekFrom) -> io::Result<u64> {
        self.position = seek_position(self.position, self.total, from)?;
        Ok(self.position)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{Arc, Mutex};

    #[test]
    fn content_range_validation() {
        assert_eq!(
            parse_content_range("bytes 0-9/10").unwrap(),
            ContentRange {
                start: 0,
                end: 9,
                total: 10
            }
        );
        assert!(parse_content_range("bytes 262144-262144/262145").is_ok());
        for value in [
            "",
            "bytes */10",
            "bytes 0-1/*",
            "bytes 0-0/0",
            "bytes 2-1/3",
            "bytes 0-10/10",
            "bytes -1-2/3",
            "bytes +0-1/2",
            "bytes 0-1/67108865",
            "bytes 0-1/18446744073709551616",
            "bytes 0-1/2/3",
            "bytes 0-1/2 ",
        ] {
            assert!(parse_content_range(value).is_err(), "{value}");
        }
    }

    #[test]
    fn strict_urls() {
        for value in [
            "https://googlevideo.com/a?sig=secret",
            "https://r1---sn-test.googlevideo.com/videoplayback",
        ] {
            assert!(validate_url(value).is_ok());
        }
        for value in [
            "http://googlevideo.com/a",
            "https://googlevideo.com:443/a",
            "https://googlevideo.com:123/a",
            "https://@googlevideo.com/a",
            "https://a:b@googlevideo.com/a",
            "https://googlevideo.com.evil.org/",
            "https://evilgooglevideo.com/",
            "https://127.0.0.1/",
            "https://googlevideo.com./",
            "https://googlevideo.com\\@evil.org/",
            "https://googlevideo.com/\n",
            "https://googlevideo.com/#a",
            "https://%67ooglevideo.com/",
            "https://.googlevideo.com/",
        ] {
            assert!(validate_url(value).is_err(), "{value}");
        }
        assert!(validate_url(&format!("https://googlevideo.com/{}", "a".repeat(8192))).is_err());
    }

    fn block(start: u64, end: u64, total: u64) -> Fetched {
        Fetched {
            start,
            end,
            total,
            bytes: vec![(start / CHUNK) as u8; (end - start + 1) as usize],
        }
    }

    #[test]
    fn boundaries_eof_and_no_prefetch() {
        let calls = Arc::new(Mutex::new(Vec::new()));
        let seen = calls.clone();
        let total = CHUNK + 3;
        let mut reader = RangeCache::new(total, move |start, end| {
            seen.lock().unwrap().push((start, end));
            Ok(block(start, end, total))
        })
        .unwrap();
        assert_eq!(reader.read(&mut []).unwrap(), 0);
        assert!(calls.lock().unwrap().is_empty());
        reader.seek(SeekFrom::Start(CHUNK - 1)).unwrap();
        let mut buf = [9; 8];
        assert_eq!(reader.read(&mut buf).unwrap(), 1);
        assert_eq!(buf[0], 0);
        assert_eq!(*calls.lock().unwrap(), vec![(0, CHUNK - 1)]);
        assert_eq!(reader.read(&mut buf).unwrap(), 3);
        assert_eq!(&buf[..3], &[1, 1, 1]);
        assert_eq!(reader.read(&mut buf).unwrap(), 0);
        assert_eq!(
            *calls.lock().unwrap(),
            vec![(0, CHUNK - 1), (CHUNK, CHUNK + 2)]
        );
        reader.seek(SeekFrom::Start(0)).unwrap();
        reader.read_exact(&mut buf[..1]).unwrap();
        assert_eq!(calls.lock().unwrap().len(), 2);
    }

    #[test]
    fn seek_bounds_and_overflow() {
        let mut reader = RangeCache::new(10, |_, _| -> io::Result<Fetched> {
            panic!("seek must not fetch")
        })
        .unwrap();
        assert_eq!(reader.seek(SeekFrom::End(0)).unwrap(), 10);
        assert_eq!(reader.read(&mut [0]).unwrap(), 0);
        assert_eq!(reader.seek(SeekFrom::Current(-3)).unwrap(), 7);
        for from in [
            SeekFrom::Start(u64::MAX),
            SeekFrom::Current(i64::MAX),
            SeekFrom::Current(i64::MIN),
            SeekFrom::End(1),
            SeekFrom::End(-11),
        ] {
            assert!(reader.seek(from).is_err());
            assert_eq!(reader.position, 7);
        }
        assert_eq!(reader.seek(SeekFrom::End(-10)).unwrap(), 0);
    }

    #[test]
    fn lru_is_eight_chunks() {
        let calls = Arc::new(Mutex::new(Vec::new()));
        let seen = calls.clone();
        let total = CHUNK * 10;
        let mut reader = RangeCache::new(total, move |start, end| {
            seen.lock().unwrap().push(start);
            Ok(block(start, end, total))
        })
        .unwrap();
        for index in 0..8 {
            reader.seek(SeekFrom::Start(index * CHUNK)).unwrap();
            reader.read_exact(&mut [0]).unwrap();
        }
        for index in [0, 8, 0, 1] {
            reader.seek(SeekFrom::Start(index * CHUNK)).unwrap();
            reader.read_exact(&mut [0]).unwrap();
        }
        assert_eq!(calls.lock().unwrap().len(), 10);
        assert_eq!(reader.chunks.len(), 8);
        assert!(
            reader
                .chunks
                .iter()
                .map(|(_, bytes)| bytes.len())
                .sum::<usize>()
                <= 2 * 1024 * 1024
        );
    }

    #[test]
    fn invalid_blocks_do_not_advance_or_cache() {
        for variant in 0..6 {
            let mut reader = RangeCache::new(CHUNK * 2, move |start, end| {
                let mut value = block(start, end, CHUNK * 2);
                match variant {
                    0 => value.total += 1,
                    1 => value.start += 1,
                    2 => value.end -= 1,
                    3 => {
                        value.bytes.pop();
                    }
                    4 => value.bytes.push(0),
                    _ => return Err(invalid("Fetch failed")),
                }
                Ok(value)
            })
            .unwrap();
            assert!(reader.read(&mut [0]).is_err());
            assert_eq!(reader.position, 0);
            assert!(reader.chunks.is_empty());
        }
    }
}
