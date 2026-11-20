// Runs: list of the project's runs, and a detail pane with metrics and a live log.
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import clsx from "clsx";
import { openPath, openUrl } from "@tauri-apps/plugin-opener";
import { Ban, Cloud, Cpu, ExternalLink, FlaskConical, FolderOpen, Loader2, Plus, Square, Trash2, TriangleAlert } from "lucide-react";
import { api, errText, events, type Backend, type MetricPoint, type Run, type RunStatus } from "../lib/api";
import { useApp } from "../lib/store";
import { Badge, Button, Card, Empty, ErrorNote, PageHeader, Toggle, formatDuration, formatTime } from "../components/ui";
import MetricChart from "../components/MetricChart";
import LaunchRunDialog from "../components/LaunchRunDialog";

const LIVE: RunStatus[] = ["submitting", "waiting_user", "queued", "running"];
const isLive = (s: RunStatus) => LIVE.includes(s);

const STATUS: Record<RunStatus, { tone: "info" | "good" | "bad" | "neutral" | "warn"; label: string }> = {
  submitting: { tone: "info", label: "submitting" },
  waiting_user: { tone: "info", label: "waiting for you" },
  queued: { tone: "info", label: "queued" },
  running: { tone: "info", label: "running" },
  succeeded: { tone: "good", label: "succeeded" },
  failed: { tone: "bad", label: "failed" },
  lost: { tone: "bad", label: "lost" },
  cancelled: { tone: "neutral", label: "cancelled" },
};

const BACKEND_LABEL: Record<Backend, string> = { local: "Local", kaggle: "Kaggle", colab: "Colab" };

function StatusBadge({ s }: { s: RunStatus }) {
  const st = STATUS[s] ?? { tone: "neutral" as const, label: s };
  return <Badge tone={st.tone}>{isLive(s) && <Loader2 className="size-3 animate-spin" />}{st.label}</Badge>;
}

function BackendIcon({ b, className }: { b: Backend; className?: string }) {
  return b === "local" ? <Cpu className={className} /> : <Cloud className={className} />;
}

function fmtNum(v: number) {
  if (!Number.isFinite(v)) return String(v);
  const a = Math.abs(v);
  if (a !== 0 && (a >= 1e5 || a < 1e-3)) return v.toExponential(2);
  return Number(v.toPrecision(4)).toString();
}

function keyMetrics(m: Record<string, number>, n = 3) {
  const keys = Object.keys(m).filter((k) => k !== "step");
  keys.sort((a, b) => (/loss/i.test(a) ? 0 : 1) - (/loss/i.test(b) ? 0 : 1) || a.localeCompare(b));
  return keys.slice(0, n).map((k) => [k, m[k]] as const);
}

/** Re-render every second while `on` (for live durations). */
function useTicker(on: boolean) {
  const [, set] = useState(0);
  useEffect(() => {
    if (!on) return;
    const t = setInterval(() => set((x) => x + 1), 1000);
    return () => clearInterval(t);
  }, [on]);
}

// ---------- log viewer ----------

const LOG_CAP = 2 * 1024 * 1024;

function capText(s: string): [string, boolean] {
  if (s.length <= LOG_CAP) return [s, false];
  let cut = s.slice(s.length - LOG_CAP);
  const nl = cut.indexOf("\n");
  if (nl >= 0 && nl < 4096) cut = cut.slice(nl + 1);
  return [cut, true];
}

function LogViewer({ run }: { run: Run }) {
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
      un.then((f) => f());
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
      <pre
        ref={box}
        onScroll={onScroll}
        tabIndex={0}
        aria-label="Run log"
        className="h-[420px] overflow-auto whitespace-pre-wrap break-all rounded-md bg-surface-2 p-3 font-mono text-[11.5px] leading-relaxed text-fg"
      >
        {text || (
          <span className="text-fg-subtle">
            {!loaded ? "Loading log…" : isLive(run.status)
              ? run.backend === "kaggle" ? "Kaggle returns logs when the run finishes." : "Waiting for output…"
              : "This run produced no log output."}
          </span>
        )}
      </pre>
    </Card>
  );
}

// ---------- detail ----------

function RunDetail({ run, onDeleted, onChanged }: { run: Run; onDeleted: (id: string) => void; onChanged: (r: Run) => void }) {
  const [points, setPoints] = useState<MetricPoint[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [confirmDel, setConfirmDel] = useState(false);
  const live = isLive(run.status);
  useTicker(live);

  const metricsTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const loadMetrics = useCallback(() => {
    api.getRunMetrics(run.id).then(setPoints).catch(() => { /* metrics are optional */ });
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
      un.then((f) => f());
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

  return (
    <div className="min-h-0 flex-1 overflow-y-auto">
      <div className="space-y-4 p-5">
        <div className="space-y-2">
          <div className="flex flex-wrap items-center gap-2">
            <StatusBadge s={run.status} />
            <span className="inline-flex items-center gap-1 text-xs text-fg-muted"><BackendIcon b={run.backend} className="size-3.5" /> {BACKEND_LABEL[run.backend]}{run.gpu ? " · GPU" : " · CPU"}</span>
            <span className="font-mono text-[11px] text-fg-subtle">{run.id}</span>
          </div>
          {run.note && <div className="text-sm text-fg">{run.note}</div>}
          <code className="block break-all rounded-md bg-surface-2 px-2.5 py-1.5 font-mono text-xs text-fg">{run.command}</code>
          <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-fg-muted">
            <span>Created {formatTime(run.createdAt)}</span>
            {run.startedAt && <span>Started {formatTime(run.startedAt)}</span>}
            {run.endedAt && <span>Ended {formatTime(run.endedAt)}</span>}
            {run.startedAt && <span>Duration {formatDuration(run.startedAt, run.endedAt)}</span>}
            {run.exitCode != null && <span className={run.exitCode === 0 ? "text-good" : "text-danger"}>Exit code {run.exitCode}</span>}
          </div>
        </div>

        <div className="flex flex-wrap gap-2">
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
            <Button size="sm" onClick={() => act("ext", () => openUrl(run.externalUrl!))}>
              <ExternalLink className="size-3.5" /> Open in {run.backend === "kaggle" ? "Kaggle" : run.backend === "colab" ? "Colab" : "browser"}
            </Button>
          )}
          <Button size="sm" loading={busy === "folder"} disabled={!!busy} onClick={openFolder}>
            <FolderOpen className="size-3.5" /> Open folder
          </Button>
          <div className="flex-1" />
          {confirmDel ? (
            <div className="flex items-center gap-2">
              <span className="text-xs text-danger">Delete this run and its files?</span>
              <Button size="sm" variant="danger" loading={busy === "delete"} onClick={() => act("delete", async () => { await api.deleteRun(run.id); onDeleted(run.id); })}>Delete</Button>
              <Button size="sm" variant="ghost" onClick={() => setConfirmDel(false)}>Keep</Button>
            </div>
          ) : (
            <Button size="sm" variant="ghost" className="text-danger hover:text-danger" onClick={() => setConfirmDel(true)} disabled={!!busy}>
              <Trash2 className="size-3.5" /> Delete
            </Button>
          )}
        </div>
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
            {run.externalUrl && <Button size="sm" variant="primary" onClick={() => act("ext", () => openUrl(run.externalUrl!))}>Open Colab</Button>}
          </div>
        )}
        {run.status === "waiting_user" && run.backend !== "colab" && (
          <div className="rounded-md border border-warn/40 bg-warn/10 px-3 py-2 text-xs text-fg">This run is waiting for an action on the backend side.</div>
        )}

        <Card title="Metrics">
          <MetricChart points={points} />
        </Card>
        <LogViewer run={run} />
      </div>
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
    return () => { un.then((f) => f()); };
  }, [projectId, upsert]);

  // Default selection: the newest run.
  useEffect(() => {
    if (!runs) return;
    if (runId && runs.some((r) => r.id === runId)) return;
    if (runs.length) useApp.setState({ runId: runs[0].id });
  }, [runs, runId]);

  const anyLive = !!runs?.some((r) => isLive(r.status));
  useTicker(anyLive);

  const selected = useMemo(() => runs?.find((r) => r.id === runId) ?? null, [runs, runId]);

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <PageHeader
        title="Runs"
        subtitle={project ? `${project.name} · ${project.path}` : undefined}
        actions={<Button variant="primary" size="sm" onClick={() => setLaunching(true)} disabled={!project}><Plus className="size-3.5" /> New run</Button>}
      />
      <div className="flex min-h-0 flex-1">
        <div className="flex w-80 shrink-0 flex-col border-r border-border">
          {error && <div className="p-3"><ErrorNote error={error} /></div>}
          <div className="min-h-0 flex-1 overflow-y-auto" role="listbox" aria-label="Runs">
            {!runs && <div className="flex items-center gap-2 p-4 text-xs text-fg-muted"><Loader2 className="size-3.5 animate-spin" /> Loading runs…</div>}
            {runs && runs.length === 0 && (
              <Empty icon={<FlaskConical className="size-7" />} title="No runs yet">
                Launch one with <b>New run</b>, or ask the agent in a chat to run a smoke test.
              </Empty>
            )}
            {runs?.map((r) => {
              const km = keyMetrics(r.metrics);
              return (
                <button
                  key={r.id}
                  type="button"
                  role="option"
                  aria-selected={r.id === runId}
                  onClick={() => openRun(r.id)}
                  className={clsx(
                    "block w-full border-b border-border px-3 py-2.5 text-left transition-colors",
                    r.id === runId ? "bg-surface-2" : "hover:bg-surface-2/60",
                  )}
                >
                  <div className="flex items-center gap-2">
                    <StatusBadge s={r.status} />
                    <span className="inline-flex items-center gap-1 text-[11px] text-fg-muted"><BackendIcon b={r.backend} className="size-3" />{BACKEND_LABEL[r.backend]}</span>
                    <span className="flex-1" />
                    <span className="text-[11px] text-fg-subtle">{r.startedAt ? formatDuration(r.startedAt, r.endedAt) : formatTime(r.createdAt)}</span>
                  </div>
                  <div className="mt-1 truncate text-xs text-fg" title={r.note ?? r.command}>{r.note || <span className="font-mono">{r.command}</span>}</div>
                  {km.length > 0 && (
                    <div className="mt-1 flex flex-wrap gap-x-3 font-mono text-[11px] text-fg-muted">
                      {km.map(([k, v]) => <span key={k}>{k} <span className="text-fg">{fmtNum(v)}</span></span>)}
                    </div>
                  )}
                </button>
              );
            })}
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
          ) : runs && runs.length > 0 ? (
            <Empty title="Select a run" />
          ) : (
            <Empty icon={<FlaskConical className="size-8" />} title="Experiments show up here">
              Each run snapshots the project folder, streams its log, and charts any <code className="font-mono">::lf::</code> metric lines.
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
            openRun(r.id);
          }}
        />
      )}
    </div>
  );
}
