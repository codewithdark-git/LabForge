//! Live compute profile for the side panel: CPU/RAM (sysinfo), NVIDIA GPU via a
//! long-lived `nvidia-smi -l 2` child when present, active runs with clocks.
//!
//! Cadence: a sample is taken and broadcast as "compute://status" every 2 s while a
//! LOCAL run is active (this machine is doing the work), and every 30 s otherwise, so
//! an idle app or a Kaggle-only workload costs almost no power. The `nvidia-smi` child
//! runs only in the fast mode (it is stopped after 30 s idle so a laptop's discrete
//! GPU can sleep); idle samples use a one-shot query. Machines without `nvidia-smi` report gpu_source "none" and no GPU
//! rows: nothing is estimated or faked.
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use once_cell::sync::{Lazy, OnceCell};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, State};
use tokio::io::{AsyncBufReadExt, BufReader};

use crate::commands::CmdResult;
use crate::db;
use crate::proc;
use crate::state::SharedState;

#[derive(Debug, Clone, Serialize, Deserialize, Default, PartialEq)]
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

const FAST: Duration = Duration::from_secs(2);
const SLOW: Duration = Duration::from_secs(30);
/// Stop the long-lived nvidia-smi child after this long without a viewer or active run.
const GPU_IDLE_STOP: Duration = Duration::from_secs(30);
const SMI_ONESHOT_TIMEOUT: Duration = Duration::from_secs(10);
const SMI_MAX_BACKOFF: Duration = Duration::from_secs(5 * 60);
const QUERY: &str = "--query-gpu=name,utilization.gpu,memory.used,memory.total,power.draw,power.limit,temperature.gpu";
const FORMAT: &str = "--format=csv,noheader,nounits";

#[derive(Debug, Clone, Default)]
struct GpuState {
    /// true once nvidia-smi answered with at least one GPU
    nvidia: bool,
    gpus: Vec<GpuSample>,
    at: Option<Instant>,
}

static LATEST: Lazy<Mutex<Option<ComputeStatus>>> = Lazy::new(|| Mutex::new(None));
static GPU: Lazy<Mutex<GpuState>> = Lazy::new(|| Mutex::new(GpuState::default()));
static SMI: OnceCell<Option<PathBuf>> = OnceCell::new();
/// Fast mode wanted (a local run is active); read by the nvidia-smi task.
static FAST_MODE: AtomicBool = AtomicBool::new(false);
static STARTED: AtomicBool = AtomicBool::new(false);

/// This PC has an NVIDIA GPU that answered nvidia-smi.
pub fn has_gpu() -> bool {
    GPU.lock().unwrap().nvidia
}

/// Free and total GPU memory in MB from the last sample, for the GPU with the most free.
pub fn gpu_free_mb() -> Option<(f64, f64)> {
    let g = GPU.lock().unwrap();
    g.gpus
        .iter()
        .filter_map(|s| Some((s.mem_total_mb? - s.mem_used_mb?, s.mem_total_mb?)))
        .max_by(|a, b| a.0.total_cmp(&b.0))
}

#[tauri::command]
pub async fn get_compute_status(state: State<'_, SharedState>) -> CmdResult<ComputeStatus> {
    let st = state.inner().clone();
    let cached = LATEST.lock().unwrap().clone();
    if let Some(mut s) = cached {
        // Machine metrics may be up to 30 s old in slow mode, but the run list must never be:
        // re-query it so a poll cannot resurrect a finished run or hide a new one.
        s.active_runs = active_runs(&st);
        return Ok(s);
    }
    let mut sys = sysinfo::System::new();
    sys.refresh_cpu_usage();
    tokio::time::sleep(sysinfo::MINIMUM_CPU_UPDATE_INTERVAL.max(Duration::from_millis(200))).await;
    if gpu_snapshot().at.is_none() {
        refresh_gpu_oneshot().await;
    }
    let s = sample(&mut sys, &st);
    *LATEST.lock().unwrap() = Some(s.clone());
    Ok(s)
}

/// Start the background sampler (call once at startup). Also starts the Kaggle quota refresher.
pub fn spawn_sampler(app: AppHandle, st: SharedState) {
    if STARTED.swap(true, Ordering::SeqCst) {
        return;
    }
    super::quota::spawn_refresher(st.clone());
    tauri::async_runtime::spawn(async move {
        let smi = tokio::task::spawn_blocking(find_nvidia_smi).await.ok().flatten();
        let _ = SMI.set(smi.clone());
        if let Some(path) = smi {
            refresh_gpu_oneshot().await;
            tauri::async_runtime::spawn(gpu_loop(path));
        }
        sample_loop(app, st).await;
    });
}

async fn sample_loop(app: AppHandle, st: SharedState) {
    let mut sys = sysinfo::System::new();
    sys.refresh_cpu_usage();
    let mut last_emit: Option<Instant> = None;
    let mut was_fast = false;
    let mut last_runs_sig: Option<Vec<(String, String)>> = None;
    loop {
        tokio::time::sleep(FAST).await;
        let fast = has_active_local_runs(&st);
        FAST_MODE.store(fast, Ordering::SeqCst);
        // A local run just ended: emit once now so the panel does not lag 30 s behind.
        let just_ended = was_fast && !fast;
        was_fast = fast;
        if !fast && !just_ended && last_emit.map(|t| t.elapsed() < SLOW).unwrap_or(false) {
            // Slow mode: machine sampling waits, but the active run list (cheap DB query) is
            // kept fresh. When it changes, re-emit the cached metrics with the new list.
            let runs = active_runs(&st);
            let sig = runs_signature(&runs);
            if last_runs_sig.as_ref() != Some(&sig) {
                let updated = {
                    let mut guard = LATEST.lock().unwrap();
                    guard.as_mut().map(|s| {
                        s.active_runs = runs;
                        s.clone()
                    })
                };
                if let Some(s) = updated {
                    let _ = app.emit("compute://status", &s);
                }
                last_runs_sig = Some(sig);
            }
            continue;
        }
        if !fast {
            // The long-lived child may be stopped; take one fresh reading instead.
            let stale = gpu_snapshot().at.map(|t| t.elapsed() > Duration::from_secs(10)).unwrap_or(true);
            if stale && SMI.get().map(|s| s.is_some()).unwrap_or(false) {
                refresh_gpu_oneshot().await;
            }
        }
        let s = sample(&mut sys, &st);
        last_runs_sig = Some(runs_signature(&s.active_runs));
        *LATEST.lock().unwrap() = Some(s.clone());
        let _ = app.emit("compute://status", &s);
        last_emit = Some(Instant::now());
    }
}

/// Identity of the active run list: ids plus statuses, so a status change also counts.
fn runs_signature(runs: &[crate::compute::Run]) -> Vec<(String, String)> {
    let mut v: Vec<(String, String)> = runs.iter().map(|r| (r.id.clone(), r.status.clone())).collect();
    v.sort();
    v
}

fn sample(sys: &mut sysinfo::System, st: &SharedState) -> ComputeStatus {
    sys.refresh_cpu_usage();
    sys.refresh_memory();
    let g = gpu_snapshot();
    let cpu = sys.global_cpu_usage() as f64;
    ComputeStatus {
        cpu_pct: if cpu.is_finite() { cpu.clamp(0.0, 100.0) } else { 0.0 },
        ram_used_mb: sys.used_memory() as f64 / 1_048_576.0,
        ram_total_mb: sys.total_memory() as f64 / 1_048_576.0,
        gpus: if g.nvidia { g.gpus } else { Vec::new() },
        gpu_source: if g.nvidia { "nvidia-smi" } else { "none" }.into(),
        active_runs: active_runs(st),
        sampled_at: db::now_ms(),
    }
}

/// Only runs that have not ended are read (the SQL filters them), not the last 500 runs.
fn active_runs(st: &SharedState) -> Vec<crate::compute::Run> {
    crate::compute::list_active_runs(st).unwrap_or_default()
}

/// A local run is live: this machine's CPU/RAM/GPU are what matter right now.
fn has_active_local_runs(st: &SharedState) -> bool {
    let db = st.db.lock().unwrap();
    let placeholders = crate::compute::TERMINAL.iter().map(|s| format!("'{s}'")).collect::<Vec<_>>().join(",");
    db.query_row(
        &format!("SELECT EXISTS(SELECT 1 FROM runs WHERE backend='local' AND status NOT IN ({placeholders}))"),
        [],
        |r| r.get::<_, i64>(0),
    )
    .map(|n| n != 0)
    .unwrap_or(false)
}

// ---------- nvidia-smi ----------

fn find_nvidia_smi() -> Option<PathBuf> {
    proc::which("nvidia-smi").or_else(|| {
        let mut cands = vec![PathBuf::from("C:/Windows/System32/nvidia-smi.exe")];
        if let Some(pf) = std::env::var_os("ProgramW6432").or_else(|| std::env::var_os("ProgramFiles")) {
            cands.push(PathBuf::from(pf).join("NVIDIA Corporation").join("NVSMI").join("nvidia-smi.exe"));
        }
        cands.into_iter().find(|p| p.is_file())
    })
}

/// The latest reading of the first NVIDIA GPU, at most 10 s old (for a run's own samples).
pub fn latest_gpu() -> Option<GpuSample> {
    let g = GPU.lock().unwrap();
    if !g.nvidia || g.at.is_none_or(|t| t.elapsed() > Duration::from_secs(10)) {
        return None;
    }
    g.gpus.first().cloned()
}

fn gpu_snapshot() -> GpuState {
    GPU.lock().unwrap().clone()
}

fn set_gpus(gpus: Vec<GpuSample>) {
    let mut g = GPU.lock().unwrap();
    g.nvidia = !gpus.is_empty();
    g.gpus = gpus;
    g.at = Some(Instant::now());
}

/// One `nvidia-smi` query (no -l). Updates the shared GPU state; returns the GPU count.
async fn refresh_gpu_oneshot() -> usize {
    let Some(Some(smi)) = SMI.get().cloned() else { return 0 };
    let fut = proc::command(&smi)
        .args([QUERY, FORMAT])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .output();
    let gpus = match tokio::time::timeout(SMI_ONESHOT_TIMEOUT, fut).await {
        Ok(Ok(out)) if out.status.success() => parse_smi_output(&String::from_utf8_lossy(&out.stdout)),
        _ => Vec::new(),
    };
    let n = gpus.len();
    set_gpus(gpus);
    n
}

/// Keeps ONE `nvidia-smi ... -l 2` child alive while in fast mode; restarts it with backoff.
async fn gpu_loop(smi: PathBuf) {
    let mut backoff = FAST;
    loop {
        while !FAST_MODE.load(Ordering::SeqCst) {
            tokio::time::sleep(Duration::from_secs(1)).await;
        }
        let n = refresh_gpu_oneshot().await;
        if n == 0 {
            // Driver not answering (or no NVIDIA GPU after all): report none, retry later.
            tokio::time::sleep(backoff).await;
            backoff = (backoff * 2).min(SMI_MAX_BACKOFF);
            continue;
        }
        let started = Instant::now();
        let stopped_for_idle = run_smi_child(&smi, n).await;
        if stopped_for_idle {
            backoff = FAST;
            continue;
        }
        backoff = if started.elapsed() > Duration::from_secs(60) { FAST } else { (backoff * 2).min(SMI_MAX_BACKOFF) };
        tokio::time::sleep(backoff).await;
    }
}

/// Run the looping child until it exits (false) or the app has been idle long enough (true).
async fn run_smi_child(smi: &PathBuf, n: usize) -> bool {
    let mut cmd = proc::command(smi);
    cmd.args([QUERY, FORMAT, "-l", "2"])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    let Ok(mut child) = cmd.spawn() else { return false };
    proc::tie_to_app(child.id());
    let Some(stdout) = child.stdout.take() else {
        let _ = child.kill().await;
        return false;
    };
    let mut lines = BufReader::new(stdout).lines();
    let mut batch: Vec<GpuSample> = Vec::with_capacity(n);
    let mut idle_since: Option<Instant> = None;
    let idle = loop {
        if FAST_MODE.load(Ordering::SeqCst) {
            idle_since = None;
        } else if idle_since.get_or_insert_with(Instant::now).elapsed() > GPU_IDLE_STOP {
            break true;
        }
        match tokio::time::timeout(Duration::from_secs(5), lines.next_line()).await {
            Err(_) => continue,
            Ok(Ok(Some(line))) => {
                if line.trim().is_empty() {
                    continue;
                }
                match parse_smi_line(&line) {
                    Some(g) => {
                        batch.push(g);
                        if batch.len() == n {
                            set_gpus(std::mem::replace(&mut batch, Vec::with_capacity(n)));
                        }
                    }
                    None => batch.clear(),
                }
            }
            Ok(Ok(None)) | Ok(Err(_)) => break false,
        }
    };
    let _ = child.kill().await;
    idle
}

fn parse_smi_output(text: &str) -> Vec<GpuSample> {
    text.lines().filter(|l| !l.trim().is_empty()).filter_map(parse_smi_line).collect()
}

/// One CSV line: name, util %, mem used MiB, mem total MiB, power W, power limit W, temp °C.
/// Parsed from the right so a name containing a comma still works.
fn parse_smi_line(line: &str) -> Option<GpuSample> {
    let parts: Vec<&str> = line.trim().rsplitn(7, ',').map(str::trim).collect();
    if parts.len() != 7 {
        return None;
    }
    let name = parts[6].to_string();
    if name.is_empty() {
        return None;
    }
    let nums: Vec<Option<f64>> = parts[..6].iter().rev().map(|v| smi_num(v)).collect();
    // A line where every field is unreadable is an error message, not a GPU.
    if nums.iter().all(|v| v.is_none()) && !parts[..6].iter().all(|v| is_na(v)) {
        return None;
    }
    Some(GpuSample {
        name,
        util_pct: nums[0],
        mem_used_mb: nums[1],
        mem_total_mb: nums[2],
        power_w: nums[3],
        power_limit_w: nums[4],
        temp_c: nums[5],
    })
}

fn is_na(v: &str) -> bool {
    let t = v.trim().trim_start_matches('[').trim_end_matches(']').to_lowercase();
    matches!(t.as_str(), "n/a" | "not supported" | "unknown error" | "insufficient permissions" | "")
}

fn smi_num(v: &str) -> Option<f64> {
    if is_na(v) {
        return None;
    }
    let t = v.trim().trim_end_matches(|c: char| c.is_ascii_alphabetic() || c == '%' || c == ' ');
    t.parse::<f64>().ok().filter(|f| f.is_finite())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_full_line() {
        let g = parse_smi_line("NVIDIA GeForce RTX 4090, 37, 2048, 24564, 61.52, 450.00, 44").unwrap();
        assert_eq!(g.name, "NVIDIA GeForce RTX 4090");
        assert_eq!(g.util_pct, Some(37.0));
        assert_eq!(g.mem_used_mb, Some(2048.0));
        assert_eq!(g.mem_total_mb, Some(24564.0));
        assert_eq!(g.power_w, Some(61.52));
        assert_eq!(g.power_limit_w, Some(450.0));
        assert_eq!(g.temp_c, Some(44.0));
    }

    #[test]
    fn parses_na_fields() {
        let g = parse_smi_line("NVIDIA GeForce MX150, 0, 39, 2048, [N/A], [Not Supported], 41").unwrap();
        assert_eq!(g.power_w, None);
        assert_eq!(g.power_limit_w, None);
        assert_eq!(g.temp_c, Some(41.0));
        let g = parse_smi_line("Tesla T4, [N/A], [N/A], [N/A], [N/A], [N/A], [N/A]").unwrap();
        assert_eq!(g.util_pct, None);
        assert_eq!(g.name, "Tesla T4");
    }

    #[test]
    fn name_with_comma_and_units() {
        let g = parse_smi_line("Quadro RTX, Max-Q, 5 %, 100 MiB, 4096 MiB, 10.5 W, 80.00 W, 50").unwrap();
        assert_eq!(g.name, "Quadro RTX, Max-Q");
        assert_eq!(g.util_pct, Some(5.0));
        assert_eq!(g.mem_used_mb, Some(100.0));
        assert_eq!(g.power_w, Some(10.5));
    }

    #[test]
    fn rejects_errors() {
        assert!(parse_smi_line("NVIDIA-SMI has failed because it couldn't communicate with the NVIDIA driver.").is_none());
        assert!(parse_smi_line("").is_none());
        assert!(parse_smi_line("a, b, c, d, e, f, g").is_none());
        let out = parse_smi_output("GPU A, 1, 2, 3, 4, 5, 6\n\nNo devices were found\nGPU B, 7, 8, 9, [N/A], 11, 12\n");
        assert_eq!(out.len(), 2);
        assert_eq!(out[1].name, "GPU B");
        assert_eq!(out[1].power_w, None);
    }
}
