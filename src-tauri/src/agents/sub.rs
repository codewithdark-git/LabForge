//! Sub-agents: a nested tool loop with its own context and a read-only tool set, used by the
//! `delegate` tool. The parent only sees the final answer, which keeps its context small
//! (research and code exploration are the token-heavy parts of a turn). Progress lines are
//! streamed into the parent's tool card.
use serde_json::{json, Value};
use tokio_util::sync::CancellationToken;

use super::builtin::{tool_schemas, Tools};
use super::skills::AgentDef;
use crate::llm::{self, Provider};
use crate::state::SharedState;

/// Tool steps one sub-agent may take.
const SUB_MAX_STEPS: usize = 14;
/// Characters of one tool result the sub-agent sees.
const SUB_RESULT_CAP: usize = 12_000;
/// Characters of the answer returned to the parent.
const ANSWER_CAP: usize = 8_000;

fn cap(s: &str, n: usize) -> String {
    if s.chars().count() <= n {
        return s.to_string();
    }
    format!("{}\n[... truncated]", s.chars().take(n).collect::<String>())
}

fn one_line(args: &Value) -> String {
    for k in ["query", "path", "url", "paper", "dataset", "name", "run_id"] {
        if let Some(v) = args.get(k).and_then(Value::as_str) {
            return v.chars().take(80).collect();
        }
    }
    String::new()
}

/// Run one sub-agent to completion. `progress` receives the running log after every step.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn run(
    tools: &Tools,
    st: &SharedState,
    provider: &Provider,
    model: &str,
    def: &AgentDef,
    task: &str,
    cancel: &CancellationToken,
    mut progress: impl FnMut(&str),
) -> Result<String, String> {
    let schemas: Vec<Value> =
        tool_schemas().into_iter().filter(|t| def.tools.iter().any(|n| t["function"]["name"] == n.as_str())).collect();
    let system = format!(
        "{}\n\nYou are the \"{}\" sub-agent inside LabForge, working for the main research agent on project \"{}\" \
         (folder {}). You cannot change files or launch runs. Work efficiently (at most {SUB_MAX_STEPS} tool steps), \
         then reply with your final answer only: it is returned verbatim to the main agent, so make it self-contained \
         and cite sources (arXiv ids, Hub repo ids, file paths with line numbers).",
        def.prompt,
        def.name,
        tools.project_name(),
        tools.project_path()
    );
    let mut messages = vec![json!({"role": "system", "content": system}), json!({"role": "user", "content": task})];
    let mut log = String::new();
    for step in 0..=SUB_MAX_STEPS {
        if cancel.is_cancelled() {
            return Err("Cancelled".into());
        }
        let tool_slice: &[Value] = if step < SUB_MAX_STEPS { &schemas } else { &[] };
        if step == SUB_MAX_STEPS {
            messages.push(json!({"role": "user", "content": "Step limit reached. Write your final answer now from what you found."}));
        }
        let c = llm::stream_chat_guarded(st, provider, model, &messages, tool_slice, cancel, |_| {})
            .await
            .map_err(|e| format!("{e:#}"))?;
        if c.tool_calls.is_empty() {
            let answer = c.content.trim();
            if answer.is_empty() {
                return Err("The sub-agent returned an empty answer.".into());
            }
            return Ok(cap(answer, ANSWER_CAP));
        }
        let calls: Vec<Value> = c
            .tool_calls
            .iter()
            .map(|t| json!({"id": t.id, "type": "function", "function": {"name": t.name, "arguments": if serde_json::from_str::<Value>(&t.arguments).map(|v| v.is_object()).unwrap_or(false) { t.arguments.clone() } else { "{}".to_string() }}}))
            .collect();
        let content = if c.content.trim().is_empty() { Value::Null } else { Value::String(c.content.clone()) };
        messages.push(json!({"role": "assistant", "content": content, "tool_calls": calls}));
        for t in &c.tool_calls {
            let args: Value = serde_json::from_str(&t.arguments).ok().filter(Value::is_object).unwrap_or_else(|| json!({}));
            let allowed = def.tools.iter().any(|n| n == &t.name);
            let result = if allowed {
                tokio::select! {
                    r = tools.execute(&t.name, &args, cancel) => r,
                    _ = cancel.cancelled() => Err("Cancelled".into()),
                }
            } else {
                Err(format!("The {} sub-agent cannot use {}.", def.name, t.name))
            };
            let (mark, text) = match result {
                Ok(o) => ("✓", o),
                Err(e) => ("✗", format!("Error: {e}")),
            };
            log.push_str(&format!("{mark} {} {}\n", t.name, one_line(&args)));
            progress(&log);
            messages.push(json!({"role": "tool", "tool_call_id": t.id, "name": t.name, "content": cap(&text, SUB_RESULT_CAP)}));
        }
    }
    Err("The sub-agent did not finish.".into())
}
