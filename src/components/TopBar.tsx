// Top bar above the main area: where you are on the left, Files / Terminal / Tasks on the right.
import clsx from "clsx";
import { ChevronRight } from "lucide-react";
import { useApp, type View } from "../lib/store";
import { useLive } from "../lib/status";
import { PANEL_TABS } from "./RightPanel";

const PAGE_TITLE: Partial<Record<View, string>> = {
  dashboard: "Projects", chat: "Chats", runs: "Runs", research: "Research", "project-settings": "Settings",
  literature: "Literature", skills: "Skills", settings: "App settings",
};

export default function TopBar() {
  const view = useApp((s) => s.view);
  const panel = useApp((s) => s.panel);
  const togglePanel = useApp((s) => s.togglePanel);
  const project = useApp((s) => (s.projectOpen ? s.projects.find((p) => p.id === s.projectId) ?? null : null));
  const activeRuns = useLive((s) => Object.keys(s.runs).length);
  return (
    <div className="flex h-10 shrink-0 items-center gap-2 border-b border-border bg-surface/60 pl-5 pr-2">
      <div className="flex min-w-0 flex-1 items-center gap-1 text-[12px] text-fg-subtle">
        {project && (
          <>
            <span className="truncate font-medium text-fg-muted">{project.name}</span>
            <ChevronRight className="size-3 shrink-0" />
          </>
        )}
        <span className="truncate">{PAGE_TITLE[view] ?? ""}</span>
      </div>
      <div className="flex items-center gap-0.5" role="toolbar" aria-label="Panels">
        {PANEL_TABS.map((t) => {
          const disabled = t.needsProject && !project;
          const on = panel === t.id;
          return (
            <button
              key={t.id}
              type="button"
              disabled={disabled}
              aria-pressed={on}
              onClick={() => togglePanel(t.id)}
              title={disabled ? `Open a project to use ${t.label}` : `${t.label} (${t.id === "tasks" ? "Ctrl+." : t.id === "terminal" ? "Ctrl+`" : "Ctrl+Shift+E"})`}
              className={clsx(
                "relative inline-flex h-7 items-center gap-1.5 rounded-md px-2 text-[12px] transition-colors disabled:cursor-not-allowed disabled:opacity-40",
                on ? "bg-surface-3 text-fg" : "text-fg-muted hover:bg-surface-2 hover:text-fg",
              )}
            >
              <t.icon className="size-3.5" />
              {t.label}
              {t.id === "tasks" && activeRuns > 0 && (
                <span className="tabular rounded-full bg-accent/15 px-1.5 text-[10px] font-semibold leading-4 text-accent" aria-label={`${activeRuns} active runs`}>
                  {activeRuns}
                </span>
              )}
            </button>
          );
        })}
      </div>
    </div>
  );
}
