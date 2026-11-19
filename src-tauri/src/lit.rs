//! Literature search (arXiv Atom API).
use std::time::{Duration, Instant};

use anyhow::{anyhow, bail, Context};
use once_cell::sync::Lazy;
use serde::Serialize;
use tauri::State;

use crate::commands::CmdResult;
use crate::state::SharedState;

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Paper {
    pub id: String, pub title: String, pub authors: Vec<String>, pub summary: String,
    pub published: String, pub url: String, pub pdf_url: Option<String>, pub source: String,
}

const API: &str = "https://export.arxiv.org/api/query";
const ATOM: &str = "http://www.w3.org/2005/Atom";
/// arXiv asks API clients for at most one request every 3 seconds.
const MIN_INTERVAL: Duration = Duration::from_secs(3);

/// Time of the last request; the async mutex also serializes callers.
static LAST_REQUEST: Lazy<tokio::sync::Mutex<Option<Instant>>> = Lazy::new(|| tokio::sync::Mutex::new(None));

static ARXIV_ID: Lazy<regex::Regex> = Lazy::new(|| {
    regex::Regex::new(r"(?i)^(?:\d{4}\.\d{4,5}|[a-z][a-z.\-]*/\d{7})(?:v\d+)?$").unwrap()
});

#[tauri::command]
pub async fn search_papers(state: State<'_, SharedState>, query: String, max: Option<u32>) -> CmdResult<Vec<Paper>> {
    let q = query.trim();
    if q.is_empty() {
        return Err("Type a search query (keywords, or an arXiv id like 1706.03762).".into());
    }
    search_arxiv(state.inner(), q, max.unwrap_or(15)).await.map_err(|e| format!("{e:#}"))
}

pub async fn search_arxiv(st: &SharedState, query: &str, max: u32) -> anyhow::Result<Vec<Paper>> {
    let max = max.clamp(1, 50);
    let query = query.trim();
    if query.is_empty() {
        bail!("empty search query");
    }
    let url = build_url(query, max)?;

    let body = {
        let mut last = LAST_REQUEST.lock().await;
        if let Some(t) = *last {
            let since = t.elapsed();
            if since < MIN_INTERVAL {
                tokio::time::sleep(MIN_INTERVAL - since).await;
            }
        }
        let res = st.http.get(&url).timeout(Duration::from_secs(20)).send().await;
        *last = Some(Instant::now());
        let resp = res.map_err(|e| {
            if e.is_timeout() {
                anyhow!("arXiv did not respond within 20 s. Try again in a moment.")
            } else {
                anyhow!("Could not reach arXiv ({e}). Check your internet connection.")
            }
        })?;
        let status = resp.status();
        let text = resp.text().await.context("failed to read the arXiv response")?;
        if status.as_u16() == 429 || status.as_u16() == 503 {
            bail!("arXiv is rate limiting or temporarily unavailable (HTTP {}). Wait a few seconds and retry.", status.as_u16());
        }
        if !status.is_success() {
            bail!("arXiv returned HTTP {}: {}", status.as_u16(), text.chars().take(200).collect::<String>());
        }
        text
    };
    parse_feed(&body)
}

/// Split a query into terms, keeping "quoted phrases" together.
fn tokenize(q: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut cur = String::new();
    let mut in_quote = false;
    for ch in q.chars() {
        match ch {
            '"' => {
                if in_quote {
                    if !cur.trim().is_empty() {
                        out.push(format!("\"{}\"", cur.trim()));
                    }
                    cur.clear();
                }
                in_quote = !in_quote;
            }
            c if c.is_whitespace() && !in_quote => {
                if !cur.is_empty() {
                    out.push(std::mem::take(&mut cur));
                }
            }
            // Characters that would break arXiv's query grammar.
            '(' | ')' | '+' | '&' | '|' => {
                if in_quote {
                    cur.push(' ');
                } else if !cur.is_empty() {
                    out.push(std::mem::take(&mut cur));
                }
            }
            c => cur.push(c),
        }
    }
    if !cur.trim().is_empty() {
        out.push(if in_quote { format!("\"{}\"", cur.trim()) } else { cur });
    }
    out.into_iter()
        .map(|t| t.trim_matches(|c: char| c == ':' || c == ',').to_string())
        .filter(|t| !t.is_empty() && !matches!(t.to_ascii_uppercase().as_str(), "AND" | "OR" | "ANDNOT"))
        .collect()
}

/// arXiv ids if the whole query is one or more ids (optionally "arxiv:"-prefixed or abs/pdf URLs).
fn as_id_list(q: &str) -> Option<Vec<String>> {
    let parts: Vec<&str> = q.split(|c: char| c == ',' || c.is_whitespace()).filter(|s| !s.is_empty()).collect();
    if parts.is_empty() {
        return None;
    }
    let mut ids = Vec::new();
    for p in parts {
        let mut s = p.trim();
        for prefix in ["https://", "http://"] {
            if let Some(r) = s.strip_prefix(prefix) {
                s = r;
            }
        }
        for prefix in ["www.arxiv.org/abs/", "arxiv.org/abs/", "www.arxiv.org/pdf/", "arxiv.org/pdf/", "export.arxiv.org/abs/"] {
            if let Some(r) = s.strip_prefix(prefix) {
                s = r;
            }
        }
        if s.len() > 6 && s.get(..6).map(|p| p.eq_ignore_ascii_case("arxiv:")).unwrap_or(false) {
            s = &s[6..];
        }
        let s = s.trim_end_matches(".pdf").trim_end_matches('/');
        if !ARXIV_ID.is_match(s) {
            return None;
        }
        ids.push(s.to_string());
    }
    Some(ids)
}

fn enc(s: &str) -> String {
    url::form_urlencoded::byte_serialize(s.as_bytes()).collect()
}

fn build_url(query: &str, max: u32) -> anyhow::Result<String> {
    if let Some(ids) = as_id_list(query) {
        let list = ids.iter().map(|i| enc(i)).collect::<Vec<_>>().join(",");
        return Ok(format!("{API}?id_list={list}&start=0&max_results={}", max.max(ids.len() as u32)));
    }
    let terms = tokenize(query);
    if terms.is_empty() {
        bail!("The query has no searchable words.");
    }
    let sq = terms.iter().map(|t| format!("all:{}", enc(t))).collect::<Vec<_>>().join("+AND+");
    Ok(format!("{API}?search_query={sq}&start=0&max_results={max}&sortBy=relevance&sortOrder=descending"))
}

fn collapse(s: &str) -> String {
    s.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn https(u: &str) -> String {
    match u.strip_prefix("http://") {
        Some(r) => format!("https://{r}"),
        None => u.to_string(),
    }
}

fn child_text(node: roxmltree::Node<'_, '_>, name: &str) -> Option<String> {
    node.children()
        .find(|c| c.has_tag_name((ATOM, name)))
        .map(|c| c.descendants().filter(|d| d.is_text()).filter_map(|d| d.text()).collect::<String>())
}

pub fn parse_feed(xml: &str) -> anyhow::Result<Vec<Paper>> {
    let doc = roxmltree::Document::parse(xml).map_err(|e| anyhow!("arXiv returned an unreadable response ({e})."))?;
    let root = doc.root_element();
    let mut papers = Vec::new();
    for entry in root.children().filter(|n| n.has_tag_name((ATOM, "entry"))) {
        let raw_id = child_text(entry, "id").unwrap_or_default().trim().to_string();
        let title = collapse(&child_text(entry, "title").unwrap_or_default());
        if raw_id.contains("/api/errors") || (title == "Error" && !raw_id.contains("/abs/")) {
            let msg = collapse(&child_text(entry, "summary").unwrap_or_default());
            bail!("arXiv rejected the query: {}", if msg.is_empty() { "unknown error" } else { &msg });
        }
        if raw_id.is_empty() || title.is_empty() {
            continue;
        }
        let short_id = raw_id
            .rsplit_once("/abs/")
            .map(|(_, r)| r.to_string())
            .unwrap_or_else(|| raw_id.clone());
        let authors = entry
            .children()
            .filter(|c| c.has_tag_name((ATOM, "author")))
            .filter_map(|a| child_text(a, "name"))
            .map(|n| collapse(&n))
            .filter(|n| !n.is_empty())
            .collect();
        let published = child_text(entry, "published")
            .map(|p| p.trim().chars().take(10).collect())
            .unwrap_or_default();
        let mut url = https(&raw_id);
        let mut pdf_url = None;
        for link in entry.children().filter(|c| c.has_tag_name((ATOM, "link"))) {
            let href = link.attribute("href").unwrap_or("");
            if href.is_empty() {
                continue;
            }
            if link.attribute("title") == Some("pdf") {
                pdf_url = Some(https(href));
            } else if link.attribute("rel") == Some("alternate") {
                url = https(href);
            }
        }
        papers.push(Paper {
            id: short_id,
            title,
            authors,
            summary: collapse(&child_text(entry, "summary").unwrap_or_default()),
            published,
            url,
            pdf_url,
            source: "arxiv".into(),
        });
    }
    Ok(papers)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn builds_queries() {
        let u = build_url("attention is all", 10).unwrap();
        assert!(u.contains("search_query=all:attention+AND+all:is+AND+all:all"));
        let u = build_url("arxiv:1706.03762v5", 10).unwrap();
        assert!(u.contains("id_list=1706.03762v5"));
        let u = build_url("https://arxiv.org/abs/hep-th/9901001", 5).unwrap();
        assert!(u.contains("id_list=hep-th%2F9901001"));
        let u = build_url("\"diffusion model\" sampling", 5).unwrap();
        assert!(u.contains("all:%22diffusion+model%22+AND+all:sampling"));
    }

    #[test]
    fn parses_atom() {
        let xml = r#"<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom" xmlns:arxiv="http://arxiv.org/schemas/atom">
  <entry>
    <id>http://arxiv.org/abs/1706.03762v7</id>
    <published>2017-06-12T17:57:34Z</published>
    <title>Attention Is All
      You Need</title>
    <summary>  The dominant sequence
 transduction models. </summary>
    <author><name>Ashish Vaswani</name></author>
    <author><name>Noam Shazeer</name></author>
    <link href="http://arxiv.org/abs/1706.03762v7" rel="alternate" type="text/html"/>
    <link title="pdf" href="http://arxiv.org/pdf/1706.03762v7" rel="related" type="application/pdf"/>
  </entry>
</feed>"#;
        let p = parse_feed(xml).unwrap();
        assert_eq!(p.len(), 1);
        assert_eq!(p[0].id, "1706.03762v7");
        assert_eq!(p[0].title, "Attention Is All You Need");
        assert_eq!(p[0].summary, "The dominant sequence transduction models.");
        assert_eq!(p[0].authors.len(), 2);
        assert_eq!(p[0].published, "2017-06-12");
        assert_eq!(p[0].url, "https://arxiv.org/abs/1706.03762v7");
        assert_eq!(p[0].pdf_url.as_deref(), Some("https://arxiv.org/pdf/1706.03762v7"));
    }
}
