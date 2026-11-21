//! kaggle compute backend. See compute/mod.rs for the backend contract.
//!
//! A run becomes a private Kaggle script kernel `<user>/lf-<run id>`: the shared
//! runner (assets/lf_runner.py) plus an entry point that unpacks the project
//! snapshot, which is embedded in the script as base64. Kaggle has no live log
//! API for script kernels, so the watcher polls `kernels status` and downloads
//! `kernels output` once the notebook finishes.
//!
//! Files: `<run_dir>/kaggle/{snapshot.zip, push/, cfg/, output/}`. The CLI always
//! gets credentials through the environment with `KAGGLE_CONFIG_DIR` pointing at
//! `kaggle/cfg`, so the user's `~/.kaggle` is never touched.
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use anyhow::{anyhow, bail, Context};
use base64::Engine;
use tauri::AppHandle;
use tokio_util::sync::CancellationToken;

use crate::compute::{self, Run, RunPatch};
use crate::db::Project;
use crate::kaggle_auth;
use crate::proc;
use crate::state::SharedState;

const MAX_SNAPSHOT: u64 = 20 * 1024 * 1024;
const POLL_EVERY: Duration = Duration::from_secs(45);
const MAX_BACKOFF: Duration = Duration::from_secs(10 * 60);
const PUSH_TIMEOUT: Duration = Duration::from_secs(15 * 60);
const STATUS_TIMEOUT: Duration = Duration::from_secs(90);
const OUTPUT_TIMEOUT: Duration = Duration::from_secs(15 * 60);
const QUEUED_NOTE: &str = "Queued on Kaggle — logs arrive when the notebook finishes";
const RUNNING_NOTE: &str = "Running on Kaggle — logs arrive when the notebook finishes";
const STATUS_FAIL_NOTE: &str = "Kaggle status check is failing";

pub async fn launch(app: AppHandle, st: SharedState, run: Run, project: Project) -> anyhow::Result<()> {
    if !compute::valid_run_id(&run.id) {
        bail!("invalid run id {}", run.id);
    }
    let (user, key) = kaggle_auth::credentials(&st).ok_or_else(|| anyhow!("Add your Kaggle API token in Settings → Compute"))?;
    let cli = kaggle_auth::kaggle_cli_async(&st)
        .await
        .ok_or_else(|| anyhow!("Install the Kaggle CLI in Settings → Compute"))?;

    let kdir = compute::run_dir(&st, &run.id).join("kaggle");
    std::fs::create_dir_all(&kdir).with_context(|| format!("could not create {}", kdir.display()))?;
    let snap = kdir.join("snapshot.zip");

    compute::append_log(&app, &st, &run.id, &format!("[labforge] packing {} for Kaggle\n", project.path));
    let (proj_dir, snap2) = (PathBuf::from(&project.path), snap.clone());
    let (files, _) = tokio::task::spawn_blocking(move || compute::make_snapshot(&proj_dir, &snap2))
        .await
        .map_err(|e| anyhow!("snapshot task failed: {e}"))??;
    let zipped = std::fs::metadata(&snap).map(|m| m.len()).unwrap_or(0);
    if zipped > MAX_SNAPSHOT {
        bail!(
            "the project snapshot is {:.1} MB compressed; Kaggle runs embed the code in the notebook and allow at most 20 MB. \
             Move datasets and checkpoints out of the project folder (dataset snapshots are planned for v0.3)",
            zipped as f64 / 1_048_576.0
        );
    }
    compute::append_log(
        &app,
        &st,
        &run.id,
        &format!("[labforge] snapshot: {files} files, {:.1} MB compressed\n", zipped as f64 / 1_048_576.0),
    );

    let slug = slug_for(&run.id);
    let push_dir = kdir.join("push");
    let _ = std::fs::remove_dir_all(&push_dir);
    std::fs::create_dir_all(&push_dir)?;
    let code_file = format!("{slug}.py");
    let snapshot_bytes = std::fs::read(&snap).context("could not read the snapshot")?;
    std::fs::write(push_dir.join(&code_file), build_script(&snapshot_bytes, &run.command, &run.id))
        .context("could not write the Kaggle script")?;
    drop(snapshot_bytes);
    let meta = serde_json::json!({
        "id": format!("{user}/{slug}"),
        "title": slug,
        "code_file": code_file,
        "language": "python",
        "kernel_type": "script",
        "is_private": true,
        "enable_gpu": run.gpu,
        "enable_internet": true,
        "dataset_sources": [],
        "competition_sources": [],
        "kernel_sources": [],
    });
    std::fs::write(push_dir.join("kernel-metadata.json"), serde_json::to_string_pretty(&meta)?)?;

    let env = cli_env(&st, &run.id, &user, &key)?;
    compute::append_log(
        &app,
        &st,
        &run.id,
        &format!("[labforge] pushing {user}/{slug} to Kaggle (GPU {})\n", if run.gpu { "on" } else { "off" }),
    );
    let push_arg = push_dir.display().to_string();
    let out = run_cli(&cli, &["kernels", "push", "-p", &push_arg], &env, PUSH_TIMEOUT).await?;
    let text = out.text.trim().to_string();
    if !text.is_empty() {
        compute::append_log(&app, &st, &run.id, &format!("{text}\n"));
    }
    let lower = text.to_lowercase();
    if !out.ok || (lower.contains("error") && !lower.contains("successfully")) {
        if lower.contains("401") || lower.contains("403") || lower.contains("unauthorized") {
            bail!("Kaggle rejected the stored credentials — create a new API token at kaggle.com/settings and save it in Settings → Compute.\n{text}");
        }
        bail!("Kaggle push failed:\n{}", if text.is_empty() { "(no output from the Kaggle CLI)" } else { &text });
    }
    // The script is a large duplicate of snapshot.zip; it is no longer needed.
    let _ = std::fs::remove_file(push_dir.join(&code_file));

    let updated = compute::update_run(&app, &st, &run.id, RunPatch {
        status: Some("queued".into()),
        external_url: Some(format!("https://www.kaggle.com/code/{user}/{slug}")),
        handle: Some(serde_json::json!({ "user": user, "slug": slug })),
        note: Some(QUEUED_NOTE.into()),
        ..Default::default()
    })?;
    spawn_watcher(app, st, updated, POLL_EVERY);
    Ok(())
}

pub async fn cancel(app: AppHandle, st: SharedState, run: Run) -> anyhow::Result<()> {
    let _ = (app, st, run);
    bail!("Kaggle has no API to stop a running notebook. Stop it from the notebook page on kaggle.com; LabForge will pick up the new status.")
}

pub fn watch(app: AppHandle, st: SharedState, run: Run) {
    if run.is_terminal() {
        return;
    }
    if handle_ref(&run).is_none() {
        // Closed before the push finished: we never learned whether Kaggle got it.
        let _ = compute::update_run(&app, &st, &run.id, RunPatch {
            status: Some("lost".into()),
            note: Some(format!(
                "LabForge was closed while this run was being pushed to Kaggle. Check kaggle.com/code for a notebook named {}.",
                slug_for(&run.id)
            )),
            ..Default::default()
        });
        return;
    }
    spawn_watcher(app, st, run, Duration::ZERO);
}

// ---------- watcher ----------

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum KState {
    Queued,
    Running,
    Complete,
    Error,
    Cancelled,
}

impl KState {
    fn is_terminal(self) -> bool {
        matches!(self, KState::Complete | KState::Error | KState::Cancelled)
    }
}

fn spawn_watcher(app: AppHandle, st: SharedState, run: Run, first_delay: Duration) {
    let tok = compute::watcher_token(&st, &run.id);
    tauri::async_runtime::spawn(async move {
        poll_loop(&app, &st, &run.id, first_delay, &tok).await;
        if !tok.is_cancelled() {
            st.run_watchers.lock().unwrap().remove(&run.id);
        }
    });
}

async fn poll_loop(app: &AppHandle, st: &SharedState, run_id: &str, first_delay: Duration, tok: &CancellationToken) {
    let mut delay = first_delay;
    let mut failures: u32 = 0;
    loop {
        tokio::select! {
            _ = tok.cancelled() => return,
            _ = tokio::time::sleep(delay) => {}
        }
        let run = match compute::get_run(st, run_id) {
            Ok(r) if !r.is_terminal() => r,
            _ => return,
        };
        match poll_once(app, st, &run).await {
            Ok(Some((state, failure))) => {
                report_recovered(app, st, &run, failures);
                finalize(app, st, &run, state, failure, tok).await;
                if !tok.is_cancelled() {
                    super::quota::refresh_in_background(st);
                }
                return;
            }
            Ok(None) => {
                report_recovered(app, st, &run, failures);
                failures = 0;
                delay = POLL_EVERY;
            }
            Err(e) => {
                failures += 1;
                delay = (POLL_EVERY * 2u32.saturating_pow(failures.min(5))).min(MAX_BACKOFF);
                if failures == ATTENTION_AFTER {
                    report_attention(app, st, &run, &redact_secrets(st, &format!("{e:#}")), failures);
                }
            }
        }
    }
}

/// Consecutive failed status checks before the chat is told (one notice per outage).
const ATTENTION_AFTER: u32 = 3;

/// Outage bookkeeping lives in the run handle so it survives an app restart:
/// `outages` counts outages reported so far, `attentionOpen` is set until recovery.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
struct OutageState {
    outages: u64,
    open: bool,
}

fn outage_state(run: &Run) -> OutageState {
    OutageState {
        outages: run.handle.get("outages").and_then(|v| v.as_u64()).unwrap_or(0),
        open: run.handle.get("attentionOpen").and_then(|v| v.as_bool()).unwrap_or(false),
    }
}

fn with_outage(handle: &serde_json::Value, o: OutageState) -> serde_json::Value {
    let mut h = handle.as_object().cloned().unwrap_or_default();
    h.insert("outages".into(), serde_json::json!(o.outages));
    h.insert("attentionOpen".into(), serde_json::json!(o.open));
    serde_json::Value::Object(h)
}

fn outage_payload(run: &Run, kind: &str, outage_n: u64, error: Option<&str>, failures: u32) -> serde_json::Value {
    let message = if kind == "attention" {
        format!(
            "LabForge has failed to check this Kaggle run {failures} times in a row and keeps retrying with backoff (up to every {} min). \
             The notebook itself may still be running on Kaggle.",
            MAX_BACKOFF.as_secs() / 60
        )
    } else {
        "LabForge can check this Kaggle run again; tracking continues normally.".to_string()
    };
    serde_json::json!({
        "runId": run.id,
        "backend": run.backend,
        "command": run.command,
        "status": run.status,
        "externalUrl": run.external_url,
        "outage": outage_n,
        "consecutiveFailures": failures,
        "error": error,
        "message": message,
    })
}

fn report_attention(app: &AppHandle, st: &SharedState, run: &Run, error: &str, failures: u32) {
    let prev = outage_state(run);
    // After a restart mid-outage the open outage is reused rather than counted again.
    let o = if prev.open { prev } else { OutageState { outages: prev.outages + 1, open: true } };
    let _ = compute::update_run(app, st, &run.id, RunPatch {
        note: Some(format!("{STATUS_FAIL_NOTE} ({error}); retrying every few minutes")),
        handle: Some(with_outage(&run.handle, o)),
        ..Default::default()
    });
    if let Some(chat_id) = &run.chat_id {
        let payload = outage_payload(run, "attention", o.outages, Some(error), failures);
        let _ = compute::add_notice(app, st, chat_id, Some(&run.id), "attention", payload, &format!("attention:{}:{}", run.id, o.outages));
    }
}

/// Called after a successful status check; reports the end of an open outage once.
fn report_recovered(app: &AppHandle, st: &SharedState, run: &Run, failures: u32) {
    // Re-read: report_attention may have changed the handle since `run` was loaded.
    let run = compute::get_run(st, &run.id).unwrap_or_else(|_| run.clone());
    let o = outage_state(&run);
    if !o.open {
        return;
    }
    let _ = compute::update_run(app, st, &run.id, RunPatch {
        handle: Some(with_outage(&run.handle, OutageState { open: false, ..o })),
        ..Default::default()
    });
    if let Some(chat_id) = &run.chat_id {
        let payload = outage_payload(&run, "recovered", o.outages, None, failures);
        let _ = compute::add_notice(app, st, chat_id, Some(&run.id), "recovered", payload, &format!("recovered:{}:{}", run.id, o.outages));
    }
}

/// Strip the stored Kaggle key and any access token from text shown to the agent.
fn redact_secrets(st: &SharedState, text: &str) -> String {
    let mut s = text.to_string();
    if let Some((_, key)) = kaggle_auth::credentials(st) {
        if key.len() >= 4 {
            s = s.replace(&key, "***");
        }
    }
    if let Ok(re) = regex::Regex::new(r"KGAT_[A-Za-z0-9_\-]+") {
        s = re.replace_all(&s, "KGAT_***").into_owned();
    }
    s.chars().take(600).collect()
}

/// One status check. Ok(Some) when Kaggle reports a terminal state.
async fn poll_once(app: &AppHandle, st: &SharedState, run: &Run) -> anyhow::Result<Option<(KState, Option<String>)>> {
    let (user, slug) = handle_ref(run).ok_or_else(|| anyhow!("run has no Kaggle handle"))?;
    let (cred_user, key) = kaggle_auth::credentials(st)
        .ok_or_else(|| anyhow!("Kaggle credentials are missing; add them in Settings → Compute to keep tracking this run"))?;
    let cli = kaggle_auth::kaggle_cli_async(st)
        .await
        .ok_or_else(|| anyhow!("the Kaggle CLI is not installed; install it in Settings → Compute"))?;
    let env = cli_env(st, &run.id, &cred_user, &key)?;
    let kref = format!("{user}/{slug}");
    let out = run_cli(&cli, &["kernels", "status", &kref], &env, STATUS_TIMEOUT).await?;
    if !out.ok {
        bail!("{}", last_line(&out.text));
    }
    let state = parse_status(&out.text, &kref).ok_or_else(|| anyhow!("unrecognized Kaggle status: {}", last_line(&out.text)))?;
    if state.is_terminal() {
        return Ok(Some((state, failure_message(&out.text))));
    }
    let status = if state == KState::Running { "running" } else { "queued" };
    let note = if state == KState::Running { RUNNING_NOTE } else { QUEUED_NOTE };
    let current = run.note.as_deref().unwrap_or("");
    let note_is_ours = current.is_empty() || current == QUEUED_NOTE || current == RUNNING_NOTE || current.starts_with(STATUS_FAIL_NOTE);
    if run.status != status || (note_is_ours && current != note) {
        compute::update_run(app, st, &run.id, RunPatch {
            status: Some(status.into()),
            note: note_is_ours.then(|| note.to_string()),
            ..Default::default()
        })?;
    }
    Ok(None)
}

async fn finalize(app: &AppHandle, st: &SharedState, run: &Run, state: KState, failure: Option<String>, tok: &CancellationToken) {
    let Some((user, slug)) = handle_ref(run) else { return };
    let kdir = compute::run_dir(st, &run.id).join("kaggle");
    let out_dir = kdir.join("output");
    let _ = std::fs::create_dir_all(&out_dir);

    let mut download_err: Option<String> = None;
    for attempt in 0..3u32 {
        if attempt > 0 {
            tokio::select! {
                _ = tok.cancelled() => return,
                _ = tokio::time::sleep(Duration::from_secs(20 * attempt as u64)) => {}
            }
        }
        match download_output(st, run, &user, &slug, &out_dir).await {
            Ok(()) => {
                download_err = None;
                break;
            }
            Err(e) => download_err = Some(format!("{e:#}")),
        }
    }
    if tok.is_cancelled() || compute::get_run(st, &run.id).map(|r| r.is_terminal()).unwrap_or(true) {
        return;
    }

    let lf_out = out_dir.join("lf_out");
    let receipt = std::fs::read_to_string(lf_out.join("exit.json"))
        .ok()
        .and_then(|s| serde_json::from_str::<serde_json::Value>(&s).ok());
    import_logs(app, st, run, &out_dir, &slug, receipt.is_some(), &kdir);

    let exit_code = receipt.as_ref().and_then(|r| r.get("exit_code")).and_then(|c| c.as_i64());
    let runner_cancelled = receipt.as_ref().and_then(|r| r.get("cancelled")).and_then(|c| c.as_bool()).unwrap_or(false);

    let (status, note) = if state == KState::Cancelled || runner_cancelled {
        ("cancelled", "Cancelled on Kaggle".to_string())
    } else if state == KState::Complete && exit_code == Some(0) {
        ("succeeded", "Finished on Kaggle".to_string())
    } else if let Some(e) = &download_err {
        ("failed", format!("Kaggle finished but its output could not be downloaded ({e}); see the notebook page for logs"))
    } else if state == KState::Error {
        match failure {
            Some(m) => ("failed", format!("Kaggle reported an error: {m}")),
            None => ("failed", "Kaggle reported an error; see the log or the notebook page".to_string()),
        }
    } else if let Some(c) = exit_code {
        ("failed", format!("The command exited with code {c} on Kaggle"))
    } else {
        ("failed", "The notebook finished without an exit receipt; the runner did not complete — see the log".to_string())
    };
    if let Some(e) = &download_err {
        compute::append_log(app, st, &run.id, &format!("\n[labforge] could not download Kaggle output: {e}\n"));
    }
    // Kaggle never reports "running" to us (queued → complete), so take the real
    // on-Kaggle start/end from the runner's receipts; queue time is excluded.
    let started_receipt = std::fs::read_to_string(lf_out.join("started"))
        .ok()
        .and_then(|s| serde_json::from_str::<serde_json::Value>(&s).ok());
    let (started_at, ended_at) = receipt_times(started_receipt.as_ref(), receipt.as_ref());
    let _ = compute::update_run(app, st, &run.id, RunPatch {
        status: Some(status.into()),
        exit_code,
        note: Some(note),
        started_at,
        ended_at,
        ..Default::default()
    });
}

/// Runner receipt times (epoch seconds, float) → epoch ms. Each is kept only if
/// plausible; an end before the start drops the end.
fn receipt_times(started: Option<&serde_json::Value>, exit: Option<&serde_json::Value>) -> (Option<i64>, Option<i64>) {
    let ms = |v: Option<&serde_json::Value>, k: &str| {
        v.and_then(|r| r.get(k)).and_then(|t| t.as_f64()).filter(|t| t.is_finite() && *t > 1.0e9).map(|t| (t * 1000.0).round() as i64)
    };
    let s = ms(started, "started_at");
    let e = ms(exit, "ended_at").filter(|e| s.map_or(true, |s| *e >= s));
    (s, e)
}

#[cfg(test)]
mod receipt_tests {
    use super::receipt_times;
    use serde_json::json;

    #[test]
    fn reads_real_kaggle_receipts() {
        let s = json!({"started_at": 1795238396.9914138, "run_id": "run_x"});
        let e = json!({"exit_code": 0, "ended_at": 1795238433.21464, "cancelled": false});
        let (a, b) = receipt_times(Some(&s), Some(&e));
        assert_eq!((b.unwrap() - a.unwrap()) / 1000, 36);
    }

    #[test]
    fn rejects_missing_or_backwards_times() {
        assert_eq!(receipt_times(None, None), (None, None));
        let s = json!({"started_at": 2000000000.0});
        let e = json!({"ended_at": 1900000000.0});
        assert_eq!(receipt_times(Some(&s), Some(&e)), (Some(2000000000000), None));
        assert_eq!(receipt_times(Some(&json!({"started_at": "x"})), None), (None, None));
    }
}

async fn download_output(st: &SharedState, run: &Run, user: &str, slug: &str, out_dir: &Path) -> anyhow::Result<()> {
    let (cred_user, key) = kaggle_auth::credentials(st).ok_or_else(|| anyhow!("Kaggle credentials are missing"))?;
    let cli = kaggle_auth::kaggle_cli_async(st).await.ok_or_else(|| anyhow!("the Kaggle CLI is not installed"))?;
    let env = cli_env(st, &run.id, &cred_user, &key)?;
    let kref = format!("{user}/{slug}");
    let path = out_dir.display().to_string();
    let mut out = run_cli(&cli, &["kernels", "output", &kref, "-p", &path, "-o"], &env, OUTPUT_TIMEOUT).await?;
    if !out.ok && out.text.contains("unrecognized arguments") {
        out = run_cli(&cli, &["kernels", "output", &kref, "-p", &path], &env, OUTPUT_TIMEOUT).await?;
    }
    if !out.ok {
        bail!("{}", last_line(&out.text));
    }
    Ok(())
}

/// Append the remote log once (guarded by a marker file).
fn import_logs(app: &AppHandle, st: &SharedState, run: &Run, out_dir: &Path, slug: &str, has_receipt: bool, kdir: &Path) {
    let marker = kdir.join("logs_imported");
    if marker.exists() {
        return;
    }
    let runner_log = std::fs::read(out_dir.join("lf_out").join("run.log")).ok();
    let kernel_log = find_kernel_log(out_dir, slug).and_then(|p| std::fs::read_to_string(p).ok()).map(|t| parse_kernel_log(&t));
    if let Some(bytes) = &runner_log {
        compute::append_log(app, st, &run.id, "\n[labforge] ---- Kaggle run log ----\n");
        compute::append_log(app, st, &run.id, &String::from_utf8_lossy(bytes));
    }
    // The notebook's own log shows failures that happened before/around the runner.
    if runner_log.is_none() || !has_receipt {
        if let Some(text) = kernel_log.filter(|t| !t.trim().is_empty()) {
            compute::append_log(app, st, &run.id, "\n[labforge] ---- Kaggle notebook log ----\n");
            compute::append_log(app, st, &run.id, &text);
            if !text.ends_with('\n') {
                compute::append_log(app, st, &run.id, "\n");
            }
        }
    }
    let _ = std::fs::write(marker, "");
}

fn find_kernel_log(out_dir: &Path, slug: &str) -> Option<PathBuf> {
    let direct = out_dir.join(format!("{slug}.log"));
    if direct.is_file() {
        return Some(direct);
    }
    std::fs::read_dir(out_dir)
        .ok()?
        .flatten()
        .map(|e| e.path())
        .find(|p| p.is_file() && p.extension().map(|e| e.eq_ignore_ascii_case("log")).unwrap_or(false))
}

/// Kaggle's `<slug>.log` is a JSON array of {stream_name, time, data}.
fn parse_kernel_log(text: &str) -> String {
    match serde_json::from_str::<Vec<serde_json::Value>>(text.trim()) {
        Ok(items) => items.iter().filter_map(|i| i.get("data").and_then(|d| d.as_str())).collect(),
        Err(_) => text.to_string(),
    }
}

// ---------- helpers ----------

pub(crate) fn slug_for(run_id: &str) -> String {
    format!("lf-{}", run_id.to_lowercase().replace('_', "-"))
}

fn handle_ref(run: &Run) -> Option<(String, String)> {
    let user = run.handle.get("user")?.as_str()?.to_string();
    let slug = run.handle.get("slug")?.as_str()?.to_string();
    (!user.is_empty() && !slug.is_empty()).then_some((user, slug))
}

fn cli_env(st: &SharedState, run_id: &str, user: &str, key: &str) -> anyhow::Result<Vec<(String, String)>> {
    let cfg = compute::run_dir(st, run_id).join("kaggle").join("cfg");
    std::fs::create_dir_all(&cfg).with_context(|| format!("could not create {}", cfg.display()))?;
    Ok(kaggle_auth::cli_env(user, key, &cfg))
}

/// The runner without its `__main__` block (which expects LF_* env vars).
fn runner_library() -> &'static str {
    let py = compute::RUNNER_PY;
    match py.find("\nif __name__ == \"__main__\":") {
        Some(i) => &py[..=i],
        None => py,
    }
}

fn build_script(snapshot: &[u8], command: &str, run_id: &str) -> String {
    let b64 = base64::engine::general_purpose::STANDARD.encode(snapshot);
    let mut s = String::with_capacity(b64.len() + b64.len() / 100 + 8 * 1024);
    s.push_str(runner_library());
    s.push_str("\n\n# ---------------- LabForge Kaggle entry point ----------------\n");
    s.push_str("import base64 as _lf_b64\nimport tempfile as _lf_tempfile\n\n");
    s.push_str("_LF_SNAPSHOT_B64 = \"\"\"\n");
    for chunk in b64.as_bytes().chunks(100) {
        // base64 output is ASCII, so every chunk is valid UTF-8.
        s.push_str(std::str::from_utf8(chunk).unwrap_or_default());
        s.push('\n');
    }
    s.push_str("\"\"\"\n\n");
    let command_json = serde_json::to_string(command).unwrap_or_else(|_| "\"\"".into());
    s.push_str(&format!(
        r#"
def _lf_main():
    os.makedirs("/kaggle/working", exist_ok=True)
    snap = "/kaggle/working/snapshot.zip"
    with open(snap, "wb") as f:
        f.write(_lf_b64.b64decode(_LF_SNAPSHOT_B64))
    workdir = "/kaggle/tmp/lf"
    try:
        os.makedirs(workdir, exist_ok=True)
    except OSError:
        workdir = os.path.join(_lf_tempfile.gettempdir(), "lf")
    try:
        lf_run(snap, "/kaggle/working/lf_out", {command_json}, '{run_id}', workdir)
    finally:
        try:
            os.remove(snap)
        except OSError:
            pass


_lf_main()
"#
    ));
    s
}

fn parse_status(text: &str, kref: &str) -> Option<KState> {
    // `<user>/<slug> has status "KernelWorkerStatus.COMPLETE"`; ignore the ref itself.
    let line = text.lines().find(|l| l.contains("has status")).unwrap_or(text);
    let s = match line.find("has status") {
        Some(i) => line[i + "has status".len()..].to_lowercase(),
        None => line.replace(kref, "").to_lowercase(),
    };
    if s.contains("cancel") {
        Some(KState::Cancelled)
    } else if s.contains("error") || s.contains("fail") {
        Some(KState::Error)
    } else if s.contains("complete") {
        Some(KState::Complete)
    } else if s.contains("running") {
        Some(KState::Running)
    } else if s.contains("queued") || s.contains("pending") || s.contains("new") {
        Some(KState::Queued)
    } else {
        None
    }
}

fn failure_message(text: &str) -> Option<String> {
    let line = text.lines().find(|l| l.trim_start().starts_with("Failure message:"))?;
    let m = line.trim_start()["Failure message:".len()..].trim().trim_matches('"').trim().to_string();
    (!m.is_empty()).then_some(m)
}

fn last_line(text: &str) -> String {
    let l = text.lines().map(str::trim).filter(|l| !l.is_empty()).last().unwrap_or("no output from the Kaggle CLI");
    l.chars().take(400).collect()
}

pub(crate) struct CliOutput {
    pub ok: bool,
    pub text: String,
}

/// Run the Kaggle CLI with a timeout; the whole process tree is killed on timeout.
pub(crate) async fn run_cli(cli: &proc::Launch, args: &[&str], env: &[(String, String)], timeout: Duration) -> anyhow::Result<CliOutput> {
    let mut c = proc::command_for(cli);
    // Credentials come only from `env`; an inherited token would override them.
    c.env_remove("KAGGLE_API_TOKEN");
    c.args(args)
        .envs(env.iter().map(|(k, v)| (k.as_str(), v.as_str())))
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    let child = c.spawn().context("could not start the Kaggle CLI")?;
    let pid = child.id();
    match tokio::time::timeout(timeout, child.wait_with_output()).await {
        Ok(res) => {
            let out = res.context("the Kaggle CLI failed")?;
            let stdout = String::from_utf8_lossy(&out.stdout);
            let stderr = String::from_utf8_lossy(&out.stderr);
            let text = if stderr.trim().is_empty() {
                stdout.into_owned()
            } else {
                format!("{}\n{}", stdout.trim_end(), stderr.trim_end())
            };
            Ok(CliOutput { ok: out.status.success(), text })
        }
        Err(_) => {
            if let Some(pid) = pid {
                let _ = tokio::task::spawn_blocking(move || proc::kill_tree(pid)).await;
            }
            bail!("the Kaggle CLI did not finish within {} s (kaggle {})", timeout.as_secs(), args.join(" "))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn slug() {
        assert_eq!(slug_for("run_AbC123def456"), "lf-run-abc123def456");
    }

    #[test]
    fn statuses() {
        let k = "someuser/lf-run-abc";
        assert_eq!(parse_status("someuser/lf-run-abc has status \"KernelWorkerStatus.COMPLETE\"", k), Some(KState::Complete));
        assert_eq!(parse_status("x has status \"running\"", k), Some(KState::Running));
        assert_eq!(parse_status("x has status \"KernelWorkerStatus.QUEUED\"", k), Some(KState::Queued));
        assert_eq!(parse_status("x has status \"KernelWorkerStatus.CANCEL_ACKNOWLEDGED\"", k), Some(KState::Cancelled));
        let t = "x has status \"KernelWorkerStatus.ERROR\"\nFailure message: \"boom\"";
        assert_eq!(parse_status(t, k), Some(KState::Error));
        assert_eq!(failure_message(t).as_deref(), Some("boom"));
    }

    #[test]
    fn script_strips_main_block() {
        let s = build_script(b"PK", "python train.py && echo \"ok\"", "run_abc");
        assert!(!s.contains("os.environ[\"LF_SNAPSHOT\"]"));
        assert!(s.contains("lf_run(snap, \"/kaggle/working/lf_out\", \"python train.py && echo \\\"ok\\\"\", 'run_abc', workdir)"));
    }

    #[test]
    fn kernel_log() {
        let t = r#"[{"stream_name":"stdout","time":1.0,"data":"a\n"},{"stream_name":"stderr","time":2.0,"data":"b\n"}]"#;
        assert_eq!(parse_kernel_log(t), "a\nb\n");
    }
}
