//! Built-in research agent: OpenAI-compatible tool-calling loop.
//!
//! The agent streams from the chat's LLM provider, executes tool calls inside the
//! project folder (with user approval for anything that changes state unless the
//! chat is in "auto" mode), and feeds results back until the model stops calling tools.
use std::path::{Component, Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use futures_util::StreamExt;
use once_cell::sync::Lazy;
use serde_json::{json, Value};
use tauri::AppHandle;
use tokio::io::AsyncReadExt;
use tokio_util::sync::CancellationToken;

use crate::chats::{cap_output, TurnCtx, TurnOutcome};
use crate::compute::{self, LaunchInput};
use crate::db::{self, Part, Project};
use crate::llm::{self, StreamEvent};
use crate::state::SharedState;

const MAX_STEPS: usize = 40;
/// Character budget for replayed chat history.
const HISTORY_BUDGET: usize = 120_000;
const SHELL_DEFAULT_TIMEOUT: u64 = 120;
const SHELL_MAX_TIMEOUT: u64 = 1800;
const SHELL_MAX_CAPTURE: usize = 4 * 1024 * 1024;
const READ_DEFAULT_LINES: usize = 400;
const READ_MAX_LINES: usize = 2000;
const READ_MAX_BYTES: u64 = 20 * 1024 * 1024;
const LIST_MAX_ENTRIES: usize = 400;
const FETCH_MAX_CHARS: usize = 20_000;
const FETCH_MAX_BYTES: usize = 3 * 1024 * 1024;

/// Tools that change files, run code or spend compute: gated by approval unless the chat is "auto".
const GATED: &[&str] = &["write_file", "edit_file", "run_shell", "launch_run"];

/// Folders skipped by list_files.
const SKIP_DIRS: &[&str] = &[
    ".git", "node_modules", "__pycache__", ".venv", "venv", ".mypy_cache", ".pytest_cache", ".ipynb_checkpoints",
    ".ruff_cache", ".tox", "target",
];

const TOOL_GUIDANCE: &str = r#"
Tools (all paths are relative to the project folder; you cannot touch files outside it):
- list_files / read_file to inspect the project before changing it. read_file returns numbered lines.
- write_file creates or overwrites a whole file; edit_file replaces one exact, unique snippet (include enough context).
- run_shell runs a Windows cmd.exe command in the project folder (use it for quick checks, pip installs, short scripts).
  Long training jobs belong in launch_run, not run_shell.
- launch_run starts a tracked experiment run (immutable snapshot of the project) on local or kaggle; run_status inspects it.
- search_papers searches arXiv; fetch_url reads a web page as plain text.
Some actions need the user's approval; if one is denied, adapt instead of retrying the same thing.
Be concise. When you finish, summarize what you did, results, and the next step you recommend.
"#;

pub async fn run_turn(mut ctx: TurnCtx) -> anyhow::Result<TurnOutcome> {
    let st = ctx.state.clone();
    let cancel = ctx.cancel.clone();

    // ---- provider + model ----
    let provider = match ctx.chat.provider_id.as_deref().filter(|s| !s.is_empty()) {
        Some(id) => match llm::get_provider(&st, id) {
            Ok(p) => Some(p),
            Err(_) => llm::default_provider(&st),
        },
        None => llm::default_provider(&st),
    };
    let Some(provider) = provider else {
        ctx.sink.error("No LLM provider configured. Add one in Settings → LLM providers.");
        ctx.sink.flush(true);
        return Ok(TurnOutcome::default());
    };
    let model = ctx
        .chat
        .model
        .clone()
        .filter(|m| !m.trim().is_empty())
        .or_else(|| provider.default_model.clone())
        .filter(|m| !m.trim().is_empty());
    let Some(model) = model else {
        let msg = format!(
            "No model selected for provider \"{}\". Pick a model for this chat, or set a default model in Settings → LLM providers (use Test to load the model list).",
            provider.name
        );
        ctx.sink.error(&msg);
        ctx.sink.flush(true);
        anyhow::bail!(msg);
    };

    // ---- workspace ----
    let allow_local_fetch = llm::is_local_provider(&provider);
    let tools = match Tools::new(ctx.app.clone(), st.clone(), ctx.project.clone(), ctx.chat.id.clone(), allow_local_fetch) {
        Ok(t) => t,
        Err(e) => {
            ctx.sink.error(&e);
            ctx.sink.flush(true);
            anyhow::bail!(e);
        }
    };

    // ---- messages ----
    let mut messages: Vec<Value> = Vec::new();
    let system = format!("{}{}", crate::agents::playbook(&ctx.project, ""), TOOL_GUIDANCE);
    messages.push(json!({"role": "system", "content": system}));
    messages.extend(history_messages(&ctx.history));
    push_merged(&mut messages, "user", ctx.user_text.clone());

    let schemas = tool_schemas();
    let mut seen_ids: std::collections::HashSet<String> = std::collections::HashSet::new();
    let mut tools_enabled = true;
    let auto = ctx.chat.permission_mode == "auto";

    for step in 0..MAX_STEPS {
        if cancel.is_cancelled() {
            return Ok(stopped(&mut ctx));
        }
        let tool_slice: &[Value] = if tools_enabled { &schemas } else { &[] };
        let sink = &mut ctx.sink;
        let res = llm::stream_chat(&st, &provider, &model, &messages, tool_slice, &cancel, |ev| match ev {
            StreamEvent::Text(t) => sink.text_delta(&t),
            StreamEvent::Reasoning(r) => sink.reasoning_delta(&r),
        })
        .await;
        let completion = match res {
            Ok(c) => c,
            Err(e) => {
                if cancel.is_cancelled() {
                    return Ok(stopped(&mut ctx));
                }
                let msg = format!("{e:#}");
                ctx.sink.error(&msg);
                ctx.sink.flush(true);
                return Err(e);
            }
        };
        let tools_note = completion.tools_unsupported && tools_enabled;
        if tools_note {
            tools_enabled = false;
        }

        if completion.tool_calls.is_empty() {
            if completion.content.trim().is_empty() && completion.reasoning.trim().is_empty() {
                ctx.sink.text_delta("(The model returned an empty response. Try rephrasing, or pick a different model.)");
            } else if completion.finish_reason.as_deref() == Some("length") {
                ctx.sink.text_delta("\n\n_(Output was cut off by the model's length limit. Say \"continue\" to resume.)_");
            }
            if tools_note {
                ctx.sink.msg.parts.push(Part::Text {
                    text: format!(
                        "\n\nNote: {} / {} does not support tool calling, so this answer was produced without tools (no file, shell or search access).",
                        provider.name, model
                    ),
                });
            }
            ctx.sink.msg.parts.retain(|p| !matches!(p, Part::Text { text } if text.is_empty()));
            ctx.sink.flush(true);
            return Ok(TurnOutcome::default());
        }

        // Some providers reuse ids (e.g. "call_0") across steps or within one step; ids must be
        // unique so tool results pair with the right call and UI parts don't overwrite each other.
        let mut tool_calls = completion.tool_calls.clone();
        for c in tool_calls.iter_mut() {
            if c.id.trim().is_empty() || !seen_ids.insert(c.id.clone()) {
                c.id = format!("call_{}", &uuid::Uuid::new_v4().simple().to_string()[..12]);
                seen_ids.insert(c.id.clone());
            }
        }

        // Record the assistant turn with its tool calls. Strict providers expect
        // content null (not "") when the assistant only called tools.
        let calls_json: Vec<Value> = tool_calls
            .iter()
            .map(|c| json!({"id": c.id, "type": "function", "function": {"name": c.name, "arguments": c.arguments}}))
            .collect();
        let content = if completion.content.trim().is_empty() { Value::Null } else { Value::String(completion.content.clone()) };
        messages.push(json!({"role": "assistant", "content": content, "tool_calls": calls_json}));

        for call in &tool_calls {
            if cancel.is_cancelled() {
                return Ok(stopped(&mut ctx));
            }
            let parsed: Result<Value, String> = serde_json::from_str::<Value>(&call.arguments)
                .map_err(|e| format!("Invalid JSON arguments for {}: {e}. Arguments were: {}", call.name, call.arguments))
                .and_then(|v| if v.is_object() { Ok(v) } else if v.is_null() { Ok(json!({})) } else { Err("Arguments must be a JSON object".into()) });
            let pretty = parsed
                .as_ref()
                .ok()
                .and_then(|v| serde_json::to_string_pretty(v).ok())
                .unwrap_or_else(|| call.arguments.clone());
            ctx.sink.tool_start(&call.id, &call.name, &pretty);

            let args = match parsed {
                Ok(a) => a,
                Err(e) => {
                    ctx.sink.tool_update(&call.id, "error", Some(&e));
                    push_tool_result(&mut messages, &call.id, &call.name, &e);
                    continue;
                }
            };

            if !auto && GATED.contains(&call.name.as_str()) {
                let ok = ctx.sink.request_approval(&call.id, &cancel).await;
                if !ok {
                    if cancel.is_cancelled() {
                        return Ok(stopped(&mut ctx));
                    }
                    push_tool_result(&mut messages, &call.id, &call.name, "User denied this action");
                    continue;
                }
            }

            let result = tokio::select! {
                r = tools.execute(&call.name, &args, &cancel) => r,
                _ = cancel.cancelled() => Err("Cancelled by user".to_string()),
            };
            if cancel.is_cancelled() {
                ctx.sink.tool_update(&call.id, "error", Some("Cancelled by user"));
                return Ok(stopped(&mut ctx));
            }
            let (status, output) = match result {
                Ok(o) => ("done", o),
                Err(e) => ("error", e),
            };
            let output = if output.trim().is_empty() { "(no output)".to_string() } else { output };
            ctx.sink.tool_update(&call.id, status, Some(&output));
            let for_model = if status == "error" { format!("Error: {output}") } else { output };
            push_tool_result(&mut messages, &call.id, &call.name, &for_model);
        }

        if step + 1 == MAX_STEPS {
            ctx.sink.msg.parts.push(Part::Text {
                text: format!("Reached the limit of {MAX_STEPS} tool steps for one turn. Send another message (e.g. \"continue\") to keep going."),
            });
            ctx.sink.flush(true);
        }
    }
    ctx.sink.flush(true);
    Ok(TurnOutcome::default())
}

fn stopped(ctx: &mut TurnCtx) -> TurnOutcome {
    // Any tool still waiting or running is now finished.
    let ids: Vec<String> = ctx
        .sink
        .msg
        .parts
        .iter()
        .filter_map(|p| match p {
            Part::Tool { id, status, .. } if status == "running" || status == "pending_approval" => Some(id.clone()),
            _ => None,
        })
        .collect();
    for id in ids {
        ctx.sink.tool_update(&id, "error", Some("Cancelled by user"));
    }
    ctx.sink.msg.parts.push(Part::Text { text: "Stopped.".into() });
    ctx.sink.flush(true);
    TurnOutcome::default()
}

fn push_tool_result(messages: &mut Vec<Value>, id: &str, name: &str, content: &str) {
    messages.push(json!({"role": "tool", "tool_call_id": id, "name": name, "content": cap_output(content)}));
}

/// Append a message, merging into the previous one if it has the same role
/// (some providers require strictly alternating user/assistant turns).
fn push_merged(messages: &mut Vec<Value>, role: &str, text: String) {
    if let Some(last) = messages.last_mut() {
        if last["role"] == role && last.get("tool_calls").is_none() {
            if let Some(prev) = last["content"].as_str() {
                let merged = format!("{prev}\n\n{text}");
                last["content"] = Value::String(merged);
                return;
            }
        }
    }
    messages.push(json!({"role": role, "content": text}));
}

/// Prior turns as plain user/assistant text, newest kept first within the budget.
fn history_messages(history: &[db::Message]) -> Vec<Value> {
    let mut picked: Vec<(String, String)> = Vec::new();
    let mut used = 0usize;
    for m in history.iter().rev() {
        if m.role != "user" && m.role != "assistant" {
            continue;
        }
        let text = m.text();
        let text = text.trim();
        if text.is_empty() || (m.role == "assistant" && text == "Stopped.") {
            continue;
        }
        if used + text.len() > HISTORY_BUDGET && !picked.is_empty() {
            break;
        }
        used += text.len();
        picked.push((m.role.clone(), text.to_string()));
    }
    picked.reverse();
    // Conversations should start with a user message.
    while picked.first().map(|(r, _)| r == "assistant").unwrap_or(false) {
        picked.remove(0);
    }
    let mut out: Vec<Value> = Vec::new();
    for (role, text) in picked {
        push_merged(&mut out, &role, text);
    }
    out
}

fn tool_schemas() -> Vec<Value> {
    let f = |name: &str, desc: &str, params: Value| {
        json!({"type": "function", "function": {"name": name, "description": desc, "parameters": params}})
    };
    vec![
        f("list_files", "List files and folders in the project (or a subfolder). Skips .git, node_modules, virtualenvs and caches.",
          json!({"type": "object", "properties": {
              "path": {"type": "string", "description": "Folder relative to the project root (default: root)"},
              "depth": {"type": "integer", "description": "Recursion depth 1-4 (default 2)", "minimum": 1, "maximum": 4}
          }})),
        f("read_file", "Read a text file from the project. Returns numbered lines.",
          json!({"type": "object", "properties": {
              "path": {"type": "string", "description": "File path relative to the project root"},
              "offset": {"type": "integer", "description": "1-based line to start at (default 1)", "minimum": 1},
              "limit": {"type": "integer", "description": "Max lines to return (default 400, max 2000)", "minimum": 1}
          }, "required": ["path"]})),
        f("write_file", "Create or overwrite a file in the project with the given content. Parent folders are created.",
          json!({"type": "object", "properties": {
              "path": {"type": "string", "description": "File path relative to the project root"},
              "content": {"type": "string", "description": "Full file content"}
          }, "required": ["path", "content"]})),
        f("edit_file", "Replace one exact occurrence of old_text with new_text in a project file. old_text must match exactly once.",
          json!({"type": "object", "properties": {
              "path": {"type": "string"},
              "old_text": {"type": "string", "description": "Exact text to replace (must be unique in the file)"},
              "new_text": {"type": "string", "description": "Replacement text"}
          }, "required": ["path", "old_text", "new_text"]})),
        f("run_shell", "Run a Windows cmd.exe command in the project folder and return its combined stdout/stderr and exit code.",
          json!({"type": "object", "properties": {
              "command": {"type": "string", "description": "Command line for cmd.exe"},
              "timeout_sec": {"type": "integer", "description": "Timeout in seconds (default 120, max 1800)", "minimum": 1, "maximum": 1800}
          }, "required": ["command"]})),
        f("search_papers", "Search arXiv for papers. Accepts keywords or arXiv ids.",
          json!({"type": "object", "properties": {
              "query": {"type": "string"},
              "max": {"type": "integer", "description": "Max results (default 8, max 25)", "minimum": 1, "maximum": 25}
          }, "required": ["query"]})),
        f("fetch_url", "Fetch a web page (http/https) and return its readable text (truncated to 20k characters).",
          json!({"type": "object", "properties": {"url": {"type": "string"}}, "required": ["url"]})),
        f("launch_run", "Launch a tracked experiment run from a snapshot of the project folder. Metrics printed as `::lf:: {json}` lines are charted.",
          json!({"type": "object", "properties": {
              "backend": {"type": "string", "enum": crate::compute::enabled_backends(), "description": "Compute backend (default: the project's default)"},
              "command": {"type": "string", "description": "Command to run (default: the project's run command)"},
              "note": {"type": "string", "description": "Short description of what this run tests"},
              "gpu": {"type": "boolean", "description": "Request a GPU (default true)"}
          }})),
        f("run_status", "Show the status, metrics and log tail of a run. Without run_id, lists the 5 latest runs of this project.",
          json!({"type": "object", "properties": {"run_id": {"type": "string"}}})),
    ]
}

// ---------------------------------------------------------------------------
// Tool execution
// ---------------------------------------------------------------------------

struct Tools {
    app: AppHandle,
    st: SharedState,
    project: Project,
    chat_id: String,
    /// Canonical project folder (may carry a `\\?\` prefix on Windows).
    root: PathBuf,
    /// `root` without the verbatim prefix: cmd.exe cannot use `\\?\` paths as its cwd.
    root_plain: PathBuf,
    /// fetch_url may reach loopback/private hosts only when the LLM itself is local.
    allow_local_fetch: bool,
}

/// Strip a `\\?\` verbatim prefix when the path is an ordinary drive or UNC path.
fn plain_path(p: &Path) -> PathBuf {
    let s = p.to_string_lossy();
    if let Some(rest) = s.strip_prefix(r"\\?\UNC\") {
        return PathBuf::from(format!(r"\\{rest}"));
    }
    if let Some(rest) = s.strip_prefix(r"\\?\") {
        let b = rest.as_bytes();
        if b.len() >= 2 && b[0].is_ascii_alphabetic() && b[1] == b':' && rest.len() < 260 {
            return PathBuf::from(rest);
        }
    }
    p.to_path_buf()
}

/// Kills the process tree on drop unless disarmed (the tool future can be dropped
/// by the turn's cancel select, and kill_on_drop only kills cmd.exe itself).
struct TreeGuard(Option<u32>);

impl Drop for TreeGuard {
    fn drop(&mut self) {
        if let Some(pid) = self.0.take() {
            crate::proc::kill_tree(pid);
        }
    }
}

fn arg_str<'a>(args: &'a Value, key: &str) -> Option<&'a str> {
    args.get(key).and_then(|v| v.as_str())
}

fn arg_u64(args: &Value, key: &str) -> Option<u64> {
    let v = args.get(key)?;
    v.as_u64()
        .or_else(|| v.as_f64().filter(|f| *f >= 0.0).map(|f| f as u64))
        .or_else(|| v.as_str().and_then(|s| s.trim().parse().ok()))
}

fn arg_bool(args: &Value, key: &str) -> Option<bool> {
    let v = args.get(key)?;
    v.as_bool().or_else(|| v.as_str().map(|s| matches!(s.trim().to_ascii_lowercase().as_str(), "true" | "1" | "yes")))
}

fn require<'a>(args: &'a Value, key: &str) -> Result<&'a str, String> {
    arg_str(args, key).ok_or_else(|| format!("Missing required argument '{key}'"))
}

impl Tools {
    fn new(app: AppHandle, st: SharedState, project: Project, chat_id: String, allow_local_fetch: bool) -> Result<Self, String> {
        let root = Path::new(&project.path).canonicalize().map_err(|_| {
            format!(
                "The project folder \"{}\" does not exist or is not accessible. Fix the path in the project settings.",
                project.path
            )
        })?;
        let root_plain = plain_path(&root);
        Ok(Self { app, st, project, chat_id, root, root_plain, allow_local_fetch })
    }

    /// Resolve a user/model path to an absolute path inside the project folder.
    fn resolve(&self, raw: &str) -> Result<PathBuf, String> {
        let raw = raw.trim().trim_matches('"');
        let input = Path::new(if raw.is_empty() { "." } else { raw });
        let has_prefix = input.components().any(|c| matches!(c, Component::Prefix(_)));
        if !input.is_absolute() && (input.has_root() || has_prefix) {
            return Err(format!("Path \"{raw}\" is ambiguous; use a path relative to the project folder."));
        }
        // Never touch network shares or device paths (\\server\share, \\.\PhysicalDrive0):
        // even an existence check on a UNC path can leak NTLM credentials to the server.
        if let Some(Component::Prefix(p)) = input.components().next() {
            use std::path::Prefix::*;
            let root_is_unc = matches!(
                self.root.components().next(),
                Some(Component::Prefix(rp)) if matches!(rp.kind(), UNC(..) | VerbatimUNC(..))
            );
            let ok = match p.kind() {
                Disk(_) | VerbatimDisk(_) => true,
                UNC(..) | VerbatimUNC(..) => root_is_unc,
                Verbatim(_) | DeviceNS(_) => false,
            };
            if !ok {
                return Err(self.outside(raw));
            }
        }
        let mut norm = if input.is_absolute() { PathBuf::new() } else { self.root.clone() };
        for c in input.components() {
            match c {
                Component::Prefix(_) | Component::RootDir => norm.push(c.as_os_str()),
                Component::CurDir => {}
                Component::ParentDir => {
                    if !norm.pop() {
                        return Err(self.outside(raw));
                    }
                }
                Component::Normal(s) => norm.push(s),
            }
        }
        // Resolve symlinks/junctions via the deepest existing ancestor. symlink_metadata (not
        // exists()) so a dangling link counts as existing: canonicalize then fails instead of
        // a later write following the link outside the project.
        let mut existing = norm.clone();
        let mut rest = Vec::new();
        while std::fs::symlink_metadata(&existing).is_err() {
            match existing.file_name() {
                Some(n) => rest.push(n.to_os_string()),
                None => return Err(self.outside(raw)),
            }
            if !existing.pop() {
                return Err(self.outside(raw));
            }
        }
        let mut full = existing.canonicalize().map_err(|e| format!("Cannot access \"{raw}\": {e}"))?;
        for n in rest.into_iter().rev() {
            full.push(n);
        }
        if !full.starts_with(&self.root) {
            return Err(self.outside(raw));
        }
        Ok(full)
    }

    fn outside(&self, raw: &str) -> String {
        format!("Path \"{raw}\" is outside the project folder. Only files inside {} can be accessed.", self.project.path)
    }

    fn rel(&self, p: &Path) -> String {
        let r = p.strip_prefix(&self.root).unwrap_or(p).to_string_lossy().replace('\\', "/");
        if r.is_empty() { ".".into() } else { r }
    }

    async fn execute(&self, name: &str, args: &Value, cancel: &CancellationToken) -> Result<String, String> {
        match name {
            "list_files" => self.list_files(args),
            "read_file" => self.read_file(args),
            "write_file" => self.write_file(args),
            "edit_file" => self.edit_file(args),
            "run_shell" => self.run_shell(args, cancel).await,
            "search_papers" => self.search_papers(args).await,
            "fetch_url" => self.fetch_url(args).await,
            "launch_run" => self.launch_run(args).await,
            "run_status" => self.run_status(args),
            other => Err(format!(
                "Unknown tool '{other}'. Available: list_files, read_file, write_file, edit_file, run_shell, search_papers, fetch_url, launch_run, run_status."
            )),
        }
    }

    fn list_files(&self, args: &Value) -> Result<String, String> {
        let dir = self.resolve(arg_str(args, "path").unwrap_or("."))?;
        if !dir.is_dir() {
            return Err(format!("\"{}\" is not a folder.", self.rel(&dir)));
        }
        let depth = arg_u64(args, "depth").unwrap_or(2).clamp(1, 4) as usize;
        let mut lines = Vec::new();
        let mut truncated = false;
        let walker = walkdir::WalkDir::new(&dir)
            .min_depth(1)
            .max_depth(depth)
            .sort_by(|a, b| {
                b.file_type().is_dir().cmp(&a.file_type().is_dir()).then_with(|| a.file_name().cmp(b.file_name()))
            })
            .into_iter()
            .filter_entry(|e| !(e.file_type().is_dir() && SKIP_DIRS.iter().any(|s| e.file_name() == *s)));
        for entry in walker {
            let Ok(entry) = entry else { continue };
            if lines.len() >= LIST_MAX_ENTRIES {
                truncated = true;
                break;
            }
            let rel = self.rel(entry.path());
            if entry.file_type().is_dir() {
                lines.push(format!("{rel}/"));
            } else {
                let size = entry.metadata().map(|m| m.len()).unwrap_or(0);
                lines.push(format!("{rel}  ({})", human_size(size)));
            }
        }
        if lines.is_empty() {
            return Ok(format!("{} is empty.", self.rel(&dir)));
        }
        let mut out = lines.join("\n");
        if truncated {
            out.push_str(&format!("\n… (stopped at {LIST_MAX_ENTRIES} entries; list a subfolder or lower depth)"));
        }
        Ok(out)
    }

    fn read_file(&self, args: &Value) -> Result<String, String> {
        let path = self.resolve(require(args, "path")?)?;
        let meta = std::fs::metadata(&path).map_err(|_| format!("File \"{}\" does not exist.", self.rel(&path)))?;
        if meta.is_dir() {
            return Err(format!("\"{}\" is a folder; use list_files.", self.rel(&path)));
        }
        if meta.len() > READ_MAX_BYTES {
            return Err(format!("\"{}\" is {} — too large to read. Use run_shell to inspect parts of it.", self.rel(&path), human_size(meta.len())));
        }
        let bytes = std::fs::read(&path).map_err(|e| format!("Cannot read \"{}\": {e}", self.rel(&path)))?;
        if bytes.iter().take(8192).any(|&b| b == 0) {
            return Err(format!("\"{}\" looks like a binary file ({}).", self.rel(&path), human_size(meta.len())));
        }
        let text = String::from_utf8_lossy(&bytes);
        let all: Vec<&str> = text.lines().collect();
        let total = all.len();
        if total == 0 {
            return Ok(format!("{} is empty.", self.rel(&path)));
        }
        let offset = arg_u64(args, "offset").unwrap_or(1).max(1) as usize;
        let limit = arg_u64(args, "limit").unwrap_or(READ_DEFAULT_LINES as u64).clamp(1, READ_MAX_LINES as u64) as usize;
        if offset > total {
            return Err(format!("offset {offset} is past the end of the file ({total} lines)."));
        }
        let end = (offset - 1 + limit).min(total);
        let mut out = String::new();
        for (i, line) in all[offset - 1..end].iter().enumerate() {
            let line = if line.chars().count() > 2000 {
                format!("{}… [line truncated]", line.chars().take(2000).collect::<String>())
            } else {
                line.to_string()
            };
            out.push_str(&format!("{:>6}\t{}\n", offset + i, line));
        }
        if offset > 1 || end < total {
            out.push_str(&format!("[lines {offset}-{end} of {total}; use offset/limit to read more]"));
        }
        Ok(out)
    }

    fn write_file(&self, args: &Value) -> Result<String, String> {
        let path = self.resolve(require(args, "path")?)?;
        let content = require(args, "content")?;
        if path.is_dir() {
            return Err(format!("\"{}\" is a folder.", self.rel(&path)));
        }
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).map_err(|e| format!("Cannot create folder for \"{}\": {e}", self.rel(&path)))?;
        }
        let existed = path.exists();
        std::fs::write(&path, content).map_err(|e| format!("Cannot write \"{}\": {e}", self.rel(&path)))?;
        Ok(format!(
            "{} {} ({} lines, {}).",
            if existed { "Overwrote" } else { "Created" },
            self.rel(&path),
            content.lines().count(),
            human_size(content.len() as u64)
        ))
    }

    fn edit_file(&self, args: &Value) -> Result<String, String> {
        let path = self.resolve(require(args, "path")?)?;
        let old = require(args, "old_text")?;
        let new = require(args, "new_text")?;
        if old.is_empty() {
            return Err("old_text is empty. Use write_file to create a file.".into());
        }
        let text = std::fs::read_to_string(&path)
            .map_err(|e| format!("Cannot read \"{}\" as UTF-8 text: {e}", self.rel(&path)))?;
        let mut old_s = old.to_string();
        let mut new_s = new.to_string();
        let mut count = text.matches(&old_s).count();
        // Tolerate LF-vs-CRLF differences.
        if count == 0 && text.contains("\r\n") && !old.contains("\r\n") {
            let alt = old.replace('\n', "\r\n");
            let c = text.matches(&alt).count();
            if c > 0 {
                old_s = alt;
                new_s = new.replace("\r\n", "\n").replace('\n', "\r\n");
                count = c;
            }
        }
        match count {
            0 => Err(format!(
                "old_text was not found in \"{}\". Read the file again and copy the exact text (whitespace matters).",
                self.rel(&path)
            )),
            1 => {
                let updated = text.replacen(&old_s, &new_s, 1);
                std::fs::write(&path, &updated).map_err(|e| format!("Cannot write \"{}\": {e}", self.rel(&path)))?;
                let line = text[..text.find(&old_s).unwrap_or(0)].matches('\n').count() + 1;
                Ok(format!("Edited {} at line {line} (-{} / +{} lines).", self.rel(&path), old_s.lines().count(), new_s.lines().count()))
            }
            n => Err(format!(
                "old_text matches {n} places in \"{}\". Include more surrounding lines so it is unique.",
                self.rel(&path)
            )),
        }
    }

    async fn run_shell(&self, args: &Value, cancel: &CancellationToken) -> Result<String, String> {
        let command = require(args, "command")?.trim().to_string();
        if command.is_empty() {
            return Err("command is empty".into());
        }
        let timeout = arg_u64(args, "timeout_sec").unwrap_or(SHELL_DEFAULT_TIMEOUT).clamp(1, SHELL_MAX_TIMEOUT);

        #[cfg(windows)]
        let mut cmd = {
            let mut c = crate::proc::command("cmd.exe");
            c.args(["/d", "/s", "/c"]);
            c.raw_arg(format!("\"{command}\""));
            c
        };
        #[cfg(not(windows))]
        let mut cmd = {
            let mut c = crate::proc::command("sh");
            c.args(["-c", &command]);
            c
        };
        cmd.current_dir(&self.root_plain)
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            .env("PYTHONUNBUFFERED", "1")
            .env("PYTHONIOENCODING", "utf-8")
            .kill_on_drop(true);
        let mut child = cmd.spawn().map_err(|e| format!("Failed to start the shell: {e}"))?;
        let pid = child.id();
        let mut guard = TreeGuard(pid);

        let buf = Arc::new(Mutex::new(Vec::<u8>::new()));
        let mut readers = Vec::new();
        if let Some(out) = child.stdout.take() {
            readers.push(tokio::spawn(pump(out, buf.clone())));
        }
        if let Some(err) = child.stderr.take() {
            readers.push(tokio::spawn(pump(err, buf.clone())));
        }

        enum End {
            Exited(Option<i32>),
            TimedOut,
            Cancelled,
            Failed(String),
        }
        let end = tokio::select! {
            s = child.wait() => match s {
                Ok(s) => End::Exited(s.code()),
                Err(e) => End::Failed(e.to_string()),
            },
            _ = tokio::time::sleep(Duration::from_secs(timeout)) => End::TimedOut,
            _ = cancel.cancelled() => End::Cancelled,
        };
        if matches!(end, End::Exited(_)) {
            // The pid is gone and may be reused; don't kill it later.
            guard.0 = None;
        } else {
            if let Some(pid) = guard.0.take() {
                crate::proc::kill_tree(pid);
            }
            let _ = child.kill().await;
        }
        for r in readers {
            let _ = tokio::time::timeout(Duration::from_secs(3), r).await;
        }
        let output = {
            let b = buf.lock().unwrap();
            String::from_utf8_lossy(&b).trim_end().to_string()
        };
        let output = cap_output(&output);
        let body = if output.is_empty() { "(no output)".to_string() } else { output };
        match end {
            End::Exited(Some(0)) => Ok(format!("{body}\n[exit code 0]")),
            End::Exited(Some(code)) => Err(format!("{body}\n[exit code {code}]")),
            End::Exited(None) => Err(format!("{body}\n[process terminated]")),
            End::TimedOut => Err(format!("{body}\n[timed out after {timeout} s; the process tree was killed. Use launch_run for long jobs.]")),
            End::Cancelled => Err(format!("{body}\n[cancelled by user]")),
            End::Failed(e) => Err(format!("{body}\n[failed waiting for process: {e}]")),
        }
    }

    async fn search_papers(&self, args: &Value) -> Result<String, String> {
        let query = require(args, "query")?.trim().to_string();
        if query.is_empty() {
            return Err("query is empty".into());
        }
        let max = arg_u64(args, "max").unwrap_or(8).clamp(1, 25) as u32;
        let papers = crate::lit::search_arxiv(&self.st, &query, max).await.map_err(|e| format!("{e:#}"))?;
        if papers.is_empty() {
            return Ok(format!("No arXiv results for \"{query}\". Try broader or different keywords."));
        }
        let mut out = String::new();
        for (i, p) in papers.iter().enumerate() {
            let mut authors = p.authors.iter().take(4).cloned().collect::<Vec<_>>().join(", ");
            if p.authors.len() > 4 {
                authors.push_str(" et al.");
            }
            let summary: String = if p.summary.chars().count() > 500 {
                format!("{}…", p.summary.chars().take(500).collect::<String>())
            } else {
                p.summary.clone()
            };
            out.push_str(&format!(
                "{}. [arXiv:{}] {} ({})\n   {}\n   {}\n   {}\n\n",
                i + 1,
                p.id,
                p.title,
                p.published,
                authors,
                p.url,
                summary
            ));
        }
        Ok(out.trim_end().to_string())
    }

    async fn fetch_url(&self, args: &Value) -> Result<String, String> {
        let raw = require(args, "url")?.trim();
        let mut url = url::Url::parse(raw).map_err(|e| format!("Invalid URL \"{raw}\": {e}"))?;
        // Follow redirects by hand so every hop is re-checked (a public page must not
        // redirect us into 127.0.0.1 or the LAN).
        let mut hops = 0;
        let resp = loop {
            let client = self.fetch_client(&url).await?;
            let resp = client
                .get(url.clone())
                .timeout(Duration::from_secs(30))
                .header("Accept", "text/html,application/xhtml+xml,text/plain,application/json;q=0.9,*/*;q=0.5")
                .send()
                .await
                .map_err(|e| if e.is_timeout() { format!("Timed out fetching {url}") } else { format!("Could not fetch {url}: {e}") })?;
            if resp.status().is_redirection() {
                if let Some(loc) = resp.headers().get(reqwest::header::LOCATION).and_then(|v| v.to_str().ok()) {
                    hops += 1;
                    if hops > 5 {
                        return Err(format!("Too many redirects fetching {raw}"));
                    }
                    url = url.join(loc).map_err(|e| format!("Bad redirect from {url}: {e}"))?;
                    continue;
                }
            }
            break resp;
        };
        let status = resp.status();
        let ctype = resp
            .headers()
            .get(reqwest::header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .to_ascii_lowercase();
        let final_url = resp.url().to_string();
        let mut bytes = Vec::new();
        let mut stream = resp.bytes_stream();
        let mut cut = false;
        while let Some(chunk) = stream.next().await {
            let chunk = chunk.map_err(|e| format!("Download of {url} failed: {e}"))?;
            bytes.extend_from_slice(&chunk);
            if bytes.len() > FETCH_MAX_BYTES {
                bytes.truncate(FETCH_MAX_BYTES);
                cut = true;
                break;
            }
        }
        if !status.is_success() {
            let snippet: String = String::from_utf8_lossy(&bytes).chars().take(300).collect();
            return Err(format!("HTTP {} from {final_url}: {}", status.as_u16(), snippet.split_whitespace().collect::<Vec<_>>().join(" ")));
        }
        let textual = ctype.is_empty()
            || ctype.starts_with("text/")
            || ctype.contains("json")
            || ctype.contains("xml")
            || ctype.contains("javascript");
        if !textual {
            let hint = if ctype.contains("pdf") { " For arXiv papers, fetch the /abs/ page instead of the PDF." } else { "" };
            return Err(format!("{final_url} returned non-text content ({ctype}, {}).{hint}", human_size(bytes.len() as u64)));
        }
        let body = String::from_utf8_lossy(&bytes).to_string();
        let is_html = ctype.contains("html") || (ctype.is_empty() && body.trim_start().starts_with('<'));
        let text = if is_html { html_to_text(&body) } else { body };
        let mut text = text.trim().to_string();
        let total = text.chars().count();
        if total > FETCH_MAX_CHARS {
            text = text.chars().take(FETCH_MAX_CHARS).collect();
            text.push_str(&format!("\n\n… [truncated: showing {FETCH_MAX_CHARS} of {total} characters]"));
        } else if cut {
            text.push_str("\n\n… [download truncated at 3 MB]");
        }
        Ok(format!("URL: {final_url}\n\n{text}"))
    }

    /// Validate one fetch target and build a no-redirect client pinned to the checked
    /// addresses (so DNS cannot change between the check and the connect).
    async fn fetch_client(&self, url: &url::Url) -> Result<reqwest::Client, String> {
        if !matches!(url.scheme(), "http" | "https") {
            return Err("Only http:// and https:// URLs can be fetched.".into());
        }
        let port = url.port_or_known_default().unwrap_or(80);
        let blocked = || {
            format!(
                "Refusing to fetch {url}: it points to this computer or a private network. \
                 fetch_url only reaches public web pages (local addresses are allowed only with a local LLM provider)."
            )
        };
        let mut builder = reqwest::Client::builder()
            .user_agent(concat!("LabForge/", env!("CARGO_PKG_VERSION")))
            .connect_timeout(Duration::from_secs(20))
            .redirect(reqwest::redirect::Policy::none());
        match url.host() {
            None => return Err(format!("URL {url} has no host.")),
            Some(url::Host::Ipv4(ip)) => {
                if !self.allow_local_fetch && !is_public_ip(std::net::IpAddr::V4(ip)) {
                    return Err(blocked());
                }
            }
            Some(url::Host::Ipv6(ip)) => {
                if !self.allow_local_fetch && !is_public_ip(std::net::IpAddr::V6(ip)) {
                    return Err(blocked());
                }
            }
            Some(url::Host::Domain(d)) => {
                let lower = d.trim_end_matches('.').to_ascii_lowercase();
                if !self.allow_local_fetch && (lower == "localhost" || lower.ends_with(".localhost")) {
                    return Err(blocked());
                }
                let addrs: Vec<std::net::SocketAddr> = tokio::net::lookup_host((d, port))
                    .await
                    .map_err(|e| format!("Could not resolve {d}: {e}"))?
                    .collect();
                if addrs.is_empty() {
                    return Err(format!("Could not resolve {d}."));
                }
                if !self.allow_local_fetch {
                    if addrs.iter().any(|a| !is_public_ip(a.ip())) {
                        return Err(blocked());
                    }
                    builder = builder.resolve_to_addrs(d, &addrs);
                }
            }
        }
        builder.build().map_err(|e| format!("Could not create an HTTP client: {e}"))
    }

    async fn launch_run(&self, args: &Value) -> Result<String, String> {
        let input = LaunchInput {
            project_id: self.project.id.clone(),
            backend: arg_str(args, "backend").map(|s| s.trim().to_ascii_lowercase()).filter(|s| !s.is_empty()),
            command: arg_str(args, "command").map(|s| s.to_string()).filter(|s| !s.trim().is_empty()),
            chat_id: Some(self.chat_id.clone()),
            gpu: arg_bool(args, "gpu"),
            note: arg_str(args, "note").map(|s| s.to_string()).filter(|s| !s.trim().is_empty()),
        };
        let run = compute::launch_run(self.app.clone(), self.st.clone(), input).await.map_err(|e| format!("{e:#}"))?;
        let desc = compute::describe(&self.st, &run);
        if run.status == "failed" {
            return Err(format!("The run failed to launch.\n{desc}"));
        }
        let mut out = format!("Launched run {}.\n{desc}", run.id);
        if run.status == "waiting_user" {
            out.push_str("\nThe user must open the Colab notebook and press Run all before it starts.");
        }
        out.push_str(&format!("\nUse run_status with run_id \"{}\" to check progress.", run.id));
        Ok(out)
    }

    fn run_status(&self, args: &Value) -> Result<String, String> {
        if let Some(id) = arg_str(args, "run_id").map(str::trim).filter(|s| !s.is_empty()) {
            let run = compute::get_run(&self.st, id).map_err(|_| format!("Run \"{id}\" not found."))?;
            if run.project_id != self.project.id {
                return Err(format!("Run \"{id}\" belongs to a different project."));
            }
            return Ok(compute::describe(&self.st, &run));
        }
        let runs = compute::list_runs(&self.st, Some(&self.project.id)).map_err(|e| format!("{e:#}"))?;
        if runs.is_empty() {
            return Ok("This project has no runs yet. Use launch_run to start one.".into());
        }
        let now = db::now_ms();
        let mut out = format!("Latest runs ({} total in project):\n", runs.len());
        for r in runs.iter().take(5) {
            let metrics = if r.metrics.is_empty() { String::new() } else { format!(" metrics={}", Value::Object(r.metrics.clone())) };
            let note = r.note.as_deref().filter(|n| !n.is_empty()).map(|n| format!(" \"{n}\"")).unwrap_or_default();
            out.push_str(&format!(
                "- {} [{}] {}{} exit={} created {} ago{}\n  command: {}\n",
                r.id,
                r.status,
                r.backend,
                note,
                r.exit_code.map(|c| c.to_string()).unwrap_or_else(|| "-".into()),
                ago(now - r.created_at),
                metrics,
                r.command
            ));
        }
        out.push_str("Pass run_id for details and the log tail.");
        Ok(out)
    }
}

async fn pump<R: tokio::io::AsyncRead + Unpin>(mut r: R, buf: Arc<Mutex<Vec<u8>>>) {
    let mut chunk = [0u8; 8192];
    loop {
        match r.read(&mut chunk).await {
            Ok(0) | Err(_) => break,
            Ok(n) => {
                let mut b = buf.lock().unwrap();
                if b.len() < SHELL_MAX_CAPTURE {
                    b.extend_from_slice(&chunk[..n]);
                }
            }
        }
    }
}

/// Globally routable unicast address (not loopback, private, link-local, CGNAT, etc.).
fn is_public_ip(ip: std::net::IpAddr) -> bool {
    use std::net::IpAddr;
    match ip {
        IpAddr::V4(v4) => {
            let o = v4.octets();
            !(v4.is_loopback()
                || v4.is_private()
                || v4.is_link_local()
                || v4.is_unspecified()
                || v4.is_broadcast()
                || v4.is_documentation()
                || v4.is_multicast()
                || o[0] == 0
                || (o[0] == 100 && (o[1] & 0xC0) == 64) // 100.64.0.0/10 CGNAT
                || (o[0] == 192 && o[1] == 0 && o[2] == 0) // 192.0.0.0/24
                || (o[0] == 198 && (o[1] & 0xFE) == 18) // 198.18.0.0/15 benchmarking
                || o[0] >= 240)
        }
        IpAddr::V6(v6) => {
            if let Some(v4) = v6.to_ipv4_mapped() {
                return is_public_ip(IpAddr::V4(v4));
            }
            let s = v6.segments();
            // NAT64 (64:ff9b::/96) embeds an IPv4 address.
            if s[0] == 0x64 && s[1] == 0xff9b && s[2..6].iter().all(|x| *x == 0) {
                let v4 = std::net::Ipv4Addr::new((s[6] >> 8) as u8, s[6] as u8, (s[7] >> 8) as u8, s[7] as u8);
                return is_public_ip(IpAddr::V4(v4));
            }
            !(v6.is_loopback()
                || v6.is_unspecified()
                || v6.is_multicast()
                || (s[0] & 0xfe00) == 0xfc00 // unique local fc00::/7
                || (s[0] & 0xffc0) == 0xfe80 // link-local fe80::/10
                || (s[0] & 0xffc0) == 0xfec0 // site-local fec0::/10
                || (s[0] == 0 && s[1] == 0 && s[2] == 0 && s[3] == 0 && s[4] == 0 && s[5] == 0)) // IPv4-compatible ::/96
        }
    }
}

fn human_size(n: u64) -> String {
    const K: f64 = 1024.0;
    let f = n as f64;
    if f < K {
        format!("{n} B")
    } else if f < K * K {
        format!("{:.1} KB", f / K)
    } else if f < K * K * K {
        format!("{:.1} MB", f / K / K)
    } else {
        format!("{:.1} GB", f / K / K / K)
    }
}

fn ago(ms: i64) -> String {
    let s = (ms / 1000).max(0);
    if s < 60 {
        format!("{s}s")
    } else if s < 3600 {
        format!("{}m", s / 60)
    } else if s < 86_400 {
        format!("{}h", s / 3600)
    } else {
        format!("{}d", s / 86_400)
    }
}

static RE_DROP: Lazy<regex::Regex> = Lazy::new(|| {
    regex::Regex::new(
        r"(?is)<script\b.*?</script\s*>|<style\b.*?</style\s*>|<noscript\b.*?</noscript\s*>|<svg\b.*?</svg\s*>|<head\b.*?</head\s*>|<!--.*?-->",
    )
    .unwrap()
});
static RE_BLOCK: Lazy<regex::Regex> = Lazy::new(|| {
    regex::Regex::new(r"(?i)</?(?:p|div|br|li|ul|ol|h[1-6]|tr|td|th|table|section|article|header|footer|nav|main|pre|blockquote|figure|figcaption|hr|dt|dd)\b[^>]*>").unwrap()
});
static RE_TAG: Lazy<regex::Regex> = Lazy::new(|| regex::Regex::new(r"(?s)<[^>]*>").unwrap());
static RE_TITLE: Lazy<regex::Regex> = Lazy::new(|| regex::Regex::new(r"(?is)<title\b[^>]*>(.*?)</title\s*>").unwrap());
static RE_NUM_ENT: Lazy<regex::Regex> = Lazy::new(|| regex::Regex::new(r"&#(x[0-9a-fA-F]+|[0-9]+);").unwrap());

fn decode_entities(s: &str) -> String {
    let s = RE_NUM_ENT.replace_all(s, |c: &regex::Captures| {
        let v = &c[1];
        let n = if let Some(h) = v.strip_prefix('x').or_else(|| v.strip_prefix('X')) {
            u32::from_str_radix(h, 16).ok()
        } else {
            v.parse().ok()
        };
        n.and_then(char::from_u32).map(|c| c.to_string()).unwrap_or_default()
    });
    s.replace("&nbsp;", " ")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&#39;", "'")
        .replace("&apos;", "'")
        .replace("&mdash;", "—")
        .replace("&ndash;", "–")
        .replace("&hellip;", "…")
        .replace("&amp;", "&")
}

/// Crude HTML → readable text.
fn html_to_text(html: &str) -> String {
    let title = RE_TITLE.captures(html).map(|c| decode_entities(c[1].trim())).unwrap_or_default();
    let s = RE_DROP.replace_all(html, " ");
    let s = RE_BLOCK.replace_all(&s, "\n");
    let s = RE_TAG.replace_all(&s, "");
    let s = decode_entities(&s);
    let mut out = String::new();
    if !title.is_empty() {
        out.push_str(&format!("Title: {}\n\n", title.split_whitespace().collect::<Vec<_>>().join(" ")));
    }
    let mut blank = false;
    for line in s.lines() {
        let l = line.split_whitespace().collect::<Vec<_>>().join(" ");
        if l.is_empty() {
            if !blank && !out.is_empty() {
                out.push('\n');
            }
            blank = true;
        } else {
            out.push_str(&l);
            out.push('\n');
            blank = false;
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn html_strip() {
        let t = html_to_text("<html><head><title>T &amp; X</title><style>a{}</style></head><body><p>Hello&nbsp;<b>world</b></p><script>x()</script><div>2 &lt; 3</div></body></html>");
        assert!(t.contains("Title: T & X"));
        assert!(t.contains("Hello world"));
        assert!(t.contains("2 < 3"));
        assert!(!t.contains("x()"));
    }

    #[test]
    fn public_ip_rules() {
        let p = |s: &str| is_public_ip(s.parse().unwrap());
        assert!(p("8.8.8.8"));
        assert!(p("2606:4700::1111"));
        for s in ["127.0.0.1", "10.1.2.3", "192.168.1.1", "172.16.0.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "::1", "fe80::1", "fd00::1", "::ffff:127.0.0.1", "64:ff9b::a00:1"] {
            assert!(!p(s), "{s} should be blocked");
        }
    }

    #[test]
    fn plain_path_strips_verbatim() {
        assert_eq!(plain_path(Path::new(r"\\?\C:\proj")), PathBuf::from(r"C:\proj"));
        assert_eq!(plain_path(Path::new(r"\\?\UNC\srv\share\p")), PathBuf::from(r"\\srv\share\p"));
        assert_eq!(plain_path(Path::new(r"C:\proj")), PathBuf::from(r"C:\proj"));
    }

    #[test]
    fn history_merges_and_starts_with_user() {
        let mk = |role: &str, text: &str| db::Message {
            id: "m".into(),
            chat_id: "c".into(),
            role: role.into(),
            parts: vec![Part::Text { text: text.into() }],
            created_at: 0,
        };
        let h = vec![mk("assistant", "hi"), mk("user", "a"), mk("user", "b"), mk("assistant", ""), mk("assistant", "ok")];
        let m = history_messages(&h);
        assert_eq!(m.len(), 2);
        assert_eq!(m[0]["content"], "a\n\nb");
        assert_eq!(m[1]["role"], "assistant");
    }
}
