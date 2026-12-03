import { useEffect, useState, type ReactNode } from "react";
import clsx from "clsx";
import {
  BookOpen, FlaskConical, FolderPlus, LayoutGrid, MessagesSquare, Plus, Settings as SettingsIcon, SlidersHorizontal, Sparkles, Target,
} from "lucide-react";
import { api, type Project } from "./lib/api";
import { useApp, type View } from "./lib/store";
import { projectCompute, startLiveFeeds, useLive } from "./lib/status";
import { startNotifications } from "./lib/notify";
import { IconButton } from "./components/ui";
import { ComputeBadge } from "./components/ProjectCard";
import Onboarding from "./pages/Onboarding";
import Settings from "./pages/Settings";
import ChatPage from "./pages/Chat";
import RunsPage from "./pages/Runs";
import LiteraturePage from "./pages/Literature";
import Dashboard from "./pages/Dashboard";
import ProjectSettings from "./pages/ProjectSettings";
import ResearchPage from "./pages/Research";
import SkillsPage from "./pages/Skills";
import { SupportButton } from "./components/SupportDialog";
import ProjectDialog from "./components/ProjectDialog";
import ActivityRail from "./components/ActivityRail";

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
interface Signal { activeRuns: number; dot: Dot; waitingChatId: string | null; unseenChatId: string | null }
const DOT_TEXT: Record<Exclude<Dot, null>, string> = { warn: "A chat needs approval", busy: "The agent is working", unseen: "New report" };

/** Per-project signals for the sidebar: active runs, and whether a chat needs a look. */
function useProjectSignals() {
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
  icon: Icon, label, active, onClick, children, indent, disabled, title,
}: {
  icon: typeof MessagesSquare; label: string; active: boolean; onClick: () => void; children?: ReactNode;
  indent?: boolean; disabled?: boolean; title?: string;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      title={title}
      aria-current={active ? "page" : undefined}
      className={clsx(
        "relative flex h-8 w-full items-center gap-2.5 rounded-lg text-[13px] transition-colors disabled:cursor-not-allowed disabled:opacity-40",
        indent ? "pl-8 pr-2.5" : "px-2.5",
        active ? "bg-surface-2 font-medium text-fg" : "text-fg-muted hover:bg-surface-2/70 hover:text-fg",
      )}
    >
      {active && <span aria-hidden className="absolute inset-y-2 left-0 w-0.5 rounded-full bg-accent" />}
      <Icon className={clsx("shrink-0", indent ? "size-3.5" : "size-4")} />
      <span className="min-w-0 flex-1 truncate text-left">{label}</span>
      {children}
    </button>
  );
}

const PROJECT_VIEWS: View[] = ["chat", "runs", "research", "project-settings"];

function ProjectRow({
  p, current, signal, view, onSelect, onChats, setView,
}: {
  p: Project; current: boolean; signal?: Signal;
  view: View; onSelect: () => void; onChats: () => void; setView: (v: View) => void;
}) {
  return (
    <li>
      <button
        type="button"
        onClick={onSelect}
        aria-current={current ? "true" : undefined}
        title={signal?.waitingChatId ? "Open the chat that needs approval" : undefined}
        className={clsx(
          "flex h-9 w-full items-center gap-2 rounded-lg px-2.5 text-left transition-colors",
          current ? "text-fg" : "text-fg-muted hover:bg-surface-2/70 hover:text-fg",
        )}
      >
        <span
          aria-hidden
          className={clsx(
            "flex size-5 shrink-0 items-center justify-center rounded-md text-[10px] font-semibold uppercase",
            current ? "bg-accent text-accent-fg" : "bg-surface-3 text-fg-muted",
          )}
        >
          {p.name.trim().charAt(0) || "P"}
        </span>
        <span className={clsx("min-w-0 flex-1 truncate text-[13px]", current && "font-medium")}>{p.name}</span>
        <SignalDot dot={signal?.dot ?? null} />
        <ComputeBadge kind={projectCompute(p)} />
      </button>
      {current && (
        <div className="mt-px space-y-px pb-1">
          <NavItem indent icon={MessagesSquare} label="Chats" active={view === "chat"} onClick={onChats}>
            <SignalDot dot={signal?.dot ?? null} />
          </NavItem>
          <NavItem indent icon={FlaskConical} label="Runs" active={view === "runs"} onClick={() => setView("runs")}>
            {!!signal?.activeRuns && (
              <span className="tabular rounded-full bg-accent/15 px-1.5 text-[11px] font-semibold leading-[18px] text-accent" aria-label={`${signal.activeRuns} active`}>
                {signal.activeRuns}
              </span>
            )}
          </NavItem>
          <NavItem indent icon={Target} label="Research" active={view === "research"} onClick={() => setView("research")} />
          <NavItem indent icon={SlidersHorizontal} label="Project settings" active={view === "project-settings"} onClick={() => setView("project-settings")} />
        </div>
      )}
    </li>
  );
}

export default function App() {
  const { view, setView, projects, projectId, chatId, selectProject, openChat, refreshProjects } = useApp();
  const [ready, setReady] = useState(false);
  const [newProject, setNewProject] = useState(false);
  const railOpen = useApp((s) => s.railOpen);
  const toggleRail = useApp((s) => s.toggleRail);

  useEffect(() => {
    (async () => {
      // The backend can still be starting when the page loads (e.g. after a restart), so a
      // failed first read is retried instead of showing an empty app or the onboarding.
      const retry = async <T,>(fn: () => Promise<T>, fallback: T): Promise<T> => {
        for (let i = 0; i < 20; i++) {
          try { return await fn(); } catch { await new Promise((r) => setTimeout(r, Math.min(250 * (i + 1), 1500))); }
        }
        return fallback;
      };
      const [settings] = await Promise.all([
        retry(() => api.getSettings(), {} as Record<string, unknown>),
        retry(() => refreshProjects(), []),
      ]);
      const theme = settings["ui.theme"];
      if (theme === "light" || theme === "dark") document.documentElement.dataset.theme = theme;
      if (!settings["onboarding.done"]) setView("onboarding");
      else setView("dashboard");
      setReady(true);
    })();
  }, []);

  // Live status + desktop notifications for the whole session.
  useEffect(() => {
    const stopFeeds = startLiveFeeds();
    const stopNotify = startNotifications();
    return () => { stopFeeds(); stopNotify(); };
  }, []);

  // Opening a chat (with the window focused) clears its "unseen report" dot.
  useEffect(() => {
    const clear = () => {
      const s = useApp.getState();
      if (s.view === "chat" && s.chatId && document.hasFocus()) useLive.getState().markSeen(s.chatId);
    };
    clear();
    window.addEventListener("focus", clear);
    return () => window.removeEventListener("focus", clear);
  }, [view, chatId]);

  // Ctrl+. toggles the Activity rail.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.key === ".") {
        e.preventDefault();
        toggleRail();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [toggleRail]);

  const signals = useProjectSignals();

  if (!ready) return <div className="h-full bg-bg" />;

  if (view === "onboarding") {
    return (
      <Onboarding
        onDone={async () => {
          await api.setSetting("onboarding.done", true);
          await refreshProjects();
          setView("dashboard");
        }}
      />
    );
  }

  const hasProject = !!projectId && projects.some((p) => p.id === projectId);
  const inProject = PROJECT_VIEWS.includes(view);
  const openDashboard = () => setView("dashboard");
  return (
    <div className="flex h-full bg-bg text-fg">
      <aside className="flex w-60 shrink-0 flex-col border-r border-border bg-surface" aria-label="Main">
        <div className="flex h-12 items-center gap-2.5 px-4">
          <div className="flex size-6 items-center justify-center rounded-md bg-accent text-accent-fg">
            <Mark />
          </div>
          <span className="text-sm font-semibold tracking-tight">LabForge</span>
        </div>

        <nav className="flex min-h-0 flex-1 flex-col" aria-label="Sections">
          <div className="px-2 pb-2">
            <NavItem icon={LayoutGrid} label="Dashboard" active={view === "dashboard"} onClick={openDashboard} />
          </div>

          <div className="flex items-center justify-between px-4 pb-1 pt-3">
            <span className="text-[11px] font-semibold uppercase tracking-wide text-fg-subtle">Projects</span>
            <IconButton label="Add a project" className="size-6" onClick={() => setNewProject(true)}>
              <Plus className="size-3.5" />
            </IconButton>
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-2">
            {projects.length > 0 ? (
              <ul className="space-y-px">
                {projects.map((p) => {
                  const current = p.id === projectId && inProject && hasProject;
                  const sig = signals[p.id];
                  return (
                    <ProjectRow
                      key={p.id}
                      p={p}
                      current={current}
                      signal={sig}
                      view={view}
                      onSelect={() => {
                        // Land on the chat that waits for approval; otherwise keep the open chat when
                        // this project is already current, or open the project fresh.
                        if (sig?.waitingChatId) {
                          if (!current) selectProject(p.id);
                          openChat(sig.waitingChatId);
                        } else if (current) {
                          setView("chat");
                        } else {
                          selectProject(p.id);
                          if (sig?.unseenChatId) openChat(sig.unseenChatId);
                        }
                      }}
                      onChats={() => (sig?.waitingChatId && sig.dot === "warn" ? openChat(sig.waitingChatId) : setView("chat"))}
                      setView={setView}
                    />
                  );
                })}
              </ul>
            ) : (
              <button
                type="button"
                onClick={() => setNewProject(true)}
                className="flex h-9 w-full items-center gap-2 rounded-lg border border-dashed border-border px-2.5 text-xs text-fg-muted hover:border-accent/40 hover:text-fg"
              >
                <FolderPlus className="size-3.5" /> Add a project folder
              </button>
            )}
          </div>

          <div className="space-y-px border-t border-border/70 px-2 pb-4 pt-2">
            <NavItem icon={BookOpen} label="Literature" active={view === "literature"} onClick={() => setView("literature")} />
            <NavItem icon={Sparkles} label="Skills & agents" active={view === "skills"} onClick={() => setView("skills")} />
            <NavItem icon={SettingsIcon} label="Settings" active={view === "settings"} onClick={() => setView("settings")} />
            <div className="pt-2"><SupportButton /></div>
          </div>
        </nav>
      </aside>

      <main className="flex min-w-0 flex-1 flex-col">
        {(view === "dashboard" || (inProject && !hasProject)) && <Dashboard onNewProject={() => setNewProject(true)} />}
        {view === "chat" && hasProject && <ChatPage key={projectId} />}
        {view === "runs" && hasProject && <RunsPage key={projectId} />}
        {view === "research" && hasProject && <ResearchPage key={projectId} />}
        {view === "project-settings" && hasProject && <ProjectSettings key={projectId} />}
        {view === "skills" && <SkillsPage />}
        {view === "literature" && <LiteraturePage />}
        {view === "settings" && <Settings />}
      </main>

      <ActivityRail open={railOpen} onToggle={toggleRail} />

      {newProject && (
        <ProjectDialog
          onClose={() => setNewProject(false)}
          onSaved={async (p) => {
            setNewProject(false);
            await refreshProjects();
            selectProject(p.id);
          }}
        />
      )}
    </div>
  );
}
