//! kaggle compute backend. See compute/mod.rs for the backend contract.
use tauri::AppHandle;
use crate::compute::Run;
use crate::db::Project;
use crate::state::SharedState;

pub async fn launch(app: AppHandle, st: SharedState, run: Run, project: Project) -> anyhow::Result<()> { let _ = (app, st, run, project); anyhow::bail!("kaggle backend not implemented") }
pub async fn cancel(app: AppHandle, st: SharedState, run: Run) -> anyhow::Result<()> { let _ = (app, st, run); anyhow::bail!("not implemented") }
pub fn watch(app: AppHandle, st: SharedState, run: Run) { let _ = (app, st, run); }
