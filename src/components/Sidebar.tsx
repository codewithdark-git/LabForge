// Left sidebar. Outside a project it is the app home (Projects, Literature, Skills, Settings and
// the project list). With a project open it shows only that project: its pages and its chats.
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import clsx from "clsx";
import {
  ArrowLeft, BookOpen, Bot, Check, FlaskConical, FolderPlus, GraduationCap, LayoutGrid, MessagesSquare, Pencil, Plus, Search,
  Settings as SettingsIcon, SlidersHorizontal, Sparkles, Target, Trash2, X,
} from "lucide-react";
import { AGENT_LABELS, api, errText, isBuiltinAgent, type Chat, type Project } from "../lib/api";
import { LOCAL_AGENTS_ENABLED } from "../lib/features";
import { useApp, type View } from "../lib/store";
import { useChats } from "../lib/chats";
import { projectCompute, useLive } from "../lib/status";
import { IconButton, Skeleton, timeAgo, useNow } from "./ui";
import { ComputeBadge } from "./ProjectCard";
import StatusBadge from "./StatusBadge";
import { MenuItem, Popover } from "./PermissionPicker";
import { SupportButton } from "./SupportDialog";

/** Brand mark: a flask outline with a level line, drawn for LabForge. */
function Mark() {
  return (
    <svg viewBox="0 0 24 24" className="size-4" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M9.5 3h5M10 3v5.5L5 18a2 2 0 0 0 1.8 3h10.4A2 2 0 0 0 19 18l-5-9.5V3" />
      <path d="M7.2 14h9.6" />
    </svg>
  );
}

type Dot = "warn" | "busy" | "unseen" | null;
/** Sidebar signals of one project; the chat ids say where a click should land. */
export interface Signal { activeRuns: number; dot: Dot; waitingChatId: string | null; unseenChatId: string | null }
const DOT_TEXT: Record<Exclude<Dot, null>, string> = { warn: "A chat needs approval", busy: "The agent is working", unseen: "New report" };

/** Per-project signals: active runs, and whether a chat needs a look. */
export function useProjectSignals() {
  const runs = useLive((s) => s.runs);
  const byChat = useLive((s) => s.byChat);
  const unseen = useLive((s) => s.unseen);
  const chats = useLive((s) => s.chats);
  const out: Record<string, Signal> = {};
  const get = (pid: string) => (out[pid] ??= { activeRuns: 0, dot: null, waitingChatId: null, unseenChatId: null });
  for (const r of Object.values(runs)) get(r.projectId).activeRuns++;
  const rank = { warn: 3, busy: 2, unseen: 1 } as const;
  const bump = (pid: string, d: Exclude<Dot, null>) => {
    const e = get(pid);
    if (!e.dot || rank[d] > rank[e.dot]) e.dot = d;
  };
  for (const c of Object.values(chats).sort((a, b) => b.updatedAt - a.updatedAt)) {
    const st = byChat[c.id]?.state;
    const e = get(c.projectId);
    if (st === "waiting_approval") {
      bump(c.projectId, "warn");
      e.waitingChatId ??= c.id;
    } else if (st === "thinking" || st === "running_tools") bump(c.projectId, "busy");
    if (unseen[c.id]) {
      bump(c.projectId, "unseen");
      e.unseenChatId ??= c.id;
    }
  }
  return out;
}

function SignalDot({ dot }: { dot: Dot }) {
  if (!dot) return null;
  return (
    <span
      role="status"
      aria-label={DOT_TEXT[dot]}
      title={DOT_TEXT[dot]}
      className={clsx("size-2 shrink-0 rounded-full", dot === "warn" ? "bg-warn" : dot === "busy" ? "animate-pulse bg-accent" : "bg-accent")}
    />
  );
}

function NavItem({
  icon: Icon, label, active, onClick, children, title,
}: {
  icon: typeof MessagesSquare; label: string; active: boolean; onClick: () => void; children?: ReactNode; title?: string;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      title={title}
      aria-current={active ? "page" : undefined}
      className={clsx(
        "relative flex h-8 w-full items-center gap-2.5 rounded-lg px-2.5 text-[13px] transition-colors",
        active ? "bg-surface-2 font-medium text-fg" : "text-fg-muted hover:bg-surface-2/70 hover:text-fg",
      )}
    >
      {active && <span aria-hidden className="absolute inset-y-2 left-0 w-0.5 rounded-full bg-accent" />}
      <Icon className="size-4 shrink-0" />
      <span className="min-w-0 flex-1 truncate text-left">{label}</span>
      {children}
    </button>
  );
}

function ProjectInitial({ p, accent }: { p: Project; accent?: boolean }) {
  return (
    <span
      aria-hidden
      className={clsx(
        "flex size-5 shrink-0 items-center justify-center rounded-md text-[10px] font-semibold uppercase",
        accent ? "bg-accent text-accent-fg" : "bg-surface-3 text-fg-muted",
      )}
    >
      {p.name.trim().charAt(0) || "P"}
    </span>
  );
}

function Brand() {
  return (
    <div className="flex h-12 shrink-0 items-center gap-2.5 px-4">
      <div className="flex size-6 items-center justify-center rounded-md bg-accent text-accent-fg">
        <Mark />
      </div>
      <span className="text-sm font-semibold tracking-tight">LabForge</span>
    </div>
  );
}

// ---------- home ----------

function HomeNav({ onNewProject }: { onNewProject: () => void }) {
  const { view, setView, projects, selectProject, openChat } = useApp();
  const signals = useProjectSignals();
  return (
    <nav className="flex min-h-0 flex-1 flex-col" aria-label="Sections">
      <div className="space-y-px px-2 pb-2">
        <NavItem icon={LayoutGrid} label="Projects" active={view === "dashboard"} onClick={() => setView("dashboard")} />
        <NavItem icon={BookOpen} label="Literature" active={view === "literature"} onClick={() => setView("literature")} />
        <NavItem icon={Sparkles} label="Skills & agents" active={view === "skills"} onClick={() => setView("skills")} />
        <NavItem icon={SettingsIcon} label="Settings" active={view === "settings"} onClick={() => setView("settings")} />
      </div>

      <div className="flex items-center justify-between px-4 pb-1 pt-3">
        <span className="text-[11px] font-semibold uppercase tracking-wide text-fg-subtle">Open a project</span>
        <IconButton label="Add a project" className="size-6" onClick={onNewProject}>
          <Plus className="size-3.5" />
        </IconButton>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-2">
        {projects.length > 0 ? (
          <ul className="space-y-px">
            {projects.map((p) => {
              const sig = signals[p.id];
              return (
                <li key={p.id}>
                  <button
                    type="button"
                    onClick={() => {
                      selectProject(p.id);
                      // Land on the chat that waits for approval or has a new report.
                      const target = sig?.waitingChatId ?? sig?.unseenChatId;
                      if (target) openChat(target);
                    }}
                    title={sig?.waitingChatId ? "Open the chat that needs approval" : `Open ${p.name}`}
                    className="flex h-9 w-full items-center gap-2 rounded-lg px-2.5 text-left text-fg-muted transition-colors hover:bg-surface-2/70 hover:text-fg"
                  >
                    <ProjectInitial p={p} />
                    <span className="min-w-0 flex-1 truncate text-[13px]">{p.name}</span>
                    {!!sig?.activeRuns && (
                      <span className="tabular text-[11px] text-accent" aria-label={`${sig.activeRuns} active runs`}>{sig.activeRuns}</span>
                    )}
                    <SignalDot dot={sig?.dot ?? null} />
                    <ComputeBadge kind={projectCompute(p)} />
                  </button>
                </li>
              );
            })}
          </ul>
        ) : (
          <button
            type="button"
            onClick={onNewProject}
            className="flex h-9 w-full items-center gap-2 rounded-lg border border-dashed border-border px-2.5 text-xs text-fg-muted hover:border-accent/40 hover:text-fg"
          >
            <FolderPlus className="size-3.5" /> Add a project folder
          </button>
        )}
      </div>
    </nav>
  );
}

// ---------- project ----------

const PROJECT_PAGES: { view: View; label: string; icon: typeof MessagesSquare }[] = [
  { view: "runs", label: "Runs", icon: FlaskConical },
  { view: "research", label: "Research", icon: Target },
  { view: "literature", label: "Literature", icon: BookOpen },
  { view: "skills", label: "Skills", icon: Sparkles },
  { view: "project-settings", label: "Settings", icon: SlidersHorizontal },
];

export function NewChatMenu({ children, triggerClass, align = "end" }: { children: ReactNode; triggerClass?: string; align?: "start" | "end" }) {
  const [open, setOpen] = useState(false);
  const creating = useChats((s) => s.creating);
  const create = (agent: "builtin" | "mlintern") => { setOpen(false); void useChats.getState().create(agent); };
  return (
    <Popover
      open={open}
      onOpenChange={setOpen}
      side="bottom"
      align={align}
      disabled={creating}
      triggerLabel="New chat"
      triggerTitle="New chat"
      triggerClass={triggerClass}
      trigger={children}
      panelClass="w-72"
    >
      <div className="px-2 pb-1 pt-1.5 text-[11px] font-medium text-fg-subtle">New chat with</div>
      <MenuItem
        icon={<Bot className="size-3.5" />}
        label="Agent"
        hint="Reads and edits your code, runs experiments locally or on Kaggle, reports results."
        onSelect={() => create("builtin")}
      />
      <MenuItem
        icon={<GraduationCap className="size-3.5 text-accent" />}
        label="ML Intern"
        hint="An ML engineer for the Hugging Face ecosystem: researches papers, models and datasets, validates, trains and pushes to the Hub."
        onSelect={() => create("mlintern")}
      />
    </Popover>
  );
}

function ChatRow({ c, active, now }: { c: Chat; active: boolean; now: number }) {
  const st = useLive((s) => s.byChat[c.id]);
  const isNew = useLive((s) => !!s.unseen[c.id]) && !active;
  const running = useChats((s) => s.running.has(c.id));
  const [mode, setMode] = useState<"view" | "rename" | "delete">("view");
  const [title, setTitle] = useState(c.title);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => { setTitle(c.title); }, [c.title]);

  const rename = async () => {
    const t = title.trim();
    setMode("view");
    if (!t || t === c.title) { setTitle(c.title); return; }
    try {
      useChats.getState().upsert(await api.saveChat({
        id: c.id, projectId: c.projectId, agent: c.agent, providerId: c.providerId ?? null,
        model: c.model ?? null, permissionMode: c.permissionMode, title: t,
      }));
    } catch (e) {
      setError(`Could not rename: ${errText(e)}`);
    }
  };
  const remove = async () => {
    try { await useChats.getState().remove(c.id); } catch (e) { setMode("view"); setError(`Could not delete: ${errText(e)}`); }
  };

  if (mode === "rename") {
    return (
      <div className="px-1 py-0.5">
        <input
          autoFocus
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          onBlur={rename}
          onKeyDown={(e) => {
            if (e.key === "Enter") { e.preventDefault(); void rename(); }
            if (e.key === "Escape") { e.preventDefault(); setTitle(c.title); setMode("view"); }
          }}
          aria-label="Chat title"
          className="h-7 w-full rounded-md border border-accent/50 bg-bg px-2 text-[13px] text-fg outline-none"
        />
      </div>
    );
  }
  if (mode === "delete") {
    return (
      <div className="flex items-center gap-1 rounded-md bg-danger/5 px-2.5 py-1.5 text-[12px]">
        <span className="min-w-0 flex-1 truncate text-fg">Delete “{c.title || "New chat"}”?</span>
        <IconButton label="Delete chat" className="size-6 text-danger" onClick={remove}><Check className="size-3.5" /></IconButton>
        <IconButton label="Keep" className="size-6" onClick={() => setMode("view")}><X className="size-3.5" /></IconButton>
      </div>
    );
  }
  const agentLabel = c.agent === "mlintern" || (LOCAL_AGENTS_ENABLED && !isBuiltinAgent(c.agent)) ? `${AGENT_LABELS[c.agent] ?? c.agent} · ` : "";
  return (
    <div className="group relative">
      <button
        type="button"
        onClick={() => useApp.getState().openChat(c.id)}
        onDoubleClick={() => setMode("rename")}
        aria-current={active || undefined}
        className={clsx(
          "flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left transition-colors",
          active ? "bg-surface-2" : "hover:bg-surface-2/60",
        )}
      >
        <span className="min-w-0 flex-1">
          <span className={clsx("block truncate text-[13px]", isNew ? "font-semibold text-fg" : active ? "text-fg" : "text-fg-muted")}>
            {c.title || "New chat"}
          </span>
          <span className="block truncate text-[11px] text-fg-subtle">
            {agentLabel}{c.autoresearch || c.permissionMode === "autoresearch" ? "AutoResearch · " : ""}{timeAgo(c.updatedAt, now)}
          </span>
        </span>
        <span className="group-hover:invisible">
          {st && st.state !== "idle" ? (
            <StatusBadge status={st} variant="icon" />
          ) : running ? (
            <StatusBadge status="thinking" variant="icon" />
          ) : isNew ? (
            <span className="block size-2 shrink-0 rounded-full bg-accent" role="status" aria-label="New report" title="New report" />
          ) : null}
        </span>
      </button>
      <div className="absolute inset-y-0 right-1 hidden items-center gap-0.5 group-hover:flex group-focus-within:flex">
        <IconButton label="Rename chat" className="size-6" onClick={() => setMode("rename")}><Pencil className="size-3" /></IconButton>
        <IconButton label="Delete chat" className="size-6 hover:text-danger" onClick={() => setMode("delete")}><Trash2 className="size-3" /></IconButton>
      </div>
      {error && <div className="px-2.5 pb-1 text-[11px] text-danger">{error}</div>}
    </div>
  );
}

function ChatList() {
  const projectId = useApp((s) => s.projectId);
  const chatId = useApp((s) => s.chatId);
  const view = useApp((s) => s.view);
  const chats = useChats((s) => (s.projectId === projectId ? s.chats : null));
  const error = useChats((s) => s.error);
  const [query, setQuery] = useState("");
  const [searching, setSearching] = useState(false);
  const searchRef = useRef<HTMLInputElement>(null);
  const now = useNow(true, 60_000);

  useEffect(() => { if (projectId) void useChats.getState().load(projectId); }, [projectId]);
  useEffect(() => { if (searching) searchRef.current?.focus(); }, [searching]);

  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    return q ? (chats ?? []).filter((c) => (c.title || "New chat").toLowerCase().includes(q)) : chats;
  }, [chats, query]);

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex h-8 items-center gap-1 px-4 pt-2">
        <span className="flex-1 text-[11px] font-semibold uppercase tracking-wide text-fg-subtle">Chats</span>
        <IconButton label="Search chats" className="size-6" active={searching} onClick={() => { setSearching((s) => !s); setQuery(""); }}>
          <Search className="size-3.5" />
        </IconButton>
        <NewChatMenu triggerClass="size-6 px-0 justify-center">
          <Plus className="size-3.5" />
        </NewChatMenu>
      </div>
      {searching && (
        <div className="px-2 pb-1 pt-1">
          <input
            ref={searchRef}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Escape") { setSearching(false); setQuery(""); } }}
            placeholder="Search chats"
            aria-label="Search chats"
            className="h-7 w-full rounded-md border border-border bg-bg px-2 text-[12px] text-fg outline-none placeholder:text-fg-subtle focus:border-accent/50"
          />
        </div>
      )}
      {error && <div className="px-4 pb-1 text-[11px] text-danger">{error}</div>}
      <nav className="min-h-0 flex-1 space-y-px overflow-y-auto px-2 pb-3 pt-1" aria-label="Chats">
        {!shown && (
          <div className="space-y-3 px-2 py-2">
            <Skeleton className="h-3 w-3/4" /><Skeleton className="h-3 w-1/2" /><Skeleton className="h-3 w-2/3" />
          </div>
        )}
        {shown?.length === 0 && (
          <div className="px-2.5 py-2 text-xs leading-relaxed text-fg-muted">{query ? "No chat matches." : "No chats yet. Press + to start one."}</div>
        )}
        {shown?.map((c) => <ChatRow key={c.id} c={c} active={view === "chat" && c.id === chatId} now={now} />)}
      </nav>
    </div>
  );
}

function ProjectNav({ project }: { project: Project }) {
  const { view, setView, closeProject } = useApp();
  const signal = useProjectSignals()[project.id];
  return (
    <nav className="flex min-h-0 flex-1 flex-col" aria-label={`Project ${project.name}`}>
      <div className="px-2">
        <button
          type="button"
          onClick={closeProject}
          className="flex h-7 w-full items-center gap-1.5 rounded-md px-2.5 text-[12px] text-fg-subtle transition-colors hover:bg-surface-2/70 hover:text-fg"
        >
          <ArrowLeft className="size-3.5" /> All projects
        </button>
        <div className="mt-1 flex h-9 items-center gap-2 px-2.5" title={project.path}>
          <ProjectInitial p={project} accent />
          <span className="min-w-0 flex-1 truncate text-[13px] font-semibold text-fg">{project.name}</span>
          <ComputeBadge kind={projectCompute(project)} />
        </div>
      </div>
      <div className="space-y-px px-2 pb-1 pt-1">
        {PROJECT_PAGES.map((pg) => (
          <NavItem key={pg.view} icon={pg.icon} label={pg.label} active={view === pg.view} onClick={() => setView(pg.view)}>
            {pg.view === "runs" && !!signal?.activeRuns && (
              <span className="tabular rounded-full bg-accent/15 px-1.5 text-[11px] font-semibold leading-[18px] text-accent" aria-label={`${signal.activeRuns} active`}>
                {signal.activeRuns}
              </span>
            )}
          </NavItem>
        ))}
      </div>
      <div className="mx-4 border-t border-border/70" />
      <ChatList />
    </nav>
  );
}

// ---------- sidebar ----------

export default function Sidebar({ onNewProject }: { onNewProject: () => void }) {
  const projectOpen = useApp((s) => s.projectOpen);
  const project = useApp((s) => s.projects.find((p) => p.id === s.projectId) ?? null);
  const view = useApp((s) => s.view);
  const inProject = projectOpen && !!project;
  return (
    <aside className="flex w-60 shrink-0 flex-col border-r border-border bg-surface" aria-label="Main">
      <Brand />
      {inProject ? <ProjectNav key={project.id} project={project} /> : <HomeNav onNewProject={onNewProject} />}
      <div className="flex items-center gap-1 border-t border-border/70 px-2 py-2">
        <div className="min-w-0 flex-1"><SupportButton /></div>
        {inProject && (
          <IconButton label="App settings" active={view === "settings"} onClick={() => useApp.getState().setView("settings")}>
            <SettingsIcon className="size-4" />
          </IconButton>
        )}
      </div>
    </aside>
  );
}
