// What a chat's agent is doing right now. Idle renders nothing.
import clsx from "clsx";
import { AlertTriangle, Hourglass, ShieldQuestion, Wrench } from "lucide-react";
import type { ChatState, ChatStatus } from "../lib/api";

const META: Record<Exclude<ChatState, "idle">, { label: string; cls: string }> = {
  thinking: { label: "Thinking", cls: "text-accent bg-accent/10 border-accent/25" },
  running_tools: { label: "Working", cls: "text-accent bg-accent/10 border-accent/25" },
  waiting_approval: { label: "Needs approval", cls: "text-warn bg-warn/10 border-warn/35" },
  waiting_run: { label: "Waiting for run", cls: "text-fg-muted bg-surface-2 border-border" },
  error: { label: "Error", cls: "text-danger bg-danger/10 border-danger/30" },
};

export function Dots() {
  return <span className="lf-dots" aria-hidden><span /><span /><span /></span>;
}

function StateIcon({ state }: { state: Exclude<ChatState, "idle"> }) {
  switch (state) {
    case "thinking": return <Dots />;
    case "running_tools": return <Wrench className="size-3 animate-pulse" aria-hidden />;
    case "waiting_approval": return <ShieldQuestion className="size-3" aria-hidden />;
    case "waiting_run": return <Hourglass className="size-3" aria-hidden />;
    case "error": return <AlertTriangle className="size-3" aria-hidden />;
  }
}

/**
 * `variant="pill"` (default): icon + label in a tinted pill, for headers and the composer.
 * `variant="icon"`: icon only (label as tooltip), for dense list rows.
 * When `showMessage` is set, the backend's message (e.g. "Reviewing new results") replaces the label.
 */
export default function StatusBadge({
  status, variant = "pill", showMessage, className,
}: { status?: ChatStatus | ChatState | null; variant?: "pill" | "icon"; showMessage?: boolean; className?: string }) {
  const state: ChatState = !status ? "idle" : typeof status === "string" ? status : status.state;
  if (state === "idle" || !(state in META)) return null;
  const m = META[state as Exclude<ChatState, "idle">];
  const msg = typeof status === "object" && status?.message?.trim() ? status.message.trim() : "";
  const label = showMessage && msg && state !== "error" ? msg : m.label;
  const tip = msg && msg !== label ? `${m.label}: ${msg}` : label;

  if (variant === "icon") {
    return (
      <span role="status" aria-label={tip} title={tip} className={clsx("inline-flex size-4 shrink-0 items-center justify-center", m.cls.split(" ")[0], className)}>
        <StateIcon state={state as Exclude<ChatState, "idle">} />
      </span>
    );
  }
  return (
    <span
      role="status"
      title={tip}
      className={clsx("inline-flex h-5 max-w-full items-center gap-1.5 rounded-full border px-2 text-[11px] font-medium", m.cls, className)}
    >
      <StateIcon state={state as Exclude<ChatState, "idle">} />
      <span className="truncate">{label}</span>
    </span>
  );
}
