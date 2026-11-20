// Welcome / empty state: explains the research loop and summarizes setup readiness.
import { useEffect, useState, type ReactNode } from "react";
import {
  Bot, ChevronRight, Cloud, Cpu, FlaskConical, FolderPlus, KeyRound, LineChart, MessagesSquare, FilePen, RefreshCw,
} from "lucide-react";
import { api, errText, type AgentInfo, type GoogleStatus, type KaggleStatus, type Provider } from "../lib/api";
import { useApp, type SettingsTab } from "../lib/store";
import { Button, Card, StatusDot } from "../components/ui";
import { GOOGLE_ENABLED, LOCAL_AGENTS_ENABLED } from "../lib/features";

const LOOP: { icon: typeof Bot; title: string; text: string }[] = [
  { icon: MessagesSquare, title: "Chat with an agent", text: "Describe a research question. The agent can search arXiv and read your code." },
  { icon: FilePen, title: "It edits code", text: "Changes stay inside the project folder; risky tools ask for your approval." },
  { icon: FlaskConical, title: "It launches runs", text: GOOGLE_ENABLED ? "Each run is an immutable snapshot on Local GPU, Kaggle or Colab." : "Each run is an immutable snapshot on your local GPU or Kaggle." },
  { icon: LineChart, title: "It reads metrics", text: "Lines like ::lf:: {\"loss\": 1.2} become charts the agent reasons over." },
];

type Tone = "good" | "warn" | "bad" | "neutral" | "info";

function Row({ tone, icon, label, detail, tab }: { tone: Tone; icon: ReactNode; label: string; detail: string; tab: SettingsTab }) {
  const openSettings = useApp((s) => s.openSettings);
  return (
    <button
      type="button"
      onClick={() => openSettings(tab)}
      className="flex w-full items-center gap-3 rounded-md px-2 py-2 text-left hover:bg-surface-2 focus:outline-none focus-visible:ring-2 focus-visible:ring-accent/40"
    >
      <span className="text-fg-subtle">{icon}</span>
      <span className="w-28 shrink-0 text-sm text-fg">{label}</span>
      <StatusDot tone={tone} />
      <span className="min-w-0 flex-1 truncate text-xs text-fg-muted">{detail}</span>
      <ChevronRight className="size-4 text-fg-subtle" />
    </button>
  );
}

export default function Home({ onNewProject }: { onNewProject: () => void }) {
  const projects = useApp((s) => s.projects);
  const openSettings = useApp((s) => s.openSettings);
  const [providers, setProviders] = useState<Provider[] | null>(null);
  const [agents, setAgents] = useState<AgentInfo[] | null>(null);
  const [google, setGoogle] = useState<GoogleStatus | null>(null);
  const [kaggle, setKaggle] = useState<KaggleStatus | null>(null);
  const [errors, setErrors] = useState<string[]>([]);
  const [loading, setLoading] = useState(true);

  const load = async () => {
    setLoading(true);
    const [p, a, g, k] = await Promise.allSettled([api.listProviders(), LOCAL_AGENTS_ENABLED ? api.detectAgents() : Promise.resolve([]), GOOGLE_ENABLED ? api.googleStatus() : Promise.resolve(null), api.kaggleStatus()]);
    const errs: string[] = [];
    if (p.status === "fulfilled") setProviders(p.value); else errs.push(`Providers: ${errText(p.reason)}`);
    if (a.status === "fulfilled") setAgents(a.value); else errs.push(`Agents: ${errText(a.reason)}`);
    if (g.status === "fulfilled") setGoogle(g.value); else errs.push(`Google: ${errText(g.reason)}`);
    if (k.status === "fulfilled") setKaggle(k.value); else errs.push(`Kaggle: ${errText(k.reason)}`);
    setErrors(errs);
    setLoading(false);
  };
  useEffect(() => { load(); }, []);

  const enabledProviders = providers?.filter((p) => p.enabled) ?? [];
  const installed = agents?.filter((a) => a.installed) ?? [];
  const usable = installed.filter((a) => a.enabled);
  const anyAgent = enabledProviders.length > 0 || usable.length > 0;

  const pending = "Checking…";
  return (
    <div className="flex-1 overflow-y-auto">
      <div className="mx-auto max-w-3xl space-y-6 px-8 py-10">
        <div>
          <h1 className="text-xl font-semibold text-fg">Welcome to LabForge</h1>
          <p className="mt-1 text-sm text-fg-muted">
            A local workspace where research agents read papers, change your code, run experiments and learn from the metrics.
          </p>
        </div>

        <ol className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-4">
          {LOOP.map((s, i) => (
            <li key={s.title} className="rounded-lg border border-border bg-surface p-3">
              <div className="mb-1.5 flex items-center gap-2">
                <span className="flex size-5 items-center justify-center rounded-full bg-accent/10 text-[11px] font-semibold text-accent">{i + 1}</span>
                <s.icon className="size-4 text-fg-muted" />
              </div>
              <div className="text-sm font-medium text-fg">{s.title}</div>
              <div className="mt-0.5 text-xs text-fg-muted">{s.text}</div>
            </li>
          ))}
        </ol>

        <Card
          title={projects.length ? "Projects" : "Start with a project"}
          actions={<Button variant="primary" size="sm" onClick={onNewProject}><FolderPlus className="size-3.5" /> New project</Button>}
        >
          {projects.length ? (
            <div className="space-y-0.5">
              {projects.map((p) => (
                <button
                  key={p.id}
                  type="button"
                  onClick={() => useApp.getState().selectProject(p.id)}
                  className="flex w-full items-center gap-3 rounded-md px-2 py-1.5 text-left hover:bg-surface-2"
                >
                  <span className="text-sm text-fg">{p.name}</span>
                  <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-fg-subtle">{p.path}</span>
                  <ChevronRight className="size-4 text-fg-subtle" />
                </button>
              ))}
            </div>
          ) : (
            <p className="text-xs text-fg-muted">
              A project is a folder with your code plus a default run command such as <code className="font-mono text-fg">python train.py</code>.
              Agents work inside it, and every run snapshots it.
            </p>
          )}
        </Card>

        <Card
          title="Readiness"
          actions={<Button size="sm" variant="ghost" onClick={load} loading={loading} aria-label="Refresh readiness"><RefreshCw className="size-3.5" /> Refresh</Button>}
        >
          {!loading && !anyAgent && (
            <div className="mb-2 rounded-md border border-warn/30 bg-warn/10 px-3 py-2 text-xs text-fg">
              {LOCAL_AGENTS_ENABLED ? "No agent is usable yet. Add an LLM provider for the LabForge Agent, or install and enable a local agent CLI." : "No agent is usable yet. Add an LLM provider for the LabForge Agent."}
            </div>
          )}
          <div className="-mx-2">
            <Row
              tab="providers" icon={<KeyRound className="size-4" />} label="LLM providers"
              tone={!providers ? "neutral" : enabledProviders.length ? "good" : "warn"}
              detail={!providers ? pending : enabledProviders.length
                ? `${enabledProviders.length} enabled: ${enabledProviders.map((p) => p.name).join(", ")}`
                : "None configured. Add NVIDIA NIM, OpenRouter, Groq, Ollama…"}
            />
            {LOCAL_AGENTS_ENABLED && <Row
              tab="agents" icon={<Bot className="size-4" />} label="Local agents"
              tone={!agents ? "neutral" : usable.length ? "good" : installed.length ? "warn" : "neutral"}
              detail={!agents ? pending : installed.length
                ? installed.map((a) => `${a.name}${a.version ? ` ${a.version}` : ""}${a.enabled ? "" : " (disabled)"}`).join(", ")
                : "None detected (Claude Code, Codex, Pi, OpenCode)"}
            />}
            {GOOGLE_ENABLED && <Row
              tab="google" icon={<Cloud className="size-4" />} label="Google / Colab"
              tone={!google ? "neutral" : google.signedIn ? "good" : "neutral"}
              detail={!google ? pending : google.signedIn
                ? `Signed in as ${google.email ?? google.name ?? "your account"}`
                : google.clientConfigured ? "Not signed in (optional, needed for Colab runs)" : "OAuth client not set up (optional, needed for Colab runs)"}
            />}
            <Row
              tab="compute" icon={<Cpu className="size-4" />} label="Kaggle"
              tone={!kaggle ? "neutral" : kaggle.configured && kaggle.cliInstalled ? "good" : kaggle.configured ? "warn" : "neutral"}
              detail={!kaggle ? pending : kaggle.configured
                ? `Connected as ${kaggle.username ?? "your account"}${kaggle.cliInstalled ? "" : " · kaggle CLI missing"}`
                : "Not connected (optional, free T4/P100 GPUs)"}
            />
          </div>
          {errors.length > 0 && (
            <div className="mt-2 space-y-1 text-xs text-danger">{errors.map((e) => <div key={e}>{e}</div>)}</div>
          )}
          <div className="mt-3 flex flex-wrap gap-2 border-t border-border pt-3">
            <Button size="sm" variant="ghost" onClick={() => openSettings("general")}>General</Button>
            <Button size="sm" variant="ghost" onClick={() => openSettings("providers")}>Providers</Button>
            {LOCAL_AGENTS_ENABLED && <Button size="sm" variant="ghost" onClick={() => openSettings("agents")}>Agents</Button>}
            {GOOGLE_ENABLED && <Button size="sm" variant="ghost" onClick={() => openSettings("google")}>Google</Button>}
            <Button size="sm" variant="ghost" onClick={() => openSettings("compute")}>Compute</Button>
          </div>
        </Card>
      </div>
    </div>
  );
}
