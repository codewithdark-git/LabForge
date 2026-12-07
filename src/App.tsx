import { useEffect, useState } from "react";
import { api } from "./lib/api";
import { useApp, type View } from "./lib/store";
import { startLiveFeeds, useLive } from "./lib/status";
import { startNotifications } from "./lib/notify";
import Sidebar from "./components/Sidebar";
import Onboarding from "./pages/Onboarding";
import Settings from "./pages/Settings";
import ChatPage from "./pages/Chat";
import RunsPage from "./pages/Runs";
import LiteraturePage from "./pages/Literature";
import Dashboard from "./pages/Dashboard";
import ProjectSettings from "./pages/ProjectSettings";
import ResearchPage from "./pages/Research";
import SkillsPage from "./pages/Skills";
import ProjectDialog from "./components/ProjectDialog";
import TopBar from "./components/TopBar";
import RightPanel from "./components/RightPanel";

const PROJECT_VIEWS: View[] = ["chat", "runs", "research", "project-settings"];

export default function App() {
  const { view, setView, projects, projectId, chatId, selectProject, refreshProjects } = useApp();
  const [ready, setReady] = useState(false);
  const [newProject, setNewProject] = useState(false);
  const togglePanel = useApp((s) => s.togglePanel);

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

  // Panel shortcuts: Ctrl+. Tasks, Ctrl+` Terminal, Ctrl+Shift+E Files.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
      const s = useApp.getState();
      const inProject = s.projectOpen && !!s.projectId;
      if (!e.shiftKey && e.key === ".") { e.preventDefault(); togglePanel("tasks"); }
      else if (!e.shiftKey && e.key === "`" && inProject) { e.preventDefault(); togglePanel("terminal"); }
      else if (e.shiftKey && e.key.toLowerCase() === "e" && inProject) { e.preventDefault(); togglePanel("files"); }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [togglePanel]);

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
  return (
    <div className="flex h-full bg-bg text-fg">
      <Sidebar onNewProject={() => setNewProject(true)} />

      <div className="flex min-w-0 flex-1 flex-col">
      <TopBar />
      <div className="flex min-h-0 flex-1">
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

      <RightPanel />
      </div>
      </div>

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
