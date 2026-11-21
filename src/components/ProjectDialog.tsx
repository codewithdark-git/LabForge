// Create / edit / delete a project (a folder plus a default run command and backend).
import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from "react";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { FolderOpen, Trash2, X } from "lucide-react";
import { api, errText, type Backend, type Project } from "../lib/api";
import { useApp } from "../lib/store";
import { Button, ErrorNote, Field, Input, Select } from "./ui";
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

const ALL_BACKENDS: { id: Backend; label: string }[] = [
  { id: "local", label: "Local (this machine)" },
  { id: "kaggle", label: "Kaggle notebook" },
  { id: "colab", label: "Google Colab (via Drive)" },
];
const BACKENDS = ALL_BACKENDS.filter((b) => GOOGLE_ENABLED || b.id !== "colab");

function baseName(path: string) {
  const parts = path.replace(/[\\/]+$/, "").split(/[\\/]/);
  return parts[parts.length - 1] || "";
}

export default function ProjectDialog({
  onClose, onSaved, project,
}: { onClose: () => void; onSaved: (p: Project) => void; project?: Project }) {
  const editing = !!project;
  const [name, setName] = useState(project?.name ?? "");
  const [path, setPath] = useState(project?.path ?? "");
  const [runCommand, setRunCommand] = useState(project?.runCommand ?? "");
  const [backend, setBackend] = useState<Backend>(project?.defaultBackend ?? "local");
  const [saving, setSaving] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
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
    if (!p) return setError("Choose the project folder (Browse…) or type its full path, e.g. C:\\research\\my-model.");
    setSaving(true);
    setError(null);
    try {
      const saved = await api.saveProject({ id: project?.id, name: n, path: p, runCommand: runCommand.trim(), defaultBackend: backend });
      onSaved(saved);
    } catch (err) {
      setError(errText(err));
    } finally {
      setSaving(false);
    }
  };

  const doDelete = async () => {
    if (!project) return;
    setDeleting(true);
    setError(null);
    try {
      await api.deleteProject(project.id);
      const wasCurrent = useApp.getState().projectId === project.id;
      onClose();
      await useApp.getState().refreshProjects();
      // The open chat/run belonged to the deleted project; let the next project pick its own.
      if (wasCurrent) useApp.setState({ chatId: null, runId: null });
    } catch (err) {
      setError(errText(err));
      setDeleting(false);
    }
  };

  return (
    <Modal
      title={editing ? "Edit project" : "New project"}
      onClose={onClose}
      footer={
        <>
          {editing && (confirmDelete ? (
            <div className="flex items-center gap-2">
              <span className="text-xs text-danger">Delete project, its chats and runs? Files on disk are kept.</span>
              <Button size="sm" variant="danger" loading={deleting} onClick={doDelete}>Delete</Button>
              <Button size="sm" variant="ghost" onClick={() => setConfirmDelete(false)} disabled={deleting}>Keep</Button>
            </div>
          ) : (
            <Button size="sm" variant="ghost" className="text-danger hover:text-danger" onClick={() => setConfirmDelete(true)}>
              <Trash2 className="size-3.5" /> Delete
            </Button>
          ))}
          <div className="flex-1" />
          <Button variant="ghost" onClick={onClose}>Cancel</Button>
          <Button variant="primary" loading={saving} onClick={() => submit()}>{editing ? "Save" : "Create project"}</Button>
        </>
      }
    >
      <form onSubmit={submit} className="space-y-4">
        <Field label="Name">
          <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. nanoGPT ablations" autoFocus />
        </Field>
        <Field label="Folder" hint="Agents work inside this folder. Each run snapshots it.">
          <div className="flex gap-2">
            <Input value={path} onChange={(e) => setPath(e.target.value)} placeholder="C:\research\my-model" className="font-mono text-xs" spellCheck={false} />
            <Button type="button" onClick={browse}><FolderOpen className="size-4" /> Browse…</Button>
          </div>
        </Field>
        <Field label="Run command" hint={<>Default command for runs. Scripts should print metrics as <code className="font-mono">{'::lf:: {"step": 1, "loss": 0.9}'}</code>.</>}>
          <Input value={runCommand} onChange={(e) => setRunCommand(e.target.value)} placeholder="python train.py" className="font-mono text-xs" spellCheck={false} />
        </Field>
        <Field label="Default backend">
          <Select value={backend} onChange={(e) => setBackend(e.target.value as Backend)}>
            {BACKENDS.map((b) => <option key={b.id} value={b.id}>{b.label}</option>)}
          </Select>
        </Field>
        <ErrorNote error={error} />
        {/* Enter in any field submits. */}
        <button type="submit" className="hidden" aria-hidden tabIndex={-1} />
      </form>
    </Modal>
  );
}
