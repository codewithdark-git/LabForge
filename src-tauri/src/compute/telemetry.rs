//! Live compute profile for the side panel: CPU/RAM (sysinfo), NVIDIA GPU via a
//! long-lived `nvidia-smi` sampler when present, active runs with clocks.
//! Broadcast as "compute://status" every ~2 s while sampling. (Implementation: compute builder.)
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, State};

use crate::commands::CmdResult;
use crate::state::SharedState;

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct GpuSample {
    pub name: String,
    pub util_pct: Option<f64>,
    pub mem_used_mb: Option<f64>,
    pub mem_total_mb: Option<f64>,
    /// Watts; None = the hardware/driver cannot report it ("n/a" in the UI)
    pub power_w: Option<f64>,
    pub power_limit_w: Option<f64>,
    pub temp_c: Option<f64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ComputeStatus {
    pub cpu_pct: f64,
    pub ram_used_mb: f64,
    pub ram_total_mb: f64,
    pub gpus: Vec<GpuSample>,
    /// "nvidia-smi" | "none"
    pub gpu_source: String,
    /// Runs not yet terminal (any backend)
    pub active_runs: Vec<crate::compute::Run>,
    pub sampled_at: i64,
}

#[tauri::command]
pub async fn get_compute_status(state: State<'_, SharedState>) -> CmdResult<ComputeStatus> {
    let _ = state;
    Ok(ComputeStatus { gpu_source: "none".into(), ..Default::default() })
}

/// Start the background sampler (call once at startup).
pub fn spawn_sampler(app: AppHandle, st: SharedState) {
    let _ = (app, st);
}
