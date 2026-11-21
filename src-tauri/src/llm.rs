//! OpenAI-compatible LLM providers: CRUD, model listing, streaming chat with tools.
use std::time::Duration;

use anyhow::{anyhow, bail, Context};
use futures_util::StreamExt;
use rusqlite::{params, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::State;
use tokio_util::sync::CancellationToken;

use crate::commands::CmdResult;
use crate::db;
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

fn key_name(id: &str) -> String {
    format!("provider.{id}")
}

/// Raw DB row (before secret lookup).
struct Row {
    id: String,
    name: String,
    preset: String,
    base_url: String,
    default_model: Option<String>,
    models_json: Option<String>,
    enabled: bool,
    created_at: i64,
}

const COLS: &str = "id,name,preset,base_url,default_model,models_json,enabled,created_at";

fn map_row(r: &rusqlite::Row) -> rusqlite::Result<Row> {
    Ok(Row {
        id: r.get(0)?,
        name: r.get(1)?,
        preset: r.get(2)?,
        base_url: r.get(3)?,
        default_model: r.get(4)?,
        models_json: r.get(5)?,
        enabled: r.get::<_, Option<i64>>(6)?.unwrap_or(1) != 0,
        created_at: r.get::<_, Option<i64>>(7)?.unwrap_or(0),
    })
}

fn to_provider(r: Row) -> Provider {
    let models: Vec<String> = r
        .models_json
        .as_deref()
        .and_then(|s| serde_json::from_str(s).ok())
        .unwrap_or_default();
    Provider {
        has_key: crate::secrets::has(&key_name(&r.id)),
        id: r.id,
        name: r.name,
        preset: r.preset,
        base_url: r.base_url,
        default_model: r.default_model.filter(|m| !m.trim().is_empty()),
        models,
        enabled: r.enabled,
    }
}

fn load_rows(st: &SharedState) -> anyhow::Result<Vec<Row>> {
    let db = st.db.lock().unwrap();
    let mut stmt = db.prepare(&format!("SELECT {COLS} FROM providers ORDER BY created_at, rowid"))?;
    let v = stmt.query_map([], map_row)?.collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(v)
}

fn load_row(st: &SharedState, id: &str) -> anyhow::Result<Option<Row>> {
    let db = st.db.lock().unwrap();
    Ok(db
        .query_row(&format!("SELECT {COLS} FROM providers WHERE id=?1"), [id], map_row)
        .optional()?)
}

/// True when the URL's host is loopback (127.0.0.0/8, ::1, localhost).
pub fn is_loopback_host(u: &url::Url) -> bool {
    match u.host() {
        Some(url::Host::Domain(d)) => d.eq_ignore_ascii_case("localhost"),
        Some(url::Host::Ipv4(ip)) => ip.is_loopback(),
        Some(url::Host::Ipv6(ip)) => ip.is_loopback(),
        None => false,
    }
}

/// True when a provider's base URL points at a local (loopback) endpoint.
pub fn is_local_provider(p: &Provider) -> bool {
    url::Url::parse(&p.base_url).map(|u| is_loopback_host(&u)).unwrap_or(false)
}

/// Validate and normalize a base URL: https anywhere, http only on loopback.
pub fn normalize_base_url(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim().trim_end_matches('/').to_string();
    if trimmed.is_empty() {
        return Err("Base URL is required (for example https://openrouter.ai/api/v1).".into());
    }
    let u = url::Url::parse(&trimmed)
        .map_err(|e| format!("Base URL is not a valid URL ({e}). Include the scheme, e.g. https://…"))?;
    match u.scheme() {
        "https" => {}
        "http" => {
            if !is_loopback_host(&u) {
                return Err(
                    "Plain http:// is only allowed for local endpoints (127.0.0.1, localhost, [::1]). Use https:// for remote providers."
                        .into(),
                );
            }
        }
        other => return Err(format!("Unsupported URL scheme '{other}'. Use https:// (or http:// for a local endpoint).")),
    }
    if u.host().is_none() {
        return Err("Base URL has no host.".into());
    }
    Ok(trimmed)
}

#[tauri::command]
pub fn list_providers(state: State<'_, SharedState>) -> CmdResult<Vec<Provider>> {
    load_rows(&state)
        .map(|rows| rows.into_iter().map(to_provider).collect())
        .map_err(|e| format!("Could not load providers: {e:#}"))
}

#[tauri::command]
pub fn save_provider(state: State<'_, SharedState>, input: ProviderInput) -> CmdResult<Provider> {
    let st: &SharedState = &state;
    let name = input.name.trim().to_string();
    if name.is_empty() {
        return Err("Provider name is required.".into());
    }
    let base_url = normalize_base_url(&input.base_url)?;
    let preset = if input.preset.trim().is_empty() { "custom".to_string() } else { input.preset.trim().to_string() };
    let existing = match input.id.as_deref().filter(|s| !s.trim().is_empty()) {
        Some(id) => load_row(st, id).map_err(|e| format!("{e:#}"))?,
        None => None,
    };
    let id = existing
        .as_ref()
        .map(|r| r.id.clone())
        .or_else(|| input.id.clone().filter(|s| !s.trim().is_empty()))
        .unwrap_or_else(|| db::new_id("prv"));
    let created_at = existing.as_ref().map(|r| r.created_at).unwrap_or_else(db::now_ms);
    let enabled = input.enabled.or(existing.as_ref().map(|r| r.enabled)).unwrap_or(true);
    let default_model = input.default_model.map(|m| m.trim().to_string()).filter(|m| !m.is_empty());
    // A different endpoint invalidates the cached model list.
    let models_json = match &existing {
        Some(r) if r.base_url == base_url => r.models_json.clone().unwrap_or_else(|| "[]".into()),
        _ => "[]".into(),
    };

    if let Some(key) = input.api_key.as_deref() {
        let key = key.trim();
        if !key.is_empty() {
            crate::secrets::set(&key_name(&id), key)
                .map_err(|e| format!("Could not save the API key to Windows Credential Manager: {e:#}"))?;
        }
    }

    {
        let db = st.db.lock().unwrap();
        db.execute(
            "INSERT INTO providers(id,name,preset,base_url,default_model,models_json,enabled,created_at)
             VALUES(?1,?2,?3,?4,?5,?6,?7,?8)
             ON CONFLICT(id) DO UPDATE SET name=excluded.name, preset=excluded.preset, base_url=excluded.base_url,
             default_model=excluded.default_model, models_json=excluded.models_json, enabled=excluded.enabled",
            params![id, name, preset, base_url, default_model, models_json, enabled as i64, created_at],
        )
        .map_err(|e| format!("Could not save provider: {e}"))?;
    }
    get_provider(st, &id).map_err(|e| format!("{e:#}"))
}

#[tauri::command]
pub fn delete_provider(state: State<'_, SharedState>, id: String) -> CmdResult<()> {
    {
        let db = state.db.lock().unwrap();
        db.execute("DELETE FROM providers WHERE id=?1", [&id])
            .map_err(|e| format!("Could not delete provider: {e}"))?;
    }
    crate::secrets::delete(&key_name(&id));
    if db::get_setting::<String>(&state, "builtin.providerId").as_deref() == Some(id.as_str()) {
        let _ = db::set_setting(&state, "builtin.providerId", &Value::Null);
    }
    Ok(())
}

#[tauri::command]
pub async fn test_provider(state: State<'_, SharedState>, id: String) -> CmdResult<ProviderTest> {
    let st: SharedState = state.inner().clone();
    let p = match get_provider(&st, &id) {
        Ok(p) => p,
        Err(e) => return Ok(ProviderTest { ok: false, models: vec![], error: Some(format!("{e:#}")) }),
    };
    match fetch_models(&st, &p).await {
        Ok(models) => {
            {
                let db = st.db.lock().unwrap();
                let _ = db.execute(
                    "UPDATE providers SET models_json=?2 WHERE id=?1",
                    params![id, serde_json::to_string(&models).unwrap_or_else(|_| "[]".into())],
                );
            }
            Ok(ProviderTest { ok: true, models, error: None })
        }
        Err(e) => Ok(ProviderTest { ok: false, models: vec![], error: Some(e) }),
    }
}

async fn fetch_models(st: &SharedState, p: &Provider) -> Result<Vec<String>, String> {
    let url = format!("{}/models", p.base_url);
    let mut req = st.http.get(&url).timeout(Duration::from_secs(30)).header("Accept", "application/json");
    if let Some(k) = provider_key(&p.id).filter(|k| !k.is_empty()) {
        req = req.bearer_auth(k);
    }
    let resp = req.send().await.map_err(|e| describe_reqwest_error(&e, &p.base_url))?;
    let status = resp.status();
    let body = resp.text().await.map_err(|e| format!("Failed to read the response from {url}: {e}"))?;
    if !status.is_success() {
        let mut msg = http_error_message(status, &body);
        if status.as_u16() == 401 || status.as_u16() == 403 {
            msg.push_str(if p.has_key { " — check that the API key is correct." } else { " — this provider needs an API key." });
        }
        return Err(msg);
    }
    let v: Value = serde_json::from_str(&body)
        .map_err(|_| format!("The endpoint did not return JSON from {url}. Is the base URL correct? Got: {}", short(&body, 200)))?;
    let list = if let Some(a) = v.get("data").and_then(|d| d.as_array()) {
        a.clone()
    } else if let Some(a) = v.get("models").and_then(|d| d.as_array()) {
        a.clone()
    } else if let Some(a) = v.as_array() {
        a.clone()
    } else {
        return Err(format!("Unexpected /models response (no data[] list): {}", short(&body, 200)));
    };
    let mut models: Vec<String> = list
        .iter()
        .filter_map(|m| match m {
            Value::String(s) => Some(s.clone()),
            _ => m
                .get("id")
                .or_else(|| m.get("name"))
                .or_else(|| m.get("model"))
                .and_then(|x| x.as_str())
                .map(|s| s.to_string()),
        })
        .filter(|s| !s.is_empty())
        .collect();
    models.sort_by_key(|a| a.to_lowercase());
    models.dedup();
    Ok(models)
}

fn describe_reqwest_error(e: &reqwest::Error, base: &str) -> String {
    if e.is_timeout() {
        format!("Timed out connecting to {base}. Check the URL and your network.")
    } else if e.is_connect() {
        let local = base.contains("127.0.0.1") || base.contains("localhost") || base.contains("[::1]");
        if local {
            format!("Could not connect to {base}. Is the local server (Ollama / LM Studio) running?")
        } else {
            format!("Could not connect to {base}: {e}")
        }
    } else {
        format!("Request to {base} failed: {e}")
    }
}

/// Collapse whitespace and cut to `n` chars.
fn short(s: &str, n: usize) -> String {
    let collapsed = s.split_whitespace().collect::<Vec<_>>().join(" ");
    if collapsed.chars().count() > n {
        format!("{}…", collapsed.chars().take(n).collect::<String>())
    } else {
        collapsed
    }
}

/// "HTTP 401 Unauthorized: <message>" — prefers the JSON error message when present.
fn http_error_message(status: reqwest::StatusCode, body: &str) -> String {
    let detail = serde_json::from_str::<Value>(body)
        .ok()
        .and_then(|v| {
            let e = v.get("error").cloned().unwrap_or(v.clone());
            e.get("message")
                .or_else(|| e.get("detail"))
                .and_then(|m| m.as_str().map(|s| s.to_string()))
                .or_else(|| e.as_str().map(|s| s.to_string()))
        })
        .unwrap_or_else(|| body.to_string());
    let detail = short(&detail, 300);
    let reason = status.canonical_reason().unwrap_or("");
    if detail.is_empty() {
        format!("HTTP {} {}", status.as_u16(), reason)
    } else {
        format!("HTTP {} {}: {}", status.as_u16(), reason, detail)
    }
}

pub fn get_provider(st: &SharedState, id: &str) -> anyhow::Result<Provider> {
    load_row(st, id)?
        .map(to_provider)
        .ok_or_else(|| anyhow!("LLM provider '{id}' not found. It may have been deleted; pick another one in Settings → LLM providers."))
}

/// The provider the built-in agent uses when a chat doesn't pick one:
/// setting "builtin.providerId" if it exists and is enabled, else the first enabled provider.
pub fn default_provider(st: &SharedState) -> Option<Provider> {
    if let Some(id) = db::get_setting::<String>(st, "builtin.providerId").filter(|s| !s.is_empty()) {
        if let Ok(p) = get_provider(st, &id) {
            if p.enabled {
                return Some(p);
            }
        }
    }
    load_rows(st).ok()?.into_iter().find(|r| r.enabled).map(to_provider)
}

/// Per-model limits used for context budgeting.
#[derive(Debug, Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelLimits {
    /// Total context window in tokens.
    pub context_tokens: usize,
    /// Max tokens to request for one completion (sent as max_tokens).
    pub max_output_tokens: u32,
}

/// Limits for `model` on `provider` (known-model table, then a conservative default).
/// (Implementation: agent-quality builder.)
pub fn model_limits(provider: &Provider, model: &str) -> ModelLimits {
    let _ = (provider, model);
    ModelLimits { context_tokens: 32_768, max_output_tokens: 4_096 }
}

/// API key for a provider (None for keyless local endpoints).
pub fn provider_key(id: &str) -> Option<String> { crate::secrets::get(&format!("provider.{id}")) }

// ---------------------------------------------------------------------------
// Streaming chat completions
// ---------------------------------------------------------------------------

/// An OpenAI-format chat message (`{"role": ..., "content": ...}`).
pub type ChatMessage = Value;

#[derive(Debug, Clone, Default, Serialize)]
pub struct ToolCall {
    pub id: String,
    pub name: String,
    /// Raw JSON arguments string as produced by the model.
    pub arguments: String,
}

#[derive(Debug, Clone, Default)]
pub struct Completion {
    pub content: String,
    pub reasoning: String,
    pub tool_calls: Vec<ToolCall>,
    pub finish_reason: Option<String>,
    /// The provider rejected the tools; this completion was produced without them.
    pub tools_unsupported: bool,
}

#[derive(Debug, Clone)]
pub enum StreamEvent {
    Text(String),
    Reasoning(String),
}

/// Max silence between stream chunks before we give up.
const IDLE_TIMEOUT: Duration = Duration::from_secs(300);

/// Stream a chat completion. Text/reasoning deltas go to `on`; the full result is returned.
/// The agent loop's entry point: `stream_chat` plus the open-model tool-call guard
/// (repair tool calls leaked into content, re-ask once on an empty stop or invalid
/// arguments, normalize ids), the shared request limiter, `max_tokens` from
/// `model_limits`, and per-endpoint finish-reason counters.
/// (Implementation: agent-quality builder. Today it delegates.)
pub async fn stream_chat_guarded(
    st: &SharedState,
    provider: &Provider,
    model: &str,
    messages: &[Value],
    tools: &[Value],
    cancel: &CancellationToken,
    on: impl FnMut(StreamEvent),
) -> anyhow::Result<Completion> {
    stream_chat(st, provider, model, messages, tools, cancel, on).await
}

pub async fn stream_chat(
    st: &SharedState,
    provider: &Provider,
    model: &str,
    messages: &[Value],
    tools: &[Value],
    cancel: &CancellationToken,
    mut on: impl FnMut(StreamEvent),
) -> anyhow::Result<Completion> {
    let mut use_tools = !tools.is_empty();
    let mut tools_unsupported = false;
    loop {
        let mut body = json!({
            "model": model,
            "messages": messages,
            "stream": true,
        });
        if use_tools {
            body["tools"] = Value::Array(tools.to_vec());
            body["tool_choice"] = json!("auto");
        }
        let url = format!("{}/chat/completions", provider.base_url);
        let mut req = st
            .http
            .post(&url)
            .header("Accept", "text/event-stream, application/json")
            .json(&body);
        if let Some(k) = provider_key(&provider.id).filter(|k| !k.is_empty()) {
            req = req.bearer_auth(k);
        }
        if provider.preset == "openrouter" || provider.base_url.contains("openrouter.ai") {
            req = req.header("X-Title", "LabForge");
        }
        let resp = tokio::select! {
            _ = cancel.cancelled() => bail!("cancelled"),
            r = tokio::time::timeout(Duration::from_secs(120), req.send()) => match r {
                Err(_) => bail!("{} did not respond within 120 s.", provider.name),
                Ok(Err(e)) => bail!("{}", describe_reqwest_error(&e, &provider.base_url)),
                Ok(Ok(r)) => r,
            },
        };
        let status = resp.status();
        if !status.is_success() {
            let text = tokio::select! {
                _ = cancel.cancelled() => bail!("cancelled"),
                t = resp.text() => t.unwrap_or_default(),
            };
            let lower = text.to_lowercase();
            let tool_related = lower.contains("tool") || lower.contains("function");
            if use_tools && (status.as_u16() == 400 || status.as_u16() == 422) && tool_related {
                use_tools = false;
                tools_unsupported = true;
                continue;
            }
            let mut msg = format!("{} returned {}", provider.name, http_error_message(status, &text));
            match status.as_u16() {
                401 | 403 => msg.push_str(". Check the API key in Settings → LLM providers."),
                404 => msg.push_str(&format!(". Check the base URL and that the model '{model}' exists.")),
                429 => msg.push_str(". The provider is rate limiting; wait a moment and try again."),
                _ => {}
            }
            bail!(msg);
        }
        let mut c = read_completion(resp, cancel, &mut on).await?;
        c.tools_unsupported = tools_unsupported;
        return Ok(c);
    }
}

#[derive(Default)]
struct PartialCall {
    index: Option<u64>,
    id: String,
    name: String,
    arguments: String,
}

#[derive(Default)]
struct Accum {
    content: String,
    reasoning: String,
    calls: Vec<PartialCall>,
    finish_reason: Option<String>,
}

impl Accum {
    fn apply_tool_delta(&mut self, tc: &Value, position: usize) {
        let index = tc.get("index").and_then(|i| i.as_u64());
        let id = tc.get("id").and_then(|i| i.as_str()).unwrap_or("");
        let slot = if let Some(ix) = index {
            match self.calls.iter().position(|c| c.index == Some(ix)) {
                Some(p) if id.is_empty() || self.calls[p].id.is_empty() || self.calls[p].id == id => p,
                _ => {
                    self.calls.push(PartialCall { index: Some(ix), ..Default::default() });
                    self.calls.len() - 1
                }
            }
        } else if !id.is_empty() {
            match self.calls.iter().position(|c| c.id == id) {
                Some(p) => p,
                None => {
                    self.calls.push(PartialCall::default());
                    self.calls.len() - 1
                }
            }
        } else if self.calls.is_empty() || position >= self.calls.len() {
            if self.calls.is_empty() {
                self.calls.push(PartialCall::default());
            }
            self.calls.len() - 1
        } else {
            position
        };
        let call = &mut self.calls[slot];
        if call.id.is_empty() && !id.is_empty() {
            call.id = id.to_string();
        }
        let func = tc.get("function").unwrap_or(&Value::Null);
        if let Some(n) = func.get("name").and_then(|n| n.as_str()) {
            if call.name.is_empty() {
                call.name = n.to_string();
            } else if call.name != n {
                call.name.push_str(n);
            }
        }
        match func.get("arguments") {
            Some(Value::String(s)) => call.arguments.push_str(s),
            Some(v @ Value::Object(_)) => call.arguments = v.to_string(),
            _ => {}
        }
    }

    fn apply_message(&mut self, m: &Value, on: &mut impl FnMut(StreamEvent), is_delta: bool) {
        for key in ["reasoning_content", "reasoning"] {
            if let Some(r) = m.get(key).and_then(|r| r.as_str()) {
                if !r.is_empty() {
                    self.reasoning.push_str(r);
                    on(StreamEvent::Reasoning(r.to_string()));
                }
                break;
            }
        }
        if let Some(t) = m.get("content").and_then(|c| c.as_str()) {
            if !t.is_empty() {
                self.content.push_str(t);
                on(StreamEvent::Text(t.to_string()));
            }
        }
        if let Some(calls) = m.get("tool_calls").and_then(|t| t.as_array()) {
            for (i, tc) in calls.iter().enumerate() {
                if is_delta {
                    self.apply_tool_delta(tc, i);
                } else {
                    let func = tc.get("function").unwrap_or(&Value::Null);
                    let args = match func.get("arguments") {
                        Some(Value::String(s)) => s.clone(),
                        Some(v) if !v.is_null() => v.to_string(),
                        _ => String::new(),
                    };
                    self.calls.push(PartialCall {
                        index: Some(i as u64),
                        id: tc.get("id").and_then(|x| x.as_str()).unwrap_or("").to_string(),
                        name: func.get("name").and_then(|x| x.as_str()).unwrap_or("").to_string(),
                        arguments: args,
                    });
                }
            }
        }
    }

    /// Apply one parsed chunk (stream delta or full non-stream body).
    fn apply_chunk(&mut self, v: &Value, on: &mut impl FnMut(StreamEvent)) -> anyhow::Result<()> {
        if let Some(err) = v.get("error").filter(|e| !e.is_null()) {
            let msg = err
                .get("message")
                .and_then(|m| m.as_str())
                .map(|s| s.to_string())
                .unwrap_or_else(|| err.to_string());
            bail!("The provider reported an error mid-stream: {}", short(&msg, 400));
        }
        let Some(choices) = v.get("choices").and_then(|c| c.as_array()) else { return Ok(()) };
        for ch in choices {
            if let Some(d) = ch.get("delta") {
                self.apply_message(d, on, true);
            } else if let Some(m) = ch.get("message") {
                self.apply_message(m, on, false);
            } else if let Some(t) = ch.get("text").and_then(|t| t.as_str()) {
                if !t.is_empty() {
                    self.content.push_str(t);
                    on(StreamEvent::Text(t.to_string()));
                }
            }
            if let Some(fr) = ch.get("finish_reason").and_then(|f| f.as_str()) {
                self.finish_reason = Some(fr.to_string());
            }
        }
        Ok(())
    }

    fn finish(self) -> Completion {
        let tool_calls = self
            .calls
            .into_iter()
            .filter(|c| !c.name.is_empty())
            .map(|c| ToolCall {
                id: if c.id.is_empty() {
                    format!("call_{}", &uuid::Uuid::new_v4().simple().to_string()[..12])
                } else {
                    c.id
                },
                name: c.name,
                arguments: if c.arguments.trim().is_empty() { "{}".into() } else { c.arguments },
            })
            .collect();
        Completion {
            content: self.content,
            reasoning: self.reasoning,
            tool_calls,
            finish_reason: self.finish_reason,
            tools_unsupported: false,
        }
    }
}

async fn read_completion(
    resp: reqwest::Response,
    cancel: &CancellationToken,
    on: &mut impl FnMut(StreamEvent),
) -> anyhow::Result<Completion> {
    let mut stream = resp.bytes_stream();
    let mut parser = SseParser::default();
    let mut acc = Accum::default();

    while !parser.done {
        let next = tokio::select! {
            _ = cancel.cancelled() => bail!("cancelled"),
            n = tokio::time::timeout(IDLE_TIMEOUT, stream.next()) => n,
        };
        let chunk = match next {
            Err(_) => bail!("The provider stopped sending data for {} s; giving up.", IDLE_TIMEOUT.as_secs()),
            Ok(None) => break,
            Ok(Some(Err(e))) => bail!("The response stream broke: {e}"),
            Ok(Some(Ok(b))) => b,
        };
        parser.feed(&chunk, &mut acc, on)?;
    }
    parser.finish(&mut acc, on)?;
    Ok(acc.finish())
}

/// Incremental SSE reader. Lines may be split across network chunks, and one
/// event's JSON may be split across several `data:` lines (joined with '\n'
/// per the SSE spec). Falls back to a plain JSON body if no `data:` line is seen.
#[derive(Default)]
struct SseParser {
    buf: Vec<u8>,
    /// Data lines of the current event that did not parse as JSON yet.
    pending: String,
    /// Everything that wasn't an SSE line, in case the provider ignored stream:true.
    raw: Vec<u8>,
    sse: bool,
    done: bool,
}

impl SseParser {
    fn feed(&mut self, chunk: &[u8], acc: &mut Accum, on: &mut impl FnMut(StreamEvent)) -> anyhow::Result<()> {
        self.buf.extend_from_slice(chunk);
        while !self.done {
            let Some(pos) = self.buf.iter().position(|&b| b == b'\n') else { break };
            let line: Vec<u8> = self.buf.drain(..=pos).collect();
            self.line(&line[..line.len() - 1], acc, on)?;
        }
        Ok(())
    }

    fn dispatch(&mut self, acc: &mut Accum, on: &mut impl FnMut(StreamEvent), at_boundary: bool) -> anyhow::Result<()> {
        let payload = self.pending.trim();
        if payload.is_empty() {
            self.pending.clear();
            return Ok(());
        }
        if payload == "[DONE]" {
            self.pending.clear();
            self.done = true;
            return Ok(());
        }
        match serde_json::from_str::<Value>(payload) {
            Ok(v) => {
                self.pending.clear();
                acc.apply_chunk(&v, on)?;
            }
            // Incomplete JSON: keep waiting for more data lines, unless the event ended.
            Err(_) if at_boundary => self.pending.clear(),
            Err(_) => {}
        }
        Ok(())
    }

    fn line(&mut self, line: &[u8], acc: &mut Accum, on: &mut impl FnMut(StreamEvent)) -> anyhow::Result<()> {
        let line = String::from_utf8_lossy(line);
        let line = line.trim_end_matches('\r');
        if let Some(rest) = line.strip_prefix("data:") {
            self.sse = true;
            let rest = rest.strip_prefix(' ').unwrap_or(rest);
            if !self.pending.is_empty() {
                self.pending.push('\n');
            }
            self.pending.push_str(rest);
            self.dispatch(acc, on, false)
        } else if line.is_empty() {
            // Event boundary.
            self.dispatch(acc, on, true)
        } else if line.starts_with(':') || line.starts_with("event:") || line.starts_with("id:") || line.starts_with("retry:") {
            // SSE comments and metadata
            Ok(())
        } else if !self.sse {
            self.raw.extend_from_slice(line.as_bytes());
            self.raw.push(b'\n');
            Ok(())
        } else {
            Ok(())
        }
    }

    fn finish(&mut self, acc: &mut Accum, on: &mut impl FnMut(StreamEvent)) -> anyhow::Result<()> {
        if !self.done && !self.buf.is_empty() {
            let rest = std::mem::take(&mut self.buf);
            self.line(&rest, acc, on)?;
        }
        if !self.done {
            self.dispatch(acc, on, true)?;
        }
        if !self.sse {
            let text = String::from_utf8_lossy(&self.raw).trim().to_string();
            if text.is_empty() {
                bail!("The provider returned an empty response.");
            }
            let v: Value = serde_json::from_str(&text)
                .with_context(|| format!("Unexpected response from the provider: {}", short(&text, 300)))?;
            acc.apply_chunk(&v, on)?;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn base_url_rules() {
        assert_eq!(normalize_base_url("https://x.ai/v1/").unwrap(), "https://x.ai/v1");
        assert!(normalize_base_url("http://127.0.0.1:11434/v1").is_ok());
        assert!(normalize_base_url("http://localhost:1234/v1").is_ok());
        assert!(normalize_base_url("http://[::1]:1234/v1").is_ok());
        assert!(normalize_base_url("http://example.com/v1").is_err());
        assert!(normalize_base_url("ftp://example.com").is_err());
        assert!(normalize_base_url("").is_err());
    }

    #[test]
    fn sse_split_across_chunks_and_lines() {
        let mut p = SseParser::default();
        let mut acc = Accum::default();
        let mut text = String::new();
        let mut on = |e: StreamEvent| {
            if let StreamEvent::Text(t) = e {
                text.push_str(&t)
            }
        };
        let stream = "data: {\"choices\":[{\"delta\":{\"content\":\"Hé\"}}],\"error\":null}\r\n\r\n: ping\n\ndata: {\"choices\":\ndata: [{\"delta\":{\"content\":\"llo\"}}]}\n\ndata: [DONE]\n\n";
        let bytes = stream.as_bytes();
        // Feed in 3-byte chunks, splitting UTF-8 and lines.
        for c in bytes.chunks(3) {
            p.feed(c, &mut acc, &mut on).unwrap();
        }
        p.finish(&mut acc, &mut on).unwrap();
        assert!(p.done);
        drop(on);
        assert_eq!(text, "Héllo");
    }

    #[test]
    fn non_stream_json_fallback() {
        let mut p = SseParser::default();
        let mut acc = Accum::default();
        let mut on = |_e: StreamEvent| {};
        let body = "{\n  \"choices\": [{\"message\": {\"content\": null, \"tool_calls\": [{\"id\":\"x\",\"function\":{\"name\":\"list_files\",\"arguments\":{}}}]}, \"finish_reason\": \"tool_calls\"}]\n}";
        p.feed(body.as_bytes(), &mut acc, &mut on).unwrap();
        p.finish(&mut acc, &mut on).unwrap();
        let c = acc.finish();
        assert_eq!(c.tool_calls.len(), 1);
        assert_eq!(c.tool_calls[0].arguments, "{}");
    }

    #[test]
    fn tool_call_fragments_accumulate() {
        let mut acc = Accum::default();
        let mut on = |_e: StreamEvent| {};
        let chunks = [
            r#"{"choices":[{"delta":{"tool_calls":[{"index":0,"id":"a","function":{"name":"read_file","arguments":""}}]}}]}"#,
            r#"{"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"{\"pa"}}]}}]}"#,
            r#"{"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"th\":\"x\"}"}}]}}]}"#,
            r#"{"choices":[{"delta":{"tool_calls":[{"index":1,"function":{"name":"list_files","arguments":"{}"}}]},"finish_reason":"tool_calls"}]}"#,
        ];
        for c in chunks {
            acc.apply_chunk(&serde_json::from_str(c).unwrap(), &mut on).unwrap();
        }
        let c = acc.finish();
        assert_eq!(c.tool_calls.len(), 2);
        assert_eq!(c.tool_calls[0].arguments, r#"{"path":"x"}"#);
        assert_eq!(c.tool_calls[0].id, "a");
        assert!(c.tool_calls[1].id.starts_with("call_"));
        assert_eq!(c.finish_reason.as_deref(), Some("tool_calls"));
    }
}
