//! Kaggle credentials (username + API key in Credential Manager) and CLI detection.
//!
//! The username lives in setting "kaggle.username"; the key only in the
//! credential store under "kaggle.key". The CLI is always driven with the
//! credentials in environment variables, so `~/.kaggle` is never read or written.
use std::time::Duration;

use serde::Serialize;
use tauri::State;

use crate::commands::CmdResult;
use crate::state::SharedState;
use crate::{db, proc, secrets, system};

const USERNAME_SETTING: &str = "kaggle.username";
const KEY_SECRET: &str = "kaggle.key";
const VERIFY_URL: &str = "https://www.kaggle.com/api/v1/kernels/list?mine=true&page_size=1";

#[derive(Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct KaggleStatus {
    pub configured: bool,
    pub username: Option<String>,
    pub cli_installed: bool,
    pub cli_version: Option<String>,
}

#[tauri::command]
pub async fn kaggle_status(state: State<'_, SharedState>) -> CmdResult<KaggleStatus> {
    Ok(status(state.inner()).await)
}

#[tauri::command]
pub async fn kaggle_save(state: State<'_, SharedState>, username: String, key: String) -> CmdResult<KaggleStatus> {
    let st = state.inner();
    let username = username.trim().to_string();
    let key = key.trim().trim_matches('"').to_string();
    if username.is_empty() {
        return Err("Enter your Kaggle username (shown on kaggle.com under your profile).".into());
    }
    if key.is_empty() {
        return Err("Enter your Kaggle API key — create a new API token at kaggle.com/settings.".into());
    }
    if username.len() > 100 || !username.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_') {
        return Err("That does not look like a Kaggle username (letters, digits, '-' and '_' only).".into());
    }
    verify(st, &username, &key).await?;
    secrets::set(KEY_SECRET, &key).map_err(|e| format!("Could not save the key to Windows Credential Manager: {e:#}"))?;
    db::set_setting(st, USERNAME_SETTING, &username).map_err(|e| format!("Could not save the Kaggle username: {e:#}"))?;
    Ok(status(st).await)
}

#[tauri::command]
pub async fn kaggle_clear(state: State<'_, SharedState>) -> CmdResult<KaggleStatus> {
    let st = state.inner();
    secrets::delete(KEY_SECRET);
    db::set_setting(st, USERNAME_SETTING, &serde_json::Value::Null).map_err(|e| e.to_string())?;
    Ok(status(st).await)
}

/// (username, key) if configured.
pub fn credentials(st: &SharedState) -> Option<(String, String)> {
    let user = username(st)?;
    let key = secrets::get(KEY_SECRET).filter(|k| !k.trim().is_empty())?;
    Some((user, key.trim().to_string()))
}

/// The Kaggle CLI launch: the `kaggle` executable, or `python -m kaggle.cli`.
/// Blocking (may start Python once); async callers should use `kaggle_cli_async`.
pub fn kaggle_cli(st: &SharedState) -> Option<proc::Launch> {
    let py = system::python_path(st);
    system::find_kaggle_cli(py.as_deref()).map(|(l, _)| l)
}

/// `kaggle_cli` on a blocking thread.
pub async fn kaggle_cli_async(st: &SharedState) -> Option<proc::Launch> {
    let st = st.clone();
    tokio::task::spawn_blocking(move || kaggle_cli(&st)).await.ok().flatten()
}

/// Environment for a Kaggle CLI child. New-style tokens (KGAT_…) are also passed
/// as KAGGLE_API_TOKEN.
pub fn cli_env(user: &str, key: &str, config_dir: &std::path::Path) -> Vec<(String, String)> {
    let mut env = vec![
        ("KAGGLE_USERNAME".to_string(), user.to_string()),
        ("KAGGLE_KEY".to_string(), key.to_string()),
        ("KAGGLE_CONFIG_DIR".to_string(), config_dir.display().to_string()),
        ("PYTHONIOENCODING".to_string(), "utf-8".to_string()),
        ("PYTHONUTF8".to_string(), "1".to_string()),
        ("PYTHONUNBUFFERED".to_string(), "1".to_string()),
    ];
    if is_access_token(key) {
        env.push(("KAGGLE_API_TOKEN".to_string(), key.to_string()));
    }
    env
}

fn is_access_token(key: &str) -> bool {
    key.starts_with("KGAT_")
}

fn username(st: &SharedState) -> Option<String> {
    db::get_setting::<String>(st, USERNAME_SETTING)
        .map(|u| u.trim().to_string())
        .filter(|u| !u.is_empty())
}

async fn status(st: &SharedState) -> KaggleStatus {
    let user = username(st);
    let configured = user.is_some() && secrets::has(KEY_SECRET);
    let cli = kaggle_cli_async(st).await;
    let cli_version = match &cli {
        Some(l) => system::kaggle_cli_version(l).await,
        None => None,
    };
    KaggleStatus { configured, username: user, cli_installed: cli.is_some(), cli_version }
}

async fn verify(st: &SharedState, user: &str, key: &str) -> Result<(), String> {
    let req = st.http.get(VERIFY_URL).timeout(Duration::from_secs(30));
    let req = if is_access_token(key) { req.bearer_auth(key) } else { req.basic_auth(user, Some(key)) };
    let resp = req.send().await.map_err(|e| {
        if e.is_timeout() {
            "Kaggle did not answer within 30 seconds. Check your internet connection and try again.".to_string()
        } else {
            format!("Could not reach kaggle.com ({e}). Check your internet connection or proxy and try again.")
        }
    })?;
    let code = resp.status();
    if code.as_u16() == 401 || code.as_u16() == 403 {
        return Err("Kaggle rejected these credentials — create a new API token at kaggle.com/settings".into());
    }
    if !code.is_success() {
        let body = resp.text().await.unwrap_or_default();
        let body: String = body.chars().take(300).collect();
        return Err(format!("Kaggle returned HTTP {code} while verifying the credentials. Try again later. {body}"));
    }
    Ok(())
}
