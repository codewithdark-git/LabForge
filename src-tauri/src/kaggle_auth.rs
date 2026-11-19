//! Kaggle credentials (username + API key in Credential Manager) and CLI detection.
use serde::Serialize;
use tauri::State;
use crate::commands::CmdResult;
use crate::state::SharedState;

#[derive(Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct KaggleStatus {
    pub configured: bool,
    pub username: Option<String>,
    pub cli_installed: bool,
    pub cli_version: Option<String>,
}

#[tauri::command]
pub async fn kaggle_status(state: State<'_, SharedState>) -> CmdResult<KaggleStatus> { let _ = state; Err("not implemented".into()) }
#[tauri::command]
pub async fn kaggle_save(state: State<'_, SharedState>, username: String, key: String) -> CmdResult<KaggleStatus> { let _ = (state, username, key); Err("not implemented".into()) }
#[tauri::command]
pub async fn kaggle_clear(state: State<'_, SharedState>) -> CmdResult<KaggleStatus> { let _ = state; Err("not implemented".into()) }

/// (username, key) if configured.
pub fn credentials(st: &SharedState) -> Option<(String, String)> { let _ = st; None }
