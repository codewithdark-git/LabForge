//! local compute backend. See compute/mod.rs for the backend contract.
//!
//! The command runs through `cmd.exe /d /s /c "<command>"` in the project folder,
//! so `&&`, pipes and quoting behave like a terminal. stdout and stderr are read
//! concurrently and appended to the run log in ~200 ms batches (whole lines, so
//! `::lf::` metric lines are never split). Receipts in the run dir follow the
//! runner protocol: `started`, then `exit.json` written atomically.
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use anyhow::{bail, Context};
use once_cell::sync::Lazy;
use tauri::AppHandle;
use tokio::io::AsyncReadExt;
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;

use crate::compute::{self, Run, RunPatch};
use crate::db::{self, Project};
use crate::proc;
use crate::state::SharedState;
use crate::system;

/// Runs whose cancel was requested by the user (consumed by the waiter).
static CANCEL_REQUESTED: Lazy<Mutex<HashSet<String>>> = Lazy::new(|| Mutex::new(HashSet::new()));

const FLUSH_EVERY: Duration = Duration::from_millis(200);
/// A partial line (no trailing newline yet) is flushed after this long, e.g. progress bars.
const PARTIAL_LINE_AFTER: Duration = Duration::from_secs(1);
/// After the main process exits, wait this long for pipes held by grandchildren.
const DRAIN_GRACE: Duration = Duration::from_secs(5);

pub async fn launch(app: AppHandle, st: SharedState, run: Run, project: Project) -> anyhow::Result<()> {
    let cwd = PathBuf::from(&project.path);
    if !cwd.is_dir() {
        bail!(
            "the project folder '{}' does not exist. Fix the folder in the project settings and launch again",
            project.path
        );
    }
    let dir = compute::run_dir(&st, &run.id);

    let mut cmd = shell_command(&run.command);
    cmd.current_dir(&cwd)
        .env("LF_RUN_ID", &run.id)
        .env("LF_OUT", &dir)
        .env("PYTHONUNBUFFERED", "1")
        .env("PYTHONIOENCODING", "utf-8")
        .env("PYTHONUTF8", "1")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(false);
    if !run.gpu {
        cmd.env("CUDA_VISIBLE_DEVICES", "-1");
    }
    if let Some(path) = path_with_python(&st) {
        cmd.env("PATH", path);
    }

    compute::append_log(
        &app,
        &st,
        &run.id,
        &format!(
            "[labforge] run {} starting: {}\n[labforge] cwd: {}{}\n",
            run.id,
            run.command,
            cwd.display(),
            if run.gpu { "" } else { "  (GPU hidden: CUDA_VISIBLE_DEVICES=-1)" }
        ),
    );

    let mut child = cmd.spawn().context("could not start cmd.exe for this run")?;
    let pid = child.id().unwrap_or(0);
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
    if let Err(e) = compute::update_run(&app, &st, &run.id, RunPatch {
        status: Some("running".into()),
        handle: Some(serde_json::json!({ "pid": pid })),
        started_at: Some(started_at),
        ..Default::default()
    }) {
        compute::append_log(&app, &st, &run.id, &format!("[labforge] could not record the run as running: {e:#}\n"));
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
    let stop_batcher = CancellationToken::new();
    let batcher = tauri::async_runtime::spawn(batch_logs(app.clone(), st.clone(), run.id.clone(), rx, stop_batcher.clone()));

    let run_id = run.id.clone();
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
        let _ = compute::update_run(&app, &st, &run_id, RunPatch {
            status: Some(final_status(code, cancelled).into()),
            exit_code: Some(code),
            ended_at: Some(ended_at),
            ..Default::default()
        });
        st.run_watchers.lock().unwrap().remove(&run_id);
    });
    Ok(())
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
        note: Some(run.note.clone().filter(|n| !n.is_empty()).unwrap_or_else(|| "cancelled by user".into())),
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
            compute::append_log(&app, &st, &run.id, "\n[labforge] LabForge was closed while this run was active\n");
            let _ = compute::update_run(&app, &st, &run.id, RunPatch {
                status: Some("lost".into()),
                note: Some("LabForge was closed while this run was active".into()),
                ..Default::default()
            });
        }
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

#[cfg(windows)]
fn shell_command(command: &str) -> tokio::process::Command {
    let comspec = std::env::var_os("ComSpec").map(PathBuf::from).unwrap_or_else(|| PathBuf::from("cmd.exe"));
    let mut c = proc::command(comspec);
    // /s: cmd strips the outer quotes and runs the rest verbatim.
    c.raw_arg(format!("/d /s /c \"{command}\""));
    c
}

#[cfg(not(windows))]
fn shell_command(command: &str) -> tokio::process::Command {
    let mut c = proc::command("sh");
    c.arg("-c").arg(command);
    c
}

/// PATH with the configured interpreter's folder (and its Scripts) in front.
fn path_with_python(st: &SharedState) -> Option<std::ffi::OsString> {
    let py = system::python_setting(st)?;
    let dir = py.parent()?.to_path_buf();
    let mut dirs = vec![dir.clone(), dir.join("Scripts")];
    dirs.extend(std::env::split_paths(&std::env::var_os("PATH").unwrap_or_default()));
    std::env::join_paths(dirs).ok()
}

/// Write a file atomically (tmp + rename).
fn write_atomic(path: &Path, text: &str) -> anyhow::Result<()> {
    let tmp = path.with_extension("tmp");
    std::fs::write(&tmp, text).with_context(|| format!("could not write {}", tmp.display()))?;
    std::fs::rename(&tmp, path).with_context(|| format!("could not write {}", path.display()))?;
    Ok(())
}

async fn pump<R: tokio::io::AsyncRead + Unpin>(mut r: R, idx: usize, tx: mpsc::UnboundedSender<(usize, Vec<u8>)>) {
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
    fn utf8_split_is_kept() {
        let mut b = "héllo".as_bytes().to_vec();
        let full = b.clone();
        b.truncate(2); // "h" + first byte of "é"
        assert_eq!(take_utf8(&mut b), "h");
        assert_eq!(b, vec![full[1]]);
    }

    #[test]
    fn statuses() {
        assert_eq!(final_status(0, false), "succeeded");
        assert_eq!(final_status(2, false), "failed");
        assert_eq!(final_status(0, true), "cancelled");
    }
}
