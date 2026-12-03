// Skills (SKILL.md playbooks the agent can load with use_skill) and sub-agents (helpers the agent
// can hand a self-contained task to with the delegate tool). Global page; when a project is
// selected its project-scoped skills are listed too and new skills can be saved to it.
import { useCallback, useEffect, useId, useMemo, useState, type FormEvent } from "react";
import clsx from "clsx";
import { Bot, Download, Pencil, Plus, Puzzle, ShieldAlert, Trash2 } from "lucide-react";
import { api, errText, SUB_AGENT_TOOLS, type AgentDef, type Skill } from "../lib/api";
import { useApp } from "../lib/store";
import {
  Badge, Button, EmptyState, ErrorNote, Field, Input, PageHeader, Panel, Select, Skeleton, Tabs, Textarea, Toggle,
} from "../components/ui";
import { Modal } from "../components/ProjectDialog";

type Tab = "skills" | "agents";
type Scope = Skill["scope"];

const SKILL_TEMPLATE = `---
name: my-skill
description: What it does and when to use it.
---

# Title

Steps...
`;

const AGENT_NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export default function SkillsPage() {
  const [tab, setTab] = useState<Tab>("skills");
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <PageHeader
        title="Skills"
        subtitle="Playbooks and helpers the agent can reach for when a task calls for them"
        actions={<Tabs<Tab> value={tab} onChange={setTab} items={[{ id: "skills", label: "Skills" }, { id: "agents", label: "Sub-agents" }]} />}
      />
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto max-w-4xl space-y-5 px-6 pb-16 pt-6">
          {tab === "skills" ? <SkillsTab /> : <AgentsTab />}
        </div>
      </div>
    </div>
  );
}

// ---------- skills ----------

type SkillEditor =
  | { mode: "new" }
  | { mode: "edit"; skill: Skill };

function SkillsTab() {
  const projectId = useApp((s) => s.projectId);
  const projectName = useApp((s) => s.projects.find((p) => p.id === s.projectId)?.name ?? null);
  const [skills, setSkills] = useState<Skill[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [editor, setEditor] = useState<SkillEditor | null>(null);
  const [installing, setInstalling] = useState(false);

  const load = useCallback(async () => {
    try {
      setSkills(await api.listSkills(projectId));
      setError(null);
    } catch (e) {
      setError(errText(e));
      setSkills((s) => s ?? []);
    }
  }, [projectId]);
  useEffect(() => { void load(); }, [load]);

  const sorted = useMemo(
    () => [...(skills ?? [])].sort((a, b) => (a.scope === b.scope ? 0 : a.scope === "project" ? -1 : 1) || a.name.localeCompare(b.name)),
    [skills],
  );

  return (
    <>
      <div className="flex flex-wrap items-start gap-4">
        <p className="min-w-0 flex-1 text-xs leading-relaxed text-fg-muted">
          A skill is a <code className="font-mono text-fg">SKILL.md</code> playbook in the Agent Skills format: YAML front matter with a
          {" "}<code className="font-mono text-fg">name</code> and <code className="font-mono text-fg">description</code>, then Markdown instructions.
          Only the name and description go into the agent's prompt; it loads the full skill with <code className="font-mono text-fg">use_skill</code> when
          it is relevant. LabForge never runs a skill's scripts by itself.
        </p>
        <div className="flex shrink-0 gap-2">
          <Button onClick={() => setInstalling(true)}><Download className="size-4" /> Install from GitHub</Button>
          <Button variant="primary" onClick={() => setEditor({ mode: "new" })}><Plus className="size-4" /> New skill</Button>
        </div>
      </div>

      <ErrorNote error={error} />

      <Panel>
        {skills == null ? (
          <div className="space-y-3 p-4"><Skeleton className="h-4 w-1/3" /><Skeleton className="h-3 w-2/3" /><Skeleton className="h-4 w-1/4" /><Skeleton className="h-3 w-1/2" /></div>
        ) : sorted.length === 0 ? (
          <EmptyState
            icon={<Puzzle className="size-5" />}
            title="No skills yet"
            action={<Button variant="primary" size="sm" onClick={() => setEditor({ mode: "new" })}><Plus className="size-3.5" /> New skill</Button>}
          >
            Write a playbook for something you do often (a training recipe, an evaluation checklist), or install one from GitHub.
          </EmptyState>
        ) : (
          <ul className="divide-y divide-border">
            {sorted.map((s) => (
              <SkillRow
                key={s.path}
                skill={s}
                onEdit={() => setEditor({ mode: "edit", skill: s })}
                onChanged={() => void load()}
                onToggled={(enabled) => setSkills((list) => list?.map((x) => (x.path === s.path ? { ...x, enabled } : x)) ?? list)}
              />
            ))}
          </ul>
        )}
      </Panel>

      {editor && (
        <SkillEditorModal
          editor={editor}
          projectId={projectId}
          projectName={projectName}
          onClose={() => setEditor(null)}
          onSaved={() => { setEditor(null); void load(); }}
        />
      )}
      {installing && (
        <InstallModal
          projectId={projectId}
          projectName={projectName}
          onClose={() => setInstalling(false)}
          onInstalled={() => { setInstalling(false); void load(); }}
        />
      )}
    </>
  );
}

function SkillRow({
  skill, onEdit, onChanged, onToggled,
}: { skill: Skill; onEdit: () => void; onChanged: () => void; onToggled: (enabled: boolean) => void }) {
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const toggle = async (enabled: boolean) => {
    setError(null);
    onToggled(enabled);
    try {
      await api.setSkillEnabled(skill.name, enabled);
    } catch (e) {
      onToggled(!enabled);
      setError(errText(e));
    }
  };
  const remove = async () => {
    setBusy(true);
    setError(null);
    try {
      await api.deleteSkill(skill.path);
      onChanged();
    } catch (e) {
      setError(errText(e));
      setBusy(false);
    }
  };

  return (
    <li className="px-4 py-3">
      <div className="flex items-start gap-3">
        <div className={clsx("min-w-0 flex-1", !skill.enabled && "opacity-60")}>
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="font-mono text-[13px] font-semibold text-fg">{skill.name}</span>
            <Badge tone={skill.scope === "project" ? "info" : "neutral"}>{skill.scope === "project" ? "Project" : "Global"}</Badge>
            {skill.bundled && <Badge>Bundled</Badge>}
          </div>
          <p className="mt-1 text-xs leading-relaxed text-fg-muted">{skill.description || <span className="text-fg-subtle">No description.</span>}</p>
          <p className="mt-1 truncate font-mono text-[10.5px] text-fg-subtle" title={skill.path}>{skill.path}</p>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <Toggle checked={skill.enabled} onChange={(v) => void toggle(v)} label={`${skill.enabled ? "Disable" : "Enable"} skill ${skill.name}`} />
          <Button size="sm" variant="ghost" onClick={onEdit} aria-label={`${skill.bundled ? "View" : "Edit"} skill ${skill.name}`} className="ml-2">
            <Pencil className="size-3.5" /> {skill.bundled ? "View" : "Edit"}
          </Button>
          {!skill.bundled && !confirm && (
            <Button size="sm" variant="ghost" onClick={() => setConfirm(true)} aria-label={`Delete skill ${skill.name}`} className="hover:text-danger">
              <Trash2 className="size-3.5" />
            </Button>
          )}
        </div>
      </div>
      {confirm && (
        <div className="mt-2 flex flex-wrap items-center gap-2 rounded-md border border-danger/30 bg-danger/5 px-3 py-2 text-xs">
          <span className="flex-1 text-fg">Delete “{skill.name}”? Its folder is removed from disk.</span>
          <Button size="sm" variant="danger" loading={busy} onClick={() => void remove()}>Delete</Button>
          <Button size="sm" variant="ghost" disabled={busy} onClick={() => setConfirm(false)} autoFocus>Keep it</Button>
        </div>
      )}
      {error && <div className="mt-2"><ErrorNote error={error} /></div>}
    </li>
  );
}

function ScopeField({
  value, onChange, projectId, projectName, disabled,
}: { value: Scope; onChange: (s: Scope) => void; projectId: string | null; projectName: string | null; disabled?: boolean }) {
  return (
    <Field label="Scope" hint={value === "global" ? "Available in every project." : "Only available in chats of this project."}>
      <Select value={value} onChange={(e) => onChange(e.target.value === "project" ? "project" : "global")} disabled={disabled || !projectId} className="max-w-xs">
        <option value="global">Global</option>
        {projectId && <option value="project">This project{projectName ? ` (${projectName})` : ""}</option>}
      </Select>
    </Field>
  );
}

function SkillEditorModal({
  editor, projectId, projectName, onClose, onSaved,
}: { editor: SkillEditor; projectId: string | null; projectName: string | null; onClose: () => void; onSaved: () => void }) {
  const editing = editor.mode === "edit" ? editor.skill : null;
  const readOnly = !!editing?.bundled;
  const [content, setContent] = useState<string | null>(editing ? null : SKILL_TEMPLATE);
  const [scope, setScope] = useState<Scope>(editing?.scope ?? "global");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const ids = useId();

  useEffect(() => {
    if (!editing) return;
    let alive = true;
    api.readSkill(editing.path).then(
      (c) => { if (alive) setContent(c); },
      (e) => { if (alive) { setError(`Could not read the skill: ${errText(e)}`); setContent(""); } },
    );
    return () => { alive = false; };
  }, [editing]);

  const hasFrontMatter = content != null && /^---\s*\r?\n[\s\S]*?\bname\s*:\s*\S[\s\S]*?\bdescription\s*:\s*\S[\s\S]*?\r?\n---/.test(content.trimStart());

  const save = async (e?: FormEvent) => {
    e?.preventDefault();
    if (content == null || readOnly || saving) return;
    setSaving(true);
    setError(null);
    try {
      await api.saveSkill(scope, content, scope === "project" ? projectId : null);
      onSaved();
    } catch (err) {
      setError(errText(err));
      setSaving(false);
    }
  };

  return (
    <Modal
      title={readOnly ? `Skill: ${editing?.name}` : editing ? `Edit ${editing.name}` : "New skill"}
      onClose={onClose}
      width="max-w-3xl"
      footer={
        <>
          <span className="min-w-0 flex-1 text-[11px] text-fg-subtle">
            {readOnly ? "Bundled with LabForge; read-only." : content != null && !hasFrontMatter ? (
              <span className="text-warn">Start with front matter that has a name and a description.</span>
            ) : "Ctrl+S to save."}
          </span>
          <Button variant="ghost" onClick={onClose} disabled={saving}>{readOnly ? "Close" : "Cancel"}</Button>
          {!readOnly && (
            <Button variant="primary" type="submit" form={`${ids}-form`} loading={saving} disabled={content == null || !content.trim()}>Save skill</Button>
          )}
        </>
      }
    >
      <form
        id={`${ids}-form`}
        onSubmit={save}
        onKeyDown={(e) => { if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") { e.preventDefault(); void save(); } }}
        className="space-y-4"
      >
        {!editing && <ScopeField value={scope} onChange={setScope} projectId={projectId} projectName={projectName} />}
        <div className="space-y-1.5">
          <label htmlFor={`${ids}-content`} className="text-xs font-medium text-fg-muted">SKILL.md</label>
          {content == null ? (
            <Skeleton className="h-80" />
          ) : (
            <Textarea
              id={`${ids}-content`}
              rows={20}
              value={content}
              readOnly={readOnly}
              onChange={(e) => setContent(e.target.value)}
              spellCheck={false}
              className="resize-y font-mono text-xs leading-relaxed"
              autoFocus={!readOnly}
            />
          )}
          <p className="text-[11px] text-fg-subtle">
            The <code className="font-mono">name</code> is lowercase with dashes; the <code className="font-mono">description</code> says what the skill does
            and when to use it, because that is all the agent sees until it loads the skill.
          </p>
        </div>
        <ErrorNote error={error} />
      </form>
    </Modal>
  );
}

function InstallModal({
  projectId, projectName, onClose, onInstalled,
}: { projectId: string | null; projectName: string | null; onClose: () => void; onInstalled: () => void }) {
  const [url, setUrl] = useState("");
  const [scope, setScope] = useState<Scope>("global");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const ids = useId();
  const trimmed = url.trim();
  const looksValid = /^https:\/\/github\.com\/[^/\s]+\/[^/\s]+/i.test(trimmed);

  const install = async (e?: FormEvent) => {
    e?.preventDefault();
    if (!looksValid || busy) return;
    setBusy(true);
    setError(null);
    try {
      await api.installSkill(trimmed, scope, scope === "project" ? projectId : null);
      onInstalled();
    } catch (err) {
      setError(errText(err));
      setBusy(false);
    }
  };

  return (
    <Modal
      title="Install a skill from GitHub"
      onClose={onClose}
      footer={
        <>
          <span className="flex-1" />
          <Button variant="ghost" onClick={onClose} disabled={busy}>Cancel</Button>
          <Button variant="primary" type="submit" form={`${ids}-form`} loading={busy} disabled={!looksValid}>Install</Button>
        </>
      }
    >
      <form id={`${ids}-form`} onSubmit={install} className="space-y-4">
        <Field label="GitHub URL of the skill folder" hint="A folder that contains a SKILL.md.">
          <Input
            value={url}
            onChange={(e) => setUrl(e.target.value)}
            placeholder="https://github.com/huggingface/skills/tree/main/skills/hf-cli"
            className="font-mono text-xs"
            spellCheck={false}
            autoFocus
            aria-invalid={!!trimmed && !looksValid}
          />
        </Field>
        {trimmed && !looksValid && <p className="text-[11px] text-danger">Enter a https://github.com/… link.</p>}
        <ScopeField value={scope} onChange={setScope} projectId={projectId} projectName={projectName} />
        <div className="flex items-start gap-2 rounded-md border border-warn/30 bg-warn/10 px-3 py-2 text-xs leading-relaxed text-fg">
          <ShieldAlert className="mt-0.5 size-3.5 shrink-0 text-warn" aria-hidden />
          <span>A skill is a set of instructions the agent will follow. Install skills only from sources you trust, and read them first.</span>
        </div>
        <ErrorNote error={error} />
      </form>
    </Modal>
  );
}

// ---------- sub-agents ----------

type AgentEditor = { mode: "new" } | { mode: "edit"; def: AgentDef };

function AgentsTab() {
  const [defs, setDefs] = useState<AgentDef[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [editor, setEditor] = useState<AgentEditor | null>(null);

  const load = useCallback(async () => {
    try {
      setDefs(await api.listAgentDefs());
      setError(null);
    } catch (e) {
      setError(errText(e));
      setDefs((d) => d ?? []);
    }
  }, []);
  useEffect(() => { void load(); }, [load]);

  const sorted = useMemo(
    () => [...(defs ?? [])].sort((a, b) => Number(b.builtin) - Number(a.builtin) || a.name.localeCompare(b.name)),
    [defs],
  );

  return (
    <>
      <div className="flex flex-wrap items-start gap-4">
        <p className="min-w-0 flex-1 text-xs leading-relaxed text-fg-muted">
          With the <code className="font-mono text-fg">delegate</code> tool the agent can hand a self-contained task to a sub-agent. The sub-agent
          gets its own context and read-only tools, and reports back a summary. Built-in sub-agents are
          {" "}<span className="font-mono text-fg">researcher</span>, <span className="font-mono text-fg">explorer</span> and <span className="font-mono text-fg">reviewer</span>.
        </p>
        <Button variant="primary" onClick={() => setEditor({ mode: "new" })} className="shrink-0"><Plus className="size-4" /> New sub-agent</Button>
      </div>

      <ErrorNote error={error} />

      <Panel>
        {defs == null ? (
          <div className="space-y-3 p-4"><Skeleton className="h-4 w-1/3" /><Skeleton className="h-3 w-2/3" /><Skeleton className="h-4 w-1/4" /></div>
        ) : sorted.length === 0 ? (
          <EmptyState
            icon={<Bot className="size-5" />}
            title="No sub-agents"
            action={<Button variant="primary" size="sm" onClick={() => setEditor({ mode: "new" })}><Plus className="size-3.5" /> New sub-agent</Button>}
          >
            Create a focused helper, for example one that only audits data loaders.
          </EmptyState>
        ) : (
          <ul className="divide-y divide-border">
            {sorted.map((d) => (
              <AgentRow key={d.name} def={d} onEdit={() => setEditor({ mode: "edit", def: d })} onChanged={() => void load()} />
            ))}
          </ul>
        )}
      </Panel>

      {editor && (
        <AgentEditorModal
          editor={editor}
          existing={(defs ?? []).map((d) => d.name)}
          onClose={() => setEditor(null)}
          onSaved={() => { setEditor(null); void load(); }}
        />
      )}
    </>
  );
}

function AgentRow({ def, onEdit, onChanged }: { def: AgentDef; onEdit: () => void; onChanged: () => void }) {
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const remove = async () => {
    setBusy(true);
    setError(null);
    try {
      await api.deleteAgentDef(def.name);
      onChanged();
    } catch (e) {
      setError(errText(e));
      setBusy(false);
    }
  };
  return (
    <li className="px-4 py-3">
      <div className="flex items-start gap-3">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="font-mono text-[13px] font-semibold text-fg">{def.name}</span>
            {def.builtin && <Badge tone="info">Built-in</Badge>}
          </div>
          <p className="mt-1 text-xs leading-relaxed text-fg-muted">{def.description || <span className="text-fg-subtle">No description.</span>}</p>
          {def.tools.length > 0 && (
            <ul className="mt-2 flex flex-wrap gap-1" aria-label="Tools">
              {def.tools.map((t) => (
                <li key={t} className="rounded border border-border bg-surface-2 px-1.5 py-px font-mono text-[10.5px] text-fg-muted">{t}</li>
              ))}
            </ul>
          )}
        </div>
        {!def.builtin && (
          <div className="flex shrink-0 items-center gap-1">
            <Button size="sm" variant="ghost" onClick={onEdit} aria-label={`Edit sub-agent ${def.name}`}><Pencil className="size-3.5" /> Edit</Button>
            {!confirm && (
              <Button size="sm" variant="ghost" onClick={() => setConfirm(true)} aria-label={`Delete sub-agent ${def.name}`} className="hover:text-danger">
                <Trash2 className="size-3.5" />
              </Button>
            )}
          </div>
        )}
      </div>
      {confirm && (
        <div className="mt-2 flex flex-wrap items-center gap-2 rounded-md border border-danger/30 bg-danger/5 px-3 py-2 text-xs">
          <span className="flex-1 text-fg">Delete the sub-agent “{def.name}”?</span>
          <Button size="sm" variant="danger" loading={busy} onClick={() => void remove()}>Delete</Button>
          <Button size="sm" variant="ghost" disabled={busy} onClick={() => setConfirm(false)} autoFocus>Keep it</Button>
        </div>
      )}
      {error && <div className="mt-2"><ErrorNote error={error} /></div>}
    </li>
  );
}

function AgentEditorModal({
  editor, existing, onClose, onSaved,
}: { editor: AgentEditor; existing: string[]; onClose: () => void; onSaved: () => void }) {
  const def = editor.mode === "edit" ? editor.def : null;
  const [name, setName] = useState(def?.name ?? "");
  const [description, setDescription] = useState(def?.description ?? "");
  const [tools, setTools] = useState<string[]>(def?.tools ?? ["list_files", "read_file"]);
  const [prompt, setPrompt] = useState(def?.prompt ?? "");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const ids = useId();

  const n = name.trim();
  const nameError = !n
    ? "Give it a name."
    : !AGENT_NAME_RE.test(n)
      ? "Use lowercase letters, digits and dashes, e.g. data-auditor."
      : !def && existing.includes(n)
        ? "A sub-agent with this name already exists."
        : null;
  const problem = nameError ?? (!description.trim() ? "Describe when the agent should delegate to it." : !prompt.trim() ? "Write its instructions." : null);
  // Custom tools from an older definition stay selectable even if they are no longer in the list.
  const toolOptions = useMemo(() => [...new Set([...SUB_AGENT_TOOLS, ...tools])], [tools]);

  const toggleTool = (t: string, on: boolean) => setTools((list) => (on ? [...new Set([...list, t])] : list.filter((x) => x !== t)));

  const save = async (e?: FormEvent) => {
    e?.preventDefault();
    if (problem || saving) return;
    setSaving(true);
    setError(null);
    try {
      await api.saveAgentDef({ name: n, description: description.trim(), tools: toolOptions.filter((t) => tools.includes(t)), prompt: prompt.trim() });
      onSaved();
    } catch (err) {
      setError(errText(err));
      setSaving(false);
    }
  };

  return (
    <Modal
      title={def ? `Edit ${def.name}` : "New sub-agent"}
      onClose={onClose}
      width="max-w-2xl"
      footer={
        <>
          <span className="min-w-0 flex-1 text-[11px] text-danger">{(n || description || prompt) ? problem : null}</span>
          <Button variant="ghost" onClick={onClose} disabled={saving}>Cancel</Button>
          <Button variant="primary" type="submit" form={`${ids}-form`} loading={saving} disabled={!!problem}>Save sub-agent</Button>
        </>
      }
    >
      <form id={`${ids}-form`} onSubmit={save} className="space-y-4">
        <Field label="Name" hint={def ? "The name cannot be changed; create a new sub-agent instead." : "Lowercase with dashes. The agent calls it by this name."}>
          <Input
            value={name}
            onChange={(e) => setName(e.target.value.toLowerCase().replace(/\s+/g, "-"))}
            placeholder="data-auditor"
            className="font-mono text-xs"
            spellCheck={false}
            readOnly={!!def}
            autoFocus={!def}
            aria-invalid={!!n && !!nameError}
          />
        </Field>
        <Field label="Description" hint="When the main agent should delegate to it.">
          <Input value={description} onChange={(e) => setDescription(e.target.value)} placeholder="Audits data loading code for leakage and shuffling bugs." autoFocus={!!def} />
        </Field>
        <fieldset className="space-y-1.5">
          <legend className="text-xs font-medium text-fg-muted">Tools</legend>
          <div className="grid gap-1.5 sm:grid-cols-3">
            {toolOptions.map((t) => {
              const on = tools.includes(t);
              return (
                <label
                  key={t}
                  className={clsx(
                    "flex cursor-pointer items-center gap-2 rounded-md border px-2.5 py-1.5 font-mono text-[11px] transition-colors focus-within:ring-2 focus-within:ring-accent/45",
                    on ? "border-accent/50 bg-accent/10 text-fg" : "border-border text-fg-muted hover:bg-surface-2",
                  )}
                >
                  <input type="checkbox" checked={on} onChange={(e) => toggleTool(t, e.target.checked)} className="size-3.5 accent-[var(--lf-accent)] focus:outline-none" />
                  {t}
                </label>
              );
            })}
          </div>
          <p className="text-[11px] text-fg-subtle">Sub-agents only get read-only tools: they cannot edit files or launch runs.</p>
        </fieldset>
        <Field label="Instructions">
          <Textarea
            rows={9}
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
            placeholder={"You review data loading code. Look for train/test leakage, missing shuffling and wrong normalization.\nReport each finding with the file, the line and why it matters."}
            className="text-xs leading-relaxed"
          />
        </Field>
        <ErrorNote error={error} />
      </form>
    </Modal>
  );
}
