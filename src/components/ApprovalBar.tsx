// Tool approval, docked above the composer's text box. Shows the oldest pending call of the chat in
// plain language ("Run `python train.py` on Kaggle · GPU 2 × T4"), with an expandable preview of
// the full input (a diff for edits). Enter approves (when the message box is empty), Esc denies.
import { Fragment, useEffect, useRef, useState, type ReactNode } from "react";
import clsx from "clsx";
import { Check, ChevronDown, ChevronRight, FilePen, FilePlus, FlaskConical, ShieldQuestion, SquareTerminal, Wrench, X } from "lucide-react";
import { KAGGLE_ACCELERATORS, api, errText, type Part, type Project } from "../lib/api";
import { Button, ErrorNote, Kbd } from "./ui";

export type ToolPart = Extract<Part, { type: "tool" }>;

type Obj = Record<string, unknown>;
function parse(input: string): Obj | string {
  try {
    const v = JSON.parse(input);
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : input;
  } catch { return input; }
}
const str = (o: Obj, ...keys: string[]) => {
  for (const k of keys) { const v = o[k]; if (typeof v === "string" && v.trim()) return v; }
  return "";
};
const oneLine = (s: string, max = 80) => {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > max ? t.slice(0, max - 1) + "…" : t;
};
const lines = (s: string) => (s ? s.replace(/\r\n/g, "\n").split("\n") : []);

/** Changed lines of an edit: common leading/trailing lines are context, the rest is -/+. */
function lineDiff(oldText: string, newText: string) {
  const a = lines(oldText), b = lines(newText);
  let pre = 0;
  while (pre < a.length && pre < b.length && a[pre] === b[pre]) pre++;
  let suf = 0;
  while (suf < a.length - pre && suf < b.length - pre && a[a.length - 1 - suf] === b[b.length - 1 - suf]) suf++;
  const removed = a.slice(pre, a.length - suf), added = b.slice(pre, b.length - suf);
  return { before: a.slice(Math.max(0, pre - 3), pre), removed, added, after: a.slice(a.length - suf, a.length - suf + 3) };
}

function gpuLabel(id: string) {
  const a = KAGGLE_ACCELERATORS.find((x) => x.id === id);
  return a ? a.label.replace(/\s*\(.*\)\s*$/, "") : id;
}

/** True / "true" / "1" / "yes" (any case, trimmed), like builtin.rs arg_bool. Undefined when absent or unreadable. */
function argBool(o: Obj, key: string): boolean | undefined {
  const v = o[key];
  if (typeof v === "boolean") return v;
  if (typeof v === "string") return ["true", "1", "yes"].includes(v.trim().toLowerCase());
  return undefined;
}

/**
 * Where a launch_run call runs and whether it uses a Kaggle GPU, resolved exactly like the backend
 * (builtin.rs effective_backend + launch_input, compute::effective_gpu / effective_accelerator):
 * an explicit "gpu" wins; otherwise on Kaggle a non-empty "accelerator" or the project's Kaggle GPU
 * setting turns the GPU on.
 */
function launchPlan(o: Obj, project: Project | null) {
  const backend = (str(o, "backend") || project?.defaultBackend || "local").trim().toLowerCase();
  const accArg = str(o, "accelerator").trim();
  const explicit = argBool(o, "gpu");
  const gpu = backend === "kaggle" && (explicit ?? (!!accArg || !!project?.settings?.kaggleGpu));
  const accelerator = accArg || project?.settings?.kaggleAccelerator?.trim() || "NvidiaTeslaT4";
  return { backend, gpu, accelerator };
}

interface Described { icon: typeof Wrench; text: ReactNode; plain: string; risky?: boolean }

/** Plain-language summary of what approving this call will do. */
export function describeTool(part: ToolPart, project: Project | null): Described {
  const v = parse(part.input);
  const o: Obj = typeof v === "string" ? {} : v;
  const name = part.name.toLowerCase();
  const code = (s: string) => <code className="rounded bg-surface-2 px-1 py-px font-mono text-[0.92em]">{oneLine(s)}</code>;

  if (name === "launch_run") {
    const { backend, gpu, accelerator } = launchPlan(o, project);
    const cmd = str(o, "command") || project?.runCommand || "the project's run command";
    if (backend === "kaggle") {
      const where = gpu ? `Kaggle · GPU ${gpuLabel(accelerator)}` : "Kaggle · CPU only";
      return { icon: FlaskConical, risky: gpu, text: <>Run {code(cmd)} on {where}</>, plain: `Run ${cmd} on ${where}` };
    }
    if (backend === "local") return { icon: FlaskConical, text: <>Run on this PC: {code(cmd)}</>, plain: `Run on this PC: ${cmd}` };
    const label = backend.charAt(0).toUpperCase() + backend.slice(1);
    return { icon: FlaskConical, text: <>Run {code(cmd)} on {label}</>, plain: `Run ${cmd} on ${label}` };
  }
  if (/shell|bash|exec|command|powershell/.test(name)) {
    const cmd = str(o, "command", "cmd") || (typeof v === "string" ? v : "");
    return { icon: SquareTerminal, risky: true, text: <>Run shell command: {code(cmd || "(empty)")}</>, plain: `Run shell command: ${cmd}` };
  }
  const path = str(o, "path", "file_path", "filePath");
  if (/edit|patch|replace/.test(name) && path) {
    const oldT = str(o, "old_text", "old_string", "oldText");
    const newT = typeof o.new_text === "string" ? o.new_text : typeof o.new_string === "string" ? o.new_string : str(o, "newText");
    const d = lineDiff(oldT, newT as string);
    const counts = oldT || newT ? <span className="tabular text-fg-muted"> (<span className="text-good">+{d.added.length}</span> <span className="text-danger">−{d.removed.length}</span>)</span> : null;
    return { icon: FilePen, text: <>Edit <span className="font-mono">{path}</span>{counts}</>, plain: `Edit ${path} (+${d.added.length} −${d.removed.length})` };
  }
  if (/write|create/.test(name) && path) {
    const n = lines(str(o, "content")).length;
    return {
      icon: FilePlus,
      text: <>Create or overwrite <span className="font-mono">{path}</span>{n ? <span className="tabular text-fg-muted"> · {n} line{n === 1 ? "" : "s"}</span> : null}</>,
      plain: `Create or overwrite ${path}`,
    };
  }
  const first = typeof v === "string" ? v : str(o, ...Object.keys(o));
  return { icon: Wrench, text: <>Use {code(part.name)}{first ? <> : <span className="text-fg-muted">{oneLine(first, 60)}</span></> : null}</>, plain: `Use ${part.name}` };
}

function Preview({ part, project }: { part: ToolPart; project: Project | null }) {
  const v = parse(part.input);
  const pre = "max-h-56 overflow-auto whitespace-pre-wrap break-words rounded-md bg-surface-2 p-2 font-mono text-[11px] leading-relaxed text-fg";
  if (typeof v === "string") return <pre className={pre}>{v || "(empty)"}</pre>;
  const name = part.name.toLowerCase();
  const oldT = str(v, "old_text", "old_string", "oldText");
  const newT = str(v, "new_text", "new_string", "newText");
  if (/edit|patch|replace/.test(name) && (oldT || newT)) {
    const d = lineDiff(oldT, newT);
    return (
      <div className={clsx(pre, "whitespace-pre")}>
        {d.before.map((l, i) => <div key={`b${i}`} className="text-fg-subtle">{"  "}{l}</div>)}
        {d.removed.map((l, i) => <div key={`r${i}`} className="bg-danger/10 text-danger">- {l}</div>)}
        {d.added.map((l, i) => <div key={`a${i}`} className="bg-good/10 text-good">+ {l}</div>)}
        {d.after.map((l, i) => <div key={`f${i}`} className="text-fg-subtle">{"  "}{l}</div>)}
      </div>
    );
  }
  if (/write|create/.test(name) && typeof v.content === "string") return <pre className={pre}>{v.content || "(empty file)"}</pre>;
  if (name === "launch_run") {
    const { backend, gpu, accelerator } = launchPlan(v, project);
    const rows: [string, string][] = [
      ["Where", backend === "local" ? "This PC" : backend === "kaggle" ? "Kaggle" : backend],
      ["Command", str(v, "command") || project?.runCommand || "(project default)"],
    ];
    if (backend === "kaggle") {
      rows.push(["Accelerator", gpu ? gpuLabel(accelerator) + " (uses your weekly GPU quota)" : "CPU only"]);
    }
    if (str(v, "note")) rows.push(["Note", str(v, "note")]);
    return (
      <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 rounded-md bg-surface-2 p-2 text-[11px]">
        {rows.map(([k, val]) => (<Fragment key={k}><dt className="text-fg-subtle">{k}</dt><dd className="break-words font-mono text-fg">{val}</dd></Fragment>))}
      </dl>
    );
  }
  let text = part.input;
  try { text = JSON.stringify(v, null, 2); } catch { /* keep raw */ }
  return <pre className={pre}>{text}</pre>;
}

const ARM_MS = 400;

function isTypingTarget(t: EventTarget | null) {
  if (!(t instanceof HTMLElement)) return false;
  if (t.isContentEditable) return true;
  if (t instanceof HTMLTextAreaElement || t instanceof HTMLInputElement) return t.value.trim().length > 0;
  return false;
}

export default function ApprovalBar({
  chatId, pending, project,
}: { chatId: string; pending: ToolPart[]; project: Project | null }) {
  const part = pending[0];
  if (!part) return null;
  return <ApprovalItem key={`${chatId}:${part.id}`} chatId={chatId} part={part} index={1} total={pending.length} project={project} />;
}

function ApprovalItem({
  chatId, part, index, total, project,
}: { chatId: string; part: ToolPart; index: number; total: number; project: Project | null }) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState<"yes" | "no" | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const root = useRef<HTMLDivElement>(null);
  const d = describeTool(part, project);
  const Icon = d.icon;

  const decide = async (approved: boolean) => {
    if (busy) return;
    setBusy(approved ? "yes" : "no");
    setErr(null);
    try {
      const ok = await api.approveTool(chatId, part.id, approved);
      if (!ok) setErr("This request is no longer active (the turn may have ended or been stopped).");
    } catch (e) {
      setErr(errText(e));
    } finally {
      setBusy(null);
    }
  };
  const decideRef = useRef(decide);
  decideRef.current = decide;
  // Keys pressed before this request appeared (a held or double Enter from the previous approval)
  // must not decide it.
  const mountedAt = useRef(0);

  useEffect(() => {
    mountedAt.current = performance.now();
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.ctrlKey || e.altKey || e.metaKey || e.shiftKey || e.isComposing) return;
      if (e.key !== "Enter" && e.key !== "Escape") return;
      if (e.repeat || performance.now() - mountedAt.current < ARM_MS) return;
      if (document.querySelector("[role=dialog], [role=menu]")) return;
      const t = e.target as HTMLElement | null;
      if (e.key === "Enter") {
        // Enter approves only from the bar itself or the (empty) message box of this composer.
        const composer = root.current?.closest("[data-composer]");
        if (!t || !(root.current?.contains(t) || (composer?.contains(t) && t instanceof HTMLTextAreaElement))) return;
        if (isTypingTarget(t)) return;
        if (t.closest("button")) return; // a focused button handles Enter itself
        e.preventDefault();
        decideRef.current(true);
      } else if (e.key === "Escape") {
        if (t && t.closest("select")) return;
        e.preventDefault();
        decideRef.current(false);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  return (
    <div
      ref={root}
      role="region"
      aria-label="Approval needed"
      className="animate-lf-fade mb-2 rounded-lg border border-warn/40 bg-warn/5"
    >
      <div className="flex items-start gap-2.5 px-3 pt-2.5">
        <ShieldQuestion className="mt-0.5 size-4 shrink-0 text-warn" />
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2 text-[11px] text-fg-muted">
            <span className="font-medium text-warn">The agent wants to</span>
            {total > 1 && <span className="tabular">{index} of {total}</span>}
          </div>
          <div className="mt-0.5 flex min-w-0 items-start gap-1.5 text-sm text-fg">
            <Icon className="mt-0.5 size-3.5 shrink-0 text-fg-muted" />
            <span className="min-w-0 break-words" title={d.plain}>{d.text}</span>
          </div>
        </div>
      </div>
      {open && <div className="px-3 pt-2"><Preview part={part} project={project} /></div>}
      {err && <div className="px-3 pt-2"><ErrorNote error={err} /></div>}
      <div className="flex items-center gap-2 px-3 py-2">
        <button
          type="button"
          onClick={() => setOpen((o) => !o)}
          aria-expanded={open}
          className="inline-flex items-center gap-1 rounded px-1 py-0.5 text-[11px] text-fg-muted hover:text-fg"
        >
          {open ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />}
          {open ? "Hide details" : "Show details"}
        </button>
        <div className="flex-1" />
        <Button size="sm" variant="ghost" loading={busy === "no"} disabled={!!busy} onClick={() => decide(false)}>
          <X className="size-3.5" /> Deny <Kbd className="ml-0.5">Esc</Kbd>
        </Button>
        <Button size="sm" variant="primary" loading={busy === "yes"} disabled={!!busy} onClick={() => decide(true)}>
          <Check className="size-3.5" /> Approve <Kbd className="ml-0.5 border-accent-fg/30 bg-transparent text-accent-fg/80">Enter</Kbd>
        </Button>
      </div>
    </div>
  );
}
