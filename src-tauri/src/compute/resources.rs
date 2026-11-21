//! Per-run resource usage: only the compute a run actually used.
//! Local runs record CPU/RAM of the run's own process tree; Kaggle runs record
//! GPU (nvidia-smi) or CPU samples taken by the runner inside the kernel.
//!
//! Storage: `<run dir>/resources.jsonl`, one `ResourceSample` per line.
//! Live updates: event "run://resources" with payload `ResourceEvent`.
//!
//! CONTRACT (v0.3): types and command signatures are fixed; bodies are stubs to fill.
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, State};

use crate::commands::CmdResult;
use crate::state::SharedState;

/// One sample. `t` is epoch ms. Fields that do not apply are None
/// (a CPU-only sample has no gpu_*; a GPU sample may omit cpu_*).
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct ResourceSample {
    pub t: i64,
    /// "local" | "kaggle"
    pub source: String,
    pub cpu_pct: Option<f64>,
    pub ram_mb: Option<f64>,
    pub gpu_index: Option<u32>,
    pub gpu_name: Option<String>,
    pub gpu_util: Option<f64>,
    pub gpu_mem_mb: Option<f64>,
    pub gpu_mem_total_mb: Option<f64>,
    pub power_w: Option<f64>,
    pub temp_c: Option<f64>,
}

/// Aggregate over a run's samples. kind: "gpu" if any GPU sample, else "cpu" if any
/// CPU sample, else "none". GPU averages are across all GPUs and samples.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct ResourceSummary {
    pub kind: String,
    pub samples: usize,
    pub avg_cpu_pct: Option<f64>,
    pub peak_cpu_pct: Option<f64>,
    pub peak_ram_mb: Option<f64>,
    pub gpu_name: Option<String>,
    pub gpu_count: u32,
    pub avg_gpu_util: Option<f64>,
    pub peak_gpu_util: Option<f64>,
    pub peak_gpu_mem_mb: Option<f64>,
    pub gpu_mem_total_mb: Option<f64>,
    pub avg_power_w: Option<f64>,
    pub peak_power_w: Option<f64>,
    pub peak_temp_c: Option<f64>,
    /// Integrated power over time (sum over GPUs), when power was reported.
    pub energy_wh: Option<f64>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunResources {
    pub samples: Vec<ResourceSample>,
    pub summary: ResourceSummary,
}

/// Payload of "run://resources".
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ResourceEvent {
    pub run_id: String,
    pub samples: Vec<ResourceSample>,
}

/// A finished or active run with its usage, for dashboards.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunUsage {
    pub run_id: String,
    pub project_id: String,
    pub backend: String,
    pub gpu: bool,
    /// Kaggle accelerator id when known (e.g. "NvidiaTeslaT4").
    pub accelerator: Option<String>,
    pub status: String,
    pub duration_s: Option<i64>,
    pub ended_at: Option<i64>,
    pub summary: ResourceSummary,
}

/// Per-project compute this week (since the Kaggle quota week start: Saturday 00:00 UTC).
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectUsage {
    pub project_id: String,
    pub name: String,
    pub default_backend: String,
    pub local_seconds_week: i64,
    pub kaggle_cpu_seconds_week: i64,
    pub kaggle_gpu_seconds_week: i64,
    pub runs_week: u32,
    pub active_runs: u32,
    pub last_run_at: Option<i64>,
}

/// Whole-app compute picture. A section is present only if it is used:
/// `local` only if any local run exists; `kaggle` only if Kaggle is configured or used.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ComputeOverview {
    pub local: Option<LocalOverview>,
    pub kaggle: Option<KaggleOverview>,
    pub by_project: Vec<ProjectUsage>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalOverview {
    pub active_runs: u32,
    pub seconds_week: i64,
    pub recent: Vec<RunUsage>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KaggleOverview {
    pub configured: bool,
    pub quota: Option<crate::compute::quota::KaggleQuota>,
    pub active_runs: u32,
    pub gpu_seconds_week: i64,
    pub cpu_seconds_week: i64,
    pub recent: Vec<RunUsage>,
}

/// Append samples to the run's resources.jsonl and emit "run://resources".
pub fn append_samples(_app: &AppHandle, _st: &SharedState, _run_id: &str, _samples: &[ResourceSample]) {
    // STUB: implemented by the compute builder.
}

/// All samples of a run (empty if none).
pub fn read_samples(_st: &SharedState, _run_id: &str) -> Vec<ResourceSample> {
    Vec::new()
}

/// Aggregate samples.
pub fn summarize(_samples: &[ResourceSample]) -> ResourceSummary {
    ResourceSummary { kind: "none".into(), ..Default::default() }
}

#[tauri::command]
pub fn get_run_resources(state: State<'_, SharedState>, id: String) -> CmdResult<RunResources> {
    let samples = read_samples(state.inner(), &id);
    let summary = summarize(&samples);
    Ok(RunResources { samples, summary })
}

#[tauri::command]
pub async fn compute_overview(state: State<'_, SharedState>) -> CmdResult<ComputeOverview> {
    let _ = state;
    Ok(ComputeOverview::default())
}
