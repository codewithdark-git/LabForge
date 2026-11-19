import { useEffect, useState } from "react";
import clsx from "clsx";
import { BookOpen, FlaskConical, FolderPlus, MessagesSquare, Settings as SettingsIcon, Sparkles } from "lucide-react";
import { api } from "./lib/api";
import { useApp, type View } from "./lib/store";
import { Button, Select } from "./components/ui";
import Onboarding from "./pages/Onboarding";
import Settings from "./pages/Settings";
import ChatPage from "./pages/Chat";
import RunsPage from "./pages/Runs";
import LiteraturePage from "./pages/Literature";
import Home from "./pages/Home";
import ProjectDialog from "./components/ProjectDialog";

const NAV: { id: View; label: string; icon: typeof MessagesSquare; needsProject?: boolean }[] = [
  { id: "chat", label: "Chats", icon: MessagesSquare, needsProject: true },
  { id: "runs", label: "Runs", icon: FlaskConical, needsProject: true },
  { id: "literature", label: "Literature", icon: BookOpen },
  { id: "settings", label: "Settings", icon: SettingsIcon },
];

export default function App() {
  const { view, setView, projects, projectId, selectProject, refreshProjects } = useApp();
  const [ready, setReady] = useState(false);
  const [newProject, setNewProject] = useState(false);

  useEffect(() => {
    (async () => {
      const [settings, projs] = await Promise.all([api.getSettings().catch(() => ({} as Record<string, unknown>)), refreshProjects().catch(() => [])]);
      const theme = settings["ui.theme"];
      if (theme === "light" || theme === "dark") document.documentElement.dataset.theme = theme;
      if (!settings["onboarding.done"]) setView("onboarding");
      else setView(projs.length ? "chat" : "home");
      setReady(true);
    })();
  }, []);

  if (!ready) return <div className="h-full bg-bg" />;

  if (view === "onboarding") {
    return (
      <Onboarding
        onDone={async () => {
          await api.setSetting("onboarding.done", true);
          const projs = await refreshProjects();
          setView(projs.length ? "chat" : "home");
        }}
      />
    );
  }

  const hasProject = !!projectId;
  return (
    <div className="flex h-full bg-bg text-fg">
      <aside className="flex w-56 shrink-0 flex-col border-r border-border bg-surface">
        <div className="flex items-center gap-2 px-4 pb-3 pt-4">
          <div className="flex size-7 items-center justify-center rounded-md bg-accent text-accent-fg">
            <Sparkles className="size-4" />
          </div>
          <div>
            <div className="text-sm font-semibold leading-tight">LabForge</div>
            <div className="text-[10px] text-fg-subtle">research agents, locally</div>
          </div>
        </div>

        <div className="space-y-1.5 px-3 pb-3">
          <div className="px-1 text-[10px] font-semibold uppercase tracking-wide text-fg-subtle">Project</div>
          {projects.length > 0 ? (
            <Select value={projectId ?? ""} onChange={(e) => selectProject(e.target.value || null)} aria-label="Current project">
              {projects.map((p) => (
                <option key={p.id} value={p.id}>{p.name}</option>
              ))}
            </Select>
          ) : (
            <div className="px-1 text-xs text-fg-muted">No projects yet</div>
          )}
          <Button size="sm" variant="ghost" className="w-full justify-start" onClick={() => setNewProject(true)}>
            <FolderPlus className="size-3.5" /> New project
          </Button>
        </div>

        <nav className="flex-1 space-y-0.5 px-3">
          {NAV.map((n) => {
            const disabled = n.needsProject && !hasProject;
            const Icon = n.icon;
            return (
              <button
                key={n.id}
                disabled={disabled}
                onClick={() => setView(n.id)}
                className={clsx(
                  "flex w-full items-center gap-2.5 rounded-md px-2.5 py-1.5 text-sm transition-colors disabled:opacity-40",
                  view === n.id ? "bg-surface-2 font-medium text-fg" : "text-fg-muted hover:bg-surface-2 hover:text-fg",
                )}
              >
                <Icon className="size-4" /> {n.label}
              </button>
            );
          })}
        </nav>
        <div className="px-4 py-3 text-[10px] text-fg-subtle">v0.1 · MIT · inspired by OpenResearch</div>
      </aside>

      <main className="flex min-w-0 flex-1 flex-col">
        {view === "home" && <Home onNewProject={() => setNewProject(true)} />}
        {view === "chat" && (hasProject ? <ChatPage key={projectId} /> : <Home onNewProject={() => setNewProject(true)} />)}
        {view === "runs" && (hasProject ? <RunsPage key={projectId} /> : <Home onNewProject={() => setNewProject(true)} />)}
        {view === "literature" && <LiteraturePage />}
        {view === "settings" && <Settings />}
      </main>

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
