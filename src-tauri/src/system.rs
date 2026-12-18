//! System check: GPU, Python/torch, Git, Node, Kaggle CLI.
//!
//! Python detection order: setting "python.path" → `python` on PATH (the
//! Microsoft Store alias under WindowsApps only if it actually runs) → `py -3`
//! → `python3`. The detected interpreter is resolved to its real
//! `sys.executable` and cached for `python_path`.
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Mutex;
use std::time::Duration;

use once_cell::sync::Lazy;
use serde::Serialize;
use tauri::State;

use crate::commands::CmdResult;
use crate::db;
use crate::proc;
use crate::state::SharedState;

#[derive(Serialize, Default, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Gpu { pub name: String, pub memory_mb: Option<u64>, pub driver: Option<String>, pub cuda: bool }

#[derive(Serialize, Default, Clone)]
#[serde(rename_all = "camelCase")]
pub struct CheckItem { pub found: bool, pub version: Option<String>, pub path: Option<String>, pub detail: Option<String> }

#[derive(Serialize, Default, Clone)]
#[serde(rename_all = "camelCase")]
pub struct PythonCheck {
    #[serde(flatten)] pub base: CheckItem,
    pub torch: Option<String>,
    pub torch_cuda: Option<bool>,
}

#[derive(Serialize, Default, Clone)]
#[serde(rename_all = "camelCase")]
pub struct SystemReport {
    pub os: String, pub gpus: Vec<Gpu>, pub python: PythonCheck,
    pub git: CheckItem, pub node: CheckItem, pub kaggle_cli: CheckItem,
}

const PROBE_TIMEOUT: Duration = Duration::from_secs(20);
const TORCH_TIMEOUT: Duration = Duration::from_secs(60);
const PIP_TIMEOUT: Duration = Duration::from_secs(15 * 60);

/// Auto-detected interpreter: (when it was looked for, what was found). A Python that was found
/// is kept while it exists; "not found" is kept for NO_PYTHON_TTL so each shell call does not probe again.
static DETECTED_PYTHON: Lazy<Mutex<Option<(std::time::Instant, Option<PathBuf>)>>> = Lazy::new(|| Mutex::new(None));
const NO_PYTHON_TTL: Duration = Duration::from_secs(60);

/// Forget the detected Python (settings changed), so the next use looks again.
pub fn forget_detected_python() {
    *DETECTED_PYTHON.lock().unwrap() = None;
}
/// python exe → its per-user Scripts dir.
static USER_SCRIPTS: Lazy<Mutex<HashMap<PathBuf, Option<PathBuf>>>> = Lazy::new(|| Mutex::new(HashMap::new()));
/// python exe → `kaggle` package importable (only positive results are cached).
static KAGGLE_MODULE: Lazy<Mutex<HashMap<PathBuf, bool>>> = Lazy::new(|| Mutex::new(HashMap::new()));

// ---------- commands ----------

#[tauri::command]
pub async fn system_check(state: State<'_, SharedState>) -> CmdResult<SystemReport> {
    let st: SharedState = state.inner().clone();

    let python_branch = async {
        let st2 = st.clone();
        let py = tokio::task::spawn_blocking(move || detect_python(&st2, true)).await.ok().flatten();
        let (python, kaggle_cli) = match py {
            Some(py) => tokio::join!(python_check(&py), kaggle_check(Some(py.clone()))),
            None => {
                let missing = PythonCheck {
                    base: CheckItem {
                        found: false,
                        detail: Some(
                            "Python was not found. Install Python 3.10+ from python.org (tick \"Add python.exe to PATH\") \
                             or set its path in Settings → System."
                                .into(),
                        ),
                        ..Default::default()
                    },
                    ..Default::default()
                };
                (missing, kaggle_check(None).await)
            }
        };
        (python, kaggle_cli)
    };

    let (os, gpus, (python, kaggle_cli), git, node) = tokio::join!(
        os_string(),
        detect_gpus(),
        python_branch,
        tool_check("git", "Git was not found. Install it from https://git-scm.com/download/win."),
        tool_check("node", "Node.js was not found. Install the LTS release from https://nodejs.org (needed by some agent CLIs)."),
    );
    Ok(SystemReport { os, gpus, python, git, node, kaggle_cli })
}

#[tauri::command]
pub async fn install_python_package(state: State<'_, SharedState>, pkg: String) -> CmdResult<String> {
    static ALLOWED: Lazy<regex::Regex> = Lazy::new(|| regex::Regex::new(r"^[A-Za-z0-9_.\-\[\]=<>~!]+$").unwrap());
    let pkg = pkg.trim().to_string();
    if pkg.is_empty() || pkg.starts_with('-') || pkg.len() > 200 || !ALLOWED.is_match(&pkg) {
        return Err(format!(
            "'{pkg}' is not a valid package name. Use a plain requirement such as 'kaggle' or 'torch>=2.2'."
        ));
    }
    let st: SharedState = state.inner().clone();
    let py = tokio::task::spawn_blocking(move || python_path(&st))
        .await
        .ok()
        .flatten()
        .ok_or("Python was not found. Install Python 3.10+ from python.org or set its path in Settings → System.")?;

    let run = |user: bool| {
        let py = py.clone();
        let pkg = pkg.clone();
        async move {
            let mut args = vec!["-m", "pip", "install", "--disable-pip-version-check", "--upgrade"];
            if user {
                args.push("--user");
            }
            args.push(&pkg);
            run_output(&py, &args, PIP_TIMEOUT).await
        }
    };
    let mut res = run(true).await;
    // Virtual environments reject --user; retry inside the venv.
    if let Some(out) = &res {
        if !out.ok && out.text.contains("User site-packages are not visible") {
            res = run(false).await;
        }
    }
    // Installation may have changed what is importable / on disk.
    KAGGLE_MODULE.lock().unwrap().clear();
    USER_SCRIPTS.lock().unwrap().clear();
    match res {
        None => Err(format!(
            "pip did not finish within {} minutes or could not be started with {}.",
            PIP_TIMEOUT.as_secs() / 60,
            py.display()
        )),
        Some(out) if out.ok => Ok(out.text),
        Some(out) => {
            let tail = tail_lines(&out.text, 40);
            if out.text.contains("No module named pip") {
                Err(format!("pip is not available for {}. Run 'python -m ensurepip --upgrade' and try again.\n{tail}", py.display()))
            } else {
                Err(format!("pip install {pkg} failed:\n{tail}"))
            }
        }
    }
}

// ---------- python ----------

/// Path to a usable Python interpreter (setting "python.path" overrides detection).
pub fn python_path(st: &SharedState) -> Option<PathBuf> {
    detect_python(st, false)
}

/// The interpreter configured in setting "python.path", if it exists on disk.
/// Accepts either the python.exe path or the folder containing it.
pub fn python_setting(st: &SharedState) -> Option<PathBuf> {
    let raw: String = db::get_setting::<String>(st, "python.path")?;
    let raw = raw.trim().trim_matches('"').to_string();
    if raw.is_empty() {
        return None;
    }
    let p = PathBuf::from(&raw);
    if p.is_dir() {
        for name in ["python.exe", "python3.exe", "python"] {
            let c = p.join(name);
            if c.is_file() {
                return Some(c);
            }
        }
        return None;
    }
    p.is_file().then_some(p)
}

/// The Python chosen in Settings, else the one found on this PC (remembered after the first look).
pub fn local_python(st: &SharedState) -> Option<PathBuf> {
    detect_python(st, false)
}

fn detect_python(st: &SharedState, refresh: bool) -> Option<PathBuf> {
    if let Some(p) = python_setting(st) {
        return Some(p);
    }
    if !refresh {
        match DETECTED_PYTHON.lock().unwrap().clone() {
            Some((_, Some(p))) if p.is_file() => return Some(p),
            Some((at, None)) if at.elapsed() < NO_PYTHON_TTL => return None,
            _ => {}
        }
    }
    let found = detect_python_uncached();
    *DETECTED_PYTHON.lock().unwrap() = Some((std::time::Instant::now(), found.clone()));
    found
}

fn detect_python_uncached() -> Option<PathBuf> {
    const EXE: &str = "import sys;print(sys.executable)";
    if let Some(p) = proc::which("python") {
        if is_windows_apps(&p) {
            // Store alias: only counts if it is a real install that runs.
            if let Some(real) = std_probe_path(&p, &["-c", EXE]) {
                return Some(real);
            }
        } else {
            return Some(std_probe_path(&p, &["-c", EXE]).unwrap_or(p));
        }
    }
    if let Some(py) = proc::which("py") {
        if let Some(real) = std_probe_path(&py, &["-3", "-c", EXE]) {
            return Some(real);
        }
    }
    if let Some(p) = proc::which("python3") {
        if let Some(real) = std_probe_path(&p, &["-c", EXE]) {
            return Some(real);
        }
    }
    None
}

fn is_windows_apps(p: &Path) -> bool {
    let s = p.to_string_lossy().to_ascii_lowercase().replace('\\', "/");
    s.contains("/windowsapps/")
}

/// Run a probe that prints a path on its last stdout line; returns it if it exists.
fn std_probe_path(program: &Path, args: &[&str]) -> Option<PathBuf> {
    let out = std_capture(program, args, PROBE_TIMEOUT)?;
    if !out.ok {
        return None;
    }
    let line = out.stdout.lines().map(str::trim).filter(|l| !l.is_empty()).last()?;
    let p = PathBuf::from(line);
    p.is_file().then_some(p)
}

async fn python_check(py: &Path) -> PythonCheck {
    let torch_code = "import json\ntry:\n import torch\n print(json.dumps([torch.__version__, bool(torch.cuda.is_available())]))\nexcept ImportError:\n print('null')\n";
    let ver_args = ["--version"];
    let torch_args = ["-c", torch_code];
    let (ver, torch) = tokio::join!(
        run_output(py, &ver_args, PROBE_TIMEOUT),
        run_output(py, &torch_args, TORCH_TIMEOUT),
    );
    let Some(ver) = ver.filter(|o| o.ok) else {
        return PythonCheck {
            base: CheckItem {
                found: false,
                path: Some(py.display().to_string()),
                detail: Some(format!(
                    "{} did not run. Reinstall Python or point Settings → System at a working python.exe.",
                    py.display()
                )),
                ..Default::default()
            },
            ..Default::default()
        };
    };
    let mut check = PythonCheck {
        base: CheckItem {
            found: true,
            version: extract_version(&ver.text),
            path: Some(py.display().to_string()),
            detail: None,
        },
        ..Default::default()
    };
    match torch {
        Some(o) if o.ok => {
            let last = o.stdout.lines().map(str::trim).filter(|l| !l.is_empty()).last().unwrap_or("null");
            if let Ok(serde_json::Value::Array(a)) = serde_json::from_str::<serde_json::Value>(last) {
                check.torch = a.first().and_then(|v| v.as_str()).map(str::to_string);
                check.torch_cuda = a.get(1).and_then(|v| v.as_bool());
                if check.torch_cuda == Some(false) {
                    check.base.detail = Some(
                        "PyTorch is installed without CUDA support (or no NVIDIA GPU is usable). \
                         Install a CUDA build from https://pytorch.org/get-started/locally/ to train on the local GPU."
                            .into(),
                    );
                }
            } else {
                check.base.detail = Some("PyTorch is not installed in this Python (pip install torch).".into());
            }
        }
        Some(o) => {
            check.base.detail = Some(format!("Importing torch failed: {}", tail_lines(&o.text, 3)));
        }
        None => {
            check.base.detail = Some("Importing torch took longer than 60 s; the check was skipped.".into());
        }
    }
    check
}

/// The per-user Scripts dir of an interpreter (where `pip install --user` puts CLIs).
pub fn python_user_scripts(py: &Path) -> Option<PathBuf> {
    if let Some(v) = USER_SCRIPTS.lock().unwrap().get(py) {
        return v.clone();
    }
    let out = std_capture(
        py,
        &["-c", "import sysconfig,os;print(sysconfig.get_path('scripts', os.name+'_user'))"],
        PROBE_TIMEOUT,
    );
    let dir = out.filter(|o| o.ok).and_then(|o| {
        let line = o.stdout.lines().map(str::trim).filter(|l| !l.is_empty()).last()?.to_string();
        Some(PathBuf::from(line))
    });
    USER_SCRIPTS.lock().unwrap().insert(py.to_path_buf(), dir.clone());
    dir
}

fn python_has_module(py: &Path, module: &str) -> bool {
    if module == "kaggle" && KAGGLE_MODULE.lock().unwrap().get(py).copied().unwrap_or(false) {
        return true;
    }
    let code = format!("import importlib.util,sys;sys.exit(0 if importlib.util.find_spec('{module}') else 3)");
    let ok = std_capture(py, &["-c", &code], PROBE_TIMEOUT).map(|o| o.ok).unwrap_or(false);
    if ok && module == "kaggle" {
        KAGGLE_MODULE.lock().unwrap().insert(py.to_path_buf(), true);
    }
    ok
}

// ---------- kaggle CLI ----------

/// Locate the Kaggle CLI: `kaggle` on PATH, then the interpreter's Scripts dirs,
/// then `python -m kaggle.cli`. Blocking (may start Python once); returns the
/// launch plus a human-readable location.
pub fn find_kaggle_cli(python: Option<&Path>) -> Option<(proc::Launch, String)> {
    if let Some(l) = proc::resolve("kaggle") {
        let shown = l.program.display().to_string();
        return Some((l, shown));
    }
    if let Some(py) = python {
        let mut dirs = Vec::new();
        if let Some(d) = py.parent() {
            dirs.push(d.join("Scripts"));
            dirs.push(d.to_path_buf());
        }
        if let Some(d) = python_user_scripts(py) {
            dirs.push(d);
        }
        for d in dirs {
            for name in ["kaggle.exe", "kaggle"] {
                let c = d.join(name);
                if c.is_file() && c.extension().map(|e| e.eq_ignore_ascii_case("exe")).unwrap_or(!cfg!(windows)) {
                    let shown = c.display().to_string();
                    return Some((proc::Launch { program: c, prefix_args: vec![] }, shown));
                }
            }
        }
        if python_has_module(py, "kaggle") {
            let shown = format!("{} -m kaggle.cli", py.display());
            return Some((
                proc::Launch { program: py.to_path_buf(), prefix_args: vec!["-m".into(), "kaggle.cli".into()] },
                shown,
            ));
        }
    }
    None
}

/// `kaggle --version` → "2.2.5".
pub async fn kaggle_cli_version(l: &proc::Launch) -> Option<String> {
    // Kaggle CLI 1.x authenticates on import and exits before printing the
    // version when no kaggle.json exists (Labmoss never writes one). Placeholder
    // credentials and a throwaway config dir let the probe run offline without
    // reading or creating ~/.kaggle.
    let probe_cfg = std::env::temp_dir().join("labmoss-kaggle-probe");
    let _ = std::fs::create_dir_all(&probe_cfg);
    let mut c = proc::command_for(l);
    c.arg("--version")
        .env("KAGGLE_USERNAME", "labmoss-probe")
        .env("KAGGLE_KEY", "0")
        .env("KAGGLE_CONFIG_DIR", &probe_cfg)
        .env_remove("KAGGLE_API_TOKEN")
        .env("PYTHONIOENCODING", "utf-8")
        .env("PYTHONUTF8", "1")
        .stdin(Stdio::null())
        .kill_on_drop(true);
    let out = tokio::time::timeout(PROBE_TIMEOUT, c.output()).await.ok()?.ok()?;
    let text = format!("{}\n{}", String::from_utf8_lossy(&out.stdout), String::from_utf8_lossy(&out.stderr));
    text.lines().filter(|l| l.to_ascii_lowercase().contains("kaggle")).find_map(extract_version)
        .or_else(|| if out.status.success() { extract_version(&text) } else { None })
}

async fn kaggle_check(py: Option<PathBuf>) -> CheckItem {
    let found = tokio::task::spawn_blocking(move || find_kaggle_cli(py.as_deref())).await.ok().flatten();
    match found {
        Some((l, shown)) => {
            let version = kaggle_cli_version(&l).await;
            CheckItem { found: true, detail: None, path: Some(shown), version }
        }
        None => CheckItem {
            found: false,
            detail: Some("The Kaggle CLI is not installed. Use \"Install kaggle CLI\" (runs pip install --user kaggle).".into()),
            ..Default::default()
        },
    }
}

// ---------- git / node / os ----------

async fn tool_check(name: &str, missing: &str) -> CheckItem {
    let Some(path) = proc::which(name) else {
        return CheckItem { found: false, detail: Some(missing.into()), ..Default::default() };
    };
    let launch = proc::resolve(name).unwrap_or(proc::Launch { program: path.clone(), prefix_args: vec![] });
    let mut c = proc::command_for(&launch);
    c.arg("--version").stdin(Stdio::null()).kill_on_drop(true);
    let out = tokio::time::timeout(PROBE_TIMEOUT, c.output()).await.ok().and_then(|r| r.ok());
    match out {
        Some(o) if o.status.success() => CheckItem {
            found: true,
            version: extract_version(&String::from_utf8_lossy(&o.stdout)),
            path: Some(path.display().to_string()),
            detail: None,
        },
        _ => CheckItem {
            found: false,
            version: None,
            path: Some(path.display().to_string()),
            detail: Some(format!("{} was found but '{name} --version' failed. Reinstall it. {missing}", path.display())),
        },
    }
}

async fn os_string() -> String {
    let cmd = std::env::var_os("ComSpec").map(PathBuf::from).unwrap_or_else(|| PathBuf::from("cmd.exe"));
    let out = run_output(&cmd, &["/d", "/c", "ver"], PROBE_TIMEOUT).await;
    out.map(|o| o.stdout.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| format!("{} {}", std::env::consts::OS, std::env::consts::ARCH))
}

// ---------- GPUs ----------

async fn detect_gpus() -> Vec<Gpu> {
    let smi = proc::which("nvidia-smi").or_else(|| {
        let p = PathBuf::from("C:/Windows/System32/nvidia-smi.exe");
        p.is_file().then_some(p)
    });
    if let Some(smi) = smi {
        let out = run_output(
            &smi,
            &["--query-gpu=name,memory.total,driver_version", "--format=csv,noheader,nounits"],
            PROBE_TIMEOUT,
        )
        .await;
        if let Some(o) = out.filter(|o| o.ok) {
            let gpus = parse_nvidia_smi(&o.stdout);
            if !gpus.is_empty() {
                return gpus;
            }
        }
    }
    let ps = proc::which("powershell").unwrap_or_else(|| PathBuf::from("C:/Windows/System32/WindowsPowerShell/v1.0/powershell.exe"));
    let out = run_output(
        &ps,
        &[
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            "Get-CimInstance Win32_VideoController | Select-Object Name,AdapterRAM,DriverVersion | ConvertTo-Json -Compress",
        ],
        PROBE_TIMEOUT,
    )
    .await;
    out.filter(|o| o.ok).map(|o| parse_cim(&o.stdout)).unwrap_or_default()
}

fn parse_nvidia_smi(text: &str) -> Vec<Gpu> {
    text.lines()
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .filter_map(|l| {
            let mut parts = l.rsplitn(3, ',').map(str::trim);
            let driver = parts.next()?;
            let mem = parts.next()?;
            let name = parts.next()?;
            Some(Gpu {
                name: name.to_string(),
                memory_mb: mem.parse::<f64>().ok().map(|m| m as u64),
                driver: Some(driver.to_string()).filter(|d| !d.is_empty() && d != "[N/A]"),
                cuda: true,
            })
        })
        .collect()
}

fn parse_cim(text: &str) -> Vec<Gpu> {
    let v: serde_json::Value = match serde_json::from_str(text.trim()) {
        Ok(v) => v,
        Err(_) => return vec![],
    };
    let items = match v {
        serde_json::Value::Array(a) => a,
        o @ serde_json::Value::Object(_) => vec![o],
        _ => vec![],
    };
    items
        .iter()
        .filter_map(|it| {
            let name = it.get("Name")?.as_str()?.trim().to_string();
            if name.is_empty() {
                return None;
            }
            let ram = it.get("AdapterRAM").and_then(|r| r.as_f64()).filter(|r| *r > 0.0);
            Some(Gpu {
                name,
                memory_mb: ram.map(|r| (r / 1_048_576.0).round() as u64),
                driver: it.get("DriverVersion").and_then(|d| d.as_str()).map(str::to_string),
                cuda: false,
            })
        })
        .collect()
}

// ---------- helpers ----------

pub(crate) struct ProcOutput {
    pub ok: bool,
    pub stdout: String,
    /// stdout followed by stderr.
    pub text: String,
}

/// Async run with timeout (child killed on timeout). None if it could not start or timed out.
async fn run_output(program: &Path, args: &[&str], timeout: Duration) -> Option<ProcOutput> {
    let mut c = proc::command(program);
    c.args(args)
        .env("PYTHONIOENCODING", "utf-8")
        .env("PYTHONUTF8", "1")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    let out = tokio::time::timeout(timeout, c.output()).await.ok()?.ok()?;
    Some(to_output(out))
}

fn to_output(out: std::process::Output) -> ProcOutput {
    let stdout = String::from_utf8_lossy(&out.stdout).into_owned();
    let stderr = String::from_utf8_lossy(&out.stderr).into_owned();
    let text = match (stdout.trim().is_empty(), stderr.trim().is_empty()) {
        (_, true) => stdout.clone(),
        (true, false) => stderr,
        (false, false) => format!("{}\n{}", stdout.trim_end(), stderr),
    };
    ProcOutput { ok: out.status.success(), stdout, text }
}

/// Blocking run with timeout (process tree killed on timeout).
fn std_capture(program: &Path, args: &[&str], timeout: Duration) -> Option<ProcOutput> {
    let child = proc::std_command(program)
        .args(args)
        .env("PYTHONIOENCODING", "utf-8")
        .env("PYTHONUTF8", "1")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .ok()?;
    let pid = child.id();
    proc::tie_to_app(Some(pid));
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let _ = tx.send(child.wait_with_output());
    });
    match rx.recv_timeout(timeout) {
        Ok(Ok(out)) => Some(to_output(out)),
        Ok(Err(_)) => None,
        Err(_) => {
            proc::kill_tree(pid);
            None
        }
    }
}

fn extract_version(text: &str) -> Option<String> {
    static RE: Lazy<regex::Regex> = Lazy::new(|| regex::Regex::new(r"\d+(?:\.\d+)+").unwrap());
    RE.find(text).map(|m| m.as_str().to_string())
}

fn tail_lines(text: &str, n: usize) -> String {
    let lines: Vec<&str> = text.trim_end().lines().collect();
    lines[lines.len().saturating_sub(n)..].join("\n")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_nvidia_smi() {
        let g = parse_nvidia_smi("NVIDIA GeForce RTX 4090, 24564, 551.86\nTesla T4, 15360, [N/A]\n");
        assert_eq!(g.len(), 2);
        assert_eq!(g[0].name, "NVIDIA GeForce RTX 4090");
        assert_eq!(g[0].memory_mb, Some(24564));
        assert_eq!(g[1].driver, None);
    }

    #[test]
    fn parses_cim_single_and_array() {
        let one = parse_cim(r#"{"Name":"Intel(R) UHD","AdapterRAM":1073741824,"DriverVersion":"31.0"}"#);
        assert_eq!(one.len(), 1);
        assert_eq!(one[0].memory_mb, Some(1024));
        let many = parse_cim(r#"[{"Name":"A","AdapterRAM":null,"DriverVersion":null},{"Name":"B","AdapterRAM":-1}]"#);
        assert_eq!(many.len(), 2);
        assert_eq!(many[0].memory_mb, None);
    }

    #[test]
    fn versions() {
        assert_eq!(extract_version("git version 2.45.1.windows.1").as_deref(), Some("2.45.1"));
        assert_eq!(extract_version("Python 3.14.4").as_deref(), Some("3.14.4"));
        assert_eq!(extract_version("v22.1.0").as_deref(), Some("22.1.0"));
    }
}
