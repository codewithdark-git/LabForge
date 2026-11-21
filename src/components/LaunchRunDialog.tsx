// Launch a tracked run from a snapshot of the project folder.
import { useEffect, useState, type FormEvent } from "react";
import clsx from "clsx";
import { CircleAlert, CircleCheck, Cpu, Info, Loader2, Rocket, Zap } from "lucide-react";
import {
  api, errText, type Backend, type GoogleStatus, type KaggleStatus, type Project, type Run, type SystemReport,
} from "../lib/api";
import { useApp } from "../lib/store";
import { Button, ErrorNote, Field, Input } from "./ui";
import { Modal } from "./ProjectDialog";
import { QuotaMeter, quotaInfo, useKaggleQuota } from "./setup/ComputeSetup";
import { GOOGLE_ENABLED } from "../lib/features";

type FixTab = "compute" | "google" | "general";
type Hint = { tone: "good" | "warn" | "info"; text: string; fix?: { label: string; tab: FixTab } };

const ALL_BACKENDS: { id: Backend; label: string; blurb: string }[] = [
  { id: "local", label: "Local", blurb: "This machine" },
  { id: "kaggle", label: "Kaggle", blurb: "Private notebook, T4/P100" },
  { id: "colab", label: "Colab", blurb: "Your Drive + browser" },
];
const BACKENDS = ALL_BACKENDS.filter((b) => GOOGLE_ENABLED || b.id !== "colab");

export default function LaunchRunDialog({
  project, onClose, onLaunched, chatId,
}: { project: Project; onClose: () => void; onLaunched: (r: Run) => void; chatId?: string }) {
  const [backend, setBackend] = useState<Backend>(project.defaultBackend ?? "local");
  const [command, setCommand] = useState(project.runCommand ?? "");
  const [gpu, setGpu] = useState(true);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [sys, setSys] = useState<SystemReport | null>(null);
  const [kaggle, setKaggle] = useState<KaggleStatus | null>(null);
  const [google, setGoogle] = useState<GoogleStatus | null>(null);
  const [checking, setChecking] = useState(true);
  const quota = useKaggleQuota(backend === "kaggle" && !!kaggle?.configured);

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

  const hints: Hint[] = [];
  if (!checking) {
    if (backend === "local") {
      if (sys && !sys.python.found) hints.push({ tone: "warn", text: "Python was not found on PATH. Install Python 3 so local runs can start.", fix: { label: "System check", tab: "general" } });
      const cudaGpu = sys?.gpus.find((g) => g.cuda);
      if (gpu) {
        if (cudaGpu) {
          hints.push({ tone: "good", text: `GPU: ${cudaGpu.name}${cudaGpu.memoryMb ? ` (${Math.round(cudaGpu.memoryMb / 1024)} GB)` : ""}.` });
          if (sys?.python.found && sys.python.torch && sys.python.torchCuda === false) {
            hints.push({ tone: "warn", text: `PyTorch ${sys.python.torch} is installed without CUDA; the run will fall back to CPU. Install a CUDA build of torch.` });
          }
        } else if (sys) {
          hints.push({ tone: "warn", text: GOOGLE_ENABLED ? "No NVIDIA GPU detected. The run will use the CPU; use Kaggle or Colab for a GPU." : "No NVIDIA GPU detected. The run will use the CPU; use Kaggle for a GPU." });
        }
      }
    } else if (backend === "kaggle") {
      if (!kaggle?.configured) hints.push({ tone: "warn", text: "Kaggle is not connected. Add your username and API key first.", fix: { label: "Connect Kaggle", tab: "compute" } });
      else if (!kaggle.cliInstalled) hints.push({ tone: "warn", text: "The kaggle CLI is not installed. Install it from Settings → Compute.", fix: { label: "Open Compute", tab: "compute" } });
      else hints.push({ tone: "good", text: `Kaggle ready as ${kaggle.username ?? "your account"}.` });
      if (kaggle?.configured && gpu && quota.quota) {
        const q = quotaInfo(quota.quota);
        if (q.level === "out") hints.push({ tone: "warn", text: "Your Kaggle GPU quota for this week is used up. The notebook will fail to get a GPU; turn GPU off or wait for the reset." });
        else if (q.level === "low") hints.push({ tone: "warn", text: `Only about ${q.leftH! < 1 ? `${Math.round(q.leftH! * 60)} min` : `${q.leftH!.toFixed(1)} h`} of Kaggle GPU time is left this week. A long run may be stopped when it runs out.` });
      }
      hints.push({ tone: "info", text: "Kaggle runs as a private notebook. Logs and metrics arrive when the run finishes, and LabForge reports back in the chat that launched it. The project must be under 400 MB." });
    } else if (backend === "colab") {
      if (!google?.signedIn) hints.push({ tone: "warn", text: "Sign in with Google first: Colab runs are synced through your Google Drive.", fix: { label: "Google sign-in", tab: "google" } });
      else hints.push({ tone: "good", text: `Drive: ${google.email ?? "signed in"}.` });
      hints.push({ tone: "info", text: "Colab will open in your browser. Pick a GPU runtime there, then press Runtime → Run all. Status updates every ~15 s." });
    }
  }

  const cudaName = sys?.gpus.find((g) => g.cuda)?.name;
  const gpuBlurb = backend === "kaggle"
    ? "Kaggle T4 ×2 or P100, uses weekly quota"
    : checking ? "Checking this PC…" : cudaName ? cudaName : "No NVIDIA GPU found: falls back to CPU";

  const blocking = !checking && ((backend === "kaggle" && !kaggle?.configured) || (backend === "colab" && !google?.signedIn));

  const submit = async (e?: FormEvent) => {
    e?.preventDefault();
    const cmd = command.trim();
    if (!cmd) return setError("Enter the command to run, e.g. python train.py --epochs 1");
    setBusy(true);
    setError(null);
    try {
      const run = await api.launchRun({ projectId: project.id, backend, command: cmd, gpu, note: note.trim() || undefined, chatId });
      onLaunched(run);
    } catch (err) {
      setError(errText(err));
    } finally {
      setBusy(false);
    }
  };

  const goFix = (tab: FixTab) => {
    onClose();
    useApp.getState().openSettings(tab);
  };

  return (
    <Modal
      title="New run"
      onClose={onClose}
      footer={
        <>
          <span className="text-xs text-fg-subtle">Snapshots <span className="font-mono">{project.path}</span></span>
          <div className="flex-1" />
          <Button variant="ghost" onClick={onClose}>Cancel</Button>
          <Button variant="primary" loading={busy} disabled={blocking} onClick={() => submit()}>
            <Rocket className="size-4" /> Launch
          </Button>
        </>
      }
    >
      <form onSubmit={submit} className="space-y-4">
        <div role="radiogroup" aria-label="Backend" className="grid grid-cols-3 gap-2">
          {BACKENDS.map((b) => (
            <button
              key={b.id}
              type="button"
              role="radio"
              aria-checked={backend === b.id}
              onClick={() => setBackend(b.id)}
              className={`rounded-md border px-3 py-2 text-left transition-colors ${backend === b.id ? "border-accent bg-accent/10" : "border-border hover:bg-surface-2"}`}
            >
              <div className="text-sm font-medium text-fg">{b.label}</div>
              <div className="text-[11px] text-fg-muted">{b.blurb}</div>
            </button>
          ))}
        </div>
        <Field label="Command">
          <Input value={command} onChange={(e) => setCommand(e.target.value)} placeholder="python train.py" className="font-mono text-xs" spellCheck={false} autoFocus />
        </Field>
        <Field label="Note" hint="What this run tests. Shown in the runs list and to the agent.">
          <Input value={note} onChange={(e) => setNote(e.target.value)} placeholder="baseline, lr=3e-4" />
        </Field>
        <div className="space-y-1.5">
          <div className="text-xs font-medium text-fg-muted" id="lf-accel">Accelerator</div>
          <div role="radiogroup" aria-labelledby="lf-accel" className="grid grid-cols-2 gap-2">
            {([
              { on: true, icon: Zap, label: "GPU", blurb: gpuBlurb },
              { on: false, icon: Cpu, label: "CPU only", blurb: backend === "kaggle" ? "No GPU quota used" : "CUDA hidden from the run" },
            ] as const).map((o) => (
              <button
                key={o.label}
                type="button"
                role="radio"
                aria-checked={gpu === o.on}
                onClick={() => setGpu(o.on)}
                className={clsx(
                  "flex items-start gap-2 rounded-md border px-3 py-2 text-left transition-colors",
                  gpu === o.on ? "border-accent bg-accent/10" : "border-border hover:bg-surface-2",
                )}
              >
                <o.icon className={clsx("mt-0.5 size-4 shrink-0", gpu === o.on ? "text-accent" : "text-fg-subtle")} aria-hidden />
                <span className="min-w-0">
                  <span className="block text-sm font-medium text-fg">{o.label}</span>
                  <span className="block truncate text-[11px] text-fg-muted">{o.blurb}</span>
                </span>
              </button>
            ))}
          </div>
          {backend === "kaggle" && kaggle?.configured && (
            <div className="rounded-md border border-border bg-surface-2/60 px-3 py-2">
              {quota.loading && !quota.quota ? (
                <div className="flex items-center gap-2 text-xs text-fg-muted"><Loader2 className="size-3.5 animate-spin" /> Reading your Kaggle GPU quota…</div>
              ) : quota.quota ? (
                <QuotaMeter quota={quota.quota} compact />
              ) : (
                <div className="text-xs text-fg-muted">{quota.error ?? "GPU quota unknown."}</div>
              )}
            </div>
          )}
        </div>
        <div className="space-y-1.5">
          {checking && <div className="text-xs text-fg-subtle">Checking backend readiness…</div>}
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
        <ErrorNote error={error} />
        <button type="submit" className="hidden" aria-hidden tabIndex={-1} />
      </form>
    </Modal>
  );
}
