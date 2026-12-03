// Bottom of the chat: a slim status line, the approval bar (when a tool call waits for the user),
// the message box and a toolbar with the model picker, the permission picker and Send / Stop.
import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import { ArrowUp, Bot, Cloud, FlaskConical, Play, Square } from "lucide-react";
import {
  AGENT_LABELS, api, errText, isBuiltinAgent, type Chat, type ChatStatus, type Effort, type PermissionMode, type Project, type Provider, type ResearchOverview,
} from "../lib/api";
import EffortPicker from "./EffortPicker";
import { Button, Kbd } from "./ui";
import StatusBadge from "./StatusBadge";
import ApprovalBar, { type ToolPart } from "./ApprovalBar";
import ModelPicker from "./ModelPicker";
import PermissionPicker from "./PermissionPicker";

export default function Composer({
  chat, project, providers, defaultProviderId, providersLoading, running, status, pending, draft, setDraft,
  onSend, onStop, onChatChange, onError,
}: {
  chat: Chat; project: Project | null; providers: Provider[];
  /** The app-wide default provider (setting "builtin.providerId"), used when the chat names none. */
  defaultProviderId?: string | null; providersLoading?: boolean;
  running: boolean; status?: ChatStatus; pending: ToolPart[];
  draft: string; setDraft: (s: string) => void;
  onSend: (text: string) => Promise<boolean>; onStop: () => void;
  /** Called with the saved chat after the model or permission changed. */
  onChatChange: (c: Chat) => void;
  onError: (msg: string | null) => void;
}) {
  const ta = useRef<HTMLTextAreaElement>(null);
  const [sending, setSending] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [saving, setSaving] = useState(false);
  const approvalPending = pending.length > 0;
  const builtin = isBuiltinAgent(chat.agent);
  const autoresearch = builtin && chat.permissionMode === "autoresearch";
  const remoteEnv = project && project.defaultBackend !== "local" ? project.defaultBackend : null;
  // Live research state for the AutoResearch banner. The agent sets the goal and records
  // experiments during a turn, so re-read it whenever a turn ends or the run state changes.
  const [overview, setOverview] = useState<ResearchOverview | null>(null);
  useEffect(() => {
    if (!autoresearch) return;
    let alive = true;
    api.researchOverview(chat.projectId).then((o) => alive && setOverview(o)).catch(() => {});
    return () => { alive = false; };
  }, [autoresearch, chat.projectId, running, status?.state]);
  const goal = overview?.goal ?? project?.settings.goal ?? null;
  const mine = overview?.experiments.filter((e) => e.chatId === chat.id) ?? [];
  const best = overview?.experiments.find((e) => e.id === overview.bestId);
  const fmt = (v: number) => (Math.abs(v) >= 100 ? v.toFixed(1) : Number(v.toPrecision(4)).toString());
  const runsLine = `${mine.length} of ${goal?.maxRuns ?? 20} runs used in this chat`;

  useLayoutEffect(() => {
    const el = ta.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = Math.min(el.scrollHeight, 240) + "px";
  }, [draft]);

  useEffect(() => { ta.current?.focus(); }, [chat.id]);
  useEffect(() => { if (!running) setStopping(false); }, [running]);

  const send = async () => {
    const t = draft.trim();
    if (!t || running || sending) return;
    setSending(true);
    const ok = await onSend(t);
    setSending(false);
    if (ok) setDraft("");
    ta.current?.focus();
  };

  const stop = () => { setStopping(true); onStop(); };

  const onKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      // With an approval pending and nothing typed, let Enter reach the approval bar.
      if (approvalPending && !draft.trim()) return;
      e.preventDefault();
      send();
    } else if (e.key === "Escape" && running && !approvalPending) {
      e.preventDefault();
      stop();
    }
  };

  const save = async (patch: { providerId?: string | null; model?: string | null; permissionMode?: string; effort?: Effort }) => {
    setSaving(true);
    onError(null);
    try {
      const c = await api.saveChat({
        id: chat.id, projectId: chat.projectId, agent: chat.agent, title: chat.title,
        providerId: chat.providerId ?? null, model: chat.model ?? null, permissionMode: chat.permissionMode,
        effort: chat.effort,
        ...patch,
      });
      onChatChange(c);
      return true;
    } catch (e) {
      onError(`Could not save the chat settings: ${errText(e)}`);
      return false;
    } finally {
      setSaving(false);
    }
  };

  // Only built-in chats change mode here (local agent chats show theirs read-only). The backend
  // re-reads the mode at the next tool call, so a request already waiting is approved here when
  // the user turns on YOLO ("everything runs without asking" includes the one on screen).
  const setPermission = async (m: PermissionMode) => {
    const waiting = pending.map((p) => p.id);
    const ok = await save({ permissionMode: m });
    if (!ok || m !== "yolo") return;
    for (const id of waiting) await api.approveTool(chat.id, id, true).catch(() => false);
  };

  const busyState = !!status && status.state !== "idle";
  const hint = approvalPending
    ? null
    : running
      ? <><Kbd>Esc</Kbd> to stop</>
      : <><Kbd>Enter</Kbd> to send · <Kbd>Shift</Kbd>+<Kbd>Enter</Kbd> new line</>;

  return (
    <div data-composer className="@container bg-bg px-4 pb-6 pt-1">
      <div className="mx-auto max-w-3xl">
        <div className="flex h-6 items-center gap-2 px-1 text-[11px] text-fg-subtle" aria-live="polite">
          {busyState && !approvalPending && <StatusBadge status={status} showMessage className="min-w-0" />}
          {status?.state === "waiting_run" && !running && (
            <span className="truncate">The result will be reported here when the run finishes. You can leave this chat.</span>
          )}
        </div>

        <ApprovalBar chatId={chat.id} pending={pending} project={project} />

        {autoresearch && !running && !approvalPending && (
          <div className="animate-lf-fade mb-2 flex items-center gap-3 rounded-xl border border-accent/30 bg-gradient-to-r from-accent/10 to-transparent px-3.5 py-2.5">
            <span className="grid size-8 shrink-0 place-items-center rounded-lg bg-accent/15 text-accent">
              <FlaskConical className="size-4" />
            </span>
            <div className="min-w-0 flex-1 text-xs leading-relaxed">
              <div className="font-medium text-fg">
                {overview?.targetReached ? "AutoResearch reached the target" : "AutoResearch is on"}
                {goal?.metric && best?.metric != null && (
                  <span className="ml-2 font-normal text-fg-muted">
                    best {goal.metric} <span className="font-mono text-fg">{fmt(best.metric)}</span>
                    {goal.target != null && <> / target <span className="font-mono">{fmt(goal.target)}</span></>}
                  </span>
                )}
              </div>
              <div className="text-fg-muted">
                {status?.state === "waiting_run"
                  ? `An experiment is running. The loop continues by itself when it finishes. ${runsLine}.`
                  : overview?.targetReached
                    ? `${runsLine}. Raise the target on the Research page or type a new direction to keep going.`
                    : goal?.metric
                      ? `The agent optimizes ${goal.metric} on its own (${runsLine}). Start it, or type a direction first.`
                      : "No research goal yet: the agent will infer the metric from your code, or set one on the Research page."}
              </div>
            </div>
            {status?.state !== "waiting_run" && (
              <Button
                size="sm"
                variant="primary"
                onClick={() => void onSend(draft.trim() ? draft.trim() : "Start AutoResearch: establish the baseline if needed, then keep improving the goal metric.").then((ok) => ok && setDraft(""))}
              >
                <Play className="size-3.5" /> {draft.trim() ? "Start with my note" : "Start"}
              </Button>
            )}
          </div>
        )}

        <div className="rounded-xl border border-border bg-surface shadow-sm transition-[border-color,box-shadow] focus-within:border-accent/50 focus-within:ring-2 focus-within:ring-accent/15">
          <textarea
            ref={ta}
            rows={1}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={onKey}
            placeholder={
              approvalPending ? "Approve or deny above, or type a message for later"
                : running ? "The agent is working. You can type your next message."
                  : "Ask the agent to read code, run an experiment or explain a result"
            }
            aria-label="Message"
            className="block max-h-60 min-h-[44px] w-full resize-none bg-transparent px-3.5 pb-1 pt-3 text-sm text-fg placeholder:text-fg-subtle focus:outline-none"
          />
          <div className="flex items-center gap-1 px-2 pb-2">
            {builtin ? (
              <ModelPicker
                providers={providers}
                providerId={chat.providerId}
                defaultProviderId={defaultProviderId}
                model={chat.model}
                loading={providersLoading && providers.length === 0}
                disabled={running || saving}
                onChange={(providerId, model) => save({ providerId, model })}
              />
            ) : (
              <span className="inline-flex h-7 items-center gap-1.5 px-2 text-xs text-fg-muted" title="This chat uses a local agent with its own model settings">
                <Bot className="size-3.5" /> {AGENT_LABELS[chat.agent] ?? chat.agent}
              </span>
            )}
            {builtin && (
              <EffortPicker value={chat.effort} onChange={(effort) => save({ effort })} disabled={saving} />
            )}
            <PermissionPicker
              chatId={chat.id}
              value={chat.permissionMode}
              onChange={setPermission}
              disabled={saving}
              builtin={builtin}
              pendingCount={pending.length}
            />
            {remoteEnv && (
              <span
                className="ml-0.5 hidden h-7 items-center gap-1 rounded-md px-2 text-[11px] text-fg-muted @2xl:inline-flex"
                title={`This project's environment is ${remoteEnv === "kaggle" ? "Kaggle" : remoteEnv}: nothing runs on this PC`}
              >
                <Cloud className="size-3.5" /> {remoteEnv === "kaggle" ? "Kaggle" : remoteEnv}
              </span>
            )}
            <div className="flex-1" />
            {hint && <span className="mr-2 hidden items-center gap-1 whitespace-nowrap text-[11px] text-fg-subtle @3xl:inline-flex">{hint}</span>}
            {running ? (
              <Button size="sm" variant="secondary" loading={stopping} onClick={stop} aria-label="Stop">
                <Square className="size-3" /> Stop
              </Button>
            ) : (
              <Button size="sm" variant="primary" loading={sending} disabled={!draft.trim()} onClick={send} aria-label="Send">
                <ArrowUp className="size-3.5" /> Send
              </Button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
