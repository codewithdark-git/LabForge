// Chats: per-project conversation list, transcript and composer.
// Model, permissions and tool approvals live in the composer (components/Composer.tsx).
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import clsx from "clsx";
import { ArrowDown, Bot, FolderCog, GraduationCap, MessagesSquare, MoreHorizontal, Pencil, Plus, Settings2, SquareTerminal, Trash2 } from "lucide-react";
import {
  AGENT_LABELS, api, errText, events, isBuiltinAgent, type AgentId, type Chat, type ExternalAgentId, type Message, type Provider,
} from "../lib/api";
import { LOCAL_AGENTS_ENABLED } from "../lib/features";
import { useApp } from "../lib/store";
import { isBusy, useChatStatus, useLive } from "../lib/status";
import { Button, EmptyState, ErrorNote, Input, Skeleton, timeAgo, useNow } from "../components/ui";
import MessageView from "../components/MessageView";
import StatusBadge, { Dots } from "../components/StatusBadge";
import Composer from "../components/Composer";
import { MenuItem, Popover } from "../components/PermissionPicker";
import type { ToolPart } from "../components/ApprovalBar";

const EXAMPLES: { title: string; prompt: string }[] = [
  { title: "Understand the code", prompt: "Read the code and explain the training loop, the data pipeline and where the metrics are computed." },
  { title: "Run it in the background", prompt: "Launch train.py on Kaggle and tell me when it finishes, with the final metrics." },
  { title: "Instrument and smoke-test", prompt: "Add ::lf:: metric logging to train.py and run a short smoke test on this PC." },
  { title: "Find what broke", prompt: "Look at my last failed run, find the cause in the log and propose a fix." },
];

const INTERN_EXAMPLES: { title: string; prompt: string }[] = [
  { title: "Fine-tune a model", prompt: "Fine-tune a small text classifier on the IMDB dataset from the Hub, smoke-test it, train it on Kaggle and push the checkpoint to my Hugging Face repo." },
  { title: "Reproduce a paper", prompt: "Find a recent paper on efficient image classification, pick one idea we can test on CIFAR-10 here, and run baseline vs. the idea." },
  { title: "Pick the right dataset", prompt: "Find three Hub datasets for sentiment analysis, inspect their columns and sizes, and recommend one for this project." },
  { title: "Beat my best result", prompt: "Look at the research memory, propose the next experiment most likely to beat our best result, and run it." },
];

/** Run ids named by a hidden notice message (for the "No new findings from run X" line). */
function runIdsOf(m?: Message): string[] | undefined {
  if (!m?.hidden) return undefined;
  const ids = m.parts.flatMap((p) => (p.type === "notice" && p.runId ? [p.runId] : []));
  return ids.length ? Array.from(new Set(ids)) : undefined;
}

// ---------- chat list ----------

function ChatList({
  chats, chatId, running, creating, error, onNew,
}: {
  chats: Chat[] | null; chatId: string | null; running: Set<string>; creating: boolean; error: string | null; onNew: (agent: AgentId) => void;
}) {
  const [menu, setMenu] = useState(false);
  const statuses = useLive((s) => s.byChat);
  const unseen = useLive((s) => s.unseen);
  const now = useNow(true, 60_000);
  return (
    <aside className="flex w-60 shrink-0 flex-col border-r border-border">
      <div className="flex h-12 items-center justify-between px-3">
        <span className="text-xs font-semibold text-fg-muted">Chats</span>
        <Popover
          open={menu}
          onOpenChange={setMenu}
          side="bottom"
          align="end"
          disabled={creating}
          triggerLabel="New chat"
          triggerTitle="New chat"
          triggerClass="px-1.5"
          trigger={<Plus className="size-4" />}
          panelClass="w-72"
        >
          <div className="px-2 pb-1 pt-1.5 text-[11px] font-medium text-fg-subtle">New chat with</div>
          <MenuItem
            icon={<Bot className="size-3.5" />}
            label="Research agent"
            hint="Reads and edits your code, runs experiments locally or on Kaggle, reports results."
            onSelect={() => { setMenu(false); onNew("builtin"); }}
          />
          <MenuItem
            icon={<GraduationCap className="size-3.5 text-accent" />}
            label="ML Intern"
            hint="An ML engineer for the Hugging Face ecosystem: researches papers, models and datasets, validates, trains and pushes to the Hub."
            onSelect={() => { setMenu(false); onNew("mlintern"); }}
          />
        </Popover>
      </div>
      {error && <div className="px-3 pb-2"><ErrorNote error={error} /></div>}
      <nav className="min-h-0 flex-1 space-y-px overflow-y-auto px-2 pb-6" aria-label="Chats">
        {!chats && (
          <div className="space-y-3 px-2 py-2">
            <Skeleton className="h-3 w-3/4" /><Skeleton className="h-3 w-1/2" /><Skeleton className="h-3 w-2/3" />
          </div>
        )}
        {chats?.length === 0 && (
          <div className="px-2 py-2 text-xs leading-relaxed text-fg-muted">No chats yet. Press + to start one.</div>
        )}
        {chats?.map((c) => {
          const st = statuses[c.id];
          const active = c.id === chatId;
          const isNew = !!unseen[c.id] && !active;
          return (
            <button
              key={c.id}
              type="button"
              onClick={() => useApp.getState().openChat(c.id)}
              aria-current={active || undefined}
              className={clsx(
                "flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left transition-colors",
                active ? "bg-surface-2" : "hover:bg-surface-2/60",
              )}
            >
              <span className="min-w-0 flex-1">
                <span className={clsx("block truncate text-[13px]", isNew ? "font-semibold text-fg" : active ? "text-fg" : "text-fg-muted")}>
                  {c.title || "New chat"}
                </span>
                <span className="block truncate text-[11px] text-fg-subtle">
                  {c.agent === "mlintern" || (LOCAL_AGENTS_ENABLED && !isBuiltinAgent(c.agent)) ? `${AGENT_LABELS[c.agent] ?? c.agent} · ` : ""}
                  {c.permissionMode === "autoresearch" ? "AutoResearch · " : ""}{timeAgo(c.updatedAt, now)}
                </span>
              </span>
              {st && st.state !== "idle" ? (
                <StatusBadge status={st} variant="icon" />
              ) : running.has(c.id) ? (
                <StatusBadge status="thinking" variant="icon" />
              ) : isNew ? (
                <span className="size-2 shrink-0 rounded-full bg-accent" role="status" aria-label="New report" title="New report" />
              ) : null}
            </button>
          );
        })}
      </nav>
    </aside>
  );
}

// ---------- header ----------

function ChatHeader({
  chat, running, onRename, onDelete, onOpenTerminal,
}: {
  chat: Chat; running: boolean; onRename: (t: string) => Promise<void>; onDelete: () => Promise<void>; onOpenTerminal: () => void;
}) {
  const status = useChatStatus(chat.id);
  const [menu, setMenu] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [editing, setEditing] = useState(false);
  const [title, setTitle] = useState(chat.title);

  useEffect(() => { setEditing(false); setConfirmDelete(false); setTitle(chat.title); }, [chat.id, chat.title]);
  useEffect(() => { if (!menu) setConfirmDelete(false); }, [menu]);

  const commit = async () => {
    const t = title.trim();
    setEditing(false);
    if (t && t !== chat.title) await onRename(t);
    else setTitle(chat.title);
  };

  return (
    <header className="flex h-12 shrink-0 items-center gap-3 border-b border-border px-5">
      <div className="flex min-w-0 flex-1 items-center gap-2">
        {editing ? (
          <Input
            autoFocus
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            onBlur={commit}
            onKeyDown={(e) => {
              if (e.key === "Enter") { e.preventDefault(); commit(); }
              if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); setTitle(chat.title); setEditing(false); }
            }}
            aria-label="Chat title"
            className="h-7 max-w-md text-sm"
          />
        ) : (
          <h1 className="truncate text-sm font-semibold text-fg" title={chat.title} onDoubleClick={() => setEditing(true)}>
            {chat.title || "New chat"}
          </h1>
        )}
        {chat.agent === "mlintern" && (
          <span className="inline-flex shrink-0 items-center gap-1 rounded-full border border-accent/30 bg-accent/10 px-2 py-0.5 text-[11px] font-medium text-accent">
            <GraduationCap className="size-3" /> ML Intern
          </span>
        )}
        <StatusBadge status={status ?? (running ? "thinking" : null)} className="shrink-0" />
      </div>
      <Popover
        open={menu}
        onOpenChange={setMenu}
        side="bottom"
        align="end"
        triggerLabel="Chat actions"
        triggerTitle="Chat actions"
        triggerClass="px-1.5"
        trigger={<MoreHorizontal className="size-4" />}
        panelClass="w-56"
      >
        {confirmDelete ? (
          <div className="space-y-2 p-2">
            <div className="text-xs text-fg">Delete this chat and its messages? This cannot be undone.</div>
            <div className="flex justify-end gap-1.5">
              <Button size="sm" variant="ghost" onClick={() => setConfirmDelete(false)}>Keep</Button>
              <Button size="sm" variant="danger" onClick={async () => { setMenu(false); await onDelete(); }}>Delete</Button>
            </div>
          </div>
        ) : (
          <>
            <MenuItem icon={<Pencil className="size-3.5" />} label="Rename" onSelect={() => { setMenu(false); setEditing(true); }} />
            <MenuItem
              icon={<FolderCog className="size-3.5" />}
              label="Project settings"
              hint="Default model, permissions and compute"
              onSelect={() => { setMenu(false); useApp.getState().setView("project-settings"); }}
            />
            {LOCAL_AGENTS_ENABLED && !isBuiltinAgent(chat.agent) && (
              <MenuItem icon={<SquareTerminal className="size-3.5" />} label="Open in terminal" onSelect={() => { setMenu(false); onOpenTerminal(); }} />
            )}
            <div className="my-1 border-t border-border" />
            <MenuItem icon={<Trash2 className="size-3.5 text-danger" />} tone="danger" label="Delete chat" onSelect={() => setConfirmDelete(true)} />
          </>
        )}
      </Popover>
    </header>
  );
}

// ---------- page ----------

export default function ChatPage() {
  const projectId = useApp((s) => s.projectId);
  const chatId = useApp((s) => s.chatId);
  const project = useApp((s) => s.projects.find((p) => p.id === s.projectId) ?? null);

  const [chats, setChats] = useState<Chat[] | null>(null);
  const [listError, setListError] = useState<string | null>(null);
  const [providers, setProviders] = useState<Provider[]>([]);
  const [providersLoading, setProvidersLoading] = useState(true);
  const [providersError, setProvidersError] = useState<string | null>(null);
  const [defaultProviderId, setDefaultProviderId] = useState<string | null>(null);
  const [running, setRunning] = useState<Set<string>>(new Set());
  const [messages, setMessages] = useState<Message[] | null>(null);
  const [msgError, setMsgError] = useState<string | null>(null);
  const [turnError, setTurnError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [stuck, setStuck] = useState(true);

  const chatRef = useRef<string | null>(chatId);
  chatRef.current = chatId;
  const scroller = useRef<HTMLDivElement>(null);
  const stick = useRef(true);

  const chat = useMemo(() => chats?.find((c) => c.id === chatId) ?? null, [chats, chatId]);
  const status = useChatStatus(chatId);
  // A turn is running if we started it here or the backend says so (notice turns start on their own).
  const isRunning = !!chatId && (running.has(chatId) || isBusy(status?.state));

  const loadChats = useCallback(async () => {
    if (!projectId) return;
    try {
      const list = await api.listChats(projectId);
      setChats(list.sort((a, b) => b.updatedAt - a.updatedAt));
      setListError(null);
    } catch (e) {
      setListError(`Could not load chats: ${errText(e)}`);
      setChats((c) => c ?? []);
    }
  }, [projectId]);

  const loadProviders = useCallback(async () => {
    setProvidersLoading(true);
    try {
      const [list, settings] = await Promise.all([api.listProviders(), api.getSettings().catch(() => ({} as Record<string, unknown>))]);
      setProviders(list);
      const d = settings["builtin.providerId"];
      setDefaultProviderId(typeof d === "string" && d ? d : null);
      setProvidersError(null);
    } catch (e) {
      setProvidersError(`Could not load model providers: ${errText(e)}`);
    } finally {
      setProvidersLoading(false);
    }
  }, []);

  // Initial data.
  useEffect(() => {
    setChats(null);
    loadChats();
    loadProviders();
    api.runningTurns().then((ids) => setRunning(new Set(ids))).catch(() => { /* ignore */ });
  }, [loadChats, loadProviders]);

  // Pick up providers added in Settings when the window regains focus.
  useEffect(() => {
    const onFocus = () => { loadProviders(); };
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [loadProviders]);

  // Default selection: most recent chat of this project.
  useEffect(() => {
    if (!chats) return;
    if (chatId && chats.some((c) => c.id === chatId)) return;
    useApp.setState({ chatId: chats[0]?.id ?? null });
  }, [chats, chatId]);

  // Load the transcript of the open chat.
  useEffect(() => {
    setMessages(null);
    setMsgError(null);
    setTurnError(null);
    setActionError(null);
    stick.current = true;
    setStuck(true);
    if (!chatId) return;
    let alive = true;
    api.getMessages(chatId)
      .then((m) => { if (alive) setMessages(m); })
      .catch((e) => { if (alive) { setMsgError(`Could not load messages: ${errText(e)}`); setMessages([]); } });
    return () => { alive = false; };
  }, [chatId]);

  // Live events.
  useEffect(() => {
    const unUpdate = events.onChatUpdate((m) => {
      if (m.chatId !== chatRef.current) return;
      setMessages((prev) => {
        const list = prev ?? [];
        const i = list.findIndex((x) => x.id === m.id);
        if (i < 0) return [...list, m].sort((a, b) => a.createdAt - b.createdAt);
        const next = list.slice();
        next[i] = m;
        return next;
      });
    });
    const unDone = events.onChatDone((d) => {
      setRunning((prev) => {
        if (!prev.has(d.chatId)) return prev;
        const n = new Set(prev); n.delete(d.chatId); return n;
      });
      if (d.chatId === chatRef.current && d.error) setTurnError(d.error);
      loadChats(); // titles and ordering may have changed
    });
    return () => { unUpdate.then((f) => f()); unDone.then((f) => f()); };
  }, [loadChats]);

  // Auto-scroll to bottom unless the user scrolled up.
  useLayoutEffect(() => {
    const el = scroller.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [messages, isRunning, turnError, status?.state]);

  const onScroll = () => {
    const el = scroller.current;
    if (!el) return;
    const at = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
    stick.current = at;
    if (at !== stuck) setStuck(at);
  };
  const jumpToBottom = () => {
    const el = scroller.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
    stick.current = true;
    setStuck(true);
  };

  const replaceChat = (c: Chat) => setChats((prev) => (prev ?? []).map((x) => (x.id === c.id ? c : x)));

  const newChat = async (agent: AgentId = "builtin") => {
    if (!projectId || creating) return;
    setCreating(true);
    setListError(null);
    try {
      // No provider/model/permission: the backend applies the project's defaults.
      const c = await api.saveChat({ projectId, agent });
      setChats((prev) => [c, ...(prev ?? []).filter((x) => x.id !== c.id)]);
      useApp.getState().openChat(c.id);
      loadProviders();
    } catch (e) {
      setListError(`Could not start a chat: ${errText(e)}`);
    } finally {
      setCreating(false);
    }
  };

  const send = async (text: string): Promise<boolean> => {
    if (!chatId) return false;
    setTurnError(null);
    setActionError(null);
    stick.current = true;
    setStuck(true);
    setRunning((prev) => new Set(prev).add(chatId));
    try {
      await api.sendMessage(chatId, text);
      if (chat && (chat.title === "New chat" || !chat.title.trim())) setTimeout(loadChats, 400);
      return true;
    } catch (e) {
      setRunning((prev) => { const n = new Set(prev); n.delete(chatId); return n; });
      setTurnError(errText(e));
      return false;
    }
  };

  const stop = async () => {
    if (!chatId) return;
    try { await api.stopTurn(chatId); } catch (e) { setActionError(`Could not stop: ${errText(e)}`); }
  };

  const rename = async (title: string) => {
    if (!chat) return;
    try {
      replaceChat(await api.saveChat({
        id: chat.id, projectId: chat.projectId, agent: chat.agent, providerId: chat.providerId ?? null,
        model: chat.model ?? null, permissionMode: chat.permissionMode, title,
      }));
    } catch (e) {
      setActionError(`Could not rename the chat: ${errText(e)}`);
    }
  };

  const openTerminal = async () => {
    if (!chat || isBuiltinAgent(chat.agent) || !projectId) return;
    setActionError(null);
    try { await api.openAgentTerminal(chat.agent as ExternalAgentId, projectId); }
    catch (e) { setActionError(`Could not open a terminal: ${errText(e)}`); }
  };

  const deleteChat = async () => {
    if (!chat) return;
    try {
      if (running.has(chat.id)) await api.stopTurn(chat.id).catch(() => { /* ignore */ });
      await api.deleteChat(chat.id);
      setChats((prev) => (prev ?? []).filter((c) => c.id !== chat.id));
      useApp.setState({ chatId: null });
    } catch (e) {
      setActionError(`Could not delete chat: ${errText(e)}`);
    }
  };

  const enabledProviders = providers.filter((p) => p.enabled);
  const noProviders = !!chat && isBuiltinAgent(chat.agent) && !providersLoading && !providersError && enabledProviders.length === 0;
  const providerGone = !!chat && isBuiltinAgent(chat.agent) && !!chat.providerId && enabledProviders.length > 0
    && !enabledProviders.some((p) => p.id === chat.providerId);
  const localAgentOff = !!chat && !isBuiltinAgent(chat.agent) && !LOCAL_AGENTS_ENABLED;

  // Only a live turn can be waiting, and only in its own (last) message: a pending card left over
  // from an interrupted turn is stale (MessageView shows it as "Not run").
  const pending = useMemo<ToolPart[]>(() => {
    const lastMsg = messages?.[messages.length - 1];
    if (!isRunning || !lastMsg || lastMsg.role === "user") return [];
    return lastMsg.parts.filter((p): p is ToolPart => p.type === "tool" && p.status === "pending_approval");
  }, [messages, isRunning]);
  const last = messages?.[messages.length - 1];
  const waitingFirstToken = isRunning && (!last || last.role === "user");
  const draft = (chatId && drafts[chatId]) || "";
  const setDraft = (s: string) => { if (chatId) setDrafts((d) => ({ ...d, [chatId]: s })); };

  return (
    <div className="flex min-h-0 flex-1">
      <ChatList chats={chats} chatId={chatId} running={running} creating={creating} error={listError} onNew={newChat} />

      <section className="flex min-w-0 flex-1 flex-col bg-bg">
        {!chat ? (
          <div className="flex flex-1 items-center justify-center px-6">
            <EmptyState
              icon={<MessagesSquare className="size-5" />}
              title={chats === null ? "Loading chats…" : chats.length ? "Pick a chat on the left" : "Start your first chat"}
              action={chats === null ? undefined : (
                <div className="flex gap-2">
                  <Button variant="primary" size="sm" loading={creating} onClick={() => newChat("builtin")}><Plus className="size-3.5" /> New chat</Button>
                  <Button variant="secondary" size="sm" disabled={creating} onClick={() => newChat("mlintern")}><GraduationCap className="size-3.5" /> ML Intern</Button>
                </div>
              )}
            >
              The agent works inside {project?.name ?? "this project"}: it reads code, edits files, searches papers and launches runs.
            </EmptyState>
          </div>
        ) : (
          <>
            <ChatHeader chat={chat} running={isRunning} onRename={rename} onDelete={deleteChat} onOpenTerminal={openTerminal} />

            <div className="relative min-h-0 flex-1">
              <div ref={scroller} onScroll={onScroll} className="lf-transcript absolute inset-0 overflow-y-auto">
                <div className="mx-auto max-w-3xl space-y-6 px-5 pb-4 pt-6">
                  {noProviders && (
                    <Banner
                      text="The agent needs a model provider before it can answer (NVIDIA NIM, OpenRouter, Groq, Ollama…)."
                      action={<Button size="sm" variant="secondary" onClick={() => useApp.getState().openSettings("providers")}><Settings2 className="size-3.5" /> Add a provider</Button>}
                    />
                  )}
                  {providerGone && <Banner text="This chat's model provider was removed or turned off. Pick another model in the box below." />}
                  {localAgentOff && (
                    <Banner text={`This chat uses ${AGENT_LABELS[chat.agent] ?? chat.agent}, and local agents are turned off for now. Start a new chat to use the LabForge Agent.`} />
                  )}
                  <ErrorNote error={providersError} />
                  <ErrorNote error={msgError} />
                  {!messages && !msgError && (
                    <div className="space-y-3 py-6">
                      <Skeleton className="ml-auto h-8 w-1/2" /><Skeleton className="h-3 w-5/6" /><Skeleton className="h-3 w-2/3" />
                    </div>
                  )}
                  {messages && messages.length === 0 && !isRunning && (
                    <div className="pt-8">
                      <div className="text-lg font-semibold text-fg">{chat.agent === "mlintern" ? "What should ML Intern build?" : "What should we work on?"}</div>
                      <div className="mt-1 text-xs leading-relaxed text-fg-muted">
                        Ask about {project?.name ?? "this project"} or pick a starting point. Long runs keep going after the reply; the result is reported here when they finish.
                      </div>
                      <div className="mt-5 grid gap-2 sm:grid-cols-2">
                        {(chat.agent === "mlintern" ? INTERN_EXAMPLES : EXAMPLES).map((ex) => (
                          <button
                            key={ex.prompt}
                            type="button"
                            onClick={() => setDraft(ex.prompt)}
                            className="rounded-lg bg-surface px-3.5 py-3 text-left transition-colors hover:bg-surface-2"
                          >
                            <span className="block text-xs font-medium text-fg">{ex.title}</span>
                            <span className="mt-1 block text-xs leading-relaxed text-fg-muted">{ex.prompt}</span>
                          </button>
                        ))}
                      </div>
                    </div>
                  )}
                  {messages?.map((m, i) => (
                    <MessageView
                      key={m.id}
                      message={m}
                      chatId={chat.id}
                      live={isRunning && i === messages.length - 1}
                      noticeRunIds={m.role === "assistant" ? runIdsOf(messages[i - 1]) : undefined}
                    />
                  ))}
                  {waitingFirstToken && (
                    <div className="flex h-5 items-center px-1 text-fg-subtle" role="status" aria-label="The agent is thinking"><Dots /></div>
                  )}
                  <ErrorNote error={turnError} />
                  <ErrorNote error={actionError} />
                </div>
              </div>
              {!stuck && (
                <button
                  type="button"
                  onClick={jumpToBottom}
                  className="animate-lf-fade absolute bottom-2 left-1/2 inline-flex -translate-x-1/2 items-center gap-1.5 rounded-full border border-border bg-surface px-3 py-1 text-xs text-fg-muted shadow-pop hover:text-fg"
                >
                  {isRunning ? <Dots /> : <ArrowDown className="size-3.5" />} Jump to latest
                </button>
              )}
            </div>

            <Composer
              chat={chat}
              project={project}
              providers={providers}
              defaultProviderId={defaultProviderId}
              providersLoading={providersLoading}
              running={isRunning}
              status={status ?? (isRunning ? { chatId: chat.id, state: "thinking", message: "", updatedAt: 0 } : undefined)}
              pending={pending}
              draft={draft}
              setDraft={setDraft}
              onSend={send}
              onStop={stop}
              onChatChange={replaceChat}
              onError={setActionError}
            />
          </>
        )}
      </section>
    </div>
  );
}

function Banner({ text, action }: { text: string; action?: ReactNode }) {
  return (
    <div className="flex items-center gap-3 rounded-lg border border-warn/30 bg-warn/5 px-3 py-2 text-xs text-fg">
      <span className="min-w-0 flex-1 leading-relaxed">{text}</span>
      {action}
    </div>
  );
}
