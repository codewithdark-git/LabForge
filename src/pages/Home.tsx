// Home dashboard: start a research chat, what is ready (with one-click fixes), recent chats
// with their live status, and recent runs. Without a project it explains the loop instead.
import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import clsx from "clsx";
import {
  ChevronRight, Cpu, FilePen, FlaskConical, FolderPlus, KeyRound, LineChart, MessageSquarePlus, MessagesSquare, RefreshCw, Server,
} from "lucide-react";
import { api, errText, events, type Chat, type KaggleStatus, type Provider, type Run, type SystemReport } from "../lib/api";
import { useApp, type SettingsTab } from "../lib/store";
import { useLive } from "../lib/status";
import { Button, ErrorNote, Skeleton, formatTime, useNow } from "../components/ui";
import StatusBadge from "../components/StatusBadge";
import { StatusIcon, providerUsable, systemReportCache, type CheckState } from "../components/setup/common";
import { QuotaMeter, useKaggleQuota } from "../components/setup/ComputeSetup";
import { BackendIcon, RunStatusPill, keyMetrics, runElapsed, runTitle } from "./Runs";
import { GOOGLE_ENABLED } from "../lib/features";

const LOOP: { icon: typeof MessagesSquare; title: string; text: string }[] = [
  { icon: MessagesSquare, title: "Ask a research question", text: "The agent searches arXiv and reads your code." },
  { icon: FilePen, title: "It edits code", text: "Changes stay inside the project folder; risky tools ask first." },
  { icon: FlaskConical, title: "It launches runs", text: GOOGLE_ENABLED ? "Snapshots run on this PC, Kaggle or Colab." : "Snapshots run on this PC or on Kaggle." },
  { icon: LineChart, title: "It reports back", text: "When a run ends, the chat gets a report from its ::lf:: metrics." },
];

// ---------- readiness ----------

interface Check {
  id: string;
  icon: ReactNode;
  label: string;
  state: CheckState | "optional";
  detail: ReactNode;
  fix?: { label: string; run: () => void | Promise<void> };
}

function CheckLine({ c, busy }: { c: Check; busy: boolean }) {
  return (
    <li className="flex items-center gap-3 px-4 py-2.5">
      {c.state === "optional"
        ? <span className="flex size-4 shrink-0 items-center justify-center" aria-label="Optional"><span className="size-2 rounded-full border border-fg-subtle" /></span>
        : <StatusIcon state={c.state} />}
      <span className="flex w-24 shrink-0 items-center gap-1.5 text-sm text-fg">{c.label}</span>
      <span className="min-w-0 flex-1 truncate text-xs text-fg-muted">{c.detail}</span>
      {c.fix && (
        <Button size="sm" variant={c.state === "bad" ? "primary" : "secondary"} loading={busy} onClick={() => void c.fix!.run()}>
          {c.fix.label}
        </Button>
      )}
    </li>
  );
}

function useReadiness() {
  const [providers, setProviders] = useState<Provider[] | null>(null);
  const [defaultId, setDefaultId] = useState("");
  const [kaggle, setKaggle] = useState<KaggleStatus | null>(null);
  const [sys, setSys] = useState<SystemReport | null>(null);
  const [errors, setErrors] = useState<string[]>([]);
  const [loading, setLoading] = useState(true);

  const load = useCallback(async (force = false) => {
    setLoading(true);
    const [p, s, k, sy] = await Promise.allSettled([api.listProviders(), api.getSettings(), api.kaggleStatus(), systemReportCache.get(force)]);
    const errs: string[] = [];
    if (p.status === "fulfilled") setProviders(p.value); else errs.push(`Providers: ${errText(p.reason)}`);
    if (s.status === "fulfilled") { const d = s.value["builtin.providerId"]; setDefaultId(typeof d === "string" ? d : ""); }
    if (k.status === "fulfilled") setKaggle(k.value); else errs.push(`Kaggle: ${errText(k.reason)}`);
    if (sy.status === "fulfilled") setSys(sy.value); else errs.push(`System check: ${errText(sy.reason)}`);
    setErrors(errs);
    setLoading(false);
  }, []);
  useEffect(() => { void load(); }, [load]);

  const usable = (providers ?? []).filter(providerUsable);
  // Mirrors the backend default: the saved provider when usable, else the first usable one.
  const chatProvider = usable.find((p) => p.id === defaultId) ?? usable[0] ?? null;
  return { providers, kaggle, setKaggle, sys, errors, loading, load, usable, chatProvider };
}

function Readiness({ r }: { r: ReturnType<typeof useReadiness> }) {
  const openSettings = useApp((s) => s.openSettings);
  const [busy, setBusy] = useState<string | null>(null);
  const [fixError, setFixError] = useState<string | null>(null);
  const quota = useKaggleQuota(!!r.kaggle?.configured && !!r.kaggle.cliInstalled);
  const go = (tab: SettingsTab) => () => openSettings(tab);

  const installKaggle = async () => {
    setBusy("kaggle");
    setFixError(null);
    try {
      await api.installPythonPackage("kaggle");
      systemReportCache.clear();
      const k = await api.kaggleStatus();
      r.setKaggle(k);
      if (!k.cliInstalled) setFixError("pip finished, but the kaggle command is still not found. Restart LabForge so it picks up the new Scripts folder.");
    } catch (e) {
      setFixError(`Could not install the Kaggle CLI: ${errText(e)}. Check that Python works (Settings → General → System check).`);
    } finally {
      setBusy(null);
    }
  };

  const checks: Check[] = [];
  const { providers, usable, chatProvider, sys, kaggle } = r;

  // LLM provider
  if (!providers) {
    checks.push({ id: "llm", icon: <KeyRound className="size-4" />, label: "LLM provider", state: "loading", detail: "Checking…" });
  } else if (!usable.length) {
    const missingKey = providers.find((p) => p.enabled && !providerUsable(p));
    checks.push({
      id: "llm", icon: <KeyRound className="size-4" />, label: "LLM provider", state: "bad",
      detail: missingKey ? `${missingKey.name} has no API key yet.` : "None yet. NVIDIA NIM has a free tier that works well.",
      fix: { label: missingKey ? "Add key" : "Add provider", run: go("providers") },
    });
  } else if (chatProvider && !(chatProvider.defaultModel || chatProvider.models[0])) {
    checks.push({
      id: "llm", icon: <KeyRound className="size-4" />, label: "LLM provider", state: "warn",
      detail: `${chatProvider.name} has no default model.`, fix: { label: "Pick model", run: go("providers") },
    });
  } else {
    checks.push({
      id: "llm", icon: <KeyRound className="size-4" />, label: "LLM provider", state: "ok",
      detail: <>{chatProvider?.name} <span className="font-mono text-fg-subtle">{chatProvider?.defaultModel ?? chatProvider?.models[0]}</span></>,
    });
  }

  // Python
  if (!sys) {
    checks.push({ id: "py", icon: <Cpu className="size-4" />, label: "Python", state: r.loading ? "loading" : "warn", detail: r.loading ? "Checking…" : "Could not check Python.", fix: r.loading ? undefined : { label: "Open check", run: go("general") } });
  } else if (!sys.python.found) {
    checks.push({
      id: "py", icon: <Cpu className="size-4" />, label: "Python", state: "bad",
      detail: "Not found. Local runs need Python 3; install it or point LabForge at a python.exe.",
      fix: { label: "Set interpreter", run: go("general") },
    });
  } else {
    const torch = sys.python.torch
      ? `PyTorch ${sys.python.torch}${sys.python.torchCuda ? " with CUDA" : sys.gpus.some((g) => g.cuda) ? " (CPU build)" : ""}`
      : "PyTorch not installed";
    const cudaMismatch = !!sys.python.torch && sys.python.torchCuda === false && sys.gpus.some((g) => g.cuda);
    checks.push({
      id: "py", icon: <Cpu className="size-4" />, label: "Python", state: cudaMismatch ? "warn" : "ok",
      detail: `Python ${sys.python.version ?? ""}, ${torch}`.replace(/\s+,/, ","),
      fix: cudaMismatch ? { label: "How to fix", run: go("general") } : undefined,
    });
  }

  // Kaggle (optional)
  if (!kaggle) {
    checks.push({ id: "kaggle", icon: <Server className="size-4" />, label: "Kaggle", state: r.loading ? "loading" : "optional", detail: r.loading ? "Checking…" : "Status unknown." });
  } else if (!kaggle.configured) {
    checks.push({
      id: "kaggle", icon: <Server className="size-4" />, label: "Kaggle", state: "optional",
      detail: "Optional: free T4/P100 GPUs, about 30 h a week.", fix: { label: "Connect", run: go("compute") },
    });
  } else if (!kaggle.cliInstalled) {
    checks.push({
      id: "kaggle", icon: <Server className="size-4" />, label: "Kaggle", state: "warn",
      detail: `Connected as ${kaggle.username ?? "your account"}, but the kaggle CLI is missing.`,
      fix: { label: "Install CLI", run: installKaggle },
    });
  } else {
    checks.push({
      id: "kaggle", icon: <Server className="size-4" />, label: "Kaggle", state: "ok",
      detail: quota.quota ? <QuotaMeter quota={quota.quota} compact className="inline-flex" /> : `Connected as ${kaggle.username ?? "your account"}`,
    });
  }

  return (
    <ListCard
      title="Readiness"
      action={
        <Button size="sm" variant="ghost" onClick={() => void r.load(true)} loading={r.loading} aria-label="Check again">
          {!r.loading && <RefreshCw className="size-3.5" />} Check again
        </Button>
      }
    >
      <ul className="divide-y divide-border">
        {checks.map((c) => <CheckLine key={c.id} c={c} busy={busy === c.id} />)}
      </ul>
      {(fixError || r.errors.length > 0) && (
        <div className="space-y-2 border-t border-border p-3">
          <ErrorNote error={fixError} />
          {r.errors.length > 0 && <ErrorNote error={r.errors.join("\n")} />}
        </div>
      )}
    </ListCard>
  );
}

// ---------- recent chats ----------

function ChatRow({ c }: { c: Chat }) {
  const status = useLive((s) => s.byChat[c.id]);
  const unseen = useLive((s) => !!s.unseen[c.id]);
  return (
    <li>
      <button
        type="button"
        onClick={() => useApp.getState().openChat(c.id)}
        className="flex w-full items-center gap-2.5 px-4 py-2 text-left hover:bg-surface-2 focus:outline-none focus-visible:bg-surface-2"
      >
        <span aria-hidden className={clsx("size-1.5 shrink-0 rounded-full", unseen ? "bg-accent" : "bg-transparent")} />
        <span className={clsx("min-w-0 flex-1 truncate text-sm", unseen ? "font-medium text-fg" : "text-fg")}>{c.title || "Untitled chat"}</span>
        {unseen && <span className="sr-only">New report</span>}
        <StatusBadge status={status} />
        <span className="tabular w-16 shrink-0 text-right text-[11px] text-fg-subtle">{formatTime(c.updatedAt)}</span>
      </button>
    </li>
  );
}

// ---------- recent runs ----------

function RunLine({ r, now }: { r: Run; now: number }) {
  const km = keyMetrics(r.metrics, 2);
  return (
    <li>
      <button
        type="button"
        onClick={() => useApp.getState().openRun(r.id)}
        className="flex w-full items-center gap-2.5 px-4 py-2 text-left hover:bg-surface-2 focus:outline-none focus-visible:bg-surface-2"
      >
        <RunStatusPill status={r.status} className="w-[104px] justify-start" />
        <BackendIcon b={r.backend} className="size-3.5 shrink-0 text-fg-subtle" />
        <span className={clsx("min-w-0 flex-1 truncate text-sm text-fg", !r.note?.trim() && "font-mono text-xs")}>{runTitle(r)}</span>
        {km.length > 0 && (
          <span className="tabular hidden shrink-0 gap-2 font-mono text-[11px] text-fg-muted xl:flex">
            {km.map(([k, v]) => <span key={k}>{k} <span className="text-fg">{Number(v.toPrecision(4))}</span></span>)}
          </span>
        )}
        <span className="tabular w-16 shrink-0 text-right text-[11px] text-fg-subtle">{runElapsed(r, now) || formatTime(r.createdAt)}</span>
      </button>
    </li>
  );
}

function ListCard({ title, action, children }: { title: string; action?: ReactNode; children: ReactNode }) {
  return (
    <section className="overflow-hidden rounded-lg border border-border bg-surface">
      <div className="flex h-10 items-center justify-between gap-3 px-4">
        <h2 className="text-sm font-semibold text-fg">{title}</h2>
        {action}
      </div>
      <div className="border-t border-border">{children}</div>
    </section>
  );
}

function RowsSkeleton() {
  return (
    <div className="space-y-3 px-4 py-3" aria-hidden>
      <Skeleton className="h-3.5 w-3/4" /><Skeleton className="h-3.5 w-2/3" /><Skeleton className="h-3.5 w-1/2" />
    </div>
  );
}

// ---------- page ----------

export default function Home({ onNewProject }: { onNewProject: () => void }) {
  const projects = useApp((s) => s.projects);
  const projectId = useApp((s) => s.projectId);
  const project = projects.find((p) => p.id === projectId) ?? null;
  const openSettings = useApp((s) => s.openSettings);
  const r = useReadiness();

  const [chats, setChats] = useState<Chat[] | null>(null);
  const [runs, setRuns] = useState<Run[] | null>(null);
  const [listError, setListError] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);
  const [startError, setStartError] = useState<string | null>(null);

  useEffect(() => {
    if (!projectId) { setChats(null); setRuns(null); return; }
    let alive = true;
    setChats(null);
    setRuns(null);
    Promise.allSettled([api.listChats(projectId), api.listRuns(projectId)]).then(([c, rr]) => {
      if (!alive) return;
      const errs: string[] = [];
      if (c.status === "fulfilled") setChats(c.value.slice().sort((a, b) => b.updatedAt - a.updatedAt)); else { setChats([]); errs.push(`Could not load chats: ${errText(c.reason)}`); }
      if (rr.status === "fulfilled") setRuns(rr.value.slice().sort((a, b) => b.createdAt - a.createdAt)); else { setRuns([]); errs.push(`Could not load runs: ${errText(rr.reason)}`); }
      setListError(errs.join("\n") || null);
    });
    const un = events.onRunUpdate((run) => {
      if (run.projectId !== projectId) return;
      setRuns((prev) => {
        if (!prev) return prev;
        const i = prev.findIndex((x) => x.id === run.id);
        if (i < 0) return [run, ...prev];
        const next = prev.slice();
        next[i] = run;
        return next;
      });
    });
    // A chat that just finished a turn moves to the top with its new title.
    const un2 = events.onChatDone(({ chatId }) => {
      api.listChats(projectId).then((list) => {
        if (alive && list.some((c) => c.id === chatId)) setChats(list.slice().sort((a, b) => b.updatedAt - a.updatedAt));
      }).catch(() => { /* keep the current list */ });
    });
    return () => {
      alive = false;
      un.then((f) => f()).catch(() => { /* already gone */ });
      un2.then((f) => f()).catch(() => { /* already gone */ });
    };
  }, [projectId]);

  const liveRuns = useMemo(() => (runs ?? []).filter((x) => ["submitting", "waiting_user", "queued", "running"].includes(x.status)).length, [runs]);
  const now = useNow(liveRuns > 0);

  const startChat = async () => {
    if (!project) return;
    const p = r.chatProvider;
    if (!p) { openSettings("providers"); return; }
    const model = p.defaultModel ?? p.models[0] ?? "";
    if (!model) { openSettings("providers"); return; }
    setStarting(true);
    setStartError(null);
    try {
      const c = await api.saveChat({ projectId: project.id, agent: "builtin", providerId: p.id, model, permissionMode: "ask" });
      useApp.getState().openChat(c.id);
    } catch (e) {
      setStartError(`Could not start a chat: ${errText(e)}`);
      setStarting(false);
    }
  };

  // ----- no project yet -----
  if (!project) {
    return (
      <div className="flex-1 overflow-y-auto">
        <div className="mx-auto max-w-3xl space-y-6 px-8 py-10">
          <div>
            <h1 className="text-xl font-semibold text-fg">Welcome to LabForge</h1>
            <p className="mt-1 max-w-[62ch] text-sm text-fg-muted">
              A local workspace where a research agent reads papers, changes your code, runs experiments and reports what the metrics say.
            </p>
          </div>
          <ol className="grid grid-cols-1 gap-px overflow-hidden rounded-lg border border-border bg-border sm:grid-cols-2 lg:grid-cols-4">
            {LOOP.map((s, i) => (
              <li key={s.title} className="bg-surface p-3">
                <div className="mb-1.5 flex items-center gap-2 text-fg-subtle">
                  <span className="tabular text-[11px] font-semibold text-accent">{i + 1}</span>
                  <s.icon className="size-4" />
                </div>
                <div className="text-sm font-medium text-fg">{s.title}</div>
                <div className="mt-0.5 text-xs text-fg-muted">{s.text}</div>
              </li>
            ))}
          </ol>
          <div className="flex flex-wrap items-center gap-3 rounded-lg border border-accent/30 bg-accent/5 px-4 py-3">
            <div className="min-w-0 flex-1">
              <div className="text-sm font-medium text-fg">Start with a project folder</div>
              <div className="text-xs text-fg-muted">
                A folder with your code and a run command such as <code className="font-mono text-fg">python train.py</code>. The agent works inside it, and every run snapshots it.
              </div>
            </div>
            <Button variant="primary" onClick={onNewProject}><FolderPlus className="size-4" /> Add a project</Button>
          </div>
          <Readiness r={r} />
        </div>
      </div>
    );
  }

  // ----- dashboard -----
  const recentChats = (chats ?? []).slice(0, 6);
  const recentRuns = (runs ?? []).slice(0, 6);
  const noProvider = !!r.providers && !r.chatProvider;

  return (
    <div className="flex-1 overflow-y-auto">
      <div className="mx-auto max-w-5xl space-y-5 px-8 py-8">
        <div className="flex flex-wrap items-end justify-between gap-4">
          <div className="min-w-0">
            <h1 className="truncate text-xl font-semibold text-fg">{project.name}</h1>
            <p className="mt-0.5 truncate font-mono text-[11px] text-fg-subtle" title={project.path}>{project.path}</p>
          </div>
          <div className="flex items-center gap-2">
            {projects.length > 1 && (
              <Button variant="ghost" size="sm" onClick={onNewProject}><FolderPlus className="size-3.5" /> New project</Button>
            )}
            <Button variant="primary" onClick={() => void startChat()} loading={starting} disabled={!r.providers}>
              <MessageSquarePlus className="size-4" /> {noProvider ? "Add a provider to start" : "Start a research chat"}
            </Button>
          </div>
        </div>
        <ErrorNote error={startError} />

        <div className="grid grid-cols-1 gap-5 lg:grid-cols-[minmax(0,1fr)_minmax(0,22rem)]">
          <div className="min-w-0 space-y-5">
            <ListCard
              title="Recent chats"
              action={chats && chats.length > 0 && (
                <Button size="sm" variant="ghost" onClick={() => useApp.getState().setView("chat")}>All chats <ChevronRight className="size-3.5" /></Button>
              )}
            >
              {!chats ? <RowsSkeleton /> : recentChats.length === 0 ? (
                <div className="px-4 py-6 text-xs text-fg-muted">
                  No chats yet. Start one and describe what you want to find out; for example, "reproduce the baseline and try a cosine learning-rate schedule".
                </div>
              ) : (
                <ul className="divide-y divide-border">{recentChats.map((c) => <ChatRow key={c.id} c={c} />)}</ul>
              )}
            </ListCard>

            <ListCard
              title={liveRuns ? `Recent runs, ${liveRuns} live` : "Recent runs"}
              action={runs && runs.length > 0 && (
                <Button size="sm" variant="ghost" onClick={() => useApp.getState().setView("runs")}>All runs <ChevronRight className="size-3.5" /></Button>
              )}
            >
              {!runs ? <RowsSkeleton /> : recentRuns.length === 0 ? (
                <div className="px-4 py-6 text-xs text-fg-muted">
                  No runs yet. Ask the agent to run a smoke test, or launch one from the Runs page. Runs started from a chat report back to it when they finish.
                </div>
              ) : (
                <ul className="divide-y divide-border">{recentRuns.map((x) => <RunLine key={x.id} r={x} now={now} />)}</ul>
              )}
            </ListCard>
            <ErrorNote error={listError} />
          </div>

          <div className="min-w-0 space-y-5">
            <Readiness r={r} />
            {projects.length > 1 && (
              <ListCard title="Projects">
                <ul className="divide-y divide-border">
                  {projects.map((p) => (
                    <li key={p.id}>
                      <button
                        type="button"
                        onClick={() => useApp.getState().selectProject(p.id)}
                        aria-current={p.id === projectId ? "true" : undefined}
                        className="flex w-full items-center gap-2 px-4 py-2 text-left hover:bg-surface-2 focus:outline-none focus-visible:bg-surface-2"
                      >
                        <span className={clsx("min-w-0 flex-1 truncate text-sm", p.id === projectId ? "font-medium text-fg" : "text-fg-muted")}>{p.name}</span>
                        {p.id === projectId ? <span className="text-[11px] text-fg-subtle">current</span> : <ChevronRight className="size-3.5 text-fg-subtle" />}
                      </button>
                    </li>
                  ))}
                </ul>
              </ListCard>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
