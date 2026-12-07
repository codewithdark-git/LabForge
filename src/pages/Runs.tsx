// Runs: a filterable list of the project's runs, and a detail pane with a status timeline,
// metrics, the resources the run actually used (CPU or GPU, never both) and a live log.
import { kaggleTiming, shortDuration } from "../lib/kaggleTiming";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import clsx from "clsx";
import { openPath, openUrl } from "@tauri-apps/plugin-opener";
import {
  Ban, Check, Cloud, Copy, Cpu, ExternalLink, FlaskConical, FolderOpen, MessagesSquare, Plus, Search, Square, Trash2, TriangleAlert, UploadCloud, X, Zap,
} from "lucide-react";
import {
  api, errText, events, type Backend, type Chat, type MetricPoint, type ResourceSample, type ResourceSummary, type Run, type RunStatus,
} from "../lib/api";
import { useApp } from "../lib/store";
import { acceleratorLabel, findChat, openChatAnywhere, runLabel, useChatStatus, useLive } from "../lib/status";

/** A run "uses a GPU" only on Kaggle with GPU on, or locally when this PC has one. */
function useRunGpu(r: { backend: string; gpu: boolean }): boolean {
  const localGpus = useLive((s) => s.compute?.gpus?.length ?? 0);
  return r.gpu && (r.backend === "kaggle" || localGpus > 0);
}
import {
  Button, Card, Empty, ErrorNote, Kbd, PageHeader, Skeleton, Tabs, Toggle, formatClock, formatDuration, formatTime, useNow,
} from "../components/ui";
import StatusBadge from "../components/StatusBadge";
import MetricChart from "../components/MetricChart";
import ResourceChart, { isGpuSample } from "../components/ResourceChart";
import LaunchRunDialog from "../components/LaunchRunDialog";
import { QuotaMeter, useKaggleQuota } from "../components/setup/ComputeSetup";

const LIVE: RunStatus[] = ["submitting", "waiting_user", "queued", "running"];
const isLive = (s: RunStatus) => LIVE.includes(s);

type Tone = "info" | "good" | "bad" | "neutral" | "warn";
const STATUS: Record<RunStatus, { tone: Tone; label: string }> = {
  submitting: { tone: "info", label: "Submitting" },
  waiting_user: { tone: "warn", label: "Waiting for you" },
  queued: { tone: "info", label: "Queued" },
  running: { tone: "info", label: "Running" },
  succeeded: { tone: "good", label: "Succeeded" },
  failed: { tone: "bad", label: "Failed" },
  lost: { tone: "bad", label: "Lost" },
  cancelled: { tone: "neutral", label: "Cancelled" },
};

const PILL: Record<Tone, string> = {
  info: "text-accent bg-accent/10 border-accent/25",
  good: "text-good bg-good/10 border-good/30",
  bad: "text-danger bg-danger/10 border-danger/30",
  warn: "text-warn bg-warn/10 border-warn/35",
  neutral: "text-fg-muted bg-surface-2 border-border",
};
const DOT: Record<Tone, string> = { info: "bg-accent", good: "bg-good", bad: "bg-danger", warn: "bg-warn", neutral: "bg-fg-subtle" };

const BACKEND_LABEL: Record<Backend, string> = { local: "Local", kaggle: "Kaggle", colab: "Colab" };

/** Status as a tinted pill with a dot; live states breathe. Exported for the Home dashboard. */
export function RunStatusPill({ status, className }: { status: RunStatus; className?: string }) {
  const st = STATUS[status] ?? { tone: "neutral" as const, label: status };
  return (
    <span className={clsx("inline-flex h-5 shrink-0 items-center gap-1.5 rounded-full border px-2 text-[11px] font-medium", PILL[st.tone], className)}>
      <span aria-hidden className={clsx("size-1.5 rounded-full", DOT[st.tone], isLive(status) && "animate-pulse")} />
      {st.label}
    </span>
  );
}

export function BackendIcon({ b, className }: { b: Backend; className?: string }) {
  return b === "local" ? <Cpu className={className} aria-label="Local" /> : <Cloud className={className} aria-label={BACKEND_LABEL[b] ?? b} />;
}

/** Elapsed time: a ticking clock while live, the run's duration once it ended. */
export function runElapsed(r: Run, now: number): string {
  if (isLive(r.status)) return formatClock(now - (r.startedAt ?? r.createdAt));
  return r.startedAt ? formatDuration(r.startedAt, r.endedAt ?? r.startedAt) : "";
}

function fmtNum(v: number) {
  if (!Number.isFinite(v)) return String(v);
  const a = Math.abs(v);
  if (a !== 0 && (a >= 1e5 || a < 1e-3)) return v.toExponential(2);
  return Number(v.toPrecision(4)).toString();
}

export function keyMetrics(m: Record<string, number> | null | undefined, n = 3) {
  const obj = m ?? {};
  const keys = Object.keys(obj).filter((k) => k !== "step" && typeof obj[k] === "number");
  keys.sort((a, b) => (/loss/i.test(a) ? 0 : 1) - (/loss/i.test(b) ? 0 : 1) || a.localeCompare(b));
  return keys.slice(0, n).map((k) => [k, obj[k]] as const);
}

export function runTitle(r: Run) {
  return runLabel(r) || r.command || r.id;
}

type Filter = "all" | "live" | "finished" | "failed";
const FILTER_OF = (s: RunStatus): Exclude<Filter, "all"> =>
  isLive(s) ? "live" : s === "failed" || s === "lost" ? "failed" : "finished";

// ---------- log viewer ----------

const LOG_CAP = 2 * 1024 * 1024;

function capText(s: string): [string, boolean] {
  if (s.length <= LOG_CAP) return [s, false];
  let cut = s.slice(s.length - LOG_CAP);
  const nl = cut.indexOf("\n");
  if (nl >= 0 && nl < 4096) cut = cut.slice(nl + 1);
  return [cut, true];
}

function LogViewer({ run, onOpenExternal }: { run: Run; onOpenExternal: () => void }) {
  const [text, setText] = useState("");
  const [truncated, setTruncated] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [follow, setFollow] = useState(true);
  const offset = useRef(0);
  const inflight = useRef(false);
  const again = useRef(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const box = useRef<HTMLPreElement>(null);
  const alive = useRef(true);

  const fetchMore = useCallback(async () => {
    if (inflight.current) { again.current = true; return; }
    inflight.current = true;
    try {
      do {
        again.current = false;
        let first = offset.current === 0;
        let dropPartial = false;
        let acc = "";
        for (let i = 0; i < 64; i++) {
          const chunk = await api.getRunLog(run.id, offset.current);
          if (!alive.current) return;
          if (first && chunk.size > LOG_CAP && offset.current === 0) {
            // Skip straight to the tail of very large logs.
            offset.current = chunk.size - LOG_CAP;
            setTruncated(true);
            first = false;
            dropPartial = true;
            continue;
          }
          first = false;
          let piece = chunk.text;
          if (dropPartial) {
            // We started mid-file: drop the partial first line.
            const nl = piece.indexOf("\n");
            piece = nl >= 0 ? piece.slice(nl + 1) : "";
            dropPartial = nl < 0;
          }
          acc += piece;
          const advanced = chunk.offset > offset.current;
          offset.current = chunk.offset;
          if (!advanced || chunk.offset >= chunk.size) break;
        }
        if (acc) {
          setText((prev) => {
            const [t, cut] = capText(prev + acc);
            if (cut) setTruncated(true);
            return t;
          });
        }
        setError(null);
      } while (again.current && alive.current);
    } catch (e) {
      if (alive.current) setError(`Could not read the log: ${errText(e)}`);
    } finally {
      inflight.current = false;
      if (alive.current) setLoaded(true);
    }
  }, [run.id]);

  useEffect(() => {
    alive.current = true;
    fetchMore();
    const un = events.onRunLog(({ runId }) => {
      if (runId !== run.id) return;
      if (timer.current) return;
      timer.current = setTimeout(() => { timer.current = null; fetchMore(); }, 250);
    });
    return () => {
      alive.current = false;
      if (timer.current) clearTimeout(timer.current);
      un.then((f) => f()).catch(() => { /* already gone */ });
    };
  }, [run.id, fetchMore]);

  // Final flush when the run changes status (e.g. remote logs arriving at the end).
  useEffect(() => { fetchMore(); }, [run.status, fetchMore]);

  useLayoutEffect(() => {
    if (follow && box.current) box.current.scrollTop = box.current.scrollHeight;
  }, [text, follow]);

  const onScroll = () => {
    const el = box.current;
    if (!el) return;
    const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
    if (!atBottom && follow) setFollow(false);
    else if (atBottom && !follow) setFollow(true);
  };

  const remoteWaiting = !text && loaded && isLive(run.status) && run.backend === "kaggle";

  return (
    <Card
      title="Log"
      className="flex min-h-0 flex-col"
      actions={
        <label className="flex items-center gap-2 text-xs text-fg-muted">
          Follow <Toggle checked={follow} onChange={setFollow} label="Follow log" />
        </label>
      }
    >
      {truncated && <div className="mb-1.5 text-[11px] text-fg-subtle">Showing the last 2 MB. Open the run folder for the full log.</div>}
      <ErrorNote error={error} />
      {remoteWaiting ? (
        <div className="flex h-[260px] flex-col items-center justify-center gap-2 rounded-md border border-dashed border-border bg-surface-2/50 px-6 text-center">
          <Cloud className="size-6 text-fg-subtle" aria-hidden />
          <div className="text-sm font-medium text-fg">Waiting for Kaggle</div>
          <p className="max-w-md text-xs text-fg-muted">
            The log streams in here once the notebook starts on Kaggle, which can take a minute or two. If Kaggle does not stream it,
            the full log arrives when the run finishes.
            {run.chatId
              ? " LabForge will report back in the chat that launched it, with the final metrics."
              : " LabForge picks up the log and metrics automatically; you can close this page."}
          </p>
          {run.externalUrl && (
            <Button size="sm" onClick={onOpenExternal}><ExternalLink className="size-3.5" /> Watch it in Kaggle</Button>
          )}
        </div>
      ) : (
        <pre
          ref={box}
          onScroll={onScroll}
          tabIndex={0}
          aria-label="Run log"
          className="h-[420px] overflow-auto whitespace-pre-wrap break-all rounded-md bg-surface-2 p-3 font-mono text-[11.5px] leading-relaxed text-fg"
        >
          {text || (
            <span className="text-fg-subtle">
              {!loaded ? "Loading log…" : isLive(run.status) ? "Waiting for output…" : "This run produced no log output."}
            </span>
          )}
        </pre>
      )}
    </Card>
  );
}

// ---------- status timeline ----------

type StepState = "done" | "current" | "pending" | "skipped";

function Timeline({ run, now }: { run: Run; now: number }) {
  const idx = run.status === "submitting" || run.status === "waiting_user" ? 0 : run.status === "queued" ? 1 : run.status === "running" ? 2 : 3;
  const terminal = idx === 3;
  const st = STATUS[run.status] ?? { tone: "neutral" as const, label: run.status };
  const kt = kaggleTiming(run, now);
  const steps: { label: string; time?: number | null; state: StepState; tone?: Tone; extra?: string }[] = [
    { label: run.status === "waiting_user" ? "Waiting for you" : "Submitted", time: run.createdAt, state: idx === 0 ? "current" : "done" },
    {
      label: "Queued", state: idx === 1 ? "current" : idx > 1 ? (run.startedAt || run.backend !== "local" ? "done" : "skipped") : "pending",
      extra: kt?.queueMs != null ? (kt.waiting ? `${shortDuration(kt.queueMs)} so far` : `waited ${shortDuration(kt.queueMs)}`) : undefined,
    },
    {
      label: "Running", time: run.startedAt,
      state: idx === 2 ? "current" : terminal ? (run.startedAt ? "done" : "skipped") : "pending",
      extra: idx === 2 && run.startedAt ? formatClock(now - run.startedAt) : terminal && run.startedAt && run.endedAt ? formatDuration(run.startedAt, run.endedAt) : undefined,
    },
    { label: terminal ? st.label : "Finished", time: run.endedAt, state: terminal ? "done" : "pending", tone: terminal ? st.tone : undefined },
  ];
  return (
    <>
    <ol className="grid grid-cols-4" aria-label="Run progress">
      {steps.map((s, i) => {
        const tone: Tone = s.tone ?? (s.state === "current" ? "info" : "neutral");
        return (
          <li key={i} className="relative min-w-0 pr-2" aria-current={s.state === "current" ? "step" : undefined}>
            <div className="flex items-center">
              <span
                aria-hidden
                className={clsx(
                  "relative z-10 flex size-3.5 shrink-0 items-center justify-center rounded-full border-2",
                  s.state === "done" && (s.tone ? `${DOT[tone]} border-transparent` : "border-transparent bg-fg-subtle"),
                  s.state === "current" && "border-accent bg-surface",
                  s.state === "pending" && "border-border bg-surface",
                  s.state === "skipped" && "border-dashed border-border bg-surface",
                )}
              >
                {s.state === "current" && <span className="size-1.5 animate-pulse rounded-full bg-accent" />}
              </span>
              {i < steps.length - 1 && (
                <span aria-hidden className={clsx("mx-1 h-px flex-1", steps[i + 1].state === "done" || steps[i + 1].state === "current" ? "bg-fg-subtle/50" : "bg-border")} />
              )}
            </div>
            <div className={clsx("mt-1.5 truncate text-xs", s.state === "pending" || s.state === "skipped" ? "text-fg-subtle" : "text-fg", s.tone && s.state === "done" && tone === "bad" && "text-danger", s.tone && tone === "good" && "text-good")}>
              {s.label}
            </div>
            <div className="tabular truncate text-[11px] text-fg-subtle">
              {s.state === "skipped" ? "skipped" : s.time ? formatTime(s.time) : s.state === "current" ? "now" : s.state === "done" ? "–" : ""}
            </div>
            {s.extra && <div className={clsx("tabular truncate text-[11px]", s.state === "current" ? "text-accent" : "text-fg-muted")}>{s.extra}</div>}
          </li>
        );
      })}
    </ol>
    {kt && kt.failures > 0 && (
      <p className="mt-2 text-[11px] text-fg-muted" title={kt.lastError ?? undefined}>
        {kt.failures} of {kt.checks} status checks failed{kt.lastError ? ` (last: ${kt.lastError.slice(0, 120)})` : ""}. LabForge keeps retrying with backoff.
      </p>
    )}
    </>
  );
}

// ---------- detail ----------

function ChatLink({ chatId }: { chatId: string }) {
  const [chat, setChat] = useState<Chat | null | undefined>(undefined);
  const status = useChatStatus(chatId);
  useEffect(() => {
    let alive = true;
    findChat(chatId).then((c) => { if (alive) setChat(c); }).catch(() => { if (alive) setChat(null); });
    return () => { alive = false; };
  }, [chatId]);
  const open = () => { openChatAnywhere(chatId).catch(() => useApp.getState().openChat(chatId)); };
  if (chat === null) {
    return <span className="inline-flex items-center gap-1.5 text-xs text-fg-subtle"><MessagesSquare className="size-3.5" /> Launched from a chat that no longer exists</span>;
  }
  return (
    <span className="inline-flex min-w-0 items-center gap-2">
      <button
        type="button"
        onClick={open}
        className="inline-flex min-w-0 items-center gap-1.5 rounded text-xs text-accent hover:underline"
        title="Open the chat that launched this run"
      >
        <MessagesSquare className="size-3.5 shrink-0" />
        <span className="truncate">Launched from {chat ? `“${chat.title || "Untitled chat"}”` : "a chat"}</span>
      </button>
      <StatusBadge status={status} showMessage />
    </span>
  );
}

function CopyId({ id }: { id: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      onClick={async () => {
        try { await navigator.clipboard.writeText(id); setCopied(true); setTimeout(() => setCopied(false), 1400); } catch { /* clipboard unavailable */ }
      }}
      title="Copy run id"
      aria-label={`Copy run id ${id}`}
      className="inline-flex items-center gap-1 rounded font-mono text-[11px] text-fg-subtle hover:text-fg"
    >
      {id}
      {copied ? <Check className="size-3 text-good" /> : <Copy className="size-3" />}
    </button>
  );
}

function KaggleQuotaHint() {
  const { quota, loading } = useKaggleQuota(true);
  if (loading && !quota) return <Skeleton className="h-4 w-64" />;
  if (!quota) return null;
  return <QuotaMeter quota={quota} compact />;
}

/** Kaggle accelerator recorded for the run (handle.accelerator), as a plain label. */
function runAccelerator(run: Run): string | null {
  if (run.backend !== "kaggle" || !run.gpu) return null;
  const a = run.handle?.["accelerator"];
  return acceleratorLabel(typeof a === "string" && a ? a : null);
}

const sampleKey = (s: ResourceSample) => `${s.t}:${s.gpuIndex ?? "-"}:${s.source}`;

/** CPU/RAM for CPU runs, GPU activity for Kaggle GPU runs; live via "run://resources". */
export function ResourcesPanel({ run, now, bare }: { run: Run; now: number; bare?: boolean }) {
  const [samples, setSamples] = useState<ResourceSample[]>([]);
  const [summary, setSummary] = useState<ResourceSummary | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const alive = useRef(true);
  const refetch = useRef<ReturnType<typeof setTimeout> | null>(null);

  const load = useCallback(async () => {
    try {
      const r = await api.getRunResources(run.id);
      if (!alive.current) return;
      setSamples(r.samples ?? []);
      setSummary(r.summary ?? null);
      setError(null);
    } catch (e) {
      if (alive.current) setError(`Could not read the resource record: ${errText(e)}`);
    } finally {
      if (alive.current) setLoaded(true);
    }
  }, [run.id]);

  useEffect(() => {
    alive.current = true;
    void load();
    const un = events.onRunResources(({ runId, samples: fresh }) => {
      if (runId !== run.id) return;
      // Empty samples = the backend replaced the record ("reload this run").
      if (!fresh?.length) { void load(); return; }
      // Kaggle's live log replays from the start on reconnect: dedupe by time + GPU.
      setSamples((prev) => {
        const seen = new Set(prev.map(sampleKey));
        const add = fresh.filter((s) => !seen.has(sampleKey(s)));
        return add.length ? [...prev, ...add].sort((a, b) => a.t - b.t) : prev;
      });
      // The summary (averages, energy) is computed by the backend: refresh it at most every 10 s.
      if (!refetch.current) refetch.current = setTimeout(() => { refetch.current = null; void load(); }, 10_000);
    });
    return () => {
      alive.current = false;
      if (refetch.current) clearTimeout(refetch.current);
      refetch.current = null;
      un.then((f) => f()).catch(() => { /* already gone */ });
    };
  }, [run.id, load]);

  // The full record (Kaggle downloads it at the end) lands when the run finishes.
  useEffect(() => { if (!isLive(run.status)) void load(); }, [run.status, load]);

  const askedGpu = run.backend === "kaggle" && run.gpu;
  // Label what the run actually used once samples exist; before that, what it asked for.
  const hasGpuSamples = samples.some(isGpuSample);
  const noGpuAssigned = askedGpu && !hasGpuSamples && (samples.length > 0 || summary?.kind === "cpu");
  const gpu = askedGpu && !noGpuAssigned;
  const body = (
    <>
      <ErrorNote error={error} />
      {!loaded ? (
        <Skeleton className="h-[140px] w-full" />
      ) : (
        <ResourceChart run={run} samples={samples} summary={summary} accelerator={runAccelerator(run)} now={now} />
      )}
    </>
  );
  if (bare) return <div className="space-y-3">{body}</div>;
  return (
    <Card
      title={
        <span className="flex items-center gap-1.5">
          {gpu ? <Zap className="size-3.5 text-fg-subtle" aria-hidden /> : <Cpu className="size-3.5 text-fg-subtle" aria-hidden />}
          Resources
          <span className="font-normal text-fg-subtle">
            {gpu
              ? `· ${runAccelerator(run) ?? "Kaggle GPU"}`
              : noGpuAssigned
                ? "· Kaggle CPU (no GPU was assigned)"
                : run.backend === "kaggle" ? "· Kaggle CPU" : "· This PC"}
          </span>
        </span>
      }
    >
      {body}
    </Card>
  );
}

function RunDetail({ run, onDeleted, onChanged }: { run: Run; onDeleted: (id: string) => void; onChanged: (r: Run) => void }) {
  const usesGpu = useRunGpu(run);
  const railOpen = useApp((s) => s.panel === "tasks");
  const [points, setPoints] = useState<MetricPoint[]>([]);
  const [metricsLoaded, setMetricsLoaded] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [confirmDel, setConfirmDel] = useState(false);
  const live = isLive(run.status);
  const now = useNow(live);

  const metricsTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const loadMetrics = useCallback(() => {
    api.getRunMetrics(run.id)
      .then(setPoints)
      .catch(() => { /* metrics are optional */ })
      .finally(() => setMetricsLoaded(true));
  }, [run.id]);

  useEffect(() => { loadMetrics(); }, [loadMetrics, run.status, run.metrics]);
  useEffect(() => {
    const un = events.onRunLog(({ runId }) => {
      if (runId !== run.id || metricsTimer.current) return;
      metricsTimer.current = setTimeout(() => { metricsTimer.current = null; loadMetrics(); }, 1500);
    });
    return () => {
      if (metricsTimer.current) clearTimeout(metricsTimer.current);
      metricsTimer.current = null;
      un.then((f) => f()).catch(() => { /* already gone */ });
    };
  }, [run.id, loadMetrics]);

  const act = async (name: string, fn: () => Promise<void>) => {
    setBusy(name);
    setError(null);
    try { await fn(); } catch (e) { setError(errText(e)); } finally { setBusy(null); }
  };

  const openFolder = () => act("folder", async () => {
    const p = await api.runDirPath(run.id);
    await openPath(p);
  });
  const openExternal = () => {
    const url = run.externalUrl;
    if (url && /^https?:\/\//i.test(url)) void act("ext", () => openUrl(url));
  };

  const title = runLabel(run);
  const hubRaw = (run.handle as { hf?: { url?: unknown; repo?: unknown } }).hf;
  const hub = hubRaw && typeof hubRaw.url === "string" && /^https:\/\/huggingface\.co\//.test(hubRaw.url)
    ? { url: hubRaw.url, repo: String(hubRaw.repo ?? "") }
    : null;

  return (
    <div className="min-h-0 flex-1 overflow-y-auto">
      <div className="space-y-4 p-5 pb-16">
        <header className="space-y-3">
          <div className="flex items-start gap-3">
            <div className="min-w-0 flex-1 space-y-1.5">
              <h2 className={clsx("text-[15px] font-semibold leading-snug text-fg", !title && "font-mono text-sm")}>{title || run.command}</h2>
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-fg-muted">
                <RunStatusPill status={run.status} />
                <span className="inline-flex items-center gap-1"><BackendIcon b={run.backend} className="size-3.5" /> {BACKEND_LABEL[run.backend] ?? run.backend}</span>
                <span className="inline-flex items-center gap-1">
                  {usesGpu ? <Zap className="size-3.5" aria-hidden /> : <Cpu className="size-3.5" aria-hidden />}
                  {usesGpu ? runAccelerator(run) ?? "GPU" : "CPU only"}
                </span>
                {run.exitCode != null && <span className={clsx("tabular", run.exitCode === 0 ? "text-good" : "text-danger")}>exit {run.exitCode}</span>}
                <CopyId id={run.id} />
              </div>
            </div>
            <div className="flex shrink-0 flex-wrap justify-end gap-1.5">
              {live && (
                <Button size="sm" loading={busy === "cancel"} disabled={!!busy} onClick={() => act("cancel", async () => onChanged(await api.cancelRun(run.id)))}>
                  <Square className="size-3.5" /> Cancel
                </Button>
              )}
              {live && (
                <Button size="sm" variant="ghost" loading={busy === "abandon"} disabled={!!busy} title="Stop tracking this run without contacting the backend"
                  onClick={() => act("abandon", async () => onChanged(await api.abandonRun(run.id)))}>
                  <Ban className="size-3.5" /> Abandon
                </Button>
              )}
              {run.externalUrl && (
                <Button size="sm" onClick={openExternal}>
                  <ExternalLink className="size-3.5" /> Open in {run.backend === "kaggle" ? "Kaggle" : run.backend === "colab" ? "Colab" : "browser"}
                </Button>
              )}
              <Button size="sm" loading={busy === "folder"} disabled={!!busy} onClick={openFolder}>
                <FolderOpen className="size-3.5" /> Folder
              </Button>
              {hub ? (
                <Button size="sm" onClick={() => void act("hub", () => openUrl(hub.url))} title={`Pushed to ${hub.repo}`}>
                  <span aria-hidden>🤗</span> On the Hub
                </Button>
              ) : !live && (
                <Button
                  size="sm"
                  loading={busy === "push"}
                  disabled={!!busy}
                  title="Upload the code snapshot, run card, metrics, log and outputs to the project's Hugging Face repo"
                  onClick={() => act("push", async () => { await api.hfPushRun(run.id); onChanged(await api.getRun(run.id)); })}
                >
                  <UploadCloud className="size-3.5" /> Push to Hub
                </Button>
              )}
            </div>
          </div>
          {title && <code className="block break-all rounded-md bg-surface-2 px-2.5 py-1.5 font-mono text-xs text-fg">{run.command}</code>}

          <div className="rounded-lg border border-border bg-surface px-4 py-3">
            <Timeline run={run} now={now} />
            {(run.chatId || (run.backend === "kaggle" && run.gpu)) && (
              <div className="mt-3 flex flex-wrap items-center justify-between gap-x-4 gap-y-2 border-t border-border pt-2.5">
                {run.chatId ? <ChatLink chatId={run.chatId} /> : <span className="text-xs text-fg-subtle">Launched by hand</span>}
                {run.backend === "kaggle" && run.gpu && !railOpen && <KaggleQuotaHint />}
              </div>
            )}
          </div>
        </header>

        <ErrorNote error={error} />

        {run.status === "waiting_user" && run.backend === "colab" && (
          <div className="flex items-start gap-2.5 rounded-md border border-warn/40 bg-warn/10 px-3 py-2.5 text-xs text-fg">
            <TriangleAlert className="mt-0.5 size-4 shrink-0 text-warn" />
            <div className="flex-1">
              <div className="font-medium">Colab is waiting for you</div>
              <div className="mt-0.5 text-fg-muted">
                Open the notebook, choose a GPU runtime (Runtime → Change runtime type), then press <b>Runtime → Run all</b>.
                LabForge picks up logs and metrics from Drive about every 15 seconds.
              </div>
            </div>
            {run.externalUrl && <Button size="sm" variant="primary" onClick={openExternal}>Open Colab</Button>}
          </div>
        )}
        {run.status === "waiting_user" && run.backend !== "colab" && (
          <div className="rounded-md border border-warn/40 bg-warn/10 px-3 py-2 text-xs text-fg">This run is waiting for an action on the backend side.</div>
        )}
        {(run.status === "lost") && (
          <div className="rounded-md border border-danger/30 bg-danger/10 px-3 py-2 text-xs text-fg">
            LabForge lost track of this run (the app closed or the backend stopped answering). Its folder keeps whatever was written; check
            {run.backend === "kaggle" ? " the notebook on Kaggle" : " the log"} for the outcome.
          </div>
        )}

        <Card title="Metrics">
          {!metricsLoaded ? (
            <div className="grid gap-2" style={{ gridTemplateColumns: "repeat(auto-fill, minmax(250px, 1fr))" }} aria-hidden>
              <Skeleton className="h-[176px] w-full" />
              <Skeleton className="h-[176px] w-full" />
            </div>
          ) : (
            <MetricChart points={points} />
          )}
        </Card>
        {run.backend !== "colab" && !railOpen && <ResourcesPanel run={run} now={now} />}
        <LogViewer run={run} onOpenExternal={openExternal} />

        <div className="flex items-center justify-end gap-2 border-t border-border pt-3">
          {confirmDel ? (
            <>
              <span className="text-xs text-danger">Delete this run and its files? This cannot be undone.</span>
              <Button size="sm" variant="danger" loading={busy === "delete"} onClick={() => act("delete", async () => { await api.deleteRun(run.id); onDeleted(run.id); })}>Delete run</Button>
              <Button size="sm" variant="ghost" onClick={() => setConfirmDel(false)} autoFocus>Keep</Button>
            </>
          ) : (
            <Button size="sm" variant="ghost" className="text-danger hover:text-danger" onClick={() => setConfirmDel(true)} disabled={!!busy} title={live ? "Deleting a live run stops tracking it and removes its files" : undefined}>
              <Trash2 className="size-3.5" /> Delete run
            </Button>
          )}
        </div>
      </div>
    </div>
  );
}

// ---------- list ----------

function RunRow({ r, selected, now, onOpen }: { r: Run; selected: boolean; now: number; onOpen: () => void }) {
  const usesGpu = useRunGpu(r);
  const km = keyMetrics(r.metrics);
  const note = runLabel(r);
  const live = isLive(r.status);
  return (
    <button
      type="button"
      role="option"
      aria-selected={selected}
      data-run={r.id}
      tabIndex={selected ? 0 : -1}
      onClick={onOpen}
      className={clsx(
        "relative block w-full border-b border-border px-3 py-2.5 text-left transition-colors focus:outline-none focus-visible:bg-surface-2",
        selected ? "bg-surface-2" : "hover:bg-surface-2/60",
      )}
    >
      {selected && <span aria-hidden className="absolute inset-y-2 left-0 w-0.5 rounded-full bg-accent" />}
      <div className="flex items-center gap-2">
        <RunStatusPill status={r.status} />
        <BackendIcon b={r.backend} className="size-3.5 shrink-0 text-fg-subtle" />
        {usesGpu && <Zap className="size-3 shrink-0 text-fg-subtle" aria-label="GPU" />}
        {r.chatId && <MessagesSquare className="size-3 shrink-0 text-fg-subtle" aria-label="Launched from a chat" />}
        <span className="flex-1" />
        <span className={clsx("tabular shrink-0 text-[11px]", live ? "font-medium text-accent" : "text-fg-subtle")} title={live ? "Elapsed" : "Duration"}>
          {runElapsed(r, now) || formatTime(r.createdAt)}
        </span>
      </div>
      <div className={clsx("mt-1 truncate text-[13px] text-fg", !note && "font-mono text-xs")} title={note || r.command}>{note || r.command}</div>
      <div className="mt-0.5 flex items-center gap-2 text-[11px] text-fg-subtle">
        {note && <span className="min-w-0 flex-1 truncate font-mono" title={r.command}>{r.command}</span>}
        {!note && <span className="flex-1" />}
        <span className="shrink-0">{formatTime(r.createdAt)}</span>
      </div>
      {km.length > 0 && (
        <div className="tabular mt-1 flex flex-wrap gap-x-3 font-mono text-[11px] text-fg-muted">
          {km.map(([k, v]) => <span key={k} className="truncate">{k} <span className="text-fg">{fmtNum(v)}</span></span>)}
        </div>
      )}
    </button>
  );
}

function ListSkeleton() {
  return (
    <div aria-hidden>
      {[0, 1, 2, 3, 4].map((i) => (
        <div key={i} className="space-y-1.5 border-b border-border px-3 py-3">
          <div className="flex gap-2"><Skeleton className="h-4 w-20 rounded-full" /><span className="flex-1" /><Skeleton className="h-3 w-10" /></div>
          <Skeleton className="h-3.5 w-4/5" />
          <Skeleton className="h-3 w-1/2" />
        </div>
      ))}
    </div>
  );
}

// ---------- page ----------

export default function Runs() {
  const projectId = useApp((s) => s.projectId);
  const runId = useApp((s) => s.runId);
  const openRun = useApp((s) => s.openRun);
  const project = useApp((s) => s.projects.find((p) => p.id === s.projectId) ?? null);
  const [runs, setRuns] = useState<Run[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [launching, setLaunching] = useState(false);
  const [filter, setFilter] = useState<Filter>("all");
  const [query, setQuery] = useState("");
  const searchRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  const upsert = useCallback((r: Run) => {
    setRuns((prev) => {
      const list = prev ?? [];
      const i = list.findIndex((x) => x.id === r.id);
      if (i < 0) return [r, ...list].sort((a, b) => b.createdAt - a.createdAt);
      const next = list.slice();
      next[i] = r;
      return next;
    });
  }, []);

  const load = useCallback(async () => {
    if (!projectId) return;
    try {
      const list = await api.listRuns(projectId);
      setRuns(list.sort((a, b) => b.createdAt - a.createdAt));
      setError(null);
    } catch (e) {
      setError(`Could not load runs: ${errText(e)}`);
      setRuns((r) => r ?? []);
    }
  }, [projectId]);

  useEffect(() => { load(); }, [load]);
  useEffect(() => {
    const un = events.onRunUpdate((r) => { if (r.projectId === projectId) upsert(r); });
    return () => { un.then((f) => f()).catch(() => { /* already gone */ }); };
  }, [projectId, upsert]);

  // Default selection: the newest run.
  useEffect(() => {
    if (!runs) return;
    if (runId && runs.some((r) => r.id === runId)) return;
    if (runs.length) useApp.setState({ runId: runs[0].id });
  }, [runs, runId]);

  const anyLive = !!runs?.some((r) => isLive(r.status));
  const now = useNow(anyLive);

  const counts = useMemo(() => {
    const c = { all: 0, live: 0, finished: 0, failed: 0 };
    for (const r of runs ?? []) { c.all++; c[FILTER_OF(r.status)]++; }
    return c;
  }, [runs]);

  const visible = useMemo(() => {
    const q = query.trim().toLowerCase();
    return (runs ?? []).filter((r) => {
      if (filter !== "all" && FILTER_OF(r.status) !== filter) return false;
      if (!q) return true;
      return (
        r.id.toLowerCase().includes(q) ||
        (runLabel(r) ?? "").toLowerCase().includes(q) ||
        r.command.toLowerCase().includes(q) ||
        (STATUS[r.status]?.label ?? r.status).toLowerCase().includes(q) ||
        r.backend.includes(q) ||
        Object.keys(r.metrics ?? {}).some((k) => k.toLowerCase().includes(q))
      );
    });
  }, [runs, filter, query]);

  const selected = useMemo(() => runs?.find((r) => r.id === runId) ?? null, [runs, runId]);
  // The activity rail shows the open run's CPU / GPU resources.
  useEffect(() => { useApp.setState({ railRun: selected }); }, [selected]);
  useEffect(() => () => useApp.setState({ railRun: null }), []);

  // "/" focuses the search box (when not typing elsewhere).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "/" || e.ctrlKey || e.metaKey || e.altKey) return;
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT" || t.isContentEditable)) return;
      if (document.querySelector('[role="dialog"]')) return;
      e.preventDefault();
      searchRef.current?.focus();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const move = (delta: number | "first" | "last") => {
    if (!visible.length) return;
    const i = visible.findIndex((r) => r.id === runId);
    const next = delta === "first" ? 0 : delta === "last" ? visible.length - 1 : Math.min(visible.length - 1, Math.max(0, (i < 0 ? -1 : i) + delta));
    const id = visible[next].id;
    openRun(id);
    requestAnimationFrame(() => listRef.current?.querySelector<HTMLElement>(`[data-run="${CSS.escape(id)}"]`)?.focus());
  };

  const onListKey = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.key === "ArrowDown") { e.preventDefault(); move(1); }
    else if (e.key === "ArrowUp") { e.preventDefault(); move(-1); }
    else if (e.key === "Home") { e.preventDefault(); move("first"); }
    else if (e.key === "End") { e.preventDefault(); move("last"); }
  };

  const filterItems: { id: Filter; label: string }[] = [
    { id: "all", label: `All ${counts.all || ""}`.trim() },
    { id: "live", label: `Live ${counts.live || ""}`.trim() },
    { id: "finished", label: "Finished" },
    { id: "failed", label: `Failed ${counts.failed || ""}`.trim() },
  ];

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <PageHeader
        title="Runs"
        subtitle={project ? project.path : undefined}
        actions={<Button variant="primary" size="sm" onClick={() => setLaunching(true)} disabled={!project}><Plus className="size-3.5" /> New run</Button>}
      />
      <div className="flex min-h-0 flex-1">
        <div className="flex w-[340px] shrink-0 flex-col border-r border-border">
          <div className="space-y-2 border-b border-border p-2.5">
            <div className="relative">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-fg-subtle" aria-hidden />
              <input
                ref={searchRef}
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Escape" && query) { e.preventDefault(); setQuery(""); }
                  else if (e.key === "ArrowDown") { e.preventDefault(); move(visible.some((r) => r.id === runId) ? 0 : "first"); }
                }}
                placeholder="Search runs"
                aria-label="Search runs by note, command, id or metric"
                className="h-8 w-full rounded-md border border-border bg-surface pl-8 pr-8 text-xs text-fg placeholder:text-fg-subtle focus:border-accent/50 focus:outline-none focus:ring-2 focus:ring-accent/25"
              />
              {query ? (
                <button type="button" onClick={() => setQuery("")} aria-label="Clear search" className="absolute right-1.5 top-1/2 -translate-y-1/2 rounded p-1 text-fg-subtle hover:text-fg">
                  <X className="size-3" />
                </button>
              ) : (
                <Kbd className="pointer-events-none absolute right-2 top-1/2 -translate-y-1/2">/</Kbd>
              )}
            </div>
            <Tabs<Filter> value={filter} onChange={setFilter} items={filterItems} />
          </div>
          {error && <div className="p-3"><ErrorNote error={error} /></div>}
          <div ref={listRef} className="min-h-0 flex-1 overflow-y-auto pb-8" role="listbox" aria-label="Runs" onKeyDown={onListKey}>
            {!runs && <ListSkeleton />}
            {runs && runs.length === 0 && (
              <Empty icon={<FlaskConical className="size-7" />} title="No runs yet">
                Launch one with <b>New run</b>, or ask the agent in a chat to run a quick smoke test.
              </Empty>
            )}
            {runs && runs.length > 0 && visible.length === 0 && (
              <Empty icon={<Search className="size-6" />} title={query ? `No runs match “${query.trim()}”` : `No ${filter} runs`}>
                <button type="button" className="text-accent hover:underline" onClick={() => { setQuery(""); setFilter("all"); }}>Show all runs</button>
              </Empty>
            )}
            {visible.map((r) => (
              <RunRow key={r.id} r={r} selected={r.id === runId} now={now} onOpen={() => openRun(r.id)} />
            ))}
          </div>
        </div>
        <div className="flex min-w-0 flex-1 flex-col">
          {selected ? (
            <RunDetail
              key={selected.id}
              run={selected}
              onChanged={upsert}
              onDeleted={(id) => {
                setRuns((prev) => (prev ?? []).filter((r) => r.id !== id));
                useApp.setState({ runId: null });
              }}
            />
          ) : !runs ? (
            <div className="space-y-4 p-5" aria-hidden>
              <Skeleton className="h-5 w-1/2" />
              <Skeleton className="h-16 w-full" />
              <Skeleton className="h-40 w-full" />
            </div>
          ) : runs.length > 0 ? (
            <Empty title="Select a run">Pick a run on the left, or use the arrow keys.</Empty>
          ) : (
            <Empty icon={<FlaskConical className="size-8" />} title="Experiments show up here">
              Each run snapshots the project folder, streams its log, and charts any <code className="font-mono">::lf::</code> metric lines.
              Runs launched from a chat report back to that chat when they finish.
            </Empty>
          )}
        </div>
      </div>

      {launching && project && (
        <LaunchRunDialog
          project={project}
          onClose={() => setLaunching(false)}
          onLaunched={(r) => {
            setLaunching(false);
            upsert(r);
            setFilter("all");
            openRun(r.id);
          }}
        />
      )}
    </div>
  );
}
