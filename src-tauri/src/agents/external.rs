//! Adapters for local agent CLIs: Claude Code, Codex, Pi, OpenCode.
use serde::{Deserialize, Serialize};
use tauri::State;
use crate::chats::{TurnCtx, TurnOutcome};
use crate::commands::CmdResult;
use crate::state::SharedState;

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct AgentInfo {
    pub id: String, pub name: String, pub installed: bool, pub path: Option<String>, pub version: Option<String>,
    pub enabled: bool, pub model: Option<String>, pub extra_args: Option<String>,
    pub env: std::collections::BTreeMap<String, String>, pub provider_id: Option<String>, pub permission_mode: String,
    pub install_hint: String, pub docs_url: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentConfigInput {
    pub enabled: bool, pub model: Option<String>, pub extra_args: Option<String>,
    pub env: Option<std::collections::BTreeMap<String, String>>, pub provider_id: Option<String>, pub permission_mode: Option<String>,
}

#[tauri::command]
pub async fn detect_agents(state: State<'_, SharedState>) -> CmdResult<Vec<AgentInfo>> { let _ = state; Err("not implemented".into()) }
#[tauri::command]
pub async fn save_agent_config(state: State<'_, SharedState>, id: String, config: AgentConfigInput) -> CmdResult<AgentInfo> { let _ = (state, id, config); Err("not implemented".into()) }
#[tauri::command]
pub async fn open_agent_terminal(state: State<'_, SharedState>, id: String, project_id: String) -> CmdResult<()> { let _ = (state, id, project_id); Err("not implemented".into()) }

pub async fn run_turn(mut ctx: TurnCtx) -> anyhow::Result<TurnOutcome> { ctx.sink.error("external agents not implemented"); anyhow::bail!("not implemented") }
