// Literature: arXiv search everywhere; inside a project also the project's saved papers (saved here or
// by an agent's save_paper). "Ask the agent" hands a paper to the chat page as a draft.
import { useCallback, useEffect, useRef, useState } from "react";
import { openUrl } from "@tauri-apps/plugin-opener";
import { BookOpen, Bookmark, BookmarkCheck, Check, Copy, ExternalLink, FileText, Loader2, MessageSquare, MessageSquarePlus, Search, Trash2, X } from "lucide-react";
import { api, errText, type Paper, type SavedPaper } from "../lib/api";
import { useApp } from "../lib/store";
import { useChats } from "../lib/chats";
import { Button, Empty, ErrorNote, Input, PageHeader, Skeleton } from "../components/ui";

const DRAFT_KEY = "lf.chat.draft";
const RECENT_KEY = "lf.literature.recent";

function fmtDate(s: string) {
  const d = new Date(s);
  if (Number.isNaN(d.getTime())) return s;
  return d.toLocaleDateString([], { year: "numeric", month: "short", day: "numeric" });
}

function ageLabel(s: string) {
  const t = new Date(s).getTime();
  if (Number.isNaN(t)) return null;
  const days = (Date.now() - t) / 86_400_000;
  if (days < 0) return null;
  if (days < 1) return "today";
  if (days < 14) return `${Math.floor(days)}d ago`;
  if (days < 60) return `${Math.floor(days / 7)}w ago`;
  return null;
}

function authorsLine(a: string[]) {
  if (a.length <= 4) return a.join(", ");
  return `${a.slice(0, 3).join(", ")} +${a.length - 3} more`;
}

function open(url?: string | null) {
  if (url && /^https?:\/\//i.test(url)) openUrl(url).catch(() => { /* ignore */ });
}

function readRecent(): string[] {
  try {
    const v = JSON.parse(localStorage.getItem(RECENT_KEY) ?? "[]");
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string").slice(0, 6) : [];
  } catch { return []; }
}

function writeRecent(list: string[]) {
  try { localStorage.setItem(RECENT_KEY, JSON.stringify(list.slice(0, 6))); } catch { /* per-viewer convenience only */ }
}

/** Write a chat draft about this paper and open the chat page (which may pick it up). */
function askAgent(p: Paper) {
  const title = p.title.replace(/\s+/g, " ").trim();
  const text = `Read arXiv:${p.id} ("${title}"). Summarize the method and main results, then tell me how it relates to this project and whether there is an experiment worth running.`;
  try { localStorage.setItem(DRAFT_KEY, text); } catch { /* the chat simply opens without a draft */ }
  const app = useApp.getState();
  app.setView("chat");
}

const normTitle = (t: string) => t.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

/** Is this search result already in the project's list? */
function isSaved(p: Paper, saved: SavedPaper[]) {
  const t = normTitle(p.title);
  return saved.some((s) => (s.url && s.url.includes(p.id)) || normTitle(s.title) === t);
}

function PaperCard({ p, canAsk, saved, onSave }: { p: Paper; canAsk: boolean; saved?: boolean; onSave?: () => Promise<void> }) {
  const [saving, setSaving] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(`arXiv:${p.id}`);
      setCopied(true);
      setTimeout(() => setCopied(false), 1400);
    } catch { /* clipboard unavailable */ }
  };
  const summary = p.summary.replace(/\s+/g, " ").trim();
  const long = summary.length > 320;
  const age = ageLabel(p.published);
  return (
    <article className="group rounded-lg border border-border bg-surface px-4 py-3.5 transition-colors hover:border-fg-subtle/40">
      <div className="flex items-start gap-3">
        <div className="min-w-0 flex-1">
          <h3 className="text-[13.5px] font-semibold leading-snug text-fg">
            <button type="button" className="text-left hover:text-accent focus-visible:text-accent" onClick={() => open(p.url)} title="Open the abstract page">
              {p.title.replace(/\s+/g, " ")}
            </button>
          </h3>
          <div className="mt-1 text-xs text-fg-muted">
            <span title={p.authors.join(", ")}>{authorsLine(p.authors) || "Unknown authors"}</span>
          </div>
        </div>
        <div className="flex shrink-0 flex-col items-end gap-1 pt-0.5">
          <span className="tabular whitespace-nowrap text-[11px] text-fg-muted" title={p.published}>{p.published ? fmtDate(p.published) : ""}</span>
          {age && <span className="rounded bg-accent/10 px-1.5 text-[10.5px] font-medium leading-4 text-accent">{age}</span>}
        </div>
      </div>
      <p className={`mt-2 text-xs leading-relaxed text-fg-muted ${expanded ? "" : "line-clamp-3"}`}>{summary}</p>
      <div className="mt-3 flex flex-wrap items-center gap-1.5">
        <button
          type="button"
          onClick={copy}
          title="Copy the arXiv id"
          aria-label={`Copy arXiv id ${p.id}`}
          className="inline-flex h-7 items-center gap-1.5 rounded-md border border-border px-2 font-mono text-[11px] text-fg-muted hover:bg-surface-2 hover:text-fg"
        >
          {copied ? <Check className="size-3 text-good" /> : <Copy className="size-3" />} arXiv:{p.id}
        </button>
        {long && (
          <Button size="sm" variant="ghost" onClick={() => setExpanded((e) => !e)} aria-expanded={expanded}>
            {expanded ? "Show less" : "Full abstract"}
          </Button>
        )}
        <div className="flex-1" />
        {onSave && (
          <Button
            size="sm"
            variant="ghost"
            disabled={saved || saving}
            loading={saving}
            onClick={async () => { setSaving(true); try { await onSave(); } finally { setSaving(false); } }}
            title={saved ? "Already in this project's literature" : "Save to this project's literature, where agents can see it"}
          >
            {saved ? <BookmarkCheck className="size-3.5 text-good" /> : <Bookmark className="size-3.5" />} {saved ? "Saved" : "Save to project"}
          </Button>
        )}
        <Button size="sm" variant="ghost" onClick={() => open(p.url)}><ExternalLink className="size-3.5" /> Abstract</Button>
        {p.pdfUrl && <Button size="sm" variant="ghost" onClick={() => open(p.pdfUrl)}><FileText className="size-3.5" /> PDF</Button>}
        <Button
          size="sm"
          onClick={() => askAgent(p)}
          disabled={!canAsk}
          title={canAsk ? "Open a chat with a prompt about this paper" : "Add a project first: chats belong to a project"}
        >
          <MessageSquarePlus className="size-3.5" /> Ask the agent
        </Button>
      </div>
    </article>
  );
}

function ResultSkeleton() {
  return (
    <div className="space-y-3" aria-hidden>
      {[0, 1, 2].map((i) => (
        <div key={i} className="space-y-2 rounded-lg border border-border bg-surface px-4 py-3.5">
          <Skeleton className="h-3.5 w-3/4" />
          <Skeleton className="h-3 w-1/3" />
          <Skeleton className="h-3 w-full" />
          <Skeleton className="h-3 w-5/6" />
        </div>
      ))}
    </div>
  );
}

function SavedCard({ p, onDelete }: { p: SavedPaper; onDelete: () => void }) {
  const chat = useChats((s) => (p.chatId ? s.chats?.find((c) => c.id === p.chatId) : undefined));
  const openChat = useApp((s) => s.openChat);
  const meta = [p.year, p.source].filter(Boolean).join(" · ");
  return (
    <article className="group rounded-lg border border-border bg-surface px-4 py-3">
      <div className="flex items-start gap-3">
        <div className="min-w-0 flex-1">
          <h3 className="text-[13.5px] font-semibold leading-snug text-fg">
            {p.url && /^https?:/i.test(p.url) ? (
              <button type="button" className="text-left hover:text-accent" onClick={() => open(p.url)} title={p.url}>{p.title}</button>
            ) : p.title}
          </h3>
          <div className="mt-1 text-xs text-fg-muted">
            <span title={p.authors.join(", ")}>{authorsLine(p.authors) || "Unknown authors"}</span>
            {meta && <span className="text-fg-subtle"> · {meta}</span>}
          </div>
          {p.note && <p className="mt-1.5 text-xs leading-relaxed text-fg-muted">{p.note}</p>}
          {p.chatId && (
            <button
              type="button"
              disabled={!chat}
              onClick={() => chat && openChat(chat.id)}
              className="mt-1.5 inline-flex items-center gap-1 text-[11px] text-fg-subtle enabled:hover:text-fg"
              title={chat ? "Open the chat that saved it" : "The chat was deleted"}
            >
              <MessageSquare className="size-3" /> Saved by the agent{chat ? ` in “${chat.title || "Untitled chat"}”` : ""}
            </button>
          )}
        </div>
        <button
          type="button"
          onClick={onDelete}
          aria-label={`Remove ${p.title}`}
          title="Remove from this project"
          className="rounded p-1 text-fg-subtle opacity-0 hover:bg-surface-2 hover:text-danger focus-visible:opacity-100 group-hover:opacity-100"
        >
          <Trash2 className="size-3.5" />
        </button>
      </div>
    </article>
  );
}

export default function Literature() {
  const [q, setQ] = useState("");
  const [results, setResults] = useState<Paper[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [lastQuery, setLastQuery] = useState("");
  const [recent, setRecent] = useState<string[]>(readRecent);
  const canAsk = useApp((s) => !!s.projectId);
  const projectId = useApp((s) => (s.projectOpen ? s.projectId : null));
  const [tab, setTab] = useState<"saved" | "search">(projectId ? "saved" : "search");
  const [saved, setSaved] = useState<SavedPaper[] | null>(null);
  const [savedError, setSavedError] = useState<string | null>(null);
  const seq = useRef(0);

  const loadSaved = useCallback(async () => {
    if (!projectId) return;
    try { setSaved(await api.listProjectPapers(projectId)); setSavedError(null); }
    catch (e) { setSavedError(`Could not load saved papers: ${errText(e)}`); setSaved((s) => s ?? []); }
  }, [projectId]);
  useEffect(() => { setSaved(null); setTab(projectId ? "saved" : "search"); void loadSaved(); }, [projectId, loadSaved]);
  // Agents save papers mid-turn; refresh when the window regains focus or the tab is shown.
  useEffect(() => {
    if (!projectId) return;
    const f = () => void loadSaved();
    window.addEventListener("focus", f);
    return () => window.removeEventListener("focus", f);
  }, [projectId, loadSaved]);

  const savePaper = async (p: Paper) => {
    if (!projectId) return;
    try {
      const year = p.published ? String(new Date(p.published).getFullYear()) : null;
      const s = await api.saveProjectPaper(projectId, {
        title: p.title.replace(/\s+/g, " ").trim(), authors: p.authors, year, source: "arxiv", url: p.url,
      });
      setSaved((list) => [s, ...(list ?? []).filter((x) => x.id !== s.id)]);
    } catch (e) {
      setError(`Could not save the paper: ${errText(e)}`);
    }
  };
  const removePaper = async (id: string) => {
    try { await api.deleteProjectPaper(id); setSaved((l) => (l ?? []).filter((x) => x.id !== id)); }
    catch (e) { setSavedError(`Could not remove the paper: ${errText(e)}`); }
  };

  const search = async (override?: string) => {
    const query = (override ?? q).trim();
    if (!query) return;
    if (override != null) setQ(override);
    const my = ++seq.current;
    setLoading(true);
    setError(null);
    try {
      setTab("search");
      const r = await api.searchPapers(query, 20);
      if (my !== seq.current) return;
      setResults(r);
      setLastQuery(query);
      const next = [query, ...recent.filter((x) => x.toLowerCase() !== query.toLowerCase())].slice(0, 6);
      setRecent(next);
      writeRecent(next);
    } catch (e) {
      if (my !== seq.current) return;
      setError(`Search failed: ${errText(e)}. Check your internet connection and try again; arXiv can be slow to respond.`);
    } finally {
      if (my === seq.current) setLoading(false);
    }
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <PageHeader
        title="Literature"
        subtitle={projectId
          ? "Papers saved to this project, by you or by an agent, plus arXiv search. Agents see the saved list in every chat."
          : "Search arXiv by keywords, title or id. Agents can search papers on their own too: just ask in a chat."}
      />
      <div className="border-b border-border px-6 py-3">
        <form className="flex gap-2" onSubmit={(e) => { e.preventDefault(); void search(); }}>
          <div className="relative flex-1">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 size-4 -translate-y-1/2 text-fg-subtle" />
            <Input
              value={q}
              onChange={(e) => setQ(e.target.value)}
              placeholder="e.g. mixture of experts routing, or 2401.04088"
              className="pl-8"
              autoFocus
              aria-label="Search arXiv"
            />
          </div>
          <Button type="submit" variant="primary" loading={loading} disabled={!q.trim()}>Search</Button>
        </form>
        {recent.length > 0 && (
          <div className="mt-2 flex flex-wrap items-center gap-1.5 text-[11px]">
            <span className="text-fg-subtle">Recent</span>
            {recent.map((r) => (
              <button
                key={r}
                type="button"
                onClick={() => void search(r)}
                className="max-w-[16rem] truncate rounded-full border border-border px-2 py-0.5 text-fg-muted hover:bg-surface-2 hover:text-fg"
              >
                {r}
              </button>
            ))}
            <button
              type="button"
              aria-label="Clear recent searches"
              title="Clear recent searches"
              onClick={() => { setRecent([]); writeRecent([]); }}
              className="rounded p-0.5 text-fg-subtle hover:text-fg"
            >
              <X className="size-3" />
            </button>
          </div>
        )}
      </div>
      {projectId && (
        <div className="flex gap-1 border-b border-border px-6" role="tablist" aria-label="Literature">
          {(["saved", "search"] as const).map((t) => (
            <button
              key={t}
              type="button"
              role="tab"
              aria-selected={tab === t}
              onClick={() => { setTab(t); if (t === "saved") void loadSaved(); }}
              className={`-mb-px border-b-2 px-2.5 py-2 text-xs font-medium ${tab === t ? "border-accent text-fg" : "border-transparent text-fg-muted hover:text-fg"}`}
            >
              {t === "saved" ? `Saved${saved ? ` (${saved.length})` : ""}` : "Search results"}
            </button>
          ))}
        </div>
      )}
      {projectId && tab === "saved" ? (
        <div className="min-h-0 flex-1 overflow-y-auto px-6 pb-16 pt-4">
          <div className="mx-auto max-w-3xl space-y-3">
            <ErrorNote error={savedError} />
            {!saved && <ResultSkeleton />}
            {saved && saved.length === 0 && (
              <Empty icon={<Bookmark className="size-8" />} title="No saved papers yet">
                Search above and press <b className="text-fg">Save to project</b>, or ask an agent to find and save related work.
                Saved papers are listed for the agent in every chat of this project.
              </Empty>
            )}
            {saved?.map((p) => <SavedCard key={p.id} p={p} onDelete={() => void removePaper(p.id)} />)}
          </div>
        </div>
      ) : (
      <div className="min-h-0 flex-1 overflow-y-auto px-6 pb-16 pt-4">
        <div className="mx-auto max-w-3xl space-y-3">
          <ErrorNote error={error} />
          {loading && !results && (
            <>
              <div className="flex items-center gap-2 text-xs text-fg-muted" role="status">
                <Loader2 className="size-3.5 animate-spin" /> Searching arXiv…
              </div>
              <ResultSkeleton />
            </>
          )}
          {!loading && !results && !error && (
            <Empty icon={<BookOpen className="size-8" />} title="Find related work">
              Search by keywords, a title or an arXiv id. Each result links to its abstract and PDF, and
              <b className="text-fg"> Ask the agent</b> opens a chat with a prompt about the paper.
            </Empty>
          )}
          {results && results.length === 0 && !loading && (
            <Empty icon={<Search className="size-8" />} title={`No papers found for “${lastQuery}”`}>
              Try fewer or broader keywords, or search an exact arXiv id.
            </Empty>
          )}
          {results && results.length > 0 && (
            <>
              <div className="text-xs text-fg-subtle">
                {results.length} result{results.length === 1 ? "" : "s"} for “{lastQuery}”{loading && " · updating…"}
              </div>
              {results.map((p) => (
                <PaperCard
                  key={p.id}
                  p={p}
                  canAsk={canAsk}
                  saved={projectId ? isSaved(p, saved ?? []) : undefined}
                  onSave={projectId ? () => savePaper(p) : undefined}
                />
              ))}
            </>
          )}
        </div>
      </div>
      )}
    </div>
  );
}
