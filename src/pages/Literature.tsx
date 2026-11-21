// arXiv literature search. "Ask the agent" hands a paper to the chat page as a draft.
import { useRef, useState } from "react";
import { openUrl } from "@tauri-apps/plugin-opener";
import { BookOpen, Check, Copy, ExternalLink, FileText, Loader2, MessageSquarePlus, Search, X } from "lucide-react";
import { api, errText, type Paper } from "../lib/api";
import { useApp } from "../lib/store";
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

function PaperCard({ p, canAsk }: { p: Paper; canAsk: boolean }) {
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

export default function Literature() {
  const [q, setQ] = useState("");
  const [results, setResults] = useState<Paper[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [lastQuery, setLastQuery] = useState("");
  const [recent, setRecent] = useState<string[]>(readRecent);
  const canAsk = useApp((s) => !!s.projectId);
  const seq = useRef(0);

  const search = async (override?: string) => {
    const query = (override ?? q).trim();
    if (!query) return;
    if (override != null) setQ(override);
    const my = ++seq.current;
    setLoading(true);
    setError(null);
    try {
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
      <PageHeader title="Literature" subtitle="Search arXiv by keywords, title or id. Agents can search papers on their own too: just ask in a chat." />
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
              {results.map((p) => <PaperCard key={p.id} p={p} canAsk={canAsk} />)}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
