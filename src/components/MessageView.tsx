// Renders one chat message: user bubble, or assistant parts (text, reasoning, tool calls, errors).
import { memo, useState, type ComponentProps } from "react";
import clsx from "clsx";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { openUrl } from "@tauri-apps/plugin-opener";
import {
  Brain, Check, ChevronDown, ChevronRight, FilePen, FileSearch, FileText, FlaskConical, FolderTree,
  Globe, ListChecks, Search, ShieldQuestion, SquareTerminal, Wrench, X,
} from "lucide-react";
import { api, errText, type Message, type Part, type ToolStatus } from "../lib/api";
import { Badge, Button, ErrorNote } from "./ui";

type ToolPart = Extract<Part, { type: "tool" }>;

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

function ToolCard({ part, chatId }: { part: ToolPart; chatId: string }) {
  const pending = part.status === "pending_approval";
  const [userOpen, setOpen] = useState(false);
  const open = userOpen || pending;
  const [busy, setBusy] = useState<"yes" | "no" | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const Icon = toolIcon(part.name);
  const st = STATUS[part.status] ?? { tone: "neutral" as const, label: part.status };
  const summary = summarize(part.input);

  const decide = async (approved: boolean) => {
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

  return (
    <div className={clsx("rounded-md border bg-surface text-xs", pending ? "border-warn/50" : "border-border")}>
      <button
        type="button"
        onClick={() => setOpen(!open)}
        aria-expanded={open}
        className="flex w-full items-center gap-2 px-2.5 py-1.5 text-left hover:bg-surface-2 rounded-md"
      >
        {open ? <ChevronDown className="size-3.5 shrink-0 text-fg-subtle" /> : <ChevronRight className="size-3.5 shrink-0 text-fg-subtle" />}
        <Icon className="size-3.5 shrink-0 text-fg-muted" />
        <span className="shrink-0 font-mono font-medium text-fg">{part.name}</span>
        <span className="min-w-0 flex-1 truncate font-mono text-fg-muted" title={summary}>{summary}</span>
        <Badge tone={st.tone} className="shrink-0">{st.label}</Badge>
      </button>
      {pending && (
        <div className="flex flex-wrap items-center gap-2 border-t border-warn/30 bg-warn/5 px-2.5 py-2">
          <ShieldQuestion className="size-3.5 text-warn" />
          <span className="flex-1 text-fg-muted">The agent wants to run this tool. Review the input below.</span>
          <Button size="sm" variant="primary" loading={busy === "yes"} disabled={!!busy} onClick={() => decide(true)}>
            <Check className="size-3.5" /> Approve
          </Button>
          <Button size="sm" variant="danger" loading={busy === "no"} disabled={!!busy} onClick={() => decide(false)}>
            <X className="size-3.5" /> Deny
          </Button>
        </div>
      )}
      {err && <div className="px-2.5 pb-2"><ErrorNote error={err} /></div>}
      {open && (
        <div className="space-y-2 border-t border-border px-2.5 py-2">
          <div>
            <div className="mb-1 text-[10px] font-semibold uppercase tracking-wide text-fg-subtle">Input</div>
            <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-words rounded bg-surface-2 p-2 font-mono text-[11px] text-fg">{prettyInput(part.input) || "(empty)"}</pre>
          </div>
          {part.output != null && part.output !== "" && (
            <div>
              <div className="mb-1 text-[10px] font-semibold uppercase tracking-wide text-fg-subtle">Output</div>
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

function MessageViewImpl({ message, chatId, live = false }: { message: Message; chatId: string; live?: boolean }) {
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
  const lastIdx = message.parts.length - 1;
  return (
    <div className="min-w-0 space-y-2">
      {message.parts.map((p, i) => {
        switch (p.type) {
          case "text":
            return p.text ? <Markdown key={i} text={p.text} /> : null;
          case "reasoning":
            return <Reasoning key={i} text={p.text} live={live && i === lastIdx} />;
          case "tool":
            return <ToolCard key={p.id || i} part={p} chatId={chatId} />;
          case "error":
            return <ErrorNote key={i} error={p.text} />;
          default:
            return null;
        }
      })}
    </div>
  );
}

const MessageView = memo(MessageViewImpl);
export default MessageView;
