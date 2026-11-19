//! Google sign-in: OAuth 2.0 installed-app flow (loopback redirect + PKCE).
use serde::Serialize;
use tauri::{AppHandle, State};
use crate::commands::CmdResult;
use crate::state::SharedState;

#[derive(Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct GoogleStatus {
    pub signed_in: bool,
    pub email: Option<String>,
    pub name: Option<String>,
    pub picture: Option<String>,
    pub client_configured: bool,
    pub client_id: Option<String>,
}

#[tauri::command]
pub async fn google_status(state: State<'_, SharedState>) -> CmdResult<GoogleStatus> { let _ = state; Err("not implemented".into()) }
#[tauri::command]
pub async fn google_set_client(state: State<'_, SharedState>, client_id: String, client_secret: Option<String>) -> CmdResult<GoogleStatus> { let _ = (state, client_id, client_secret); Err("not implemented".into()) }
#[tauri::command]
pub async fn google_sign_in(app: AppHandle, state: State<'_, SharedState>) -> CmdResult<GoogleStatus> { let _ = (app, state); Err("not implemented".into()) }
#[tauri::command]
pub async fn google_sign_out(state: State<'_, SharedState>) -> CmdResult<GoogleStatus> { let _ = state; Err("not implemented".into()) }

/// A valid access token (refreshing if needed). Errors if not signed in.
pub async fn access_token(st: &SharedState) -> anyhow::Result<String> { let _ = st; anyhow::bail!("not implemented") }
