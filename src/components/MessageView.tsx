// Renders one chat message: user bubble, notice card (hidden notice deliveries), or assistant
// parts (text, reasoning, grouped tool calls, errors). NOTHING_NEW replies collapse to one line.
import { memo, useState, type ComponentProps, type ReactNode } from "react";
import clsx from "clsx";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { openUrl } from "@tauri-apps/plugin-opener";
import {
  AlertTriangle, Bell, BookOpen, Brain, Check, CheckCircle2, ChevronDown, ChevronRight, Circle, CircleDot, CircleMinus, Database,
  FilePen, FileSearch, FileText, FlaskConical, FolderTree, Globe, History, Lightbulb, ListChecks, Loader2, Search, ShieldQuestion,
  SquareTerminal, Target, UploadCloud, Users, Wrench, XCircle,
} from "lucide-react";
import type { Message, Part, ToolStatus } from "../lib/api";
import { useApp } from "../lib/store";
import { isNothingNew } from "../lib/notify";
import { Badge, ErrorNote, formatClock, formatTime, useNow } from "./ui";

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
  if (n === "update_plan") return ListChecks;
  if (n === "delegate") return Users;
  if (n === "use_skill") return BookOpen;
  if (n === "hf_dataset_info") return Database;
  if (n === "hf_search") return Search;
  if (n === "hub_push") return UploadCloud;
  if (n === "set_research_goal") return Target;
  if (n === "record_experiment" || n === "research_state") return FlaskConical;
  if (n === "add_lesson") return Lightbulb;
  if (n === "restore_code") return History;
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

const BACKEND_NAME: Record<string, string> = { local: "this PC", kaggle: "Kaggle", colab: "Colab" };

/** Plain-language title of a tool call: [verb, detail]. Detail is shown in a quieter style. */
function describeTool(name: string, input: string, running: boolean): [string, string] {
  const v = parseInput(input);
  const o = (v && typeof v === "object" ? v : {}) as Record<string, unknown>;
  const str = (k: string) => (typeof o[k] === "string" ? (o[k] as string) : "");
  const ing = (now: string, past: string) => (running ? now : past);
  switch (name) {
    case "list_files": return [ing("Listing files", "Listed files"), str("path") || "project root"];
    case "read_file": return [ing("Reading", "Read"), str("path")];
    case "write_file": return [ing("Writing", "Wrote"), str("path")];
    case "edit_file": return [ing("Editing", "Edited"), str("path")];
    case "run_shell": return [ing("Running", "Ran"), oneLine(str("command"), 80)];
    case "search_papers": return [ing("Searching arXiv", "Searched arXiv"), str("query")];
    case "fetch_url": return [ing("Reading page", "Read page"), str("url")];
    case "launch_run": {
      const b = str("backend");
      const where = b ? BACKEND_NAME[b] ?? b : "";
      return [ing("Launching a run", "Launched a run") + (where ? ` on ${where}` : ""), str("note") || str("command")];
    }
    case "run_status": return ["Checked run", str("run_id") || "latest runs"];
    case "wait_for_run": return ["Waiting for run", str("run_id")];
    case "update_plan": return ["Updated the plan", ""];
    case "delegate": return [`${(str("agent") || "sub-agent").replace(/^./, (c) => c.toUpperCase())} sub-agent`, oneLine(str("task"), 90)];
    case "use_skill": return [ing("Loading skill", "Loaded skill"), str("name") + (str("file") ? ` / ${str("file")}` : "")];
    case "hf_search": return [ing(`Searching Hub ${str("kind") || ""}`, `Searched Hub ${str("kind") || ""}`).trim(), str("query")];
    case "hf_dataset_info": return [ing("Inspecting dataset", "Inspected dataset"), str("dataset")];
    case "hub_push": return [ing("Pushing to Hugging Face", "Pushed to Hugging Face"), str("run_id")];
    case "set_research_goal": return ["Set the research goal", `${o.direction === "min" ? "minimize" : "maximize"} ${str("metric")}`];
    case "record_experiment": return ["Recorded experiment", oneLine(str("hypothesis"), 90)];
    case "research_state": return ["Reviewed research memory", ""];
    case "add_lesson": return ["Saved a lesson", oneLine(str("text"), 90)];
    case "restore_code": return [ing("Restoring code from", "Restored code from"), str("run_id")];
    default: return [name, summarize(input)];
  }
}

/** Duration of a tool call: stored timestamps first, else what this window observed. */
function toolElapsed(part: ToolPart, now: number): number | null {
  if (part.startedAt) {
    if (part.endedAt) return part.endedAt - part.startedAt;
    return part.status === "running" ? now - part.startedAt : null;
  }
  const start = toolStarts.get(part.id);
  const end = toolEnds.get(part.id);
  return start ? (part.status === "running" ? now - start : end ? end - start : null) : null;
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
  pending_approval: { tone: "warn", label: "waiting for approval" },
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

function ToolCard({ part, live = false }: { part: ToolPart; chatId: string; live?: boolean }) {
  // Only a running turn can wait for approval; a card left pending by an interrupted turn never ran.
  const stale = part.status === "pending_approval" && !live;
  const pending = part.status === "pending_approval" && live;
  const running = part.status === "running";
  const [open, setOpen] = useState(false);
  const Icon = toolIcon(part.name);
  const st = STATUS[part.status] ?? { tone: "neutral" as const, label: part.status };
  trackTiming(part);
  const now = useNow(running);
  const elapsed = toolElapsed(part, now);
  const [verb, detail] = describeTool(part.name, part.input, running);
  const verdict = part.name === "record_experiment" && part.output ? /as (KEEP|DISCARD|CRASH|BASELINE)/.exec(part.output)?.[1] : undefined;
  if (part.name === "delegate") return <SubAgentCard part={part} live={live} elapsed={elapsed} />;

  return (
    <div className={clsx("rounded-md text-xs", open ? "bg-surface" : "", pending && "ring-1 ring-warn/40")}>
      <button
        type="button"
        onClick={() => setOpen(!open)}
        aria-expanded={open}
        className="flex w-full items-center gap-2 rounded-md px-2 py-1 text-left transition-colors hover:bg-surface-2"
      >
        {open ? <ChevronDown className="size-3.5 shrink-0 text-fg-subtle" /> : <ChevronRight className="size-3.5 shrink-0 text-fg-subtle" />}
        {running ? (
          <Loader2 className="size-3.5 shrink-0 animate-spin text-accent" />
        ) : (
          <Icon className={clsx("size-3.5 shrink-0", pending ? "text-warn" : part.status === "error" ? "text-danger" : "text-fg-subtle")} />
        )}
        <span className={clsx("shrink-0", running ? "font-medium text-fg" : "text-fg-muted")}>{verb}</span>
        <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-fg-subtle" title={detail}>{detail}</span>
        {verdict && (
          <Badge tone={verdict === "KEEP" ? "good" : verdict === "CRASH" ? "bad" : verdict === "BASELINE" ? "info" : "neutral"} className="shrink-0">
            {verdict.toLowerCase()}
          </Badge>
        )}
        {elapsed != null && elapsed >= 1000 && (
          <span className="tabular shrink-0 text-[11px] text-fg-subtle" title={running ? "Running for" : "Took"}>{formatClock(elapsed)}</span>
        )}
        {pending ? (
          <span className="inline-flex shrink-0 items-center gap-1 text-[11px] font-medium text-warn">
            <ShieldQuestion className="size-3.5" /> Waiting for your approval below
          </span>
        ) : stale ? (
          <span className="shrink-0 text-[11px] text-fg-subtle">Not run (the turn ended before approval)</span>
        ) : part.status === "done" ? (
          <Check className="size-3.5 shrink-0 text-good" aria-label="done" />
        ) : (
          <Badge tone={st.tone} className="shrink-0">{st.label}</Badge>
        )}
      </button>
      {open && (
        <div className="space-y-2 px-2 pb-2 pt-1">
          <div>
            <div className="mb-1 text-[11px] font-medium text-fg-subtle">Input <span className="font-mono font-normal">{part.name}</span></div>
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

// ---------- plan + sub-agents ----------

type PlanItem = { content: string; status: "pending" | "in_progress" | "completed" };

function planItems(part: ToolPart): PlanItem[] {
  const v = parseInput(part.input);
  const items = v && typeof v === "object" ? (v as { items?: unknown }).items : undefined;
  if (!Array.isArray(items)) return [];
  return items
    .filter((i): i is { content: string; status?: string } => !!i && typeof i === "object" && typeof (i as { content?: unknown }).content === "string")
    .map((i) => ({
      content: i.content,
      status: i.status === "completed" || i.status === "in_progress" ? i.status : "pending",
    }));
}

/** The agent's checklist (latest update_plan of the message), shown as a card. */
function PlanCard({ items, live }: { items: PlanItem[]; live: boolean }) {
  const done = items.filter((i) => i.status === "completed").length;
  return (
    <div className="rounded-lg border border-border bg-surface px-3 py-2.5">
      <div className="mb-1.5 flex items-center gap-2 text-xs">
        <ListChecks className="size-3.5 text-accent" />
        <span className="font-medium text-fg">Plan</span>
        <span className="tabular text-fg-subtle">{done}/{items.length}</span>
        <div className="ml-auto h-1 w-24 overflow-hidden rounded-full bg-surface-2">
          <div className="h-full rounded-full bg-accent transition-[width] duration-500" style={{ width: `${items.length ? (done / items.length) * 100 : 0}%` }} />
        </div>
      </div>
      <ol className="space-y-1">
        {items.map((it, i) => (
          <li key={i} className="flex items-start gap-2 text-xs leading-snug">
            {it.status === "completed" ? (
              <CheckCircle2 className="mt-px size-3.5 shrink-0 text-good" />
            ) : it.status === "in_progress" ? (
              live ? <Loader2 className="mt-px size-3.5 shrink-0 animate-spin text-accent" /> : <CircleDot className="mt-px size-3.5 shrink-0 text-accent" />
            ) : (
              <Circle className="mt-px size-3.5 shrink-0 text-fg-subtle" />
            )}
            <span className={clsx(it.status === "completed" ? "text-fg-subtle line-through decoration-fg-subtle/40" : it.status === "in_progress" ? "font-medium text-fg" : "text-fg-muted")}>
              {it.content}
            </span>
          </li>
        ))}
      </ol>
    </div>
  );
}

/** A delegate call: the sub-agent's task, its live step log and its answer. */
function SubAgentCard({ part, live, elapsed }: { part: ToolPart; live: boolean; elapsed: number | null }) {
  const running = part.status === "running" && live;
  const [open, setOpen] = useState(false);
  const v = parseInput(part.input);
  const o = (v && typeof v === "object" ? v : {}) as { agent?: string; task?: string };
  const agent = (o.agent || "sub-agent").replace(/^./, (c) => c.toUpperCase());
  const log = running ? part.output ?? "" : "";
  const steps = log.split("\n").filter(Boolean);
  return (
    <div className={clsx("rounded-lg border text-xs", running ? "border-accent/40 bg-accent/5" : "border-border bg-surface")}>
      <button type="button" onClick={() => setOpen((x) => !x)} aria-expanded={open} className="flex w-full items-center gap-2 px-3 py-2 text-left">
        {running ? <Loader2 className="size-3.5 shrink-0 animate-spin text-accent" /> : <Users className={clsx("size-3.5 shrink-0", part.status === "error" ? "text-danger" : "text-accent")} />}
        <span className="shrink-0 font-medium text-fg">{agent}</span>
        <span className="min-w-0 flex-1 truncate text-fg-muted" title={o.task}>{o.task}</span>
        {elapsed != null && elapsed >= 1000 && <span className="tabular shrink-0 text-[11px] text-fg-subtle">{formatClock(elapsed)}</span>}
        {part.status === "done" && <Check className="size-3.5 shrink-0 text-good" />}
        {part.status === "error" && <Badge tone="bad" className="shrink-0">error</Badge>}
        {open ? <ChevronDown className="size-3.5 shrink-0 text-fg-subtle" /> : <ChevronRight className="size-3.5 shrink-0 text-fg-subtle" />}
      </button>
      {running && steps.length > 0 && (
        <div className="space-y-0.5 border-t border-accent/20 px-3 py-1.5 font-mono text-[11px] text-fg-subtle">
          {steps.slice(-4).map((l, i) => <div key={i} className="truncate">{l}</div>)}
        </div>
      )}
      {open && !running && part.output && (
        <div className="border-t border-border px-3 py-2">
          {part.status === "error" ? <div className="text-danger">{part.output}</div> : <Markdown text={part.output} />}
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
  const names = Array.from(new Set(parts.map((p) => describeTool(p.name, p.input, false)[0])));
  const firstStart = parts.find((p) => p.startedAt)?.startedAt;
  const lastEnd = [...parts].reverse().find((p) => p.endedAt)?.endedAt;
  const span = firstStart && lastEnd && lastEnd > firstStart ? lastEnd - firstStart : null;
  return (
    <div className="text-xs">
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        aria-expanded={open}
        className="flex w-full items-center gap-2 rounded-md px-2 py-1 text-left transition-colors hover:bg-surface-2"
      >
        {open ? <ChevronDown className="size-3.5 shrink-0 text-fg-subtle" /> : <ChevronRight className="size-3.5 shrink-0 text-fg-subtle" />}
        <span className="flex shrink-0 items-center gap-1 text-fg-subtle">{icons.map((I, i) => <I key={i} className="size-3.5" />)}</span>
        <span className="shrink-0 font-medium text-fg-muted">Worked through {parts.length} steps</span>
        <span className="min-w-0 flex-1 truncate text-fg-subtle" title={names.join(" · ")}>{names.join(" · ")}</span>
        {span != null && span >= 1000 && <span className="tabular shrink-0 text-[11px] text-fg-subtle">{formatClock(span)}</span>}
        {errors > 0 && <Badge tone="bad" className="shrink-0">{errors} failed</Badge>}
        {denied > 0 && <Badge className="shrink-0">{denied} denied</Badge>}
      </button>
      {open && (
        <div className="ml-3 space-y-0.5 border-l border-border pl-2 pt-0.5">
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
        {live ? "Thinking…" : "Thought process"}
      </button>
      {open && (
        <div className="mt-1 max-h-80 overflow-y-auto whitespace-pre-wrap border-l-2 border-border pl-3 leading-relaxed text-fg-subtle">{text}</div>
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
  // The plan is shown once, as a card where it first appeared, with its latest items.
  const plans = message.parts.filter((p): p is ToolPart => p.type === "tool" && p.name === "update_plan" && p.status !== "error");
  const plan = plans.length ? planItems(plans[plans.length - 1]) : [];
  const firstPlanId = plans[0]?.id;
  const parts = message.parts.filter((p) => !(p.type === "tool" && p.name === "update_plan" && p.id !== firstPlanId && p.status !== "error"));
  return (
    <div className="min-w-0 space-y-2.5">
      {segment(parts).map((s) => {
        if (s.kind === "tools") {
          const planHere = s.parts.findIndex((p) => p.id === firstPlanId && p.name === "update_plan");
          if (planHere >= 0 && plan.length) {
            const before = s.parts.slice(0, planHere);
            const after = s.parts.slice(planHere + 1);
            return (
              <div key={`g${s.index}`} className="space-y-2.5">
                {before.length > 0 && <ToolRun parts={before} chatId={chatId} live={live} keyBase={s.index} />}
                <PlanCard items={plan} live={live} />
                {after.length > 0 && <ToolRun parts={after} chatId={chatId} live={live} keyBase={s.index + 1} />}
              </div>
            );
          }
          return <ToolRun key={`g${s.index}`} parts={s.parts} chatId={chatId} live={live} keyBase={s.index} />;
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

/** A run of consecutive tool calls: folded into one row when the turn is over. Sub-agent
 *  calls always stay visible as cards. */
function ToolRun({ parts, chatId, live, keyBase }: { parts: ToolPart[]; chatId: string; live: boolean; keyBase: number }) {
  const fold = !live && parts.length >= 2 && !parts.some((p) => p.status === "pending_approval" || p.status === "running" || p.name === "delegate");
  if (fold) return <StepGroup parts={parts} chatId={chatId} />;
  return (
    <div className="space-y-0.5">
      {parts.map((p, i) => <ToolCard key={p.id || `${keyBase}-${i}`} part={p} chatId={chatId} live={live} />)}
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
