// Create a project: a name, a folder, and optionally a run command and where runs go.
// Everything else (agent defaults, instructions, removing the project) lives in Project settings.
import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from "react";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { Cloud, FolderOpen, Laptop, X } from "lucide-react";
import clsx from "clsx";
import { api, errText, type Backend, type Project, type ProjectSettings } from "../lib/api";
import { Button, ErrorNote, Field, Input, Toggle } from "./ui";
import { GOOGLE_ENABLED } from "../lib/features";

/** Accessible modal shell: backdrop, Escape to close, focus moved inside, Tab kept inside, focus restored on close. */
export function Modal({
  title, onClose, children, footer, width = "max-w-lg",
}: { title: ReactNode; onClose: () => void; children: ReactNode; footer?: ReactNode; width?: string }) {
  const panel = useRef<HTMLDivElement>(null);
  const titleId = useId();
  // Keep the latest onClose so the Escape listener (registered once) never calls a stale closure.
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  useEffect(() => {
    const before = document.activeElement as HTMLElement | null;
    const focusables = () =>
      Array.from(panel.current?.querySelectorAll<HTMLElement>(
        'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
      ) ?? []).filter((el) => el.offsetParent !== null || el === document.activeElement);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") { e.stopPropagation(); closeRef.current(); return; }
      if (e.key !== "Tab" || !panel.current) return;
      const list = focusables();
      if (!list.length) return;
      const first = list[0], last = list[list.length - 1];
      const inside = panel.current.contains(document.activeElement);
      if (e.shiftKey && (document.activeElement === first || !inside)) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && (document.activeElement === last || !inside)) { e.preventDefault(); first.focus(); }
    };
    window.addEventListener("keydown", onKey);
    const el = panel.current?.querySelector<HTMLElement>("[autofocus], input, select, textarea, button[data-autofocus]");
    el?.focus();
    return () => {
      window.removeEventListener("keydown", onKey);
      if (before && document.contains(before)) before.focus();
    };
  }, []);
  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4 animate-lf-fade"
      onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}
    >
      <div ref={panel} role="dialog" aria-modal="true" aria-labelledby={titleId} className={`w-full ${width} rounded-lg border border-border bg-surface shadow-pop`}>
        <div className="flex items-center justify-between border-b border-border px-5 py-3">
          <h2 id={titleId} className="text-sm font-semibold text-fg">{title}</h2>
          <button type="button" onClick={onClose} aria-label="Close" className="rounded p-1 text-fg-subtle hover:bg-surface-2 hover:text-fg">
            <X className="size-4" />
          </button>
        </div>
        <div className="max-h-[70vh] overflow-y-auto px-5 py-4">{children}</div>
        {footer && <div className="flex items-center gap-2 border-t border-border px-5 py-3">{footer}</div>}
      </div>
    </div>
  );
}

const ALL_BACKENDS: { id: Backend; label: string; blurb: string; icon: typeof Laptop }[] = [
  { id: "local", label: "This PC", blurb: "Uses your Python and GPU", icon: Laptop },
  { id: "kaggle", label: "Kaggle", blurb: "Free cloud notebooks", icon: Cloud },
  { id: "colab", label: "Colab", blurb: "Through your Google Drive", icon: Cloud },
];
const BACKENDS = ALL_BACKENDS.filter((b) => GOOGLE_ENABLED || b.id !== "colab");

const EMPTY_SETTINGS: ProjectSettings = { kaggleGpu: false, instructions: "" };

function baseName(path: string) {
  const parts = path.replace(/[\\/]+$/, "").split(/[\\/]/);
  return parts[parts.length - 1] || "";
}

/** New project (or quick edit of the basics when `project` is given; settings are kept). */
export default function ProjectDialog({
  onClose, onSaved, project,
}: { onClose: () => void; onSaved: (p: Project) => void; project?: Project }) {
  const editing = !!project;
  const [name, setName] = useState(project?.name ?? "");
  const [path, setPath] = useState(project?.path ?? "");
  const [runCommand, setRunCommand] = useState(project?.runCommand ?? "");
  const [backend, setBackend] = useState<Backend>(project?.defaultBackend ?? "local");
  const [kaggleGpu, setKaggleGpu] = useState(project?.settings?.kaggleGpu ?? false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const browse = async () => {
    setError(null);
    try {
      const picked = await openDialog({ directory: true, multiple: false, title: "Choose the project folder", defaultPath: path || undefined });
      if (typeof picked === "string" && picked) {
        setPath(picked);
        if (!name.trim()) setName(baseName(picked));
      }
    } catch (e) {
      setError(`Could not open the folder picker: ${errText(e)}. Type the path instead.`);
    }
  };

  const submit = async (e?: FormEvent) => {
    e?.preventDefault();
    const n = name.trim(), p = path.trim();
    if (!n) return setError("Give the project a name.");
    if (!p) return setError("Choose the project folder (Browse) or type its full path, for example C:\\research\\my-model.");
    setSaving(true);
    setError(null);
    try {
      const base = project?.settings ?? EMPTY_SETTINGS;
      const settingsChanged = base.kaggleGpu !== kaggleGpu;
      const saved = await api.saveProject({
        id: project?.id, name: n, path: p, runCommand: runCommand.trim(), defaultBackend: backend,
        // Omitting settings keeps the current ones; send them only when the GPU choice changed.
        settings: settingsChanged ? { ...base, kaggleGpu } : undefined,
      });
      onSaved(saved);
    } catch (err) {
      setError(errText(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal
      title={editing ? "Edit project" : "New project"}
      onClose={onClose}
      footer={
        <>
          <div className="flex-1" />
          <Button variant="ghost" onClick={onClose}>Cancel</Button>
          <Button variant="primary" loading={saving} onClick={() => submit()}>{editing ? "Save" : "Create project"}</Button>
        </>
      }
    >
      <form onSubmit={submit} className="space-y-4">
        <Field label="Folder" hint="The agent works inside this folder. Each run copies it first, so your files stay as they are.">
          <div className="flex gap-2">
            <Input value={path} onChange={(e) => setPath(e.target.value)} placeholder="C:\research\my-model" className="font-mono text-xs" spellCheck={false} autoFocus={!editing} />
            <Button type="button" onClick={browse}><FolderOpen className="size-4" /> Browse</Button>
          </div>
        </Field>
        <Field label="Name">
          <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. nanoGPT ablations" autoFocus={editing} />
        </Field>
        <Field label="Run command (optional)" hint="What a run executes by default. You can change it for each run.">
          <Input value={runCommand} onChange={(e) => setRunCommand(e.target.value)} placeholder="python train.py" className="font-mono text-xs" spellCheck={false} />
        </Field>
        <div className="space-y-1.5">
          <div className="text-xs font-medium text-fg-muted" id="lf-proj-where">Where runs go by default</div>
          <div role="radiogroup" aria-labelledby="lf-proj-where" className={clsx("grid gap-2", BACKENDS.length === 3 ? "grid-cols-3" : "grid-cols-2")}>
            {BACKENDS.map((b) => (
              <button
                key={b.id}
                type="button"
                role="radio"
                aria-checked={backend === b.id}
                onClick={() => setBackend(b.id)}
                className={clsx(
                  "flex min-w-0 items-start gap-2 rounded-md border px-3 py-2 text-left transition-colors",
                  backend === b.id ? "border-accent bg-accent/10" : "border-border hover:bg-surface-2",
                )}
              >
                <b.icon className={clsx("mt-0.5 size-4 shrink-0", backend === b.id ? "text-accent" : "text-fg-subtle")} aria-hidden />
                <span className="min-w-0">
                  <span className="block text-sm font-medium text-fg">{b.label}</span>
                  <span className="block truncate text-[11px] text-fg-muted">{b.blurb}</span>
                </span>
              </button>
            ))}
          </div>
          {backend === "kaggle" && (
            <label className="flex items-center justify-between gap-3 rounded-md bg-surface-2/70 px-3 py-2">
              <span className="min-w-0">
                <span className="block text-sm text-fg">Use a Kaggle GPU</span>
                <span className="block text-[11px] text-fg-muted">GPU runs use your weekly Kaggle GPU time. You can pick the GPU type in Project settings.</span>
              </span>
              <Toggle checked={kaggleGpu} onChange={setKaggleGpu} label="Use a Kaggle GPU" />
            </label>
          )}
          <p className="text-[11px] text-fg-subtle">You can change this later, and for each run.</p>
        </div>
        <ErrorNote error={error} />
        {/* Enter in any field submits. */}
        <button type="submit" className="hidden" aria-hidden tabIndex={-1} />
      </form>
    </Modal>
  );
}
