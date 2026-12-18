//! Sub-agents: a nested tool loop with its own context, tools and model, used by the `delegate` tool.
//! The parent only sees the final answer, which keeps its context small (research and code exploration
//! are the token-heavy parts of a turn). Lookups are streamed as lines into the parent's tool card;
//! a call that writes or runs something is its own step in the chat, under the chat's approval rules.
//! An agent set to run on an installed CLI (Pi, Codex, …) is handed over to [`super::external`].
use serde_json::{json, Value};
use tokio_util::sync::CancellationToken;

use super::builtin::{guarded, tool_schemas, Gate, Tools, GATED};
use super::skills::{Access, AgentDef};
use crate::chats::TurnSink;
use crate::llm::{self, Provider};

/// Tool steps one sub-agent may take at the chat's effort level.
fn sub_max_steps(effort: &str) -> usize {
    match effort {
        "low" => 8,
        "high" => 20,
        "xhigh" => 28,
        "ultra" => 40,
        _ => 14,
    }
}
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
    for k in ["query", "path", "url", "command", "paper", "dataset", "name", "run_id"] {
        if let Some(v) = args.get(k).and_then(Value::as_str) {
            return v.chars().take(80).collect();
        }
    }
    String::new()
}

/// Run one sub-agent to completion; `call_id` is the delegate step in `sink` that shows its progress.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn run(
    tools: &Tools,
    gate: &Gate,
    provider: &Provider,
    model: &str,
    effort: &str,
    def: &AgentDef,
    task: &str,
    cancel: &CancellationToken,
    sink: &mut TurnSink,
    call_id: &str,
) -> Result<String, String> {
    let st = tools.state();
    if let Some(cli) = &def.runs_on {
        let (tx, mut rx) = tokio::sync::watch::channel(String::new());
        let run = super::external::run_task(tools.app(), st, cli, tools.project(), def, task, cancel, move |log| {
            let _ = tx.send(log);
        });
        tokio::pin!(run);
        return loop {
            tokio::select! {
                r = &mut run => break r.map(|a| cap(&a, ANSWER_CAP)),
                Ok(()) = rx.changed() => {
                    let log = rx.borrow_and_update().clone();
                    sink.tool_update(call_id, "running", Some(&log));
                }
            }
        };
    }
    // The agent's own provider and model, else the chat's.
    let own = def.provider_id.as_deref().map(|id| llm::get_provider(st, id)).transpose().map_err(|e| e.to_string())?;
    let model = match (&def.model, &own) {
        (Some(m), _) => m.clone(),
        (None, Some(p)) if p.id != provider.id => {
            p.default_model.clone().filter(|m| !m.is_empty()).ok_or_else(|| format!("The {} agent uses {}, which has no default model. Pick a model for the agent.", def.name, p.name))?
        }
        _ => model.to_string(),
    };
    let (provider, model) = (own.as_ref().unwrap_or(provider), model.as_str());
    let max_steps = sub_max_steps(effort);
    let schemas: Vec<Value> =
        tool_schemas().into_iter().filter(|t| def.tools.iter().any(|n| t["function"]["name"] == n.as_str())).collect();
    let system = format!(
        "{}\n\nYou are the \"{}\" sub-agent inside Labmoss, working for the main research agent on project \"{}\" \
         (folder {}). {} Work efficiently (at most {max_steps} tool steps), \
         then reply with your final answer only: it is returned verbatim to the main agent, so make it self-contained \
         and cite sources (arXiv ids, Hub repo ids, file paths with line numbers).",
        def.prompt,
        def.name,
        tools.project_name(),
        tools.project_path(),
        match def.access() {
            Access::Read => "You cannot change files or launch runs.",
            Access::Write => "You can edit project files but not run anything.",
            Access::Run => "Commands run on this Windows PC; the user may have to approve them.",
        }
    );
    let mut messages = vec![json!({"role": "system", "content": system}), json!({"role": "user", "content": task})];
    let mut log = String::new();
    for step in 0..=max_steps {
        if cancel.is_cancelled() {
            return Err("Cancelled".into());
        }
        let tool_slice: &[Value] = if step < max_steps { &schemas } else { &[] };
        if step == max_steps {
            messages.push(json!({"role": "user", "content": "Step limit reached. Write your final answer now from what you found."}));
        }
        let c = llm::stream_chat_guarded_effort(st, provider, model, &messages, tool_slice, Some(effort), cancel, |_| {})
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
            // Anything that changes something is a step of its own, with the main agent's rules.
            if allowed && GATED.contains(&t.name.as_str()) {
                let id = format!("{call_id}-{step}-{}", t.id);
                sink.tool_start(&id, &t.name, &serde_json::to_string_pretty(&args).unwrap_or_default());
                let Some(text) = guarded(sink, tools, gate, &id, &t.name, &args, cancel).await else { return Err("Cancelled".into()) };
                log.push_str(&format!("{} {} {}\n", if text.starts_with("Error") || text.starts_with("User denied") { "✗" } else { "✓" }, t.name, one_line(&args)));
                sink.tool_update(call_id, "running", Some(&log));
                messages.push(json!({"role": "tool", "tool_call_id": t.id, "name": t.name, "content": cap(&text, SUB_RESULT_CAP)}));
                continue;
            }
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
            sink.tool_update(call_id, "running", Some(&log));
            messages.push(json!({"role": "tool", "tool_call_id": t.id, "name": t.name, "content": cap(&text, SUB_RESULT_CAP)}));
        }
    }
    Err("The sub-agent did not finish.".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn step_limit_grows_with_effort() {
        let steps: Vec<usize> = ["low", "medium", "high", "xhigh", "ultra"].iter().map(|e| sub_max_steps(e)).collect();
        assert_eq!(steps, [8, 14, 20, 28, 40]);
        assert_eq!(sub_max_steps(""), 14);
    }
}
