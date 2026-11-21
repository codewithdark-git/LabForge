// Right-hand Activity rail: compute profile, Kaggle quota, active runs with live clocks,
// and recent background notices. Collapses to a thin strip (Ctrl+. toggles, see App).
import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import clsx from "clsx";
import {
  Activity, AlertTriangle, Bell, CheckCircle2, Cloud, Cpu, Gauge, HardDrive, Monitor, PanelRightClose,
  PanelRightOpen, RefreshCw, RotateCcw, SquareTerminal, XCircle,
} from "lucide-react";
import { api, errText, events, type Backend, type GpuSample, type KaggleQuota, type Notice, type NoticeKind, type Run } from "../lib/api";
import { openChatAnywhere, openRunAnywhere, useLive } from "../lib/status";
import { Badge, ErrorNote, IconButton, Kbd, ProgressBar, Skeleton, Sparkline, Tooltip, formatClock, formatTime, useNow } from "./ui";

// ---------- helpers ----------

const fmt = (v: number | null | undefined, digits = 0, unit = "") =>
  v == null || !Number.isFinite(v) ? "n/a" : `${v.toFixed(digits)}${unit}`;
const gb = (mb: number | null | undefined) => (mb == null || !Number.isFinite(mb) ? null : mb / 1024);
const loadTone = (pct: number | null | undefined) =>
  pct == null ? "neutral" as const : pct >= 90 ? "bad" as const : pct >= 75 ? "warn" as const : "accent" as const;

export function BackendIcon({ backend, className }: { backend: Backend; className?: string }) {
  const Icon = backend === "kaggle" ? Cloud : backend === "colab" ? Cloud : Monitor;
  const label = backend === "kaggle" ? "Kaggle" : backend === "colab" ? "Colab" : "This PC";
  return <Icon className={clsx("size-3.5 shrink-0", className)} aria-label={label} />;
}

const RUN_STATUS_LABEL: Record<string, string> = {
  submitting: "Submitting", waiting_user: "Needs you", queued: "Queued", running: "Running",
};

function Section({ title, icon, actions, children }: { title: string; icon: ReactNode; actions?: ReactNode; children: ReactNode }) {
  return (
    <section className="border-b border-border px-3.5 py-3 last:border-b-0" aria-label={title}>
      <div className="mb-2.5 flex h-6 items-center gap-1.5">
        <span className="text-fg-subtle">{icon}</span>
        <h2 className="flex-1 text-xs font-semibold text-fg-muted">{title}</h2>
        {actions}
      </div>
      {children}
    </section>
  );
}

function Meter({ label, value, detail, pct, history, color = "text-accent" }: {
  label: string; value: string; detail?: string; pct: number | null; history: (number | null)[]; color?: string;
}) {
  return (
    <div className="space-y-1">
      <div className="flex items-baseline gap-2 text-xs">
        <span className="text-fg-muted">{label}</span>
        <span className="tabular ml-auto font-medium text-fg">{value}</span>
        {detail && <span className="tabular text-[11px] text-fg-subtle">{detail}</span>}
      </div>
      <ProgressBar value={pct} tone={loadTone(pct)} label={`${label} ${value}`} />
      {history.length > 1 && <Sparkline values={history} className={clsx("mt-0.5", color)} height={18} label={`${label} over the last ${history.length} samples`} />}
    </div>
  );
}

// ---------- compute ----------

function GpuBlock({ gpu, history }: { gpu: GpuSample; history: (number | null)[] }) {
  const memPct = gpu.memUsedMb != null && gpu.memTotalMb ? (gpu.memUsedMb / gpu.memTotalMb) * 100 : null;
  const power = gpu.powerW == null ? "n/a" : gpu.powerLimitW ? `${gpu.powerW.toFixed(0)} / ${gpu.powerLimitW.toFixed(0)} W` : `${gpu.powerW.toFixed(0)} W`;
  return (
    <div className="space-y-2 rounded-md border border-border bg-bg/60 p-2.5">
      <div className="truncate text-xs font-medium text-fg" title={gpu.name}>{gpu.name || "GPU"}</div>
      <Meter label="Utilization" value={fmt(gpu.utilPct, 0, "%")} pct={gpu.utilPct ?? null} history={history} />
      <div className="space-y-1">
        <div className="flex items-baseline text-xs">
          <span className="text-fg-muted">Memory</span>
          <span className="tabular ml-auto text-fg">
            {gpu.memUsedMb == null ? "n/a" : `${fmt(gb(gpu.memUsedMb), 1)} / ${fmt(gb(gpu.memTotalMb), 1)} GB`}
          </span>
        </div>
        <ProgressBar value={memPct} tone={loadTone(memPct)} label="GPU memory" />
      </div>
      <dl className="grid grid-cols-2 gap-x-2 text-[11px]">
        <dt className="text-fg-subtle">Power</dt><dd className="tabular text-right text-fg-muted">{power}</dd>
        <dt className="text-fg-subtle">Temperature</dt><dd className="tabular text-right text-fg-muted">{fmt(gpu.tempC, 0, " °C")}</dd>
      </dl>
    </div>
  );
}

function ComputeSection() {
  const compute = useLive((s) => s.compute);
  const error = useLive((s) => s.computeError);
  const history = useLive((s) => s.history);
  const cpuHist = useMemo(() => history.map((h) => h.cpu), [history]);
  const ramHist = useMemo(() => history.map((h) => h.ram), [history]);
  const ramPct = compute && compute.ramTotalMb > 0 ? (compute.ramUsedMb / compute.ramTotalMb) * 100 : null;
  const sampled = compute?.sampledAt ? formatTime(compute.sampledAt) : "";

  return (
    <Section title="This PC" icon={<Cpu className="size-3.5" />} actions={sampled ? <span className="tabular text-[10px] text-fg-subtle" title="Last sample">{sampled}</span> : undefined}>
      {!compute ? (
        error ? <ErrorNote error={error} /> : (
          <div className="space-y-2" aria-label="Loading compute profile"><Skeleton className="h-3 w-2/3" /><Skeleton className="h-1.5" /><Skeleton className="h-3 w-1/2" /><Skeleton className="h-1.5" /></div>
        )
      ) : (
        <div className="space-y-3">
          <Meter label="CPU" value={fmt(compute.cpuPct, 0, "%")} pct={compute.cpuPct} history={cpuHist} />
          <Meter
            label="Memory"
            value={ramPct == null ? "n/a" : `${ramPct.toFixed(0)}%`}
            detail={compute.ramTotalMb > 0 ? `${fmt(gb(compute.ramUsedMb), 1)} / ${fmt(gb(compute.ramTotalMb), 0)} GB` : undefined}
            pct={ramPct}
            history={ramHist}
            color="text-fg-subtle"
          />
          {compute.gpuSource === "none" || !compute.gpus.length ? (
            <p className="flex items-start gap-1.5 rounded-md bg-surface-2 px-2.5 py-2 text-[11px] leading-snug text-fg-muted">
              <HardDrive className="mt-px size-3.5 shrink-0 text-fg-subtle" />
              No NVIDIA GPU — local runs use the CPU.
            </p>
          ) : (
            compute.gpus.map((g, i) => <GpuBlock key={`${g.name}-${i}`} gpu={g} history={history.map((h) => h.gpus[i] ?? null)} />)
          )}
        </div>
      )}
    </Section>
  );
}

// ---------- kaggle quota ----------

const QUOTA_SOURCE: Record<KaggleQuota["source"], { label: string; tone: "good" | "warn" | "neutral" }> = {
  cli: { label: "Kaggle CLI", tone: "good" },
  estimate: { label: "Estimated", tone: "warn" },
  unavailable: { label: "Unavailable", tone: "neutral" },
};

function localReset(s?: string | null) {
  if (!s) return null;
  const d = new Date(s);
  if (Number.isNaN(d.getTime())) return s;
  return d.toLocaleString([], { weekday: "short", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

function QuotaSection() {
  const [quota, setQuota] = useState<KaggleQuota | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async (refresh: boolean) => {
    if (refresh) setBusy(true);
    try {
      setQuota(await (refresh ? api.refreshKaggleQuota() : api.getKaggleQuota()));
      setError(null);
    } catch (e) {
      setError(`Could not read the Kaggle quota: ${errText(e)}`);
    } finally {
      setBusy(false);
    }
  }, []);

  useEffect(() => {
    load(false);
    // A finished Kaggle run changes the used hours; the backend refreshes, we re-read.
    const un = events.onRunUpdate((r) => {
      if (r.backend === "kaggle" && ["succeeded", "failed", "cancelled", "lost"].includes(r.status)) window.setTimeout(() => load(false), 1500);
    });
    const t = window.setInterval(() => load(false), 5 * 60_000);
    return () => { window.clearInterval(t); un.then((f) => f()); };
  }, [load]);

  const src = quota ? QUOTA_SOURCE[quota.source] ?? QUOTA_SOURCE.unavailable : null;
  const usedH = quota?.usedS != null ? quota.usedS / 3600 : null;
  const totalH = quota?.totalS != null ? quota.totalS / 3600 : null;
  const pct = usedH != null && totalH ? (usedH / totalH) * 100 : null;
  const reset = localReset(quota?.refreshAt);

  return (
    <Section
      title="Kaggle GPU quota"
      icon={<Gauge className="size-3.5" />}
      actions={<IconButton label="Refresh Kaggle quota" onClick={() => load(true)} disabled={busy} className="size-6"><RefreshCw className={clsx("size-3.5", busy && "animate-spin")} /></IconButton>}
    >
      {error && <ErrorNote error={error} />}
      {!quota && !error && <div className="space-y-2"><Skeleton className="h-3 w-1/2" /><Skeleton className="h-1.5" /></div>}
      {quota && src && (
        <div className="space-y-2">
          <div className="flex items-baseline gap-1.5">
            <span className="tabular text-sm font-semibold text-fg">{usedH == null ? "n/a" : usedH.toFixed(1)}</span>
            <span className="tabular text-xs text-fg-muted">/ {totalH == null ? "n/a" : `${totalH.toFixed(0)} h`} used this week</span>
            <Tooltip content={quota.detail || `Source: ${src.label}`} align="end" side="bottom" className="ml-auto">
              <span tabIndex={0} className="cursor-default rounded-full"><Badge tone={src.tone}>{src.label}</Badge></span>
            </Tooltip>
          </div>
          <ProgressBar value={usedH} max={totalH} tone={pct == null ? "neutral" : pct >= 90 ? "bad" : pct >= 75 ? "warn" : "good"} label="Kaggle GPU hours used" />
          <div className="text-[11px] text-fg-subtle">
            {reset ? <>Resets {reset}</> : quota.source === "unavailable" ? (quota.detail || "Add Kaggle credentials in Settings to see your quota.") : "Reset time unknown"}
          </div>
        </div>
      )}
    </Section>
  );
}

// ---------- active runs ----------

function RunRow({ run, now }: { run: Run; now: number }) {
  const started = run.startedAt ?? run.createdAt;
  const label = run.note?.trim() || run.command;
  const status = RUN_STATUS_LABEL[run.status] ?? run.status;
  return (
    <li>
      <button
        type="button"
        onClick={() => openRunAnywhere(run)}
        className="group flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left hover:bg-surface-2"
        title={`${status}: ${run.command}`}
      >
        <BackendIcon backend={run.backend} className="text-fg-subtle group-hover:text-fg-muted" />
        <span className="min-w-0 flex-1">
          <span className="block truncate text-xs text-fg">{label}</span>
          <span className={clsx("block text-[11px]", run.status === "waiting_user" ? "text-warn" : "text-fg-subtle")}>{status}</span>
        </span>
        <span className="tabular shrink-0 text-xs text-fg-muted" aria-label="Elapsed">{formatClock(now - started)}</span>
      </button>
    </li>
  );
}

function RunsSection() {
  const runsMap = useLive((s) => s.runs);
  const runs = useMemo(() => Object.values(runsMap).sort((a, b) => b.createdAt - a.createdAt), [runsMap]);
  const now = useNow(runs.length > 0);
  return (
    <Section title="Active runs" icon={<Activity className="size-3.5" />} actions={runs.length ? <span className="tabular text-[11px] text-fg-subtle">{runs.length}</span> : undefined}>
      {runs.length === 0 ? (
        <p className="text-[11px] text-fg-subtle">No runs in progress. Runs the agent launches appear here with a live clock.</p>
      ) : (
        <ul className="-mx-2 space-y-0.5">{runs.map((r) => <RunRow key={r.id} run={r} now={now} />)}</ul>
      )}
    </Section>
  );
}

// ---------- notices ----------

const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : null);

function noticeView(n: Notice): { icon: ReactNode; title: string; detail: string } {
  const p = n.payload ?? {};
  const what = str(p.note) ?? str(p.command) ?? (n.runId ? n.runId : null);
  switch (n.kind as NoticeKind) {
    case "terminal": {
      const status = str(p.status) ?? "finished";
      const icon = status === "succeeded"
        ? <CheckCircle2 className="size-3.5 text-good" />
        : status === "failed" || status === "lost" ? <XCircle className="size-3.5 text-danger" /> : <CheckCircle2 className="size-3.5 text-fg-subtle" />;
      return { icon, title: `Run ${status}`, detail: what ?? "" };
    }
    case "attention":
      return { icon: <AlertTriangle className="size-3.5 text-warn" />, title: "Run needs attention", detail: str(p.message) ?? str(p.detail) ?? what ?? "" };
    case "recovered":
      return { icon: <RotateCcw className="size-3.5 text-good" />, title: "Run reachable again", detail: what ?? "" };
    case "shell_done":
      return { icon: <SquareTerminal className="size-3.5 text-fg-muted" />, title: "Background command finished", detail: str(p.command) ?? "" };
    default:
      return { icon: <Bell className="size-3.5 text-fg-subtle" />, title: String(n.kind), detail: what ?? "" };
  }
}

function NoticesSection() {
  const [items, setItems] = useState<Notice[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const list = await api.listNotices();
      setItems(list.slice().sort((a, b) => b.createdAt - a.createdAt).slice(0, 20));
      setError(null);
    } catch (e) {
      setError(`Could not load notices: ${errText(e)}`);
      setItems((x) => x ?? []);
    }
  }, []);

  useEffect(() => {
    load();
    const unN = events.onNotice(() => load());
    const unD = events.onChatDone(() => load()); // delivery state changes when a notice turn ends
    return () => { unN.then((f) => f()); unD.then((f) => f()); };
  }, [load]);

  return (
    <Section title="Recent notices" icon={<Bell className="size-3.5" />}>
      {error && <ErrorNote error={error} />}
      {!items && !error && <div className="space-y-2"><Skeleton className="h-3" /><Skeleton className="h-3 w-3/4" /></div>}
      {items?.length === 0 && <p className="text-[11px] text-fg-subtle">Nothing yet. When a run finishes, LabForge tells the chat that launched it and lists it here.</p>}
      {items && items.length > 0 && (
        <ul className="-mx-2 space-y-0.5">
          {items.map((n) => {
            const v = noticeView(n);
            return (
              <li key={n.id}>
                <button
                  type="button"
                  onClick={() => openChatAnywhere(n.chatId)}
                  className="flex w-full items-start gap-2 rounded-md px-2 py-1.5 text-left hover:bg-surface-2"
                  title="Open the chat this notice was sent to"
                >
                  <span className="mt-px">{v.icon}</span>
                  <span className="min-w-0 flex-1">
                    <span className="flex items-baseline gap-2">
                      <span className="truncate text-xs text-fg">{v.title}</span>
                      <span className="tabular ml-auto shrink-0 text-[10px] text-fg-subtle">{formatTime(n.createdAt)}</span>
                    </span>
                    {v.detail && <span className="block truncate text-[11px] text-fg-subtle">{v.detail}</span>}
                    {!n.deliveredTurnId && <span className="block text-[10px] text-accent">Waiting to be reported</span>}
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </Section>
  );
}

// ---------- rail ----------

export default function ActivityRail({ open, onToggle }: { open: boolean; onToggle: () => void }) {
  const activeCount = useLive((s) => Object.keys(s.runs).length);
  if (!open) {
    return (
      <aside className="flex w-10 shrink-0 flex-col items-center gap-1 border-l border-border bg-surface py-2" aria-label="Activity (collapsed)">
        <IconButton label="Show activity (Ctrl+.)" onClick={onToggle}><PanelRightOpen className="size-4" /></IconButton>
        {activeCount > 0 && (
          <button
            type="button"
            onClick={onToggle}
            title={`${activeCount} active run${activeCount === 1 ? "" : "s"}`}
            className="tabular mt-1 flex size-6 items-center justify-center rounded-full bg-accent/15 text-[11px] font-semibold text-accent"
          >
            {activeCount}
          </button>
        )}
      </aside>
    );
  }
  return (
    <aside className="flex w-[300px] shrink-0 flex-col border-l border-border bg-surface" aria-label="Activity">
      <div className="flex h-11 shrink-0 items-center gap-2 border-b border-border px-3.5">
        <h2 className="flex-1 text-sm font-semibold text-fg">Activity</h2>
        <Kbd>Ctrl</Kbd><Kbd>.</Kbd>
        <IconButton label="Hide activity (Ctrl+.)" onClick={onToggle}><PanelRightClose className="size-4" /></IconButton>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto overflow-x-hidden">
        <RunsSection />
        <ComputeSection />
        <QuotaSection />
        <NoticesSection />
      </div>
    </aside>
  );
}
