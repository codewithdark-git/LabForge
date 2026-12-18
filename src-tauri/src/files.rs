//! Project files for the right panel (tree + viewer) and the composer's attach button.
//!
//! Every path is relative to the project folder. `..`, absolute paths and links that lead
//! outside the folder are refused.
use std::path::{Component, Path, PathBuf};

use anyhow::{anyhow, bail, Context, Result};
use base64::Engine;
use serde::Serialize;
use tauri::State;

use crate::commands::CmdResult;
use crate::db;
use crate::state::SharedState;

/// Folders shown greyed out and not searched (tool caches, environments, VCS).
pub const IGNORED_DIRS: &[&str] = &[
    ".git", "node_modules", "__pycache__", ".venv", "venv", ".mypy_cache", ".pytest_cache", ".ipynb_checkpoints",
    ".ruff_cache", ".tox", "target", ".idea", ".vscode",
];
const MAX_ENTRIES: usize = 2000;
const MAX_TEXT: u64 = 2 * 1024 * 1024;
const MAX_MEDIA: u64 = 30 * 1024 * 1024;
/// Where the composer's "+" puts files by default.
pub const INPUTS_DIR: &str = "inputs";

#[derive(Serialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Entry {
    pub name: String,
    /// Relative to the project folder, with forward slashes.
    pub path: String,
    pub dir: bool,
    pub size: u64,
    pub modified: i64,
    pub ignored: bool,
}

#[derive(Serialize, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct Preview {
    pub path: String,
    pub size: u64,
    /// "text" | "image" | "pdf" | "binary" | "too_large"
    pub kind: String,
    pub text: Option<String>,
    /// Base64 bytes for images and PDFs.
    pub data: Option<String>,
    pub mime: Option<String>,
}

fn project_root(st: &SharedState, project_id: &str) -> Result<PathBuf> {
    let p = db::get_project(st, project_id)?;
    let root = PathBuf::from(&p.path);
    root.canonicalize().with_context(|| format!("the project folder {} is missing", root.display()))
}

/// Resolve `rel` inside `root` (canonical). Missing targets are allowed when `must_exist` is false.
pub fn resolve_in(root: &Path, rel: &str, must_exist: bool) -> Result<PathBuf> {
    let rel = rel.trim().replace('\\', "/");
    let mut out = root.to_path_buf();
    for c in Path::new(rel.trim_start_matches("./")).components() {
        match c {
            Component::Normal(n) => out.push(n),
            Component::CurDir => {}
            _ => bail!("\"{rel}\" is not a path inside the project folder"),
        }
    }
    // Links may point anywhere: check the real location of whatever exists.
    let mut probe = out.clone();
    while !probe.exists() {
        if must_exist {
            bail!("\"{rel}\" does not exist");
        }
        if !probe.pop() {
            break;
        }
    }
    let real = probe.canonicalize().unwrap_or(probe);
    if !real.starts_with(root) {
        bail!("\"{rel}\" leads outside the project folder");
    }
    Ok(out)
}

fn rel_of(root: &Path, p: &Path) -> String {
    p.strip_prefix(root).unwrap_or(p).to_string_lossy().replace('\\', "/")
}

fn mtime(m: &std::fs::Metadata) -> i64 {
    m.modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

pub fn list(root: &Path, rel: &str) -> Result<Vec<Entry>> {
    let dir = resolve_in(root, rel, true)?;
    if !dir.is_dir() {
        bail!("\"{rel}\" is not a folder");
    }
    let parent_ignored = rel.split('/').any(|s| IGNORED_DIRS.contains(&s));
    let mut out = Vec::new();
    for e in std::fs::read_dir(&dir).with_context(|| format!("could not read {}", dir.display()))? {
        let Ok(e) = e else { continue };
        let Ok(m) = e.metadata() else { continue };
        let name = e.file_name().to_string_lossy().to_string();
        let is_dir = m.is_dir();
        out.push(Entry {
            path: rel_of(root, &e.path()),
            ignored: parent_ignored || (is_dir && IGNORED_DIRS.contains(&name.as_str())),
            size: if is_dir { 0 } else { m.len() },
            modified: mtime(&m),
            dir: is_dir,
            name,
        });
        if out.len() >= MAX_ENTRIES {
            break;
        }
    }
    out.sort_by(|a, b| b.dir.cmp(&a.dir).then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase())));
    Ok(out)
}

/// How long one search may walk, and how many entries it may look at; a big project gives partial hits.
const FIND_TIME: std::time::Duration = std::time::Duration::from_millis(1500);
const FIND_ENTRIES: usize = 20_000;
/// Bumped by each new search; an older one sees the change and stops.
static FIND_GENERATION: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

/// Files whose relative path contains every word of `query` (case-insensitive), ignored folders skipped.
pub fn find(root: &Path, query: &str, limit: usize) -> Vec<Entry> {
    find_within(root, query, limit, FIND_ENTRIES, FIND_TIME, &|| false)
}

/// `find` with a walk budget. Stops early when `stale` says a newer search has started.
fn find_within(root: &Path, query: &str, limit: usize, max_entries: usize, max_time: std::time::Duration, stale: &dyn Fn() -> bool) -> Vec<Entry> {
    let words: Vec<String> = query.split_whitespace().map(|w| w.to_lowercase().replace('\\', "/")).collect();
    if words.is_empty() {
        return Vec::new();
    }
    let started = std::time::Instant::now();
    let walker = walkdir::WalkDir::new(root)
        .min_depth(1)
        .max_depth(12)
        .into_iter()
        .filter_entry(|e| !(e.file_type().is_dir() && IGNORED_DIRS.contains(&e.file_name().to_string_lossy().as_ref())));
    let mut out = Vec::new();
    for (seen, e) in walker.filter_map(|e| e.ok()).enumerate() {
        if seen >= max_entries || (seen % 256 == 0 && (started.elapsed() > max_time || stale())) {
            break;
        }
        let rel = rel_of(root, e.path());
        let low = rel.to_lowercase();
        if !words.iter().all(|w| low.contains(w.as_str())) {
            continue;
        }
        let Ok(m) = e.metadata() else { continue };
        out.push(Entry {
            name: e.file_name().to_string_lossy().to_string(),
            path: rel,
            dir: m.is_dir(),
            size: if m.is_dir() { 0 } else { m.len() },
            modified: mtime(&m),
            ignored: false,
        });
        if out.len() >= limit {
            break;
        }
    }
    out
}

fn ext(p: &Path) -> String {
    p.extension().map(|e| e.to_string_lossy().to_lowercase()).unwrap_or_default()
}

pub fn image_mime(ext: &str) -> Option<&'static str> {
    Some(match ext {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "bmp" => "image/bmp",
        "svg" => "image/svg+xml",
        "ico" => "image/x-icon",
        _ => return None,
    })
}

pub fn preview(root: &Path, rel: &str) -> Result<Preview> {
    let path = resolve_in(root, rel, true)?;
    let m = std::fs::metadata(&path)?;
    if m.is_dir() {
        bail!("\"{rel}\" is a folder");
    }
    let size = m.len();
    let mut out = Preview { path: rel_of(root, &path), size, ..Default::default() };
    let e = ext(&path);
    let media = image_mime(&e).or(if e == "pdf" { Some("application/pdf") } else { None });
    if let Some(mime) = media {
        if size > MAX_MEDIA {
            out.kind = "too_large".into();
            return Ok(out);
        }
        out.kind = if e == "pdf" { "pdf" } else { "image" }.into();
        out.mime = Some(mime.into());
        out.data = Some(base64::engine::general_purpose::STANDARD.encode(std::fs::read(&path)?));
        return Ok(out);
    }
    if size > MAX_TEXT {
        out.kind = "too_large".into();
        return Ok(out);
    }
    let bytes = std::fs::read(&path)?;
    if bytes.iter().take(8192).any(|b| *b == 0) {
        out.kind = "binary".into();
        return Ok(out);
    }
    out.kind = "text".into();
    out.text = Some(String::from_utf8_lossy(&bytes).into_owned());
    Ok(out)
}

/// A free name for `name` inside `dir`: "data.csv", then "data (2).csv", …
fn free_name(dir: &Path, name: &str) -> PathBuf {
    let first = dir.join(name);
    if !first.exists() {
        return first;
    }
    let p = Path::new(name);
    let stem = p.file_stem().map(|s| s.to_string_lossy().to_string()).unwrap_or_else(|| name.to_string());
    let ext = p.extension().map(|e| format!(".{}", e.to_string_lossy())).unwrap_or_default();
    (2..10_000)
        .map(|i| dir.join(format!("{stem} ({i}){ext}")))
        .find(|c| !c.exists())
        .unwrap_or(first)
}

/// Copy files from anywhere on this PC into `dest` (relative folder) of the project.
/// Returns the new relative paths.
pub fn import(root: &Path, sources: &[String], dest: &str) -> Result<Vec<String>> {
    let dest_dir = resolve_in(root, if dest.trim().is_empty() { INPUTS_DIR } else { dest }, false)?;
    std::fs::create_dir_all(&dest_dir).with_context(|| format!("could not create {}", dest_dir.display()))?;
    let mut out = Vec::new();
    for s in sources {
        let src = PathBuf::from(s);
        let m = std::fs::metadata(&src).with_context(|| format!("could not read {s}"))?;
        if !m.is_file() {
            bail!("{s} is not a file (folders cannot be attached)");
        }
        let name = src.file_name().ok_or_else(|| anyhow!("{s} has no file name"))?.to_string_lossy().to_string();
        // Already inside the project: no copy needed.
        if let Ok(real) = src.canonicalize() {
            if real.starts_with(root) {
                out.push(rel_of(root, &real));
                continue;
            }
        }
        let target = free_name(&dest_dir, &name);
        std::fs::copy(&src, &target).with_context(|| format!("could not copy {s}"))?;
        out.push(rel_of(root, &target));
    }
    Ok(out)
}

/// Save bytes (a pasted or dropped file without a path) into `dest` of the project.
pub fn save_bytes(root: &Path, name: &str, data: &[u8], dest: &str) -> Result<String> {
    let dest_dir = resolve_in(root, if dest.trim().is_empty() { INPUTS_DIR } else { dest }, false)?;
    std::fs::create_dir_all(&dest_dir)?;
    let clean: String = name
        .chars()
        .map(|c| if c.is_control() || "<>:\"/\\|?*".contains(c) { '_' } else { c })
        .collect();
    let clean = clean.trim().trim_matches('.');
    let target = free_name(&dest_dir, if clean.is_empty() { "attachment" } else { clean });
    std::fs::write(&target, data)?;
    Ok(rel_of(root, &target))
}

// ---------- commands ----------

fn blocking<T: Send + 'static>(f: impl FnOnce() -> Result<T> + Send + 'static) -> impl std::future::Future<Output = CmdResult<T>> {
    async move {
        tokio::task::spawn_blocking(f)
            .await
            .map_err(|e| e.to_string())?
            .map_err(|e| format!("{e:#}"))
    }
}

#[tauri::command]
pub async fn list_dir(state: State<'_, SharedState>, project_id: String, path: Option<String>) -> CmdResult<Vec<Entry>> {
    let root = project_root(state.inner(), &project_id).map_err(|e| format!("{e:#}"))?;
    let rel = path.unwrap_or_default();
    blocking(move || list(&root, &rel)).await
}

#[tauri::command]
pub async fn find_files(state: State<'_, SharedState>, project_id: String, query: String) -> CmdResult<Vec<Entry>> {
    let root = project_root(state.inner(), &project_id).map_err(|e| format!("{e:#}"))?;
    use std::sync::atomic::Ordering;
    let gen = FIND_GENERATION.fetch_add(1, Ordering::SeqCst) + 1;
    let stale = move || FIND_GENERATION.load(Ordering::SeqCst) != gen;
    blocking(move || Ok(find_within(&root, &query, 200, FIND_ENTRIES, FIND_TIME, &stale))).await
}

#[tauri::command]
pub async fn read_project_file(state: State<'_, SharedState>, project_id: String, path: String) -> CmdResult<Preview> {
    let root = project_root(state.inner(), &project_id).map_err(|e| format!("{e:#}"))?;
    blocking(move || preview(&root, &path)).await
}

#[tauri::command]
pub async fn import_files(
    state: State<'_, SharedState>,
    project_id: String,
    paths: Vec<String>,
    dest: Option<String>,
) -> CmdResult<Vec<String>> {
    let root = project_root(state.inner(), &project_id).map_err(|e| format!("{e:#}"))?;
    let dest = dest.unwrap_or_else(|| INPUTS_DIR.to_string());
    blocking(move || import(&root, &paths, &dest)).await
}

#[tauri::command]
pub async fn save_attachment(
    state: State<'_, SharedState>,
    project_id: String,
    name: String,
    data: String,
    dest: Option<String>,
) -> CmdResult<String> {
    let root = project_root(state.inner(), &project_id).map_err(|e| format!("{e:#}"))?;
    let bytes = base64::engine::general_purpose::STANDARD.decode(data.trim()).map_err(|e| format!("bad attachment data: {e}"))?;
    let dest = dest.unwrap_or_else(|| INPUTS_DIR.to_string());
    blocking(move || save_bytes(&root, &name, &bytes, &dest)).await
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp() -> PathBuf {
        let d = std::env::temp_dir().join(format!("lf-files-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(d.join("src")).unwrap();
        std::fs::create_dir_all(d.join(".git")).unwrap();
        std::fs::write(d.join("src/a.py"), "print(1)\n").unwrap();
        std::fs::write(d.join("img.png"), [0x89, b'P', b'N', b'G', 0, 0]).unwrap();
        std::fs::write(d.join("blob.bin"), [1, 0, 2]).unwrap();
        d.canonicalize().unwrap()
    }

    #[test]
    fn refuses_paths_outside() {
        let root = tmp();
        assert!(resolve_in(&root, "../x", false).is_err());
        assert!(resolve_in(&root, "src/../../x", false).is_err());
        assert!(resolve_in(&root, "C:/Windows", false).is_err());
        assert!(resolve_in(&root, "/etc", false).is_err());
        assert!(resolve_in(&root, "src/a.py", true).is_ok());
        assert!(resolve_in(&root, "inputs/new.csv", false).is_ok());
        assert!(resolve_in(&root, "nope.txt", true).is_err());
    }

    #[test]
    fn lists_dirs_first_and_greys_ignored() {
        let root = tmp();
        let l = list(&root, "").unwrap();
        assert!(l[0].dir);
        assert!(l.iter().any(|e| e.name == ".git" && e.ignored));
        assert!(l.iter().any(|e| e.name == "src" && !e.ignored));
        let s = list(&root, "src").unwrap();
        assert_eq!(s[0].path, "src/a.py");
    }

    #[test]
    fn finds_by_words_and_skips_ignored() {
        let root = tmp();
        std::fs::write(root.join(".git/a_config.py"), "").unwrap();
        let hits = find(&root, "src A.PY", 10);
        assert_eq!(hits.iter().map(|e| e.path.as_str()).collect::<Vec<_>>(), vec!["src/a.py"]);
        assert!(find(&root, "  ", 10).is_empty());
    }

    #[test]
    fn find_stops_at_its_budget() {
        let root = tmp();
        for i in 0..600 {
            std::fs::write(root.join(format!("f{i}.txt")), "").unwrap();
        }
        let all = find_within(&root, "f", 10_000, FIND_ENTRIES, FIND_TIME, &|| false);
        assert!(all.len() >= 600);
        let few = find_within(&root, "f", 10_000, 50, FIND_TIME, &|| false);
        assert!(few.len() <= 50, "{}", few.len());
        // A newer search makes this one stop at its first check.
        assert!(find_within(&root, "f", 10_000, FIND_ENTRIES, FIND_TIME, &|| true).is_empty());
    }

    #[test]
    fn previews_by_kind() {
        let root = tmp();
        assert_eq!(preview(&root, "src/a.py").unwrap().text.as_deref(), Some("print(1)\n"));
        let img = preview(&root, "img.png").unwrap();
        assert_eq!((img.kind.as_str(), img.mime.as_deref()), ("image", Some("image/png")));
        assert_eq!(preview(&root, "blob.bin").unwrap().kind, "binary");
    }

    #[test]
    fn imports_into_inputs_without_overwriting() {
        let root = tmp();
        let src = std::env::temp_dir().join(format!("lf-src-{}.csv", uuid::Uuid::new_v4()));
        std::fs::write(&src, "a,b\n").unwrap();
        let s = src.display().to_string();
        let first = import(&root, &[s.clone()], "").unwrap();
        let second = import(&root, &[s], "").unwrap();
        assert!(first[0].starts_with("inputs/"));
        assert_ne!(first[0], second[0]);
        assert!(second[0].contains("(2)"));
        // A file already in the project is referenced, not copied.
        let inside = root.join("src/a.py").display().to_string();
        assert_eq!(import(&root, &[inside], "").unwrap(), vec!["src/a.py".to_string()]);
        assert_eq!(save_bytes(&root, "pa:ste.png", b"x", "").unwrap(), "inputs/pa_ste.png");
    }
}
