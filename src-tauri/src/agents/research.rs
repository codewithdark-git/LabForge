//! Research memory: the experiment archive, the project's research goal and distilled lessons.
//!
//! This is LabForge's recursive self-improvement loop. Every experiment (a run plus the idea
//! behind it) is archived with its metric; keep / discard is decided by the metric against the
//! goal, never by the model. The archive, the best result and the lessons go into every agent
//! prompt of the project, so later chats build on what earlier ones learned. Parent selection
//! follows the archive-based methods (Darwin Gödel Machine, ShinkaEvolve, AIDE): prefer strong
//! experiments that have few children yet, and show a couple of other ideas for diversity.
use anyhow::{anyhow, bail, Result};
use rusqlite::params;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::State;

use crate::commands::CmdResult;
use crate::compute;
use crate::db::{self, Project, ResearchGoal};
use crate::state::{AppState, SharedState};

/// Lessons shown in prompts.
const PROMPT_LESSONS: usize = 12;
/// Distill lessons every this many recorded experiments.
pub const DISTILL_EVERY: usize = 5;
/// AutoResearch experiment budget per chat when the goal sets none.
pub const DEFAULT_MAX_RUNS: u32 = 20;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Experiment {
    pub id: String,
    pub project_id: String,
    pub run_id: Option<String>,
    pub parent_id: Option<String>,
    pub chat_id: Option<String>,
    pub hypothesis: String,
    pub change: String,
    pub metric: Option<f64>,
    /// "keep" | "discard" | "crash" | "baseline"
    pub status: String,
    pub lesson: String,
    pub created_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Lesson {
    pub id: String,
    pub text: String,
    pub experiment_id: Option<String>,
    pub created_at: i64,
}

const EXP_COLS: &str = "id,project_id,run_id,parent_id,chat_id,hypothesis,change,metric,status,lesson,created_at";

fn row_exp(r: &rusqlite::Row) -> rusqlite::Result<Experiment> {
    Ok(Experiment {
        id: r.get(0)?,
        project_id: r.get(1)?,
        run_id: r.get(2)?,
        parent_id: r.get(3)?,
        chat_id: r.get(4)?,
        hypothesis: r.get::<_, Option<String>>(5)?.unwrap_or_default(),
        change: r.get::<_, Option<String>>(6)?.unwrap_or_default(),
        metric: r.get(7)?,
        status: r.get(8)?,
        lesson: r.get::<_, Option<String>>(9)?.unwrap_or_default(),
        created_at: r.get::<_, Option<i64>>(10)?.unwrap_or(0),
    })
}

/// Oldest first.
pub fn list(st: &AppState, project_id: &str) -> Result<Vec<Experiment>> {
    let db = st.db.lock().unwrap();
    let mut stmt = db.prepare(&format!("SELECT {EXP_COLS} FROM experiments WHERE project_id=?1 ORDER BY created_at ASC"))?;
    let v = stmt.query_map([project_id], row_exp)?.collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(v)
}

fn insert(st: &AppState, e: &Experiment) -> Result<()> {
    let db = st.db.lock().unwrap();
    db.execute(
        &format!("INSERT INTO experiments({EXP_COLS}) VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11)"),
        params![e.id, e.project_id, e.run_id, e.parent_id, e.chat_id, e.hypothesis, e.change, e.metric, e.status, e.lesson, e.created_at],
    )?;
    Ok(())
}

pub fn lessons(st: &AppState, project_id: &str) -> Result<Vec<Lesson>> {
    let db = st.db.lock().unwrap();
    let mut stmt = db.prepare("SELECT id,text,experiment_id,created_at FROM lessons WHERE project_id=?1 ORDER BY created_at ASC")?;
    let v = stmt
        .query_map([project_id], |r| {
            Ok(Lesson { id: r.get(0)?, text: r.get(1)?, experiment_id: r.get(2)?, created_at: r.get::<_, Option<i64>>(3)?.unwrap_or(0) })
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(v)
}

pub fn add_lesson(st: &AppState, project_id: &str, text: &str, experiment_id: Option<&str>) -> Result<Lesson> {
    let text = text.trim();
    if text.is_empty() {
        bail!("lesson is empty");
    }
    let l = Lesson { id: db::new_id("lesson"), text: text.chars().take(400).collect(), experiment_id: experiment_id.map(str::to_string), created_at: db::now_ms() };
    let db = st.db.lock().unwrap();
    db.execute(
        "INSERT INTO lessons(id,project_id,text,experiment_id,created_at) VALUES(?1,?2,?3,?4,?5)",
        params![l.id, project_id, l.text, l.experiment_id, l.created_at],
    )?;
    Ok(l)
}

// ---------------------------------------------------------------------------
// Scoring
// ---------------------------------------------------------------------------

fn better(goal: &ResearchGoal, a: f64, b: f64) -> bool {
    if goal.direction == "min" { a < b } else { a > b }
}

/// Best kept (or baseline) experiment with a metric.
pub fn best<'a>(goal: &ResearchGoal, exps: &'a [Experiment]) -> Option<&'a Experiment> {
    exps.iter()
        .filter(|e| matches!(e.status.as_str(), "keep" | "baseline"))
        .filter(|e| e.metric.is_some_and(f64::is_finite))
        .fold(None, |acc: Option<&Experiment>, e| match acc {
            Some(b) if !better(goal, e.metric.unwrap(), b.metric.unwrap()) => Some(b),
            _ => Some(e),
        })
}

pub fn target_reached(goal: &ResearchGoal, exps: &[Experiment]) -> bool {
    match (goal.target, best(goal, exps).and_then(|b| b.metric)) {
        (Some(t), Some(m)) => if goal.direction == "min" { m <= t } else { m >= t },
        _ => false,
    }
}

/// Parent to build on next: kept experiments scored by rank (sigmoid-ish) divided by
/// 1 + number of children, so strong but unexplored branches win (DGM-style).
pub fn suggest_parent<'a>(goal: &ResearchGoal, exps: &'a [Experiment]) -> Option<&'a Experiment> {
    let mut kept: Vec<&Experiment> =
        exps.iter().filter(|e| matches!(e.status.as_str(), "keep" | "baseline") && e.metric.is_some_and(f64::is_finite)).collect();
    if kept.is_empty() {
        return None;
    }
    kept.sort_by(|a, b| {
        let (x, y) = (a.metric.unwrap(), b.metric.unwrap());
        let o = x.partial_cmp(&y).unwrap_or(std::cmp::Ordering::Equal);
        if goal.direction == "min" { o } else { o.reverse() }
    });
    let n = kept.len() as f64;
    kept.iter()
        .enumerate()
        .map(|(rank, e)| {
            let quality = 1.0 - rank as f64 / n; // 1.0 for the best
            let children = exps.iter().filter(|c| c.parent_id.as_deref() == Some(e.id.as_str())).count() as f64;
            (quality / (1.0 + children), *e)
        })
        .fold(None, |acc: Option<(f64, &Experiment)>, (s, e)| match acc {
            Some((bs, be)) if bs >= s => Some((bs, be)),
            _ => Some((s, e)),
        })
        .map(|(_, e)| e)
}

fn fmt(v: Option<f64>) -> String {
    match v {
        Some(x) if x.abs() >= 1000.0 || x == x.trunc() => format!("{x}"),
        Some(x) => format!("{x:.4}"),
        None => "-".into(),
    }
}

fn short(s: &str, n: usize) -> String {
    let t = s.replace('\n', " ");
    if t.chars().count() > n { format!("{}…", t.chars().take(n).collect::<String>()) } else { t }
}

// ---------------------------------------------------------------------------
// Prompt block
// ---------------------------------------------------------------------------

/// The research-memory block for the system prompt. Empty when the project has no goal and
/// no experiments.
pub fn prompt_block(st: &AppState, project: &Project) -> String {
    let exps = list(st, &project.id).unwrap_or_default();
    let lessons = lessons(st, &project.id).unwrap_or_default();
    let Some(goal) = project.settings.goal.clone() else {
        if exps.is_empty() && lessons.is_empty() {
            return String::new();
        }
        return format!(
            "\n## Research memory\nNo research goal is set. Ask the user for the metric to optimize, then call set_research_goal.\n{}",
            lessons_text(&lessons)
        );
    };
    let mut s = format!(
        "\n## Research memory (persists across chats; this is how the project improves over time)\nGoal: {}\nMetric: {} ({}){}{}\n",
        if goal.objective.trim().is_empty() { "(not described)" } else { goal.objective.trim() },
        goal.metric,
        if goal.direction == "min" { "lower is better" } else { "higher is better" },
        goal.baseline.map(|b| format!(", baseline {}", fmt(Some(b)))).unwrap_or_default(),
        goal.target.map(|t| format!(", target {}", fmt(Some(t)))).unwrap_or_default(),
    );
    let b = best(&goal, &exps);
    match b {
        Some(b) => s.push_str(&format!(
            "Best so far: {} = {} ({}, run {}): {}\n",
            goal.metric,
            fmt(b.metric),
            b.id,
            b.run_id.as_deref().unwrap_or("-"),
            short(&b.hypothesis, 160)
        )),
        None => s.push_str("No result yet: establish a baseline first (run the code unchanged and record it with status baseline).\n"),
    }
    if target_reached(&goal, &exps) {
        s.push_str("The target is reached. Report it; only continue if the user asks for more.\n");
    }
    if !exps.is_empty() {
        let kept = exps.iter().filter(|e| e.status == "keep").count();
        let crashed = exps.iter().filter(|e| e.status == "crash").count();
        s.push_str(&format!("{} experiments: {kept} kept, {} discarded, {crashed} crashed. Recent:\n", exps.len(), exps.len() - kept - crashed - exps.iter().filter(|e| e.status == "baseline").count()));
        for e in exps.iter().rev().take(8) {
            s.push_str(&format!("- {} [{}] {}={} {}\n", e.id, e.status, goal.metric, fmt(e.metric), short(&e.hypothesis, 110)));
        }
        if let Some(p) = suggest_parent(&goal, &exps) {
            if Some(p.id.as_str()) != b.map(|b| b.id.as_str()) {
                s.push_str(&format!("Under-explored strong branch worth building on: {} ({}={}).\n", p.id, goal.metric, fmt(p.metric)));
            }
        }
    }
    s.push_str(&lessons_text(&lessons));
    let since = exps.len() % DISTILL_EVERY;
    if exps.len() >= DISTILL_EVERY && since == 0 && lessons.iter().all(|l| l.created_at < exps.last().map(|e| e.created_at).unwrap_or(0)) {
        s.push_str("It is time to distill: call add_lesson with 1-3 general lessons from the recent experiments (what works, what never works).\n");
    }
    s.push_str("Before proposing an idea, check it against the experiments and lessons above: do not repeat a discarded idea unless you change it materially.\n");
    s
}

fn lessons_text(lessons: &[Lesson]) -> String {
    if lessons.is_empty() {
        return String::new();
    }
    let mut s = String::from("Lessons learned:\n");
    for l in lessons.iter().rev().take(PROMPT_LESSONS).rev() {
        s.push_str(&format!("- {}\n", short(&l.text, 220)));
    }
    s
}

/// AutoResearch instructions (permission mode "autoresearch").
pub fn autoresearch_guidance(goal: Option<&ResearchGoal>, used: usize) -> String {
    let budget = goal.and_then(|g| g.max_runs).unwrap_or(DEFAULT_MAX_RUNS);
    format!(
        r#"
## AutoResearch mode is ON
You run an autonomous research loop. The user is not watching; do not ask questions, decide.
1. If no research goal is set, infer the metric from the code (what the eval prints) and call set_research_goal.
2. If there is no baseline, launch the code unchanged and record it with status "baseline".
3. Loop: pick ONE idea (build on the best or the suggested branch, use lessons, avoid discarded ideas), make a
   small focused change, launch_run, wait_for_run, then record_experiment with the run id. LabForge decides keep or
   discard from the metric. On discard, call restore_code with the best run id before the next idea.
   On a crash, first fix the cause (at most two different fixes, each checked with a short smoke run). If it still
   crashes, record it as a crash, restore_code and go on with another idea.
4. Keep runs short and comparable (same data, same eval, a fixed time or step budget). Prefer simple changes:
   a tiny gain that adds a lot of complexity is not worth keeping.
5. Stop when the target is reached or the budget is used, and write a short report: best result, what worked,
   what did not, and next ideas.
Budget: {used} of {budget} experiments used in this chat.
"#
    )
}

/// Experiments recorded from a chat (AutoResearch budget).
pub fn used_in_chat(st: &AppState, project_id: &str, chat_id: &str) -> usize {
    list(st, project_id).map(|v| v.iter().filter(|e| e.chat_id.as_deref() == Some(chat_id)).count()).unwrap_or(0)
}

// ---------------------------------------------------------------------------
// Agent tools
// ---------------------------------------------------------------------------

fn arg<'a>(args: &'a Value, k: &str) -> Option<&'a str> {
    args.get(k).and_then(|v| v.as_str()).map(str::trim).filter(|s| !s.is_empty())
}

/// set_research_goal: saves the goal in the project settings.
pub fn tool_set_goal(st: &SharedState, project: &mut Project, args: &Value) -> Result<String> {
    let metric = arg(args, "metric").ok_or_else(|| anyhow!("metric is required"))?.to_string();
    let mut g = project.settings.goal.clone().unwrap_or_default();
    g.metric = metric;
    g.direction = if arg(args, "direction").is_some_and(|d| d.eq_ignore_ascii_case("min")) { "min".into() } else { "max".into() };
    if let Some(o) = arg(args, "objective") {
        g.objective = o.chars().take(500).collect();
    }
    if let Some(t) = args.get("target").and_then(Value::as_f64) {
        g.target = Some(t);
    }
    if let Some(b) = args.get("baseline").and_then(Value::as_f64) {
        g.baseline = Some(b);
    }
    // The agent may only tighten the AutoResearch run budget (when the user names a limit);
    // raising it stays a user decision on the Research page.
    if let Some(n) = args.get("max_runs").and_then(Value::as_u64) {
        let cap = g.max_runs.unwrap_or(DEFAULT_MAX_RUNS);
        g.max_runs = Some((n.max(1) as u32).min(cap));
    }
    project.settings.goal = Some(g.clone());
    db::upsert_project(st, project)?;
    Ok(format!(
        "Research goal saved: {} {} ({}){}.",
        if g.direction == "min" { "minimize" } else { "maximize" },
        g.metric,
        short(&g.objective, 120),
        g.target.map(|t| format!(", target {}", fmt(Some(t)))).unwrap_or_default()
            + &g.max_runs.map(|n| format!(", at most {n} runs per AutoResearch chat")).unwrap_or_default()
    ))
}

/// record_experiment: archive one experiment. Keep/discard is decided here from the metric.
pub fn tool_record(st: &SharedState, project: &Project, chat_id: &str, args: &Value) -> Result<String> {
    let goal = project.settings.goal.clone().ok_or_else(|| anyhow!("No research goal yet: call set_research_goal first."))?;
    let hypothesis = arg(args, "hypothesis").ok_or_else(|| anyhow!("hypothesis is required"))?;
    let run_id = arg(args, "run_id");
    let run = match run_id {
        Some(id) => {
            let r = compute::get_run(st, id).map_err(|_| anyhow!("run {id} not found"))?;
            if r.project_id != project.id {
                bail!("run {id} belongs to another project");
            }
            if !r.is_terminal() {
                bail!("run {id} is still {}: wait for it to end (wait_for_run) before recording it", r.status);
            }
            Some(r)
        }
        None => None,
    };
    let exps = list(st, &project.id)?;
    if let Some(id) = run_id {
        if let Some(e) = exps.iter().find(|e| e.run_id.as_deref() == Some(id)) {
            bail!("run {id} is already recorded as {} ({})", e.id, e.status);
        }
    }
    let metric = args.get("metric").and_then(Value::as_f64).or_else(|| {
        run.as_ref().and_then(|r| r.metrics.get(&goal.metric)).and_then(|v| v.as_f64().or_else(|| v.as_str().and_then(|s| s.parse().ok())))
    });
    let failed = run.as_ref().is_some_and(|r| r.status != "succeeded");
    let prev_best = best(&goal, &exps).and_then(|b| b.metric);
    let wants_baseline = arg(args, "status").is_some_and(|s| s.eq_ignore_ascii_case("baseline"));
    let status = if failed || metric.is_none_or(|m| !m.is_finite()) {
        "crash"
    } else if wants_baseline || prev_best.is_none() {
        if prev_best.is_none() { "baseline" } else { "keep" }
    } else if better(&goal, metric.unwrap(), prev_best.unwrap()) {
        "keep"
    } else {
        "discard"
    };
    let status = if wants_baseline && prev_best.is_some() && status == "keep" { "keep" } else { status };
    let parent = arg(args, "parent_id")
        .map(str::to_string)
        .filter(|p| exps.iter().any(|e| &e.id == p))
        .or_else(|| best(&goal, &exps).map(|b| b.id.clone()));
    let e = Experiment {
        id: db::new_id("exp"),
        project_id: project.id.clone(),
        run_id: run_id.map(str::to_string),
        parent_id: parent,
        chat_id: Some(chat_id.to_string()),
        hypothesis: hypothesis.chars().take(600).collect(),
        change: arg(args, "change").unwrap_or("").chars().take(1200).collect(),
        metric,
        status: status.into(),
        lesson: arg(args, "lesson").unwrap_or("").chars().take(400).collect(),
        created_at: db::now_ms(),
    };
    insert(st, &e)?;
    if !e.lesson.is_empty() {
        let _ = add_lesson(st, &project.id, &e.lesson, Some(&e.id));
    }
    let mut out = format!("Recorded {} as {}: {} = {}", e.id, e.status.to_uppercase(), goal.metric, fmt(e.metric));
    match (status, prev_best) {
        ("keep", Some(p)) => out.push_str(&format!(" (new best, previous {}).", fmt(Some(p)))),
        ("discard", Some(p)) => out.push_str(&format!(
            " (best is still {}). Restore the best code with restore_code before trying the next idea.",
            fmt(Some(p))
        )),
        ("crash", _) => out.push_str(". The run failed or printed no metric: read its log tail (run_status), fix the bug if it is trivial, else restore_code and move on."),
        ("baseline", _) => out.push_str(" (baseline)."),
        _ => out.push('.'),
    }
    let all = list(st, &project.id)?;
    if target_reached(&goal, &all) {
        out.push_str(" TARGET REACHED.");
    }
    if all.len() % DISTILL_EVERY == 0 {
        out.push_str(" Distill 1-3 general lessons with add_lesson now.");
    }
    Ok(out)
}

/// research_state: full archive as text.
pub fn tool_state(st: &SharedState, project: &Project) -> Result<String> {
    let exps = list(st, &project.id)?;
    let goal = project.settings.goal.clone();
    let mut out = String::new();
    match &goal {
        Some(g) => out.push_str(&format!(
            "Goal: {} {} {}{}\n",
            if g.direction == "min" { "minimize" } else { "maximize" },
            g.metric,
            short(&g.objective, 200),
            g.target.map(|t| format!(" (target {})", fmt(Some(t)))).unwrap_or_default()
        )),
        None => out.push_str("No research goal set.\n"),
    }
    if exps.is_empty() {
        out.push_str("No experiments recorded yet.\n");
    }
    for e in &exps {
        out.push_str(&format!(
            "- {} [{}] metric={} run={} parent={}\n  idea: {}\n{}{}",
            e.id,
            e.status,
            fmt(e.metric),
            e.run_id.as_deref().unwrap_or("-"),
            e.parent_id.as_deref().unwrap_or("-"),
            short(&e.hypothesis, 300),
            if e.change.is_empty() { String::new() } else { format!("  change: {}\n", short(&e.change, 300)) },
            if e.lesson.is_empty() { String::new() } else { format!("  lesson: {}\n", short(&e.lesson, 200)) },
        ));
    }
    if let Some(g) = &goal {
        if let Some(b) = best(g, &exps) {
            out.push_str(&format!("Best: {} ({}), run {}\n", b.id, fmt(b.metric), b.run_id.as_deref().unwrap_or("-")));
        }
        if let Some(p) = suggest_parent(g, &exps) {
            out.push_str(&format!("Suggested parent: {}\n", p.id));
        }
    }
    let ls = lessons(st, &project.id)?;
    out.push_str(&lessons_text(&ls));
    Ok(out)
}

/// restore_code: put a run's code snapshot back into the project folder (files in the snapshot
/// are overwritten; other files are left alone and listed).
pub fn tool_restore(st: &SharedState, project: &Project, args: &Value) -> Result<String> {
    let id = arg(args, "run_id").ok_or_else(|| anyhow!("run_id is required"))?;
    let run = compute::get_run(st, id).map_err(|_| anyhow!("run {id} not found"))?;
    if run.project_id != project.id {
        bail!("run {id} belongs to another project");
    }
    let Some(snap) = compute::snapshot_path(st, id) else {
        bail!("run {id} has no code snapshot on this PC");
    };
    let root = std::path::PathBuf::from(&project.path);
    let f = std::fs::File::open(&snap)?;
    let mut z = zip::ZipArchive::new(f)?;
    let mut restored = std::collections::HashSet::new();
    let mut changed = 0usize;
    for i in 0..z.len() {
        let mut entry = z.by_index(i)?;
        let Some(rel) = entry.enclosed_name() else { continue };
        if entry.is_dir() {
            continue;
        }
        let dest = root.join(&rel);
        let mut buf = Vec::new();
        std::io::Read::read_to_end(&mut entry, &mut buf)?;
        restored.insert(rel.to_string_lossy().replace('\\', "/"));
        if std::fs::read(&dest).ok().as_deref() == Some(buf.as_slice()) {
            continue;
        }
        if let Some(p) = dest.parent() {
            std::fs::create_dir_all(p)?;
        }
        std::fs::write(&dest, &buf)?;
        changed += 1;
    }
    // Files the agent added since that snapshot (code only; data folders are left alone).
    let mut extra = Vec::new();
    for e in walkdir::WalkDir::new(&root).max_depth(3).into_iter().flatten() {
        if !e.file_type().is_file() {
            continue;
        }
        let rel = e.path().strip_prefix(&root).map(|p| p.to_string_lossy().replace('\\', "/")).unwrap_or_default();
        let code = rel.ends_with(".py") || rel.ends_with(".yaml") || rel.ends_with(".yml") || rel.ends_with(".json") || rel.ends_with(".sh");
        if code && !restored.contains(&rel) && !rel.starts_with('.') && !rel.contains("/.") {
            extra.push(rel);
        }
    }
    let mut out = format!("Restored the code of run {id}: {changed} file(s) changed, {} in the snapshot.", restored.len());
    if !extra.is_empty() {
        extra.truncate(15);
        out.push_str(&format!(" Files not in that snapshot (delete them if they belong to the discarded idea): {}", extra.join(", ")));
    }
    Ok(out)
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ResearchOverview {
    pub goal: Option<ResearchGoal>,
    pub experiments: Vec<Experiment>,
    pub lessons: Vec<Lesson>,
    pub best_id: Option<String>,
    pub suggested_parent_id: Option<String>,
    pub target_reached: bool,
}

#[tauri::command]
pub fn research_overview(state: State<'_, SharedState>, project_id: String) -> CmdResult<ResearchOverview> {
    let st = state.inner();
    let p = db::get_project(st, &project_id).map_err(|e| e.to_string())?;
    let experiments = list(st, &project_id).map_err(|e| e.to_string())?;
    let lessons = lessons(st, &project_id).map_err(|e| e.to_string())?;
    let goal = p.settings.goal.clone();
    let (best_id, suggested_parent_id, reached) = match &goal {
        Some(g) => (
            best(g, &experiments).map(|e| e.id.clone()),
            suggest_parent(g, &experiments).map(|e| e.id.clone()),
            target_reached(g, &experiments),
        ),
        None => (None, None, false),
    };
    Ok(ResearchOverview { goal, experiments, lessons, best_id, suggested_parent_id, target_reached: reached })
}

#[tauri::command]
pub fn delete_experiment(state: State<'_, SharedState>, id: String) -> CmdResult<()> {
    let db = state.db.lock().unwrap();
    db.execute("UPDATE experiments SET parent_id=NULL WHERE parent_id=?1", [&id]).map_err(|e| e.to_string())?;
    db.execute("DELETE FROM experiments WHERE id=?1", [&id]).map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
pub fn save_lesson(state: State<'_, SharedState>, project_id: String, text: String) -> CmdResult<Lesson> {
    add_lesson(state.inner(), &project_id, &text, None).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn delete_lesson(state: State<'_, SharedState>, id: String) -> CmdResult<()> {
    let db = state.db.lock().unwrap();
    db.execute("DELETE FROM lessons WHERE id=?1", [&id]).map_err(|e| e.to_string())?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn exp(id: &str, status: &str, m: Option<f64>, parent: Option<&str>) -> Experiment {
        Experiment {
            id: id.into(), project_id: "p".into(), run_id: None, parent_id: parent.map(Into::into), chat_id: None,
            hypothesis: id.into(), change: String::new(), metric: m, status: status.into(), lesson: String::new(), created_at: 0,
        }
    }

    fn goal(dir: &str, target: Option<f64>) -> ResearchGoal {
        ResearchGoal { metric: "acc".into(), direction: dir.into(), target, ..Default::default() }
    }

    #[test]
    fn best_respects_direction_and_status() {
        let v = vec![exp("a", "baseline", Some(0.5), None), exp("b", "keep", Some(0.7), Some("a")), exp("c", "discard", Some(0.9), Some("b"))];
        assert_eq!(best(&goal("max", None), &v).unwrap().id, "b");
        assert_eq!(best(&goal("min", None), &v).unwrap().id, "a");
        assert!(target_reached(&goal("max", Some(0.7)), &v));
        assert!(!target_reached(&goal("max", Some(0.8)), &v));
    }

    #[test]
    fn parent_prefers_unexplored_strong_branch() {
        let mut v = vec![exp("a", "baseline", Some(0.5), None), exp("b", "keep", Some(0.8), Some("a")), exp("c", "keep", Some(0.79), Some("a"))];
        assert_eq!(suggest_parent(&goal("max", None), &v).unwrap().id, "b");
        for i in 0..3 {
            v.push(exp(&format!("d{i}"), "discard", Some(0.1), Some("b")));
        }
        assert_eq!(suggest_parent(&goal("max", None), &v).unwrap().id, "c");
    }
}
