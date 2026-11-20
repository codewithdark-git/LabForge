import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { Cloud, Cpu, Download, Loader2, RefreshCw, Server } from "lucide-react";
import { api, errText, type GoogleStatus, type KaggleStatus, type SystemReport } from "../../lib/api";
import { Badge, Button, Card, ErrorNote, Field, Input, Textarea } from "../ui";
import { ExtLink, Note, StatusIcon, formatMb, gpuSummary, systemReportCache } from "./common";
import { GOOGLE_ENABLED } from "../../lib/features";

/** Compute backends: local GPU summary, Kaggle credentials + CLI, Colab (via Google Drive). */
export default function ComputeSetup({
  onGoToGoogle, onChange,
}: { onGoToGoogle: () => void; onChange?: () => void }) {
  return (
    <div className="space-y-4">
      <LocalCard />
      <KaggleCard onChange={onChange} />
      {GOOGLE_ENABLED && <ColabCard onGoToGoogle={onGoToGoogle} />}
    </div>
  );
}

function CardTitle({ icon, children }: { icon: ReactNode; children: ReactNode }) {
  return <span className="flex items-center gap-2">{icon}{children}</span>;
}

// ---------------- local ----------------

function LocalCard() {
  const [report, setReport] = useState<SystemReport | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = async (force: boolean) => {
    setLoading(true);
    setError(null);
    try {
      setReport(await systemReportCache.get(force));
    } catch (e) {
      setError(`Could not check the local GPU: ${errText(e)}`);
    } finally {
      setLoading(false);
    }
  };
  useEffect(() => { void load(false); }, []);

  const summary = report ? gpuSummary(report) : null;
  return (
    <Card
      title={<CardTitle icon={<Cpu className="size-4 text-fg-muted" />}>This PC</CardTitle>}
      actions={
        <Button size="sm" variant="ghost" onClick={() => void load(true)} loading={loading} aria-label="Re-check local GPU">
          {!loading && <RefreshCw className="size-3.5" />} Re-check
        </Button>
      }
    >
      <ErrorNote error={error} />
      {!report && !error && (
        <div className="flex items-center gap-2 text-xs text-fg-muted"><Loader2 className="size-3.5 animate-spin" /> Detecting GPUs…</div>
      )}
      {report && summary && (
        <div className="space-y-2">
          <div className="flex items-start gap-2 text-sm">
            <StatusIcon state={summary.state} className="mt-0.5" />
            <span className="text-fg">{summary.text}</span>
          </div>
          {report.gpus.length > 0 && (
            <ul className="space-y-1 pl-6 text-xs text-fg-muted">
              {report.gpus.map((g, i) => (
                <li key={i} className="flex flex-wrap items-center gap-1.5">
                  {g.name}
                  {formatMb(g.memoryMb) && <Badge>{formatMb(g.memoryMb)}</Badge>}
                  {g.driver && <Badge>driver {g.driver}</Badge>}
                </li>
              ))}
            </ul>
          )}
          <p className="pl-6 text-xs text-fg-muted">
            Local runs always work and need no setup: they use your Python
            {report.python.found ? <> (<span className="font-mono">{report.python.version}</span>)</> : " (not found yet; see the system check)"}
            {report.gpus.some((g) => g.cuda) ? " and your NVIDIA GPU." : " on the CPU."}
          </p>
        </div>
      )}
    </Card>
  );
}

// ---------------- kaggle ----------------

function parseKaggleJson(text: string): { username: string; key: string } | string {
  const t = text.trim();
  if (!t) return "Paste the contents of kaggle.json.";
  let v: unknown;
  try {
    v = JSON.parse(t);
  } catch {
    return "That isn’t valid JSON. Open kaggle.json in a text editor and copy everything, including the braces.";
  }
  if (!v || typeof v !== "object") return "Expected an object like {\"username\": \"…\", \"key\": \"…\"}.";
  const o = v as Record<string, unknown>;
  const username = typeof o.username === "string" ? o.username.trim() : "";
  const key = typeof o.key === "string" ? o.key.trim() : "";
  if (!username || !key) return "kaggle.json must contain both \"username\" and \"key\".";
  return { username, key };
}

function KaggleCard({ onChange }: { onChange?: () => void }) {
  const [status, setStatus] = useState<KaggleStatus | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [username, setUsername] = useState("");
  const [key, setKey] = useState("");
  const [paste, setPaste] = useState("");
  const [pasteMsg, setPasteMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [showPaste, setShowPaste] = useState(false);
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState<"save" | "clear" | "install" | null>(null);
  const [installLog, setInstallLog] = useState<string | null>(null);
  const [installOk, setInstallOk] = useState<boolean | null>(null);
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;

  const apply = (s: KaggleStatus) => {
    setStatus(s);
    onChangeRef.current?.();
  };

  const load = async () => {
    setLoadError(null);
    try {
      setStatus(await api.kaggleStatus());
    } catch (e) {
      setLoadError(`Could not read the Kaggle status: ${errText(e)}`);
    }
  };
  useEffect(() => { void load(); }, []);

  const onPaste = (text: string) => {
    setPaste(text);
    if (!text.trim()) { setPasteMsg(null); return; }
    const r = parseKaggleJson(text);
    if (typeof r === "string") {
      setPasteMsg({ ok: false, text: r });
    } else {
      setUsername(r.username);
      setKey(r.key);
      setPasteMsg({ ok: true, text: `Filled in username “${r.username}” and the key. Click Save to verify.` });
    }
  };

  const save = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    setBusy("save");
    try {
      apply(await api.kaggleSave(username.trim(), key.trim()));
      setKey("");
      setPaste("");
      setPasteMsg(null);
      setShowPaste(false);
      setEditing(false);
    } catch (err) {
      setError(errText(err));
    } finally {
      setBusy(null);
    }
  };

  const clear = async () => {
    setError(null);
    setBusy("clear");
    try {
      apply(await api.kaggleClear());
      setUsername("");
    } catch (err) {
      setError(`Could not remove the Kaggle credentials: ${errText(err)}`);
    } finally {
      setBusy(null);
    }
  };

  const install = async () => {
    setBusy("install");
    setInstallLog("");
    setInstallOk(null);
    try {
      const out = await api.installPythonPackage("kaggle");
      setInstallLog(out.trim() || "Installed.");
      setInstallOk(true);
      systemReportCache.clear();
      apply(await api.kaggleStatus());
    } catch (err) {
      setInstallLog(errText(err));
      setInstallOk(false);
    } finally {
      setBusy(null);
    }
  };

  const configured = !!status?.configured;
  const showForm = !configured || editing;

  return (
    <Card
      title={<CardTitle icon={<Server className="size-4 text-fg-muted" />}>Kaggle</CardTitle>}
      actions={status && <Badge tone={configured ? "good" : "neutral"}>{configured ? "Connected" : "Not connected"}</Badge>}
    >
      {loadError ? (
        <div className="space-y-2">
          <ErrorNote error={loadError} />
          <Button size="sm" onClick={() => void load()}>Try again</Button>
        </div>
      ) : !status ? (
        <div className="flex items-center gap-2 text-xs text-fg-muted"><Loader2 className="size-3.5 animate-spin" /> Checking Kaggle…</div>
      ) : (
        <div className="space-y-4">
          <p className="text-xs text-fg-muted">
            Free GPUs (T4 ×2 or P100, about 30 h/week). LabForge pushes your project as a private Kaggle notebook and collects the logs
            when it finishes. GPU access requires a{" "}
            <ExtLink href="https://www.kaggle.com/settings">phone-verified Kaggle account</ExtLink>.
          </p>

          {configured && !editing && (
            <div className="flex items-center gap-3 rounded-md border border-border bg-surface-2 px-3 py-2">
              <StatusIcon state="ok" />
              <div className="min-w-0 flex-1 text-sm">
                Signed in as <span className="font-medium text-fg">{status.username}</span>
                <span className="ml-2 text-xs text-fg-subtle">key in Windows Credential Manager</span>
              </div>
              <Button size="sm" variant="ghost" onClick={() => { setUsername(status.username ?? ""); setEditing(true); }}>Replace key</Button>
              <Button size="sm" variant="danger" onClick={() => void clear()} loading={busy === "clear"}>Remove</Button>
            </div>
          )}

          {showForm && (
            <form onSubmit={save} className="space-y-3">
              <p className="text-xs text-fg-muted">
                On <ExtLink href="https://www.kaggle.com/settings">kaggle.com/settings</ExtLink>, scroll to <b className="text-fg">API</b> and
                click <b className="text-fg">Create New Token</b>. That downloads <span className="font-mono">kaggle.json</span>; paste its
                contents or type the two values.
              </p>
              <div className="grid grid-cols-2 gap-3">
                <Field label="Username">
                  <Input value={username} onChange={(e) => setUsername(e.target.value)} placeholder="your-kaggle-username" autoComplete="off" spellCheck={false} required />
                </Field>
                <Field label="API key">
                  <Input type="password" value={key} onChange={(e) => setKey(e.target.value)} placeholder="32-character key" autoComplete="off" spellCheck={false} required />
                </Field>
              </div>
              <div>
                <button
                  type="button"
                  onClick={() => setShowPaste((v) => !v)}
                  aria-expanded={showPaste}
                  className="text-xs text-accent hover:underline focus:outline-none focus-visible:ring-2 focus-visible:ring-accent/40"
                >
                  {showPaste ? "Hide kaggle.json paste box" : "Paste kaggle.json instead"}
                </button>
                {showPaste && (
                  <div className="mt-2 space-y-1.5">
                    <Textarea
                      rows={3}
                      value={paste}
                      onChange={(e) => onPaste(e.target.value)}
                      placeholder='{"username":"your-name","key":"0123456789abcdef…"}'
                      className="font-mono text-xs"
                      spellCheck={false}
                      aria-label="kaggle.json contents"
                    />
                    {pasteMsg && <p className={pasteMsg.ok ? "text-xs text-good" : "text-xs text-danger"}>{pasteMsg.text}</p>}
                  </div>
                )}
              </div>
              <ErrorNote error={error} />
              <div className="flex items-center gap-2">
                <Button type="submit" variant="primary" loading={busy === "save"} disabled={!username.trim() || !key.trim()}>
                  {busy === "save" ? "Verifying…" : "Save & verify"}
                </Button>
                {editing && <Button type="button" variant="ghost" onClick={() => { setEditing(false); setKey(""); setError(null); }}>Cancel</Button>}
              </div>
            </form>
          )}
          {!showForm && <ErrorNote error={error} />}

          <div className="space-y-2 border-t border-border pt-3">
            <div className="flex items-center gap-2">
              <StatusIcon state={status.cliInstalled ? "ok" : "warn"} />
              <span className="text-sm text-fg">Kaggle CLI</span>
              <span className="text-xs text-fg-muted">
                {status.cliInstalled ? status.cliVersion ?? "installed" : "not installed (needed to push and fetch notebooks)"}
              </span>
              {!status.cliInstalled && (
                <Button size="sm" className="ml-auto" onClick={() => void install()} loading={busy === "install"}>
                  {busy !== "install" && <Download className="size-3.5" />} {busy === "install" ? "Installing…" : "Install"}
                </Button>
              )}
            </div>
            {installLog !== null && (
              <div className="space-y-1">
                {busy === "install" && <p className="text-xs text-fg-muted">Running pip install --user kaggle. This can take a minute…</p>}
                {installOk === false && <p className="text-xs text-danger">Install failed. Check that Python is installed (System check) and try again.</p>}
                {installOk && !status.cliInstalled && (
                  <p className="text-xs text-warn">pip finished, but the kaggle command still isn’t found. Restart LabForge so it picks up the new Scripts folder.</p>
                )}
                {installLog && (
                  <pre className="max-h-40 overflow-auto rounded-md border border-border bg-surface-2 p-2 font-mono text-[11px] text-fg-muted whitespace-pre-wrap">{installLog}</pre>
                )}
              </div>
            )}
          </div>
        </div>
      )}
    </Card>
  );
}

// ---------------- colab ----------------

function ColabCard({ onGoToGoogle }: { onGoToGoogle: () => void }) {
  const [g, setG] = useState<GoogleStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    api.googleStatus().then(setG).catch((e) => setError(`Could not read the Google sign-in status: ${errText(e)}`));
  }, []);

  return (
    <Card
      title={<CardTitle icon={<Cloud className="size-4 text-fg-muted" />}>Google Colab</CardTitle>}
      actions={g && <Badge tone={g.signedIn ? "good" : "neutral"}>{g.signedIn ? "Ready" : "Needs Google sign-in"}</Badge>}
    >
      <div className="space-y-3">
        <ErrorNote error={error} />
        <p className="text-xs text-fg-muted">Colab runs go through your Google Drive, because consumer Colab has no job API:</p>
        <ol className="list-decimal space-y-1 pl-5 text-xs text-fg-muted marker:text-fg-subtle">
          <li>LabForge uploads a snapshot of your project and a ready-made notebook to <span className="font-mono">Drive/LabForge/runs/</span>.</li>
          <li>It opens the notebook in Colab. You pick a GPU runtime (Runtime → Change runtime type) and click <b className="text-fg">Run all</b>.</li>
          <li>LabForge reads the logs and metrics back from Drive (every 15 seconds), and can ask the notebook to stop.</li>
        </ol>
        <Note>
          Free-tier limits apply: sessions end after about 12 hours or when idle, GPU availability varies, and the browser tab should stay
          open. Save checkpoints often for long runs.
        </Note>
        {g && (g.signedIn ? (
          <div className="flex items-center gap-2 text-xs text-fg-muted">
            <StatusIcon state="ok" /> Using Drive as <span className="text-fg">{g.email}</span>
          </div>
        ) : (
          <div className="flex items-center gap-3">
            <Button size="sm" variant="primary" onClick={onGoToGoogle}>Set up Google sign-in</Button>
            <span className="text-xs text-fg-subtle">Colab needs Google sign-in (drive.file scope only).</span>
          </div>
        ))}
      </div>
    </Card>
  );
}
