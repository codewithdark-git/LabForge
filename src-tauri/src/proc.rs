//! Child-process helpers. Every child is spawned without a console window.
//!
//! npm-installed CLIs on Windows are `.cmd` shims. Rust refuses to pass arbitrary
//! arguments (quotes, newlines) to batch files, so `resolve` unwraps an npm shim
//! into `node <script.js>` when possible.
use std::path::{Path, PathBuf};

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// Find an executable on PATH, honoring PATHEXT. Returns the full path.
pub fn which(name: &str) -> Option<PathBuf> {
    let p = Path::new(name);
    if p.is_absolute() && p.exists() {
        return Some(p.to_path_buf());
    }
    let exts: Vec<String> = if cfg!(windows) {
        std::env::var("PATHEXT")
            .unwrap_or_else(|_| ".COM;.EXE;.BAT;.CMD".into())
            .split(';')
            .filter(|s| !s.is_empty())
            .map(|s| s.to_ascii_lowercase())
            .collect()
    } else {
        vec![String::new()]
    };
    let mut dirs: Vec<PathBuf> = std::env::split_paths(&std::env::var_os("PATH").unwrap_or_default()).collect();
    // Common install dirs that GUI apps may not have on PATH.
    if let Some(home) = std::env::var_os("USERPROFILE").map(PathBuf::from) {
        dirs.push(home.join(".local").join("bin"));
        dirs.push(home.join("AppData").join("Roaming").join("npm"));
        dirs.push(home.join(".cargo").join("bin"));
        dirs.push(home.join(".bun").join("bin"));
    }
    if let Some(la) = std::env::var_os("LOCALAPPDATA").map(PathBuf::from) {
        dirs.push(la.join("Programs").join("OpenAI").join("Codex").join("bin"));
    }
    // Prefer real executables over shims.
    let mut order = vec![".exe".to_string(), ".com".to_string()];
    for e in exts {
        if !order.contains(&e) {
            order.push(e);
        }
    }
    for dir in &dirs {
        for ext in &order {
            let cand = dir.join(format!("{name}{ext}"));
            if cand.is_file() {
                return Some(cand);
            }
        }
    }
    None
}

/// Program plus leading args needed to launch `name` safely with arbitrary args.
#[derive(Debug, Clone)]
pub struct Launch {
    pub program: PathBuf,
    pub prefix_args: Vec<String>,
}

pub fn resolve(name: &str) -> Option<Launch> {
    let path = which(name)?;
    let ext = path.extension().and_then(|e| e.to_str()).unwrap_or("").to_ascii_lowercase();
    if ext == "cmd" || ext == "bat" {
        if let Some(l) = unwrap_npm_shim(&path) {
            return Some(l);
        }
        // Fall back to cmd.exe /c (args with quotes/newlines may be rejected).
        return Some(Launch {
            program: PathBuf::from("cmd.exe"),
            prefix_args: vec!["/d".into(), "/s".into(), "/c".into(), path.to_string_lossy().into_owned()],
        });
    }
    Some(Launch { program: path, prefix_args: vec![] })
}

/// npm shims contain a line like: "%_prog%"  "%dp0%\node_modules\pkg\bin\cli.js" %*
fn unwrap_npm_shim(shim: &Path) -> Option<Launch> {
    let text = std::fs::read_to_string(shim).ok()?;
    let dir = shim.parent()?;
    let re = regex::Regex::new(r#""%dp0%\\([^"]+)""#).ok()?;
    let rel = re.captures_iter(&text).last()?.get(1)?.as_str().to_string();
    let target = dir.join(rel.replace('\\', "/"));
    if !target.exists() {
        return None;
    }
    let t_ext = target.extension().and_then(|e| e.to_str()).unwrap_or("").to_ascii_lowercase();
    if t_ext == "exe" {
        return Some(Launch { program: target, prefix_args: vec![] });
    }
    let node = dir.join("node.exe");
    let node = if node.exists() { node } else { which("node")? };
    Some(Launch { program: node, prefix_args: vec![target.to_string_lossy().into_owned()] })
}

/// A tokio Command with no console window and piped stdio defaults left to caller.
pub fn command(program: impl AsRef<std::ffi::OsStr>) -> tokio::process::Command {
    #[allow(unused_mut)]
    let mut c = tokio::process::Command::new(program);
    #[cfg(windows)]
    c.creation_flags(CREATE_NO_WINDOW);
    c
}

pub fn command_for(l: &Launch) -> tokio::process::Command {
    let mut c = command(&l.program);
    c.args(&l.prefix_args);
    c
}

/// Blocking std Command with no console window.
pub fn std_command(program: impl AsRef<std::ffi::OsStr>) -> std::process::Command {
    #[allow(unused_mut)]
    let mut c = std::process::Command::new(program);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        c.creation_flags(CREATE_NO_WINDOW);
    }
    c
}

/// Run a program and capture trimmed stdout (or stderr if stdout is empty). None on failure.
pub async fn capture(program: &Path, args: &[&str]) -> Option<String> {
    let fut = command(program).args(args).kill_on_drop(true).output();
    let out = tokio::time::timeout(std::time::Duration::from_secs(20), fut).await.ok()?.ok()?;
    let s = String::from_utf8_lossy(&out.stdout).trim().to_string();
    if !s.is_empty() {
        return Some(s);
    }
    let e = String::from_utf8_lossy(&out.stderr).trim().to_string();
    if out.status.success() || !e.is_empty() { Some(e) } else { None }
}

/// If LabForge was itself started from inside a Claude Code session (a terminal in
/// Claude Code, or an agent launching it), that session's variables leak into every
/// child and make a nested `claude` act as a sub-session of it (wrong auth, wrong
/// base URL). Strip them so agent CLIs see the user's own configuration.
pub fn scrub_host_agent_env(c: &mut tokio::process::Command) {
    let nested = std::env::var_os("CLAUDECODE").is_some() || std::env::var_os("CLAUDE_CODE_SESSION_ID").is_some();
    for (k, _) in std::env::vars_os() {
        let Some(k) = k.to_str() else { continue };
        let host_var = k == "CLAUDECODE"
            || k == "CLAUDE_PID"
            || k == "CLAUDE_EFFORT"
            || k.starts_with("CLAUDE_CODE_")
            || k.starts_with("CLAUDE_AGENT_SDK_")
            || k.starts_with("CLAUDE_PREVIEW_");
        // A base URL inherited from a host session points at that session's proxy.
        if host_var || (nested && k == "ANTHROPIC_BASE_URL") {
            c.env_remove(k);
        }
    }
}

/// Kill a process tree (Windows: taskkill /T /F).
pub fn kill_tree(pid: u32) {
    #[cfg(windows)]
    {
        let _ = std_command("taskkill").args(["/PID", &pid.to_string(), "/T", "/F"]).output();
    }
    #[cfg(not(windows))]
    {
        let _ = std::process::Command::new("kill").args(["-TERM", &format!("-{pid}")]).output();
    }
}
