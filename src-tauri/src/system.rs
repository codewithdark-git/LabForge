//! System check: GPU, Python/torch, Git, Node, Kaggle CLI.
use serde::Serialize;
use tauri::State;
use crate::commands::CmdResult;
use crate::state::SharedState;

#[derive(Serialize, Default, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Gpu { pub name: String, pub memory_mb: Option<u64>, pub driver: Option<String>, pub cuda: bool }

#[derive(Serialize, Default, Clone)]
#[serde(rename_all = "camelCase")]
pub struct CheckItem { pub found: bool, pub version: Option<String>, pub path: Option<String>, pub detail: Option<String> }

#[derive(Serialize, Default, Clone)]
#[serde(rename_all = "camelCase")]
pub struct PythonCheck {
    #[serde(flatten)] pub base: CheckItem,
    pub torch: Option<String>,
    pub torch_cuda: Option<bool>,
}

#[derive(Serialize, Default, Clone)]
#[serde(rename_all = "camelCase")]
pub struct SystemReport {
    pub os: String, pub gpus: Vec<Gpu>, pub python: PythonCheck,
    pub git: CheckItem, pub node: CheckItem, pub kaggle_cli: CheckItem,
}

#[tauri::command]
pub async fn system_check(state: State<'_, SharedState>) -> CmdResult<SystemReport> { let _ = state; Err("not implemented".into()) }
#[tauri::command]
pub async fn install_python_package(state: State<'_, SharedState>, pkg: String) -> CmdResult<String> { let _ = (state, pkg); Err("not implemented".into()) }

/// Path to a usable Python interpreter (setting "python.path" overrides detection).
pub fn python_path(st: &SharedState) -> Option<std::path::PathBuf> { let _ = st; None }
