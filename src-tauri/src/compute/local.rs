//! local compute backend. See compute/mod.rs for the backend contract.
//!
//! The command runs in the project folder through `shell` (cmd.exe or PowerShell, the same
//! Python and environment as the agent's own commands). Runs that may use the GPU start one
//! at a time; later ones wait as "queued". stdout and stderr are read
//! concurrently and appended to the run log in ~200 ms batches (whole lines, so
//! `::lf::` metric lines are never split). Receipts in the run dir follow the
//! runner protocol: `started`, then `exit.json` written atomically.
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use anyhow::{bail, Context};
use once_cell::sync::Lazy;
use tauri::AppHandle;
use tokio::io::AsyncReadExt;
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;

use crate::compute::{self, resources, Run, RunPatch};
use crate::db::{self, Project};
use crate::proc;
use crate::state::SharedState;
use crate::shell;

/// Runs whose cancel was requested by the user (consumed by the waiter).
static CANCEL_REQUESTED: Lazy<Mutex<HashSet<String>>> = Lazy::new(|| Mutex::new(HashSet::new()));

const FLUSH_EVERY: Duration = Duration::from_millis(200);
/// A partial line (no trailing newline yet) is flushed after this long, e.g. progress bars.
const PARTIAL_LINE_AFTER: Duration = Duration::from_secs(1);
/// After the main process exits, wait this long for pipes held by grandchildren.
const DRAIN_GRACE: Duration = Duration::from_secs(5);
/// Resource sampling interval for the run's process tree.
const SAMPLE_EVERY: Duration = Duration::from_secs(2);

pub async fn launch(app: AppHandle, st: SharedState, run: Run, project: Project) -> anyhow::Result<()> {
    let cwd = PathBuf::from(&project.path);
    if !cwd.is_dir() {
        bail!(
            "the project folder '{}' does not exist. Fix the folder in the project settings and launch again",
            project.path
        );
    }
    let dir = compute::run_dir(&st, &run.id);

    // Archive the code as it is at launch (the run itself works in the project folder), so the
    // run can be pushed to the Hub with its code and AutoResearch can restore it later. A failed
    // snapshot does not stop the run.
    let (proj_dir, snap) = (cwd.clone(), dir.join("snapshot.zip"));
    match tokio::task::spawn_blocking(move || compute::make_snapshot(&proj_dir, &snap)).await {
        Ok(Ok(_)) => {}
        Ok(Err(e)) => {
            let _ = std::fs::remove_file(dir.join("snapshot.zip"));
            compute::append_log(&app, &st, &run.id, &format!("[labforge] code snapshot skipped: {e:#}\n"));
        }
        Err(e) => compute::append_log(&app, &st, &run.id, &format!("[labforge] code snapshot skipped: {e}\n")),
    }

    let Some(ahead) = gpu_run_ahead(&st, &run) else {
        return start(app, st, run, project).await;
    };
    // The GPU is taken: wait for it without holding up the caller.
    let note = |id: &str| format!("Waiting for the GPU: {id} is using it");
    compute::append_log(&app, &st, &run.id, &format!("[labforge] {} (one GPU run at a time on this PC)\n", note(&ahead)));
    compute::update_run(&app, &st, &run.id, RunPatch { status: Some("queued".into()), note: Some(note(&ahead)), ..Default::default() })?;
    let token = compute::watcher_token(&st, &run.id);
    tauri::async_runtime::spawn(async move {
        let mut shown = ahead;
        loop {
            tokio::select! {
                _ = tokio::time::sleep(Duration::from_secs(2)) => {}
                _ = token.cancelled() => return,
            }
            // Cancelled, deleted or quitting while it waited.
            if crate::lifecycle::quitting() || !compute::get_run(&st, &run.id).is_ok_and(|r| !r.is_terminal()) {
                CANCEL_REQUESTED.lock().unwrap().remove(&run.id);
                st.run_watchers.lock().unwrap().remove(&run.id);
                return;
            }
            match gpu_run_ahead(&st, &run) {
                Some(id) if id == shown => {}
                Some(id) => {
                    let _ = compute::update_run(&app, &st, &run.id, RunPatch { note: Some(note(&id)), ..Default::default() });
                    shown = id;
                }
                None => break,
            }
        }
        let _ = compute::update_run(&app, &st, &run.id, RunPatch {
            note: Some(compute::run_label(&run).unwrap_or_default()),
            ..Default::default()
        });
        if let Err(e) = start(app.clone(), st.clone(), run.clone(), project).await {
            compute::append_log(&app, &st, &run.id, &format!("\n[labforge] launch failed: {e:#}\n"));
            let _ = compute::update_run(&app, &st, &run.id, RunPatch {
                status: Some("failed".into()),
                note: Some(format!("launch failed: {e}")),
                ..Default::default()
            });
        }
    });
    Ok(())
}

/// The earlier local run that has the GPU, if `run` needs it too. Background commands do not
/// count (a server left running would block every run), nor does a PC without an NVIDIA GPU.
fn gpu_run_ahead(st: &SharedState, run: &Run) -> Option<String> {
    if !run.gpu || !compute::telemetry::has_gpu() {
        return None;
    }
    let active = compute::list_active_runs(st).unwrap_or_default();
    first_ahead(&active, run).map(|r| compute::run_label(r).unwrap_or_else(|| r.id.clone()))
}

fn first_ahead<'a>(active: &'a [Run], run: &Run) -> Option<&'a Run> {
    active
        .iter()
        .filter(|r| {
            r.backend == "local"
                && r.gpu
                && r.id != run.id
                && r.handle.get("background").and_then(|b| b.as_bool()) != Some(true)
                && (r.created_at, &r.id) < (run.created_at, &run.id)
        })
        .min_by_key(|r| (r.created_at, r.id.clone()))
}

const CHECK_PY: &str = include_str!("../../assets/lf_check.py");

/// Problems worth knowing before a local run starts (missing packages, a CPU-only PyTorch,
/// little free GPU memory or disk). Only reported: the run starts anyway.
async fn preflight(st: &SharedState, run: &Run, cwd: &Path, dir: &Path) -> Vec<String> {
    let mut out = Vec::new();
    let (s, c) = (st.clone(), cwd.to_path_buf());
    let py = tokio::task::spawn_blocking(move || shell::project_python(&s, &c)).await.ok().flatten();
    let script = python_script(&run.command);
    match py {
        None if run.command.contains("python") => out.push("no Python was found on this PC; set one in Settings".to_string()),
        Some(py) => {
            let check = dir.join("lf_check.py");
            if std::fs::write(&check, CHECK_PY).is_ok() {
                let mut c = proc::command(&py);
                c.arg(&check)
                    .arg(script.unwrap_or_default())
                    .args([if run.gpu { "1" } else { "0" }, if compute::telemetry::has_gpu() { "1" } else { "0" }])
                    .current_dir(cwd)
                    .env("PYTHONIOENCODING", "utf-8")
                    .env("PYTHONDONTWRITEBYTECODE", "1")
                    .stdin(Stdio::null())
                    .kill_on_drop(true);
                if let Ok(Ok(o)) = tokio::time::timeout(Duration::from_secs(15), c.output()).await {
                    out.extend(String::from_utf8_lossy(&o.stdout).lines().map(str::trim).filter(|l| !l.is_empty()).map(str::to_string));
                }
                let _ = std::fs::remove_file(&check);
            }
        }
        None => {}
    }
    if run.gpu {
        if let Some((free, total)) = compute::telemetry::gpu_free_mb() {
            if total > 0.0 && free < total * 0.5 {
                out.push(format!("only {:.1} of {:.1} GB GPU memory is free; another program is using the GPU", free / 1024.0, total / 1024.0));
            }
        }
    }
    if let Some(free) = free_disk(cwd).filter(|f| *f < 5 * 1024 * 1024 * 1024) {
        out.push(format!("only {:.1} GB free on the project's disk", free as f64 / 1_073_741_824.0));
    }
    out
}

/// The script of a plain `python [flags] script.py …` command. None when other commands run
/// before it (they may install what it needs).
fn python_script(command: &str) -> Option<String> {
    let c = command.trim();
    if c.contains(['&', '|', ';', '\n', '"', '\'']) {
        return None;
    }
    let mut words = c.split_whitespace();
    let prog = words.next()?.to_ascii_lowercase();
    if !matches!(prog.trim_end_matches(".exe"), "python" | "python3" | "py") {
        return None;
    }
    words.find(|w| !w.starts_with('-')).filter(|w| w.ends_with(".py")).map(str::to_string)
}

/// Free bytes on the disk that holds `path`.
pub fn free_disk(path: &Path) -> Option<u64> {
    let p = path.to_string_lossy().trim_start_matches(r"\\?\").to_ascii_lowercase();
    sysinfo::Disks::new_with_refreshed_list()
        .iter()
        .filter(|d| p.starts_with(&d.mount_point().to_string_lossy().to_ascii_lowercase()))
        .max_by_key(|d| d.mount_point().as_os_str().len())
        .map(|d| d.available_space())
}

/// Start the process and hand it to the supervisor.
async fn start(app: AppHandle, st: SharedState, run: Run, project: Project) -> anyhow::Result<()> {
    let cwd = PathBuf::from(&project.path);
    let dir = compute::run_dir(&st, &run.id);
    for w in preflight(&st, &run, &cwd, &dir).await {
        compute::append_log(&app, &st, &run.id, &format!("[labforge] check: {w}\n"));
    }
    let plan = shell::plan(&run.command, run.handle.get("shell").and_then(|s| s.as_str())).map_err(|e| anyhow::anyhow!(e))?;
    let mut cmd = shell::command(&plan, &dir.join("command.ps1")).map_err(|e| anyhow::anyhow!(e))?;
    shell::set_env(&mut cmd, &st, &cwd).await;
    cmd.envs(shell::account_env(&st));
    cmd.current_dir(&cwd)
        .env("LF_RUN_ID", &run.id)
        .env("LF_OUT", &dir)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(false);
    if !run.gpu {
        cmd.env("CUDA_VISIBLE_DEVICES", "-1");
    }

    compute::append_log(
        &app,
        &st,
        &run.id,
        &format!(
            "[labforge] run {} starting: {}\n[labforge] shell: {}, folder: {}{}\n",
            run.id,
            run.command,
            plan.shell.label(),
            cwd.display(),
            if run.gpu { "" } else { "  (GPU hidden: CUDA_VISIBLE_DEVICES=-1)" }
        ),
    );

    // Stopped, given up on or deleted during the snapshot or the checks: start nothing.
    if !compute::is_live(&st, &run.id) {
        CANCEL_REQUESTED.lock().unwrap().remove(&run.id);
        return Ok(());
    }
    let mut child = cmd.spawn().with_context(|| format!("could not start {} for this run", plan.shell.label()))?;
    let pid = child.id().unwrap_or(0);
    proc::tie_to_app(Some(pid));
    let started_at = db::now_ms();
    let token = compute::watcher_token(&st, &run.id);
    // The process is live from here on: problems below are logged, never returned,
    // so the waiter always finalizes the run.
    if let Err(e) = write_atomic(
        &dir.join("started"),
        &serde_json::json!({ "started_at": started_at as f64 / 1000.0, "run_id": run.id, "pid": pid }).to_string(),
    ) {
        compute::append_log(&app, &st, &run.id, &format!("[labforge] could not write the started receipt: {e:#}\n"));
    }
    match compute::update_run(&app, &st, &run.id, RunPatch {
        status: Some("running".into()),
        handle: Some({
            let mut h = run.handle.clone();
            h["pid"] = serde_json::json!(pid);
            h
        }),
        started_at: Some(started_at),
        ..Default::default()
    }) {
        // Stopped in the instant between the check and the start: the supervisor ends the tree.
        Ok(r) if r.is_terminal() => token.cancel(),
        Ok(_) => {}
        Err(_) if compute::get_run(&st, &run.id).is_err() => token.cancel(),
        Err(e) => compute::append_log(&app, &st, &run.id, &format!("[labforge] could not record the run as running: {e:#}\n")),
    }

    // Readers → batcher → append_log.
    let (tx, rx) = mpsc::unbounded_channel::<(usize, Vec<u8>)>();
    let mut readers = Vec::new();
    if let Some(out) = child.stdout.take() {
        readers.push(tauri::async_runtime::spawn(pump(out, 0, tx.clone())));
    }
    if let Some(err) = child.stderr.take() {
        readers.push(tauri::async_runtime::spawn(pump(err, 1, tx.clone())));
    }
    drop(tx);
    supervise(app, st, run.id.clone(), child, pid, token, rx, readers);
    Ok(())
}

/// Output chunks from a child: (stream index 0 = stdout / 1 = stderr, bytes).
pub type OutputRx = mpsc::UnboundedReceiver<(usize, Vec<u8>)>;

/// Take over a command that `run_shell` started and that outlived its timeout: register
/// it as a LOCAL run of `chat_id` (status running, handle {pid}), log what it printed so
/// far, then stream the rest of its output into the run log and finalize it like any
/// local run (receipts + `update_run`, so the chat gets a terminal notice).
///
/// `rx` must carry the child's remaining output (fed by [`pump`] tasks, whose handles
/// are `readers`). On failure the process tree is stopped and an error is returned.
#[allow(clippy::too_many_arguments)]
pub fn adopt_background(
    app: &AppHandle,
    st: &SharedState,
    project: &Project,
    chat_id: &str,
    command: &str,
    child: tokio::process::Child,
    rx: OutputRx,
    readers: Vec<tauri::async_runtime::JoinHandle<()>>,
    started_at: i64,
    output_so_far: &str,
) -> anyhow::Result<Run> {
    let pid = child.id().unwrap_or(0);
    let run = Run {
        id: db::new_id("run"),
        project_id: project.id.clone(),
        chat_id: Some(chat_id.to_string()),
        backend: "local".into(),
        command: command.to_string(),
        status: "submitting".into(),
        exit_code: None,
        external_url: None,
        handle: serde_json::json!({ "pid": pid, "background": true }),
        metrics: Default::default(),
        note: Some(background_note(command)),
        gpu: true,
        created_at: started_at,
        started_at: None,
        ended_at: None,
    };
    if let Err(e) = compute::insert_run(st, &run) {
        for r in &readers {
            r.abort();
        }
        if pid != 0 {
            proc::kill_tree(pid);
        }
        return Err(e).context("could not register the command as a background run, so it was stopped");
    }
    let _ = tauri::Emitter::emit(app, "run://update", &run);
    let token = compute::watcher_token(st, &run.id);
    let dir = compute::run_dir(st, &run.id);
    let mut header = format!(
        "[labforge] background command from chat {chat_id} (moved out of run_shell after its timeout): {command}\n[labforge] cwd: {}\n",
        project.path
    );
    if !output_so_far.is_empty() {
        header.push_str("[labforge] --- output before it moved to the background ---\n");
        header.push_str(output_so_far);
        if !output_so_far.ends_with('\n') {
            header.push('\n');
        }
        header.push_str("[labforge] --- background output ---\n");
    }
    compute::append_log(app, st, &run.id, &header);
    if let Err(e) = write_atomic(
        &dir.join("started"),
        &serde_json::json!({ "started_at": started_at as f64 / 1000.0, "run_id": run.id, "pid": pid }).to_string(),
    ) {
        compute::append_log(app, st, &run.id, &format!("[labforge] could not write the started receipt: {e:#}\n"));
    }
    if let Err(e) = compute::update_run(app, st, &run.id, RunPatch {
        status: Some("running".into()),
        started_at: Some(started_at),
        ..Default::default()
    }) {
        compute::append_log(app, st, &run.id, &format!("[labforge] could not record the run as running: {e:#}\n"));
    }
    supervise(app.clone(), st.clone(), run.id.clone(), child, pid, token, rx, readers);
    Ok(compute::get_run(st, &run.id).unwrap_or(run))
}

/// Note for a background run: "background: <command>" (command shortened).
fn background_note(command: &str) -> String {
    let one_line = command.split_whitespace().collect::<Vec<_>>().join(" ");
    let short: String = if one_line.chars().count() > 80 {
        format!("{}…", one_line.chars().take(80).collect::<String>())
    } else {
        one_line
    };
    format!("background: {short}")
}

/// Batch the child's output into the run log, wait for it to exit (or stop its tree when
/// the run is abandoned/deleted via `token`), then write `exit.json` and finalize the run.
#[allow(clippy::too_many_arguments)]
fn supervise(
    app: AppHandle,
    st: SharedState,
    run_id: String,
    mut child: tokio::process::Child,
    pid: u32,
    token: CancellationToken,
    rx: OutputRx,
    readers: Vec<tauri::async_runtime::JoinHandle<()>>,
) {
    let stop_sampler = spawn_resource_sampler(app.clone(), st.clone(), run_id.clone(), pid);
    let stop_batcher = CancellationToken::new();
    let batcher = tauri::async_runtime::spawn(batch_logs(app.clone(), st.clone(), run_id.clone(), rx, stop_batcher.clone()));
    tauri::async_runtime::spawn(async move {
        // Wait for exit, or for abandon/delete (token) → stop the process tree.
        let status = tokio::select! {
            s = child.wait() => s.ok(),
            _ = token.cancelled() => {
                if pid != 0 {
                    let _ = tokio::task::spawn_blocking(move || proc::kill_tree(pid)).await;
                }
                child.wait().await.ok()
            }
        };
        stop_sampler.store(true, Ordering::SeqCst);
        let mut batcher = batcher;
        if tokio::time::timeout(DRAIN_GRACE, &mut batcher).await.is_err() {
            // A background grandchild still holds the pipes; stop reading.
            for r in &readers {
                r.abort();
            }
            stop_batcher.cancel();
            let _ = batcher.await;
        }

        let cancelled = CANCEL_REQUESTED.lock().unwrap().remove(&run_id);
        // Deleted while running: leave nothing behind.
        if compute::get_run(&st, &run_id).is_err() {
            let _ = std::fs::remove_dir_all(st.run_dir(&run_id));
            return;
        }
        let code: i64 = status.and_then(|s| s.code()).map(i64::from).unwrap_or(-1);
        let ended_at = db::now_ms();
        let dir = compute::run_dir(&st, &run_id);
        let receipt = serde_json::json!({
            "exit_code": code,
            "ended_at": ended_at as f64 / 1000.0,
            "cancelled": cancelled,
        });
        if let Err(e) = write_atomic(&dir.join("exit.json"), &receipt.to_string()) {
            compute::append_log(&app, &st, &run_id, &format!("[labforge] could not write exit.json: {e:#}\n"));
        }
        let msg = if cancelled {
            format!("\n[labforge] cancelled (exit code {code})\n")
        } else {
            format!("\n[labforge] exited with code {code}\n")
        };
        compute::append_log(&app, &st, &run_id, &msg);
        // Given up on or stopped by other means first: that status stays.
        let ended = compute::get_run(&st, &run_id).is_ok_and(|r| r.is_terminal());
        let _ = compute::update_run(&app, &st, &run_id, RunPatch {
            status: (!ended).then(|| final_status(code, cancelled).into()),
            exit_code: Some(code),
            ended_at: (!ended).then_some(ended_at),
            ..Default::default()
        });
        st.run_watchers.lock().unwrap().remove(&run_id);
    });
}

// ---------- resource sampling (this run's process tree only) ----------

/// Sample CPU and RAM of `root_pid` and its descendants every SAMPLE_EVERY on a
/// dedicated thread, appending to the run's resources.jsonl, until the returned flag is
/// set. CPU is a percent of the whole machine; RAM is the tree's resident memory. GPUs
/// are not sampled for local runs (Windows does not attribute GPU load to processes
/// reliably), so a local run reports only what it is known to use: CPU and RAM.
fn spawn_resource_sampler(app: AppHandle, st: SharedState, run_id: String, root_pid: u32) -> Arc<AtomicBool> {
    let stop = Arc::new(AtomicBool::new(false));
    if root_pid == 0 {
        return stop;
    }
    let flag = stop.clone();
    let spawned = std::thread::Builder::new().name(format!("lf-res-{run_id}")).spawn(move || {
        use sysinfo::{Pid, ProcessRefreshKind, ProcessesToUpdate, System};
        let kind = ProcessRefreshKind::new().with_cpu().with_memory();
        let mut sys = System::new();
        let ncpu = std::thread::available_parallelism().map(|n| n.get()).unwrap_or(1).max(1) as f64;
        // CPU usage is a delta: the first refresh only sets the baseline.
        sys.refresh_processes_specifics(ProcessesToUpdate::All, true, kind);
        loop {
            // Sleep in short steps so the thread ends promptly with the run.
            let until = Instant::now() + SAMPLE_EVERY;
            while Instant::now() < until {
                if flag.load(Ordering::SeqCst) {
                    return;
                }
                std::thread::sleep(Duration::from_millis(250));
            }
            sys.refresh_processes_specifics(ProcessesToUpdate::All, true, kind);
            let procs: Vec<ProcInfo> = sys
                .processes()
                .iter()
                .map(|(pid, p)| ProcInfo {
                    pid: pid.as_u32(),
                    parent: p.parent().map(Pid::as_u32),
                    start: p.start_time(),
                    cpu: p.cpu_usage() as f64,
                    mem: p.memory(),
                })
                .collect();
            let tree = process_tree(&procs, root_pid);
            if tree.is_empty() {
                continue; // root gone; the waiter stops us shortly
            }
            let (cpu, mem) = tree.iter().fold((0.0, 0u64), |(c, m), p| (c + p.cpu, m + p.mem));
            if flag.load(Ordering::SeqCst) {
                return;
            }
            let sample = resources::ResourceSample {
                t: db::now_ms(),
                source: "local".into(),
                cpu_pct: Some(round1((cpu / ncpu).clamp(0.0, 100.0))),
                ram_mb: Some(round1(mem as f64 / 1_048_576.0)),
                ..Default::default()
            };
            resources::append_samples(&app, &st, &run_id, &[sample]);
        }
    });
    if spawned.is_err() {
        stop.store(true, Ordering::SeqCst);
    }
    stop
}

#[derive(Debug, Clone)]
struct ProcInfo {
    pid: u32,
    parent: Option<u32>,
    /// Start time, seconds since the epoch (guards against reused parent pids).
    start: u64,
    cpu: f64,
    mem: u64,
}

/// `root` and all its descendants. A child that started before its parent is not
/// counted (its parent pid was reused).
fn process_tree(procs: &[ProcInfo], root: u32) -> Vec<&ProcInfo> {
    let by_pid: HashMap<u32, &ProcInfo> = procs.iter().map(|p| (p.pid, p)).collect();
    let Some(r) = by_pid.get(&root) else { return Vec::new() };
    let mut children: HashMap<u32, Vec<&ProcInfo>> = HashMap::new();
    for p in procs {
        if let Some(pp) = p.parent {
            if pp != p.pid {
                children.entry(pp).or_default().push(p);
            }
        }
    }
    let mut out = vec![*r];
    let mut seen: HashSet<u32> = HashSet::from([root]);
    let mut i = 0;
    while i < out.len() {
        let cur = out[i];
        if let Some(kids) = children.get(&cur.pid) {
            for k in kids {
                if k.start + 1 >= cur.start && seen.insert(k.pid) {
                    out.push(k);
                }
            }
        }
        i += 1;
    }
    out
}

fn round1(v: f64) -> f64 {
    (v * 10.0).round() / 10.0
}

pub async fn cancel(app: AppHandle, st: SharedState, run: Run) -> anyhow::Result<()> {
    let pid = run.handle.get("pid").and_then(|p| p.as_u64()).map(|p| p as u32).filter(|p| *p != 0);
    let has_waiter = st.run_watchers.lock().unwrap().contains_key(&run.id);
    if has_waiter {
        CANCEL_REQUESTED.lock().unwrap().insert(run.id.clone());
    }
    compute::append_log(&app, &st, &run.id, "\n[labforge] cancel requested; stopping the process tree\n");
    if let Some(pid) = pid {
        // Only kill a pid we are still waiting on: after a restart the pid may be reused.
        if has_waiter {
            tokio::task::spawn_blocking(move || proc::kill_tree(pid)).await.ok();
        }
    }
    compute::update_run(&app, &st, &run.id, RunPatch {
        status: Some("cancelled".into()),
        // The name stays in the handle; the note says why it ended, not what it was waiting for.
        note: Some("cancelled by user".into()),
        ..Default::default()
    })?;
    Ok(())
}

pub fn watch(app: AppHandle, st: SharedState, run: Run) {
    if run.is_terminal() {
        return;
    }
    let dir = st.run_dir(&run.id);
    let receipt = std::fs::read_to_string(dir.join("exit.json"))
        .ok()
        .and_then(|s| serde_json::from_str::<serde_json::Value>(&s).ok());
    match receipt {
        Some(r) => {
            let code = r.get("exit_code").and_then(|c| c.as_i64()).unwrap_or(-1);
            let cancelled = r.get("cancelled").and_then(|c| c.as_bool()).unwrap_or(false);
            let ended_at = r
                .get("ended_at")
                .and_then(|t| t.as_f64())
                .map(|t| if t < 1e11 { (t * 1000.0) as i64 } else { t as i64 });
            let _ = compute::update_run(&app, &st, &run.id, RunPatch {
                status: Some(final_status(code, cancelled).into()),
                exit_code: Some(code),
                ended_at,
                ..Default::default()
            });
        }
        None => {
            let pid = run.handle.get("pid").and_then(|p| p.as_u64()).map(|p| p as u32).unwrap_or(0);
            if let Some(start) = run.started_at.filter(|s| still_alive(pid, *s)) {
                follow_leftover(app, st, run, pid, start);
                return;
            }
            compute::append_log(&app, &st, &run.id, &format!("\n[labforge] {STOPPED_BY_CLOSE}\n"));
            let _ = compute::update_run(&app, &st, &run.id, RunPatch {
                status: Some("cancelled".into()),
                note: Some(STOPPED_BY_CLOSE.into()),
                ..Default::default()
            });
        }
    }
}

const STOPPED_BY_CLOSE: &str = "Stopped because LabForge or the PC was closed while this run was active";

/// Whether `pid` is the process this run started: alive, and created when the run was
/// (a reused pid has another creation time).
fn still_alive(pid: u32, started_at_ms: i64) -> bool {
    use sysinfo::{Pid, ProcessRefreshKind, ProcessesToUpdate, System};
    if pid == 0 {
        return false;
    }
    let mut sys = System::new();
    let target = Pid::from_u32(pid);
    sys.refresh_processes_specifics(ProcessesToUpdate::Some(&[target]), true, ProcessRefreshKind::new());
    sys.process(target).map(|p| same_start(p.start_time(), started_at_ms)).unwrap_or(false)
}

fn same_start(process_start_s: u64, started_at_ms: i64) -> bool {
    (process_start_s as i64 - started_at_ms / 1000).abs() <= 5
}

/// A process of an earlier LabForge session that is still running (it was started before
/// LabForge tied runs to itself). Its output is gone, so it is only watched: it can be
/// stopped from the app, and it ends as "lost" because its result is unknown.
fn follow_leftover(app: AppHandle, st: SharedState, run: Run, pid: u32, started_at: i64) {
    let token = compute::watcher_token(&st, &run.id);
    compute::append_log(&app, &st, &run.id, "\n[labforge] still running from before LabForge was reopened; its output is no longer captured\n");
    let _ = compute::update_run(&app, &st, &run.id, RunPatch {
        note: Some("Still running from before LabForge was reopened. Its output is no longer captured; you can stop it.".into()),
        ..Default::default()
    });
    tauri::async_runtime::spawn(async move {
        loop {
            tokio::select! {
                _ = tokio::time::sleep(Duration::from_secs(5)) => {}
                _ = token.cancelled() => {
                    let _ = tokio::task::spawn_blocking(move || proc::kill_tree(pid)).await;
                    return;
                }
            }
            if !tokio::task::spawn_blocking(move || still_alive(pid, started_at)).await.unwrap_or(false) {
                break;
            }
        }
        CANCEL_REQUESTED.lock().unwrap().remove(&run.id);
        st.run_watchers.lock().unwrap().remove(&run.id);
        // A user cancel has already recorded the run as cancelled.
        if compute::get_run(&st, &run.id).map(|r| !r.is_terminal()).unwrap_or(false) {
            let _ = compute::update_run(&app, &st, &run.id, RunPatch {
                status: Some("lost".into()),
                note: Some("Ended after LabForge was reopened; its result was not captured".into()),
                ..Default::default()
            });
        }
    });
}

/// Stop a run because the app is quitting (blocking).
pub fn stop_for_quit(app: &AppHandle, st: &SharedState, run: &Run) {
    CANCEL_REQUESTED.lock().unwrap().insert(run.id.clone());
    compute::append_log(app, st, &run.id, "\n[labforge] stopped: LabForge was closed\n");
    let _ = compute::update_run(app, st, &run.id, RunPatch {
        status: Some("cancelled".into()),
        note: Some("Stopped because you closed LabForge".into()),
        ..Default::default()
    });
    let pid = run.handle.get("pid").and_then(|p| p.as_u64()).map(|p| p as u32).filter(|p| *p != 0);
    let watched = st.run_watchers.lock().unwrap().contains_key(&run.id);
    if let Some(pid) = pid.filter(|_| watched) {
        proc::kill_tree(pid);
    }
}

// ---------- internals ----------

fn final_status(code: i64, cancelled: bool) -> &'static str {
    if cancelled {
        "cancelled"
    } else if code == 0 {
        "succeeded"
    } else {
        "failed"
    }
}

/// Write a file atomically (tmp + rename).
fn write_atomic(path: &Path, text: &str) -> anyhow::Result<()> {
    let tmp = path.with_extension("tmp");
    std::fs::write(&tmp, text).with_context(|| format!("could not write {}", tmp.display()))?;
    std::fs::rename(&tmp, path).with_context(|| format!("could not write {}", path.display()))?;
    Ok(())
}

/// Forward a child's output stream as (idx, bytes) chunks until EOF.
pub async fn pump<R: tokio::io::AsyncRead + Unpin>(mut r: R, idx: usize, tx: mpsc::UnboundedSender<(usize, Vec<u8>)>) {
    let mut buf = vec![0u8; 16 * 1024];
    loop {
        match r.read(&mut buf).await {
            Ok(0) | Err(_) => break,
            Ok(n) => {
                if tx.send((idx, buf[..n].to_vec())).is_err() {
                    break;
                }
            }
        }
    }
}

/// Per-stream line buffers, flushed as whole lines every FLUSH_EVERY.
async fn batch_logs(
    app: AppHandle,
    st: SharedState,
    run_id: String,
    mut rx: mpsc::UnboundedReceiver<(usize, Vec<u8>)>,
    stop: CancellationToken,
) {
    let mut pending: [Vec<u8>; 2] = [Vec::new(), Vec::new()];
    let mut partial_since: [Option<Instant>; 2] = [None, None];
    let mut out = String::new();
    let mut tick = tokio::time::interval(FLUSH_EVERY);
    tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    loop {
        tokio::select! {
            msg = rx.recv() => match msg {
                Some((idx, bytes)) => {
                    pending[idx].extend_from_slice(&bytes);
                    if let Some(pos) = pending[idx].iter().rposition(|b| *b == b'\n') {
                        let rest = pending[idx].split_off(pos + 1);
                        let lines = std::mem::replace(&mut pending[idx], rest);
                        out.push_str(&String::from_utf8_lossy(&lines));
                    }
                    partial_since[idx] = if pending[idx].is_empty() {
                        None
                    } else {
                        partial_since[idx].or(Some(Instant::now()))
                    };
                    // Very long partial lines (no newline) are flushed in pieces.
                    if pending[idx].len() > 256 * 1024 {
                        out.push_str(&take_utf8(&mut pending[idx]));
                        partial_since[idx] = None;
                    }
                }
                None => break,
            },
            _ = tick.tick() => {
                for idx in 0..2 {
                    if partial_since[idx].map(|t| t.elapsed() >= PARTIAL_LINE_AFTER).unwrap_or(false) {
                        out.push_str(&take_utf8(&mut pending[idx]));
                        partial_since[idx] = None;
                    }
                }
                if !out.is_empty() {
                    compute::append_log(&app, &st, &run_id, &std::mem::take(&mut out));
                }
            }
            _ = stop.cancelled() => break,
        }
    }
    for p in pending.iter_mut() {
        if !p.is_empty() {
            out.push_str(&String::from_utf8_lossy(p));
            if !out.ends_with('\n') {
                out.push('\n');
            }
            p.clear();
        }
    }
    if !out.is_empty() && compute::get_run(&st, &run_id).is_ok() {
        compute::append_log(&app, &st, &run_id, &out);
    }
}

/// Take the longest decodable prefix of `buf`, keeping an incomplete trailing
/// UTF-8 sequence for the next read; invalid bytes become U+FFFD.
fn take_utf8(buf: &mut Vec<u8>) -> String {
    let mut text = String::new();
    let mut i = 0;
    while i < buf.len() {
        match std::str::from_utf8(&buf[i..]) {
            Ok(t) => {
                text.push_str(t);
                i = buf.len();
            }
            Err(e) => {
                let valid = e.valid_up_to();
                text.push_str(std::str::from_utf8(&buf[i..i + valid]).unwrap_or_default());
                i += valid;
                match e.error_len() {
                    Some(n) => {
                        text.push(char::REPLACEMENT_CHARACTER);
                        i += n;
                    }
                    None => break,
                }
            }
        }
    }
    buf.drain(..i);
    text
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn gpu_runs_wait_their_turn() {
        let run = |id: &str, t: i64, backend: &str, gpu: bool, handle: serde_json::Value| Run {
            id: id.into(),
            project_id: "p".into(),
            chat_id: None,
            backend: backend.into(),
            command: "python a.py".into(),
            status: "running".into(),
            exit_code: None,
            external_url: None,
            handle,
            metrics: Default::default(),
            note: None,
            gpu,
            created_at: t,
            started_at: None,
            ended_at: None,
        };
        let none = serde_json::json!({});
        let active = vec![
            run("run_bg", 1, "local", true, serde_json::json!({"background": true})),
            run("run_cpu", 2, "local", false, none.clone()),
            run("run_kaggle", 3, "kaggle", true, none.clone()),
            run("run_b", 5, "local", true, none.clone()),
            run("run_a", 4, "local", true, none.clone()),
            run("run_me", 6, "local", true, none.clone()),
            run("run_later", 7, "local", true, none),
        ];
        assert_eq!(first_ahead(&active, &active[5]).unwrap().id, "run_a");
        assert!(first_ahead(&active, &active[4]).is_none(), "the first one starts");
    }

    #[test]
    fn script_of_a_plain_python_command() {
        assert_eq!(python_script("python -u src/train.py --lr 1").as_deref(), Some("src/train.py"));
        assert_eq!(python_script("python -m pip install x"), None);
        assert_eq!(python_script("pip install x && python a.py"), None);
        assert!(free_disk(&std::env::temp_dir()).unwrap() > 0);
    }

    #[test]
    fn a_reused_pid_is_not_the_run() {
        assert!(same_start(1_700_000_000, 1_700_000_002_500));
        assert!(!same_start(1_700_000_100, 1_700_000_002_500));
        assert!(!still_alive(0, 0));
        assert!(!still_alive(std::process::id(), 1_000), "alive, but not started then");
    }

    #[test]
    fn utf8_split_is_kept() {
        let mut b = "héllo".as_bytes().to_vec();
        let full = b.clone();
        b.truncate(2); // "h" + first byte of "é"
        assert_eq!(take_utf8(&mut b), "h");
        assert_eq!(b, vec![full[1]]);
    }

    fn pi(pid: u32, parent: Option<u32>, start: u64, cpu: f64) -> ProcInfo {
        ProcInfo { pid, parent, start, cpu, mem: 100 }
    }

    #[test]
    fn tree_includes_descendants_only() {
        let procs = vec![
            pi(1, None, 0, 1.0),
            pi(10, Some(1), 100, 5.0),   // root (cmd.exe)
            pi(11, Some(10), 101, 50.0), // python
            pi(12, Some(11), 102, 25.0), // dataloader worker
            pi(13, Some(1), 103, 99.0),  // unrelated
            pi(14, Some(11), 50, 7.0),   // older than its "parent": pid reuse
        ];
        let mut got: Vec<u32> = process_tree(&procs, 10).iter().map(|p| p.pid).collect();
        got.sort();
        assert_eq!(got, vec![10, 11, 12]);
        assert!(process_tree(&procs, 99).is_empty());
        // Self-parented / cyclic entries do not loop.
        let cyc = vec![pi(5, Some(6), 0, 0.0), pi(6, Some(5), 0, 0.0)];
        assert_eq!(process_tree(&cyc, 5).len(), 2);
    }

    #[test]
    fn statuses() {
        assert_eq!(final_status(0, false), "succeeded");
        assert_eq!(final_status(2, false), "failed");
        assert_eq!(final_status(0, true), "cancelled");
    }

    #[test]
    fn background_note_is_short_and_single_line() {
        assert_eq!(background_note("python  train.py\n--x 1"), "background: python train.py --x 1");
        let long = "a".repeat(200);
        let n = background_note(&long);
        assert!(n.starts_with("background: "));
        assert!(n.chars().count() <= "background: ".len() + 81);
    }
}
