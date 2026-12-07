// Tasks tab of the right panel. Shows the open chat's plan and sub-agents, then only the compute
// in use: active runs with live clocks and a tiny meter each, this PC's meters only while a local
// run is active, the Kaggle GPU quota only when a Kaggle GPU is actually used, and recent notices.
// The dashboard already shows the quota and notices, so they are left out there.
import { kaggleTiming, shortDuration } from "../lib/kaggleTiming";
import { useMemo, type ReactNode } from "react";
import clsx from "clsx";
import {
  Activity, AlertTriangle, Bell, Bot, CheckCircle2, Cloud, Cpu, FlaskConical, Gauge, GraduationCap, ListChecks, Monitor, RotateCcw, SquareTerminal, Users, XCircle, Zap,
} from "lucide-react";
import StatusBadge from "./StatusBadge";
import type { Backend, GpuSample, Notice, Run } from "../lib/api";
import {
  acceleratorLabel, collapseSamples, noticeSummary, openChatAnywhere, openRunAnywhere, refreshOverview, runCompute, runName,
  RUN_STATUS_TEXT, useKaggleUse, useLive, useRunSamples,
} from "../lib/status";
import { useApp } from "../lib/store";
import { useChats } from "../lib/chats";
import { PlanCard } from "./MessageView";
import { KaggleQuotaBar, useQuotaRefresh } from "./GpuActivity";
import { ResourcesPanel } from "../pages/Runs";
import { ErrorNote, Meter, Skeleton, Sparkline, formatClock, formatMb, timeAgo, useNow } from "./ui";

const fmt = (v: number | null | undefined, digits = 0, unit = "") =>
  v == null || !Number.isFinite(v) ? "–" : `${v.toFixed(digits)}${unit}`;

export function BackendIcon({ backend, className }: { backend: Backend; className?: string }) {
  const Icon = backend === "kaggle" || backend === "colab" ? Cloud : Monitor;
  const label = backend === "kaggle" ? "Kaggle" : backend === "colab" ? "Colab" : "This PC";
  return <Icon className={clsx("size-3.5 shrink-0", className)} aria-label={label} />;
}

function Section({ title, icon, actions, children }: { title: string; icon: ReactNode; actions?: ReactNode; children: ReactNode }) {
  return (
    <section className="px-4 py-3.5" aria-label={title}>
      <div className="mb-2.5 flex h-5 items-center gap-1.5">
        <span className="text-fg-subtle">{icon}</span>
        <h2 className="flex-1 text-[11px] font-semibold uppercase tracking-wide text-fg-subtle">{title}</h2>
        {actions}
      </div>
      {children}
    </section>
  );
}

// ---------- active runs ----------

/** One line of live numbers for a run, using only the compute it runs on. */
function LiveMeter({ run }: { run: Run }) {
  const samples = useRunSamples(run.id);
  const points = useMemo(() => collapseSamples(samples), [samples]);
  const last = points[points.length - 1];
  const kind = runCompute(run);
  const series = points.map((p) => (kind === "kaggle-gpu" ? p.gpuUtil ?? null : p.cpuPct ?? null));
  if (!last) {
    return <div className="text-[10px] text-fg-subtle">{run.status === "running" ? "Waiting for the first usage sample…" : ""}</div>;
  }
  const text = kind === "kaggle-gpu"
    ? [`GPU ${fmt(last.gpuUtil, 0, "%")}`, last.powerW != null ? `${Math.round(last.powerW)} W` : null, last.gpuMemMb != null ? formatMb(last.gpuMemMb) : null]
    : [`CPU ${fmt(last.cpuPct, 0, "%")}`, last.ramMb != null ? `RAM ${formatMb(last.ramMb)}` : null];
  return (
    <div className="flex items-center gap-2">
      <span className="tabular shrink-0 text-[10px] text-fg-muted">{text.filter(Boolean).join(" · ")}</span>
      {series.length > 1 && <Sparkline values={series} height={12} className="min-w-0 flex-1 text-accent" label="Recent usage" />}
    </div>
  );
}

function RunRow({ run, now }: { run: Run; now: number }) {
  const started = run.startedAt ?? run.createdAt;
  const kind = runCompute(run);
  const where = kind === "kaggle-gpu" ? acceleratorLabel(typeof run.handle?.accelerator === "string" ? run.handle.accelerator : null) : kind === "kaggle-cpu" ? "Kaggle CPU" : "This PC";
  const status = RUN_STATUS_TEXT[run.status] ?? run.status;
  const kt = kaggleTiming(run, now);
  const queued = kt?.waiting && kt.queueMs != null ? ` ${shortDuration(kt.queueMs)}` : "";
  const flaky = kt && kt.failures > 0 ? ` · ${kt.failures} failed check${kt.failures === 1 ? "" : "s"}` : "";
  return (
    <li>
      <button
        type="button"
        onClick={() => openRunAnywhere(run)}
        className="group flex w-full items-start gap-2 rounded-lg px-2 py-1.5 text-left hover:bg-surface-2"
        title={`${status}: ${run.command}`}
      >
        {kind === "kaggle-gpu" ? <Zap className="mt-0.5 size-3.5 shrink-0 text-accent" aria-label="Kaggle GPU" /> : <BackendIcon backend={run.backend} className="mt-0.5 text-fg-subtle" />}
        <span className="min-w-0 flex-1 space-y-0.5">
          <span className="flex items-baseline gap-2">
            <span className="min-w-0 flex-1 truncate text-xs text-fg">{runName(run)}</span>
            <span className="tabular shrink-0 text-xs text-fg-muted" aria-label="Elapsed">{formatClock(now - started)}</span>
          </span>
          <span className={clsx("block truncate text-[10px]", run.status === "waiting_user" ? "text-warn" : "text-fg-subtle")}>{status}{queued} · {where}{flaky}</span>
          {run.status === "running" && <LiveMeter run={run} />}
        </span>
      </button>
    </li>
  );
}

// ---------- this PC (only while a local run is active) ----------

function GpuBlock({ gpu, history }: { gpu: GpuSample; history: (number | null)[] }) {
  const memPct = gpu.memUsedMb != null && gpu.memTotalMb ? (gpu.memUsedMb / gpu.memTotalMb) * 100 : null;
  return (
    <div className="space-y-2 rounded-lg bg-surface-2/60 p-2.5">
      <div className="truncate text-[11px] font-medium text-fg-muted" title={gpu.name}>{gpu.name || "GPU"}</div>
      <Meter label="GPU" value={fmt(gpu.utilPct, 0, "%")} pct={gpu.utilPct ?? null} history={history} />
      <Meter label="GPU memory" value={gpu.memUsedMb == null ? "–" : `${formatMb(gpu.memUsedMb)} / ${formatMb(gpu.memTotalMb)}`} pct={memPct} />
      {(gpu.powerW != null || gpu.tempC != null) && (
        <div className="tabular flex justify-between text-[10px] text-fg-subtle">
          <span>{gpu.powerW != null ? `${Math.round(gpu.powerW)} W${gpu.powerLimitW ? ` of ${Math.round(gpu.powerLimitW)}` : ""}` : ""}</span>
          <span>{gpu.tempC != null ? `${Math.round(gpu.tempC)} °C` : ""}</span>
        </div>
      )}
    </div>
  );
}

function ThisPcSection({ useGpu }: { useGpu: boolean }) {
  const compute = useLive((s) => s.compute);
  const error = useLive((s) => s.computeError);
  const history = useLive((s) => s.history);
  const cpuHist = useMemo(() => history.map((h) => h.cpu), [history]);
  const ramHist = useMemo(() => history.map((h) => h.ram), [history]);
  const ramPct = compute && compute.ramTotalMb > 0 ? (compute.ramUsedMb / compute.ramTotalMb) * 100 : null;
  return (
    <Section title="This PC" icon={<Cpu className="size-3.5" />}>
      {!compute ? (
        error ? <ErrorNote error={error} /> : <div className="space-y-2"><Skeleton className="h-3 w-2/3" /><Skeleton className="h-1.5" /></div>
      ) : (
        <div className="space-y-3">
          <Meter label="CPU" value={fmt(compute.cpuPct, 0, "%")} pct={compute.cpuPct} history={cpuHist} />
          <Meter
            label="Memory"
            value={ramPct == null ? "–" : `${ramPct.toFixed(0)}%`}
            detail={compute.ramTotalMb > 0 ? `${formatMb(compute.ramUsedMb)} of ${formatMb(compute.ramTotalMb)}` : undefined}
            pct={ramPct}
            history={ramHist}
            sparkClass="text-fg-subtle"
          />
          {useGpu && compute.gpus.map((g, i) => <GpuBlock key={`${g.name}-${i}`} gpu={g} history={history.map((h) => h.gpus[i] ?? null)} />)}
        </div>
      )}
    </Section>
  );
}

// ---------- kaggle quota (only when a Kaggle GPU is actually used) ----------

function QuotaSection() {
  const k = useLive((s) => s.overview?.kaggle);
  const q = useQuotaRefresh(refreshOverview);
  const use = useKaggleUse();
  if (!k || !use.gpu) return null;
  return (
    <Section title="Kaggle GPU" icon={<Gauge className="size-3.5" />}>
      <KaggleQuotaBar quota={k.quota} fallbackUsedS={k.gpuSecondsWeek} onRefresh={k.configured ? () => void q.refresh() : undefined} busy={q.busy} />
      <ErrorNote error={q.error} />
    </Section>
  );
}

// ---------- notices ----------

function NoticeIcon({ n }: { n: Notice }) {
  const tone = noticeSummary(n).tone;
  if (n.kind === "attention") return <AlertTriangle className="size-3.5 text-warn" />;
  if (n.kind === "recovered") return <RotateCcw className="size-3.5 text-good" />;
  if (n.kind === "shell_done") return <SquareTerminal className="size-3.5 text-fg-muted" />;
  if (n.kind === "terminal") return tone === "bad" ? <XCircle className="size-3.5 text-danger" /> : <CheckCircle2 className={clsx("size-3.5", tone === "good" ? "text-good" : "text-fg-subtle")} />;
  return <Bell className="size-3.5 text-fg-subtle" />;
}

function NoticesSection() {
  const items = useLive((s) => s.notices);
  const error = useLive((s) => s.noticesError);
  const now = useNow(true, 60_000);
  const list = (items ?? []).slice(0, 12);
  return (
    <Section title="Recent notices" icon={<Bell className="size-3.5" />}>
      {error && <ErrorNote error={error} />}
      {!items && !error && <div className="space-y-2"><Skeleton className="h-3" /><Skeleton className="h-3 w-3/4" /></div>}
      {items?.length === 0 && <p className="text-[11px] text-fg-subtle">Nothing yet. Finished runs are reported to their chat and listed here.</p>}
      {list.length > 0 && (
        <ul className="-mx-2 space-y-0.5">
          {list.map((n) => {
            const v = noticeSummary(n);
            return (
              <li key={n.id}>
                <button
                  type="button"
                  onClick={() => void openChatAnywhere(n.chatId)}
                  className="flex w-full items-start gap-2 rounded-lg px-2 py-1.5 text-left hover:bg-surface-2"
                  title="Open the chat this notice was sent to"
                >
                  <span className="mt-px"><NoticeIcon n={n} /></span>
                  <span className="min-w-0 flex-1">
                    <span className="flex items-baseline gap-2">
                      <span className="truncate text-xs text-fg">{v.title}</span>
                      <span className="tabular ml-auto shrink-0 text-[10px] text-fg-subtle">{timeAgo(n.createdAt, now)}</span>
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

/** On the Runs page: the open run's CPU / GPU record, with room for the charts. */
function RunResourcesSection({ run, now }: { run: Run; now: number }) {
  const gpu = run.backend === "kaggle" && run.gpu;
  return (
    <Section
      title={gpu ? "This run · GPU" : run.backend === "kaggle" ? "This run · Kaggle CPU" : "This run · This PC"}
      icon={gpu ? <Zap className="size-3.5" /> : <Cpu className="size-3.5" />}
    >
      <p className="-mt-1 mb-2 truncate text-[11px] text-fg-subtle" title={runName(run)}>{runName(run)}</p>
      <ResourcesPanel run={run} now={now} bare />
    </Section>
  );
}

// ---------- rail ----------

// ---------- agents at work ----------

/** Chats whose agent is busy, waiting for approval or parked on a run, across all projects. */
function AgentsSection() {
  const byChat = useLive((s) => s.byChat);
  const chats = useLive((s) => s.chats);
  const projects = useApp((s) => s.projects);
  const items = useMemo(
    () => Object.values(byChat)
      .filter((st) => st.state !== "idle" && st.state !== "error" && chats[st.chatId])
      .sort((a, b) => (a.state === "waiting_approval" ? -1 : b.state === "waiting_approval" ? 1 : b.updatedAt - a.updatedAt)),
    [byChat, chats],
  );
  if (!items.length) return null;
  return (
    <Section title="Agents at work" icon={<Bot className="size-3.5" />} actions={<span className="tabular text-[11px] text-fg-subtle">{items.length}</span>}>
      <ul className="-mx-2 space-y-0.5">
        {items.map((st) => {
          const c = chats[st.chatId];
          const project = projects.find((p) => p.id === c.projectId);
          const auto = !!c.autoresearch || c.permissionMode === "autoresearch";
          return (
            <li key={st.chatId}>
              <button
                type="button"
                onClick={() => openChatAnywhere(c.id)}
                className="flex w-full items-start gap-2 rounded-md px-2 py-1.5 text-left transition-colors hover:bg-surface-2"
              >
                <span className="mt-0.5 shrink-0 text-fg-subtle">
                  {auto ? <FlaskConical className="size-3.5 text-accent" /> : c.agent === "mlintern" ? <GraduationCap className="size-3.5 text-accent" /> : <Bot className="size-3.5" />}
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-xs text-fg">{c.title || "New chat"}</span>
                  <span className="block truncate text-[10px] text-fg-subtle">
                    {project?.name ?? ""}{auto ? " · AutoResearch" : ""}{st.message ? ` · ${st.message}` : ""}
                  </span>
                </span>
                <StatusBadge status={st} variant="icon" />
              </button>
            </li>
          );
        })}
      </ul>
    </Section>
  );
}

/** The agent's plan and sub-agents in the open chat. */
function OpenChatSection() {
  const work = useChats((s) => s.work);
  const view = useApp((s) => s.view);
  if (!work || view !== "chat" || (!work.plan.length && !work.subAgents.length)) return null;
  return (
    <Section title="This chat" icon={<ListChecks className="size-3.5" />}>
      <div className="space-y-2.5">
        {work.plan.length > 0 && <PlanCard items={work.plan} live={work.live} />}
        {work.subAgents.length > 0 && (
          <ul className="space-y-1">
            {work.subAgents.map((a) => (
              <li key={a.id} className="flex items-start gap-2 text-xs">
                <Users className={clsx("mt-px size-3.5 shrink-0", a.running ? "animate-pulse text-accent" : "text-fg-subtle")} />
                <span className="min-w-0 flex-1">
                  <span className="block font-medium capitalize text-fg">{a.agent}{a.running ? " · working" : ""}</span>
                  <span className="line-clamp-2 block text-[11px] text-fg-muted">{a.task}</span>
                </span>
              </li>
            ))}
          </ul>
        )}
      </div>
    </Section>
  );
}

/** Tasks tab of the right panel: the open chat's plan, runs, agents, this PC, quota and notices. */
export function TasksBody() {
  const runsMap = useLive((s) => s.runs);
  const runs = useMemo(() => Object.values(runsMap).sort((a, b) => b.createdAt - a.createdAt), [runsMap]);
  const now = useNow(runs.length > 0);
  const localRuns = runs.filter((r) => r.backend === "local");
  const onDashboard = useApp((s) => s.view === "dashboard");
  const railRun = useApp((s) => (s.view === "runs" ? s.railRun : null));
  return (
    <div className="min-h-0 flex-1 divide-y divide-border/70 overflow-y-auto overflow-x-hidden pb-6">
      <OpenChatSection />
      {railRun && railRun.backend !== "colab" && <RunResourcesSection run={railRun} now={now} />}
      <Section
        title="Running now"
        icon={<Activity className="size-3.5" />}
        actions={runs.length ? <span className="tabular text-[11px] text-fg-subtle">{runs.length}</span> : undefined}
      >
        {runs.length === 0 ? (
          <p className="text-[11px] text-fg-subtle">Nothing is running.</p>
        ) : (
          <ul className="-mx-2 space-y-0.5">{runs.map((r) => <RunRow key={r.id} run={r} now={now} />)}</ul>
        )}
      </Section>
      <AgentsSection />
      {localRuns.length > 0 && <ThisPcSection useGpu={localRuns.some((r) => r.gpu)} />}
      {!onDashboard && <QuotaSection />}
      {!onDashboard && <NoticesSection />}
    </div>
  );
}
