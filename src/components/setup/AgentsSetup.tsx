import { useEffect, useRef, useState } from "react";
import clsx from "clsx";
import { Bot, Loader2, Plus, RefreshCw, Terminal, X } from "lucide-react";
import { api, errText, type AgentInfo, type ExternalAgentId, type Provider } from "../../lib/api";
import { useApp } from "../../lib/store";
import { Badge, Button, Card, Empty, ErrorNote, Field, Input, Select, Toggle } from "../ui";
import { CommandLine, ExtLink, agentsCache } from "./common";

/** Must match the Rust placeholder for saved secret env values (agents::external::MASK). */
const MASK = "••••••";

/** Agents whose traffic LabForge can route through one of its own providers. */
const ROUTABLE: ExternalAgentId[] = ["opencode", "codex", "pi"];

const PERMISSION_MODES = [
  { id: "ask", label: "Ask (accept edits only)" },
  { id: "auto", label: "Auto (sandboxed / allowlisted)" },
  { id: "full", label: "Full access (no sandbox) ⚠" },
  { id: "plan", label: "Plan / read-only" },
] as const;

export function confirmFullAccess() {
  return window.confirm(
    "Full access runs the agent with no sandbox and no approvals: it can run any command, install packages and reach the network on this machine. Use it only for projects you trust. Continue?",
  );
}

function normPerm(m: string): string {
  if (m === "auto" || m === "full") return m;
  if (["plan", "read-only", "readonly"].includes(m)) return "plan";
  return "ask";
}

interface EnvRow { uid: number; name: string; value: string; saved: boolean }
interface Draft {
  enabled: boolean; model: string; permissionMode: string; providerId: string; extraArgs: string; env: EnvRow[];
}

let uidSeq = 1;
function draftOf(a: AgentInfo): Draft {
  return {
    enabled: a.enabled,
    model: a.model ?? "",
    permissionMode: normPerm(a.permissionMode),
    providerId: a.providerId ?? "",
    extraArgs: a.extraArgs ?? "",
    env: Object.keys(a.env).sort().map((name) => ({ uid: uidSeq++, name, value: "", saved: true })),
  };
}

/** Local agent CLIs: detection, enable, per-agent config, open in terminal. */
export default function AgentsSetup({ onChange }: { onChange?: (agents: AgentInfo[]) => void }) {
  const [agents, setAgents] = useState<AgentInfo[] | null>(null);
  const [providers, setProviders] = useState<Provider[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;

  const publish = (list: AgentInfo[]) => {
    setAgents(list);
    agentsCache.set(list);
    onChangeRef.current?.(list);
  };

  const load = async (force: boolean) => {
    setLoading(true);
    setError(null);
    try {
      const [list, provs] = await Promise.all([agentsCache.get(force), api.listProviders().catch(() => [] as Provider[])]);
      setProviders(provs);
      publish(list);
    } catch (e) {
      setError(`Could not detect local agents: ${errText(e)}`);
    } finally {
      setLoading(false);
    }
  };
  useEffect(() => { void load(false); }, []);

  const replace = (a: AgentInfo) => {
    if (!agents) return;
    publish(agents.map((x) => (x.id === a.id ? a : x)));
  };

  return (
    <div className="space-y-4">
      <div className="flex items-start justify-between gap-3">
        <p className="text-xs text-fg-muted">
          LabForge can drive agent CLIs you already use. It runs them headless in the project folder with a LabForge playbook appended,
          and never edits your own agent configuration.
        </p>
        <Button size="sm" onClick={() => void load(true)} loading={loading} aria-label="Refresh agent detection">
          {!loading && <RefreshCw className="size-3.5" />} Refresh
        </Button>
      </div>
      <ErrorNote error={error} />
      {!agents ? (
        loading && <div className="flex items-center gap-2 py-8 text-xs text-fg-muted"><Loader2 className="size-4 animate-spin" /> Looking for claude, codex, pi and opencode on PATH…</div>
      ) : agents.length === 0 ? (
        <Card><Empty icon={<Bot className="size-6" />} title="No agent adapters available" /></Card>
      ) : (
        agents.map((a) => <AgentCard key={a.id} agent={a} providers={providers} onSaved={replace} />)
      )}
    </div>
  );
}

function AgentCard({ agent: a, providers, onSaved }: { agent: AgentInfo; providers: Provider[]; onSaved: (a: AgentInfo) => void }) {
  const [d, setD] = useState<Draft>(() => draftOf(a));
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [savedAt, setSavedAt] = useState<number | null>(null);
  const [termBusy, setTermBusy] = useState(false);
  const projectId = useApp((s) => s.projectId);
  const projectName = useApp((s) => s.projects.find((p) => p.id === s.projectId)?.name);

  // Pick up fresh detection results unless the user is mid-edit.
  useEffect(() => { if (!dirty) setD(draftOf(a)); }, [a]);

  const update = (fn: (prev: Draft) => Draft) => { setD(fn); setDirty(true); setSavedAt(null); };
  const set = (patch: Partial<Draft>) => update((prev) => ({ ...prev, ...patch }));
  const setEnv = (uid: number, patch: Partial<EnvRow>) =>
    update((prev) => ({ ...prev, env: prev.env.map((r) => (r.uid === uid ? { ...r, ...patch } : r)) }));

  const routable = ROUTABLE.includes(a.id);

  const save = async () => {
    setError(null);
    const names = d.env.map((r) => r.name.trim()).filter(Boolean);
    const dup = names.find((n, i) => names.indexOf(n) !== i);
    if (dup) { setError(`Environment variable ${dup} is listed twice.`); return; }
    const unsaved = d.env.find((r) => r.name.trim() && !r.saved && !r.value);
    if (unsaved) { setError(`Enter a value for ${unsaved.name.trim()}, or remove the row.`); return; }
    const env: Record<string, string> = {};
    for (const r of d.env) {
      const name = r.name.trim();
      if (!name) continue;
      env[name] = r.saved && !r.value ? MASK : r.value;
    }
    setSaving(true);
    try {
      const next = await api.saveAgentConfig(a.id, {
        enabled: d.enabled,
        model: d.model.trim() || null,
        extraArgs: d.extraArgs.trim() || null,
        env,
        providerId: routable ? d.providerId || null : null,
        permissionMode: d.permissionMode,
      });
      setDirty(false);
      setD(draftOf(next));
      setSavedAt(Date.now());
      onSaved(next);
    } catch (e) {
      setError(errText(e));
    } finally {
      setSaving(false);
    }
  };

  const openTerminal = async () => {
    if (!projectId) return;
    setError(null);
    setTermBusy(true);
    try {
      await api.openAgentTerminal(a.id, projectId);
    } catch (e) {
      setError(`Could not open a terminal: ${errText(e)}`);
    } finally {
      setTermBusy(false);
    }
  };

  const termDisabledReason = !a.installed
    ? `${a.name} is not installed`
    : !projectId ? "Select or create a project first" : null;

  return (
    <Card className={clsx(!a.installed && "bg-surface/60")}>
      <div className="flex items-start gap-3">
        <div className={clsx("flex size-8 shrink-0 items-center justify-center rounded-md", a.installed ? "bg-accent/10 text-accent" : "bg-surface-2 text-fg-subtle")}>
          <Bot className="size-4" />
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-sm font-semibold text-fg">{a.name}</span>
            {a.installed ? (
              <Badge tone="good">Installed{a.version ? ` · ${a.version}` : ""}</Badge>
            ) : (
              <Badge tone="neutral">Not installed</Badge>
            )}
            {a.installed && a.enabled && <Badge tone="info">Enabled</Badge>}
          </div>
          {a.installed && a.path && <div className="mt-0.5 truncate font-mono text-[11px] text-fg-subtle" title={a.path}>{a.path}</div>}
          {!a.installed && (
            <div className="mt-2 space-y-1.5">
              <p className="text-xs text-fg-muted">Install it, then click Refresh. <ExtLink href={a.docsUrl}>Docs</ExtLink></p>
              <CommandLine cmd={a.installHint} />
            </div>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <span className="text-xs text-fg-muted">{d.enabled ? "On" : "Off"}</span>
          <Toggle checked={d.enabled} onChange={(v) => set({ enabled: v })} label={`Enable ${a.name}`} />
        </div>
      </div>

      <div className="mt-4 grid grid-cols-2 gap-3">
        <Field label="Model override" hint="Blank uses the agent’s own default.">
          <Input value={d.model} onChange={(e) => set({ model: e.target.value })} placeholder={modelPlaceholder(a.id)} className="font-mono text-xs" spellCheck={false} />
        </Field>
        <Field label="Permission mode">
          <Select value={d.permissionMode} onChange={(e) => { if (e.target.value !== "full" || confirmFullAccess()) set({ permissionMode: e.target.value }); }}>
            {PERMISSION_MODES.map((m) => <option key={m.id} value={m.id}>{m.label}</option>)}
          </Select>
        </Field>
        <Field
          label="Route through LabForge provider"
          hint={routable ? (providers.length ? "Sends the agent’s model calls to this provider, using its saved key." : "Add a provider under LLM providers to enable routing.") : undefined}
        >
          {routable ? (
            <Select value={d.providerId} onChange={(e) => set({ providerId: e.target.value })} disabled={!providers.length && !d.providerId}>
              <option value="">None (agent’s own sign-in)</option>
              {providers.map((p) => (
                <option key={p.id} value={p.id}>{p.name}{p.enabled ? "" : " (disabled)"}</option>
              ))}
              {d.providerId && !providers.some((p) => p.id === d.providerId) && <option value={d.providerId}>Deleted provider</option>}
            </Select>
          ) : (
            <div className="flex h-9 items-center rounded-md border border-dashed border-border px-3 text-xs text-fg-muted">Uses the agent’s own sign-in</div>
          )}
        </Field>
        <Field label="Extra arguments" hint="Appended to every headless launch. Quote values with spaces.">
          <Input value={d.extraArgs} onChange={(e) => set({ extraArgs: e.target.value })} placeholder="--flag value" className="font-mono text-xs" spellCheck={false} />
        </Field>
      </div>

      <EnvEditor
        rows={d.env}
        onAdd={() => { const uid = uidSeq++; update((prev) => ({ ...prev, env: [...prev.env, { uid, name: "", value: "", saved: false }] })); }}
        onRemove={(uid) => update((prev) => ({ ...prev, env: prev.env.filter((r) => r.uid !== uid) }))}
        onEdit={setEnv}
      />

      {error && <div className="mt-3"><ErrorNote error={error} /></div>}
      <div className="mt-3 flex items-center gap-2">
        <Button variant="primary" size="sm" onClick={() => void save()} loading={saving} disabled={!dirty}>Save</Button>
        {dirty && <Button size="sm" variant="ghost" onClick={() => { setD(draftOf(a)); setDirty(false); setError(null); }}>Discard</Button>}
        {savedAt && !dirty && <span className="text-xs text-good">Saved</span>}
        <span className="ml-auto" title={termDisabledReason ?? `Open ${a.name} in Windows Terminal in ${projectName ?? "the project"}`}>
          <Button size="sm" onClick={() => void openTerminal()} disabled={!!termDisabledReason} loading={termBusy}>
            {!termBusy && <Terminal className="size-3.5" />} Open in terminal
          </Button>
        </span>
      </div>
    </Card>
  );
}

function EnvEditor({
  rows, onAdd, onRemove, onEdit,
}: { rows: EnvRow[]; onAdd: () => void; onRemove: (uid: number) => void; onEdit: (uid: number, patch: Partial<EnvRow>) => void }) {
  return (
    <div className="mt-4 space-y-2">
      <div className="flex items-center justify-between">
        <div>
          <div className="text-xs font-medium text-fg-muted">Environment variables</div>
          <div className="text-[11px] text-fg-subtle">Values are stored in Windows Credential Manager and set only for this agent’s process.</div>
        </div>
        <Button size="sm" variant="ghost" onClick={onAdd}><Plus className="size-3.5" /> Add variable</Button>
      </div>
      {rows.length > 0 && (
        <div className="space-y-1.5">
          {rows.map((r) => (
            <div key={r.uid} className="flex items-center gap-2">
              <Input
                value={r.name}
                onChange={(e) => onEdit(r.uid, { name: e.target.value.toUpperCase().replace(/[^A-Z0-9_]/g, "_") })}
                placeholder="KEY"
                className="w-56 font-mono text-xs"
                spellCheck={false}
                disabled={r.saved}
                aria-label="Variable name"
                autoFocus={!r.saved && !r.name}
              />
              <Input
                type="password"
                value={r.value}
                onChange={(e) => onEdit(r.uid, { value: e.target.value })}
                placeholder={r.saved ? `${MASK}  (saved — type to replace)` : "value"}
                className="flex-1 font-mono text-xs"
                autoComplete="off"
                spellCheck={false}
                aria-label={`Value for ${r.name || "variable"}`}
              />
              <button
                type="button"
                onClick={() => onRemove(r.uid)}
                aria-label={`Remove ${r.name || "variable"}`}
                className="inline-flex size-8 shrink-0 items-center justify-center rounded-md text-fg-muted hover:bg-surface-2 hover:text-danger focus:outline-none focus-visible:ring-2 focus-visible:ring-accent/40"
              >
                <X className="size-3.5" />
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function modelPlaceholder(id: ExternalAgentId) {
  switch (id) {
    case "claude": return "e.g. sonnet, opus";
    case "codex": return "e.g. gpt-5-codex";
    case "opencode": return "provider/model";
    case "pi": return "model id";
  }
}
