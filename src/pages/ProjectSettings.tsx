// Settings that apply only to the current project: basics, where runs go, agent defaults,
// extra instructions for the agent, and removing the project from LabForge.
// App-wide settings (theme, model providers, Kaggle account) live in Settings.
import { useEffect, useMemo, useState, type FormEvent, type ReactNode } from "react";
import clsx from "clsx";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { openPath } from "@tauri-apps/plugin-opener";
import { Check, Cloud, FolderOpen, Laptop, Trash2 } from "lucide-react";
import {
  api, EFFORT_INFO, errText, KAGGLE_ACCELERATORS, PERMISSION_INFO,
  type Backend, type Effort, type HfStatus, type KaggleStatus, type PermissionMode, type Project, type ProjectSettings as Settings, type Provider,
} from "../lib/api";
import { useApp } from "../lib/store";
import { Switch } from "../components/EffortPicker";
import { Button, ErrorNote, Field, Input, PageHeader, Select, Textarea, Toggle } from "../components/ui";
import { GOOGLE_ENABLED } from "../lib/features";

const ALL_BACKENDS: { id: Backend; label: string; blurb: string; icon: typeof Laptop }[] = [
  { id: "local", label: "This PC", blurb: "Your Python, and your GPU if you have one. The agent may run commands here.", icon: Laptop },
  { id: "kaggle", label: "Kaggle", blurb: "Private notebooks in your Kaggle account. Nothing runs on this PC.", icon: Cloud },
  { id: "colab", label: "Colab", blurb: "Through your Google Drive", icon: Cloud },
];
const BACKENDS = ALL_BACKENDS.filter((b) => GOOGLE_ENABLED || b.id !== "colab");
const PERMISSIONS: PermissionMode[] = ["plan", "ask", "auto", "yolo"];
const DEFAULT_ACCELERATOR = KAGGLE_ACCELERATORS[0].id;
const SEP = "\u0001";
const MAX_MODELS = 200;

interface Form {
  name: string;
  path: string;
  runCommand: string;
  backend: Backend;
  kaggleGpu: boolean;
  accelerator: string;
  /** "" = the app default; else `${providerId}${SEP}${model}` (model may be "" = that provider's default). */
  model: string;
  permission: PermissionMode;
  instructions: string;
  effort: Effort;
  hfRepo: string;
  hfAutoPush: boolean;
  autoresearch: boolean;
}

function toForm(p: Project): Form {
  const s = p.settings ?? { kaggleGpu: false, instructions: "" };
  const perm = s.defaultPermission && PERMISSIONS.includes(s.defaultPermission) ? s.defaultPermission : "ask";
  return {
    name: p.name,
    path: p.path,
    runCommand: p.runCommand ?? "",
    backend: BACKENDS.some((b) => b.id === p.defaultBackend) ? p.defaultBackend : "local",
    kaggleGpu: !!s.kaggleGpu,
    accelerator: s.kaggleAccelerator && KAGGLE_ACCELERATORS.some((a) => a.id === s.kaggleAccelerator) ? s.kaggleAccelerator : DEFAULT_ACCELERATOR,
    model: s.defaultProviderId ? `${s.defaultProviderId}${SEP}${s.defaultModel ?? ""}` : "",
    permission: perm,
    instructions: s.instructions ?? "",
    effort: s.defaultEffort ?? "medium",
    hfRepo: s.hfRepo ?? "",
    hfAutoPush: !!s.hfAutoPush,
    autoresearch: !!s.defaultAutoresearch || (s.defaultPermission as string | null | undefined) === "autoresearch",
  };
}

function toSettings(f: Form, prev: Settings | undefined): Settings {
  const [providerId, model] = f.model ? f.model.split(SEP) : ["", ""];
  return {
    ...(prev ?? {}),
    defaultProviderId: providerId || null,
    defaultModel: providerId && model ? model : null,
    defaultPermission: f.permission,
    defaultAutoresearch: f.autoresearch,
    kaggleGpu: f.kaggleGpu,
    // Keep the accelerator even when GPU is off, so turning GPU back on restores the choice.
    kaggleAccelerator: f.accelerator || null,
    instructions: f.instructions.trim(),
    defaultEffort: f.effort,
    hfRepo: f.hfRepo.trim() || null,
    hfAutoPush: f.hfAutoPush,
  };
}

function Section({ title, description, children, tone }: { title: string; description?: ReactNode; children: ReactNode; tone?: "danger" }) {
  return (
    <section className="grid gap-x-8 gap-y-3 py-6 md:grid-cols-[200px_1fr]">
      <div>
        <h2 className={clsx("text-[13px] font-semibold", tone === "danger" ? "text-danger" : "text-fg")}>{title}</h2>
        {description && <p className="mt-1 text-xs leading-relaxed text-fg-muted">{description}</p>}
      </div>
      <div className="min-w-0 space-y-4">{children}</div>
    </section>
  );
}

function RadioCard({
  checked, onClick, icon: Icon, label, blurb,
}: { checked: boolean; onClick: () => void; icon?: typeof Laptop; label: string; blurb: string }) {
  return (
    <button
      type="button"
      role="radio"
      aria-checked={checked}
      onClick={onClick}
      className={clsx(
        "flex min-w-0 items-start gap-2.5 rounded-md border px-3 py-2.5 text-left transition-colors",
        checked ? "border-accent bg-accent/10" : "border-border hover:bg-surface-2",
      )}
    >
      {Icon ? (
        <Icon className={clsx("mt-0.5 size-4 shrink-0", checked ? "text-accent" : "text-fg-subtle")} aria-hidden />
      ) : (
        <span aria-hidden className={clsx("mt-1 flex size-3.5 shrink-0 items-center justify-center rounded-full border", checked ? "border-accent bg-accent" : "border-fg-subtle")}>
          {checked && <span className="size-1.5 rounded-full bg-accent-fg" />}
        </span>
      )}
      <span className="min-w-0">
        <span className="block text-sm font-medium text-fg">{label}</span>
        <span className="block text-[11px] leading-snug text-fg-muted">{blurb}</span>
      </span>
    </button>
  );
}

export default function ProjectSettings() {
  const project = useApp((s) => s.projects.find((p) => p.id === s.projectId) ?? null);
  if (!project) return null;
  return <ProjectSettingsForm key={project.id} project={project} />;
}

function ProjectSettingsForm({ project }: { project: Project }) {
  const [saved, setSaved] = useState<Form>(() => toForm(project));
  const [form, setForm] = useState<Form>(saved);
  const [saving, setSaving] = useState(false);
  const [justSaved, setJustSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [providers, setProviders] = useState<Provider[] | null>(null);
  const [appDefaultProvider, setAppDefaultProvider] = useState<string | null>(null);
  const [kaggle, setKaggle] = useState<KaggleStatus | null>(null);

  useEffect(() => {
    let alive = true;
    // Load each independently: the Kaggle check can take seconds (it runs the CLI)
    // and must not hold back the model list.
    api.listProviders().then((p) => { if (alive) setProviders(p); }, () => { if (alive) setProviders([]); });
    api.getSettings().then((s) => {
      if (!alive) return;
      const d = s["builtin.providerId"];
      setAppDefaultProvider(typeof d === "string" && d ? d : null);
    }, () => {});
    api.kaggleStatus().then((k) => { if (alive) setKaggle(k); }, () => {});
    return () => { alive = false; };
  }, []);

  const set = (patch: Partial<Form>) => { setForm((f) => ({ ...f, ...patch })); setJustSaved(false); };
  const dirty = JSON.stringify(form) !== JSON.stringify(saved);

  const nameError = !form.name.trim() ? "Give the project a name." : null;
  const pathError = !form.path.trim() ? "Choose the project folder." : null;
  const valid = !nameError && !pathError;

  const save = async (e?: FormEvent) => {
    e?.preventDefault();
    if (!valid || !dirty) return;
    setSaving(true);
    setError(null);
    try {
      // The research goal is edited on the Research page and by the agent: take the stored one.
      const fresh = (await api.listProjects().catch(() => [])).find((x) => x.id === project.id);
      const p = await api.saveProject({
        id: project.id,
        name: form.name.trim(),
        path: form.path.trim(),
        runCommand: form.runCommand.trim(),
        defaultBackend: form.backend,
        settings: { ...toSettings(form, project.settings), goal: fresh ? fresh.settings?.goal ?? null : project.settings?.goal ?? null },
      });
      // Refresh the sidebar and everyone reading the project; keep this form in sync.
      useApp.setState((s) => ({ projects: s.projects.map((x) => (x.id === p.id ? p : x)) }));
      const next = toForm(p);
      setSaved(next);
      setForm(next);
      setJustSaved(true);
    } catch (err) {
      setError(errText(err));
    } finally {
      setSaving(false);
    }
  };

  // Ctrl+S saves.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") { e.preventDefault(); void save(); }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <PageHeader title={`${project.name} settings`} subtitle="Only for this project" />
      <form onSubmit={save} className="flex min-h-0 flex-1 flex-col">
        <div className="min-h-0 flex-1 overflow-y-auto">
          <div className="mx-auto max-w-3xl divide-y divide-border px-6 pb-16">
            <BasicsSection form={form} set={set} nameError={nameError} pathError={pathError} savedPath={saved.path} />
            <ComputeSection form={form} set={set} kaggle={kaggle} />
            <AgentSection form={form} set={set} providers={providers} appDefaultProvider={appDefaultProvider} />
            <HubSection form={form} set={set} projectName={form.name} />
            <Section title="Instructions" description="Added to the agent's instructions in this project. Describe the goal, conventions, datasets or what not to touch.">
              <Textarea
                rows={7}
                value={form.instructions}
                onChange={(e) => set({ instructions: e.target.value })}
                placeholder={"e.g. The goal is to beat 0.82 validation accuracy.\nUse the data in ./data and never modify it.\nPrefer small smoke tests (1 epoch) before long runs."}
                aria-label="Project instructions for the agent"
              />
              <p className="text-[11px] text-fg-subtle">{form.instructions.trim() ? `${form.instructions.trim().length.toLocaleString()} characters` : "Optional."}</p>
            </Section>
            <DangerSection project={project} />
          </div>
        </div>

        <div className="flex items-center gap-3 border-t border-border bg-surface px-6 py-3">
          <div className="min-w-0 flex-1 text-xs">
            {error ? (
              <ErrorNote error={error} />
            ) : !valid ? (
              <span className="text-danger">{nameError ?? pathError}</span>
            ) : dirty ? (
              <span className="text-fg-muted">You have unsaved changes.</span>
            ) : justSaved ? (
              <span className="inline-flex items-center gap-1 text-good"><Check className="size-3.5" /> Saved. New chats and runs in this project use these settings.</span>
            ) : (
              <span className="text-fg-subtle">All changes saved.</span>
            )}
          </div>
          {dirty && <Button type="button" variant="ghost" onClick={() => { setForm(saved); setError(null); }} disabled={saving}>Discard</Button>}
          <Button type="submit" variant="primary" loading={saving} disabled={!dirty || !valid}>Save</Button>
        </div>
      </form>
    </div>
  );
}

// ---------- sections ----------

type SetForm = (patch: Partial<Form>) => void;

function BasicsSection({
  form, set, nameError, pathError, savedPath,
}: { form: Form; set: SetForm; nameError: string | null; pathError: string | null; savedPath: string }) {
  const [msg, setMsg] = useState<string | null>(null);
  const browse = async () => {
    setMsg(null);
    try {
      const picked = await openDialog({ directory: true, multiple: false, title: "Choose the project folder", defaultPath: form.path || undefined });
      if (typeof picked === "string" && picked) set({ path: picked });
    } catch (e) {
      setMsg(`Could not open the folder picker: ${errText(e)}. Type the path instead.`);
    }
  };
  const openFolder = async () => {
    setMsg(null);
    try { await openPath(savedPath); } catch (e) { setMsg(`Could not open the folder: ${errText(e)}`); }
  };
  return (
    <Section title="Basics" description="The project's name, the folder the agent works in, and what a run executes by default.">
      <Field label="Name">
        <Input value={form.name} onChange={(e) => set({ name: e.target.value })} aria-invalid={!!nameError} className={nameError ? "border-danger/60" : undefined} />
      </Field>
      <Field label="Folder" hint="Each run copies this folder first, so your files stay as they are.">
        <div className="flex gap-2">
          <Input
            value={form.path}
            onChange={(e) => set({ path: e.target.value })}
            className={clsx("font-mono text-xs", pathError && "border-danger/60")}
            spellCheck={false}
            aria-invalid={!!pathError}
          />
          <Button type="button" onClick={() => void browse()}>Change</Button>
          <Button type="button" variant="ghost" onClick={() => void openFolder()} disabled={!savedPath} title="Open the folder in File Explorer">
            <FolderOpen className="size-4" /> Open folder
          </Button>
        </div>
      </Field>
      {msg && <ErrorNote error={msg} />}
      <Field label="Run command" hint={<>Used when a run doesn't name its own command. Scripts can report metrics by printing <code className="font-mono">{'::lf:: {"step": 1, "loss": 0.9}'}</code>.</>}>
        <Input value={form.runCommand} onChange={(e) => set({ runCommand: e.target.value })} placeholder="python train.py" className="font-mono text-xs" spellCheck={false} />
      </Field>
    </Section>
  );
}

function ComputeSection({ form, set, kaggle }: { form: Form; set: SetForm; kaggle: KaggleStatus | null }) {
  const isKaggle = form.backend === "kaggle";
  return (
    <Section
      title="Environment"
      description="Where this project runs. With Kaggle, nothing runs on this PC: the agent gets no local shell and every run, check and install happens in a Kaggle notebook."
    >
      <div role="radiogroup" aria-label="Where runs go by default" className={clsx("grid gap-2", BACKENDS.length === 3 ? "grid-cols-3" : "grid-cols-2")}>
        {BACKENDS.map((b) => (
          <RadioCard key={b.id} checked={form.backend === b.id} onClick={() => set({ backend: b.id })} icon={b.icon} label={b.label} blurb={b.blurb} />
        ))}
      </div>
      {isKaggle && (
        <div className="space-y-3 rounded-lg bg-surface-2/70 p-3">
          {kaggle && !kaggle.configured && (
            <div className="flex items-center gap-2 text-xs text-warn">
              <span className="flex-1">Your Kaggle account is not connected yet.</span>
              <button type="button" className="text-accent hover:underline" onClick={() => useApp.getState().openSettings("compute")}>Connect Kaggle</button>
            </div>
          )}
          <label className="flex items-center justify-between gap-3">
            <span className="min-w-0">
              <span className="block text-sm text-fg">Use a GPU</span>
              <span className="block text-[11px] text-fg-muted">GPU runs use your weekly Kaggle GPU time (about 30 h a week). CPU runs use none.</span>
            </span>
            <Toggle checked={form.kaggleGpu} onChange={(v) => set({ kaggleGpu: v })} label="Use a Kaggle GPU" />
          </label>
          {form.kaggleGpu && (
            <Field label="GPU type" hint="2 × T4 is Kaggle's standard GPU. L4 availability depends on your account.">
              <Select value={form.accelerator} onChange={(e) => set({ accelerator: e.target.value })} className="max-w-xs">
                {KAGGLE_ACCELERATORS.map((a) => <option key={a.id} value={a.id}>{a.label}</option>)}
              </Select>
            </Field>
          )}
        </div>
      )}
    </Section>
  );
}

function AgentSection({
  form, set, providers, appDefaultProvider,
}: { form: Form; set: SetForm; providers: Provider[] | null; appDefaultProvider: string | null }) {
  const enabled = useMemo(() => (providers ?? []).filter((p) => p.enabled), [providers]);
  const appDefault = enabled.find((p) => p.id === appDefaultProvider) ?? enabled[0] ?? null;
  const known = !form.model || !providers || enabled.some((p) => form.model.startsWith(`${p.id}${SEP}`));
  return (
    <Section title="Agent defaults" description="What new chats in this project start with. Each chat can still change them next to the message box.">
      <Field
        label="Model"
        hint={enabled.length === 0 && providers
          ? <>No model provider yet. <button type="button" className="text-accent hover:underline" onClick={() => useApp.getState().openSettings("providers")}>Add one in Settings</button>.</>
          : "Models come from the providers in Settings → Models."}
      >
        <Select value={form.model} onChange={(e) => set({ model: e.target.value })} disabled={!providers} className="max-w-md">
          <option value="">
            Same as the app{appDefault ? ` (${appDefault.name}${appDefault.defaultModel ? ` · ${appDefault.defaultModel}` : ""})` : ""}
          </option>
          {!known && <option value={form.model}>{form.model.split(SEP)[1] || "Saved model"} (provider removed or disabled)</option>}
          {enabled.map((p) => {
            const models = [...new Set([...(p.defaultModel ? [p.defaultModel] : []), ...p.models])].slice(0, MAX_MODELS);
            return (
              <optgroup key={p.id} label={p.name}>
                <option value={`${p.id}${SEP}`}>{p.name}: its default model{p.defaultModel ? ` (${p.defaultModel})` : ""}</option>
                {models.map((m) => <option key={m} value={`${p.id}${SEP}${m}`}>{m}</option>)}
              </optgroup>
            );
          })}
        </Select>
      </Field>
      <div className="space-y-1.5">
        <div className="text-xs font-medium text-fg-muted" id="lf-perm">Permission</div>
        <div role="radiogroup" aria-labelledby="lf-perm" className="grid gap-2 sm:grid-cols-2 xl:grid-cols-4">
          {PERMISSIONS.map((m) => (
            <RadioCard key={m} checked={form.permission === m} onClick={() => set({ permission: m })} label={PERMISSION_INFO[m].label} blurb={PERMISSION_INFO[m].hint} />
          ))}
        </div>
        <label className="flex items-center gap-2.5 pt-2 text-xs text-fg">
          <Switch on={form.autoresearch} onChange={(v) => set({ autoresearch: v })} label="Start new chats with AutoResearch on" />
          Start new chats with AutoResearch on
        </label>
        <div className="space-y-1.5 pt-2">
          <div className="text-xs font-medium text-fg-muted" id="lf-effort">Effort</div>
          <div role="radiogroup" aria-labelledby="lf-effort" className="flex flex-wrap gap-1.5">
            {(Object.keys(EFFORT_INFO) as Effort[]).map((e) => (
              <button
                key={e}
                type="button"
                role="radio"
                aria-checked={form.effort === e}
                title={EFFORT_INFO[e].hint}
                onClick={() => set({ effort: e })}
                className={clsx(
                  "rounded-md border px-2.5 py-1 text-xs transition-colors",
                  form.effort === e ? "border-accent/60 bg-accent/10 font-medium text-fg" : "border-border text-fg-muted hover:bg-surface-2",
                )}
              >
                {EFFORT_INFO[e].label}
              </button>
            ))}
          </div>
          <p className="text-[11px] text-fg-muted">{EFFORT_INFO[form.effort].hint}</p>
        </div>
        {form.permission === "yolo" && (
          <p className="text-[11px] text-warn">YOLO never asks: the agent can run any shell command and spend Kaggle GPU time on its own.</p>
        )}
      </div>
    </Section>
  );
}

function HubSection({ form, set, projectName }: { form: Form; set: SetForm; projectName: string }) {
  const [hf, setHf] = useState<HfStatus | null>(null);
  useEffect(() => { api.hfStatus().then(setHf, () => setHf(null)); }, []);
  const slug = projectName.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60) || "project";
  const fallback = hf?.user ? `${hf.user}/labforge-${slug}` : "you/labforge-" + slug;
  return (
    <Section
      title="Hugging Face Hub"
      description="Keep runs reproducible: code snapshot, run card, metrics, log and checkpoints go to runs/<run id>/ in this repo."
    >
      {hf && !hf.configured && (
        <div className="flex items-center gap-2 text-xs text-warn">
          <span className="flex-1">Your Hugging Face account is not connected yet.</span>
          <button type="button" className="text-accent hover:underline" onClick={() => useApp.getState().openSettings("huggingface")}>Connect Hugging Face</button>
        </div>
      )}
      <Field label="Repository" hint={<>owner/name. Leave empty to use <code className="font-mono">{fallback}</code> (created on the first push).</>}>
        <Input value={form.hfRepo} onChange={(e) => set({ hfRepo: e.target.value })} placeholder={fallback} spellCheck={false} className="max-w-md font-mono text-xs" />
      </Field>
      <label className="flex items-center justify-between gap-3">
        <span className="min-w-0">
          <span className="block text-sm text-fg">Push successful runs automatically</span>
          <span className="block text-[11px] text-fg-muted">When a run succeeds, LabForge uploads it. Outputs over 20 GB are skipped (push them from the run page).</span>
        </span>
        <Toggle checked={form.hfAutoPush} onChange={(v) => set({ hfAutoPush: v })} label="Push successful runs automatically" />
      </label>
    </Section>
  );
}

function DangerSection({ project }: { project: Project }) {
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const remove = async () => {
    setBusy(true);
    setError(null);
    try {
      await api.deleteProject(project.id);
      try { localStorage.removeItem("lf.project"); } catch { /* ignore */ }
      useApp.setState({ chatId: null, runId: null, projectId: null });
      await useApp.getState().refreshProjects();
      useApp.getState().closeProject();
    } catch (e) {
      setError(errText(e));
      setBusy(false);
    }
  };
  return (
    <Section tone="danger" title="Danger zone" description="Removing the project deletes its chats and run history from LabForge. The project folder and your files stay on disk.">
      {confirm ? (
        <div className="space-y-2 rounded-lg border border-danger/30 bg-danger/5 p-3">
          <p className="text-sm text-fg">Remove “{project.name}” from LabForge?</p>
          <p className="text-xs text-fg-muted">Its chats and run history are deleted and cannot be restored. Nothing in <span className="font-mono">{project.path}</span> is touched.</p>
          <div className="flex gap-2 pt-1">
            <Button type="button" variant="danger" loading={busy} onClick={() => void remove()}>Remove project</Button>
            <Button type="button" variant="ghost" onClick={() => setConfirm(false)} disabled={busy} autoFocus>Keep it</Button>
          </div>
          <ErrorNote error={error} />
        </div>
      ) : (
        <div>
          <Button type="button" variant="danger" onClick={() => setConfirm(true)}><Trash2 className="size-3.5" /> Remove project…</Button>
        </div>
      )}
    </Section>
  );
}
