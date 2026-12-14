//! Papers saved to a project: by the agent (`save_paper`) or from the Literature page.
//! One row per paper and project, keyed by its arXiv id, DOI or URL (else its title).
use anyhow::{bail, Result};
use rusqlite::{params, OptionalExtension};
use serde::{Deserialize, Serialize};
use tauri::State;

use crate::commands::CmdResult;
use crate::db;
use crate::state::{AppState, SharedState};

#[derive(Serialize, Deserialize, Debug, Clone, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct SavedPaper {
    pub id: String,
    pub project_id: String,
    pub title: String,
    pub authors: Vec<String>,
    pub year: Option<String>,
    /// "arxiv" | "doi" | "web" | "local" | …
    pub source: Option<String>,
    pub url: Option<String>,
    /// One line on why it matters for the project.
    pub note: Option<String>,
    /// The PDF inside the project ("literature/…"), when one was saved.
    pub pdf_path: Option<String>,
    /// The chat it was saved from (agent saves).
    pub chat_id: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Deserialize, Debug, Clone, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct PaperInput {
    pub title: String,
    pub authors: Vec<String>,
    pub year: Option<String>,
    pub source: Option<String>,
    pub url: Option<String>,
    pub note: Option<String>,
    /// Set by LabForge after a download, never by a caller.
    #[serde(skip)]
    pub pdf_path: Option<String>,
}

fn clean(s: Option<String>) -> Option<String> {
    s.map(|v| v.split_whitespace().collect::<Vec<_>>().join(" ")).filter(|v| !v.is_empty())
}

/// The identity of a paper: arXiv id, DOI, URL, or (lowercased) title.
pub fn paper_key(url: Option<&str>, title: &str) -> String {
    if let Some(u) = url.map(str::trim).filter(|u| !u.is_empty()) {
        let low = u.to_lowercase();
        if let Some(i) = low.find("arxiv.org/") {
            let rest = &low[i + "arxiv.org/".len()..];
            let id = rest.trim_start_matches("abs/").trim_start_matches("pdf/").trim_end_matches(".pdf");
            let id = id.split(['?', '#']).next().unwrap_or(id);
            let id = id.rsplit_once('v').filter(|(_, v)| v.chars().all(|c| c.is_ascii_digit()) && !v.is_empty()).map(|(a, _)| a).unwrap_or(id);
            return format!("arxiv:{id}");
        }
        if let Some(i) = low.find("10.") {
            if low[..i].contains("doi") {
                return format!("doi:{}", &low[i..]);
            }
        }
        return format!("url:{}", low.trim_end_matches('/'));
    }
    format!("title:{}", title.split_whitespace().collect::<Vec<_>>().join(" ").to_lowercase())
}

fn row(r: &rusqlite::Row) -> rusqlite::Result<SavedPaper> {
    let authors: String = r.get::<_, Option<String>>(3)?.unwrap_or_default();
    Ok(SavedPaper {
        id: r.get(0)?,
        project_id: r.get(1)?,
        title: r.get(2)?,
        authors: serde_json::from_str(&authors).unwrap_or_default(),
        year: r.get(4)?,
        source: r.get(5)?,
        url: r.get(6)?,
        note: r.get(7)?,
        chat_id: r.get(8)?,
        created_at: r.get::<_, Option<i64>>(9)?.unwrap_or(0),
        updated_at: r.get::<_, Option<i64>>(10)?.unwrap_or(0),
        pdf_path: r.get(11)?,
    })
}

const COLS: &str = "id,project_id,title,authors_json,year,source,url,note,chat_id,created_at,updated_at,pdf_path";

pub fn list(st: &AppState, project_id: &str) -> Result<Vec<SavedPaper>> {
    let db = st.db.lock().unwrap();
    let mut stmt = db.prepare(&format!("SELECT {COLS} FROM papers WHERE project_id=?1 ORDER BY updated_at DESC"))?;
    let v = stmt.query_map([project_id], row)?.collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(v)
}

/// Save (or update) a paper. A paper saved again keeps its first chat and fills in what it lacked;
/// a new note replaces the old one. Returns the row and whether it was new.
pub fn save(st: &AppState, project_id: &str, chat_id: Option<&str>, input: PaperInput) -> Result<(SavedPaper, bool)> {
    let title = clean(Some(input.title)).unwrap_or_default();
    if title.is_empty() {
        bail!("a paper needs a title");
    }
    let url = clean(input.url).filter(|u| u.starts_with("http://") || u.starts_with("https://"));
    let key = paper_key(url.as_deref(), &title);
    let authors: Vec<String> = input.authors.into_iter().filter_map(|a| clean(Some(a))).take(50).collect();
    let now = db::now_ms();
    let db = st.db.lock().unwrap();
    let existing = db
        .query_row(&format!("SELECT {COLS} FROM papers WHERE project_id=?1 AND key=?2"), params![project_id, key], row)
        .optional()?;
    let p = SavedPaper {
        id: existing.as_ref().map(|e| e.id.clone()).unwrap_or_else(|| db::new_id("paper")),
        project_id: project_id.to_string(),
        title,
        authors: if authors.is_empty() { existing.as_ref().map(|e| e.authors.clone()).unwrap_or_default() } else { authors },
        year: clean(input.year).or_else(|| existing.as_ref().and_then(|e| e.year.clone())),
        source: clean(input.source).or_else(|| existing.as_ref().and_then(|e| e.source.clone())),
        url: url.or_else(|| existing.as_ref().and_then(|e| e.url.clone())),
        note: clean(input.note).or_else(|| existing.as_ref().and_then(|e| e.note.clone())),
        chat_id: existing.as_ref().and_then(|e| e.chat_id.clone()).or_else(|| chat_id.map(str::to_string)),
        created_at: existing.as_ref().map(|e| e.created_at).unwrap_or(now),
        updated_at: now,
        pdf_path: input.pdf_path.or_else(|| existing.as_ref().and_then(|e| e.pdf_path.clone())),
    };
    db.execute(
        "INSERT INTO papers(id,project_id,key,title,authors_json,year,source,url,note,chat_id,created_at,updated_at,pdf_path)
         VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13)
         ON CONFLICT(id) DO UPDATE SET title=excluded.title, authors_json=excluded.authors_json, year=excluded.year,
         source=excluded.source, url=excluded.url, note=excluded.note, chat_id=excluded.chat_id, updated_at=excluded.updated_at, pdf_path=excluded.pdf_path",
        params![
            p.id, p.project_id, key, p.title, serde_json::to_string(&p.authors)?, p.year, p.source, p.url, p.note,
            p.chat_id, p.created_at, p.updated_at, p.pdf_path
        ],
    )?;
    Ok((p, existing.is_none()))
}

pub fn delete(st: &AppState, id: &str) -> Result<()> {
    st.db.lock().unwrap().execute("DELETE FROM papers WHERE id=?1", [id])?;
    Ok(())
}

/// The agent's `save_paper` tool.
pub fn tool_save(st: &AppState, project_id: &str, chat_id: &str, args: &serde_json::Value) -> Result<String> {
    let input: PaperInput = serde_json::from_value(args.clone()).unwrap_or_default();
    let (p, new) = save(st, project_id, Some(chat_id), input)?;
    let count = list(st, project_id).map(|l| l.len()).unwrap_or(0);
    Ok(format!(
        "{} \"{}\" in the project's Literature ({count} paper{} saved).",
        if new { "Saved" } else { "Updated" },
        p.title,
        if count == 1 { "" } else { "s" }
    ))
}

/// A short list of saved papers for the system prompt.
pub fn prompt_block(st: &AppState, project_id: &str) -> String {
    let Ok(list) = list(st, project_id) else { return String::new() };
    if list.is_empty() {
        return String::new();
    }
    let mut s = String::from("\n## Papers saved to this project\n");
    for p in list.iter().take(12) {
        s.push_str(&format!("- {}", p.title));
        if let Some(y) = &p.year {
            s.push_str(&format!(" ({y})"));
        }
        if let Some(n) = &p.note {
            s.push_str(&format!(": {n}"));
        }
        if let Some(f) = &p.pdf_path {
            s.push_str(&format!(" [PDF: {f}]"));
        }
        s.push('\n');
    }
    if list.len() > 12 {
        s.push_str(&format!("- … and {} more on the Literature page\n", list.len() - 12));
    }
    s
}

#[tauri::command]
pub fn list_project_papers(state: State<'_, SharedState>, project_id: String) -> CmdResult<Vec<SavedPaper>> {
    list(&state, &project_id).map_err(|e| format!("{e:#}"))
}

#[tauri::command]
pub fn save_project_paper(state: State<'_, SharedState>, project_id: String, paper: PaperInput) -> CmdResult<SavedPaper> {
    db::get_project(&state, &project_id).map_err(|e| format!("{e:#}"))?;
    save(&state, &project_id, None, paper).map(|(p, _)| p).map_err(|e| format!("{e:#}"))
}

#[tauri::command]
pub fn delete_project_paper(state: State<'_, SharedState>, id: String) -> CmdResult<()> {
    delete(&state, &id).map_err(|e| format!("{e:#}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keys_identify_the_same_paper() {
        assert_eq!(paper_key(Some("https://arxiv.org/abs/2401.01234v2"), "x"), "arxiv:2401.01234");
        assert_eq!(paper_key(Some("https://arxiv.org/pdf/2401.01234.pdf"), "x"), "arxiv:2401.01234");
        assert_eq!(paper_key(Some("https://doi.org/10.1145/3292500.3330701"), "x"), "doi:10.1145/3292500.3330701");
        assert_eq!(paper_key(Some("https://example.com/paper/"), "x"), "url:https://example.com/paper");
        assert_eq!(paper_key(None, "  Attention  Is All You Need "), "title:attention is all you need");
    }
}
