// Bottom of the chat: a slim status line, the approval bar (when a tool call waits for the user),
// the message box with attachment chips, and a toolbar with attach, the model picker, effort +
// AutoResearch, the permission picker and Send / Stop.
import { useEffect, useLayoutEffect, useRef, useState, type ClipboardEvent, type KeyboardEvent } from "react";
import { ArrowUp, Bot, Cloud, FileText, FlaskConical, ImageIcon, Paperclip, Play, Plus, Square, X } from "lucide-react";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import {
  AGENT_LABELS, api, errText, isBuiltinAgent, type Chat, type ChatStatus, type Effort, type PermissionMode, type Project, type Provider, type ResearchOverview,
} from "../lib/api";
import ContextChip from "./ContextChip";
import EffortPicker from "./EffortPicker";
import { Button, Kbd } from "./ui";
import clsx from "clsx";
import StatusBadge from "./StatusBadge";
import ApprovalBar, { type ToolPart } from "./ApprovalBar";
import ModelPicker from "./ModelPicker";
import PermissionPicker, { normalizePermission } from "./PermissionPicker";
import { useApp } from "../lib/store";

/** Attachments are listed at the end of the message so the agent (and the transcript) see them. */
export const ATTACH_PREFIX = "Attached files: ";
export function withAttachments(text: string, paths: string[]): string {
  return paths.length ? `${text}\n\n${ATTACH_PREFIX}${paths.map((p) => `\`${p}\``).join(", ")}` : text;
}
/** Split a user message into its text and attachment paths. */
export function splitAttachments(text: string): { text: string; paths: string[] } {
  const i = text.lastIndexOf(`\n\n${ATTACH_PREFIX}`);
  if (i < 0) return { text, paths: [] };
  const paths = Array.from(text.slice(i + 2 + ATTACH_PREFIX.length).matchAll(/`([^`]+)`/g), (m) => m[1]);
  return paths.length ? { text: text.slice(0, i), paths } : { text, paths: [] };
}

const isImage = (p: string) => /\.(png|jpe?g|gif|webp|bmp|svg)$/i.test(p);

function readAsBase64(f: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).replace(/^data:[^,]*,/, ""));
    r.onerror = () => reject(r.error);
    r.readAsDataURL(f);
  });
}

export function AttachmentChip({ path, onRemove }: { path: string; onRemove?: () => void }) {
  const Icon = isImage(path) ? ImageIcon : FileText;
  const name = path.split("/").pop() ?? path;
  return (
    <span className="inline-flex max-w-[220px] items-center gap-1 rounded-md border border-border bg-surface-2 py-0.5 pl-1.5 pr-1 text-[11px] text-fg-muted">
      <button type="button" className="flex min-w-0 items-center gap-1 hover:text-fg" title={`Open ${path}`} onClick={() => useApp.getState().openFile(path)}>
        <Icon className="size-3 shrink-0" />
        <span className="truncate">{name}</span>
      </button>
      {onRemove && (
        <button type="button" aria-label={`Remove ${name}`} className="rounded p-0.5 hover:bg-surface-3 hover:text-fg" onClick={onRemove}>
          <X className="size-3" />
        </button>
      )}
    </span>
  );
}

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
  const planMode = builtin && normalizePermission(chat.permissionMode) === "plan";
  const autoresearch = builtin && !planMode && (!!chat.autoresearch || chat.permissionMode === "autoresearch");
  const [attachments, setAttachments] = useState<string[]>([]);
  const [attaching, setAttaching] = useState(false);
  const [dragging, setDragging] = useState(false);
  useEffect(() => { setAttachments([]); }, [chat.id]);

  const addPaths = async (paths: string[]) => {
    if (!paths.length) return;
    setAttaching(true);
    onError(null);
    try {
      const added = await api.importFiles(chat.projectId, paths);
      setAttachments((a) => Array.from(new Set([...a, ...added])));
    } catch (e) {
      onError(`Could not attach: ${errText(e)}`);
    } finally {
      setAttaching(false);
    }
  };
  const pickFiles = async () => {
    const picked = await openDialog({ multiple: true, title: "Attach files to the message (copied into inputs/)" }).catch(() => null);
    const list = Array.isArray(picked) ? picked : picked ? [picked] : [];
    await addPaths(list.map(String));
  };
  // Files dropped on the window come from Tauri with their paths.
  useEffect(() => {
    let un: (() => void) | undefined;
    getCurrentWebview().onDragDropEvent((e) => {
      if (e.payload.type === "enter" || e.payload.type === "over") setDragging(true);
      else if (e.payload.type === "leave") setDragging(false);
      else if (e.payload.type === "drop") { setDragging(false); void addPaths(e.payload.paths); }
    }).then((f) => { un = f; }).catch(() => { /* not in Tauri */ });
    return () => un?.();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chat.id]);
  // Pasted images (screenshots) have no path: save their bytes.
  const onPaste = async (e: ClipboardEvent<HTMLTextAreaElement>) => {
    const files = Array.from(e.clipboardData.files);
    if (!files.length) return;
    e.preventDefault();
    setAttaching(true);
    try {
      for (const f of files) {
        const name = f.name && f.name !== "image.png" ? f.name : `pasted-${new Date().toISOString().replace(/[:.]/g, "-")}.png`;
        const rel = await api.saveAttachment(chat.projectId, name, await readAsBase64(f));
        setAttachments((a) => [...a, rel]);
      }
    } catch (err) {
      onError(`Could not attach the pasted file: ${errText(err)}`);
    } finally {
      setAttaching(false);
    }
  };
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
    const t = draft.trim() || (attachments.length ? "Please look at the attached files." : "");
    if (!t || running || sending || attaching) return;
    setSending(true);
    const ok = await onSend(withAttachments(t, attachments));
    setSending(false);
    if (ok) { setDraft(""); setAttachments([]); }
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

  const save = async (patch: { providerId?: string | null; model?: string | null; permissionMode?: string; effort?: Effort; autoresearch?: boolean }) => {
    setSaving(true);
    onError(null);
    try {
      const c = await api.saveChat({
        id: chat.id, projectId: chat.projectId, agent: chat.agent, title: chat.title,
        providerId: chat.providerId ?? null, model: chat.model ?? null, permissionMode: chat.permissionMode,
        effort: chat.effort, autoresearch: !!chat.autoresearch,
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

        <div className={clsx(
          "relative rounded-xl border bg-surface shadow-sm transition-[border-color,box-shadow] focus-within:border-accent/50 focus-within:ring-2 focus-within:ring-accent/15",
          dragging ? "border-accent ring-2 ring-accent/25" : "border-border",
        )}>
          {dragging && (
            <div className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center rounded-xl bg-accent/10 text-xs font-medium text-accent">
              <Paperclip className="mr-1.5 size-3.5" /> Drop to copy into inputs/ and attach
            </div>
          )}
          {attachments.length > 0 && (
            <div className="flex flex-wrap gap-1 px-3 pt-2.5">
              {attachments.map((p) => <AttachmentChip key={p} path={p} onRemove={() => setAttachments((a) => a.filter((x) => x !== p))} />)}
            </div>
          )}
          <textarea
            ref={ta}
            rows={1}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={onKey}
            onPaste={onPaste}
            placeholder={
              approvalPending ? "Approve or deny above, or type a message for later"
                : running ? "The agent is working. You can type your next message."
                  : planMode ? "Describe what you want; the agent explores and proposes a plan without changing anything"
                    : "Ask the agent to read code, run an experiment or explain a result"
            }
            aria-label="Message"
            className="block max-h-60 min-h-[44px] w-full resize-none bg-transparent px-3.5 pb-1 pt-3 text-sm text-fg placeholder:text-fg-subtle focus:outline-none"
          />
          <div className="flex items-center gap-1 px-2 pb-2">
            <button
              type="button"
              onClick={() => void pickFiles()}
              disabled={attaching}
              aria-label="Attach files"
              title="Attach images, PDFs, papers or data (copied into inputs/). You can also drop or paste files."
              className="inline-flex size-7 shrink-0 items-center justify-center rounded-md text-fg-muted transition-colors hover:bg-surface-2 hover:text-fg disabled:opacity-50"
            >
              <Plus className={clsx("size-4", attaching && "animate-pulse")} />
            </button>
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
              <EffortPicker
                chatId={chat.id}
                value={chat.effort}
                onChange={(effort) => save({ effort })}
                autoresearch={autoresearch}
                onAutoresearch={(on) => save({ autoresearch: on, ...(chat.permissionMode === "autoresearch" ? { permissionMode: "auto" } : {}) })}
                planMode={planMode}
                disabled={saving}
              />
            )}
            <PermissionPicker
              chatId={chat.id}
              value={chat.permissionMode}
              onChange={setPermission}
              disabled={saving}
              builtin={builtin}
              pendingCount={pending.length}
            />
            {builtin && <ContextChip projectId={chat.projectId} />}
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
              <Button size="sm" variant="primary" loading={sending} disabled={(!draft.trim() && !attachments.length) || attaching} onClick={send} aria-label="Send">
                <ArrowUp className="size-3.5" /> Send
              </Button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
