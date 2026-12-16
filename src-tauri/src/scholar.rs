//! Papers beyond arXiv. Search runs on arXiv and OpenAlex together (Crossref when OpenAlex is down);
//! a DOI, arXiv id, paper page or exact title resolves to one paper; and the open-access PDF, when there
//! is one, is saved into the project's `literature/` folder. Nothing here goes around a paywall: a paper
//! without an open copy keeps its abstract and its link.
use std::path::{Path, PathBuf};
use std::time::Duration;

use anyhow::{anyhow, bail, Context, Result};
use futures_util::StreamExt;
use once_cell::sync::Lazy;
use regex::Regex;
use serde::Serialize;
use serde_json::Value;
use tauri::State;

use crate::commands::CmdResult;
use crate::db;
use crate::lit::{self, Paper};
use crate::papers::{self, PaperInput, SavedPaper};
use crate::state::SharedState;

/// Where papers are saved inside a project.
pub const DIR: &str = "literature";
const MAX_PDF: usize = 80 * 1024 * 1024;
const MAX_PAGE: usize = 3 * 1024 * 1024;

static DOI: Lazy<Regex> = Lazy::new(|| Regex::new(r#"(?i)\b(10\.\d{4,9}/[^\s"'<>?#&]+)"#).unwrap());
/// What publishers append to a DOI in their page addresses.
static DOI_TAIL: Lazy<Regex> =
    Lazy::new(|| Regex::new(r"(?i)(?:v\d+)?(?:\.full(?:-text)?|\.abstract)?(?:\.pdf)?$|/(?:full|abstract|pdf|epdf|html|meta)/?$").unwrap());
static ARXIV_DOI: Lazy<Regex> = Lazy::new(|| Regex::new(r"(?i)^10\.48550/arxiv\.(.+)$").unwrap());
static META: Lazy<Regex> = Lazy::new(|| Regex::new(r"(?is)<meta\s[^>]*>").unwrap());
static ATTR: Lazy<Regex> = Lazy::new(|| Regex::new(r#"(?is)([a-z:_-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))"#).unwrap());
static TAGS: Lazy<Regex> = Lazy::new(|| Regex::new(r"(?s)<[^>]*>").unwrap());

/// What the user or the agent pointed at.
#[derive(Debug, PartialEq, Clone)]
pub enum PaperRef {
    Arxiv(String),
    Doi(String),
    Page(url::Url),
    Title(String),
}

impl PaperRef {
    pub fn parse(raw: &str) -> Result<Self> {
        let s = raw.trim().trim_matches(['"', '<', '>']).trim();
        if s.is_empty() {
            bail!("Give a DOI, an arXiv id, a paper link or the exact title.");
        }
        if s.len() > 1000 {
            bail!("That is too long for a paper reference.");
        }
        if let Some(mut ids) = lit::as_id_list(s) {
            if ids.len() == 1 {
                return Ok(PaperRef::Arxiv(ids.remove(0)));
            }
        }
        let is_url = s.starts_with("http://") || s.starts_with("https://");
        let bare = s.to_ascii_lowercase();
        if is_url || bare.starts_with("10.") || bare.starts_with("doi:") || bare.starts_with("doi.org/") {
            if let Some(m) = DOI.find(s) {
                return Ok(from_doi(m.as_str(), is_url && !bare.contains("doi.org/")));
            }
        }
        if is_url {
            let u = url::Url::parse(s).map_err(|e| anyhow!("That link is not valid: {e}"))?;
            if !u.username().is_empty() || u.password().is_some() {
                bail!("Links with a user name or password are not supported.");
            }
            return Ok(PaperRef::Page(u));
        }
        Ok(PaperRef::Title(s.to_string()))
    }
}

/// A DOI as written; `page` strips what publisher addresses add after it.
fn from_doi(raw: &str, page: bool) -> PaperRef {
    let mut d = raw.trim_end_matches(['.', ',', ';', ')', ']', '/']).to_string();
    if page {
        d = DOI_TAIL.replace(&d, "").into_owned();
    }
    let d = d.to_ascii_lowercase();
    match ARXIV_DOI.captures(&d) {
        Some(c) => PaperRef::Arxiv(c[1].to_string()),
        None => PaperRef::Doi(d),
    }
}

// ---------- search ----------

/// Search several indexes. Returns the papers and a note for every index that did not answer.
pub async fn search(st: &SharedState, query: &str, max: u32, source: Option<&str>) -> Result<(Vec<Paper>, Vec<String>)> {
    let query = query.trim();
    if query.is_empty() {
        bail!("Type a search query: keywords, a title, a DOI or an arXiv id.");
    }
    let max = max.clamp(1, 50);
    match source.map(|s| s.to_ascii_lowercase()).as_deref() {
        None | Some("") | Some("all") | Some("auto") => {}
        Some("arxiv") => return Ok((lit::search_arxiv(st, query, max).await?, vec![])),
        Some("openalex") => return Ok((openalex_search(st, query, max).await?, vec![])),
        Some("crossref") => return Ok((crossref_search(st, query, max).await?, vec![])),
        Some("semanticscholar") => return Ok((s2_search(st, query, max).await?, vec![])),
        Some(o) => bail!("unknown source \"{o}\" (use arxiv, openalex, crossref or semanticscholar)"),
    }
    if lit::as_id_list(query).is_some() {
        return Ok((lit::search_arxiv(st, query, max).await?, vec![]));
    }
    match PaperRef::parse(query)? {
        PaperRef::Title(_) => {}
        r => return Ok((vec![resolve(st, &r).await?.paper], vec![])),
    }
    let wide = async {
        match openalex_search(st, query, max).await {
            Ok(v) => Ok(v),
            Err(e) => crossref_search(st, query, max).await.map_err(|_| e),
        }
    };
    let (wide, arxiv) = tokio::join!(wide, lit::search_arxiv(st, query, max));
    match (wide, arxiv) {
        (Ok(w), Ok(a)) => Ok((merge(w, a, max as usize), vec![])),
        (Ok(w), Err(e)) => Ok((w, vec![format!("{e:#}")])),
        (Err(e), Ok(a)) => Ok((a, vec![format!("{e:#}")])),
        (Err(w), Err(a)) => bail!("{w:#} {a:#}"),
    }
}

/// Alternate the two rankings; a paper found twice is one row with the details of both.
fn merge(a: Vec<Paper>, b: Vec<Paper>, max: usize) -> Vec<Paper> {
    let mut out: Vec<Paper> = Vec::new();
    let (mut a, mut b) = (a.into_iter(), b.into_iter());
    loop {
        let pair = [a.next(), b.next()];
        if pair.iter().all(Option::is_none) {
            break;
        }
        for p in pair.into_iter().flatten() {
            match out.iter_mut().find(|o| same(o, &p)) {
                Some(o) => fill(o, p),
                None => out.push(p),
            }
        }
    }
    out.truncate(max);
    out
}

fn norm(t: &str) -> String {
    t.chars().map(|c| if c.is_alphanumeric() { c.to_ascii_lowercase() } else { ' ' }).collect::<String>().split_whitespace().collect::<Vec<_>>().join(" ")
}

fn same(a: &Paper, b: &Paper) -> bool {
    (a.doi.is_some() && a.doi == b.doi) || papers::paper_key(Some(&a.url), "") == papers::paper_key(Some(&b.url), "") || norm(&a.title) == norm(&b.title)
}

fn fill(o: &mut Paper, p: Paper) {
    o.doi = o.doi.take().or(p.doi);
    o.venue = o.venue.take().or(p.venue);
    o.citations = o.citations.or(p.citations);
    o.pdf_url = o.pdf_url.take().or(p.pdf_url);
    if o.summary.is_empty() {
        o.summary = p.summary;
    }
}

async fn api(st: &SharedState, name: &str, url: &str) -> Result<Value> {
    let mut tries = 0;
    loop {
        tries += 1;
        let res = st.http.get(url).timeout(Duration::from_secs(20)).send().await.map_err(|e| {
            if e.is_timeout() {
                anyhow!("{name} did not respond within 20 s.")
            } else {
                anyhow!("Could not reach {name}. Check your internet connection.")
            }
        })?;
        let code = res.status().as_u16();
        if matches!(code, 429 | 500..=599) && tries < 3 {
            tokio::time::sleep(Duration::from_millis(1500 * tries)).await;
            continue;
        }
        return match code {
            200 => res.json().await.with_context(|| format!("{name} sent an unreadable answer")),
            404 => bail!("{name} does not know this paper."),
            429 => bail!("{name} is limiting requests right now; try again in a minute."),
            _ => bail!("{name} answered HTTP {code}."),
        };
    }
}

fn enc(s: &str) -> String {
    url::form_urlencoded::byte_serialize(s.as_bytes()).collect()
}

/// A DOI inside a URL path: its slashes stay, everything else is escaped.
fn enc_doi(d: &str) -> String {
    d.split('/').map(|p| enc(p).replace('+', "%20")).collect::<Vec<_>>().join("/")
}

fn text(v: &Value) -> Option<String> {
    v.as_str().map(clean_html).filter(|s| !s.is_empty())
}

fn clean_html(s: &str) -> String {
    let s = TAGS.replace_all(s, " ");
    let s = s.replace("&lt;", "<").replace("&gt;", ">").replace("&quot;", "\"").replace("&#39;", "'").replace("&nbsp;", " ").replace("&amp;", "&");
    s.split_whitespace().collect::<Vec<_>>().join(" ")
}

// ---------- OpenAlex ----------

const OA_FIELDS: &str = "id,doi,title,publication_date,publication_year,ids,authorships,primary_location,best_oa_location,locations,cited_by_count,abstract_inverted_index";

async fn openalex_search(st: &SharedState, q: &str, max: u32) -> Result<Vec<Paper>> {
    // Commas and colons separate filters there; a plain search needs neither.
    let q: String = q.chars().map(|c| if matches!(c, ',' | ':' | '|' | '?' | '*') { ' ' } else { c }).collect();
    let url = format!("https://api.openalex.org/works?search={}&per-page={max}&select={OA_FIELDS}", enc(q.trim()));
    let v = api(st, "OpenAlex", &url).await?;
    Ok(v["results"].as_array().into_iter().flatten().filter_map(|w| openalex_paper(w).map(|r| r.paper)).collect())
}

/// A paper and every address its PDF may be openly available at, best first.
#[derive(Debug, Clone)]
pub struct Resolved {
    pub paper: Paper,
    pub pdfs: Vec<String>,
}

impl Resolved {
    fn new(paper: Paper) -> Self {
        Resolved { pdfs: paper.pdf_url.iter().cloned().collect(), paper }
    }
    fn add_pdf(&mut self, u: Option<&str>) {
        if let Some(u) = u.filter(|u| u.starts_with("http")) {
            let u = u.replacen("http://", "https://", 1);
            if !self.pdfs.contains(&u) {
                self.pdfs.push(u);
            }
        }
        self.paper.pdf_url = self.pdfs.first().cloned();
    }
}

fn openalex_paper(w: &Value) -> Option<Resolved> {
    let title = text(&w["title"])?;
    let mut doi = w["doi"].as_str().and_then(|d| DOI.find(d)).map(|m| m.as_str().to_ascii_lowercase());
    let locations: Vec<&Value> = w["locations"].as_array().into_iter().flatten().collect();
    let arxiv = w["ids"]["arxiv"]
        .as_str()
        .or_else(|| locations.iter().filter_map(|l| l["landing_page_url"].as_str()).find(|u| u.contains("arxiv.org/abs/")))
        .and_then(lit::as_id_list)
        .and_then(|v| v.into_iter().next())
        .or_else(|| doi.as_deref().and_then(|d| ARXIV_DOI.captures(d)).map(|c| c[1].to_string()));
    doi = doi.filter(|d| !ARXIV_DOI.is_match(d));
    let url = match (&doi, &arxiv) {
        (Some(d), _) => format!("https://doi.org/{d}"),
        (None, Some(a)) => format!("https://arxiv.org/abs/{a}"),
        _ => w["primary_location"]["landing_page_url"].as_str().or(w["id"].as_str())?.to_string(),
    };
    let mut r = Resolved::new(Paper {
        id: doi.clone().or_else(|| arxiv.clone()).unwrap_or_else(|| w["id"].as_str().unwrap_or(&url).rsplit('/').next().unwrap_or_default().to_string()),
        title,
        authors: w["authorships"].as_array().into_iter().flatten().filter_map(|a| text(&a["author"]["display_name"])).collect(),
        summary: abstract_text(&w["abstract_inverted_index"]),
        published: w["publication_date"].as_str().map(str::to_string).or_else(|| w["publication_year"].as_i64().map(|y| y.to_string())).unwrap_or_default(),
        url,
        pdf_url: None,
        source: if doi.is_none() && arxiv.is_some() { "arxiv" } else { "openalex" }.into(),
        doi,
        venue: text(&w["primary_location"]["source"]["display_name"]),
        citations: w["cited_by_count"].as_i64(),
    });
    if let Some(a) = &arxiv {
        r.add_pdf(Some(&format!("https://arxiv.org/pdf/{a}")));
    }
    r.add_pdf(w["best_oa_location"]["pdf_url"].as_str());
    for l in locations.iter().filter(|l| l["is_oa"].as_bool() == Some(true)) {
        r.add_pdf(l["pdf_url"].as_str());
    }
    Some(r)
}

/// OpenAlex sends abstracts as {word: [positions]}.
fn abstract_text(v: &Value) -> String {
    let mut words: Vec<(u64, &str)> = v
        .as_object()
        .into_iter()
        .flatten()
        .flat_map(|(w, at)| at.as_array().into_iter().flatten().filter_map(|p| p.as_u64()).map(move |p| (p, w.as_str())))
        .collect();
    words.sort_by_key(|w| w.0);
    clean_html(&words.into_iter().map(|w| w.1).collect::<Vec<_>>().join(" "))
}

// ---------- Crossref ----------

async fn crossref_search(st: &SharedState, q: &str, max: u32) -> Result<Vec<Paper>> {
    let v = api(st, "Crossref", &format!("https://api.crossref.org/works?query.bibliographic={}&rows={max}", enc(q))).await?;
    Ok(v["message"]["items"].as_array().into_iter().flatten().filter_map(crossref_paper).collect())
}

fn crossref_paper(m: &Value) -> Option<Paper> {
    let doi = m["DOI"].as_str()?.to_ascii_lowercase();
    let mut date: Vec<String> = m["issued"]["date-parts"][0].as_array().into_iter().flatten().filter_map(|n| n.as_i64()).map(|n| format!("{n:02}")).collect();
    // A day or month alone is fine ("2024", "2024-05"); dates are read as text.
    date.truncate(3);
    Some(Paper {
        id: doi.clone(),
        title: text(&m["title"][0])?,
        authors: m["author"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|a| text(&Value::String(format!("{} {}", a["given"].as_str().unwrap_or(""), a["family"].as_str().or(a["name"].as_str()).unwrap_or("")))))
            .collect(),
        summary: text(&m["abstract"]).map(|s| s.trim_start_matches("Abstract ").to_string()).unwrap_or_default(),
        published: date.join("-"),
        url: format!("https://doi.org/{doi}"),
        pdf_url: None,
        source: "crossref".into(),
        doi: Some(doi),
        venue: text(&m["container-title"][0]),
        citations: m["is-referenced-by-count"].as_i64(),
    })
}

// ---------- Semantic Scholar ----------

const S2_FIELDS: &str = "title,abstract,authors,year,publicationDate,url,externalIds,openAccessPdf,venue,citationCount";

async fn s2_search(st: &SharedState, q: &str, max: u32) -> Result<Vec<Paper>> {
    let v = api(st, "Semantic Scholar", &format!("https://api.semanticscholar.org/graph/v1/paper/search?query={}&limit={max}&fields={S2_FIELDS}", enc(q))).await?;
    Ok(v["data"].as_array().into_iter().flatten().filter_map(s2_paper).collect())
}

fn s2_paper(m: &Value) -> Option<Paper> {
    let ids = &m["externalIds"];
    let arxiv = ids["ArXiv"].as_str().map(str::to_string);
    let doi = ids["DOI"].as_str().map(|d| d.to_ascii_lowercase()).filter(|d| !ARXIV_DOI.is_match(d));
    let url = match (&doi, &arxiv) {
        (Some(d), _) => format!("https://doi.org/{d}"),
        (None, Some(a)) => format!("https://arxiv.org/abs/{a}"),
        _ => m["url"].as_str()?.to_string(),
    };
    Some(Paper {
        id: doi.clone().or_else(|| arxiv.clone()).or_else(|| m["paperId"].as_str().map(str::to_string))?,
        title: text(&m["title"])?,
        authors: m["authors"].as_array().into_iter().flatten().filter_map(|a| text(&a["name"])).collect(),
        summary: text(&m["abstract"]).unwrap_or_default(),
        published: m["publicationDate"].as_str().map(str::to_string).or_else(|| m["year"].as_i64().map(|y| y.to_string())).unwrap_or_default(),
        url,
        pdf_url: arxiv.as_ref().map(|a| format!("https://arxiv.org/pdf/{a}")).or_else(|| m["openAccessPdf"]["url"].as_str().filter(|u| u.starts_with("https://")).map(str::to_string)),
        source: "semanticscholar".into(),
        doi,
        venue: text(&m["venue"]),
        citations: m["citationCount"].as_i64(),
    })
}

// ---------- one paper ----------

/// Find one paper and every open address of its PDF.
pub async fn resolve(st: &SharedState, r: &PaperRef) -> Result<Resolved> {
    match r {
        PaperRef::Arxiv(id) => {
            let p = lit::search_arxiv(st, id, 1).await?.into_iter().next().ok_or_else(|| anyhow!("arXiv has no paper {id}."))?;
            Ok(Resolved::new(p))
        }
        PaperRef::Doi(d) => resolve_doi(st, d).await,
        PaperRef::Page(u) => resolve_page(st, u).await,
        PaperRef::Title(t) => {
            let (found, _) = Box::pin(search(st, t, 5, None)).await?;
            let want = norm(t);
            let hit = found.iter().find(|p| norm(&p.title) == want).or_else(|| found.iter().find(|p| want.len() > 20 && norm(&p.title).starts_with(&want)));
            match hit {
                Some(p) => match PaperRef::parse(&p.url)? {
                    r @ (PaperRef::Arxiv(_) | PaperRef::Doi(_)) => Box::pin(resolve(st, &r)).await,
                    _ => Ok(Resolved::new(p.clone())),
                },
                None if found.is_empty() => bail!("No paper found with the title \"{t}\"."),
                None => bail!(
                    "No paper has exactly that title. Closest matches:\n{}",
                    found.iter().map(|p| format!("- {} ({})", p.title, p.url)).collect::<Vec<_>>().join("\n")
                ),
            }
        }
    }
}

async fn resolve_doi(st: &SharedState, doi: &str) -> Result<Resolved> {
    let d = enc_doi(doi);
    let oa_url = format!("https://api.openalex.org/works/doi:{d}?select={OA_FIELDS}");
    let s2_url = format!("https://api.semanticscholar.org/graph/v1/paper/DOI:{d}?fields={S2_FIELDS}");
    let (oa, s2) = tokio::join!(api(st, "OpenAlex", &oa_url), api(st, "Semantic Scholar", &s2_url));
    let s2 = s2.ok().as_ref().and_then(s2_paper);
    let mut r = match oa.ok().as_ref().and_then(openalex_paper) {
        Some(r) => r,
        None => match &s2 {
            Some(p) => Resolved::new(p.clone()),
            None => {
                let v = api(st, "Crossref", &format!("https://api.crossref.org/works/{d}")).await?;
                Resolved::new(crossref_paper(&v["message"]).ok_or_else(|| anyhow!("Crossref has no details for {doi}."))?)
            }
        },
    };
    if let Some(p) = s2 {
        r.add_pdf(p.pdf_url.clone().as_deref());
        fill(&mut r.paper, p);
    }
    Ok(r)
}

/// Publishers describe a paper in `citation_*` meta tags for search engines; that is enough to identify it.
async fn resolve_page(st: &SharedState, page: &url::Url) -> Result<Resolved> {
    let (res, at) = open(page).await?;
    let ctype = res.headers().get(reqwest::header::CONTENT_TYPE).and_then(|v| v.to_str().ok()).unwrap_or("").to_ascii_lowercase();
    if ctype.contains("pdf") {
        let name = at.path_segments().and_then(|mut s| s.next_back()).unwrap_or("paper").trim_end_matches(".pdf").replace(['_', '-'], " ");
        return Ok(Resolved::new(web_paper(if name.trim().is_empty() { "Paper".into() } else { name }, page.to_string(), Some(at.to_string()))));
    }
    let body = read_body(res, MAX_PAGE, true).await?;
    let m = Meta::read(&String::from_utf8_lossy(&body));
    let pdf = m.first("citation_pdf_url").and_then(|p| at.join(p).ok()).map(|u| u.to_string());
    let id = m.first("citation_arxiv_id").map(|a| PaperRef::Arxiv(a.to_string())).or_else(|| {
        ["citation_doi", "dc.identifier", "prism.doi", "bepress_citation_doi"].iter().filter_map(|k| m.first(k)).find_map(|v| DOI.find(v)).map(|d| from_doi(d.as_str(), false))
    });
    if let Some(id) = id {
        if let Ok(mut r) = Box::pin(resolve(st, &id)).await {
            r.add_pdf(pdf.as_deref());
            return Ok(r);
        }
    }
    let title = m.first("citation_title").or_else(|| m.first("dc.title")).ok_or_else(|| {
        anyhow!("{page} does not say which paper it is about. Give the DOI, the arXiv id or the exact title instead.")
    })?;
    let mut p = web_paper(title.to_string(), page.to_string(), pdf);
    p.authors = m.all("citation_author").map(str::to_string).collect();
    p.published = m.first("citation_publication_date").or_else(|| m.first("citation_date")).unwrap_or("").replace('/', "-");
    p.venue = ["citation_journal_title", "citation_conference_title"].iter().find_map(|k| m.first(k)).map(str::to_string);
    p.summary = m.first("citation_abstract").or_else(|| m.first("og:description")).unwrap_or("").to_string();
    Ok(Resolved::new(p))
}

fn web_paper(title: String, url: String, pdf_url: Option<String>) -> Paper {
    Paper { id: url.clone(), title, authors: vec![], summary: String::new(), published: String::new(), url, pdf_url, source: "web".into(), doi: None, venue: None, citations: None }
}

struct Meta(Vec<(String, String)>);

impl Meta {
    fn read(html: &str) -> Self {
        Meta(
            META.find_iter(html)
                .filter_map(|m| {
                    let (mut name, mut content) = (None, None);
                    for c in ATTR.captures_iter(m.as_str()) {
                        let v = c.get(2).or_else(|| c.get(3)).or_else(|| c.get(4)).map(|v| v.as_str()).unwrap_or("");
                        match c[1].to_ascii_lowercase().as_str() {
                            "name" | "property" => name = Some(v.to_ascii_lowercase()),
                            "content" => content = Some(clean_html(v)),
                            _ => {}
                        }
                    }
                    Some((name?, content.filter(|c| !c.is_empty())?))
                })
                .collect(),
        )
    }
    fn all<'a>(&'a self, k: &'a str) -> impl Iterator<Item = &'a str> + 'a {
        self.0.iter().filter(move |(n, _)| n == k).map(|(_, v)| v.as_str())
    }
    fn first(&self, k: &str) -> Option<&str> {
        self.0.iter().find(|(n, _)| n == k).map(|(_, v)| v.as_str())
    }
}

// ---------- download ----------

/// GET a public address, checking every redirect: a page must not lead into this PC or its network.
async fn open(url: &url::Url) -> Result<(reqwest::Response, url::Url)> {
    let mut url = url.clone();
    for _ in 0..8 {
        let client = crate::agents::builtin::public_client(&url, false).await.map_err(|e| anyhow!(e))?;
        let res = client
            .get(url.clone())
            .header("Accept", "text/html,application/xhtml+xml,application/pdf;q=0.9,*/*;q=0.5")
            .timeout(Duration::from_secs(120))
            .send()
            .await
            .with_context(|| format!("could not reach {}", url.host_str().unwrap_or("the site")))?;
        if !res.status().is_redirection() {
            if !res.status().is_success() {
                bail!("{} answered HTTP {}", url.host_str().unwrap_or("the site"), res.status().as_u16());
            }
            return Ok((res, url));
        }
        let to = res.headers().get(reqwest::header::LOCATION).and_then(|v| v.to_str().ok()).ok_or_else(|| anyhow!("bad redirect from {url}"))?;
        url = url.join(to)?;
    }
    bail!("too many redirects")
}

/// Read a body up to `max` bytes; `cut` keeps the start of a longer one instead of failing.
async fn read_body(res: reqwest::Response, max: usize, cut: bool) -> Result<Vec<u8>> {
    let mut out = Vec::new();
    let mut s = res.bytes_stream();
    while let Some(b) = s.next().await {
        out.extend_from_slice(&b?);
        if out.len() > max {
            if cut {
                out.truncate(max);
                break;
            }
            bail!("the file is larger than {} MB", max / 1024 / 1024);
        }
    }
    Ok(out)
}

async fn pdf_bytes(url: &str) -> Result<Vec<u8>> {
    let (res, at) = open(&url::Url::parse(url)?).await?;
    let b = read_body(res, MAX_PDF, false).await?;
    // Some files start with a few stray bytes before the header.
    if !b[..b.len().min(1024)].windows(5).any(|w| w == b"%PDF-") {
        bail!("{} sent a web page instead of the PDF", at.host_str().unwrap_or("the site"));
    }
    Ok(b)
}

/// "2017-vaswani-attention-is-all-you-need.pdf"
fn file_name(p: &Paper) -> String {
    // Letters that do not fit a plain name are left out, and long titles are cut. Two papers could
    // then share a name, so such a name gets a mark of its own paper.
    let lossy = std::cell::Cell::new(false);
    let word = |s: &str| {
        let n = norm(s);
        if !n.is_ascii() {
            lossy.set(true);
        }
        n.split(' ').filter(|w| w.is_ascii()).collect::<Vec<_>>().join("-")
    };
    let year: String = p.published.chars().take(4).filter(char::is_ascii_digit).collect();
    let last = p.authors.first().and_then(|a| a.split_whitespace().last()).map(word).unwrap_or_default();
    let full = word(&p.title);
    let title: String = full.chars().take(60).collect();
    let mark = format!("{:08x}", p.url.bytes().fold(5381u32, |h, b| h.wrapping_mul(33) ^ b as u32));
    let name = [year, last, title.trim_matches('-').to_string()].into_iter().filter(|s| !s.is_empty()).collect::<Vec<_>>().join("-");
    if name.is_empty() {
        format!("paper-{mark}.pdf")
    } else if lossy.get() || title.len() < full.len() {
        format!("{name}-{mark}.pdf")
    } else {
        format!("{name}.pdf")
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Got {
    pub paper: SavedPaper,
    /// Why there is no PDF, when there is none.
    pub no_pdf: Option<String>,
    #[serde(skip)]
    pub found: Paper,
}

/// Resolve a paper, save its open PDF into the project and add it to the project's Literature.
pub async fn get(st: &SharedState, project: &db::Project, chat_id: Option<&str>, reference: &str, note: Option<String>) -> Result<Got> {
    let r = resolve(st, &PaperRef::parse(reference)?).await?;
    let root = PathBuf::from(&project.path);
    let rel = format!("{DIR}/{}", file_name(&r.paper));
    let dest = root.join(DIR).join(file_name(&r.paper));
    let mut no_pdf = None;
    if !dest.is_file() {
        let mut why = vec![];
        let mut saved = false;
        for u in r.pdfs.iter().take(5) {
            match pdf_bytes(u).await {
                Ok(b) => {
                    write_new(&root, &dest, &b)?;
                    saved = true;
                    break;
                }
                Err(e) => why.push(format!("{e:#}")),
            }
        }
        if !saved {
            why.dedup();
            no_pdf = Some(if why.is_empty() { "No open-access PDF is listed for this paper.".to_string() } else { format!("The open copies could not be downloaded: {}.", why.join("; ")) });
        }
    }
    let p = &r.paper;
    let (paper, _) = papers::save(
        st,
        &project.id,
        chat_id,
        PaperInput {
            title: p.title.clone(),
            authors: p.authors.clone(),
            year: p.published.get(..4).map(str::to_string),
            source: Some(p.source.clone()),
            url: Some(p.url.clone()),
            note,
            pdf_path: no_pdf.is_none().then(|| rel.clone()),
        },
    )?;
    Ok(Got { paper, no_pdf, found: r.paper })
}

fn write_new(root: &Path, dest: &Path, bytes: &[u8]) -> Result<()> {
    let dir = dest.parent().ok_or_else(|| anyhow!("no folder for the PDF"))?;
    std::fs::create_dir_all(dir).with_context(|| format!("could not create {}", dir.display()))?;
    // `literature` may be a link; papers only go inside the project.
    if !dir.canonicalize()?.starts_with(root.canonicalize()?) {
        bail!("the {DIR} folder points outside the project");
    }
    let tmp = dest.with_extension("part");
    std::fs::write(&tmp, bytes).and_then(|_| std::fs::rename(&tmp, dest)).with_context(|| format!("could not write {}", dest.display()))
}

/// Search results for the agent.
pub fn render(papers: &[Paper]) -> String {
    let mut out = String::new();
    for (i, p) in papers.iter().enumerate() {
        let summary: String = if p.summary.chars().count() > 450 { format!("{}…", p.summary.chars().take(450).collect::<String>()) } else { p.summary.clone() };
        out.push_str(&format!("{}. {} ({})\n   {}\n   {}\n", i + 1, p.title, about(p), authors(p), p.url));
        if !summary.is_empty() {
            out.push_str(&format!("   {summary}\n"));
        }
        out.push('\n');
    }
    out.trim_end().to_string()
}

fn authors(p: &Paper) -> String {
    let mut a = p.authors.iter().take(4).cloned().collect::<Vec<_>>().join(", ");
    if p.authors.len() > 4 {
        a.push_str(" et al.");
    }
    a
}

fn about(p: &Paper) -> String {
    let mut v = vec![];
    v.extend(Some(p.published.clone()).filter(|s| !s.is_empty()));
    v.extend(p.venue.clone());
    v.extend(p.citations.map(|c| format!("{c} citations")));
    v.push(if p.pdf_url.is_some() { "open PDF" } else { "no open PDF known" }.into());
    v.join(", ")
}

/// The agent's `get_paper` tool.
pub async fn tool_get(st: &SharedState, project: &db::Project, chat_id: &str, reference: &str, note: Option<String>) -> Result<String> {
    let g = get(st, project, Some(chat_id), reference, note).await?;
    let p = &g.found;
    let mut out = format!("{} ({})\n{}\n{}\n", p.title, about(p), authors(p), p.url);
    match (&g.paper.pdf_path, &g.no_pdf) {
        (_, Some(why)) => out.push_str(&format!(
            "\nNo PDF: {why} Work from the abstract below and say that you have not read the full text. Do not look for pirated copies; if the user has access, they can put the PDF into {DIR}/.\n"
        )),
        (Some(path), None) => out.push_str(&format!("\nPDF saved to {path} (also on the Literature page). Read it with read_file, using pages for the parts you need.\n")),
        _ => {}
    }
    if !p.summary.is_empty() {
        out.push_str(&format!("\nAbstract: {}\n", p.summary));
    }
    Ok(out)
}

#[derive(Serialize)]
pub struct Found {
    pub papers: Vec<Paper>,
    /// An index that did not answer, in words.
    pub notes: Vec<String>,
}

#[tauri::command]
pub async fn search_papers(state: State<'_, SharedState>, query: String, max: Option<u32>) -> CmdResult<Found> {
    search(state.inner(), &query, max.unwrap_or(15), None).await.map(|(papers, notes)| Found { papers, notes }).map_err(|e| format!("{e:#}"))
}

#[tauri::command]
pub async fn get_paper(state: State<'_, SharedState>, project_id: String, reference: String) -> CmdResult<Got> {
    let project = db::get_project(&state, &project_id).map_err(|e| format!("{e:#}"))?;
    get(state.inner(), &project, None, &reference, None).await.map_err(|e| format!("{e:#}"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn reads_every_kind_of_reference() {
        let p = |s: &str| PaperRef::parse(s).unwrap();
        let doi = |s: &str| PaperRef::Doi(s.into());
        assert_eq!(p("arXiv:1706.03762"), PaperRef::Arxiv("1706.03762".into()));
        assert_eq!(p("https://arxiv.org/pdf/1706.03762v5.pdf"), PaperRef::Arxiv("1706.03762v5".into()));
        assert_eq!(p("10.48550/arXiv.2106.09685"), PaperRef::Arxiv("2106.09685".into()));
        assert_eq!(p("10.1038/s41586-021-03819-2"), doi("10.1038/s41586-021-03819-2"));
        assert_eq!(p("doi:10.1145/3292500.3330701."), doi("10.1145/3292500.3330701"));
        assert_eq!(p("https://doi.org/10.1145/3292500.3330701"), doi("10.1145/3292500.3330701"));
        assert_eq!(p("https://dl.acm.org/doi/pdf/10.1145/3292500.3330701?download=true"), doi("10.1145/3292500.3330701"));
        assert_eq!(p("https://link.springer.com/content/pdf/10.1007/s11263-015-0816-y.pdf"), doi("10.1007/s11263-015-0816-y"));
        assert_eq!(p("https://www.biorxiv.org/content/10.1101/2020.12.15.422761v1.full.pdf"), doi("10.1101/2020.12.15.422761"));
        assert_eq!(p("https://www.frontiersin.org/articles/10.3389/fnins.2021.1/full"), doi("10.3389/fnins.2021.1"));
        assert!(matches!(p("https://aclanthology.org/N19-1423/"), PaperRef::Page(_)));
        assert!(matches!(p("Attention is all you need"), PaperRef::Title(_)));
        assert!(PaperRef::parse("https://me:pw@example.com/x").is_err());
        assert!(PaperRef::parse(" ").is_err());
    }

    #[test]
    fn openalex_paper_keeps_open_copies_only() {
        let w = json!({
            "id": "https://openalex.org/W1", "doi": "https://doi.org/10.1038/ABC", "title": "A <i>title</i>",
            "publication_date": "2021-07-15", "ids": {"openalex": "x"}, "cited_by_count": 7,
            "authorships": [{"author": {"display_name": "John Jumper"}}],
            "primary_location": {"source": {"display_name": "Nature"}},
            "best_oa_location": {"pdf_url": "https://n.com/a.pdf"},
            "locations": [
                {"is_oa": true, "pdf_url": "https://n.com/a.pdf"},
                {"is_oa": false, "pdf_url": "https://closed.com/a.pdf"},
                {"is_oa": true, "pdf_url": "http://repo.org/a.pdf", "landing_page_url": "x"}],
            "abstract_inverted_index": {"are": [1], "Proteins": [0], "essential": [2]}
        });
        let r = openalex_paper(&w).unwrap();
        assert_eq!(r.paper.title, "A title");
        assert_eq!(r.paper.summary, "Proteins are essential");
        assert_eq!(r.paper.url, "https://doi.org/10.1038/abc");
        assert_eq!(r.pdfs, ["https://n.com/a.pdf", "https://repo.org/a.pdf"]);
        assert_eq!(file_name(&r.paper), "2021-jumper-a-title.pdf");
    }

    #[test]
    fn one_row_for_a_paper_found_twice() {
        let mk = |title: &str, url: &str| web_paper(title.into(), url.into(), None);
        let mut wide = mk("LoRA: Low-Rank Adaptation", "https://arxiv.org/abs/2106.09685");
        wide.citations = Some(9);
        let mut ax = mk("Something else", "https://arxiv.org/abs/2106.09685v2");
        ax.summary = "abs".into();
        let out = merge(vec![wide, mk("B", "https://b.org/1")], vec![ax, mk("b", "https://c.org/2"), mk("C", "https://c.org/3")], 10);
        assert_eq!(out.len(), 3);
        assert_eq!((out[0].citations, out[0].summary.as_str()), (Some(9), "abs"));
    }

    #[test]
    fn page_meta_tags() {
        let m = Meta::read(r#"<meta content="BERT &amp; friends" name="citation_title"><META NAME='citation_author' CONTENT='Ann Lee'/>
            <meta content="Bo Li" name=citation_author><meta name="citation_pdf_url" content="/N19-1423.pdf">"#);
        assert_eq!(m.first("citation_title"), Some("BERT & friends"));
        assert_eq!(m.all("citation_author").collect::<Vec<_>>(), ["Ann Lee", "Bo Li"]);
        assert_eq!(m.first("citation_pdf_url"), Some("/N19-1423.pdf"));
    }

    #[test]
    fn crossref_details() {
        let p = crossref_paper(&json!({"DOI": "10.1/X", "title": ["T"], "issued": {"date-parts": [[2024, 5]]},
            "author": [{"given": "A", "family": "B"}, {"name": "Team"}], "abstract": "<jats:p>Hi</jats:p>"})).unwrap();
        assert_eq!((p.published.as_str(), p.summary.as_str()), ("2024-05", "Hi"));
        assert_eq!(p.authors, ["A B", "Team"]);
    }
}
