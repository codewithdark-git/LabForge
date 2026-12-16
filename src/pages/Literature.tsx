// Literature: paper search (arXiv and OpenAlex) everywhere; inside a project also its saved papers, with
// the open PDF in the project's literature/ folder when there is one.
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { openUrl } from "@tauri-apps/plugin-opener";
import { Bookmark, BookmarkCheck, Check, Copy, Download, ExternalLink, FileText, MessageSquare, Search, Trash2, X } from "lucide-react";
import { api, errText, type Paper, type SavedPaper } from "../lib/api";
import { useApp } from "../lib/store";
import { useChats } from "../lib/chats";
import {
  Button, EmptyState, ErrorNote, IconButton, InlineConfirm, Input, PageHeader, Skeleton, Tooltip, UnderlineTabs, cn, shortAgo, underlineTabPanelProps, FOCUS_RING, REVEAL,
} from "../components/ui";

const RECENT_KEY = "lf.literature.recent";

/** Abstract preview: two lines of 13px text on a 20px line height. */
const CLAMP_PX = 40;

function fmtDate(s: string) {
  const d = new Date(s);
  if (Number.isNaN(d.getTime())) return s;
  return d.toLocaleDateString([], { year: "numeric", month: "short", day: "numeric" });
}

/** Relative age for recent papers (shortAgo: "5h", "3d", "2w"), else the publication date. */
function dateLabel(s: string) {
  const t = new Date(s).getTime();
  if (Number.isNaN(t)) return s;
  const days = (Date.now() - t) / 86_400_000;
  if (days >= 0 && days < 60) return shortAgo(t);
  return fmtDate(s);
}

function fullDate(s: string) {
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? s : `Published ${d.toLocaleDateString([], { year: "numeric", month: "long", day: "numeric" })}`;
}

/** Display names for stored source values. */
const SOURCE: Record<string, string> = {
  arxiv: "arXiv", openalex: "OpenAlex", crossref: "Crossref", semanticscholar: "Semantic Scholar", doi: "DOI", web: "Web", local: "Local file",
};

/** The id people cite: "arXiv:1706.03762" or the DOI. Web pages have none. */
function citeId(p: Paper): string | null {
  if (p.doi) return p.doi;
  return /arxiv\.org\//i.test(p.url) ? `arXiv:${p.id}` : null;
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

const normTitle = (t: string) => t.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

/** Is this search result already in the project's list? */
function isSaved(p: Paper, saved: SavedPaper[]) {
  const t = normTitle(p.title);
  return saved.some((s) => (s.url && s.url.includes(p.id)) || normTitle(s.title) === t);
}

// ---------- rows ----------

/** List rows sit on the sheet (no hairlines); hover and focus mark the row the revealed actions belong to. */
const ROW = "group lf-row -mx-3 rounded-lg px-3 py-3 hover:bg-surface-2 focus-within:bg-surface-2";
/** Hover fill for controls inside a row, one step above the row's own surface-2 hover. */
const IN_ROW_HOVER = "hover:bg-surface-3";
const TITLE = "text-left text-[14px] font-medium leading-snug text-fg";
const TITLE_LINK = `rounded-md decoration-fg-subtle underline-offset-2 transition-colors duration-150 hover:underline ${FOCUS_RING}`;

/**
 * Two-line abstract that expands in place. The height animates between the clamp and the full text;
 * the ellipsis clamp is only applied once the collapse has finished so the text never jumps.
 */
function Abstract({ text, expanded, onOverflow }: { text: string; expanded: boolean; onOverflow: (v: boolean) => void }) {
  const ref = useRef<HTMLParagraphElement>(null);
  const [clamped, setClamped] = useState(!expanded);
  const first = useRef(true);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (first.current) {
      first.current = false;
      el.style.maxHeight = expanded ? "none" : `${CLAMP_PX}px`;
      return;
    }
    if (expanded) {
      setClamped(false);
      // Unclamp first, then grow to the measured full height.
      requestAnimationFrame(() => {
        el.style.maxHeight = `${el.scrollHeight}px`;
      });
      const t = window.setTimeout(() => { el.style.maxHeight = "none"; }, 240);
      return () => window.clearTimeout(t);
    }
    el.style.maxHeight = `${el.scrollHeight}px`;
    void el.offsetHeight; // commit the start height so the collapse transitions
    el.style.maxHeight = `${CLAMP_PX}px`;
    const t = window.setTimeout(() => setClamped(true), 240);
    return () => window.clearTimeout(t);
  }, [expanded]);

  // Only offer "More" when the abstract really is longer than two lines.
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const check = () => { if (!expanded) onOverflow(el.scrollHeight > CLAMP_PX + 2); };
    check();
    const ro = new ResizeObserver(check);
    ro.observe(el);
    return () => ro.disconnect();
  }, [expanded, onOverflow, text]);

  return (
    <p
      ref={ref}
      className={cn(
        "mt-1.5 overflow-hidden text-[13px] leading-5 text-fg-muted transition-[max-height] duration-200 ease-[var(--ease-out)]",
        clamped && !expanded && "line-clamp-2",
      )}
    >
      {text}
    </p>
  );
}

function PaperRow({ p, saved, onSave }: { p: Paper; saved?: boolean; onSave?: () => Promise<void> }) {
  const [saving, setSaving] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [long, setLong] = useState(false);
  const [copied, setCopied] = useState(false);
  const copyTimer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(copyTimer.current), []);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(cite ?? p.url);
      setCopied(true);
      window.clearTimeout(copyTimer.current);
      copyTimer.current = window.setTimeout(() => setCopied(false), 1400);
    } catch { /* clipboard unavailable */ }
  };
  const cite = citeId(p);
  const extra = [p.venue, p.citations ? `${p.citations.toLocaleString()} citation${p.citations === 1 ? "" : "s"}` : null].filter(Boolean).join(" · ");
  const summary = p.summary.replace(/\s+/g, " ").trim();
  const authors = authorsLine(p.authors) || "Unknown authors";
  const title = p.title.replace(/\s+/g, " ");
  return (
    <article className={ROW}>
      <div className="flex items-baseline gap-4">
        <h3 className="min-w-0 flex-1">
          <Tooltip content="Open the abstract page" align="start" className="max-w-full">
            <button type="button" className={cn(TITLE, TITLE_LINK)} onClick={() => open(p.url)}>
              {title}
            </button>
          </Tooltip>
        </h3>
        {p.published && (
          <time dateTime={p.published} className="tabular shrink-0 whitespace-nowrap text-[11px] text-fg-subtle" title={fullDate(p.published)}>
            {dateLabel(p.published)}
          </time>
        )}
      </div>
      <div className="mt-0.5 flex min-w-0 items-baseline gap-1.5 text-xs">
        <span className="truncate text-fg-muted" title={p.authors.join(", ")}>{authors}</span>
        {extra && <span className="tabular min-w-0 shrink-0 max-w-[60%] truncate text-fg-subtle" title={extra}>· {extra}</span>}
      </div>
      {summary && <Abstract text={summary} expanded={expanded} onOverflow={setLong} />}
      {(long || expanded) && (
        <button
          type="button"
          onClick={() => setExpanded((e) => !e)}
          aria-expanded={expanded}
          className={cn("-ml-1 mt-1 rounded-md px-1 text-xs text-fg-muted transition-colors duration-150 hover:text-fg", FOCUS_RING)}
        >
          {expanded ? "Show less" : "Show more"}
        </button>
      )}

      <div className="-ml-2 mt-2 flex h-7 items-center gap-1">
        <Tooltip content={copied ? "Copied" : cite ? "Copy id" : "Copy link"} align="start">
          <button
            type="button"
            onClick={copy}
            aria-label={cite ? `Copy id ${cite}` : "Copy link"}
            className={cn("lf-row inline-flex h-7 items-center gap-1.5 rounded-lg px-2 text-[11px] text-fg-subtle hover:text-fg", IN_ROW_HOVER, FOCUS_RING)}
          >
            {copied ? <Check aria-hidden className="size-3.5 text-good" /> : <Copy aria-hidden className="size-3.5" />}
            <span className="tabular max-w-[18rem] truncate font-mono">{cite ?? "Copy link"}</span>
          </button>
        </Tooltip>
        <span className="sr-only" role="status">{copied ? "Copied" : ""}</span>
        <div className="flex-1" />
        {onSave && saved && (
          <span className="inline-flex h-7 items-center gap-1.5 px-2 text-xs text-fg-muted" title="Already in this project's literature">
            <BookmarkCheck aria-hidden className="size-3.5 text-good" /> Saved
          </span>
        )}
        {onSave && !saved && (
          <Button
            size="sm"
            variant="ghost"
            loading={saving}
            onClick={async () => { setSaving(true); try { await onSave(); } finally { setSaving(false); } }}
            title="Save to this project's literature with its open PDF, where agents can read it"
            className={IN_ROW_HOVER}
          >
            {!saving && <Bookmark className="size-3.5" />} Save to project
          </Button>
        )}
        {p.pdfUrl && (
          <IconButton label="Open PDF" onClick={() => open(p.pdfUrl)} className={cn(IN_ROW_HOVER, REVEAL)}>
            <FileText className="size-4" />
          </IconButton>
        )}
      </div>
    </article>
  );
}

function SavedRow({ p, onDelete, onGetPdf }: { p: SavedPaper; onDelete: () => Promise<boolean>; onGetPdf: () => Promise<string | null> }) {
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [getting, setGetting] = useState(false);
  const [noPdf, setNoPdf] = useState<string | null>(null);
  const openFile = useApp((s) => s.openFile);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const remove = async () => {
    setBusy(true);
    // On success the row unmounts; on failure the error shows above the list and the confirm stays open.
    if (!(await onDelete())) setBusy(false);
  };
  const chat = useChats((s) => (p.chatId ? s.chats?.find((c) => c.id === p.chatId) : undefined));
  const openChat = useApp((s) => s.openChat);
  const meta = [p.year, p.source ? SOURCE[p.source.toLowerCase()] ?? p.source : null].filter(Boolean).join(" · ");
  const linked = !!p.url && /^https?:/i.test(p.url);
  return (
    <article className={cn(ROW, confirm && "bg-surface-2")}>
      <div className="flex items-start gap-3">
        <div className="min-w-0 flex-1">
          <h3 className="min-w-0">
            {linked ? (
              <button type="button" className={cn(TITLE, TITLE_LINK)} onClick={() => open(p.url)} title={p.url ?? undefined}>{p.title}</button>
            ) : <span className={TITLE}>{p.title}</span>}
          </h3>
          <div className="mt-0.5 flex min-w-0 items-baseline gap-1.5 text-xs">
            <span className="truncate text-fg-muted" title={p.authors.join(", ")}>{authorsLine(p.authors) || "Unknown authors"}</span>
            {meta && <span className="tabular shrink-0 text-fg-subtle">· {meta}</span>}
          </div>
          {p.note && <p className="mt-1.5 text-[13px] leading-5 text-fg-muted">{p.note}</p>}
          {p.pdfPath ? (
            <Button size="sm" variant="ghost" onClick={() => openFile(p.pdfPath!)} title={p.pdfPath} className={cn("-ml-2 mt-1.5", IN_ROW_HOVER)}>
              <FileText className="size-3.5" /> Open PDF
            </Button>
          ) : linked && !noPdf && (
            <Button
              size="sm"
              variant="ghost"
              loading={getting}
              onClick={async () => { setGetting(true); try { setNoPdf(await onGetPdf()); } finally { setGetting(false); } }}
              title="Save the open-access PDF into this project's literature folder"
              className={cn("-ml-2 mt-1.5", IN_ROW_HOVER)}
            >
              {!getting && <Download className="size-3.5" />} Get PDF
            </Button>
          )}
          {noPdf && (
            <p role="status" className="mt-1.5 text-xs leading-5 text-fg-muted">
              {noPdf} If you have access, put the PDF into the project's literature folder.{" "}
              <button type="button" onClick={() => open(p.url)} className={cn("inline-flex items-center gap-1 rounded-md text-fg underline-offset-2 hover:underline", FOCUS_RING)}>Open the page <ExternalLink aria-hidden className="size-3" /></button>
            </p>
          )}
          {p.chatId && (
            <button
              type="button"
              disabled={!chat}
              onClick={() => chat && openChat(chat.id)}
              className={cn("-ml-1 mt-1.5 inline-flex h-6 max-w-full items-center gap-1.5 rounded-md px-1 text-xs text-fg-subtle transition-colors duration-150 enabled:hover:bg-surface-3 enabled:hover:text-fg", FOCUS_RING)}
              title={chat ? "Open the chat that saved it" : "The chat was deleted"}
            >
              <MessageSquare aria-hidden className="size-3.5 shrink-0" />
              <span className="truncate">Saved by the agent{chat ? ` in “${chat.title || "Untitled chat"}”` : ""}</span>
            </button>
          )}
        </div>
        {confirm ? (
          <InlineConfirm
            layout="row"
            question="Remove this paper?"
            verb="Remove paper"
            busy={busy}
            onConfirm={() => void remove()}
            onCancel={() => setConfirm(false)}
            returnFocus={() => triggerRef.current}
            className="-mr-1 -mt-1"
          />
        ) : (
          <IconButton
            ref={triggerRef}
            label={`Remove ${p.title}`}
            tip="Remove paper…"
            tipSide="bottom"
            tipAlign="end"
            tone="danger"
            onClick={() => setConfirm(true)}
            className={cn("-mr-1 -mt-1", REVEAL)}
          >
            <Trash2 className="size-4" />
          </IconButton>
        )}
      </div>
    </article>
  );
}

function RowSkeleton() {
  return (
    <div className="space-y-1" aria-hidden>
      {[0, 1, 2, 3].map((i) => (
        <div key={i} className="space-y-2 py-3">
          <div className="flex gap-4">
            <Skeleton className={cn("h-4", i % 2 ? "w-2/3" : "w-3/4")} />
            <Skeleton className="ml-auto h-3 w-12" />
          </div>
          <Skeleton className="h-3 w-1/3" />
          <Skeleton className="h-3 w-full" />
          <Skeleton className="h-3 w-5/6" />
        </div>
      ))}
    </div>
  );
}

function List({ children }: { children: ReactNode }) {
  return <div className="space-y-1">{children}</div>;
}

// ---------- page ----------

type Tab = "saved" | "search";

export default function Literature() {
  const [q, setQ] = useState("");
  const [results, setResults] = useState<Paper[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notes, setNotes] = useState<string[]>([]);
  const [lastQuery, setLastQuery] = useState("");
  const [recent, setRecent] = useState<string[]>(readRecent);
  const projectId = useApp((s) => (s.projectOpen ? s.projectId : null));
  const [tab, setTab] = useState<Tab>(projectId ? "saved" : "search");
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
      // Saved at once; its PDF follows, so a slow publisher never holds the button.
      const s = await api.saveProjectPaper(projectId, {
        title: p.title.replace(/\s+/g, " ").trim(), authors: p.authors, year: p.published.slice(0, 4) || null, source: p.source, url: p.url,
      });
      setSaved((list) => [s, ...(list ?? []).filter((x) => x.id !== s.id)]);
      if (p.pdfUrl) void getPdf(s).catch(() => { /* "Get PDF" stays on the saved row */ });
    } catch (e) {
      setError(`Could not save the paper: ${errText(e)}`);
    }
  };
  /** Save the open PDF of a listed paper. Returns why there is none, or null. */
  const getPdf = async (s: SavedPaper): Promise<string | null> => {
    if (!projectId || !s.url) return null;
    const r = await api.getPaper(projectId, s.url);
    setSaved((l) => (l ?? []).map((x) => (x.id === s.id || x.id === r.paper.id ? r.paper : x)));
    return r.noPdf ?? null;
  };
  const removePaper = async (id: string) => {
    try {
      await api.deleteProjectPaper(id);
      setSaved((l) => (l ?? []).filter((x) => x.id !== id));
      setSavedError(null);
      return true;
    } catch (e) {
      setSavedError(`Could not remove the paper: ${errText(e)}`);
      return false;
    }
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
      setResults(r.papers);
      setNotes(r.notes);
      setLastQuery(query);
      const next = [query, ...recent.filter((x) => x.toLowerCase() !== query.toLowerCase())].slice(0, 6);
      setRecent(next);
      writeRecent(next);
    } catch (e) {
      if (my !== seq.current) return;
      setError(`Search failed: ${errText(e).replace(/\.$/, "")}. Check your connection and try again.`);
    } finally {
      if (my === seq.current) setLoading(false);
    }
  };

  const showSaved = !!projectId && tab === "saved";

  const tabIds = useId();
  const selectTab = (t: Tab) => { setTab(t); if (t === "saved") void loadSaved(); };

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <PageHeader
        width={760}
        title="Literature"
        subtitle={projectId ? "Agents see the saved papers in every chat of this project." : undefined}
      />
      <div className="mx-auto w-full max-w-[760px] shrink-0">
        <div className="px-8">
          <form className="flex gap-2" onSubmit={(e) => { e.preventDefault(); void search(); }}>
            <Input
              value={q}
              onChange={(e) => setQ(e.target.value)}
              leading={<Search />}
              wrapperClassName="flex-1"
              placeholder="Keywords, title, DOI, arXiv id or a link to a paper"
              autoFocus
              aria-label="Search papers"
              spellCheck={false}
            />
            <Button type="submit" variant="primary" loading={loading} disabled={!q.trim()}>Search</Button>
          </form>

          {recent.length > 0 && (
            <div className="mt-2 flex flex-wrap items-center gap-1">
              <span className="mr-1 text-xs text-fg-subtle">Recent</span>
              {recent.map((r) => (
                <button
                  key={r}
                  type="button"
                  onClick={() => void search(r)}
                  title={r}
                  className={cn("lf-row h-6 max-w-[16rem] truncate rounded-md bg-surface-2 px-2 text-xs text-fg-muted hover:bg-surface-3 hover:text-fg", FOCUS_RING)}
                >
                  {r}
                </button>
              ))}
              <IconButton size="sm" label="Clear recent searches" onClick={() => { setRecent([]); writeRecent([]); }}>
                <X />
              </IconButton>
            </div>
          )}
        </div>

        {projectId && (
          <UnderlineTabs<Tab>
            className="mt-6 px-8"
            label="Literature"
            idBase={tabIds}
            value={tab}
            onChange={selectTab}
            items={[
              { id: "saved", label: "Saved", count: saved ? saved.length : null },
              { id: "search", label: "Search results" },
            ]}
          />
        )}
      </div>

      <div className="sr-only" role="status" aria-live="polite">
        {loading ? "Searching papers…" : results && !showSaved ? `${results.length} result${results.length === 1 ? "" : "s"} for ${lastQuery}` : ""}
      </div>
      <div className="lf-page-scroll min-h-0 flex-1 overflow-y-auto">
        <div
          key={showSaved ? "saved" : "search"}
          {...(projectId ? underlineTabPanelProps(tabIds, tab) : {})}
          className={cn("mx-auto w-full max-w-[760px] animate-lf-fade px-8 pb-16 focus:outline-none", projectId ? "pt-4" : "pt-6")}
        >
          {showSaved ? (
            <div className="space-y-3">
              <ErrorNote error={savedError} />
              {!saved && <RowSkeleton />}
              {saved && saved.length === 0 && (
                <EmptyState title="No saved papers">
                  Save papers from a search, or ask the agent to find and save related work.
                </EmptyState>
              )}
              {saved && saved.length > 0 && (
                <List>{saved.map((p) => <SavedRow key={p.id} p={p} onDelete={() => removePaper(p.id)} onGetPdf={() => getPdf(p).catch((e) => `Could not get the PDF: ${errText(e).replace(/\.$/, "")}.`)} />)}</List>
              )}
            </div>
          ) : (
            <div className="space-y-3">
              <ErrorNote error={error} />
              {loading && !results && <RowSkeleton />}
              {!loading && !results && !error && (
                <EmptyState title="Find related work">
                  Searches arXiv and OpenAlex, which covers every field and publisher.
                </EmptyState>
              )}
              {results && results.length === 0 && !loading && (
                <EmptyState title={`No papers match “${lastQuery}”`}>
                  Try broader keywords, or paste a DOI or a link to the paper.
                </EmptyState>
              )}
              {results && results.length > 0 && (
                <>
                  <div className="text-xs text-fg-subtle">
                    <span className="tabular">{results.length}</span> result{results.length === 1 ? "" : "s"} for “{lastQuery}”
                    {loading && <span> · Updating…</span>}
                  </div>
                  {notes.map((n) => <p key={n} className="text-xs text-warn">Some results may be missing. {n}</p>)}
                  <div className={cn("transition-opacity duration-150", loading && "opacity-60")}>
                    <List>
                      {results.map((p) => (
                        <PaperRow
                          key={p.id}
                          p={p}
                          saved={projectId ? isSaved(p, saved ?? []) : undefined}
                          onSave={projectId ? () => savePaper(p) : undefined}
                        />
                      ))}
                    </List>
                  </div>
                </>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
