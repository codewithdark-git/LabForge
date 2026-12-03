// Launch a tracked run from a snapshot of the project folder.
// Defaults come from the project's settings (where runs go, Kaggle GPU on/off, accelerator).
// Only the chosen compute is talked about: a local run shows nothing about Kaggle.
import { useEffect, useState, type FormEvent } from "react";
import clsx from "clsx";
import { CircleAlert, CircleCheck, Cloud, Cpu, Info, Laptop, Loader2, Rocket, Zap } from "lucide-react";
import {
  api, errText, KAGGLE_ACCELERATORS,
  type Backend, type GoogleStatus, type KaggleStatus, type Project, type Run, type SystemReport,
} from "../lib/api";
import { useApp, type SettingsTab } from "../lib/store";
import { Button, ErrorNote, Field, Input, Select } from "./ui";
import { Modal } from "./ProjectDialog";
import { QuotaMeter, quotaInfo, useKaggleQuota } from "./setup/ComputeSetup";
import { GOOGLE_ENABLED } from "../lib/features";

type Hint = { tone: "good" | "warn" | "info"; text: string; fix?: { label: string; tab: SettingsTab } };

const ALL_BACKENDS: { id: Backend; label: string; blurb: string; icon: typeof Laptop }[] = [
  { id: "local", label: "This PC", blurb: "Runs here, uses your Python", icon: Laptop },
  { id: "kaggle", label: "Kaggle", blurb: "Private notebook in your account", icon: Cloud },
  { id: "colab", label: "Colab", blurb: "Your Drive + browser", icon: Cloud },
];
const BACKENDS = ALL_BACKENDS.filter((b) => GOOGLE_ENABLED || b.id !== "colab");

const DEFAULT_ACCELERATOR = KAGGLE_ACCELERATORS[0].id;

export default function LaunchRunDialog({
  project, onClose, onLaunched, chatId,
}: { project: Project; onClose: () => void; onLaunched: (r: Run) => void; chatId?: string }) {
  const settings = project.settings;
  const initialBackend: Backend = BACKENDS.some((b) => b.id === project.defaultBackend) ? project.defaultBackend : "local";
  const [backend, setBackend] = useState<Backend>(initialBackend);
  const [command, setCommand] = useState(project.runCommand ?? "");
  // GPU choice is kept per place: Kaggle GPU spends weekly quota, a local GPU costs nothing.
  const [gpuLocal, setGpuLocal] = useState(true);
  const [gpuKaggle, setGpuKaggle] = useState(!!settings?.kaggleGpu);
  const [accelerator, setAccelerator] = useState(
    KAGGLE_ACCELERATORS.some((a) => a.id === settings?.kaggleAccelerator) ? settings!.kaggleAccelerator! : DEFAULT_ACCELERATOR,
  );
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [sys, setSys] = useState<SystemReport | null>(null);
  const [kaggle, setKaggle] = useState<KaggleStatus | null>(null);
  const [google, setGoogle] = useState<GoogleStatus | null>(null);
  const [checking, setChecking] = useState(true);

  const isKaggle = backend === "kaggle";
  const gpu = isKaggle ? gpuKaggle : gpuLocal;
  const setGpu = isKaggle ? setGpuKaggle : setGpuLocal;
  const kaggleGpuRun = isKaggle && gpu;
  const quota = useKaggleQuota(kaggleGpuRun && !!kaggle?.configured);

  useEffect(() => {
    let alive = true;
    Promise.allSettled([api.systemCheck(), api.kaggleStatus(), GOOGLE_ENABLED ? api.googleStatus() : Promise.resolve(null)]).then(([s, k, g]) => {
      if (!alive) return;
      if (s.status === "fulfilled") setSys(s.value);
      if (k.status === "fulfilled") setKaggle(k.value);
      if (g.status === "fulfilled") setGoogle(g.value);
      setChecking(false);
    });
    return () => { alive = false; };
  }, []);

  const cudaGpu = sys?.gpus.find((g) => g.cuda);
  const hints: Hint[] = [];
  if (!checking) {
    if (backend === "local") {
      if (sys && !sys.python.found) hints.push({ tone: "warn", text: "Python was not found. Install Python 3 or pick an interpreter so local runs can start.", fix: { label: "Open settings", tab: "general" } });
      if (gpu && cudaGpu && sys?.python.found && sys.python.torch && sys.python.torchCuda === false) {
        hints.push({ tone: "warn", text: `PyTorch ${sys.python.torch} is installed without CUDA, so the run will use the CPU. Install a CUDA build of torch to use the GPU.` });
      }
    } else if (isKaggle) {
      if (!kaggle?.configured) hints.push({ tone: "warn", text: "Kaggle is not connected yet. Add your Kaggle username and API key once, in Settings.", fix: { label: "Connect Kaggle", tab: "compute" } });
      else if (!kaggle.cliInstalled) hints.push({ tone: "warn", text: "The Kaggle command-line tool is not installed. Install it in Settings → Kaggle account.", fix: { label: "Open settings", tab: "compute" } });
      else hints.push({ tone: "good", text: `Ready. Runs as a private notebook in ${kaggle.username ?? "your"}'s Kaggle account.` });
      if (kaggle?.configured && gpu && quota.quota) {
        const q = quotaInfo(quota.quota);
        if (q.level === "out") hints.push({ tone: "warn", text: "Your Kaggle GPU time for this week is used up. The notebook will not get a GPU: switch to CPU or wait for the weekly reset." });
        else if (q.level === "low") hints.push({ tone: "warn", text: `Only about ${q.leftH! < 1 ? `${Math.round(q.leftH! * 60)} min` : `${q.leftH!.toFixed(1)} h`} of Kaggle GPU time is left this week. A long run may be stopped when it runs out.` });
      }
      hints.push({ tone: "info", text: "The log streams in while the notebook runs. The project folder must be under 400 MB." });
    } else if (backend === "colab") {
      if (!google?.signedIn) hints.push({ tone: "warn", text: "Sign in with Google first: Colab runs are synced through your Google Drive.", fix: { label: "Google sign-in", tab: "google" } });
      else hints.push({ tone: "good", text: `Drive: ${google.email ?? "signed in"}.` });
      hints.push({ tone: "info", text: "Colab opens in your browser. Pick a GPU runtime there, then press Runtime → Run all." });
    }
  }

  const gpuBlurb = isKaggle
    ? "Uses your weekly Kaggle GPU time"
    : checking ? "Checking this PC…" : cudaGpu ? cudaGpu.name : "No NVIDIA GPU found: uses the CPU";
  const cpuBlurb = isKaggle ? "Uses no GPU time" : "The run cannot see the GPU";

  const blocking = !checking && ((isKaggle && !kaggle?.configured) || (backend === "colab" && !google?.signedIn));

  const submit = async (e?: FormEvent) => {
    e?.preventDefault();
    // Enter in a field submits the form too; never start a second run while one is being launched.
    if (busy) return;
    const cmd = command.trim();
    if (!cmd) return setError("Enter the command to run, for example: python train.py --epochs 1");
    if (blocking) return;
    setBusy(true);
    setError(null);
    try {
      const run = await api.launchRun({
        projectId: project.id, backend, command: cmd, gpu, chatId,
        accelerator: kaggleGpuRun ? accelerator : undefined,
        note: note.trim() || undefined,
      });
      onLaunched(run);
    } catch (err) {
      setError(errText(err));
    } finally {
      setBusy(false);
    }
  };

  const goFix = (tab: SettingsTab) => {
    onClose();
    useApp.getState().openSettings(tab);
  };

  return (
    <Modal
      title="New run"
      onClose={onClose}
      footer={
        <>
          <span className="min-w-0 truncate text-xs text-fg-subtle" title={project.path}>Copies the project folder at launch</span>
          <div className="flex-1" />
          <Button variant="ghost" onClick={onClose}>Cancel</Button>
          <Button variant="primary" loading={busy} disabled={blocking} onClick={() => submit()}>
            <Rocket className="size-4" /> Launch
          </Button>
        </>
      }
    >
      <form onSubmit={submit} className="space-y-5">
        <Field label="Command">
          <Input value={command} onChange={(e) => setCommand(e.target.value)} placeholder="python train.py" className="font-mono text-xs" spellCheck={false} autoFocus />
        </Field>

        <div className="space-y-1.5">
          <div className="text-xs font-medium text-fg-muted" id="lf-where">Where it runs</div>
          {project.defaultBackend !== "local" ? (
            <p className="rounded-lg bg-surface-2/70 px-3 py-2 text-xs text-fg-muted">
              On {project.defaultBackend === "kaggle" ? "Kaggle" : "Colab"}: this project's environment is remote, so nothing runs on this PC.
              Change it in Project settings → Environment.
            </p>
          ) : (
            <div role="radiogroup" aria-labelledby="lf-where" className={clsx("grid gap-2", BACKENDS.length === 3 ? "grid-cols-3" : "grid-cols-2")}>
              {BACKENDS.map((b) => (
                <Choice key={b.id} checked={backend === b.id} onClick={() => setBackend(b.id)} icon={b.icon} label={b.label} blurb={b.blurb} />
              ))}
            </div>
          )}
        </div>

        {backend !== "colab" && (
          <div className="space-y-1.5">
            <div className="text-xs font-medium text-fg-muted" id="lf-hw">Hardware</div>
            <div role="radiogroup" aria-labelledby="lf-hw" className="grid grid-cols-2 gap-2">
              <Choice checked={gpu} onClick={() => setGpu(true)} icon={Zap} label="GPU" blurb={gpuBlurb} />
              <Choice checked={!gpu} onClick={() => setGpu(false)} icon={Cpu} label="CPU only" blurb={cpuBlurb} />
            </div>
          </div>
        )}

        {kaggleGpuRun && (
          <div className="space-y-2 rounded-lg bg-surface-2/70 p-3">
            <Field label="Kaggle GPU">
              <Select value={accelerator} onChange={(e) => setAccelerator(e.target.value)}>
                {KAGGLE_ACCELERATORS.map((a) => <option key={a.id} value={a.id}>{a.label}</option>)}
              </Select>
            </Field>
            {kaggle?.configured && (
              quota.loading && !quota.quota ? (
                <div className="flex items-center gap-2 text-xs text-fg-muted"><Loader2 className="size-3.5 animate-spin" /> Reading your weekly GPU time…</div>
              ) : quota.quota ? (
                <QuotaMeter quota={quota.quota} compact />
              ) : (
                <div className="text-xs text-fg-muted">{quota.error ?? "Weekly GPU time unknown."}</div>
              )
            )}
          </div>
        )}

        <Field label="Note (optional)" hint="What this run tests. Shown in the runs list and to the agent.">
          <Input value={note} onChange={(e) => setNote(e.target.value)} placeholder="baseline, lr=3e-4" />
        </Field>

        {(checking || hints.length > 0) && (
          <div className="space-y-1.5">
            {checking && <div className="text-xs text-fg-subtle">Checking that everything is ready…</div>}
            {hints.map((h, i) => (
              <div key={i} className="flex items-start gap-2 text-xs">
                {h.tone === "good" ? <CircleCheck className="mt-0.5 size-3.5 shrink-0 text-good" />
                  : h.tone === "warn" ? <CircleAlert className="mt-0.5 size-3.5 shrink-0 text-warn" />
                  : <Info className="mt-0.5 size-3.5 shrink-0 text-fg-subtle" />}
                <span className="flex-1 text-fg-muted">{h.text}</span>
                {h.fix && (
                  <button type="button" className="shrink-0 text-accent hover:underline" onClick={() => goFix(h.fix!.tab)}>{h.fix.label}</button>
                )}
              </div>
            ))}
          </div>
        )}
        <ErrorNote error={error} />
        <button type="submit" className="hidden" aria-hidden tabIndex={-1} disabled={busy || blocking} />
      </form>
    </Modal>
  );
}

function Choice({
  checked, onClick, icon: Icon, label, blurb,
}: { checked: boolean; onClick: () => void; icon: typeof Laptop; label: string; blurb: string }) {
  return (
    <button
      type="button"
      role="radio"
      aria-checked={checked}
      onClick={onClick}
      className={clsx(
        "flex min-w-0 items-start gap-2 rounded-md border px-3 py-2 text-left transition-colors",
        checked ? "border-accent bg-accent/10" : "border-border hover:bg-surface-2",
      )}
    >
      <Icon className={clsx("mt-0.5 size-4 shrink-0", checked ? "text-accent" : "text-fg-subtle")} aria-hidden />
      <span className="min-w-0">
        <span className="block text-sm font-medium text-fg">{label}</span>
        <span className="block truncate text-[11px] text-fg-muted" title={blurb}>{blurb}</span>
      </span>
    </button>
  );
}
