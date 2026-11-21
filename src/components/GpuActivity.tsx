// Kaggle GPU activity: the weekly quota bar and recent GPU runs with what they actually used
// (utilization, memory, power, energy), plus a trend line for the selected run.
import { useEffect, useId, useMemo, useState } from "react";
import clsx from "clsx";
import { RefreshCw } from "lucide-react";
import { api, errText, type KaggleQuota, type Run, type RunResources, type RunUsage } from "../lib/api";
import {
  acceleratorLabel, collapseSamples, openRunAnywhere, runName, RUN_STATUS_TEXT, useResourcesVersion, useRunSamples,
} from "../lib/status";
import {
  Badge, ErrorNote, IconButton, ProgressBar, Skeleton, Sparkline, Tooltip, formatClock, formatHours, formatMb, timeAgo,
} from "./ui";

// ---------- quota ----------

const QUOTA_SOURCE: Record<KaggleQuota["source"], { label: string; tone: "good" | "warn" | "neutral"; hint: string }> = {
  cli: { label: "Live", tone: "good", hint: "Read live from your Kaggle account." },
  estimate: { label: "Estimated", tone: "warn", hint: "Estimated from the Kaggle runs LabForge launched this week." },
  unavailable: { label: "Unavailable", tone: "neutral", hint: "Kaggle did not report a quota." },
};

function resetText(s?: string | null) {
  if (!s) return null;
  const d = new Date(s);
  if (Number.isNaN(d.getTime())) return s;
  return d.toLocaleString([], { weekday: "short", hour: "2-digit", minute: "2-digit" });
}

/** "4.2 of 30 h" style quota line with a bar, reset time and source. */
export function KaggleQuotaBar({
  quota, fallbackUsedS, onRefresh, busy, className,
}: { quota?: KaggleQuota | null; fallbackUsedS?: number; onRefresh?: () => void; busy?: boolean; className?: string }) {
  const usedS = quota?.usedS ?? fallbackUsedS ?? null;
  const totalS = quota?.totalS ?? null;
  const pct = usedS != null && totalS ? (usedS / totalS) * 100 : null;
  const src = quota ? QUOTA_SOURCE[quota.source] ?? QUOTA_SOURCE.unavailable : null;
  const reset = resetText(quota?.refreshAt);
  const left = usedS != null && totalS ? Math.max(0, totalS - usedS) : null;
  return (
    <div className={clsx("space-y-1.5", className)}>
      <div className="flex items-baseline gap-1.5">
        <span className="tabular text-sm font-semibold text-fg">{usedS == null ? "n/a" : (usedS / 3600).toFixed(1)}</span>
        <span className="tabular text-xs text-fg-muted">{totalS ? `of ${(totalS / 3600).toFixed(0)} h GPU used this week` : "h GPU used this week"}</span>
        <span className="ml-auto flex items-center gap-1">
          {src && (
            <Tooltip content={quota?.detail || src.hint} align="end" side="bottom">
              <span tabIndex={0} className="cursor-default rounded-full"><Badge tone={src.tone}>{src.label}</Badge></span>
            </Tooltip>
          )}
          {onRefresh && (
            <IconButton label="Refresh Kaggle quota" onClick={onRefresh} disabled={busy} className="size-6">
              <RefreshCw className={clsx("size-3.5", busy && "animate-spin")} />
            </IconButton>
          )}
        </span>
      </div>
      <ProgressBar value={usedS} max={totalS} tone={pct == null ? "neutral" : pct >= 90 ? "bad" : pct >= 75 ? "warn" : "good"} label="Kaggle GPU hours used this week" />
      <div className="tabular flex justify-between gap-2 text-[11px] text-fg-subtle">
        <span>{left != null ? `${formatHours(left)} left` : quota?.source === "unavailable" ? "Quota not reported" : ""}</span>
        <span>{reset ? `Resets ${reset}` : ""}</span>
      </div>
    </div>
  );
}

/** Wraps quota refresh so callers only pass a callback for "done". */
export function useQuotaRefresh(after: () => void | Promise<void>) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const refresh = async () => {
    setBusy(true);
    try {
      await api.refreshKaggleQuota();
      setError(null);
      await after();
    } catch (e) {
      setError(`Could not refresh the Kaggle quota: ${errText(e)}`);
    } finally {
      setBusy(false);
    }
  };
  return { busy, error, refresh };
}

// ---------- live GPU runs ----------

const num = (v?: number | null): v is number => v != null && Number.isFinite(v);

function LiveGpuRow({ run, now }: { run: Run; now: number }) {
  const samples = useRunSamples(run.id);
  const points = useMemo(() => collapseSamples(samples), [samples]);
  const last = points[points.length - 1];
  const util = points.map((p) => p.gpuUtil ?? null);
  const accel = acceleratorLabel(typeof run.handle?.accelerator === "string" ? run.handle.accelerator : null);
  const started = run.startedAt ?? run.createdAt;
  const memPct = last && num(last.gpuMemMb) && num(last.gpuMemTotalMb) && last.gpuMemTotalMb > 0 ? (last.gpuMemMb / last.gpuMemTotalMb) * 100 : null;
  return (
    <li>
      <button
        type="button"
        onClick={() => openRunAnywhere(run)}
        className="w-full rounded-lg bg-surface-2/60 p-3 text-left hover:bg-surface-2"
        title="Open this run"
      >
        <div className="flex items-baseline gap-2">
          <span aria-hidden className="size-1.5 shrink-0 animate-pulse self-center rounded-full bg-accent" />
          <span className="min-w-0 flex-1 truncate text-xs font-medium text-fg">{runName(run)}</span>
          <span className="shrink-0 text-[11px] text-fg-subtle">{accel}</span>
          <span className="tabular shrink-0 text-[11px] text-fg-muted" aria-label="Elapsed">{run.status === "running" ? formatClock(now - started) : RUN_STATUS_TEXT[run.status]}</span>
        </div>
        {!last ? (
          <p className="mt-1.5 text-[11px] text-fg-subtle">
            {run.status === "running" ? "Waiting for the first GPU reading. Kaggle reports one about every 15 seconds." : "GPU readings start once the run is running."}
          </p>
        ) : (
          <div className="mt-2 grid grid-cols-[auto_1fr] items-center gap-x-4 gap-y-1">
            <div className="tabular flex flex-wrap gap-x-3 text-[11px] text-fg-muted">
              <span>GPU <span className="font-medium text-fg">{num(last.gpuUtil) ? `${Math.round(last.gpuUtil)}%` : "n/a"}</span></span>
              {num(last.powerW) && <span><span className="font-medium text-fg">{Math.round(last.powerW)}</span> W</span>}
              {num(last.gpuMemMb) && (
                <span>
                  <span className="font-medium text-fg">{formatMb(last.gpuMemMb)}</span>
                  {num(last.gpuMemTotalMb) ? ` of ${formatMb(last.gpuMemTotalMb)}` : ""}{memPct != null ? ` (${Math.round(memPct)}%)` : ""}
                </span>
              )}
              {last.gpus > 1 && <span className="text-fg-subtle">avg of {last.gpus} GPUs</span>}
            </div>
            {util.length > 1 ? <Sparkline values={util} height={16} className="min-w-0 text-accent" label="GPU utilization, recent minutes" /> : <span />}
          </div>
        )}
      </button>
    </li>
  );
}

/** Kaggle GPU runs in progress, with their latest utilization, power and memory. */
export function LiveGpuRuns({ runs, now }: { runs: Run[]; now: number }) {
  if (!runs.length) return null;
  return <ul className="space-y-2">{runs.map((r) => <LiveGpuRow key={r.id} run={r} now={now} />)}</ul>;
}

// ---------- recent GPU runs ----------

const pct0 = (v?: number | null) => (v == null || !Number.isFinite(v) ? "n/a" : `${Math.round(v)}%`);
const watts = (v?: number | null) => (v == null || !Number.isFinite(v) ? "n/a" : `${Math.round(v)} W`);
const wh = (v?: number | null) => (v == null || !Number.isFinite(v) ? "n/a" : v >= 1000 ? `${(v / 1000).toFixed(2)} kWh` : `${v.toFixed(v < 10 ? 1 : 0)} Wh`);

function Trend({ runId }: { runId: string }) {
  const [data, setData] = useState<RunResources | null>(null);
  const [error, setError] = useState<string | null>(null);
  const version = useResourcesVersion(runId);
  useEffect(() => {
    let alive = true;
    setData(null);
    setError(null);
    api.getRunResources(runId)
      .then((d) => { if (alive) setData(d); })
      .catch((e) => { if (alive) setError(`Could not load this run's samples: ${errText(e)}`); });
    return () => { alive = false; };
  }, [runId, version]);
  const points = useMemo(() => collapseSamples(data?.samples ?? []), [data]);
  if (error) return <ErrorNote error={error} />;
  if (!data) return <Skeleton className="h-10 w-full" />;
  if (points.length < 2) {
    return <p className="text-[11px] text-fg-subtle">No GPU samples were recorded for this run, so there is no trend to show.</p>;
  }
  const util = points.map((p) => p.gpuUtil ?? null);
  const power = points.map((p) => p.powerW ?? null);
  const maxPower = Math.max(1, ...power.filter((v): v is number => v != null));
  const mins = Math.max(1, Math.round((points[points.length - 1].t - points[0].t) / 60000));
  return (
    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
      <div>
        <div className="mb-1 flex justify-between text-[11px] text-fg-subtle"><span>GPU utilization</span><span className="tabular">0 to 100%</span></div>
        <Sparkline values={util} height={36} className="text-accent" label={`GPU utilization over ${mins} min`} />
      </div>
      {power.some((v) => v != null) && (
        <div>
          <div className="mb-1 flex justify-between text-[11px] text-fg-subtle"><span>Power</span><span className="tabular">peak {Math.round(maxPower)} W</span></div>
          <Sparkline values={power} max={maxPower} height={36} className="text-warn" label={`GPU power over ${mins} min`} />
        </div>
      )}
      <div className="tabular text-[10px] text-fg-subtle sm:col-span-2">{points.length} samples over {mins} min</div>
    </div>
  );
}

/** Recent Kaggle GPU runs, newest first. `names` maps run id to a readable name; `projects` maps project id to name. */
export default function GpuActivity({
  runs, names, projects, limit = 6,
}: { runs: RunUsage[]; names: Record<string, string>; projects: Record<string, string>; limit?: number }) {
  const list = useMemo(() => runs.filter((r) => r.backend === "kaggle" && r.gpu).slice(0, limit), [runs, limit]);
  const [selected, setSelected] = useState<string | null>(null);
  const current = list.find((r) => r.runId === selected) ?? list[0] ?? null;
  const trendId = useId();

  if (!list.length) {
    return <p className="text-xs text-fg-muted">No GPU runs yet. When a project runs on a Kaggle GPU, its utilization, memory and power show up here.</p>;
  }
  return (
    <div className="space-y-3">
      <div className="overflow-x-auto">
        <table className="tabular w-full min-w-[520px] text-xs">
          <thead>
            <tr className="text-left text-[11px] text-fg-subtle">
              <th className="pb-1.5 pr-3 font-normal">Run</th>
              <th className="pb-1.5 pr-3 font-normal">GPU</th>
              <th className="pb-1.5 pr-3 text-right font-normal">Time</th>
              <th className="pb-1.5 pr-3 text-right font-normal" title="Average utilization across GPUs">Avg use</th>
              <th className="pb-1.5 pr-3 text-right font-normal">Peak memory</th>
              <th className="pb-1.5 pr-3 text-right font-normal">Avg power</th>
              <th className="pb-1.5 text-right font-normal">Energy</th>
            </tr>
          </thead>
          <tbody>
            {list.map((r) => {
              const s = r.summary;
              const active = current?.runId === r.runId;
              const mem = s.peakGpuMemMb != null ? `${formatMb(s.peakGpuMemMb)}${s.gpuMemTotalMb ? ` / ${formatMb(s.gpuMemTotalMb)}` : ""}` : "n/a";
              return (
                <tr
                  key={r.runId}
                  onClick={() => setSelected(r.runId)}
                  className={clsx("cursor-pointer border-t border-border/70 transition-colors", active ? "bg-surface-2" : "hover:bg-surface-2/60")}
                >
                  <td className="max-w-[14rem] py-1.5 pl-1 pr-3">
                    <button
                      type="button"
                      onClick={(e) => { e.stopPropagation(); setSelected(r.runId); }}
                      aria-pressed={active}
                      aria-controls={trendId}
                      title="Show this run's GPU trend below"
                      className="block w-full min-w-0 rounded text-left focus:outline-none focus-visible:ring-2 focus-visible:ring-accent/45"
                    >
                      <span className="block truncate text-fg">{names[r.runId] ?? "Run"}</span>
                      <span className="block truncate text-[10px] text-fg-subtle">
                        {projects[r.projectId] ?? "Project"} · {r.endedAt ? timeAgo(r.endedAt) : RUN_STATUS_TEXT[r.status] ?? r.status}
                      </span>
                    </button>
                  </td>
                  <td className="py-1.5 pr-3 text-fg-muted">{acceleratorLabel(r.accelerator)}</td>
                  <td className="py-1.5 pr-3 text-right text-fg-muted">{r.durationS != null ? formatHours(r.durationS) : "n/a"}</td>
                  <td className="py-1.5 pr-3 text-right text-fg">{pct0(s.avgGpuUtil)}</td>
                  <td className="py-1.5 pr-3 text-right text-fg-muted">{mem}</td>
                  <td className="py-1.5 pr-3 text-right text-fg-muted">{watts(s.avgPowerW)}</td>
                  <td className="py-1.5 pr-1 text-right text-fg-muted">{wh(s.energyWh)}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {current && (
        <div id={trendId} className="rounded-lg bg-surface-2/60 p-3" role="region" aria-live="polite" aria-label={`GPU trend of ${names[current.runId] ?? "the selected run"}`}>
          <div className="mb-2 flex items-baseline gap-2">
            <span className="min-w-0 truncate text-xs font-medium text-fg">{names[current.runId] ?? "Run"}</span>
            {current.summary.gpuName && <span className="truncate text-[11px] text-fg-subtle">{current.summary.gpuCount > 1 ? `${current.summary.gpuCount} × ` : ""}{current.summary.gpuName}</span>}
            <button type="button" onClick={() => openRunAnywhere({ id: current.runId, projectId: current.projectId })} className="ml-auto shrink-0 text-[11px] text-accent hover:underline">
              Open run
            </button>
          </div>
          <Trend runId={current.runId} />
        </div>
      )}
    </div>
  );
}
