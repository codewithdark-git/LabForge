// Renders one chat message: user bubble, notice card (hidden notice deliveries), or assistant
// parts (text, reasoning, grouped tool calls, errors). NOTHING_NEW replies collapse to one line.
import { memo, useEffect, useRef, useState, type ComponentProps, type ReactNode } from "react";
import clsx from "clsx";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { openUrl } from "@tauri-apps/plugin-opener";
import {
  AlertTriangle, Bell, Brain, Check, CheckCircle2, ChevronDown, ChevronRight, CircleMinus, FilePen, FileSearch, FileText,
  FlaskConical, FolderTree, Globe, ListChecks, Search, ShieldQuestion, SquareTerminal, Wrench, X, XCircle,
} from "lucide-react";
import { api, errText, type Message, type Part, type ToolStatus } from "../lib/api";
import { useApp } from "../lib/store";
import { isNothingNew } from "../lib/notify";
import { Badge, Button, ErrorNote, Kbd, formatClock, formatTime, useNow } from "./ui";

type ToolPart = Extract<Part, { type: "tool" }>;
type NoticePart = Extract<Part, { type: "notice" }>;

function safeOpen(href?: string) {
  if (!href) return;
  if (!/^(https?:|mailto:)/i.test(href)) return;
  openUrl(href).catch(() => { /* opener errors are non-fatal */ });
}

const mdComponents: ComponentProps<typeof ReactMarkdown>["components"] = {
  a: ({ href, children, node: _node, ...rest }) => (
    <a
      {...rest}
      href={href}
      title={href}
      onClick={(e) => { e.preventDefault(); safeOpen(href); }}
    >
      {children}
    </a>
  ),
};

export const Markdown = memo(function Markdown({ text }: { text: string }) {
  return (
    <div className="prose-lf text-sm text-fg">
      <ReactMarkdown remarkPlugins={[remarkGfm]} components={mdComponents}>{text}</ReactMarkdown>
    </div>
  );
});

// ---------- tool cards ----------

function toolIcon(name: string) {
  const n = name.toLowerCase();
  if (/shell|bash|exec|command|terminal|powershell/.test(n)) return SquareTerminal;
  if (/write|edit|patch|apply|create|multiedit/.test(n)) return FilePen;
  if (/read|view|cat|open/.test(n)) return FileText;
  if (/list|ls|tree|glob/.test(n)) return FolderTree;
  if (/grep|find|search_files/.test(n)) return FileSearch;
  if (/paper|arxiv|literature/.test(n)) return Search;
  if (/web|fetch|url|http|browse/.test(n)) return Globe;
  if (/run|launch|status|experiment/.test(n)) return FlaskConical;
  if (/todo|task|plan/.test(n)) return ListChecks;
  return Wrench;
}

function parseInput(input: string): unknown {
  try { return JSON.parse(input); } catch { return input; }
}

function oneLine(s: string, max = 90) {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > max ? t.slice(0, max - 1) + "…" : t;
}

/** Short human summary of a tool call's input. */
function summarize(input: string): string {
  const v = parseInput(input);
  if (typeof v === "string") return oneLine(v);
  if (!v || typeof v !== "object") return "";
  const o = v as Record<string, unknown>;
  for (const k of ["command", "cmd", "path", "file_path", "filePath", "query", "pattern", "url", "run_id", "description", "prompt"]) {
    const x = o[k];
    if (typeof x === "string" && x.trim()) return oneLine(x);
    if (Array.isArray(x) && x.length && typeof x[0] === "string") return oneLine(x.join(" "));
  }
  if (o.backend || o.note) return oneLine([o.backend, o.note].filter(Boolean).join(" · "));
  if (Array.isArray(o.changes)) return `${o.changes.length} file change${o.changes.length === 1 ? "" : "s"}`;
  const first = Object.entries(o).find(([, x]) => typeof x === "string" && (x as string).trim());
  return first ? oneLine(`${first[0]}: ${first[1]}`) : "";
}

function prettyInput(input: string): string {
  const v = parseInput(input);
  if (typeof v === "string") return v;
  try { return JSON.stringify(v, null, 2); } catch { return input; }
}

const STATUS: Record<ToolStatus, { tone: "neutral" | "good" | "warn" | "bad" | "info"; label: string }> = {
  pending_approval: { tone: "warn", label: "needs approval" },
  running: { tone: "info", label: "running" },
  done: { tone: "good", label: "done" },
  error: { tone: "bad", label: "error" },
  denied: { tone: "neutral", label: "denied" },
};

// Client-side timing for tool calls (the stored part has no timestamps): first seen running, first seen finished.
const toolStarts = new Map<string, number>();
const toolEnds = new Map<string, number>();
function trackTiming(part: ToolPart) {
  if (!part.id) return;
  if (part.status === "running" && !toolStarts.has(part.id)) toolStarts.set(part.id, Date.now());
  if (part.status !== "running" && part.status !== "pending_approval" && toolStarts.has(part.id) && !toolEnds.has(part.id)) {
    toolEnds.set(part.id, Date.now());
  }
}

// Only the oldest pending approval card answers Enter / Esc.
const pendingOrder: string[] = [];

function isTypingTarget(t: EventTarget | null) {
  if (!(t instanceof HTMLElement)) return false;
  if (t.isContentEditable) return true;
  if (t instanceof HTMLTextAreaElement || t instanceof HTMLInputElement) return t.value.trim().length > 0;
  return false;
}

function ToolCard({ part, chatId }: { part: ToolPart; chatId: string }) {
  const pending = part.status === "pending_approval";
  const running = part.status === "running";
  const [userOpen, setOpen] = useState(false);
  const open = userOpen || pending;
  const [busy, setBusy] = useState<"yes" | "no" | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const Icon = toolIcon(part.name);
  const st = STATUS[part.status] ?? { tone: "neutral" as const, label: part.status };
  const summary = summarize(part.input);
  trackTiming(part);
  const now = useNow(running);
  const start = toolStarts.get(part.id);
  const end = toolEnds.get(part.id);
  const elapsed = start ? (running ? now - start : end ? end - start : null) : null;

  const decide = async (approved: boolean) => {
    if (busy) return;
    setBusy(approved ? "yes" : "no");
    setErr(null);
    try {
      const ok = await api.approveTool(chatId, part.id, approved);
      if (!ok) setErr("This approval request is no longer active (the turn may have ended or been stopped).");
    } catch (e) {
      setErr(errText(e));
    } finally {
      setBusy(null);
    }
  };
  const decideRef = useRef(decide);
  decideRef.current = decide;

  useEffect(() => {
    if (!pending) return;
    const key = `${chatId}:${part.id}`;
    pendingOrder.push(key);
    const onKey = (e: KeyboardEvent) => {
      if (pendingOrder[0] !== key || e.defaultPrevented || e.ctrlKey || e.altKey || e.metaKey || e.shiftKey) return;
      if (document.querySelector("[role=dialog]")) return;
      const t = e.target as HTMLElement | null;
      if (e.key === "Enter") {
        if (isTypingTarget(t) || (t && t.closest("button, a, select") && !t.closest("[data-approval]"))) return;
        e.preventDefault();
        decideRef.current(true);
      } else if (e.key === "Escape") {
        if (t && t.closest("select")) return;
        e.preventDefault();
        decideRef.current(false);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
      const i = pendingOrder.indexOf(key);
      if (i >= 0) pendingOrder.splice(i, 1);
    };
  }, [pending, chatId, part.id]);

  return (
    <div
      data-approval={pending ? "" : undefined}
      className={clsx(
        "rounded-md border bg-surface text-xs",
        pending ? "border-warn/60 ring-3 ring-warn/10" : "border-border",
      )}
    >
      <button
        type="button"
        onClick={() => setOpen(!open)}
        aria-expanded={open}
        className="flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left hover:bg-surface-2"
      >
        {open ? <ChevronDown className="size-3.5 shrink-0 text-fg-subtle" /> : <ChevronRight className="size-3.5 shrink-0 text-fg-subtle" />}
        <Icon className={clsx("size-3.5 shrink-0", running ? "text-accent" : "text-fg-muted")} />
        <span className="shrink-0 font-mono font-medium text-fg">{part.name}</span>
        <span className="min-w-0 flex-1 truncate font-mono text-fg-muted" title={summary}>{summary}</span>
        {elapsed != null && elapsed >= 1000 && (
          <span className="tabular shrink-0 text-[11px] text-fg-subtle" title={running ? "Running for" : "Took"}>{formatClock(elapsed)}</span>
        )}
        <Badge tone={st.tone} className="shrink-0">{st.label}</Badge>
      </button>
      {pending && (
        <div className="flex flex-wrap items-center gap-2 border-t border-warn/30 bg-warn/5 px-2.5 py-2">
          <ShieldQuestion className="size-4 shrink-0 text-warn" />
          <span className="min-w-0 flex-1 text-fg">The agent wants to run this tool. Review the input below.</span>
          <Button size="sm" variant="primary" loading={busy === "yes"} disabled={!!busy} onClick={() => decide(true)}>
            <Check className="size-3.5" /> Approve <Kbd className="ml-0.5 border-accent-fg/30 bg-transparent text-accent-fg/80">Enter</Kbd>
          </Button>
          <Button size="sm" variant="danger" loading={busy === "no"} disabled={!!busy} onClick={() => decide(false)}>
            <X className="size-3.5" /> Deny <Kbd className="ml-0.5 border-danger/30 bg-transparent text-danger/80">Esc</Kbd>
          </Button>
        </div>
      )}
      {err && <div className="px-2.5 pb-2"><ErrorNote error={err} /></div>}
      {open && (
        <div className="space-y-2 border-t border-border px-2.5 py-2">
          <div>
            <div className="mb-1 text-[11px] font-medium text-fg-subtle">Input</div>
            <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-words rounded bg-surface-2 p-2 font-mono text-[11px] text-fg">{prettyInput(part.input) || "(empty)"}</pre>
          </div>
          {part.output != null && part.output !== "" && (
            <div>
              <div className="mb-1 text-[11px] font-medium text-fg-subtle">Output</div>
              <pre className={clsx(
                "max-h-80 overflow-auto whitespace-pre-wrap break-words rounded bg-surface-2 p-2 font-mono text-[11px]",
                part.status === "error" ? "text-danger" : "text-fg",
              )}>{part.output}</pre>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

/** Consecutive tool calls of a finished turn, folded into one "N steps" row. */
function StepGroup({ parts, chatId }: { parts: ToolPart[]; chatId: string }) {
  const [open, setOpen] = useState(false);
  const errors = parts.filter((p) => p.status === "error").length;
  const denied = parts.filter((p) => p.status === "denied").length;
  const icons = Array.from(new Set(parts.map((p) => toolIcon(p.name)))).slice(0, 5);
  const names = Array.from(new Set(parts.map((p) => p.name)));
  return (
    <div className="rounded-md border border-border bg-surface text-xs">
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        aria-expanded={open}
        className="flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left hover:bg-surface-2"
      >
        {open ? <ChevronDown className="size-3.5 shrink-0 text-fg-subtle" /> : <ChevronRight className="size-3.5 shrink-0 text-fg-subtle" />}
        <span className="flex shrink-0 items-center gap-1 text-fg-muted">{icons.map((I, i) => <I key={i} className="size-3.5" />)}</span>
        <span className="shrink-0 font-medium text-fg">{parts.length} steps</span>
        <span className="min-w-0 flex-1 truncate font-mono text-fg-subtle" title={names.join(", ")}>{names.join(", ")}</span>
        {errors > 0 && <Badge tone="bad" className="shrink-0">{errors} failed</Badge>}
        {denied > 0 && <Badge className="shrink-0">{denied} denied</Badge>}
      </button>
      {open && (
        <div className="space-y-1.5 border-t border-border p-1.5">
          {parts.map((p, i) => <ToolCard key={p.id || i} part={p} chatId={chatId} />)}
        </div>
      )}
    </div>
  );
}

function Reasoning({ text, live }: { text: string; live: boolean }) {
  const [open, setOpen] = useState(false);
  if (!text.trim()) return null;
  return (
    <div className="text-xs">
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        aria-expanded={open}
        className="inline-flex items-center gap-1.5 rounded px-1 py-0.5 text-fg-subtle hover:text-fg-muted"
      >
        {open ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />}
        <Brain className={clsx("size-3.5", live && "animate-pulse")} />
        Thinking
      </button>
      {open && (
        <div className="mt-1 whitespace-pre-wrap border-l-2 border-border pl-3 text-fg-muted">{text}</div>
      )}
    </div>
  );
}

// ---------- notices ----------

function noticeIcon(n: NoticePart) {
  const t = n.title.toLowerCase();
  if (n.kind === "attention") return <AlertTriangle className="size-4 text-warn" />;
  if (n.kind === "recovered") return <CheckCircle2 className="size-4 text-good" />;
  if (n.kind === "shell_done") return <SquareTerminal className="size-4 text-fg-muted" />;
  if (/fail|lost|error/.test(t)) return <XCircle className="size-4 text-danger" />;
  if (/cancel/.test(t)) return <CircleMinus className="size-4 text-fg-subtle" />;
  if (n.kind === "terminal") return <CheckCircle2 className="size-4 text-good" />;
  return <Bell className="size-4 text-fg-subtle" />;
}

function NoticeCard({ part, at }: { part: NoticePart; at: number }) {
  const [more, setMore] = useState(false);
  const long = part.detail.length > 180 || part.detail.split("\n").length > 3;
  return (
    <div className="flex items-start gap-2.5 rounded-lg border border-border bg-surface px-3 py-2">
      <span className="mt-px shrink-0">{noticeIcon(part)}</span>
      <div className="min-w-0 flex-1">
        <div className="flex items-baseline gap-2">
          <span className="min-w-0 flex-1 truncate text-xs font-medium text-fg" title={part.title}>{part.title}</span>
          <span className="tabular shrink-0 text-[10px] text-fg-subtle">{formatTime(at)}</span>
        </div>
        {part.detail && (
          <div className={clsx("mt-0.5 whitespace-pre-wrap break-words text-[11px] text-fg-muted", !more && "line-clamp-3")}>{part.detail}</div>
        )}
        <div className="mt-1 flex items-center gap-3 text-[11px]">
          {part.runId && (
            <button type="button" className="font-medium text-accent hover:underline" onClick={() => useApp.getState().openRun(part.runId!)}>
              Open run
            </button>
          )}
          {long && (
            <button type="button" className="text-fg-subtle hover:text-fg-muted" onClick={() => setMore((m) => !m)}>
              {more ? "Show less" : "Show more"}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

function NoticeMessage({ message }: { message: Message }) {
  const cards = message.parts.filter((p): p is NoticePart => p.type === "notice");
  return (
    <div className="mx-auto w-full max-w-lg space-y-1.5" aria-label="Background update">
      {cards.length ? cards.map((p, i) => <NoticeCard key={i} part={p} at={message.createdAt} />) : (
        <div className="flex items-center justify-center gap-1.5 text-[11px] text-fg-subtle">
          <Bell className="size-3.5" /> Background update delivered to the agent
        </div>
      )}
    </div>
  );
}

function NothingNew({ message, runIds, children }: { message: Message; runIds?: string[]; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const label = runIds?.length ? `No new findings from run ${runIds.join(", ")}` : "No new findings";
  return (
    <div className="text-xs">
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        aria-expanded={open}
        className="mx-auto flex items-center gap-1.5 rounded px-1.5 py-0.5 text-fg-subtle hover:text-fg-muted"
      >
        {open ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />}
        {label}
        <span className="tabular text-[10px]">{formatTime(message.createdAt)}</span>
      </button>
      {open && <div className="mt-1.5 rounded-md border border-dashed border-border px-3 py-2">{children}</div>}
    </div>
  );
}

// ---------- message ----------

type Segment = { kind: "part"; part: Part; index: number } | { kind: "tools"; parts: ToolPart[]; index: number };

function segment(parts: Part[]): Segment[] {
  const out: Segment[] = [];
  parts.forEach((p, i) => {
    const last = out[out.length - 1];
    if (p.type === "tool") {
      if (last?.kind === "tools") last.parts.push(p);
      else out.push({ kind: "tools", parts: [p], index: i });
    } else {
      out.push({ kind: "part", part: p, index: i });
    }
  });
  return out;
}

function AssistantParts({ message, chatId, live }: { message: Message; chatId: string; live: boolean }) {
  const lastIdx = message.parts.length - 1;
  return (
    <div className="min-w-0 space-y-2">
      {segment(message.parts).map((s) => {
        if (s.kind === "tools") {
          const fold = !live && s.parts.length >= 2 && !s.parts.some((p) => p.status === "pending_approval" || p.status === "running");
          if (fold) return <StepGroup key={`g${s.index}`} parts={s.parts} chatId={chatId} />;
          return (
            <div key={`g${s.index}`} className="space-y-1.5">
              {s.parts.map((p, i) => <ToolCard key={p.id || `${s.index}-${i}`} part={p} chatId={chatId} />)}
            </div>
          );
        }
        const p = s.part;
        switch (p.type) {
          case "text":
            return p.text ? <Markdown key={s.index} text={p.text} /> : null;
          case "reasoning":
            return <Reasoning key={s.index} text={p.text} live={live && s.index === lastIdx} />;
          case "error":
            return <ErrorNote key={s.index} error={p.text} />;
          case "notice":
            return <NoticeCard key={s.index} part={p} at={message.createdAt} />;
          default:
            return null;
        }
      })}
    </div>
  );
}

function MessageViewImpl({
  message, chatId, live = false, noticeRunIds,
}: { message: Message; chatId: string; live?: boolean; noticeRunIds?: string[] }) {
  if (message.hidden) return <NoticeMessage message={message} />;
  if (message.role === "user") {
    const text = message.parts.map((p) => ("text" in p ? p.text : "")).join("\n");
    return (
      <div className="flex justify-end">
        <div className="max-w-[80%] whitespace-pre-wrap break-words rounded-lg rounded-br-sm bg-accent/10 px-3.5 py-2 text-sm text-fg">
          {text}
        </div>
      </div>
    );
  }
  if (!live && isNothingNew(message)) {
    return (
      <NothingNew message={message} runIds={noticeRunIds}>
        <AssistantParts message={message} chatId={chatId} live={false} />
      </NothingNew>
    );
  }
  return <AssistantParts message={message} chatId={chatId} live={live} />;
}

const MessageView = memo(MessageViewImpl);
export default MessageView;
