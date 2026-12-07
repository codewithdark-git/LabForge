// Renders one chat message: user bubble, notice card (hidden notice deliveries), or assistant
// parts. The answer is the main text; the work before it (steps, thinking, narration) folds
// behind one "Worked for … · N steps" line. NOTHING_NEW replies collapse to one line.
import { memo, useState, type ComponentProps, type ReactNode } from "react";
import clsx from "clsx";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { openUrl } from "@tauri-apps/plugin-opener";
import {
  AlertTriangle, Bell, BookOpen, Bookmark, Brain, Check, CheckCircle2, ChevronDown, ChevronRight, Circle, CircleDot, CircleMinus, Database,
  FilePen, FileSearch, FileText, FlaskConical, FolderTree, Globe, History, Lightbulb, ListChecks, Loader2, Search, ShieldQuestion,
  SquareTerminal, Target, UploadCloud, Users, Wrench, XCircle,
} from "lucide-react";
import type { Message, Part, ToolStatus } from "../lib/api";
import { useApp } from "../lib/store";
import { useChats } from "../lib/chats";
import { AttachmentChip, splitAttachments } from "./Composer";
import { isNothingNew } from "../lib/notify";
import { Badge, Button, ErrorNote, formatClock, formatTime, useNow } from "./ui";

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
  if (n === "save_paper") return Bookmark;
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
    case "save_paper": return [ing("Saving paper", "Saved paper"), oneLine(str("title"), 90)];
    case "stop_run": return [ing("Stopping run", "Stopped run"), str("run_id")];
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

// ---------- step rows ----------

type DiffLine = { sign: "+" | "-"; text: string };
interface StepInfo {
  kind: "shell" | "edit" | "read" | "other";
  detail?: string; path?: string; command?: string; output?: string; exit?: number;
  added?: number; removed?: number; diff?: DiffLine[];
}

const linesOf = (t: string) => (t ? t.replace(/\n$/, "").split("\n") : []);

/** What a compact step row shows: commands with their exit code, edits with +/− counts, reads with a range. */
function stepInfo(part: ToolPart): StepInfo {
  const v = parseInput(part.input);
  const o = (v && typeof v === "object" ? v : {}) as Record<string, unknown>;
  const str = (...ks: string[]) => { for (const k of ks) if (typeof o[k] === "string" && (o[k] as string)) return o[k] as string; return ""; };
  const num = (k: string) => (typeof o[k] === "number" ? (o[k] as number) : undefined);
  const n = part.name;
  if (n === "run_shell" || /^(bash|shell|exec_command|run_command)$/i.test(n)) {
    const out = part.output ?? "";
    const m = /\n?\[exit code (-?\d+)\]\s*$/.exec(out);
    return { kind: "shell", command: str("command", "cmd"), output: m ? out.slice(0, m.index) : out, exit: m ? Number(m[1]) : undefined };
  }
  if (n === "edit_file" || n === "write_file" || /^(edit|write|multiedit|apply_patch)$/i.test(n)) {
    const path = str("path", "file_path", "filePath");
    const oldT = str("old_text", "old_string");
    const newT = str("new_text", "new_string", "content");
    const removed = linesOf(oldT), added = linesOf(newT);
    const diff: DiffLine[] = [...removed.map((t) => ({ sign: "-" as const, text: t })), ...added.map((t) => ({ sign: "+" as const, text: t }))];
    return { kind: "edit", path, detail: path, added: added.length, removed: removed.length, diff };
  }
  if (n === "read_file" || /^(read|view)$/i.test(n)) {
    const path = str("path", "file_path", "filePath");
    const off = num("offset"), lim = num("limit");
    const range = off || lim ? ` · lines ${off ?? 1}–${lim ? (off ?? 1) + lim - 1 : "end"}` : "";
    // Only project-relative paths can open in the Files panel.
    const rel = path && !/^([a-z]:|[\\/])/i.test(path) ? path : undefined;
    return { kind: "read", path: rel, detail: path + range };
  }
  return { kind: "other" };
}

function DiffView({ lines }: { lines: DiffLine[] }) {
  const shown = lines.slice(0, 400);
  if (!shown.length) return <div className="text-[11px] text-fg-subtle">No changes in this step.</div>;
  return (
    <pre className="max-h-80 overflow-auto rounded bg-surface-2 py-1 font-mono text-[11px] leading-[16px]">
      {shown.map((l, i) => (
        <div key={i} className={clsx("whitespace-pre-wrap break-words px-2", l.sign === "+" ? "bg-good/10 text-fg" : "bg-danger/10 text-fg-muted")}>
          <span className={clsx("select-none pr-2", l.sign === "+" ? "text-good" : "text-danger")}>{l.sign}</span>{l.text}
        </div>
      ))}
      {lines.length > shown.length && <div className="px-2 text-fg-subtle">… {lines.length - shown.length} more lines</div>}
    </pre>
  );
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
  const step = stepInfo(part);
  if (part.name === "delegate") return <SubAgentCard part={part} live={live} elapsed={elapsed} />;
  const toggle = () => {
    // A read opens the file in the right panel; everything else expands in place.
    if (step.kind === "read" && step.path && !running) useApp.getState().openFile(step.path);
    else setOpen(!open);
  };

  return (
    <div className={clsx("rounded-md text-xs", open ? "bg-surface" : "", pending && "ring-1 ring-warn/40")}>
      <button
        type="button"
        onClick={toggle}
        aria-expanded={step.kind === "read" ? undefined : open}
        title={step.kind === "read" && step.path ? "Open in the Files panel" : undefined}
        className="flex w-full items-center gap-2 rounded-md px-2 py-1 text-left transition-colors hover:bg-surface-2"
      >
        {step.kind === "read" ? <span className="w-3.5 shrink-0" /> : open ? <ChevronDown className="size-3.5 shrink-0 text-fg-subtle" /> : <ChevronRight className="size-3.5 shrink-0 text-fg-subtle" />}
        {running ? (
          <Loader2 className="size-3.5 shrink-0 animate-spin text-accent" />
        ) : (
          <Icon className={clsx("size-3.5 shrink-0", pending ? "text-warn" : part.status === "error" ? "text-danger" : "text-fg-subtle")} />
        )}
        <span className={clsx("shrink-0", running ? "font-medium text-fg" : "text-fg-muted")}>{verb}</span>
        <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-fg-subtle" title={step.detail ?? detail}>{step.detail ?? detail}</span>
        {step.added != null && (
          <span className="tabular shrink-0 font-mono text-[11px]">
            <span className="text-good">+{step.added}</span> <span className="text-danger">−{step.removed ?? 0}</span>
          </span>
        )}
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
        ) : step.exit != null && part.status !== "pending_approval" && part.status !== "denied" ? (
          <span className={clsx("tabular shrink-0 font-mono text-[11px]", step.exit === 0 ? "text-fg-subtle" : "text-danger")}>exit {step.exit}</span>
        ) : part.status === "done" ? (
          <Check className="size-3.5 shrink-0 text-good" aria-label="done" />
        ) : (
          <Badge tone={st.tone} className="shrink-0">{st.label}</Badge>
        )}
      </button>
      {open && step.kind === "shell" && (
        <div className="px-2 pb-2 pt-1">
          <pre className="max-h-80 overflow-auto whitespace-pre-wrap break-words rounded bg-surface-2 p-2 font-mono text-[11px] text-fg">
            <span className="text-fg-subtle">&gt; </span>{step.command}
            {"\n"}
            <span className={part.status === "error" ? "text-danger" : "text-fg-muted"}>{step.output || (running ? "" : "(no output)")}</span>
          </pre>
        </div>
      )}
      {open && step.kind === "edit" && (
        <div className="px-2 pb-2 pt-1">
          <DiffView lines={step.diff ?? []} />
          {part.status === "error" && part.output && <div className="mt-1 font-mono text-[11px] text-danger">{part.output}</div>}
        </div>
      )}
      {open && step.kind === "other" && (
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

export type PlanItem = { content: string; status: "pending" | "in_progress" | "completed" };

export function planItems(part: ToolPart): PlanItem[] {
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
export function PlanCard({ items, live }: { items: PlanItem[]; live: boolean }) {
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

/** propose_plan (Plan mode): the structured plan, with Run this plan / Revise. */
function PlanProposalCard({ part, chatId, latest }: { part: ToolPart; chatId: string; latest: boolean }) {
  const v = parseInput(part.input);
  const o = (v && typeof v === "object" ? v : {}) as Record<string, unknown>;
  const str = (k: string) => (typeof o[k] === "string" ? (o[k] as string).trim() : "");
  const list = (k: string) => (Array.isArray(o[k]) ? (o[k] as unknown[]).filter((x): x is string => typeof x === "string" && !!x.trim()) : []);
  const steps = list("steps"), files = list("files"), risks = list("risks");
  const Block = ({ title, children }: { title: string; children: ReactNode }) => (
    <div>
      <div className="mb-0.5 text-[11px] font-semibold uppercase tracking-wide text-fg-subtle">{title}</div>
      <div className="text-xs leading-relaxed text-fg">{children}</div>
    </div>
  );
  return (
    <div className="rounded-xl border border-accent/30 bg-surface px-4 py-3.5">
      <div className="mb-2.5 flex items-center gap-2">
        <ListChecks className="size-4 text-accent" />
        <span className="text-sm font-semibold text-fg">Proposed plan</span>
        <span className="text-[11px] text-fg-subtle">{steps.length} step{steps.length === 1 ? "" : "s"}</span>
      </div>
      <div className="space-y-2.5">
        {str("goal") && <Block title="Goal">{str("goal")}</Block>}
        {str("context") && <Block title="Context found"><div className="whitespace-pre-wrap text-fg-muted">{str("context")}</div></Block>}
        {steps.length > 0 && (
          <Block title="Steps">
            <ol className="list-decimal space-y-0.5 pl-5">{steps.map((x, i) => <li key={i}>{x}</li>)}</ol>
          </Block>
        )}
        {files.length > 0 && (
          <Block title="Files to change">
            <ul className="space-y-0.5">{files.map((x, i) => <li key={i} className="font-mono text-[11px] text-fg-muted">{x}</li>)}</ul>
          </Block>
        )}
        {str("experiments") && <Block title="Experiments and compute"><div className="whitespace-pre-wrap">{str("experiments")}</div></Block>}
        {risks.length > 0 && (
          <Block title="Risks">
            <ul className="list-disc space-y-0.5 pl-5 text-fg-muted">{risks.map((x, i) => <li key={i}>{x}</li>)}</ul>
          </Block>
        )}
      </div>
      {latest && part.status === "done" && (
        <div className="mt-3 flex items-center gap-2 border-t border-border pt-3">
          <Button size="sm" variant="primary" onClick={() => useChats.getState().requestPlanAction(chatId, "run")}>Run this plan</Button>
          <Button size="sm" variant="secondary" onClick={() => useChats.getState().requestPlanAction(chatId, "revise")}>Revise</Button>
          <span className="text-[11px] text-fg-subtle">Run switches this chat from Plan to Auto.</span>
        </div>
      )}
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

/** Everything the agent did before its answer, behind one "Worked for … · N steps" line. */
function WorkFold({ parts, chatId, live, plan, firstPlanId, message }: {
  parts: Part[]; chatId: string; live: boolean; plan: PlanItem[]; firstPlanId?: string; message: Message;
}) {
  const [open, setOpen] = useState(false);
  const tools = parts.filter((p): p is ToolPart => p.type === "tool" && p.name !== "update_plan");
  const errors = tools.filter((p) => p.status === "error").length;
  const now = useNow(live);
  const starts = tools.map((p) => p.startedAt ?? toolStarts.get(p.id)).filter((x): x is number => !!x);
  const ends = tools.map((p) => p.endedAt ?? toolEnds.get(p.id)).filter((x): x is number => !!x);
  const first = starts.length ? Math.min(...starts, message.createdAt) : message.createdAt;
  const last = live ? now : ends.length ? Math.max(...ends) : null;
  const span = last && last > first ? last - first : null;
  const steps = tools.length + parts.filter((p) => p.type === "reasoning").length;
  if (!steps && !parts.some((p) => p.type === "text")) return null;
  const label = `${live ? "Working" : "Worked"}${span != null && span >= 1000 ? ` for ${formatClock(span)}` : ""}${steps ? ` · ${steps} step${steps === 1 ? "" : "s"}` : ""}`;
  return (
    <div className="text-xs">
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        aria-expanded={open}
        className="inline-flex items-center gap-1.5 rounded-md px-1.5 py-1 text-fg-subtle transition-colors hover:bg-surface-2 hover:text-fg-muted"
      >
        {open ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />}
        <span className="tabular">{label}</span>
        {errors > 0 && <Badge tone="bad">{errors} failed</Badge>}
      </button>
      {open && (
        <div className="ml-2.5 mt-1 space-y-1 border-l border-border pl-2.5">
          {parts.map((p, i) => <WorkPart key={(p.type === "tool" && p.id) || i} part={p} chatId={chatId} live={false} plan={plan} firstPlanId={firstPlanId} at={message.createdAt} />)}
        </div>
      )}
    </div>
  );
}

/** One part inside the work list (or the live tail): steps compact, narration muted. */
function WorkPart({ part: p, chatId, live, plan, firstPlanId, at, latestPlan }: {
  part: Part; chatId: string; live: boolean; plan: PlanItem[]; firstPlanId?: string; at: number;
  /** This message is the chat's last, so its proposed plan can still be run. */
  latestPlan?: boolean;
}) {
  switch (p.type) {
    case "tool":
      if (p.name === "update_plan" && p.status !== "error") return p.id === firstPlanId && plan.length ? <PlanCard items={plan} live={live} /> : null;
      if (p.name === "propose_plan" && p.status !== "error") return <PlanProposalCard part={p} chatId={chatId} latest={!!latestPlan} />;
      return <ToolCard part={p} chatId={chatId} live={live} />;
    case "text":
      return p.text ? <div className="text-fg-muted [&_.prose-lf]:text-[13px] [&_.prose-lf]:text-fg-muted"><Markdown text={p.text} /></div> : null;
    case "reasoning":
      return <Reasoning text={p.text} live={live} />;
    case "error":
      return <ErrorNote error={p.text} />;
    case "notice":
      return <NoticeCard part={p} at={at} />;
    default:
      return null;
  }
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

/** Live parts that stay in view while the turn runs: anything waiting or running, and the latest part. */
function isCurrent(p: Part, i: number, n: number): boolean {
  if (i === n - 1) return true;
  return p.type === "tool" && (p.status === "running" || p.status === "pending_approval");
}

function AssistantParts({ message, chatId, live, last }: { message: Message; chatId: string; live: boolean; last?: boolean }) {
  // The plan is shown once, as a card where it first appeared, with its latest items.
  const plans = message.parts.filter((p): p is ToolPart => p.type === "tool" && p.name === "update_plan" && p.status !== "error");
  const plan = plans.length ? planItems(plans[plans.length - 1]) : [];
  const firstPlanId = plans[0]?.id;
  const parts = message.parts.filter((p) => !(p.type === "tool" && p.name === "update_plan" && p.id !== firstPlanId && p.status !== "error"));

  // The answer is the text after the last step; everything before it is the work.
  let cut = parts.length;
  while (cut > 0 && parts[cut - 1].type === "text") cut--;
  const work = parts.slice(0, cut);
  const answer = parts.slice(cut);
  // Errors, notices and proposed plans stay visible; they are not steps.
  const visible = (p: Part) => p.type === "error" || p.type === "notice" || (p.type === "tool" && p.name === "propose_plan");

  if (!live) {
    const folded = work.filter((p) => !visible(p));
    const shown = work.filter(visible);
    return (
      <div className="min-w-0 space-y-2">
        {folded.length > 0 && <WorkFold parts={folded} chatId={chatId} live={false} plan={plan} firstPlanId={firstPlanId} message={message} />}
        {shown.map((p, i) => <WorkPart key={`v${i}`} part={p} chatId={chatId} live={false} plan={plan} firstPlanId={firstPlanId} at={message.createdAt} latestPlan={last} />)}
        {answer.map((p, i) => (p.type === "text" && p.text ? <Markdown key={`a${i}`} text={p.text} /> : null))}
      </div>
    );
  }

  // Live: finished steps fold away; the current step, anything waiting and the plan stay in view.
  const all = [...work, ...answer];
  const n = all.length;
  const done = all.filter((p, i) => !isCurrent(p, i, n) && !visible(p) && !(p.type === "tool" && p.id === firstPlanId) && !(i >= cut));
  const current = all.filter((p, i) => isCurrent(p, i, n) || visible(p) || i >= cut);
  return (
    <div className="min-w-0 space-y-2">
      {done.length > 0 && <WorkFold parts={done} chatId={chatId} live plan={plan} firstPlanId={firstPlanId} message={message} />}
      {plan.length > 0 && <PlanCard items={plan} live />}
      {current.map((p, i) => {
        const isAnswer = all.indexOf(p) >= cut;
        if (isAnswer) return p.type === "text" && p.text ? <Markdown key={`c${i}`} text={p.text} /> : null;
        return <WorkPart key={(p.type === "tool" && p.id) || `c${i}`} part={p} chatId={chatId} live plan={[]} firstPlanId={undefined} at={message.createdAt} />;
      })}
    </div>
  );
}

function MessageViewImpl({
  message, chatId, live = false, noticeRunIds, last,
}: { message: Message; chatId: string; live?: boolean; noticeRunIds?: string[]; last?: boolean }) {
  if (message.hidden) return <NoticeMessage message={message} />;
  if (message.role === "user") {
    const { text, paths } = splitAttachments(message.parts.map((p) => ("text" in p ? p.text : "")).join("\n"));
    return (
      <div className="flex flex-col items-end gap-1">
        <div className="max-w-[80%] whitespace-pre-wrap break-words rounded-lg rounded-br-sm bg-accent/10 px-3.5 py-2 text-sm text-fg">
          {text}
        </div>
        {paths.length > 0 && <div className="flex max-w-[80%] flex-wrap justify-end gap-1">{paths.map((p) => <AttachmentChip key={p} path={p} />)}</div>}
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
  return <AssistantParts message={message} chatId={chatId} live={live} last={last} />;
}

const MessageView = memo(MessageViewImpl);
export default MessageView;
