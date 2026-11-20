// arXiv literature search.
import { useRef, useState } from "react";
import { openUrl } from "@tauri-apps/plugin-opener";
import { BookOpen, Check, Copy, ExternalLink, FileText, Loader2, Search } from "lucide-react";
import { api, errText, type Paper } from "../lib/api";
import { Button, Empty, ErrorNote, Input, PageHeader } from "../components/ui";

function fmtDate(s: string) {
  const d = new Date(s);
  if (Number.isNaN(d.getTime())) return s;
  return d.toLocaleDateString([], { year: "numeric", month: "short", day: "numeric" });
}

function authorsLine(a: string[]) {
  if (a.length <= 4) return a.join(", ");
  return `${a.slice(0, 3).join(", ")} +${a.length - 3} more`;
}

function open(url?: string | null) {
  if (url && /^https?:\/\//i.test(url)) openUrl(url).catch(() => { /* ignore */ });
}

function PaperCard({ p }: { p: Paper }) {
  const [expanded, setExpanded] = useState(false);
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(p.id);
      setCopied(true);
      setTimeout(() => setCopied(false), 1400);
    } catch { /* clipboard unavailable */ }
  };
  const summary = p.summary.replace(/\s+/g, " ").trim();
  const long = summary.length > 320;
  return (
    <article className="rounded-lg border border-border bg-surface p-4">
      <h3 className="text-sm font-semibold leading-snug text-fg">
        <button type="button" className="text-left hover:text-accent" onClick={() => open(p.url)}>{p.title.replace(/\s+/g, " ")}</button>
      </h3>
      <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-fg-muted">
        <span className="truncate" title={p.authors.join(", ")}>{authorsLine(p.authors)}</span>
        {p.published && <><span className="text-fg-subtle">·</span><span>{fmtDate(p.published)}</span></>}
        <span className="text-fg-subtle">·</span>
        <span className="font-mono text-fg-subtle">arXiv:{p.id}</span>
      </div>
      <p className={`mt-2 text-xs leading-relaxed text-fg-muted ${expanded ? "" : "line-clamp-3"}`}>{summary}</p>
      <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
        {long && (
          <Button size="sm" variant="ghost" onClick={() => setExpanded((e) => !e)} aria-expanded={expanded}>
            {expanded ? "Show less" : "Show more"}
          </Button>
        )}
        <div className="flex-1" />
        <Button size="sm" onClick={() => open(p.url)}><ExternalLink className="size-3.5" /> Abstract</Button>
        {p.pdfUrl && <Button size="sm" onClick={() => open(p.pdfUrl)}><FileText className="size-3.5" /> PDF</Button>}
        <Button size="sm" variant="ghost" onClick={copy} aria-label="Copy arXiv id">
          {copied ? <Check className="size-3.5 text-good" /> : <Copy className="size-3.5" />} {copied ? "Copied" : "Copy id"}
        </Button>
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
  const seq = useRef(0);

  const search = async () => {
    const query = q.trim();
    if (!query) return;
    const my = ++seq.current;
    setLoading(true);
    setError(null);
    try {
      const r = await api.searchPapers(query, 20);
      if (my !== seq.current) return;
      setResults(r);
      setLastQuery(query);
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
        <form className="flex gap-2" onSubmit={(e) => { e.preventDefault(); search(); }}>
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
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto px-6 py-4">
        <div className="mx-auto max-w-3xl space-y-3">
          <ErrorNote error={error} />
          {loading && !results && (
            <div className="flex items-center justify-center gap-2 py-16 text-xs text-fg-muted">
              <Loader2 className="size-4 animate-spin" /> Searching arXiv…
            </div>
          )}
          {!loading && !results && !error && (
            <Empty icon={<BookOpen className="size-8" />} title="Find related work">
              Results include title, authors, date and abstract, with links to the abstract page and PDF.
              Copy an arXiv id into a chat to have the agent read and build on it.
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
              {results.map((p) => <PaperCard key={p.id} p={p} />)}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
