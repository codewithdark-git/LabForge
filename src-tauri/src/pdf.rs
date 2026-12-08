// PDF text for the agent's read_file: extracted page by page, cached by path + size + mtime, and
// returned with page markers so the agent can cite and page through a paper.
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::SystemTime;

use once_cell::sync::Lazy;

/// PDFs larger than this are not parsed (scanned books, datasets saved as PDF).
pub const PDF_MAX_BYTES: u64 = 60 * 1024 * 1024;
/// Pages returned when no range is given.
pub const DEFAULT_PAGES: usize = 8;
/// Most pages one call returns.
pub const MAX_PAGES: usize = 30;
/// Most characters one call returns; later pages are cut off with a note.
pub const MAX_CHARS: usize = 60_000;

type Key = (PathBuf, u64, Option<SystemTime>);
static CACHE: Lazy<Mutex<Vec<(Key, Arc<Vec<String>>)>>> = Lazy::new(|| Mutex::new(Vec::new()));
const CACHE_LEN: usize = 6;

pub fn is_pdf(path: &Path) -> bool {
    path.extension().and_then(|e| e.to_str()).is_some_and(|e| e.eq_ignore_ascii_case("pdf"))
}

/// The text of every page. Parsing runs once per file version; the parser is guarded against panics
/// (malformed PDFs), which become an error.
pub fn pages(path: &Path) -> Result<Arc<Vec<String>>, String> {
    let meta = std::fs::metadata(path).map_err(|e| format!("cannot read the file: {e}"))?;
    if meta.len() > PDF_MAX_BYTES {
        return Err(format!("the PDF is {} MB, over the {} MB limit for text extraction", meta.len() / 1_048_576, PDF_MAX_BYTES / 1_048_576));
    }
    let key: Key = (path.to_path_buf(), meta.len(), meta.modified().ok());
    if let Some((_, p)) = CACHE.lock().unwrap().iter().find(|(k, _)| *k == key) {
        return Ok(p.clone());
    }
    let bytes = std::fs::read(path).map_err(|e| format!("cannot read the file: {e}"))?;
    let parsed = std::panic::catch_unwind(|| pdf_extract::extract_text_from_mem_by_pages(&bytes))
        .map_err(|_| "the PDF could not be parsed (it may be damaged or use an unsupported format)".to_string())?
        .map_err(|e| format!("the PDF could not be parsed: {e}"))?;
    let pages: Arc<Vec<String>> = Arc::new(parsed.into_iter().map(|p| tidy(&p)).collect());
    let mut c = CACHE.lock().unwrap();
    c.retain(|(k, _)| k.0 != key.0);
    c.push((key, pages.clone()));
    if c.len() > CACHE_LEN {
        c.remove(0);
    }
    Ok(pages)
}

/// Collapse the extractor's runs of blank lines and trailing spaces.
fn tidy(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut blank = 0;
    for line in s.lines() {
        let l = line.trim_end();
        if l.trim().is_empty() {
            blank += 1;
            if blank > 1 {
                continue;
            }
        } else {
            blank = 0;
        }
        out.push_str(l);
        out.push('\n');
    }
    out.trim().to_string()
}

/// "3" → (3, 3); "2-6" → (2, 6); "5-" → (5, total). 1-based, inclusive, clamped to the document.
pub fn parse_range(spec: &str, total: usize) -> Result<(usize, usize), String> {
    let s = spec.trim().replace(['–', '—'], "-");
    let bad = || format!("pages must look like \"3\" or \"2-6\" (got \"{spec}\")");
    let (a, b) = match s.split_once('-') {
        Some((a, b)) => {
            let a: usize = a.trim().parse().map_err(|_| bad())?;
            let b: usize = if b.trim().is_empty() { total } else { b.trim().parse().map_err(|_| bad())? };
            (a, b)
        }
        None => {
            let a: usize = s.parse().map_err(|_| bad())?;
            (a, a)
        }
    };
    if a == 0 || b < a {
        return Err(bad());
    }
    if a > total {
        return Err(format!("page {a} is past the end of the PDF ({total} pages)."));
    }
    Ok((a, b.min(total)))
}

/// The pages from..=to (1-based) with markers, capped by MAX_PAGES and MAX_CHARS.
pub fn render(rel: &str, pages: &[String], from: usize, to: usize) -> String {
    let total = pages.len();
    let to = to.min(from + MAX_PAGES - 1).min(total);
    let mut out = format!("{rel}: PDF, {total} page{}.\n", if total == 1 { "" } else { "s" });
    if pages.iter().all(|p| p.trim().is_empty()) {
        out.push_str("No text could be extracted: the PDF is probably scanned images. Ask the user for a text version.");
        return out;
    }
    let mut last = from - 1;
    for n in from..=to {
        let text = pages[n - 1].trim();
        let block = format!("\n--- page {n} ---\n{}\n", if text.is_empty() { "(no text on this page)" } else { text });
        if out.len() + block.len() > MAX_CHARS && n > from {
            break;
        }
        if block.len() > MAX_CHARS {
            let cut: String = block.chars().take(MAX_CHARS).collect();
            out.push_str(&cut);
            out.push_str("… [page truncated]\n");
        } else {
            out.push_str(&block);
        }
        last = n;
    }
    if from > 1 || last < total {
        out.push_str(&format!("\n[pages {from}-{last} of {total}; pass pages=\"{}-{}\" to read on]", last + 1, (last + DEFAULT_PAGES).min(total)));
        if last >= total {
            // Read to the end from a later start: nothing more to suggest.
            let cut = out.rfind("; pass pages").unwrap_or(out.len());
            out.truncate(cut);
            out.push(']');
        }
    }
    out
}

/// First characters of a PDF, for the project context map. None when it can't be read.
pub fn first_text(path: &Path, max_chars: usize) -> Option<String> {
    let p = pages(path).ok()?;
    let text: String = p.iter().take(2).map(|s| s.as_str()).collect::<Vec<_>>().join("\n");
    let one: String = text.split_whitespace().collect::<Vec<_>>().join(" ");
    if one.is_empty() {
        return None;
    }
    Some(one.chars().take(max_chars).collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A minimal two-page PDF with Helvetica text, xref offsets computed so any parser accepts it.
    pub fn tiny_pdf(texts: &[&str]) -> Vec<u8> {
        let n = texts.len();
        let mut objs: Vec<String> = Vec::new();
        objs.push("<< /Type /Catalog /Pages 2 0 R >>".into());
        let kids: Vec<String> = (0..n).map(|i| format!("{} 0 R", 4 + i * 2)).collect();
        objs.push(format!("<< /Type /Pages /Kids [{}] /Count {n} >>", kids.join(" ")));
        objs.push("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>".into());
        for (i, t) in texts.iter().enumerate() {
            let content = format!("BT /F1 12 Tf 72 720 Td ({t}) Tj ET");
            objs.push(format!(
                "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents {} 0 R >>",
                5 + i * 2
            ));
            objs.push(format!("<< /Length {} >>\nstream\n{content}\nendstream", content.len()));
        }
        let mut out = b"%PDF-1.4\n".to_vec();
        let mut offs = Vec::new();
        for (i, o) in objs.iter().enumerate() {
            offs.push(out.len());
            out.extend_from_slice(format!("{} 0 obj\n{o}\nendobj\n", i + 1).as_bytes());
        }
        let xref = out.len();
        out.extend_from_slice(format!("xref\n0 {}\n0000000000 65535 f \n", objs.len() + 1).as_bytes());
        for o in offs {
            out.extend_from_slice(format!("{o:010} 00000 n \n").as_bytes());
        }
        out.extend_from_slice(format!("trailer\n<< /Size {} /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n", objs.len() + 1).as_bytes());
        out
    }

    fn tmp() -> PathBuf {
        let d = std::env::temp_dir().join(format!("lf-pdf-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    #[test]
    fn ranges_parse_and_clamp() {
        assert_eq!(parse_range("3", 10), Ok((3, 3)));
        assert_eq!(parse_range("2-6", 10), Ok((2, 6)));
        assert_eq!(parse_range("8-40", 10), Ok((8, 10)));
        assert_eq!(parse_range("5-", 10), Ok((5, 10)));
        assert_eq!(parse_range("2–4", 10), Ok((2, 4)));
        assert!(parse_range("0", 10).is_err());
        assert!(parse_range("6-2", 10).is_err());
        assert!(parse_range("x", 10).is_err());
        assert!(parse_range("11", 10).unwrap_err().contains("past the end"));
    }

    #[test]
    fn reads_pages_from_a_real_pdf() {
        let dir = tmp();
        let path = dir.join("paper.pdf");
        std::fs::write(&path, tiny_pdf(&["Sparse experts route tokens", "Results table on page two"])).unwrap();
        let p = pages(&path).unwrap();
        assert_eq!(p.len(), 2);
        assert!(p[0].contains("Sparse experts"), "{:?}", p);
        let out = render("inputs/paper.pdf", &p, 2, 2);
        assert!(out.contains("PDF, 2 pages"));
        assert!(out.contains("--- page 2 ---") && out.contains("Results table"));
        assert!(!out.contains("--- page 1 ---"));
        assert!(out.contains("[pages 2-2 of 2]"), "{out}");
        let all = render("inputs/paper.pdf", &p, 1, 2);
        assert!(!all.contains("[pages"), "{all}");
        let first = render("inputs/paper.pdf", &p, 1, 1);
        assert!(first.contains("pass pages=\"2-2\""), "{first}");
        assert!(first_text(&path, 100).unwrap().contains("Sparse experts"));
    }

    #[test]
    fn a_broken_pdf_is_an_error_not_a_panic() {
        let dir = tmp();
        let path = dir.join("bad.pdf");
        std::fs::write(&path, b"%PDF-1.4\nnot really a pdf").unwrap();
        assert!(pages(&path).is_err());
    }
}
