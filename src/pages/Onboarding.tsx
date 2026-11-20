import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import clsx from "clsx";
import {
  ArrowLeft, ArrowRight, Bot, Check, Circle, Cloud, Cpu, FlaskConical, KeyRound, Lock, Rocket, Server, ShieldCheck, Sparkles,
} from "lucide-react";
import {
  api, errText, AGENT_LABELS,
  type AgentInfo, type GoogleStatus, type KaggleStatus, type Provider, type SystemReport,
} from "../lib/api";
import { Button, ErrorNote } from "../components/ui";
import SystemCheck from "../components/setup/SystemCheck";
import GoogleSetup from "../components/setup/GoogleSetup";
import ComputeSetup from "../components/setup/ComputeSetup";
import ProvidersSetup from "../components/setup/ProvidersSetup";
import AgentsSetup from "../components/setup/AgentsSetup";
import {
  StatusIcon, agentUsable, agentsCache, gpuSummary, providerUsable, systemReportCache, type CheckState,
} from "../components/setup/common";
import { GOOGLE_ENABLED, LOCAL_AGENTS_ENABLED } from "../lib/features";

type StepId = "welcome" | "system" | "google" | "compute" | "providers" | "agents" | "finish";

const ALL_STEPS: { id: StepId; label: string; title: string; subtitle: string; optional?: boolean }[] = [
  { id: "welcome", label: "Welcome", title: "Welcome to LabForge", subtitle: "A local workspace for research agents." },
  { id: "system", label: "System check", title: "System check", subtitle: "What this PC has for running experiments and agents." },
  { id: "google", label: "Google", title: "Google sign-in", subtitle: "Optional. Needed only for Colab runs.", optional: true },
  { id: "compute", label: "Compute", title: "Compute", subtitle: GOOGLE_ENABLED ? "Where experiments run: this PC, Kaggle, or Google Colab." : "Where experiments run: this PC or Kaggle." },
  { id: "providers", label: "LLM providers", title: "LLM providers", subtitle: "Models for the built-in LabForge Agent." },
  { id: "agents", label: "Local agents", title: "Local agents", subtitle: "Use Claude Code, Codex, Pi or OpenCode from LabForge." },
  { id: "finish", label: "Finish", title: "You’re set", subtitle: "Here is what’s ready. You can change anything later in Settings." },
];
const STEPS = ALL_STEPS.filter((s) => (LOCAL_AGENTS_ENABLED || s.id !== "agents") && (GOOGLE_ENABLED || s.id !== "google"));

interface Snapshot {
  report: SystemReport | null;
  google: GoogleStatus | null;
  kaggle: KaggleStatus | null;
  providers: Provider[] | null;
  agents: AgentInfo[] | null;
}

export default function Onboarding({ onDone }: { onDone: () => void | Promise<void> }) {
  const [step, setStep] = useState(0);
  const [visited, setVisited] = useState<Set<StepId>>(() => new Set(["welcome"]));
  const [snap, setSnap] = useState<Snapshot>({ report: null, google: null, kaggle: null, providers: null, agents: null });
  const [finishing, setFinishing] = useState(false);
  const [finishError, setFinishError] = useState<string | null>(null);
  const mainRef = useRef<HTMLDivElement>(null);
  const patch = useCallback((p: Partial<Snapshot>) => setSnap((s) => ({ ...s, ...p })), []);

  // Light status calls on every step change; process-spawning checks come from shared caches.
  const refreshLight = useCallback(() => {
    if (GOOGLE_ENABLED) api.googleStatus().then((google) => patch({ google })).catch(() => {});
    api.kaggleStatus().then((kaggle) => patch({ kaggle })).catch(() => {});
    api.listProviders().then((providers) => patch({ providers })).catch(() => {});
  }, [patch]);

  useEffect(() => {
    systemReportCache.get().then((report) => patch({ report })).catch(() => {});
    if (LOCAL_AGENTS_ENABLED) agentsCache.get().then((agents) => patch({ agents })).catch(() => {});
  }, [patch]);
  useEffect(() => { refreshLight(); }, [step, refreshLight]);

  const current = STEPS[step];
  const go = useCallback((i: number) => {
    const n = Math.max(0, Math.min(STEPS.length - 1, i));
    setStep(n);
    setVisited((v) => new Set(v).add(STEPS[n].id));
    mainRef.current?.scrollTo({ top: 0 });
  }, []);

  // Keyboard: Alt+← / Alt+→ move between steps.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!e.altKey) return;
      if (e.key === "ArrowRight") { e.preventDefault(); go(step + 1); }
      else if (e.key === "ArrowLeft") { e.preventDefault(); go(step - 1); }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [step, go]);

  const status = stepStatus(snap, visited);
  const anyAgent = !!(snap.providers?.some(providerUsable) || (LOCAL_AGENTS_ENABLED && snap.agents?.some(agentUsable)));

  const finish = async () => {
    setFinishing(true);
    setFinishError(null);
    try {
      await onDone();
    } catch (e) {
      setFinishError(`Could not finish setup: ${errText(e)}`);
      setFinishing(false);
    }
  };

  return (
    <div className="flex h-full bg-bg text-fg">
      <aside className="flex w-60 shrink-0 flex-col border-r border-border bg-surface">
        <div className="flex items-center gap-2 px-5 pb-5 pt-5">
          <div className="flex size-7 items-center justify-center rounded-md bg-accent text-accent-fg">
            <Sparkles className="size-4" />
          </div>
          <div>
            <div className="text-sm font-semibold leading-tight">LabForge</div>
            <div className="text-[10px] text-fg-subtle">Setup</div>
          </div>
        </div>
        <nav className="flex-1 space-y-0.5 px-3" aria-label="Setup steps">
          {STEPS.map((s, i) => {
            const st = status[s.id];
            return (
              <button
                key={s.id}
                type="button"
                onClick={() => go(i)}
                aria-current={i === step ? "step" : undefined}
                className={clsx(
                  "flex w-full items-center gap-2.5 rounded-md px-2.5 py-1.5 text-left text-sm transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-accent/40",
                  i === step ? "bg-surface-2 font-medium text-fg" : "text-fg-muted hover:bg-surface-2 hover:text-fg",
                )}
              >
                <RailMark index={i} state={st} active={i === step} />
                <span className="flex-1 truncate">{s.label}</span>
                {s.optional && <span className="text-[10px] text-fg-subtle">optional</span>}
              </button>
            );
          })}
        </nav>
        <div className="space-y-1 px-5 py-4 text-[10px] text-fg-subtle">
          <div className="flex items-center gap-1.5"><Lock className="size-3" /> Everything stays on this PC</div>
          <div>Alt+← / Alt+→ to move between steps</div>
        </div>
      </aside>

      <div className="flex min-w-0 flex-1 flex-col">
        <header className="border-b border-border px-8 py-5">
          <div className="text-[11px] font-medium uppercase tracking-wide text-fg-subtle">Step {step + 1} of {STEPS.length}</div>
          <h1 className="mt-1 text-lg font-semibold text-fg">{current.title}</h1>
          <p className="mt-0.5 text-xs text-fg-muted">{current.subtitle}</p>
        </header>

        <div ref={mainRef} className="min-h-0 flex-1 overflow-y-auto">
          <div className="mx-auto max-w-3xl px-8 py-6">
            {current.id === "welcome" && <Welcome />}
            {current.id === "system" && <SystemCheck onReport={(report) => patch({ report })} />}
            {current.id === "google" && <GoogleSetup onChange={(google) => patch({ google })} />}
            {current.id === "compute" && (
              <ComputeSetup onGoToGoogle={() => go(STEPS.findIndex((s) => s.id === "google"))} onChange={refreshLight} />
            )}
            {current.id === "providers" && <ProvidersSetup onChange={(providers) => patch({ providers })} />}
            {current.id === "agents" && <AgentsSetup onChange={(agents) => patch({ agents })} />}
            {current.id === "finish" && <Finish snap={snap} anyAgent={anyAgent} onJump={(id) => go(STEPS.findIndex((s) => s.id === id))} />}
          </div>
        </div>

        <footer className="flex items-center gap-2 border-t border-border bg-surface px-8 py-3">
          <Button variant="ghost" onClick={() => go(step - 1)} disabled={step === 0}>
            <ArrowLeft className="size-3.5" /> Back
          </Button>
          <div className="flex-1">{finishError && <ErrorNote error={finishError} />}</div>
          {current.id === "finish" ? (
            <Button variant="primary" onClick={() => void finish()} loading={finishing} autoFocus>
              {!finishing && <Rocket className="size-3.5" />} Open LabForge
            </Button>
          ) : (
            <>
              {current.id !== "welcome" && (
                <Button variant="ghost" onClick={() => go(step + 1)} title="Skip this step; you can set it up later in Settings">
                  Skip
                </Button>
              )}
              <Button variant="primary" onClick={() => go(step + 1)} autoFocus={current.id === "welcome"}>
                {current.id === "welcome" ? "Get started" : "Next"} <ArrowRight className="size-3.5" />
              </Button>
            </>
          )}
        </footer>
      </div>
    </div>
  );
}

// ---------- step status ----------

type RailState = CheckState | "todo";

function stepStatus(s: Snapshot, visited: Set<StepId>): Record<StepId, RailState> {
  const seen = (id: StepId, st: RailState): RailState => (visited.has(id) ? st : "todo");
  const sys: RailState = !s.report ? "todo" : !s.report.python.found || !s.report.git.found ? "warn" : "ok";
  const compute: RailState =
    s.report?.gpus.some((g) => g.cuda) || s.kaggle?.configured || s.google?.signedIn ? "ok" : "warn";
  return {
    welcome: visited.size > 1 ? "ok" : "todo",
    system: seen("system", sys),
    google: s.google?.signedIn ? "ok" : seen("google", "todo"),
    compute: seen("compute", compute),
    providers: s.providers?.some(providerUsable) ? "ok" : seen("providers", "warn"),
    agents: s.agents?.some(agentUsable) ? "ok" : seen("agents", "warn"),
    finish: "todo",
  };
}

function RailMark({ index, state, active }: { index: number; state: RailState; active: boolean }) {
  if (state === "ok") {
    return (
      <span className="flex size-5 shrink-0 items-center justify-center rounded-full bg-good/15 text-good" aria-label="done">
        <Check className="size-3" />
      </span>
    );
  }
  if (state === "warn" || state === "bad") {
    return <span className="flex size-5 shrink-0 items-center justify-center"><StatusIcon state={state} className="size-4" /></span>;
  }
  return (
    <span
      className={clsx(
        "flex size-5 shrink-0 items-center justify-center rounded-full border text-[10px] font-semibold",
        active ? "border-accent text-accent" : "border-border text-fg-subtle",
      )}
    >
      {index + 1}
    </span>
  );
}

// ---------- welcome ----------

function Welcome() {
  const items: { icon: ReactNode; title: string; text: string }[] = [
    { icon: <Bot className="size-4" />, title: "Chat with research agents", text: LOCAL_AGENTS_ENABLED ? "The built-in LabForge Agent (any OpenAI-compatible model) or Claude Code, Codex, Pi and OpenCode, working in your project folder." : "The built-in LabForge Agent, powered by any OpenAI-compatible model (NVIDIA NIM, OpenRouter, Groq, Ollama…), working in your project folder." },
    { icon: <FlaskConical className="size-4" />, title: "Run experiments as immutable runs", text: "Every run is a snapshot with its own log and metrics. Scripts print ::lf:: {\"loss\": 1.2} lines and LabForge charts them." },
    { icon: <Cpu className="size-4" />, title: "Compute where you have it", text: GOOGLE_ENABLED ? "Your local NVIDIA GPU, free Kaggle GPUs, or Google Colab through your own Drive." : "Your local NVIDIA GPU or free Kaggle GPUs (T4/P100)." },
    { icon: <Server className="size-4" />, title: "Close the loop", text: "Results flow back to the agent, which plans the next experiment and grounds ideas in arXiv papers." },
  ];
  return (
    <div className="space-y-6">
      <p className="text-sm leading-relaxed text-fg-muted">
        LabForge is an open-source (MIT) desktop workspace where AI agents help you read papers, write code and run experiments. Setup takes
        a few minutes, and every step can be skipped and finished later in Settings.
      </p>
      <div className="grid grid-cols-2 gap-3">
        {items.map((it) => (
          <div key={it.title} className="rounded-lg border border-border bg-surface p-4">
            <div className="mb-2 flex size-7 items-center justify-center rounded-md bg-accent/10 text-accent">{it.icon}</div>
            <div className="text-sm font-medium text-fg">{it.title}</div>
            <p className="mt-1 text-xs leading-relaxed text-fg-muted">{it.text}</p>
          </div>
        ))}
      </div>
      <div className="flex gap-3 rounded-lg border border-good/30 bg-good/5 p-4">
        <ShieldCheck className="mt-0.5 size-5 shrink-0 text-good" />
        <div className="space-y-1 text-xs text-fg-muted">
          <div className="text-sm font-medium text-fg">Private by design</div>
          <p>
            There is no LabForge server or account and no telemetry. Projects, chats and runs stay in a local database; keys and tokens go to
            Windows Credential Manager. Data leaves this PC only when you use a service you configure, such as your LLM provider or Kaggle.
          </p>
        </div>
      </div>
    </div>
  );
}

// ---------- finish ----------

function Finish({ snap, anyAgent, onJump }: { snap: Snapshot; anyAgent: boolean; onJump: (id: StepId) => void }) {
  const r = snap.report;
  const gpu = r ? gpuSummary(r) : null;
  const usableProviders = snap.providers?.filter(providerUsable) ?? [];
  const usableAgents = snap.agents?.filter(agentUsable) ?? [];
  const installedOff = snap.agents?.filter((a) => a.installed && !a.enabled) ?? [];

  const allRows: { icon: ReactNode; label: string; state: CheckState; text: ReactNode; step: StepId }[] = [
    {
      icon: <Cpu className="size-4" />, label: "This PC", step: "system",
      state: !r ? "loading" : !r.python.found ? "bad" : gpu!.state,
      text: !r ? "Checking…" : !r.python.found ? "Python not found: local runs need Python 3.10+" : gpu!.text,
    },
    {
      icon: <Server className="size-4" />, label: "Kaggle", step: "compute",
      state: !snap.kaggle ? "loading" : snap.kaggle.configured ? (snap.kaggle.cliInstalled ? "ok" : "warn") : "warn",
      text: !snap.kaggle ? "Checking…" : snap.kaggle.configured
        ? `Connected as ${snap.kaggle.username}${snap.kaggle.cliInstalled ? "" : " · Kaggle CLI not installed"}`
        : "Not connected (optional)",
    },
    {
      icon: <Cloud className="size-4" />, label: "Google / Colab", step: "google",
      state: !snap.google ? "loading" : snap.google.signedIn ? "ok" : "warn",
      text: !snap.google ? "Checking…" : snap.google.signedIn ? `Signed in as ${snap.google.email}` : "Not signed in (optional, needed for Colab)",
    },
    {
      icon: <KeyRound className="size-4" />, label: "LLM providers", step: "providers",
      state: !snap.providers ? "loading" : usableProviders.length ? "ok" : "warn",
      text: !snap.providers ? "Checking…" : usableProviders.length
        ? `${usableProviders.map((p) => p.name).join(", ")}: LabForge Agent ready`
        : "None configured: the built-in LabForge Agent needs one",
    },
    {
      icon: <Bot className="size-4" />, label: "Local agents", step: "agents",
      state: !snap.agents ? "loading" : usableAgents.length ? "ok" : "warn",
      text: !snap.agents ? "Detecting…" : usableAgents.length
        ? `${usableAgents.map((a) => AGENT_LABELS[a.id]).join(", ")} enabled`
        : installedOff.length
          ? `${installedOff.map((a) => AGENT_LABELS[a.id]).join(", ")} installed but not enabled`
          : "None installed or enabled",
    },
  ];
  const rows = allRows.filter((r) => (LOCAL_AGENTS_ENABLED || r.step !== "agents") && (GOOGLE_ENABLED || r.step !== "google"));

  return (
    <div className="space-y-4">
      {!anyAgent && (snap.providers || snap.agents) && (
        <div className="flex gap-3 rounded-lg border border-warn/30 bg-warn/10 p-4">
          <StatusIcon state="warn" className="mt-0.5" />
          <div className="space-y-2 text-xs text-fg-muted">
            <div className="text-sm font-medium text-fg">No agent is usable yet</div>
            <p>
              {LOCAL_AGENTS_ENABLED
                ? "You can open LabForge now, but chats need either an LLM provider for the built-in LabForge Agent or an installed and enabled local agent CLI."
                : "You can open LabForge now, but chats need an LLM provider for the built-in LabForge Agent."}
            </p>
            <div className="flex gap-2">
              <Button size="sm" onClick={() => onJump("providers")}>Add a provider</Button>
              {LOCAL_AGENTS_ENABLED && <Button size="sm" variant="ghost" onClick={() => onJump("agents")}>Enable a local agent</Button>}
            </div>
          </div>
        </div>
      )}
      <div className="divide-y divide-border rounded-lg border border-border bg-surface">
        {rows.map((row) => (
          <button
            key={row.label}
            type="button"
            onClick={() => onJump(row.step)}
            className="flex w-full items-center gap-3 px-4 py-3 text-left hover:bg-surface-2 focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent/40"
          >
            <span className="text-fg-subtle">{row.icon}</span>
            <span className="w-32 shrink-0 text-sm font-medium text-fg">{row.label}</span>
            <span className="min-w-0 flex-1 truncate text-xs text-fg-muted">{row.text}</span>
            <StatusIcon state={row.state} />
          </button>
        ))}
      </div>
      <p className="flex items-center gap-1.5 text-xs text-fg-subtle">
        <Circle className="size-2.5" /> Next: create a project (a folder with your code) and start a chat. Everything here is in Settings
        later.
      </p>
    </div>
  );
}
