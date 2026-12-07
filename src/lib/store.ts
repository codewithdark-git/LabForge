import { create } from "zustand";
import { api, type Project, type Run } from "./api";

/** "dashboard" is the app home. "chat" | "runs" | "research" | "project-settings" are inside the open project;
 * "literature" and "skills" are global on the home screen and per-project while a project is open. */
export type View = "onboarding" | "dashboard" | "chat" | "runs" | "research" | "project-settings" | "literature" | "skills" | "settings";
export type SettingsTab = "general" | "google" | "compute" | "providers" | "agents" | "huggingface";

interface AppStore {
  view: View;
  settingsTab: SettingsTab;
  projects: Project[];
  projectId: string | null;
  /** The sidebar shows only this project (true) or the app home (false). */
  projectOpen: boolean;
  chatId: string | null;
  runId: string | null;
  /** The run open on the Runs page; its resources are shown in the activity rail. */
  railRun: Run | null;
  railOpen: boolean;
  toggleRail: () => void;
  setView: (v: View) => void;
  openSettings: (tab?: SettingsTab) => void;
  selectProject: (id: string | null) => void;
  /** Back to the app home ("← All projects"). */
  closeProject: () => void;
  openChat: (chatId: string) => void;
  openRun: (runId: string | null) => void;
  refreshProjects: () => Promise<Project[]>;
}

export const useApp = create<AppStore>((set, get) => ({
  view: "dashboard",
  settingsTab: "general",
  projects: [],
  projectId: null,
  projectOpen: false,
  chatId: null,
  runId: null,
  railRun: null,
  railOpen: (() => { try { return localStorage.getItem("lf.rail.open") !== "0"; } catch { return true; } })(),
  toggleRail: () => {
    const open = !get().railOpen;
    try { localStorage.setItem("lf.rail.open", open ? "1" : "0"); } catch { /* per-viewer convenience only */ }
    set({ railOpen: open });
  },
  setView: (view) => set({ view }),
  openSettings: (tab) => set({ view: "settings", settingsTab: tab ?? get().settingsTab }),
  selectProject: (id) => {
    set({ projectId: id, projectOpen: !!id, chatId: null, runId: null, view: id ? "chat" : "dashboard" });
    try { if (id) localStorage.setItem("lf.project", id); } catch { /* ignore */ }
  },
  closeProject: () => set({ projectOpen: false, view: "dashboard" }),
  openChat: (chatId) => set({ chatId, view: "chat", projectOpen: true }),
  openRun: (runId) => set({ runId, view: "runs", projectOpen: true }),
  refreshProjects: async () => {
    const projects = await api.listProjects();
    let { projectId } = get();
    if (!projectId || !projects.some((p) => p.id === projectId)) {
      let saved: string | null = null;
      try { saved = localStorage.getItem("lf.project"); } catch { /* ignore */ }
      projectId = projects.find((p) => p.id === saved)?.id ?? projects[0]?.id ?? null;
    }
    set({ projects, projectId });
    return projects;
  },
}));

export const currentProject = () => {
  const { projects, projectId } = useApp.getState();
  return projects.find((p) => p.id === projectId) ?? null;
};
