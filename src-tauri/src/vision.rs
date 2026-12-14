//! Pictures for models that can see them. A picture attached to a message or opened with read_file
//! goes to the model as an image part; a model that cannot see gets its description instead.
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use base64::Engine;
use once_cell::sync::Lazy;
use serde_json::{json, Value};

/// Formats the OpenAI-style image part is documented for.
const SHOWN: &[&str] = &["png", "jpg", "jpeg", "webp", "gif"];
const MAX_BYTES: u64 = 5 * 1024 * 1024;
/// Pictures kept in one request; older ones are dropped, they can be opened again.
const MAX_IMAGES: usize = 4;
/// Rough cost of one picture in tokens, for budgeting.
pub const IMAGE_TOKENS: usize = 1500;

/// Models that refused a picture since the app started, as "base url|model".
static BLIND: Lazy<Mutex<HashSet<String>>> = Lazy::new(|| Mutex::new(HashSet::new()));

fn known_to_see(model: &str) -> bool {
    static RE: Lazy<regex::Regex> = Lazy::new(|| {
        regex::Regex::new(
            r"(?i)vision|multimodal|(^|[-_/.:\d])vl($|[-_.:\d])|internvl|llava|pixtral|molmo|minicpm-v|omni|gemma-?[34]|llama-?4|gpt-4o|gpt-4\.1|gpt-[5-9]|(^|/)o[34]($|-)|claude|gemini|grok-[4-9]|glm-[\d.]+v|kimi-k2\.5|mistral-(small|medium)-3",
        )
        .unwrap()
    });
    RE.is_match(model)
}

fn key(base: &str, model: &str) -> String {
    format!("{base}|{model}")
}

pub fn sees(base: &str, model: &str) -> bool {
    known_to_see(model) && !BLIND.lock().unwrap().contains(&key(base, model))
}

pub fn mark_blind(base: &str, model: &str) {
    BLIND.lock().unwrap().insert(key(base, model));
}

fn ext(p: &Path) -> String {
    p.extension().map(|e| e.to_string_lossy().to_lowercase()).unwrap_or_default()
}

pub fn is_image(p: &Path) -> bool {
    crate::files::image_mime(&ext(p)).is_some()
}

/// Width and height from the file's header (PNG, GIF, JPEG).
fn dimensions(b: &[u8]) -> Option<(u32, u32)> {
    let be16 = |i: usize| b.get(i..i + 2).map(|s| u16::from_be_bytes([s[0], s[1]]) as u32);
    if b.starts_with(b"\x89PNG\r\n\x1a\n") {
        let be32 = |i: usize| b.get(i..i + 4).map(|s| u32::from_be_bytes([s[0], s[1], s[2], s[3]]));
        return Some((be32(16)?, be32(20)?));
    }
    if b.starts_with(b"GIF8") {
        let le = |i: usize| b.get(i..i + 2).map(|s| u16::from_le_bytes([s[0], s[1]]) as u32);
        return Some((le(6)?, le(8)?));
    }
    if b.starts_with(&[0xff, 0xd8]) {
        let mut i = 2;
        while b.get(i) == Some(&0xff) {
            let m = *b.get(i + 1)?;
            if matches!(m, 0xc0..=0xcf) && !matches!(m, 0xc4 | 0xc8 | 0xcc) {
                return Some((be16(i + 7)?, be16(i + 5)?));
            }
            i += 2 + be16(i + 2)? as usize;
        }
    }
    None
}

/// "PNG image, 1200 x 800, 340 KB".
pub fn describe(p: &Path) -> String {
    let size = std::fs::metadata(p).map(|m| m.len()).unwrap_or(0);
    let dims = if size <= MAX_BYTES { std::fs::read(p).ok().and_then(|b| dimensions(&b)) } else { None };
    let mut s = format!("{} image", ext(p).to_uppercase());
    if let Some((w, h)) = dims {
        s.push_str(&format!(", {w} x {h}"));
    }
    s.push_str(&format!(", {} KB", size.div_ceil(1024)));
    s
}

/// The image part for a request, or why the picture cannot be shown.
fn part(p: &Path) -> Result<Value, String> {
    let e = ext(p);
    if !SHOWN.contains(&e.as_str()) {
        return Err(format!("{} pictures cannot be sent to a model; convert it to PNG first", e.to_uppercase()));
    }
    let size = std::fs::metadata(p).map_err(|e| e.to_string())?.len();
    if size > MAX_BYTES {
        return Err(format!("it is over {} MB; make a smaller copy first", MAX_BYTES / 1024 / 1024));
    }
    let data = base64::engine::general_purpose::STANDARD.encode(std::fs::read(p).map_err(|e| e.to_string())?);
    let mime = crate::files::image_mime(&e).unwrap_or("image/png");
    Ok(json!({"type": "image_url", "image_url": {"url": format!("data:{mime};base64,{data}")}}))
}

/// The pictures named in a message's "Attached files: `a.png`" line (see Composer.tsx).
pub fn attached(text: &str) -> Vec<String> {
    let Some(i) = text.rfind("\n\nAttached files: ") else { return Vec::new() };
    text[i..].split('`').skip(1).step_by(2).filter(|p| is_image(Path::new(p))).map(str::to_string).collect()
}

/// Content for a user message: `text`, then the pictures (name, file). With `sees` false, or for a
/// picture that cannot be sent, the text says what it is instead.
pub fn content(text: &str, pictures: &[(String, PathBuf)], sees: bool) -> Value {
    let mut text = text.to_string();
    let mut parts = Vec::new();
    for (name, p) in pictures {
        let shown = if sees { part(p) } else { Err("this model cannot see pictures".to_string()) };
        match shown {
            Ok(v) => parts.push(v),
            Err(why) => text.push_str(&format!("\n[{name}: {}. Not shown: {why}.]", describe(p))),
        }
    }
    if parts.is_empty() {
        return json!(text);
    }
    parts.insert(0, json!({"type": "text", "text": text}));
    Value::Array(parts)
}

fn is_picture(p: &Value) -> bool {
    p["type"] == "image_url"
}

pub fn any(messages: &[Value]) -> bool {
    messages.iter().any(|m| m["content"].as_array().is_some_and(|a| a.iter().any(is_picture)))
}

/// Drop pictures from the oldest message on until at most `keep` are left.
fn drop_old(messages: &mut [Value], keep: usize, why: &str) {
    let count = |m: &Value| m["content"].as_array().map_or(0, |a| a.iter().filter(|p| is_picture(p)).count());
    let mut left: usize = messages.iter().map(count).sum();
    for m in messages.iter_mut() {
        let n = count(m);
        if left <= keep || n == 0 {
            continue;
        }
        let text = m["content"].as_array().and_then(|a| a.iter().find_map(|p| p["text"].as_str())).unwrap_or("").to_string();
        m["content"] = json!(format!("{text}\n[{why}]"));
        left -= n;
    }
}

pub fn trim(messages: &mut [Value]) {
    drop_old(messages, MAX_IMAGES, "The picture was shown earlier; open it again with read_file if you need it");
}

pub fn strip(messages: &mut [Value]) {
    drop_old(messages, 0, "Picture not shown: this model does not accept pictures");
}

/// Whether a failed request may have failed because of its pictures.
pub fn may_be_refusal(error: &str) -> bool {
    let l = error.to_lowercase();
    ["image", "multimodal", "vision", "content", "http 400", "http 404", "http 415", "http 422", "400 bad", "422 unpro"].iter().any(|k| l.contains(k))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn models_that_see() {
        for m in ["nvidia/nemotron-3.5-super-vl-120b-a12b", "gpt-4o-mini", "claude-opus-5-5", "qwen3-vl:8b", "google/gemma-3-27b-it", "llava:13b", "meta/llama-3.2-90b-vision-instruct", "zai/glm-4.6v"] {
            assert!(known_to_see(m), "{m}");
        }
        for m in ["nvidia/nemotron-3-ultra-550b-a55b", "deepseek-v4", "qwen3-coder", "openai/gpt-oss-120b", "evlm-text"] {
            assert!(!known_to_see(m), "{m}");
        }
        assert!(sees("http://x", "gpt-4o"));
        mark_blind("http://x", "gpt-4o");
        assert!(!sees("http://x", "gpt-4o") && sees("http://y", "gpt-4o"));
    }

    #[test]
    fn pictures_in_a_message() {
        let d = std::env::temp_dir().join(format!("lf-vision-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&d).unwrap();
        let mut png = b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR".to_vec();
        png.extend([0, 0, 4, 0xb0, 0, 0, 3, 0x20, 8, 2, 0, 0, 0]);
        let p = d.join("a.png");
        std::fs::write(&p, &png).unwrap();
        assert_eq!(describe(&p), "PNG image, 1200 x 800, 1 KB");
        assert_eq!(dimensions(&[0xff, 0xd8, 0xff, 0xe0, 0, 4, 0, 0, 0xff, 0xc0, 0, 17, 8, 0, 50, 0, 100]), Some((100, 50)));
        assert_eq!(attached("see\n\nAttached files: `inputs/a.png`, `b.csv`, `c d.JPG`"), ["inputs/a.png", "c d.JPG"]);
        assert!(attached("no files `a.png`").is_empty());

        let one = vec![("a.png".to_string(), p.clone())];
        assert!(content("hi", &one, false).as_str().unwrap().contains("1200 x 800"));
        let c = content("hi", &one, true);
        assert!(c[0]["text"] == "hi" && c[1]["image_url"]["url"].as_str().unwrap().starts_with("data:image/png;base64,"));

        let mut msgs: Vec<Value> = (0..6).map(|_| json!({"role": "user", "content": c})).collect();
        trim(&mut msgs);
        assert!(msgs[0]["content"].is_string() && msgs[1]["content"].is_string() && msgs[2]["content"].is_array());
        strip(&mut msgs);
        assert!(!any(&msgs) && msgs[5]["content"].as_str().unwrap().starts_with("hi"));
        let _ = std::fs::remove_dir_all(&d);
    }
}
