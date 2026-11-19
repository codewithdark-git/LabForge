//! OpenAI-compatible LLM providers: CRUD, model listing, streaming chat with tools.
use serde::{Deserialize, Serialize};
use tauri::State;
use crate::commands::CmdResult;
use crate::state::SharedState;

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Provider {
    pub id: String, pub name: String, pub preset: String, pub base_url: String,
    pub default_model: Option<String>, pub models: Vec<String>, pub has_key: bool, pub enabled: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderInput {
    pub id: Option<String>, pub name: String, pub preset: String, pub base_url: String,
    pub api_key: Option<String>, pub default_model: Option<String>, pub enabled: Option<bool>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderTest { pub ok: bool, pub models: Vec<String>, pub error: Option<String> }

#[tauri::command]
pub fn list_providers(state: State<'_, SharedState>) -> CmdResult<Vec<Provider>> { let _ = state; Err("not implemented".into()) }
#[tauri::command]
pub fn save_provider(state: State<'_, SharedState>, input: ProviderInput) -> CmdResult<Provider> { let _ = (state, input); Err("not implemented".into()) }
#[tauri::command]
pub fn delete_provider(state: State<'_, SharedState>, id: String) -> CmdResult<()> { let _ = (state, id); Err("not implemented".into()) }
#[tauri::command]
pub async fn test_provider(state: State<'_, SharedState>, id: String) -> CmdResult<ProviderTest> { let _ = (state, id); Err("not implemented".into()) }

pub fn get_provider(st: &SharedState, id: &str) -> anyhow::Result<Provider> { let _ = (st, id); anyhow::bail!("not implemented") }
/// API key for a provider (None for keyless local endpoints).
pub fn provider_key(id: &str) -> Option<String> { crate::secrets::get(&format!("provider.{id}")) }
