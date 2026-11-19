//! Literature search (arXiv Atom API).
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

#[tauri::command]
pub async fn search_papers(state: State<'_, SharedState>, query: String, max: Option<u32>) -> CmdResult<Vec<Paper>> { let _ = (state, query, max); Err("not implemented".into()) }

pub async fn search_arxiv(st: &SharedState, query: &str, max: u32) -> anyhow::Result<Vec<Paper>> { let _ = (st, query, max); anyhow::bail!("not implemented") }
