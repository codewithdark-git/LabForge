//! Core Tauri commands: settings, projects, chats, turns, runs.
//! Convention: every command returns Result<T, String>; errors are user-facing text.
use serde::Deserialize;
use tauri::{AppHandle, State};

use crate::compute::{self, LaunchInput, MetricPoint, Run};
use crate::db::{self, Chat, Message, Project};
use crate::state::SharedState;

pub type CmdResult<T> = Result<T, String>;

pub fn err(e: impl std::fmt::Display) -> String {
    e.to_string()
}

// ---------- settings ----------

#[tauri::command]
pub fn get_settings(state: State<'_, SharedState>) -> CmdResult<serde_json::Map<String, serde_json::Value>> {
    db::all_settings(&state).map_err(err)
}

#[tauri::command]
pub fn set_setting(state: State<'_, SharedState>, key: String, value: serde_json::Value) -> CmdResult<()> {
    if key == "hf.private" {
        crate::agents::builtin::HUB_PRIVATE.store(value.as_bool().unwrap_or(true), std::sync::atomic::Ordering::Relaxed);
    }
    db::set_setting(&state, &key, &value).map_err(err)
}

// ---------- projects ----------

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectInput {
    pub id: Option<String>,
    pub name: String,
    pub path: String,
    pub run_command: Option<String>,
    pub default_backend: Option<String>,
    /// Omitted = keep the existing project's settings.
    pub settings: Option<db::ProjectSettings>,
}

#[tauri::command]
pub fn list_projects(state: State<'_, SharedState>) -> CmdResult<Vec<Project>> {
    db::list_projects(&state).map_err(err)
}

#[tauri::command]
pub fn save_project(state: State<'_, SharedState>, input: ProjectInput) -> CmdResult<Project> {
    if input.name.trim().is_empty() {
        return Err("Project name is required".into());
    }
    let path = std::path::PathBuf::from(input.path.trim());
    if !path.is_absolute() {
        return Err("Choose an absolute folder path".into());
    }
    std::fs::create_dir_all(&path).map_err(|e| format!("Cannot create folder: {e}"))?;
    let existing = input.id.as_deref().and_then(|id| db::get_project(&state, id).ok());
    let p = Project {
        id: existing.as_ref().map(|p| p.id.clone()).unwrap_or_else(|| db::new_id("prj")),
        name: input.name.trim().to_string(),
        path: path.to_string_lossy().into_owned(),
        run_command: input.run_command.unwrap_or_default(),
        default_backend: input.default_backend.unwrap_or_else(|| "local".into()),
        settings: input
            .settings
            .map(normalize_project_settings)
            .or_else(|| existing.as_ref().map(|p| p.settings.clone()))
            .unwrap_or_default(),
        created_at: existing.map(|p| p.created_at).unwrap_or_else(db::now_ms),
    };
    db::upsert_project(&state, &p).map_err(err)?;
    Ok(p)
}

/// Permission modes for the built-in agent. "ask" is shown as "Manual".
pub const PERMISSION_MODES: &[&str] = &["ask", "auto", "yolo", "plan"];

/// Map legacy/alias permission values onto ask | auto | yolo | plan. The old "autoresearch"
/// mode is now Auto plus the AutoResearch switch (see [`is_legacy_autoresearch`]).
pub fn normalize_permission(m: &str) -> String {
    match m.trim().to_ascii_lowercase().as_str() {
        "auto" => "auto".into(),
        "yolo" | "full" | "bypass" => "yolo".into(),
        "plan" => "plan".into(),
        m if is_legacy_autoresearch(m) => "auto".into(),
        _ => "ask".into(),
    }
}

/// The pre-v0.5 AutoResearch permission mode (and its aliases).
pub fn is_legacy_autoresearch(m: &str) -> bool {
    matches!(m.trim().to_ascii_lowercase().as_str(), "autoresearch" | "auto-research" | "research")
}

fn normalize_project_settings(mut s: db::ProjectSettings) -> db::ProjectSettings {
    if s.default_permission.as_deref().is_some_and(is_legacy_autoresearch) {
        s.default_autoresearch = true;
    }
    s.default_permission = s.default_permission.map(|m| normalize_permission(&m));
    s.default_provider_id = s.default_provider_id.filter(|v| !v.trim().is_empty());
    s.default_model = s.default_model.filter(|v| !v.trim().is_empty());
    s.kaggle_accelerator = s.kaggle_accelerator.filter(|v| !v.trim().is_empty());
    s.default_effort = s.default_effort.map(|e| normalize_effort(&e));
    s.hf_repo = s.hf_repo.map(|r| r.trim().to_string()).filter(|r| !r.is_empty());
    if let Some(g) = s.goal.as_mut() {
        g.metric = g.metric.trim().to_string();
        g.direction = if g.direction.trim().eq_ignore_ascii_case("min") { "min".into() } else { "max".into() };
    }
    if s.goal.as_ref().is_some_and(|g| g.metric.is_empty()) {
        s.goal = None;
    }
    s
}

#[tauri::command]
pub fn delete_project(state: State<'_, SharedState>, id: String) -> CmdResult<()> {
    db::delete_project(&state, &id).map_err(err)
}

// ---------- chats ----------

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatInput {
    pub id: Option<String>,
    pub project_id: String,
    pub agent: String,
    pub provider_id: Option<String>,
    pub model: Option<String>,
    pub title: Option<String>,
    pub permission_mode: Option<String>,
    pub effort: Option<String>,
    pub autoresearch: Option<bool>,
}

/// Effort levels; anything else becomes "medium".
pub fn normalize_effort(e: &str) -> String {
    match e.trim().to_ascii_lowercase().as_str() {
        x @ ("low" | "medium" | "high" | "xhigh" | "ultra") => x.to_string(),
        "ultracode" | "ultra-code" | "max" => "ultra".into(),
        _ => "medium".into(),
    }
}

#[tauri::command]
pub fn list_chats(state: State<'_, SharedState>, project_id: String) -> CmdResult<Vec<Chat>> {
    db::list_chats(&state, &project_id).map_err(err)
}

#[tauri::command]
pub fn save_chat(state: State<'_, SharedState>, input: ChatInput) -> CmdResult<Chat> {
    let existing = input.id.as_deref().and_then(|id| db::get_chat(&state, id).ok());
    let now = db::now_ms();
    let agent_changed = existing.as_ref().map(|c| c.agent != input.agent).unwrap_or(false);
    // New chats take the project's defaults for anything not given.
    let proj_settings = if existing.is_none() {
        db::get_project(&state, &input.project_id).map(|p| p.settings).unwrap_or_default()
    } else {
        db::ProjectSettings::default()
    };
    let provider_id = input.provider_id.or_else(|| proj_settings.default_provider_id.clone());
    let model = input.model.or_else(|| proj_settings.default_model.clone());
    let permission_mode = input
        .permission_mode
        .or_else(|| existing.as_ref().map(|c| c.permission_mode.clone()))
        .or_else(|| proj_settings.default_permission.clone())
        .unwrap_or_else(|| "ask".into());
    let builtin = crate::agents::is_builtin(&input.agent);
    let legacy_ar = builtin && is_legacy_autoresearch(&permission_mode);
    let permission_mode = if builtin { normalize_permission(&permission_mode) } else { permission_mode };
    let autoresearch = builtin
        && (legacy_ar
            || input
                .autoresearch
                .or_else(|| existing.as_ref().map(|c| c.autoresearch))
                .unwrap_or(proj_settings.default_autoresearch));
    let effort = normalize_effort(
        &input
            .effort
            .or_else(|| existing.as_ref().map(|c| c.effort.clone()))
            .or_else(|| proj_settings.default_effort.clone())
            .unwrap_or_else(db::default_effort),
    );
    let c = Chat {
        id: existing.as_ref().map(|c| c.id.clone()).unwrap_or_else(|| db::new_id("chat")),
        project_id: input.project_id,
        title: input
            .title
            .or_else(|| existing.as_ref().map(|c| c.title.clone()))
            .unwrap_or_else(|| "New chat".into()),
        agent: input.agent,
        provider_id,
        model: model.filter(|m| !m.trim().is_empty()),
        // Switching agents invalidates the native session.
        native_session_id: if agent_changed { None } else { existing.as_ref().and_then(|c| c.native_session_id.clone()) },
        permission_mode,
        created_at: existing.as_ref().map(|c| c.created_at).unwrap_or(now),
        updated_at: now,
        effort,
        autoresearch,
    };
    db::upsert_chat(&state, &c).map_err(err)?;
    Ok(c)
}

#[tauri::command]
pub fn delete_chat(state: State<'_, SharedState>, id: String) -> CmdResult<()> {
    crate::chats::stop_turn(&state, &id);
    db::delete_chat(&state, &id).map_err(err)
}

#[tauri::command]
pub fn get_messages(state: State<'_, SharedState>, chat_id: String) -> CmdResult<Vec<Message>> {
    db::list_messages(&state, &chat_id).map_err(err)
}

#[tauri::command]
pub fn send_message(app: AppHandle, state: State<'_, SharedState>, chat_id: String, text: String) -> CmdResult<String> {
    if text.trim().is_empty() {
        return Err("Message is empty".into());
    }
    crate::chats::start_turn(app, state.inner().clone(), &chat_id, text).map_err(|e| format!("{e:#}"))
}

#[tauri::command]
pub fn stop_turn(state: State<'_, SharedState>, chat_id: String) -> CmdResult<()> {
    crate::chats::stop_turn(&state, &chat_id);
    Ok(())
}

#[tauri::command]
pub fn approve_tool(state: State<'_, SharedState>, chat_id: String, call_id: String, approved: bool) -> CmdResult<bool> {
    Ok(crate::chats::approve(&state, &chat_id, &call_id, approved))
}

#[tauri::command]
pub fn running_turns(state: State<'_, SharedState>) -> CmdResult<Vec<String>> {
    Ok(state.turns.lock().unwrap().keys().cloned().collect())
}

#[tauri::command]
pub fn list_notices(state: State<'_, SharedState>, chat_id: Option<String>) -> CmdResult<Vec<db::Notice>> {
    db::list_notices(&state, chat_id.as_deref(), 200).map_err(err)
}

#[tauri::command]
pub fn chat_statuses(state: State<'_, SharedState>) -> CmdResult<Vec<crate::chats::ChatStatus>> {
    Ok(state.chat_status.lock().unwrap().values().cloned().collect())
}

// ---------- runs ----------

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LogChunk {
    pub text: String,
    pub offset: u64,
    pub size: u64,
}

#[tauri::command]
pub async fn launch_run(app: AppHandle, state: State<'_, SharedState>, input: LaunchInput) -> CmdResult<Run> {
    compute::launch_run(app, state.inner().clone(), input).await.map_err(|e| format!("{e:#}"))
}

#[tauri::command]
pub fn list_runs(state: State<'_, SharedState>, project_id: Option<String>) -> CmdResult<Vec<Run>> {
    compute::list_runs(&state, project_id.as_deref()).map_err(err)
}

#[tauri::command]
pub fn get_run(state: State<'_, SharedState>, id: String) -> CmdResult<Run> {
    compute::get_run(&state, &id).map_err(err)
}

#[tauri::command]
pub fn get_run_log(state: State<'_, SharedState>, id: String, offset: u64) -> CmdResult<LogChunk> {
    let (text, offset, size) = compute::read_log(&state, &id, offset, 512 * 1024);
    Ok(LogChunk { text, offset, size })
}

#[tauri::command]
pub fn get_run_metrics(state: State<'_, SharedState>, id: String) -> CmdResult<Vec<MetricPoint>> {
    Ok(compute::read_metrics(&state, &id))
}

#[tauri::command]
pub async fn move_run(app: AppHandle, state: State<'_, SharedState>, id: String, accelerator: Option<String>) -> CmdResult<Run> {
    compute::move_run(app, state.inner().clone(), &id, accelerator).await.map_err(|e| format!("{e:#}"))
}

#[tauri::command]
pub async fn cancel_run(app: AppHandle, state: State<'_, SharedState>, id: String) -> CmdResult<Run> {
    compute::cancel_run(app, state.inner().clone(), &id).await.map_err(|e| format!("{e:#}"))
}

#[tauri::command]
pub fn abandon_run(app: AppHandle, state: State<'_, SharedState>, id: String) -> CmdResult<Run> {
    compute::abandon_run(&app, &state, &id).map_err(err)
}

#[tauri::command]
pub fn delete_run(state: State<'_, SharedState>, id: String) -> CmdResult<()> {
    compute::delete_run(&state, &id).map_err(err)
}

#[tauri::command]
pub fn run_dir_path(state: State<'_, SharedState>, id: String) -> CmdResult<String> {
    Ok(compute::run_dir(&state, &id).to_string_lossy().into_owned())
}
