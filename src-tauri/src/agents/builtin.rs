//! Built-in research agent: OpenAI-compatible tool-calling loop.
use crate::chats::{TurnCtx, TurnOutcome};

pub async fn run_turn(mut ctx: TurnCtx) -> anyhow::Result<TurnOutcome> { ctx.sink.error("builtin agent not implemented"); anyhow::bail!("not implemented") }
