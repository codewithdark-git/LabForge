//! Chat turn engine. Agents stream normalized parts into a `TurnSink`, which
//! persists the whole assistant message on a throttle and broadcasts it to the UI
//! (event "chat://update", payload = Message). The UI replaces, never merges.
use std::time::{Duration, Instant};

use serde::Serialize;
use tauri::{AppHandle, Emitter};
use tokio::sync::oneshot;
use tokio_util::sync::CancellationToken;

use crate::db::{self, Chat, Message, Part, Project};
use crate::state::{SharedState, TurnHandle};

pub const MAX_TOOL_OUTPUT: usize = 24_000;

/// Keep head and tail of long tool output.
pub fn cap_output(s: &str) -> String {
    if s.len() <= MAX_TOOL_OUTPUT {
        return s.to_string();
    }
    let half = MAX_TOOL_OUTPUT / 2;
    let mut head_end = half;
    while !s.is_char_boundary(head_end) {
        head_end -= 1;
    }
    let mut tail_start = s.len() - half;
    while !s.is_char_boundary(tail_start) {
        tail_start += 1;
    }
    format!(
        "{}\n\n… [{} bytes omitted] …\n\n{}",
        &s[..head_end],
        tail_start - head_end,
        &s[tail_start..]
    )
}

pub struct TurnSink {
    app: AppHandle,
    state: SharedState,
    pub msg: Message,
    last_flush: Instant,
}

impl TurnSink {
    pub fn new(app: AppHandle, state: SharedState, msg: Message) -> Self {
        Self { app, state, msg, last_flush: Instant::now() - Duration::from_secs(1) }
    }

    pub fn text_delta(&mut self, s: &str) {
        if s.is_empty() {
            return;
        }
        if let Some(Part::Text { text }) = self.msg.parts.last_mut() {
            text.push_str(s);
        } else {
            self.msg.parts.push(Part::Text { text: s.to_string() });
        }
        self.flush(false);
    }

    pub fn reasoning_delta(&mut self, s: &str) {
        if s.is_empty() {
            return;
        }
        if let Some(Part::Reasoning { text }) = self.msg.parts.last_mut() {
            text.push_str(s);
        } else {
            self.msg.parts.push(Part::Reasoning { text: s.to_string() });
        }
        self.flush(false);
    }

    /// Add a tool call (status "running"), or update name/input if the id exists.
    pub fn tool_start(&mut self, id: &str, name: &str, input: &str) {
        for p in self.msg.parts.iter_mut() {
            if let Part::Tool { id: pid, name: pname, input: pinput, .. } = p {
                if pid == id {
                    *pname = name.to_string();
                    *pinput = input.to_string();
                    self.flush(false);
                    return;
                }
            }
        }
        self.msg.parts.push(Part::Tool {
            id: id.to_string(),
            name: name.to_string(),
            input: input.to_string(),
            output: None,
            status: "running".into(),
        });
        self.flush(true);
    }

    /// status: "running" | "done" | "error" | "denied" | "pending_approval"
    pub fn tool_update(&mut self, id: &str, status: &str, output: Option<&str>) {
        for p in self.msg.parts.iter_mut() {
            if let Part::Tool { id: pid, status: pst, output: pout, .. } = p {
                if pid == id {
                    *pst = status.to_string();
                    if let Some(o) = output {
                        *pout = Some(cap_output(o));
                    }
                }
            }
        }
        self.flush(true);
    }

    pub fn error(&mut self, text: &str) {
        self.msg.parts.push(Part::Error { text: text.to_string() });
        self.flush(true);
    }

    /// Persist + broadcast. Throttled to ~12/s unless forced.
    pub fn flush(&mut self, force: bool) {
        if !force && self.last_flush.elapsed() < Duration::from_millis(80) {
            return;
        }
        self.last_flush = Instant::now();
        let _ = db::save_message(&self.state, &self.msg);
        let _ = self.app.emit("chat://update", &self.msg);
    }

    /// Ask the user to approve tool call `call_id`. Resolves false on deny or cancel.
    pub async fn request_approval(&mut self, call_id: &str, cancel: &CancellationToken) -> bool {
        self.tool_update(call_id, "pending_approval", None);
        let (tx, rx) = oneshot::channel();
        {
            let mut turns = self.state.turns.lock().unwrap();
            if let Some(t) = turns.get_mut(&self.msg.chat_id) {
                t.approvals.insert(call_id.to_string(), tx);
            } else {
                return false;
            }
        }
        let ok = tokio::select! {
            r = rx => r.unwrap_or(false),
            _ = cancel.cancelled() => false,
        };
        self.tool_update(call_id, if ok { "running" } else { "denied" }, if ok { None } else { Some("Denied by user") });
        ok
    }
}

/// Everything an agent adapter needs for one turn.
pub struct TurnCtx {
    pub app: AppHandle,
    pub state: SharedState,
    pub chat: Chat,
    pub project: Project,
    /// Prior messages, NOT including the new user message.
    pub history: Vec<Message>,
    pub user_text: String,
    pub cancel: CancellationToken,
    pub sink: TurnSink,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct TurnDone {
    chat_id: String,
    turn_id: String,
    error: Option<String>,
}

/// Start a turn. Returns the turn id immediately; output streams via events.
pub fn start_turn(app: AppHandle, state: SharedState, chat_id: &str, text: String) -> anyhow::Result<String> {
    let mut chat = db::get_chat(&state, chat_id)?;
    let project = db::get_project(&state, &chat.project_id)?;
    {
        let turns = state.turns.lock().unwrap();
        if turns.contains_key(chat_id) {
            anyhow::bail!("A turn is already running in this chat");
        }
    }
    let history = db::list_messages(&state, chat_id)?;
    let now = db::now_ms();
    let user = Message {
        id: db::new_id("msg"),
        chat_id: chat_id.to_string(),
        role: "user".into(),
        parts: vec![Part::Text { text: text.clone() }],
        created_at: now,
    };
    db::save_message(&state, &user)?;
    let _ = app.emit("chat://update", &user);
    if chat.title.trim().is_empty() || chat.title == "New chat" {
        chat.title = text.lines().next().unwrap_or("").chars().take(60).collect();
        chat.updated_at = now;
        db::upsert_chat(&state, &chat)?;
    }
    let assistant = Message {
        id: db::new_id("msg"),
        chat_id: chat_id.to_string(),
        role: "assistant".into(),
        parts: vec![],
        created_at: now + 1,
    };
    let turn_id = db::new_id("turn");
    let cancel = CancellationToken::new();
    state.turns.lock().unwrap().insert(
        chat_id.to_string(),
        TurnHandle { turn_id: turn_id.clone(), cancel: cancel.clone(), approvals: Default::default() },
    );
    let mut sink = TurnSink::new(app.clone(), state.clone(), assistant);
    sink.flush(true);
    let ctx = TurnCtx {
        app: app.clone(),
        state: state.clone(),
        chat: chat.clone(),
        project,
        history,
        user_text: text,
        cancel: cancel.clone(),
        sink,
    };
    let tid = turn_id.clone();
    let cid = chat_id.to_string();
    tauri::async_runtime::spawn(async move {
        let agent = ctx.chat.agent.clone();
        let result = if agent == "builtin" {
            crate::agents::builtin::run_turn(ctx).await
        } else {
            crate::agents::external::run_turn(ctx).await
        };
        let error = match result {
            Ok(outcome) => {
                if let Some(sid) = outcome.native_session_id {
                    if let Ok(mut c) = db::get_chat(&state, &cid) {
                        c.native_session_id = Some(sid);
                        c.updated_at = db::now_ms();
                        let _ = db::upsert_chat(&state, &c);
                    }
                }
                None
            }
            Err(e) => Some(format!("{e:#}")),
        };
        state.turns.lock().unwrap().remove(&cid);
        let _ = app.emit("chat://done", TurnDone { chat_id: cid, turn_id: tid, error });
    });
    Ok(turn_id)
}

/// What an adapter reports at the end of a turn. On error, adapters should
/// also call `sink.error(..)` so the failure is visible in the transcript.
#[derive(Default)]
pub struct TurnOutcome {
    pub native_session_id: Option<String>,
}

pub fn stop_turn(state: &SharedState, chat_id: &str) {
    if let Some(t) = state.turns.lock().unwrap().get(chat_id) {
        t.cancel.cancel();
    }
}

pub fn approve(state: &SharedState, chat_id: &str, call_id: &str, ok: bool) -> bool {
    let mut turns = state.turns.lock().unwrap();
    if let Some(t) = turns.get_mut(chat_id) {
        if let Some(tx) = t.approvals.remove(call_id) {
            return tx.send(ok).is_ok();
        }
    }
    false
}
