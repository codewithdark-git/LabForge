//! Notice outbox: delivers pending notices to their chats as hidden "notice" turns,
//! exactly once, and only when the chat is idle (no running turn).
//! (Implementation: background builder. Contract below is fixed.)
use tauri::AppHandle;

use crate::state::SharedState;

/// Start the outbox (call once at startup): sweeps undelivered notices, then serves kicks.
pub fn spawn(app: AppHandle, st: SharedState) {
    let _ = (app, st);
}

/// Ask the outbox to look for deliverable notices now. Cheap; safe to call from anywhere.
pub fn kick(app: &AppHandle, st: &SharedState) {
    let _ = (app, st);
}
