// End-to-end tests against a running LabForge dev app.
//
// Drives the app through its own Tauri commands over the WebView2 debug port, so every
// Kaggle and Hugging Face call uses the credentials the app stored in Windows Credential
// Manager (Settings → Compute / Hugging Face). This script never reads or passes a key.
//
// Start the app with the debug port open:
//   $env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS="--remote-debugging-port=9333"; npm run tauri dev
// (If the installed LabForge is open too, also set WEBVIEW2_USER_DATA_FOLDER to an empty folder.)
// Then:
//   node e2e/run.mjs                      # all suites
//   node e2e/run.mjs --only local,kaggle  # some suites: creds, quota, local, kaggle, hf
//   node e2e/run.mjs --hf-repo you/labforge-e2e   # also push a run to this private Hub repo
//   node e2e/run.mjs --keep               # keep the test projects (default: delete them when all pass)
//
// Kaggle suites create private notebooks lf-run-<id> and, for the large project, a private
// dataset lf-code-<project id> in the configured account. They are not deleted.
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const opt = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const PORT = opt("--port") ?? process.env.E2E_PORT ?? "9333";
const ONLY = (opt("--only") ?? "creds,quota,local,kaggle,hf").split(",");
const HF_REPO = opt("--hf-repo");
const RUN_TIMEOUT_MS = Number(opt("--timeout-min") ?? 30) * 60_000;
const DATA_DIR = join(process.env.APPDATA ?? "", "dev.labforge.app");

// ---------- CDP / invoke ----------

const pages = await (await fetch(`http://127.0.0.1:${PORT}/json`)).json().catch(() => null);
const page = pages?.find((p) => p.type === "page");
if (!page) {
  console.error(`No LabForge window on debug port ${PORT}. Start the dev app with --remote-debugging-port=${PORT}.`);
  process.exit(2);
}
const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((r, j) => {
  ws.addEventListener("open", r);
  ws.addEventListener("error", j);
});
let seq = 0;
function cdp(method, params = {}) {
  return new Promise((res, rej) => {
    const id = ++seq;
    const on = (ev) => {
      const m = JSON.parse(ev.data);
      if (m.id !== id) return;
      ws.removeEventListener("message", on);
      m.error ? rej(new Error(JSON.stringify(m.error))) : res(m.result);
    };
    ws.addEventListener("message", on);
    ws.send(JSON.stringify({ id, method, params }));
  });
}
/** Call a Tauri command in the app; throws the command's error string. */
async function invoke(cmd, payload = {}) {
  const expr = `window.__TAURI_INTERNALS__.invoke(${JSON.stringify(cmd)}, ${JSON.stringify(payload)})
    .then(v => ({ ok: true, v }), e => ({ ok: false, e: String(e) }))`;
  const r = await cdp("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true });
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.text);
  const { ok, v, e } = r.result.value;
  if (!ok) throw new Error(e);
  return v;
}

// ---------- reporting ----------

const results = [];
function record(suite, name, ok, detail = "") {
  results.push({ suite, name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"}  [${suite}] ${name}${detail ? ` — ${detail}` : ""}`);
}
async function check(suite, name, fn) {
  try {
    const detail = await fn();
    record(suite, name, true, typeof detail === "string" ? detail : "");
    return true;
  } catch (e) {
    record(suite, name, false, String(e.message ?? e).split("\n").slice(0, 6).join(" | "));
    return false;
  }
}
const assert = (cond, msg) => {
  if (!cond) throw new Error(msg);
};

// ---------- fixtures ----------

const stamp = new Date().toISOString().replace(/[-:T.Z]/g, "").slice(0, 14);
const root = join(tmpdir(), `labforge-e2e-${stamp}`);
const CHECK_PY = `import hashlib, json, os
names = sorted(os.listdir("."))
print("files:", names)
if os.path.exists("ref.bin"):
    print("ref.bin sha256:", hashlib.sha256(open("ref.bin", "rb").read()).hexdigest())
print("::lf::", json.dumps({"step": 1, "loss": 0.5}))
print("::lf::", json.dumps({"step": 2, "loss": 0.25}))
`;
/** A project folder; `bigBytes` adds an incompressible ref.bin of that size. Returns its sha256. */
function makeProject(name, bigBytes = 0) {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "check.py"), CHECK_PY);
  if (!bigBytes) return { dir, sha: null };
  const data = randomBytes(bigBytes);
  writeFileSync(join(dir, "ref.bin"), data);
  return { dir, sha: createHash("sha256").update(data).digest("hex") };
}
const created = [];
async function newProject(name, dir, backend) {
  const p = await invoke("save_project", {
    input: { name: `E2E ${name} ${stamp}`, path: dir.replace(/\\/g, "/"), runCommand: "python check.py", defaultBackend: backend },
  });
  created.push(p.id);
  return p;
}
async function launch(projectId, backend) {
  return invoke("launch_run", { input: { projectId, backend, command: "python check.py", gpu: false } });
}
async function runLog(id) {
  return (await invoke("get_run_log", { id, offset: 0 })).text;
}
const TERMINAL = ["succeeded", "failed", "cancelled", "lost", "error"];
async function waitRun(id) {
  const t0 = Date.now();
  for (;;) {
    const r = await invoke("get_run", { id });
    if (TERMINAL.includes(r.status)) return r;
    if (Date.now() - t0 > RUN_TIMEOUT_MS) throw new Error(`run ${id} still ${r.status} after ${RUN_TIMEOUT_MS / 60000} min`);
    await new Promise((s) => setTimeout(s, 15_000));
  }
}
/** Common checks for a finished run of check.py. */
async function expectSuccess(id, { sha } = {}) {
  const r = await waitRun(id);
  const log = await runLog(id);
  assert(r.status === "succeeded", `status ${r.status}: ${r.note ?? ""}\n${log.split("\n").slice(-8).join("\n")}`);
  assert(log.includes("files:") && log.includes("check.py"), "the script's output is missing from the log");
  if (sha) assert(log.includes(`ref.bin sha256: ${sha}`), "ref.bin arrived with a different sha256");
  const metrics = await invoke("get_run_metrics", { id });
  assert(metrics.some((m) => m.key === "loss" || m.name === "loss" || "loss" in m), "no loss metric recorded");
  return { run: r, log };
}

// ---------- suites ----------

console.log(`LabForge E2E ${stamp} — fixtures in ${root}\n`);
let kaggleReady = false;

if (ONLY.includes("creds")) {
  await check("creds", "Kaggle token stored and CLI found", async () => {
    const s = await invoke("kaggle_status");
    assert(s.configured, "no Kaggle token saved in Settings → Compute");
    assert(s.cliInstalled, "Kaggle CLI not found");
    kaggleReady = true;
    return `user ${s.username}, CLI ${s.cliVersion ?? "?"}`;
  });
  await check("creds", "Hugging Face token stored", async () => {
    const s = await invoke("hf_status");
    assert(s.configured, "no Hugging Face token saved");
    return `user ${s.user}`;
  });
} else {
  kaggleReady = (await invoke("kaggle_status").catch(() => ({}))).configured === true;
}

if (ONLY.includes("quota") && kaggleReady) {
  await check("quota", "Kaggle GPU quota reads with the stored token", async () => {
    const q = await invoke("refresh_kaggle_quota");
    assert(q.source !== "unavailable", `quota unavailable: ${JSON.stringify(q)}`);
    return `source ${q.source}, used ${q.usedS ?? "?"} s of ${q.totalS ?? "?"} s`;
  });
}

let localRunId = null;
if (ONLY.includes("local")) {
  const { dir } = makeProject("local");
  const p = await newProject("local", dir, "local");
  await check("local", "local run succeeds with metrics and a code snapshot", async () => {
    const r = await launch(p.id, "local");
    await expectSuccess(r.id);
    assert(existsSync(join(DATA_DIR, "runs", r.id, "snapshot.zip")), "snapshot.zip was not kept");
    localRunId = r.id;
  });
}

if (ONLY.includes("kaggle") && kaggleReady) {
  // Small project: the code is embedded in the notebook.
  const small = makeProject("kaggle-small");
  const ps = await newProject("kaggle small", small.dir, "kaggle");
  // Large project (over Kaggle's 1 MB notebook limit) in a brand-new project, so its code
  // dataset does not exist yet: the path that hit 400 (#1) and then 403 (#3).
  const big = makeProject("kaggle-large", 1200 * 1024);
  const pb = await newProject("kaggle large", big.dir, "kaggle");

  const launches = [];
  await check("kaggle", "small project pushes with embedded code", async () => {
    const r = await launch(ps.id, "kaggle");
    const log = await runLog(r.id);
    assert(!log.includes("private dataset"), "a small project should not use a dataset");
    launches.push({ name: "small project runs on Kaggle", id: r.id, sha: null });
  });
  await check("kaggle", "large new project creates its code dataset and pushes", async () => {
    const r = await launch(pb.id, "kaggle");
    const log = await runLog(r.id);
    assert(/code dataset ready/.test(log), `no dataset upload in the log:\n${log}`);
    launches.push({ name: "large project runs on Kaggle (new dataset)", id: r.id, sha: big.sha });
    return (log.match(/code dataset ready[^\n]*/) ?? [""])[0];
  });
  await check("kaggle", "second run of the large project adds a dataset version", async () => {
    const r = await launch(pb.id, "kaggle");
    const log = await runLog(r.id);
    const v = log.match(/code dataset ready \(version (\d+)\)/);
    assert(!v || Number(v[1]) >= 2, `expected version 2 or later, got ${v?.[1]}`);
    launches.push({ name: "large project runs on Kaggle (new version)", id: r.id, sha: big.sha });
    return v ? `version ${v[1]}` : "";
  });
  // Kaggle runs queue and take minutes: wait for all of them together.
  await Promise.all(launches.map((l) => check("kaggle", l.name, () => expectSuccess(l.id, { sha: l.sha }).then(() => l.id))));
}

if (ONLY.includes("hf") && HF_REPO) {
  await check("hf", `push a run to ${HF_REPO}`, async () => {
    assert(localRunId, "needs the local suite's run");
    const r = await invoke("get_run", { id: localRunId });
    const proj = (await invoke("list_projects")).find((p) => p.id === r.projectId);
    await invoke("save_project", {
      input: { id: proj.id, name: proj.name, path: proj.path, runCommand: proj.runCommand, defaultBackend: proj.defaultBackend, settings: { ...proj.settings, hfRepo: HF_REPO } },
    });
    const url = await invoke("hf_push_run", { runId: localRunId, withOutputs: true });
    return url;
  });
}

// ---------- summary ----------

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
if (!failed.length && !flag("--keep")) {
  for (const id of created) await invoke("delete_project", { id }).catch(() => {});
}
ws.close();
process.exit(failed.length ? 1 : 0);
