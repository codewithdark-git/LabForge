// Global dashboard: every project at a glance, the compute actually in use (Kaggle GPU quota and
// GPU activity, this PC only when it runs things) and recent activity across all chats.
import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import clsx from "clsx";
import {
  AlertTriangle, Bell, CheckCircle2, Cloud, FlaskConical, FolderPlus, KeyRound, LineChart, MessagesSquare, Monitor, RotateCcw,
  SquareTerminal, XCircle, Zap,
} from "lucide-react";
import { api, errText, events, type Notice, type Provider, type Run, type RunUsage } from "../lib/api";
import { useApp } from "../lib/store";
import {
  isTerminalRun, noticeSummary, openChatAnywhere, refreshChatDir, refreshNotices, refreshOverview, runCompute, runName, useKaggleUse,
  useLive,
} from "../lib/status";
import {
  Button, EmptyState, ErrorNote, Panel, ProgressBar, SectionHeader, Skeleton, Stat, formatHours, formatMb, timeAgo, useNow,
} from "../components/ui";
import ProjectCard, { type ProjectCardData } from "../components/ProjectCard";
import GpuActivity, { KaggleQuotaBar, LiveGpuRuns, useQuotaRefresh } from "../components/GpuActivity";
import { providerUsable } from "../components/setup/common";

const LOOP: { icon: typeof MessagesSquare; title: string; text: string }[] = [
  { icon: MessagesSquare, title: "Ask a question", text: "Describe what you want to find out. The agent reads papers and your code." },
  { icon: FlaskConical, title: "It runs experiments", text: "On this PC or on a free Kaggle GPU, from a snapshot of your folder." },
  { icon: LineChart, title: "It reports back", text: "When a run ends, the chat gets a short report with the numbers." },
];

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

// ---------- runs (all projects) ----------

function useAllRuns() {
  const [runs, setRuns] = useState<Run[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(async () => {
    try {
      const list = await api.listRuns();
      setRuns(list.slice().sort((a, b) => b.createdAt - a.createdAt));
      setError(null);
    } catch (e) {
      setError(`Could not load runs: ${errText(e)}`);
      setRuns((r) => r ?? []);
    }
  }, []);
  useEffect(() => {
    void load();
    const un = events.onRunUpdate((run) => {
      setRuns((prev) => {
        if (!prev) return prev;
        const i = prev.findIndex((x) => x.id === run.id);
        if (i < 0) return [run, ...prev];
        const next = prev.slice();
        next[i] = run;
        return next;
      });
    });
    const t = window.setInterval(() => void load(), 30_000);
    return () => { window.clearInterval(t); un.then((f) => f()).catch(() => { /* gone */ }); };
  }, [load]);
  return { runs, error };
}

// ---------- pieces ----------

function NoticeIcon({ n }: { n: Notice }) {
  const tone = noticeSummary(n).tone;
  if (n.kind === "attention") return <AlertTriangle className="size-3.5 text-warn" />;
  if (n.kind === "recovered") return <RotateCcw className="size-3.5 text-good" />;
  if (n.kind === "shell_done") return <SquareTerminal className="size-3.5 text-fg-muted" />;
  if (n.kind === "terminal") return tone === "bad" ? <XCircle className="size-3.5 text-danger" /> : <CheckCircle2 className={clsx("size-3.5", tone === "good" ? "text-good" : "text-fg-subtle")} />;
  return <Bell className="size-3.5 text-fg-subtle" />;
}

function ActivityFeed({ projectName }: { projectName: (chatId: string) => string | null }) {
  const notices = useLive((s) => s.notices);
  const error = useLive((s) => s.noticesError);
  const chats = useLive((s) => s.chats);
  const now = useNow(true, 60_000);
  const items = (notices ?? []).slice(0, 8);
  return (
    <>
    <SectionHeader title="Recent activity" description="Run results and alerts, newest first." />
    <Panel className="p-3">
      {error && <ErrorNote error={error} />}
      {!notices && !error && <div className="space-y-2.5"><Skeleton className="h-3.5" /><Skeleton className="h-3.5 w-3/4" /><Skeleton className="h-3.5 w-2/3" /></div>}
      {notices && items.length === 0 && (
        <p className="p-1 text-xs text-fg-muted">Nothing yet. When a run finishes, the chat that launched it gets a report and it is listed here.</p>
      )}
      {items.length > 0 && (
        <ul className="-mx-2 space-y-0.5">
          {items.map((n) => {
            const v = noticeSummary(n);
            const where = [projectName(n.chatId), chats[n.chatId]?.title?.trim()].filter(Boolean).join(" · ");
            return (
              <li key={n.id}>
                <button
                  type="button"
                  onClick={() => void openChatAnywhere(n.chatId)}
                  className="flex w-full items-start gap-2.5 rounded-md px-2 py-1.5 text-left hover:bg-surface-2"
                  title="Open the chat this was reported to"
                >
                  <span className="mt-0.5"><NoticeIcon n={n} /></span>
                  <span className="min-w-0 flex-1">
                    <span className="flex items-baseline gap-2">
                      <span className="truncate text-xs font-medium text-fg">{v.title}</span>
                      <span className="tabular ml-auto shrink-0 text-[10px] text-fg-subtle">{timeAgo(n.createdAt, now)}</span>
                    </span>
                    {(v.detail || where) && <span className="block truncate text-[11px] text-fg-muted">{[v.detail, where].filter(Boolean).join(" — ")}</span>}
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </Panel>
    </>
  );
}

function BarList({ rows }: { rows: { id: string; label: string; s: number }[] }) {
  const max = Math.max(1, ...rows.map((r) => r.s));
  return (
    <ul className="space-y-2">
      {rows.map((r) => (
        <li key={r.id} className="grid grid-cols-[minmax(0,9rem)_1fr_auto] items-center gap-3 text-xs">
          <span className="truncate text-fg-muted" title={r.label}>{r.label}</span>
          <ProgressBar value={r.s} max={max} tone="accent" label={`${r.label} GPU time`} />
          <span className="tabular w-14 text-right text-fg">{formatHours(r.s)}</span>
        </li>
      ))}
    </ul>
  );
}

function CardTitle({ icon, title, sub, right }: { icon: ReactNode; title: string; sub?: ReactNode; right?: ReactNode }) {
  return (
    <div className="mb-4 flex items-start gap-2.5">
      <span className="mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-lg bg-surface-2 text-fg-muted">{icon}</span>
      <div className="min-w-0 flex-1">
        <h3 className="text-sm font-semibold text-fg">{title}</h3>
        {sub && <p className="text-xs text-fg-muted">{sub}</p>}
      </div>
      {right}
    </div>
  );
}

function KaggleCard({
  names, projectNames, liveGpu, now,
}: { names: Record<string, string>; projectNames: Record<string, string>; liveGpu: Run[]; now: number }) {
  const k = useLive((s) => s.overview?.kaggle);
  const byProject = useLive((s) => s.overview?.byProject);
  const openSettings = useApp((s) => s.openSettings);
  const q = useQuotaRefresh(refreshOverview);
  const use = useKaggleUse();
  if (!k || !use.used) return null;
  const gpuRows = (byProject ?? []).filter((p) => p.kaggleGpuSecondsWeek > 0)
    .sort((a, b) => b.kaggleGpuSecondsWeek - a.kaggleGpuSecondsWeek)
    .map((p) => ({ id: p.projectId, label: p.name, s: p.kaggleGpuSecondsWeek }));
  return (
    <Panel className="p-4">
      <CardTitle
        icon={<Zap className="size-4" />}
        title="Kaggle"
        sub={k.activeRuns ? `${plural(k.activeRuns, "run")} on Kaggle right now` : use.gpu ? "Free cloud GPUs, about 30 hours a week" : "Cloud CPU sessions"}
      />
      {!k.configured && (
        <div className="mb-4 flex items-center gap-3 rounded-lg bg-warn/10 px-3 py-2 text-xs text-fg">
          <span className="flex-1">Kaggle is not connected, so new Kaggle runs cannot start. Past usage is still shown.</span>
          <Button size="sm" onClick={() => openSettings("compute")}>Connect</Button>
        </div>
      )}
      <div className="space-y-5">
        {liveGpu.length > 0 && (
          <div>
            <div className="mb-2 text-[11px] font-medium text-fg-subtle">Running on a Kaggle GPU now</div>
            <LiveGpuRuns runs={liveGpu} now={now} />
          </div>
        )}
        {use.gpu && (
          <div>
            <KaggleQuotaBar quota={k.quota} fallbackUsedS={k.gpuSecondsWeek} onRefresh={k.configured ? () => void q.refresh() : undefined} busy={q.busy} />
            <ErrorNote error={q.error} />
          </div>
        )}
        {(k.cpuSecondsWeek > 0 || !use.gpu) && (
          <div className="flex gap-6">
            <Stat
              label="Kaggle CPU this week"
              value={formatHours(k.cpuSecondsWeek)}
              hint={use.gpu ? "CPU-only Kaggle sessions do not count against the GPU quota." : "Sessions without a GPU. They do not use the weekly GPU quota."}
            />
          </div>
        )}
        {use.gpu && gpuRows.length > 0 && (
          <div>
            <div className="mb-2 text-[11px] font-medium text-fg-subtle">GPU time this week by project</div>
            <BarList rows={gpuRows} />
          </div>
        )}
        {use.gpu && (
          <div>
            <div className="mb-2 text-[11px] font-medium text-fg-subtle">Recent GPU runs</div>
            <GpuActivity runs={k.recent} names={names} projects={projectNames} />
          </div>
        )}
      </div>
    </Panel>
  );
}

function LocalCard({ names, projectNames }: { names: Record<string, string>; projectNames: Record<string, string> }) {
  const l = useLive((s) => s.overview?.local);
  if (!l) return null;
  const recent: RunUsage[] = l.recent.slice(0, 5);
  return (
    <Panel className="p-4">
      <CardTitle
        icon={<Monitor className="size-4" />}
        title="This PC"
        sub={l.activeRuns
          ? `${plural(l.activeRuns, "run")} running here now`
          : l.secondsWeek > 0 ? `${formatHours(l.secondsWeek)} of runs this week` : undefined}
      />
      {recent.length === 0 ? (
        <p className="text-xs text-fg-muted">
          {l.activeRuns
            ? "The first local run is still going; its CPU and memory use appear here when it ends."
            : "No finished local runs yet."}
        </p>
      ) : (
        <>
        <div className="mb-2 text-[11px] font-medium text-fg-subtle">Recent runs</div>
        <table className="tabular w-full text-xs">
          <thead>
            <tr className="text-left text-[11px] text-fg-subtle">
              <th className="pb-1.5 pr-3 font-normal">Run</th>
              <th className="pb-1.5 pr-3 text-right font-normal">Time</th>
              <th className="pb-1.5 pr-3 text-right font-normal">Avg CPU</th>
              <th className="pb-1.5 text-right font-normal">Peak memory</th>
            </tr>
          </thead>
          <tbody>
            {recent.map((r) => (
              <tr key={r.runId} className="border-t border-border/70">
                <td className="max-w-[14rem] py-1.5 pr-3">
                  <span className="block truncate text-fg">{names[r.runId] ?? "Run"}</span>
                  <span className="block truncate text-[10px] text-fg-subtle">{projectNames[r.projectId] ?? "Project"}{r.endedAt ? ` · ${timeAgo(r.endedAt)}` : ""}</span>
                </td>
                <td className="py-1.5 pr-3 text-right text-fg-muted">{r.durationS != null ? formatHours(r.durationS) : "n/a"}</td>
                <td className="py-1.5 pr-3 text-right text-fg">{r.summary.avgCpuPct != null ? `${Math.round(r.summary.avgCpuPct)}%` : "n/a"}</td>
                <td className="py-1.5 text-right text-fg-muted">{formatMb(r.summary.peakRamMb)}</td>
              </tr>
            ))}
          </tbody>
        </table>
        </>
      )}
    </Panel>
  );
}

function ProviderBanner() {
  const openSettings = useApp((s) => s.openSettings);
  const [providers, setProviders] = useState<Provider[] | null>(null);
  useEffect(() => { api.listProviders().then(setProviders).catch(() => setProviders(null)); }, []);
  if (!providers || providers.some(providerUsable)) return null;
  return (
    <div className="flex flex-wrap items-center gap-3 rounded-xl border border-warn/30 bg-warn/8 px-4 py-3">
      <KeyRound className="size-4 shrink-0 text-warn" />
      <div className="min-w-0 flex-1">
        <div className="text-sm font-medium text-fg">Add an AI model to start chatting</div>
        <div className="text-xs text-fg-muted">The agent needs an LLM provider. NVIDIA NIM has a free tier that works well.</div>
      </div>
      <Button variant="primary" size="sm" onClick={() => openSettings("providers")}>Add a provider</Button>
    </div>
  );
}

// ---------- page ----------

export default function Dashboard({ onNewProject }: { onNewProject: () => void }) {
  const projects = useApp((s) => s.projects);
  const selectProject = useApp((s) => s.selectProject);
  const openChat = useApp((s) => s.openChat);
  const live = useLive((s) => s.runs);
  const byChat = useLive((s) => s.byChat);
  const unseen = useLive((s) => s.unseen);
  const chats = useLive((s) => s.chats);
  const overview = useLive((s) => s.overview);
  const overviewError = useLive((s) => s.overviewError);
  const { runs, error: runsError } = useAllRuns();

  useEffect(() => {
    void refreshOverview();
    void refreshNotices();
    void refreshChatDir();
  }, []);

  const activeRuns = useMemo(() => Object.values(live).sort((a, b) => b.createdAt - a.createdAt), [live]);
  const now = useNow(activeRuns.length > 0);
  const kaggleUse = useKaggleUse();
  const liveGpu = useMemo(() => activeRuns.filter((r) => runCompute(r) === "kaggle-gpu"), [activeRuns]);
  const openCard = useCallback((d: ProjectCardData) => {
    selectProject(d.project.id);
    if (d.attentionChatId) openChat(d.attentionChatId);
  }, [selectProject, openChat]);

  const cards: ProjectCardData[] = useMemo(() => projects.map((project) => {
    const pChats = Object.values(chats).filter((c) => c.projectId === project.id).sort((a, b) => b.updatedAt - a.updatedAt);
    const waiting = pChats.find((c) => byChat[c.id]?.state === "waiting_approval");
    const pRuns = (runs ?? []).filter((r) => r.projectId === project.id);
    const latestRun = pRuns.find((r) => isTerminalRun(r.status));
    const lastActivity = Math.max(
      0,
      ...pChats.map((c) => c.updatedAt),
      ...pRuns.slice(0, 1).map((r) => r.endedAt ?? r.startedAt ?? r.createdAt),
    ) || null;
    return {
      project,
      usage: overview?.byProject.find((u) => u.projectId === project.id),
      activeRuns: activeRuns.filter((r) => r.projectId === project.id),
      latestRun,
      lastActivity,
      needsApproval: pChats.filter((c) => byChat[c.id]?.state === "waiting_approval").length,
      unseen: pChats.filter((c) => unseen[c.id]).length,
      attentionChatId: waiting?.id ?? pChats.find((c) => unseen[c.id])?.id ?? null,
    };
  }).sort((a, b) => (b.needsApproval - a.needsApproval) || (b.activeRuns.length - a.activeRuns.length) || ((b.lastActivity ?? 0) - (a.lastActivity ?? 0))),
  [projects, chats, runs, overview, activeRuns, byChat, unseen]);

  const names = useMemo(() => Object.fromEntries((runs ?? []).map((r) => [r.id, runName(r)])), [runs]);
  const projectNames = useMemo(() => Object.fromEntries(projects.map((p) => [p.id, p.name])), [projects]);
  const projectOfChat = useCallback((chatId: string) => {
    const pid = chats[chatId]?.projectId;
    return pid ? projectNames[pid] ?? null : null;
  }, [chats, projectNames]);

  // ----- no projects yet -----
  if (!projects.length) {
    return (
      <div className="flex-1 overflow-y-auto">
        <div className="mx-auto max-w-3xl space-y-6 px-8 py-12">
          <ProviderBanner />
          <Panel className="px-6">
            <EmptyState
              icon={<FolderPlus className="size-5" />}
              title="Add your first project"
              action={<Button variant="primary" onClick={onNewProject}><FolderPlus className="size-4" /> Add a project folder</Button>}
            >
              A project is a folder with your code and a command that runs it, such as <code className="font-mono text-fg">python train.py</code>.
              The agent works inside that folder, and every experiment runs from a snapshot of it.
            </EmptyState>
          </Panel>
          <ol className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            {LOOP.map((s, i) => (
              <li key={s.title} className="rounded-xl bg-surface-2/60 p-4">
                <div className="mb-2 flex items-center gap-2 text-fg-subtle">
                  <span className="tabular flex size-5 items-center justify-center rounded-full bg-accent/12 text-[11px] font-semibold text-accent">{i + 1}</span>
                  <s.icon className="size-4" />
                </div>
                <div className="text-sm font-medium text-fg">{s.title}</div>
                <div className="mt-0.5 text-xs text-fg-muted">{s.text}</div>
              </li>
            ))}
          </ol>
        </div>
      </div>
    );
  }

  // ----- summary line -----
  const k = overview?.kaggle;
  const parts = [
    plural(projects.length, "project"),
    activeRuns.length ? `${plural(activeRuns.length, "run")} active` : "no runs active",
  ];
  if (k && kaggleUse.gpu) {
    const used = k.quota?.usedS ?? k.gpuSecondsWeek;
    const total = k.quota?.totalS;
    parts.push(`Kaggle GPU ${(used / 3600).toFixed(1)}${total ? ` of ${(total / 3600).toFixed(0)}` : ""} h used this week`);
  }
  const hasCompute = kaggleUse.used || !!overview?.local;

  return (
    <div className="flex-1 overflow-y-auto">
      <div className="mx-auto max-w-6xl space-y-8 px-8 py-8">
        <header className="flex flex-wrap items-end justify-between gap-4">
          <div className="min-w-0">
            <h1 className="text-xl font-semibold tracking-tight text-fg">Dashboard</h1>
            <p className="tabular mt-1 text-sm text-fg-muted">{parts.join(" · ")}</p>
          </div>
          <Button onClick={onNewProject}><FolderPlus className="size-4" /> Add project</Button>
        </header>

        <ProviderBanner />

        <section aria-label="Projects">
          <SectionHeader title="Projects" description="Open a project to chat with the agent and follow its runs." />
          <div className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3">
            {cards.map((d) => <ProjectCard key={d.project.id} d={d} now={now} onOpen={() => openCard(d)} />)}
          </div>
          <ErrorNote error={runsError} />
        </section>

        <div className="grid grid-cols-1 gap-6 xl:grid-cols-[minmax(0,1fr)_minmax(0,22rem)]">
          <section aria-label="Compute" className="min-w-0 space-y-4">
            <SectionHeader title="Compute" description="Only the compute your projects actually use." />
            {overviewError && !overview && <ErrorNote error={overviewError} />}
            {!overview && !overviewError && <Panel className="space-y-3 p-4"><Skeleton className="h-4 w-1/3" /><Skeleton className="h-2" /><Skeleton className="h-3 w-2/3" /></Panel>}
            {overview && !hasCompute && (
              <Panel className="px-4">
                <EmptyState compact icon={<Cloud className="size-4" />} title="No compute used yet">
                  Runs show up here once a project starts one, with CPU time for this PC or GPU hours for Kaggle.
                </EmptyState>
              </Panel>
            )}
            <KaggleCard names={names} projectNames={projectNames} liveGpu={liveGpu} now={now} />
            <LocalCard names={names} projectNames={projectNames} />
          </section>
          <section aria-label="Recent activity" className="min-w-0">
            <ActivityFeed projectName={projectOfChat} />
          </section>
        </div>
      </div>
    </div>
  );
}
