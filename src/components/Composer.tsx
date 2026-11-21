// Bottom of the chat: a slim status line, the approval bar (when a tool call waits for the user),
// the message box and a toolbar with the model picker, the permission picker and Send / Stop.
import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import { ArrowUp, Bot, Square } from "lucide-react";
import { AGENT_LABELS, api, errText, type Chat, type ChatStatus, type PermissionMode, type Project, type Provider } from "../lib/api";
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
  const builtin = chat.agent === "builtin";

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

  const save = async (patch: { providerId?: string | null; model?: string | null; permissionMode?: string }) => {
    setSaving(true);
    onError(null);
    try {
      const c = await api.saveChat({
        id: chat.id, projectId: chat.projectId, agent: chat.agent, title: chat.title,
        providerId: chat.providerId ?? null, model: chat.model ?? null, permissionMode: chat.permissionMode,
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
            <PermissionPicker
              chatId={chat.id}
              value={chat.permissionMode}
              onChange={setPermission}
              disabled={saving}
              builtin={builtin}
              pendingCount={pending.length}
            />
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
