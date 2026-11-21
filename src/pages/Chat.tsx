import { confirmFullAccess } from "../components/setup/AgentsSetup";
import { LOCAL_AGENTS_ENABLED } from "../lib/features";
// Chats: per-project conversation list, transcript and composer.
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import clsx from "clsx";
import {
  ArrowDown, ArrowUp, Bot, FolderCog, Loader2, MessagesSquare, Plus, Settings2, Sparkles, Square, SquareTerminal, Trash2,
} from "lucide-react";
import {
  AGENT_LABELS, api, errText, events, type AgentId, type AgentInfo, type Chat, type ChatStatus, type ExternalAgentId, type Message, type Provider,
} from "../lib/api";
import { useApp } from "../lib/store";
import { isBusy, useChatStatus, useLive } from "../lib/status";
import { Badge, Button, Empty, ErrorNote, Field, Input, Kbd, Select, formatTime } from "../components/ui";
import MessageView from "../components/MessageView";
import StatusBadge, { Dots } from "../components/StatusBadge";
import ProjectDialog, { Modal } from "../components/ProjectDialog";

const PERMISSION_LABELS: Record<string, string> = {
  ask: "Ask before changes",
  auto: "Auto-approve",
  full: "Full access (no sandbox)",
  plan: "Plan only (read-only)",
};
const modesFor = (agent: AgentId) => (agent === "builtin" ? ["ask", "auto"] : ["ask", "auto", "full", "plan"]);

const EXAMPLES: { title: string; prompt: string }[] = [
  { title: "Run it in the background", prompt: "Launch train.py on Kaggle and tell me when it finishes, with the final metrics." },
  { title: "Understand the code", prompt: "Read the code and explain the training loop, the data pipeline and where the metrics are computed." },
  { title: "Instrument and smoke-test", prompt: "Add ::lf:: metric logging to train.py and run a short smoke test on this PC." },
  { title: "Compare a sweep", prompt: "Run a learning-rate sweep (3 values) on Kaggle and compare the final validation loss when they finish." },
  { title: "Plan from the literature", prompt: "Survey recent papers on parameter-efficient fine-tuning and propose 3 experiments for this repo." },
  { title: "Find what broke", prompt: "Look at my last failed run, find the cause in the log and propose a fix." },
];

/** Run ids named by a hidden notice message (for the "No new findings from run X" line). */
function runIdsOf(m?: Message): string[] | undefined {
  if (!m?.hidden) return undefined;
  const ids = m.parts.flatMap((p) => (p.type === "notice" && p.runId ? [p.runId] : []));
  return ids.length ? Array.from(new Set(ids)) : undefined;
}

// ---------- new chat picker ----------

function NewChatDialog({
  projectId, providers, agents, loading, loadError, onClose, onCreated,
}: {
  projectId: string; providers: Provider[]; agents: AgentInfo[]; loading: boolean; loadError: string | null;
  onClose: () => void; onCreated: (c: Chat) => void;
}) {
  const openSettings = useApp((s) => s.openSettings);
  const usableProviders = providers.filter((p) => p.enabled);
  const usableAgents = agents.filter((a) => a.installed && a.enabled);
  const options: { id: AgentId; label: string; sub?: string }[] = [
    { id: "builtin", label: AGENT_LABELS.builtin, sub: usableProviders.length ? undefined : "needs a provider" },
    ...usableAgents.map((a) => ({ id: a.id as AgentId, label: a.name, sub: a.version ?? undefined })),
  ];
  const lastAgent = (() => { try { return localStorage.getItem("lf.chat.agent") as AgentId | null; } catch { return null; } })();
  const initialAgent: AgentId =
    lastAgent && options.some((o) => o.id === lastAgent) && (lastAgent !== "builtin" || usableProviders.length)
      ? lastAgent
      : usableProviders.length || !usableAgents.length ? "builtin" : usableAgents[0].id;

  const [agent, setAgent] = useState<AgentId>(initialAgent);
  const [providerId, setProviderId] = useState(usableProviders[0]?.id ?? "");
  const provider = usableProviders.find((p) => p.id === providerId) ?? null;
  const [model, setModel] = useState(usableProviders[0]?.defaultModel ?? usableProviders[0]?.models[0] ?? "");
  const extAgent = agents.find((a) => a.id === agent);
  const [mode, setMode] = useState(extAgent?.permissionMode ?? "ask");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const ext = agents.find((a) => a.id === agent);
    const m = ext?.permissionMode ?? "ask";
    setMode(modesFor(agent).includes(m) ? m : "ask");
  }, [agent, agents]);

  const pickProvider = (id: string) => {
    setProviderId(id);
    const p = usableProviders.find((x) => x.id === id);
    setModel(p?.defaultModel ?? p?.models[0] ?? "");
  };

  const builtinBlocked = agent === "builtin" && !provider;

  const create = async () => {
    if (builtinBlocked) return setError("Add an LLM provider in Settings → Providers first, or pick a local agent.");
    if (agent === "builtin" && !model.trim()) return setError("Choose a model for this provider.");
    setBusy(true);
    setError(null);
    try {
      const c = await api.saveChat({
        projectId,
        agent,
        providerId: agent === "builtin" ? providerId : null,
        model: agent === "builtin" ? model.trim() : null,
        permissionMode: mode,
      });
      try { localStorage.setItem("lf.chat.agent", agent); } catch { /* ignore */ }
      onCreated(c);
    } catch (e) {
      setError(errText(e));
      setBusy(false);
    }
  };

  const goSettings = (tab: "providers" | "agents") => { onClose(); openSettings(tab); };

  return (
    <Modal
      title="New chat"
      onClose={onClose}
      width="max-w-md"
      footer={
        <>
          <div className="flex-1" />
          <Button variant="ghost" onClick={onClose}>Cancel</Button>
          <Button variant="primary" loading={busy} disabled={builtinBlocked || loading} onClick={create}>Start chat</Button>
        </>
      }
    >
      <form className="space-y-4" onSubmit={(e) => { e.preventDefault(); create(); }}>
        {loading && <div className="flex items-center gap-2 text-xs text-fg-subtle"><Loader2 className="size-3.5 animate-spin" /> {LOCAL_AGENTS_ENABLED ? "Detecting agents and providers…" : "Loading providers…"}</div>}
        <ErrorNote error={loadError} />
        {LOCAL_AGENTS_ENABLED && <Field
          label="Agent"
          hint={usableAgents.length || loading ? undefined : (
            <>No local agent CLI is installed and enabled. <button type="button" className="text-accent hover:underline" onClick={() => goSettings("agents")}>Set up agents</button></>
          )}
        >
          <Select value={agent} onChange={(e) => setAgent(e.target.value as AgentId)} autoFocus>
            {options.map((o) => <option key={o.id} value={o.id}>{o.label}{o.sub ? ` (${o.sub})` : ""}</option>)}
          </Select>
        </Field>}
        {agent === "builtin" && (usableProviders.length ? (
          <>
            <Field label="Provider">
              <Select value={providerId} onChange={(e) => pickProvider(e.target.value)}>
                {usableProviders.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
              </Select>
            </Field>
            <Field label="Model" hint={provider?.models.length ? `${provider.models.length} models available; type to filter or enter any id.` : "Type the model id offered by this provider."}>
              <Input value={model} onChange={(e) => setModel(e.target.value)} list="lf-model-list" placeholder="e.g. meta/llama-3.3-70b-instruct" className="font-mono text-xs" spellCheck={false} />
              <datalist id="lf-model-list">
                {provider?.models.map((m) => <option key={m} value={m} />)}
              </datalist>
            </Field>
          </>
        ) : (
          <div className="rounded-md border border-warn/30 bg-warn/10 px-3 py-2 text-xs text-fg">
            The LabForge Agent needs an LLM provider (NVIDIA NIM, OpenRouter, Groq, Ollama…).{" "}
            <button type="button" className="text-accent hover:underline" onClick={() => goSettings("providers")}>Add a provider</button>
          </div>
        ))}
        {agent !== "builtin" && extAgent && (
          <div className="text-xs text-fg-muted">
            {extAgent.name} runs in the project folder with its own configuration{extAgent.model ? `, model ${extAgent.model}` : ""}.
            Change its model in Settings → Agents.
          </div>
        )}
        <Field label="Permissions" hint={mode === "full" ? "No sandbox and no approvals: the agent can run any command on this machine." : mode === "auto" ? (agent === "builtin" ? "File edits, shell commands and runs execute without asking." : "Sandboxed or allowlisted autonomy; other commands are denied.") : mode === "plan" ? "The agent can read and plan but not change files." : "You approve file edits, shell commands and runs."}>
          <Select value={mode} onChange={(e) => { if (e.target.value !== "full" || confirmFullAccess()) setMode(e.target.value); }}>
            {modesFor(agent).map((m) => <option key={m} value={m}>{PERMISSION_LABELS[m]}</option>)}
          </Select>
        </Field>
        <ErrorNote error={error} />
        <button type="submit" className="hidden" aria-hidden tabIndex={-1} />
      </form>
    </Modal>
  );
}

// ---------- composer ----------

function Composer({
  running, disabled, onSend, onStop, draft, setDraft, focusKey, status, approvalPending,
}: {
  running: boolean; disabled?: boolean; onSend: (t: string) => Promise<boolean>; onStop: () => void;
  draft: string; setDraft: (s: string) => void; focusKey: string; status?: ChatStatus; approvalPending?: boolean;
}) {
  const ta = useRef<HTMLTextAreaElement>(null);
  const [sending, setSending] = useState(false);
  const [stopping, setStopping] = useState(false);

  useLayoutEffect(() => {
    const el = ta.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = Math.min(el.scrollHeight, 240) + "px";
  }, [draft]);

  useEffect(() => { ta.current?.focus(); }, [focusKey]);
  useEffect(() => { if (!running) setStopping(false); }, [running]);

  const send = async () => {
    const t = draft.trim();
    if (!t || running || sending || disabled) return;
    setSending(true);
    const ok = await onSend(t);
    setSending(false);
    if (ok) setDraft("");
    ta.current?.focus();
  };

  const onKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      // With an approval pending and nothing typed, let Enter reach the approval card.
      if (approvalPending && !draft.trim()) return;
      e.preventDefault();
      send();
    } else if (e.key === "Escape" && running && !approvalPending) {
      e.preventDefault();
      setStopping(true);
      onStop();
    }
  };

  const showStatus = !!status && status.state !== "idle";
  return (
    <div className="border-t border-border bg-surface px-4 pb-3 pt-2">
      <div className="mx-auto mb-1.5 flex h-5 max-w-3xl items-center gap-2 text-[11px] text-fg-subtle">
        {showStatus ? <StatusBadge status={status} showMessage /> : <span>Ready</span>}
        <span className="ml-auto hidden items-center gap-1 sm:inline-flex">
          {approvalPending ? (
            <><Kbd>Enter</Kbd> approve <Kbd className="ml-1.5">Esc</Kbd> deny</>
          ) : running ? (
            <><Kbd>Esc</Kbd> stop</>
          ) : (
            <><Kbd>Enter</Kbd> send <Kbd className="ml-1.5">Shift</Kbd><Kbd>Enter</Kbd> new line</>
          )}
        </span>
      </div>
      <div className="mx-auto flex max-w-3xl items-end gap-2 rounded-lg border border-border bg-bg px-3 py-2 transition-[border-color,box-shadow] focus-within:border-accent/50 focus-within:ring-2 focus-within:ring-accent/20">
        <textarea
          ref={ta}
          rows={1}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={onKey}
          disabled={disabled}
          placeholder={running ? "The agent is working. You can type your next message." : "Message the agent"}
          aria-label="Message"
          className="max-h-60 min-h-[24px] flex-1 resize-none bg-transparent py-1 text-sm text-fg placeholder:text-fg-subtle focus:outline-none"
        />
        {running ? (
          <Button size="sm" variant="secondary" loading={stopping} onClick={() => { setStopping(true); onStop(); }} aria-label="Stop">
            <Square className="size-3.5" /> Stop
          </Button>
        ) : (
          <Button size="sm" variant="primary" loading={sending} disabled={!draft.trim() || disabled} onClick={send} aria-label="Send">
            <ArrowUp className="size-3.5" /> Send
          </Button>
        )}
      </div>
    </div>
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
  const [agents, setAgents] = useState<AgentInfo[]>([]);
  const [running, setRunning] = useState<Set<string>>(new Set());
  const [messages, setMessages] = useState<Message[] | null>(null);
  const [msgError, setMsgError] = useState<string | null>(null);
  const [turnError, setTurnError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [picker, setPicker] = useState(false);
  const [metaLoading, setMetaLoading] = useState(true);
  const [metaError, setMetaError] = useState<string | null>(null);
  const [editProject, setEditProject] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [stuck, setStuck] = useState(true);

  const chatRef = useRef<string | null>(chatId);
  chatRef.current = chatId;
  const scroller = useRef<HTMLDivElement>(null);
  const stick = useRef(true);

  const chat = useMemo(() => chats?.find((c) => c.id === chatId) ?? null, [chats, chatId]);
  const status = useChatStatus(chatId);
  const statuses = useLive((s) => s.byChat);
  const unseen = useLive((s) => s.unseen);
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

  const loadMeta = useCallback(async () => {
    setMetaLoading(true);
    const [p, a] = await Promise.allSettled([api.listProviders(), LOCAL_AGENTS_ENABLED ? api.detectAgents() : Promise.resolve([])]);
    const errs: string[] = [];
    if (p.status === "fulfilled") setProviders(p.value); else errs.push(`Could not load providers: ${errText(p.reason)}`);
    if (a.status === "fulfilled") setAgents(a.value); else errs.push(`Could not detect local agents: ${errText(a.reason)}`);
    setMetaError(errs.length ? errs.join("\n") : null);
    setMetaLoading(false);
  }, []);

  // Initial data.
  useEffect(() => {
    loadChats();
    loadMeta();
    api.runningTurns().then((ids) => setRunning(new Set(ids))).catch(() => { /* ignore */ });
  }, [loadChats, loadMeta]);

  const openPicker = () => {
    setPicker(true);
    loadMeta(); // pick up providers/agents configured since the page opened
  };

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
    setConfirmDelete(false);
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

  const setPermission = async (mode: string) => {
    if (!chat) return;
    setActionError(null);
    try {
      const c = await api.saveChat({
        id: chat.id, projectId: chat.projectId, agent: chat.agent, providerId: chat.providerId ?? null,
        model: chat.model ?? null, title: chat.title, permissionMode: mode,
      });
      setChats((prev) => (prev ?? []).map((x) => (x.id === c.id ? c : x)));
    } catch (e) {
      setActionError(`Could not change permissions: ${errText(e)}`);
    }
  };

  const openTerminal = async () => {
    if (!chat || chat.agent === "builtin" || !projectId) return;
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
    setConfirmDelete(false);
  };

  const providerName = (id?: string | null) => providers.find((p) => p.id === id)?.name;
  const agentInfo = chat && chat.agent !== "builtin" ? agents.find((a) => a.id === chat.agent) : undefined;
  const modelLabel = chat ? (chat.agent === "builtin" ? chat.model : agentInfo?.model ?? chat.model) : null;
  const agentUnavailable = !!chat && chat.agent !== "builtin" && agents.length > 0 && !(agentInfo?.installed && agentInfo.enabled);
  const providerMissing = !!chat && chat.agent === "builtin" && providers.length > 0 && !providers.some((p) => p.id === chat.providerId && p.enabled);

  const last = messages?.[messages.length - 1];
  const waitingFirstToken = isRunning && (!last || last.role === "user");
  const approvalPending = status?.state === "waiting_approval"
    || !!last?.parts.some((p) => p.type === "tool" && p.status === "pending_approval");
  const draft = (chatId && drafts[chatId]) || "";
  const setDraft = (s: string) => chatId && setDrafts((d) => ({ ...d, [chatId]: s }));

  return (
    <div className="flex min-h-0 flex-1">
      {/* chat list */}
      <aside className="flex w-64 shrink-0 flex-col border-r border-border bg-surface/50">
        <div className="flex items-center justify-between px-3 py-3">
          <span className="truncate text-xs font-semibold text-fg-muted" title={project?.name}>Chats</span>
          <Button size="sm" variant="primary" onClick={openPicker}><Plus className="size-3.5" /> New chat</Button>
        </div>
        {listError && <div className="px-3 pb-2"><ErrorNote error={listError} /></div>}
        <nav className="min-h-0 flex-1 space-y-0.5 overflow-y-auto px-2 pb-3" aria-label="Chats">
          {!chats && <div className="flex items-center gap-2 px-2 py-2 text-xs text-fg-muted"><Loader2 className="size-3.5 animate-spin" /> Loading…</div>}
          {chats?.length === 0 && <div className="px-2 py-2 text-xs text-fg-muted">No chats yet. Start one to talk to an agent about this project.</div>}
          {chats?.map((c) => (
            <button
              key={c.id}
              type="button"
              onClick={() => useApp.getState().openChat(c.id)}
              aria-current={c.id === chatId}
              className={clsx(
                "flex w-full flex-col rounded-md px-2.5 py-1.5 text-left transition-colors",
                c.id === chatId ? "bg-surface-2" : "hover:bg-surface-2/60",
              )}
            >
              <span className="flex items-center gap-1.5">
                <span className={clsx("min-w-0 flex-1 truncate text-sm", unseen[c.id] && c.id !== chatId ? "font-semibold text-fg" : "text-fg")}>{c.title || "New chat"}</span>
                {statuses[c.id] && statuses[c.id].state !== "idle" ? (
                  <StatusBadge status={statuses[c.id]} variant="icon" />
                ) : running.has(c.id) ? (
                  <StatusBadge status="thinking" variant="icon" />
                ) : unseen[c.id] && c.id !== chatId ? (
                  <span className="size-2 shrink-0 rounded-full bg-accent" role="status" aria-label="New report" title="New report" />
                ) : null}
              </span>
              <span className="truncate text-[11px] text-fg-subtle">{AGENT_LABELS[c.agent] ?? c.agent}, {formatTime(c.updatedAt)}</span>
            </button>
          ))}
        </nav>
      </aside>

      {/* conversation */}
      <section className="flex min-w-0 flex-1 flex-col">
        {!chat ? (
          <div className="flex flex-1 items-center justify-center">
            <Empty icon={<MessagesSquare className="size-8" />} title={chats?.length ? "Select a chat" : "Start your first chat"}>
              <p>Agents work inside <span className="font-mono">{project?.path}</span>: they read code, search papers, edit files and launch runs.</p>
              <Button variant="primary" size="sm" className="mt-3" onClick={openPicker}><Plus className="size-3.5" /> New chat</Button>
            </Empty>
          </div>
        ) : (
          <>
            <header className="flex items-center gap-3 border-b border-border px-5 py-2.5">
              <div className="min-w-0 flex-1">
                <div className="flex min-w-0 items-center gap-2">
                  <h1 className="truncate text-sm font-semibold text-fg" title={chat.title}>{chat.title || "New chat"}</h1>
                  <StatusBadge status={status ?? (isRunning ? "thinking" : null)} className="shrink-0" />
                </div>
                <div className="mt-0.5 flex min-w-0 items-center gap-1.5 text-[11px] text-fg-muted">
                  <Badge tone={chat.agent === "builtin" ? "info" : "neutral"} className="shrink-0 whitespace-nowrap">
                    {chat.agent === "builtin" ? <Sparkles className="size-3" /> : <Bot className="size-3" />}
                    {AGENT_LABELS[chat.agent] ?? chat.agent}
                  </Badge>
                  {chat.agent === "builtin" && providerName(chat.providerId) && <span className="shrink-0 whitespace-nowrap">{providerName(chat.providerId)}</span>}
                  {modelLabel && <span className="min-w-0 truncate font-mono" title={modelLabel}>{modelLabel}</span>}
                </div>
              </div>
              <Select
                value={modesFor(chat.agent).includes(chat.permissionMode) ? chat.permissionMode : "ask"}
                onChange={(e) => { if (e.target.value !== "full" || confirmFullAccess()) setPermission(e.target.value); }}
                className="h-7 w-auto text-xs"
                aria-label="Permission mode"
                title="Permission mode"
              >
                {modesFor(chat.agent).map((m) => <option key={m} value={m}>{PERMISSION_LABELS[m]}</option>)}
              </Select>
              {chat.agent !== "builtin" && (
                <Button size="sm" variant="ghost" onClick={openTerminal} title="Open the interactive CLI in Windows Terminal">
                  <SquareTerminal className="size-3.5" /> Open in terminal
                </Button>
              )}
              <Button size="sm" variant="ghost" onClick={() => setEditProject(true)} title="Edit project">
                <FolderCog className="size-3.5" /> Edit project
              </Button>
              {confirmDelete ? (
                <span className="flex items-center gap-1.5">
                  <Button size="sm" variant="danger" onClick={deleteChat}>Delete chat</Button>
                  <Button size="sm" variant="ghost" onClick={() => setConfirmDelete(false)}>Keep</Button>
                </span>
              ) : (
                <Button size="sm" variant="ghost" onClick={() => setConfirmDelete(true)} aria-label="Delete chat" title="Delete chat">
                  <Trash2 className="size-3.5" />
                </Button>
              )}
            </header>

            <div className="relative min-h-0 flex-1">
              <div ref={scroller} onScroll={onScroll} className="lf-transcript absolute inset-0 overflow-y-auto">
                <div className="mx-auto max-w-3xl space-y-5 px-5 py-5">
                  {agentUnavailable && (
                    <div className="flex items-center gap-2 rounded-md border border-warn/30 bg-warn/10 px-3 py-2 text-xs text-fg">
                      <span className="flex-1">
                        {LOCAL_AGENTS_ENABLED
                          ? `${AGENT_LABELS[chat.agent]} is not installed or is disabled. Messages will fail until it is available.`
                          : `This chat uses ${AGENT_LABELS[chat.agent]}, and local agents are turned off for now. Start a new chat with the LabForge Agent.`}
                      </span>
                      {LOCAL_AGENTS_ENABLED && <Button size="sm" variant="ghost" onClick={() => useApp.getState().openSettings("agents")}><Settings2 className="size-3.5" /> Agents</Button>}
                    </div>
                  )}
                  {providerMissing && (
                    <div className="flex items-center gap-2 rounded-md border border-warn/30 bg-warn/10 px-3 py-2 text-xs text-fg">
                      <span className="flex-1">This chat's provider was removed or disabled. Start a new chat with another provider.</span>
                      <Button size="sm" variant="ghost" onClick={() => useApp.getState().openSettings("providers")}><Settings2 className="size-3.5" /> Providers</Button>
                    </div>
                  )}
                  <ErrorNote error={msgError} />
                  {!messages && !msgError && (
                    <div className="flex items-center justify-center gap-2 py-16 text-xs text-fg-muted"><Loader2 className="size-4 animate-spin" /> Loading conversation…</div>
                  )}
                  {messages && messages.length === 0 && !isRunning && (
                    <div className="py-10">
                      <div className="mb-5">
                        <div className="text-base font-semibold text-fg">What should we work on?</div>
                        <div className="mt-1 text-xs text-fg-muted">
                          The agent works in {project?.name ?? "this project"}. Long runs keep going after the reply: when one finishes, the result is reported here.
                        </div>
                      </div>
                      <div className="grid gap-2 sm:grid-cols-2">
                        {EXAMPLES.map((ex) => (
                          <button
                            key={ex.prompt}
                            type="button"
                            onClick={() => setDraft(ex.prompt)}
                            className="group rounded-lg border border-border bg-surface px-3 py-2.5 text-left transition-colors hover:border-accent/40 hover:bg-surface-2/50"
                          >
                            <span className="block text-xs font-medium text-fg">{ex.title}</span>
                            <span className="mt-0.5 block text-xs text-fg-muted group-hover:text-fg">{ex.prompt}</span>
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
                    <div className="flex h-5 items-center gap-2 text-xs text-fg-subtle" role="status">
                      <Dots /> {status?.message?.trim() || "Working"}
                    </div>
                  )}
                  {!isRunning && status?.state === "waiting_run" && (
                    <div className="flex items-center gap-2 rounded-md border border-border bg-surface px-3 py-2 text-xs text-fg-muted" role="status">
                      <StatusBadge status="waiting_run" />
                      <span className="min-w-0 flex-1">{status.message?.trim() || "The agent will report back here when the run finishes. You can close this chat."}</span>
                    </div>
                  )}
                  <ErrorNote error={turnError} />
                  <ErrorNote error={actionError} />
                </div>
              </div>
              {!stuck && (
                <button
                  type="button"
                  onClick={jumpToBottom}
                  className="animate-lf-fade absolute bottom-3 left-1/2 inline-flex -translate-x-1/2 items-center gap-1.5 rounded-full border border-border bg-surface px-3 py-1 text-xs text-fg-muted shadow-pop hover:text-fg"
                >
                  {isRunning ? <Dots /> : <ArrowDown className="size-3.5" />} Jump to latest
                </button>
              )}
            </div>

            <Composer
              running={isRunning}
              onSend={send}
              onStop={stop}
              draft={draft}
              setDraft={setDraft}
              focusKey={chat.id}
              status={status ?? (isRunning ? { chatId: chat.id, state: "thinking", message: "Working", updatedAt: 0 } : undefined)}
              approvalPending={approvalPending}
            />
          </>
        )}
      </section>

      {picker && projectId && (
        <NewChatDialog
          key={metaLoading ? "loading" : "ready"}
          loading={metaLoading}
          loadError={metaError}
          projectId={projectId}
          providers={providers}
          agents={agents}
          onClose={() => setPicker(false)}
          onCreated={(c) => {
            setPicker(false);
            setChats((prev) => [c, ...(prev ?? []).filter((x) => x.id !== c.id)]);
            useApp.getState().openChat(c.id);
          }}
        />
      )}
      {editProject && project && (
        <ProjectDialog
          project={project}
          onClose={() => setEditProject(false)}
          onSaved={async () => {
            setEditProject(false);
            await useApp.getState().refreshProjects();
          }}
        />
      )}
    </div>
  );
}
