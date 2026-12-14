//! Skills and custom sub-agents.
//!
//! A skill is a folder with a SKILL.md (Agent Skills format: YAML front matter with `name` and
//! `description`, then Markdown instructions; optional scripts/, references/, assets/). Only
//! the name and description go into the agent prompt; the body is loaded with `use_skill`
//! when the task needs it (progressive disclosure). Skills are instructions only: LabForge never
//! runs a skill's scripts by itself.
//!
//! Locations: global `<data>/skills/<name>/`, project `<project>/.labforge/skills/<name>/`.
//! A project skill with the same name overrides the global one. Disabled names live in setting
//! "skills.disabled". Bundled skills are copied to the global folder once ("skills.seeded").
//!
//! Custom sub-agents are Markdown files `<data>/agents/<name>.md` with front matter `name`,
//! `description`, optional `tools` (comma separated, read-only tools only), then the prompt.
use std::collections::{BTreeMap, HashSet};
use std::path::{Path, PathBuf};
use std::time::Duration;

use anyhow::{anyhow, bail, Context, Result};
use serde::Serialize;
use serde_json::Value;
use tauri::State;

use crate::commands::CmdResult;
use crate::db::{self, Project};
use crate::state::{AppState, SharedState};

const DISABLED: &str = "skills.disabled";
const SEEDED: &str = "skills.seeded";
const MAX_SKILL_FILE: u64 = 256 * 1024;
const MAX_INSTALL_FILES: usize = 40;
/// Characters of skill list in the prompt.
const PROMPT_CAP: usize = 6000;

/// (folder name, SKILL.md) shipped with LabForge.
const BUNDLED: &[(&str, &str)] = &[
    ("smoke-test-first", include_str!("../../assets/skills/smoke-test-first/SKILL.md")),
    ("hf-finetune", include_str!("../../assets/skills/hf-finetune/SKILL.md")),
    ("paper-to-experiment", include_str!("../../assets/skills/paper-to-experiment/SKILL.md")),
    ("ablation-study", include_str!("../../assets/skills/ablation-study/SKILL.md")),
    ("kaggle-gpu-runs", include_str!("../../assets/skills/kaggle-gpu-runs/SKILL.md")),
];

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Skill {
    pub name: String,
    pub description: String,
    /// "global" | "project"
    pub scope: String,
    pub path: String,
    pub enabled: bool,
    pub bundled: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentDef {
    pub name: String,
    pub description: String,
    pub tools: Vec<String>,
    pub prompt: String,
    pub path: String,
    pub builtin: bool,
}

/// Parse `---\nkey: value\n---\nbody`. Values may be quoted; multi-line values are not supported
/// beyond `>`/`|` folded single paragraphs.
pub fn front_matter(text: &str) -> (BTreeMap<String, String>, String) {
    let t = text.trim_start_matches('\u{feff}');
    let mut map = BTreeMap::new();
    let Some(rest) = t.strip_prefix("---") else { return (map, t.to_string()) };
    let Some(end) = rest.find("\n---") else { return (map, t.to_string()) };
    let head = &rest[..end];
    let body = rest[end + 4..].trim_start_matches(['-']).trim_start_matches(['\r', '\n']).to_string();
    let mut last: Option<String> = None;
    for line in head.lines() {
        if line.trim().is_empty() {
            continue;
        }
        if (line.starts_with(' ') || line.starts_with('\t')) && last.is_some() {
            let k = last.clone().unwrap();
            let v = map.entry(k).or_insert_with(String::new);
            if !v.is_empty() {
                v.push(' ');
            }
            v.push_str(line.trim());
            continue;
        }
        if let Some((k, v)) = line.split_once(':') {
            let v = v.trim();
            let v = if v == ">" || v == "|" || v == ">-" || v == "|-" { "" } else { v };
            let v = v.trim_matches('"').trim_matches('\'').to_string();
            map.insert(k.trim().to_string(), v);
            last = Some(k.trim().to_string());
        }
    }
    (map, body)
}

pub fn valid_name(n: &str) -> bool {
    !n.is_empty() && n.len() <= 64 && n.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-') && !n.starts_with('-')
}

fn global_dir(st: &AppState) -> PathBuf {
    st.data_dir.join("skills")
}

fn agents_dir(st: &AppState) -> PathBuf {
    st.data_dir.join("agents")
}

fn project_dir(project: &Project) -> PathBuf {
    PathBuf::from(&project.path).join(".labforge").join("skills")
}

/// Copy bundled skills into the global folder the first time each one is seen.
pub fn seed(st: &AppState) {
    let mut seeded: Vec<String> = db::get_setting(st, SEEDED).unwrap_or_default();
    let mut changed = false;
    for (name, body) in BUNDLED {
        if seeded.iter().any(|s| s == name) {
            continue;
        }
        let dir = global_dir(st).join(name);
        if !dir.join("SKILL.md").exists() {
            if std::fs::create_dir_all(&dir).is_ok() {
                let _ = std::fs::write(dir.join("SKILL.md"), body);
            }
        }
        seeded.push(name.to_string());
        changed = true;
    }
    if changed {
        let _ = db::set_setting(st, SEEDED, &seeded);
    }
}

fn read_dir_skills(dir: &Path, scope: &str, disabled: &HashSet<String>) -> Vec<Skill> {
    let mut v = Vec::new();
    let Ok(rd) = std::fs::read_dir(dir) else { return v };
    for e in rd.flatten() {
        let md = e.path().join("SKILL.md");
        let Ok(text) = std::fs::read_to_string(&md) else { continue };
        let (fm, _) = front_matter(&text);
        let folder = e.file_name().to_string_lossy().to_string();
        let name = fm.get("name").cloned().filter(|n| !n.is_empty()).unwrap_or(folder.clone());
        v.push(Skill {
            enabled: !disabled.contains(&name),
            bundled: BUNDLED.iter().any(|(b, _)| *b == folder),
            description: fm.get("description").cloned().unwrap_or_default(),
            scope: scope.into(),
            path: md.display().to_string(),
            name,
        });
    }
    v.sort_by(|a, b| a.name.cmp(&b.name));
    v
}

/// Global skills plus the project's (project overrides by name).
pub fn list(st: &AppState, project: Option<&Project>) -> Vec<Skill> {
    let disabled: HashSet<String> = db::get_setting::<Vec<String>>(st, DISABLED).unwrap_or_default().into_iter().collect();
    let mut out: BTreeMap<String, Skill> = BTreeMap::new();
    for s in read_dir_skills(&global_dir(st), "global", &disabled) {
        out.insert(s.name.clone(), s);
    }
    if let Some(p) = project {
        for s in read_dir_skills(&project_dir(p), "project", &disabled) {
            out.insert(s.name.clone(), s);
        }
    }
    out.into_values().collect()
}

/// Skills section of the system prompt (enabled skills only).
pub fn prompt_block(st: &AppState, project: &Project) -> String {
    let skills: Vec<Skill> = list(st, Some(project)).into_iter().filter(|s| s.enabled).collect();
    if skills.is_empty() {
        return String::new();
    }
    let mut s = String::from(
        "\n## Skills\nSkills are tested playbooks. When a task matches one, call use_skill with its name first and follow it.\n",
    );
    for k in skills {
        let line = format!("- {}: {}\n", k.name, k.description.chars().take(300).collect::<String>());
        if s.len() + line.len() > PROMPT_CAP {
            s.push_str("- (more skills installed; see the Skills page)\n");
            break;
        }
        s.push_str(&line);
    }
    s
}

/// use_skill tool: the SKILL.md body, or one file of the skill folder.
pub fn tool_use(st: &AppState, project: &Project, args: &Value) -> Result<String> {
    let name = args.get("name").and_then(Value::as_str).map(str::trim).unwrap_or("");
    let skill = list(st, Some(project))
        .into_iter()
        .find(|s| s.name == name)
        .ok_or_else(|| anyhow!("No skill named \"{name}\". Installed: {}", list(st, Some(project)).iter().map(|s| s.name.as_str()).collect::<Vec<_>>().join(", ")))?;
    if !skill.enabled {
        bail!("The skill \"{name}\" is turned off by the user.");
    }
    let md = PathBuf::from(&skill.path);
    let dir = md.parent().ok_or_else(|| anyhow!("bad skill path"))?.to_path_buf();
    if let Some(file) = args.get("file").and_then(Value::as_str).map(str::trim).filter(|f| !f.is_empty()) {
        let p = dir.join(file);
        let canon = p.canonicalize().map_err(|_| anyhow!("{file} not found in skill {name}"))?;
        if !canon.starts_with(dir.canonicalize()?) {
            bail!("{file} is outside the skill folder");
        }
        let meta = std::fs::metadata(&canon)?;
        if meta.len() > MAX_SKILL_FILE {
            bail!("{file} is too large to read");
        }
        return Ok(std::fs::read_to_string(&canon).with_context(|| format!("{file} is not a text file"))?);
    }
    let text = std::fs::read_to_string(&md)?;
    let (_, body) = front_matter(&text);
    let mut files = Vec::new();
    for e in walkdir::WalkDir::new(&dir).max_depth(3).into_iter().flatten() {
        if e.file_type().is_file() && e.path() != md {
            if let Ok(rel) = e.path().strip_prefix(&dir) {
                files.push(rel.to_string_lossy().replace('\\', "/"));
            }
        }
    }
    let mut out = format!("# Skill: {name}\n\n{body}");
    if !files.is_empty() {
        files.truncate(30);
        out.push_str(&format!(
            "\n\nOther files in this skill (read one with use_skill name=\"{name}\" file=\"...\"): {}",
            files.join(", ")
        ));
    }
    Ok(out)
}

// ---------------------------------------------------------------------------
// Sub-agent definitions
// ---------------------------------------------------------------------------

/// Tools a sub-agent may use (all read-only or Hub/web lookups).
pub const SUB_TOOLS: &[&str] =
    &["list_files", "read_file", "search_papers", "get_paper", "fetch_url", "hf_search", "find_dataset", "inspect_dataset", "use_skill", "run_status", "research_state"];

fn builtin_agents() -> Vec<AgentDef> {
    let mk = |name: &str, description: &str, tools: &[&str], prompt: &str| AgentDef {
        name: name.into(),
        description: description.into(),
        tools: tools.iter().map(|t| t.to_string()).collect(),
        prompt: prompt.into(),
        path: String::new(),
        builtin: true,
    };
    vec![
        mk(
            "researcher",
            "Literature and Hub research: finds papers, models, datasets and reference implementations, and returns a short cited summary.",
            &["search_papers", "get_paper", "fetch_url", "hf_search", "find_dataset", "inspect_dataset", "read_file", "list_files"],
            "You are a research assistant. Search arXiv and the Hugging Face Hub, read the most relevant sources, and return \
             a concise, cited answer (arXiv ids, Hub repo ids, URLs). Prefer recent, well-cited work and working code. \
             Report concrete numbers (datasets, metrics, hyperparameters) when you find them. 300-900 words.",
        ),
        mk(
            "explorer",
            "Reads the project to answer a question about the code (structure, where something happens, how metrics are computed).",
            &["list_files", "read_file", "run_status", "research_state"],
            "You explore a code project to answer one question. Read only what you need, then answer precisely with file \
             paths and line numbers. Do not suggest large rewrites.",
        ),
        mk(
            "reviewer",
            "Reviews training code before a run: bugs, data leakage, wrong metric, missing seed, settings that waste GPU time.",
            &["list_files", "read_file", "research_state"],
            "You review ML training code before it is launched. Check: the eval uses held-out data (no leakage), the metric \
             is computed correctly and printed as ::lf:: JSON lines, seeds are set, batch size and epochs fit the budget, \
             checkpoints are saved to $LF_OUT, the script fails fast on missing columns or files. List concrete problems \
             with file:line and a fix for each, most severe first. Say \"No blocking issues\" when there are none.",
        ),
    ]
}

pub fn agent_defs(st: &AppState) -> Vec<AgentDef> {
    let mut v = builtin_agents();
    if let Ok(rd) = std::fs::read_dir(agents_dir(st)) {
        for e in rd.flatten() {
            let p = e.path();
            if p.extension().and_then(|x| x.to_str()) != Some("md") {
                continue;
            }
            let Ok(text) = std::fs::read_to_string(&p) else { continue };
            let (fm, body) = front_matter(&text);
            let name = fm.get("name").cloned().unwrap_or_else(|| p.file_stem().unwrap_or_default().to_string_lossy().to_string());
            if !valid_name(&name) || v.iter().any(|a| a.name == name) {
                continue;
            }
            let tools: Vec<String> = fm
                .get("tools")
                .map(|t| t.split([',', ' ']).map(str::trim).filter(|t| SUB_TOOLS.contains(t)).map(str::to_string).collect())
                .filter(|t: &Vec<String>| !t.is_empty())
                .unwrap_or_else(|| vec!["list_files".into(), "read_file".into(), "search_papers".into(), "fetch_url".into()]);
            v.push(AgentDef {
                name,
                description: fm.get("description").cloned().unwrap_or_default(),
                tools,
                prompt: body.trim().to_string(),
                path: p.display().to_string(),
                builtin: false,
            });
        }
    }
    v
}

// ---------------------------------------------------------------------------
// Install from GitHub / URL
// ---------------------------------------------------------------------------

struct Fetched {
    files: Vec<(String, Vec<u8>)>,
}

/// github.com/<o>/<r>/tree/<ref>/<path> or blob/<ref>/<path>/SKILL.md, or a raw SKILL.md URL.
async fn fetch_skill(st: &AppState, url: &str) -> Result<Fetched> {
    let u = url::Url::parse(url.trim()).context("not a valid URL")?;
    if u.scheme() != "https" {
        bail!("use an https URL");
    }
    let host = u.host_str().unwrap_or("");
    let segs: Vec<&str> = u.path_segments().map(|s| s.filter(|x| !x.is_empty()).collect()).unwrap_or_default();
    let get = |url: String| async move {
        let r = st
            .http
            .get(&url)
            .header("Accept", "application/vnd.github+json")
            .timeout(Duration::from_secs(30))
            .send()
            .await
            .with_context(|| format!("could not fetch {url}"))?;
        if !r.status().is_success() {
            bail!("{url}: {}", r.status());
        }
        Ok::<Vec<u8>, anyhow::Error>(r.bytes().await?.to_vec())
    };
    if host == "github.com" && segs.len() >= 2 {
        let (owner, repo) = (segs[0], segs[1]);
        let (gref, mut path) = if segs.len() >= 4 && (segs[2] == "tree" || segs[2] == "blob") {
            (segs[3].to_string(), segs[4..].join("/"))
        } else {
            ("HEAD".to_string(), segs[2..].join("/"))
        };
        if path.ends_with("SKILL.md") {
            path = path.trim_end_matches("SKILL.md").trim_end_matches('/').to_string();
        }
        let mut files = Vec::new();
        let mut queue = vec![path.clone()];
        while let Some(dir) = queue.pop() {
            let api = format!("https://api.github.com/repos/{owner}/{repo}/contents/{dir}?ref={gref}");
            let listing: Value = serde_json::from_slice(&get(api).await?).context("unexpected GitHub answer")?;
            let items = listing.as_array().cloned().ok_or_else(|| anyhow!("{dir} is not a folder on GitHub"))?;
            for it in items {
                let kind = it["type"].as_str().unwrap_or("");
                let p = it["path"].as_str().unwrap_or("").to_string();
                if kind == "dir" {
                    queue.push(p);
                } else if kind == "file" && it["size"].as_u64().unwrap_or(0) <= MAX_SKILL_FILE {
                    if files.len() >= MAX_INSTALL_FILES {
                        bail!("the skill has more than {MAX_INSTALL_FILES} files");
                    }
                    let dl = it["download_url"].as_str().ok_or_else(|| anyhow!("no download url for {p}"))?.to_string();
                    let rel = p.strip_prefix(&path).unwrap_or(&p).trim_start_matches('/').to_string();
                    files.push((rel, get(dl).await?));
                }
            }
        }
        return Ok(Fetched { files });
    }
    if url.ends_with("SKILL.md") {
        return Ok(Fetched { files: vec![("SKILL.md".into(), get(url.to_string()).await?)] });
    }
    bail!("use a GitHub folder URL (github.com/owner/repo/tree/main/skills/name) or a link to a SKILL.md file")
}

fn target_dir(st: &AppState, scope: &str, project: Option<&Project>) -> Result<PathBuf> {
    match (scope, project) {
        ("project", Some(p)) => Ok(project_dir(p)),
        ("project", None) => bail!("pick a project for a project skill"),
        _ => Ok(global_dir(st)),
    }
}

/// A relative path from a downloaded skill that stays inside the skill folder: forward-slash
/// separated, only normal components (no "..", ".", root, drive prefix, backslash or colon).
fn safe_rel_path(rel: &str) -> bool {
    use std::path::Component;
    !rel.is_empty()
        && !rel.contains('\\')
        && !rel.contains(':')
        && rel.split('/').all(|p| !p.is_empty())
        && Path::new(rel).components().all(|c| matches!(c, Component::Normal(_)))
}

fn write_skill_files(dir: &Path, files: &[(String, Vec<u8>)]) -> Result<()> {
    let _ = std::fs::remove_dir_all(dir);
    std::fs::create_dir_all(dir)?;
    for (rel, bytes) in files {
        if !safe_rel_path(rel) {
            continue;
        }
        let p = dir.join(rel);
        if let Some(parent) = p.parent() {
            std::fs::create_dir_all(parent)?;
        }
        std::fs::write(p, bytes)?;
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

fn project_opt(st: &AppState, id: Option<&str>) -> Option<Project> {
    id.filter(|s| !s.is_empty()).and_then(|id| db::get_project(st, id).ok())
}

#[tauri::command]
pub fn list_skills(state: State<'_, SharedState>, project_id: Option<String>) -> CmdResult<Vec<Skill>> {
    let st = state.inner();
    seed(st);
    Ok(list(st, project_opt(st, project_id.as_deref()).as_ref()))
}

#[tauri::command]
pub fn read_skill(path: String) -> CmdResult<String> {
    if !path.ends_with("SKILL.md") && !path.ends_with(".md") {
        return Err("not a skill file".into());
    }
    std::fs::read_to_string(&path).map_err(|e| e.to_string())
}

/// Create or overwrite a skill from SKILL.md text. The folder name is the front-matter name.
#[tauri::command]
pub fn save_skill(state: State<'_, SharedState>, scope: String, project_id: Option<String>, content: String) -> CmdResult<Skill> {
    let st = state.inner();
    let (fm, body) = front_matter(&content);
    let name = fm.get("name").cloned().unwrap_or_default();
    if !valid_name(&name) {
        return Err("The front matter needs a name: lowercase letters, digits and dashes, at most 64 characters.".into());
    }
    if fm.get("description").is_none_or(|d| d.trim().is_empty()) {
        return Err("The front matter needs a description: what the skill does and when to use it.".into());
    }
    if body.trim().is_empty() {
        return Err("Write the skill's instructions below the front matter.".into());
    }
    let project = project_opt(st, project_id.as_deref());
    let dir = target_dir(st, &scope, project.as_ref()).map_err(|e| e.to_string())?.join(&name);
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    std::fs::write(dir.join("SKILL.md"), content).map_err(|e| e.to_string())?;
    list(st, project.as_ref()).into_iter().find(|s| s.name == name).ok_or_else(|| "saved, but could not read it back".into())
}

#[tauri::command]
pub async fn install_skill(state: State<'_, SharedState>, url: String, scope: String, project_id: Option<String>) -> CmdResult<Skill> {
    let st = state.inner().clone();
    let fetched = fetch_skill(&st, &url).await.map_err(|e| format!("{e:#}"))?;
    let md = fetched.files.iter().find(|(p, _)| p == "SKILL.md").ok_or("No SKILL.md in that folder.")?;
    let text = String::from_utf8_lossy(&md.1).to_string();
    let (fm, _) = front_matter(&text);
    let name = fm.get("name").cloned().unwrap_or_default();
    if !valid_name(&name) {
        return Err(format!("The SKILL.md name \"{name}\" is not valid (lowercase letters, digits and dashes)."));
    }
    let project = project_opt(&st, project_id.as_deref());
    let dir = target_dir(&st, &scope, project.as_ref()).map_err(|e| e.to_string())?.join(&name);
    write_skill_files(&dir, &fetched.files).map_err(|e| e.to_string())?;
    list(&st, project.as_ref()).into_iter().find(|s| s.name == name).ok_or_else(|| "installed, but could not read it back".into())
}

#[tauri::command]
pub fn delete_skill(state: State<'_, SharedState>, path: String) -> CmdResult<()> {
    let st = state.inner();
    let md = PathBuf::from(&path);
    let dir = md.parent().ok_or("bad path")?.to_path_buf();
    let gl = global_dir(st);
    let inside_global = dir.parent() == Some(gl.as_path());
    let inside_project = dir.parent().and_then(|p| p.file_name()).is_some_and(|n| n == "skills")
        && dir.parent().and_then(|p| p.parent()).and_then(|p| p.file_name()).is_some_and(|n| n == ".labforge");
    if !md.ends_with("SKILL.md") || !(inside_global || inside_project) {
        return Err("not a LabForge skill folder".into());
    }
    std::fs::remove_dir_all(&dir).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn set_skill_enabled(state: State<'_, SharedState>, name: String, enabled: bool) -> CmdResult<()> {
    let st = state.inner();
    let mut d: Vec<String> = db::get_setting(st, DISABLED).unwrap_or_default();
    d.retain(|n| n != &name);
    if !enabled {
        d.push(name);
    }
    db::set_setting(st, DISABLED, &d).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn list_agent_defs(state: State<'_, SharedState>) -> CmdResult<Vec<AgentDef>> {
    Ok(agent_defs(state.inner()))
}

#[tauri::command]
pub fn save_agent_def(state: State<'_, SharedState>, name: String, description: String, tools: Vec<String>, prompt: String) -> CmdResult<AgentDef> {
    let st = state.inner();
    let name = name.trim().to_string();
    if !valid_name(&name) {
        return Err("Name: lowercase letters, digits and dashes, at most 64 characters.".into());
    }
    if builtin_agents().iter().any(|a| a.name == name) {
        return Err(format!("\"{name}\" is a built-in agent; pick another name."));
    }
    if prompt.trim().is_empty() {
        return Err("Write the agent's instructions.".into());
    }
    let tools: Vec<String> = tools.into_iter().filter(|t| SUB_TOOLS.contains(&t.as_str())).collect();
    let text = format!(
        "---\nname: {name}\ndescription: {}\ntools: {}\n---\n\n{}\n",
        description.replace('\n', " ").trim(),
        tools.join(", "),
        prompt.trim()
    );
    let dir = agents_dir(st);
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    std::fs::write(dir.join(format!("{name}.md")), text).map_err(|e| e.to_string())?;
    agent_defs(st).into_iter().find(|a| a.name == name).ok_or_else(|| "saved, but could not read it back".into())
}

#[tauri::command]
pub fn delete_agent_def(state: State<'_, SharedState>, name: String) -> CmdResult<()> {
    if !valid_name(&name) {
        return Err("bad name".into());
    }
    std::fs::remove_file(agents_dir(state.inner()).join(format!("{name}.md"))).map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn skill_paths_stay_inside_the_folder() {
        assert!(safe_rel_path("SKILL.md"));
        assert!(safe_rel_path("scripts/run.py"));
        for bad in ["", "../x", "a/../../x", "./x", "/etc/passwd", "a//b", "C:/Windows/x", "C:x", "a\\..\\x", "\\\\srv\\share\\x"] {
            assert!(!safe_rel_path(bad), "{bad}");
        }
    }

    #[test]
    fn parses_front_matter() {
        let (fm, body) = front_matter("---\nname: my-skill\ndescription: >\n  Does a thing\n  when asked.\n---\n# Body\ntext");
        assert_eq!(fm["name"], "my-skill");
        assert_eq!(fm["description"], "Does a thing when asked.");
        assert!(body.starts_with("# Body"));
        let (fm, body) = front_matter("no front matter");
        assert!(fm.is_empty());
        assert_eq!(body, "no front matter");
    }

    #[test]
    fn bundled_skills_are_valid() {
        for (folder, text) in BUNDLED {
            let (fm, body) = front_matter(text);
            assert_eq!(fm.get("name").map(String::as_str), Some(*folder));
            assert!(valid_name(folder));
            assert!(fm.get("description").is_some_and(|d| d.len() > 20 && d.len() <= 1024));
            assert!(body.len() > 100);
        }
    }

    #[test]
    fn names() {
        assert!(valid_name("hf-finetune"));
        assert!(!valid_name("Bad Name"));
        assert!(!valid_name("-x"));
    }
}
