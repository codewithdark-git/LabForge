// Live status shared by the whole UI: per-chat agent state (chat://status), unseen reports,
// the compute profile (compute://status) with a short history, and the active-run list.
// Started once from App via startLiveFeeds(); components read it with the hooks below.
import { create } from "zustand";
import { api, errText, events, type Chat, type ChatState, type ChatStatus, type ComputeStatus, type Run, type RunStatus } from "./api";
import { useApp } from "./store";

export const HISTORY_LEN = 60;
export const TERMINAL_RUN: RunStatus[] = ["succeeded", "failed", "cancelled", "lost"];
export const isTerminalRun = (s: RunStatus) => TERMINAL_RUN.includes(s);

/** The agent is actively doing something in this chat (a turn is in flight). */
export const isBusy = (s?: ChatState | null) => s === "thinking" || s === "running_tools" || s === "waiting_approval";
/** Worth a dot in the nav: busy, parked on a run, or failed. */
export const needsEye = (s?: ChatState | null) => isBusy(s) || s === "waiting_run";

export interface ComputeSample { t: number; cpu: number; ram: number | null; gpus: (number | null)[] }

interface LiveStore {
  byChat: Record<string, ChatStatus>;
  /** Chats whose turn finished while the user was not looking at them. */
  unseen: Record<string, true>;
  compute: ComputeStatus | null;
  computeError: string | null;
  history: ComputeSample[];
  /** Non-terminal runs across all projects, keyed by id. */
  runs: Record<string, Run>;
  setStatus: (s: ChatStatus) => void;
  markSeen: (chatId: string) => void;
  markUnseen: (chatId: string) => void;
}

export const useLive = create<LiveStore>((set) => ({
  byChat: {},
  unseen: {},
  compute: null,
  computeError: null,
  history: [],
  runs: {},
  setStatus: (s) => set((st) => {
    const prev = st.byChat[s.chatId];
    if (prev && prev.updatedAt > s.updatedAt) return st; // stale (initial fetch raced an event)
    return { byChat: { ...st.byChat, [s.chatId]: s } };
  }),
  markSeen: (chatId) => set((st) => {
    if (!st.unseen[chatId]) return st;
    const unseen = { ...st.unseen };
    delete unseen[chatId];
    return { unseen };
  }),
  markUnseen: (chatId) => set((st) => (st.unseen[chatId] ? st : { unseen: { ...st.unseen, [chatId]: true } })),
}));

export const useChatStatus = (chatId?: string | null) => useLive((s) => (chatId ? s.byChat[chatId] : undefined));
export const useActiveRuns = () => useLive((s) => s.runs);

// ---------- chat directory (titles + projects for notifications and the activity rail) ----------

const chatDir = new Map<string, Chat>();
let dirLoad: Promise<void> | null = null;

async function loadChatDir() {
  const projects = useApp.getState().projects.length ? useApp.getState().projects : await api.listProjects().catch(() => []);
  const lists = await Promise.allSettled(projects.map((p) => api.listChats(p.id)));
  for (const r of lists) if (r.status === "fulfilled") for (const c of r.value) chatDir.set(c.id, c);
}

/** Look up a chat by id in any project (cached; refreshes once on a miss). */
export async function findChat(chatId: string, fresh = false): Promise<Chat | null> {
  if (!fresh && chatDir.has(chatId)) return chatDir.get(chatId)!;
  if (!dirLoad) dirLoad = loadChatDir().finally(() => { dirLoad = null; });
  await dirLoad;
  return chatDir.get(chatId) ?? null;
}

/** Open a chat even if it belongs to another project. */
export async function openChatAnywhere(chatId: string) {
  const app = useApp.getState();
  const chat = await findChat(chatId);
  if (chat && chat.projectId !== app.projectId) app.selectProject(chat.projectId);
  useApp.getState().openChat(chatId);
}

/** Open a run on the Runs page, switching project first when needed. */
export function openRunAnywhere(run: Pick<Run, "id" | "projectId">) {
  const app = useApp.getState();
  if (run.projectId && run.projectId !== app.projectId && app.projects.some((p) => p.id === run.projectId)) {
    app.selectProject(run.projectId);
  }
  useApp.getState().openRun(run.id);
}

// ---------- feeds ----------

function applyCompute(c: ComputeStatus) {
  useLive.setState((st) => {
    const sample: ComputeSample = {
      t: c.sampledAt || Date.now(),
      cpu: Number.isFinite(c.cpuPct) ? c.cpuPct : 0,
      ram: c.ramTotalMb > 0 ? (c.ramUsedMb / c.ramTotalMb) * 100 : null,
      gpus: (c.gpus ?? []).map((g) => (g.utilPct == null ? null : g.utilPct)),
    };
    const last = st.history[st.history.length - 1];
    const history = last && last.t === sample.t ? st.history : [...st.history, sample].slice(-HISTORY_LEN);
    const runs: Record<string, Run> = {};
    for (const r of c.activeRuns ?? []) if (!isTerminalRun(r.status)) runs[r.id] = r;
    return { compute: c, computeError: null, history, runs };
  });
}

function applyRun(r: Run) {
  useLive.setState((st) => {
    const has = !!st.runs[r.id];
    if (isTerminalRun(r.status)) {
      if (!has) return st;
      const runs = { ...st.runs };
      delete runs[r.id];
      return { runs };
    }
    return { runs: { ...st.runs, [r.id]: r } };
  });
}

/** Subscribe to every live feed. Returns a cleanup function (safe under StrictMode double-mount). */
export function startLiveFeeds(): () => void {
  let alive = true;
  let lastCompute = 0;
  const unsubs: Promise<() => void>[] = [];

  unsubs.push(events.onChatStatus((s) => useLive.getState().setStatus(s)));
  unsubs.push(events.onChatDone((d) => {
    const { view, chatId } = useApp.getState();
    const looking = view === "chat" && chatId === d.chatId && document.hasFocus();
    if (!looking) useLive.getState().markUnseen(d.chatId);
    findChat(d.chatId, true).catch(() => { /* directory refresh is best effort */ });
  }));
  unsubs.push(events.onComputeStatus((c) => { lastCompute = Date.now(); applyCompute(c); }));
  unsubs.push(events.onRunUpdate(applyRun));

  api.chatStatuses()
    .then((list) => { if (alive) for (const s of list) useLive.getState().setStatus(s); })
    .catch(() => { /* older backend: statuses arrive with the next event */ });

  // Seed active runs from the run list so the rail is right before the first compute sample.
  api.listRuns()
    .then((runs) => {
      if (!alive || lastCompute) return;
      const active: Record<string, Run> = {};
      for (const r of runs) if (!isTerminalRun(r.status)) active[r.id] = r;
      useLive.setState({ runs: active });
    })
    .catch(() => { /* shown as empty */ });

  const poll = async () => {
    try {
      const c = await api.getComputeStatus();
      if (alive && Date.now() - lastCompute > 4000) applyCompute(c);
    } catch (e) {
      if (alive) useLive.setState({ computeError: `Could not read the compute profile: ${errText(e)}` });
    }
  };
  poll();
  // Fallback when the sampler is not broadcasting (it normally emits every ~2 s).
  const timer = window.setInterval(() => { if (Date.now() - lastCompute > 6000) poll(); }, 5000);

  return () => {
    alive = false;
    window.clearInterval(timer);
    for (const u of unsubs) u.then((f) => f()).catch(() => { /* already gone */ });
  };
}
