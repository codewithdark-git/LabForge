import { useCallback, useEffect, useState } from "react";
import clsx from "clsx";
import { BookOpen, FlaskConical, FolderPlus, MessagesSquare, Settings as SettingsIcon } from "lucide-react";
import { api } from "./lib/api";
import { useApp, type View } from "./lib/store";
import { needsEye, startLiveFeeds, useLive } from "./lib/status";
import { startNotifications } from "./lib/notify";
import { IconButton, Select } from "./components/ui";
import Onboarding from "./pages/Onboarding";
import Settings from "./pages/Settings";
import ChatPage from "./pages/Chat";
import RunsPage from "./pages/Runs";
import LiteraturePage from "./pages/Literature";
import Home from "./pages/Home";
import ProjectDialog from "./components/ProjectDialog";
import ActivityRail from "./components/ActivityRail";

const NAV: { id: View; label: string; icon: typeof MessagesSquare; needsProject?: boolean }[] = [
  { id: "chat", label: "Chats", icon: MessagesSquare, needsProject: true },
  { id: "runs", label: "Runs", icon: FlaskConical, needsProject: true },
  { id: "literature", label: "Literature", icon: BookOpen },
  { id: "settings", label: "Settings", icon: SettingsIcon },
];

const RAIL_KEY = "lf.rail.open";
function readRail(): boolean {
  try { return localStorage.getItem(RAIL_KEY) !== "0"; } catch { return true; }
}

/** Brand mark: a flask outline with a level line, drawn for LabForge. */
function Mark() {
  return (
    <svg viewBox="0 0 24 24" className="size-4" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M9.5 3h5M10 3v5.5L5 18a2 2 0 0 0 1.8 3h10.4A2 2 0 0 0 19 18l-5-9.5V3" />
      <path d="M7.2 14h9.6" />
    </svg>
  );
}

/** Live counts for the nav: active runs in this project, and whether any chat needs a look. */
function useNavSignals(projectId: string | null) {
  const runs = useLive((s) => s.runs);
  const byChat = useLive((s) => s.byChat);
  const unseen = useLive((s) => s.unseen);
  const activeRuns = Object.values(runs).filter((r) => !projectId || r.projectId === projectId).length;
  const states = Object.values(byChat).map((s) => s.state);
  const chatsDot: "warn" | "busy" | "unseen" | null = states.includes("waiting_approval")
    ? "warn"
    : states.some((s) => needsEye(s) && s !== "waiting_run")
      ? "busy"
      : Object.keys(unseen).length ? "unseen" : null;
  return { activeRuns, chatsDot };
}

export default function App() {
  const { view, setView, projects, projectId, chatId, selectProject, refreshProjects } = useApp();
  const [ready, setReady] = useState(false);
  const [newProject, setNewProject] = useState(false);
  const [railOpen, setRailOpen] = useState(readRail);

  const toggleRail = useCallback(() => {
    setRailOpen((o) => {
      try { localStorage.setItem(RAIL_KEY, o ? "0" : "1"); } catch { /* per-viewer convenience only */ }
      return !o;
    });
  }, []);

  useEffect(() => {
    (async () => {
      const [settings, projs] = await Promise.all([api.getSettings().catch(() => ({} as Record<string, unknown>)), refreshProjects().catch(() => [])]);
      const theme = settings["ui.theme"];
      if (theme === "light" || theme === "dark") document.documentElement.dataset.theme = theme;
      if (!settings["onboarding.done"]) setView("onboarding");
      else setView(projs.length ? "chat" : "dashboard");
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

  const { activeRuns, chatsDot } = useNavSignals(projectId);

  if (!ready) return <div className="h-full bg-bg" />;

  if (view === "onboarding") {
    return (
      <Onboarding
        onDone={async () => {
          await api.setSetting("onboarding.done", true);
          const projs = await refreshProjects();
          setView(projs.length ? "chat" : "dashboard");
        }}
      />
    );
  }

  const hasProject = !!projectId;
  return (
    <div className="flex h-full bg-bg text-fg">
      <aside className="flex w-56 shrink-0 flex-col border-r border-border bg-surface" aria-label="Main">
        <div className="flex h-11 items-center gap-2.5 px-4">
          <div className="flex size-6 items-center justify-center rounded-md bg-accent text-accent-fg">
            <Mark />
          </div>
          <span className="text-sm font-semibold tracking-tight">LabForge</span>
        </div>

        <div className="px-3 pb-3 pt-1">
          <div className="mb-1 flex items-center justify-between px-1">
            <span className="text-[11px] font-medium text-fg-subtle">Project</span>
            <IconButton label="New project" className="size-6" onClick={() => setNewProject(true)}>
              <FolderPlus className="size-3.5" />
            </IconButton>
          </div>
          {projects.length > 0 ? (
            <Select value={projectId ?? ""} onChange={(e) => selectProject(e.target.value || null)} aria-label="Current project" className="h-8">
              {projects.map((p) => (
                <option key={p.id} value={p.id}>{p.name}</option>
              ))}
            </Select>
          ) : (
            <button
              type="button"
              onClick={() => setNewProject(true)}
              className="flex h-8 w-full items-center gap-2 rounded-md border border-dashed border-border px-2.5 text-xs text-fg-muted hover:border-accent/40 hover:text-fg"
            >
              <FolderPlus className="size-3.5" /> Add a project folder
            </button>
          )}
        </div>

        <nav className="flex-1 space-y-px px-2" aria-label="Sections">
          {NAV.map((n) => {
            const disabled = n.needsProject && !hasProject;
            const Icon = n.icon;
            const active = view === n.id;
            return (
              <button
                key={n.id}
                type="button"
                disabled={disabled}
                onClick={() => setView(n.id)}
                aria-current={active ? "page" : undefined}
                title={disabled ? "Add a project first" : undefined}
                className={clsx(
                  "relative flex h-8 w-full items-center gap-2.5 rounded-md px-2.5 text-sm transition-colors disabled:cursor-not-allowed disabled:opacity-40",
                  active ? "bg-surface-2 font-medium text-fg" : "text-fg-muted hover:bg-surface-2/70 hover:text-fg",
                )}
              >
                {active && <span aria-hidden className="absolute inset-y-1.5 left-0 w-0.5 rounded-full bg-accent" />}
                <Icon className="size-4 shrink-0" />
                <span className="flex-1 text-left">{n.label}</span>
                {n.id === "runs" && activeRuns > 0 && (
                  <span className="tabular rounded-full bg-accent/15 px-1.5 text-[11px] font-semibold leading-[18px] text-accent" aria-label={`${activeRuns} active`}>
                    {activeRuns}
                  </span>
                )}
                {n.id === "chat" && chatsDot && (
                  <span
                    aria-label={chatsDot === "warn" ? "A chat needs approval" : chatsDot === "busy" ? "An agent is working" : "New report"}
                    title={chatsDot === "warn" ? "A chat needs approval" : chatsDot === "busy" ? "An agent is working" : "New report"}
                    className={clsx(
                      "size-2 rounded-full",
                      chatsDot === "warn" ? "bg-warn" : chatsDot === "busy" ? "bg-accent animate-pulse" : "bg-accent",
                    )}
                  />
                )}
              </button>
            );
          })}
        </nav>
        <div className="px-4 py-3 text-[10px] text-fg-subtle">MIT licensed, runs on your PC</div>
      </aside>

      <main className="flex min-w-0 flex-1 flex-col">
        {view === "dashboard" && <Home onNewProject={() => setNewProject(true)} />}
        {view === "chat" && (hasProject ? <ChatPage key={projectId} /> : <Home onNewProject={() => setNewProject(true)} />)}
        {view === "runs" && (hasProject ? <RunsPage key={projectId} /> : <Home onNewProject={() => setNewProject(true)} />)}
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
