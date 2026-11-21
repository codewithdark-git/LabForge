//! Kaggle quota: `kaggle quota --csv`, cached in table kaggle_quota, with an
//! estimate from LabForge's own Kaggle runs as a fallback. (Implementation: compute builder.)
use serde::{Deserialize, Serialize};
use tauri::State;

use crate::commands::CmdResult;
use crate::state::SharedState;

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct KaggleQuota {
    /// "cli" | "estimate" | "unavailable"
    pub source: String,
    /// GPU seconds used this week (None when unknown)
    pub used_s: Option<f64>,
    /// GPU seconds allowed this week (None when unknown)
    pub total_s: Option<f64>,
    /// When the weekly quota resets (RFC 3339, UTC) if known
    pub refresh_at: Option<String>,
    pub fetched_at: i64,
    /// Human-readable caveat, e.g. why the CLI value is unavailable
    pub detail: Option<String>,
}

#[tauri::command]
pub async fn get_kaggle_quota(state: State<'_, SharedState>) -> CmdResult<KaggleQuota> {
    let _ = state;
    Ok(KaggleQuota { source: "unavailable".into(), ..Default::default() })
}

#[tauri::command]
pub async fn refresh_kaggle_quota(state: State<'_, SharedState>) -> CmdResult<KaggleQuota> {
    let _ = state;
    Ok(KaggleQuota { source: "unavailable".into(), ..Default::default() })
}
