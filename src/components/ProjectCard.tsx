// One project on the global dashboard, plus the small compute badge used in the sidebar.
import clsx from "clsx";
import { Cloud, Cpu, ShieldQuestion, Sparkles, Zap } from "lucide-react";
import type { Project, ProjectUsage, Run } from "../lib/api";
import {
  COMPUTE_HINT, COMPUTE_LABEL, fmtMetric, headlineMetric, isTerminalRun, projectCompute, runName, RUN_STATUS_TEXT,
  type ComputeKind,
} from "../lib/status";
import { formatClock, formatHours, timeAgo } from "./ui";

export function ComputeBadge({ kind, className }: { kind: ComputeKind; className?: string }) {
  const Icon = kind === "kaggle-gpu" ? Zap : kind === "kaggle-cpu" ? Cloud : Cpu;
  return (
    <span
      title={COMPUTE_HINT[kind]}
      className={clsx(
        "inline-flex h-[18px] shrink-0 items-center gap-1 rounded px-1.5 text-[10px] font-medium",
        kind === "kaggle-gpu" ? "bg-accent/12 text-accent" : "bg-surface-3/70 text-fg-muted",
        className,
      )}
    >
      <Icon className="size-2.5" aria-hidden />
      {COMPUTE_LABEL[kind]}
    </span>
  );
}

/** Last two segments of a folder path: "...\\research\\nanogpt". */
export function shortPath(p: string) {
  const parts = p.split(/[\\/]+/).filter(Boolean);
  return parts.length <= 2 ? p : `…\\${parts.slice(-2).join("\\")}`;
}

const RESULT_TONE: Record<string, string> = {
  succeeded: "text-good", failed: "text-danger", lost: "text-danger", cancelled: "text-fg-muted",
};

export interface ProjectCardData {
  project: Project;
  usage?: ProjectUsage;
  activeRuns: Run[];
  latestRun?: Run;
  lastActivity?: number | null;
  needsApproval: number;
  unseen: number;
  /** The chat to open on click: the first one waiting for approval, else one with a new report. */
  attentionChatId?: string | null;
}

export default function ProjectCard({ d, now, onOpen }: { d: ProjectCardData; now: number; onOpen: () => void }) {
  const { project, usage, activeRuns, latestRun, lastActivity, needsApproval, unseen } = d;
  const metric = latestRun ? headlineMetric(latestRun.metrics) : null;
  const week: { label: string; s: number }[] = usage
    ? [
        { label: "CPU on this PC", s: usage.localSecondsWeek },
        { label: "Kaggle CPU", s: usage.kaggleCpuSecondsWeek },
        { label: "Kaggle GPU", s: usage.kaggleGpuSecondsWeek },
      ].filter((x) => x.s > 0)
    : [];

  return (
    <button
      type="button"
      onClick={onOpen}
      className="group flex min-h-[168px] flex-col rounded-xl border border-border bg-surface p-4 text-left transition-[border-color,box-shadow] hover:border-accent/40 hover:shadow-pop focus:outline-none focus-visible:ring-2 focus-visible:ring-accent/45"
      aria-label={needsApproval > 0 ? `Open project ${project.name} at the chat that needs approval` : `Open project ${project.name}`}
    >
      <div className="flex w-full items-start gap-2">
        <div className="min-w-0 flex-1">
          <div className="truncate text-sm font-semibold text-fg">{project.name}</div>
          <div className="truncate font-mono text-[11px] text-fg-subtle" title={project.path}>{shortPath(project.path)}</div>
        </div>
        <ComputeBadge kind={projectCompute(project)} />
      </div>

      {(needsApproval > 0 || unseen > 0) && (
        <div className="mt-3 flex flex-wrap gap-1.5">
          {needsApproval > 0 && (
            <span className="inline-flex items-center gap-1 rounded-full bg-warn/12 px-2 py-0.5 text-[11px] font-medium text-warn">
              <ShieldQuestion className="size-3" aria-hidden />
              {needsApproval === 1 ? "A chat needs approval" : `${needsApproval} chats need approval`}
            </span>
          )}
          {unseen > 0 && (
            <span className="inline-flex items-center gap-1 rounded-full bg-accent/10 px-2 py-0.5 text-[11px] font-medium text-accent">
              <Sparkles className="size-3" aria-hidden />
              {unseen === 1 ? "New report" : `${unseen} new reports`}
            </span>
          )}
        </div>
      )}

      <div className="mt-3 flex-1 space-y-1.5 text-xs">
        {activeRuns.map((r) => (
          <div key={r.id} className="flex items-center gap-2">
            <span aria-hidden className="size-1.5 shrink-0 animate-pulse rounded-full bg-accent" />
            <span className="min-w-0 flex-1 truncate text-fg">{runName(r)}</span>
            <span className="tabular shrink-0 text-fg-muted">{r.status === "running" ? formatClock(now - (r.startedAt ?? r.createdAt)) : RUN_STATUS_TEXT[r.status]}</span>
          </div>
        ))}
        {latestRun && isTerminalRun(latestRun.status) && (
          <div className="flex items-center gap-2">
            <span className={clsx("shrink-0 font-medium", RESULT_TONE[latestRun.status] ?? "text-fg-muted")}>{RUN_STATUS_TEXT[latestRun.status]}</span>
            <span className="min-w-0 flex-1 truncate text-fg-muted">{runName(latestRun)}</span>
            {metric && (
              <span className="tabular shrink-0 font-mono text-[11px] text-fg-muted">
                {metric[0]} <span className="text-fg">{fmtMetric(metric[1])}</span>
              </span>
            )}
          </div>
        )}
        {!activeRuns.length && !latestRun && <div className="text-fg-subtle">No runs yet. Open the project and ask the agent to run an experiment.</div>}
      </div>

      <div className="mt-3 flex w-full items-end gap-3 border-t border-border/70 pt-2.5">
        {week.length > 0 ? (
          <div className="flex min-w-0 flex-1 flex-wrap gap-x-3 gap-y-0.5 text-[11px] text-fg-muted">
            {week.map((w) => (
              <span key={w.label} className="tabular whitespace-nowrap">{w.label} <span className="font-medium text-fg">{formatHours(w.s)}</span></span>
            ))}
            <span className="text-fg-subtle">this week</span>
          </div>
        ) : (
          <span className="flex-1 text-[11px] text-fg-subtle">No compute used this week</span>
        )}
        {lastActivity ? <span className="tabular shrink-0 text-[11px] text-fg-subtle">{timeAgo(lastActivity, now)}</span> : null}
      </div>
    </button>
  );
}
