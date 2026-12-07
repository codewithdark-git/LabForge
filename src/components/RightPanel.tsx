// Right panel with three tabs opened from the top bar: Files (project tree + viewer),
// Terminal (a shell in the project folder) and Tasks (plan, runs, agents, quota).
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import clsx from "clsx";
import {
  ArrowLeft, ChevronDown, ChevronRight, CloudOff, ExternalLink, File, FileCode2, FileImage, FileText, Folder, FolderOpen,
  ListChecks, RefreshCw, Search, SquareTerminal, X,
} from "lucide-react";
import hljs from "highlight.js/lib/common";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import "@xterm/xterm/css/xterm.css";
import { openPath } from "@tauri-apps/plugin-opener";
import { api, errText, events, type FileEntry, type FilePreview, type Project } from "../lib/api";
import { useApp, type PanelTab } from "../lib/store";
import { Markdown } from "./MessageView";
import { TasksBody } from "./ActivityRail";
import { ErrorNote, IconButton, Skeleton, formatMb } from "./ui";

export const PANEL_TABS: { id: PanelTab; label: string; icon: typeof Folder; needsProject: boolean }[] = [
  { id: "files", label: "Files", icon: FolderOpen, needsProject: true },
  { id: "terminal", label: "Terminal", icon: SquareTerminal, needsProject: true },
  { id: "tasks", label: "Tasks", icon: ListChecks, needsProject: false },
];

const fmtSize = (b: number) => (b < 1024 ? `${b} B` : b < 1024 * 1024 ? `${(b / 1024).toFixed(1)} KB` : formatMb(b / 1024 / 1024));

function fileIcon(name: string) {
  const ext = name.split(".").pop()?.toLowerCase() ?? "";
  if (["png", "jpg", "jpeg", "gif", "webp", "svg", "bmp"].includes(ext)) return FileImage;
  if (["md", "txt", "pdf", "rst", "csv", "tsv"].includes(ext)) return FileText;
  if (["py", "ts", "tsx", "js", "rs", "json", "yaml", "yml", "toml", "sh", "ipynb", "cfg", "ini"].includes(ext)) return FileCode2;
  return File;
}

// ---------- files: tree ----------

function TreeNode({ projectId, entry, depth, selected, onOpen }: {
  projectId: string; entry: FileEntry; depth: number; selected: string | null; onOpen: (p: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [kids, setKids] = useState<FileEntry[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const toggle = async () => {
    if (!entry.dir) { onOpen(entry.path); return; }
    const next = !open;
    setOpen(next);
    if (next && !kids) {
      try { setKids(await api.listDir(projectId, entry.path)); } catch (e) { setError(errText(e)); setKids([]); }
    }
  };
  const Icon = entry.dir ? (open ? FolderOpen : Folder) : fileIcon(entry.name);
  return (
    <li>
      <button
        type="button"
        onClick={toggle}
        title={entry.dir ? entry.path : `${entry.path} · ${fmtSize(entry.size)}`}
        aria-expanded={entry.dir ? open : undefined}
        className={clsx(
          "flex h-6 w-full items-center gap-1 rounded pr-2 text-left text-[12px] transition-colors",
          selected === entry.path ? "bg-accent/12 text-fg" : "hover:bg-surface-2",
          entry.ignored ? "text-fg-subtle/70" : "text-fg-muted",
        )}
        style={{ paddingLeft: 6 + depth * 12 }}
      >
        {entry.dir ? (open ? <ChevronDown className="size-3 shrink-0" /> : <ChevronRight className="size-3 shrink-0" />) : <span className="w-3 shrink-0" />}
        <Icon className={clsx("size-3.5 shrink-0", entry.dir && !entry.ignored && "text-accent/80")} />
        <span className="min-w-0 flex-1 truncate">{entry.name}</span>
      </button>
      {open && (
        <ul>
          {error && <li className="px-6 py-0.5 text-[11px] text-danger">{error}</li>}
          {!kids && <li className="px-6 py-1"><Skeleton className="h-2.5 w-24" /></li>}
          {kids?.length === 0 && !error && <li className="py-0.5 text-[11px] text-fg-subtle" style={{ paddingLeft: 30 + depth * 12 }}>empty</li>}
          {kids?.map((k) => <TreeNode key={k.path} projectId={projectId} entry={k} depth={depth + 1} selected={selected} onOpen={onOpen} />)}
        </ul>
      )}
    </li>
  );
}

function FileTree({ project, selected, onOpen }: { project: Project; selected: string | null; onOpen: (p: string) => void }) {
  const [root, setRoot] = useState<FileEntry[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [hits, setHits] = useState<FileEntry[] | null>(null);
  const [nonce, setNonce] = useState(0);

  useEffect(() => {
    let alive = true;
    setRoot(null);
    api.listDir(project.id).then((l) => { if (alive) { setRoot(l); setError(null); } }).catch((e) => { if (alive) { setError(errText(e)); setRoot([]); } });
    return () => { alive = false; };
  }, [project.id, nonce]);

  useEffect(() => {
    const q = query.trim();
    if (!q) { setHits(null); return; }
    let alive = true;
    const t = setTimeout(() => {
      api.findFiles(project.id, q).then((h) => { if (alive) setHits(h); }).catch(() => { if (alive) setHits([]); });
    }, 180);
    return () => { alive = false; clearTimeout(t); };
  }, [query, project.id]);

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex items-center gap-1 px-3 pb-2">
        <div className="relative min-w-0 flex-1">
          <Search className="pointer-events-none absolute left-2 top-1/2 size-3.5 -translate-y-1/2 text-fg-subtle" />
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Find a file"
            aria-label="Find a file"
            className="h-7 w-full rounded-md border border-border bg-bg pl-7 pr-2 text-[12px] text-fg outline-none placeholder:text-fg-subtle focus:border-accent/50"
          />
        </div>
        <IconButton label="Reload" onClick={() => setNonce((n) => n + 1)}><RefreshCw className="size-3.5" /></IconButton>
        <IconButton label="Open the folder in Explorer" onClick={() => void openPath(project.path).catch(() => { /* ignore */ })}>
          <ExternalLink className="size-3.5" />
        </IconButton>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto px-1.5 pb-4">
        <ErrorNote error={error} />
        {hits ? (
          hits.length === 0 ? (
            <div className="px-3 py-2 text-[12px] text-fg-subtle">No file matches.</div>
          ) : (
            <ul>
              {hits.map((h) => {
                const Icon = h.dir ? Folder : fileIcon(h.name);
                return (
                  <li key={h.path}>
                    <button
                      type="button"
                      disabled={h.dir}
                      onClick={() => onOpen(h.path)}
                      className="flex h-6 w-full items-center gap-1.5 rounded px-2 text-left text-[12px] text-fg-muted hover:bg-surface-2 disabled:opacity-60"
                    >
                      <Icon className="size-3.5 shrink-0" />
                      <span className="min-w-0 flex-1 truncate" title={h.path}>{h.path}</span>
                    </button>
                  </li>
                );
              })}
            </ul>
          )
        ) : !root ? (
          <div className="space-y-2 px-3 py-2"><Skeleton className="h-2.5 w-32" /><Skeleton className="h-2.5 w-24" /><Skeleton className="h-2.5 w-28" /></div>
        ) : (
          <ul>{root.map((e) => <TreeNode key={e.path} projectId={project.id} entry={e} depth={0} selected={selected} onOpen={onOpen} />)}</ul>
        )}
      </div>
    </div>
  );
}

// ---------- files: viewer ----------

const LANG_BY_EXT: Record<string, string> = {
  py: "python", ts: "typescript", tsx: "typescript", js: "javascript", jsx: "javascript", rs: "rust", json: "json", ipynb: "json",
  yaml: "yaml", yml: "yaml", toml: "ini", ini: "ini", cfg: "ini", sh: "bash", ps1: "powershell", bat: "dos", c: "c", h: "c",
  cpp: "cpp", cu: "cpp", java: "java", go: "go", sql: "sql", html: "xml", xml: "xml", css: "css", r: "r", jl: "julia",
};

const CodeView = memo(function CodeView({ text, ext }: { text: string; ext: string }) {
  const html = useMemo(() => {
    const lang = LANG_BY_EXT[ext];
    if (!lang || text.length > 400_000 || !hljs.getLanguage(lang)) return null;
    try { return hljs.highlight(text, { language: lang, ignoreIllegals: true }).value; } catch { return null; }
  }, [text, ext]);
  const lines = useMemo(() => text.split("\n").length, [text]);
  return (
    <div className="lf-code flex min-w-max font-mono text-[12px] leading-[18px]">
      <pre aria-hidden className="select-none border-r border-border/60 px-2 text-right text-fg-subtle/70">
        {Array.from({ length: lines }, (_, i) => i + 1).join("\n")}
      </pre>
      {html ? (
        <pre className="px-3 text-fg" dangerouslySetInnerHTML={{ __html: html }} />
      ) : (
        <pre className="px-3 text-fg">{text}</pre>
      )}
    </div>
  );
});

/** A small CSV/TSV preview: the first 200 rows, quoted fields handled. */
function CsvView({ text, sep }: { text: string; sep: string }) {
  const rows = useMemo(() => {
    const out: string[][] = [];
    let row: string[] = [], field = "", quoted = false;
    for (let i = 0; i < text.length && out.length < 201; i++) {
      const ch = text[i];
      if (quoted) {
        if (ch === '"' && text[i + 1] === '"') { field += '"'; i++; }
        else if (ch === '"') quoted = false;
        else field += ch;
      } else if (ch === '"') quoted = true;
      else if (ch === sep) { row.push(field); field = ""; }
      else if (ch === "\n") { row.push(field.replace(/\r$/, "")); out.push(row); row = []; field = ""; }
      else field += ch;
    }
    if ((field || row.length) && out.length < 201) { row.push(field); out.push(row); }
    return out;
  }, [text, sep]);
  const [head, ...body] = rows;
  if (!head) return <div className="p-3 text-xs text-fg-subtle">Empty file.</div>;
  return (
    <table className="min-w-full border-collapse text-[11px]">
      <thead className="sticky top-0 bg-surface-2">
        <tr>{head.map((h, i) => <th key={i} className="whitespace-nowrap border-b border-border px-2 py-1 text-left font-semibold text-fg">{h}</th>)}</tr>
      </thead>
      <tbody>
        {body.map((r, i) => (
          <tr key={i} className="odd:bg-surface/60">
            {r.map((c, j) => <td key={j} className="max-w-[240px] truncate whitespace-nowrap border-b border-border/50 px-2 py-0.5 text-fg-muted" title={c}>{c}</td>)}
          </tr>
        ))}
      </tbody>
      {body.length >= 200 && <caption className="caption-bottom py-2 text-[11px] text-fg-subtle">First 200 rows.</caption>}
    </table>
  );
}

function useBlobUrl(preview: FilePreview | null) {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    if (!preview?.data || !preview.mime) { setUrl(null); return; }
    const bin = atob(preview.data);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const u = URL.createObjectURL(new Blob([bytes], { type: preview.mime }));
    setUrl(u);
    return () => URL.revokeObjectURL(u);
  }, [preview]);
  return url;
}

function FileViewer({ project, path, onBack }: { project: Project; path: string; onBack: () => void }) {
  const [preview, setPreview] = useState<FilePreview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [nonce, setNonce] = useState(0);
  const [raw, setRaw] = useState(false);
  const url = useBlobUrl(preview);
  useEffect(() => {
    let alive = true;
    setPreview(null);
    setError(null);
    api.readProjectFile(project.id, path).then((p) => { if (alive) setPreview(p); }).catch((e) => { if (alive) setError(errText(e)); });
    return () => { alive = false; };
  }, [project.id, path, nonce]);
  const ext = path.split(".").pop()?.toLowerCase() ?? "";
  const isMd = ext === "md" || ext === "markdown";
  const isCsv = ext === "csv" || ext === "tsv";
  const full = `${project.path.replace(/[\\/]+$/, "")}\\${path.replace(/\//g, "\\")}`;
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex h-8 shrink-0 items-center gap-1 border-b border-border/70 px-2">
        <IconButton label="Back to files" className="size-6" onClick={onBack}><ArrowLeft className="size-3.5" /></IconButton>
        <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-fg-muted" title={path}>{path}</span>
        {preview && <span className="tabular shrink-0 text-[10px] text-fg-subtle">{fmtSize(preview.size)}</span>}
        {(isMd || isCsv) && preview?.kind === "text" && (
          <button type="button" onClick={() => setRaw((r) => !r)} className="rounded px-1.5 text-[11px] text-fg-subtle hover:bg-surface-2 hover:text-fg">
            {raw ? "Preview" : "Source"}
          </button>
        )}
        <IconButton label="Reload" className="size-6" onClick={() => setNonce((n) => n + 1)}><RefreshCw className="size-3" /></IconButton>
        <IconButton label="Open with the default app" className="size-6" onClick={() => void openPath(full).catch(() => { /* ignore */ })}>
          <ExternalLink className="size-3" />
        </IconButton>
      </div>
      <div className="min-h-0 flex-1 overflow-auto">
        {error && <div className="p-3"><ErrorNote error={error} /></div>}
        {!preview && !error && <div className="space-y-2 p-3"><Skeleton className="h-3 w-3/4" /><Skeleton className="h-3 w-1/2" /></div>}
        {preview?.kind === "text" && (
          isMd && !raw ? <div className="px-4 py-3"><Markdown text={preview.text ?? ""} /></div>
          : isCsv && !raw ? <CsvView text={preview.text ?? ""} sep={ext === "tsv" ? "\t" : ","} />
          : <div className="py-2"><CodeView text={preview.text ?? ""} ext={ext} /></div>
        )}
        {preview?.kind === "image" && url && (
          <div className="flex justify-center p-4"><img src={url} alt={path} className="max-w-full rounded border border-border bg-[repeating-conic-gradient(var(--lf-surface-2)_0%_25%,transparent_0%_50%)] bg-[length:16px_16px]" /></div>
        )}
        {preview?.kind === "pdf" && url && <iframe title={path} src={url} className="h-full w-full border-0 bg-white" />}
        {(preview?.kind === "binary" || preview?.kind === "too_large") && (
          <div className="p-4 text-xs leading-relaxed text-fg-muted">
            {preview.kind === "binary" ? "This is a binary file, so it has no text preview." : `This file is ${fmtSize(preview.size)}, too large to preview here.`}{" "}
            <button type="button" className="text-accent hover:underline" onClick={() => void openPath(full).catch(() => { /* ignore */ })}>Open it with the default app</button>.
          </div>
        )}
      </div>
    </div>
  );
}

function FilesTab({ project }: { project: Project }) {
  const filePath = useApp((s) => s.filePath);
  const openFile = useApp((s) => s.openFile);
  return filePath
    ? <FileViewer project={project} path={filePath} onBack={() => openFile(null)} />
    : <FileTree project={project} selected={filePath} onOpen={openFile} />;
}

// ---------- terminal ----------

function TerminalTab({ project }: { project: Project }) {
  const host = useRef<HTMLDivElement>(null);
  const [error, setError] = useState<string | null>(null);
  const [ended, setEnded] = useState(false);
  const [nonce, setNonce] = useState(0);
  const remote = project.defaultBackend === "kaggle";

  useEffect(() => {
    if (remote || !host.current) return;
    const css = getComputedStyle(document.documentElement);
    const term = new Terminal({
      fontFamily: '"Cascadia Mono", Consolas, monospace',
      fontSize: 12,
      cursorBlink: true,
      theme: {
        background: css.getPropertyValue("--lf-bg").trim() || "#131416",
        foreground: css.getPropertyValue("--lf-fg").trim() || "#e8e9eb",
        cursor: css.getPropertyValue("--lf-accent").trim() || "#7b93ff",
        selectionBackground: "#7b93ff55",
      },
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(host.current);
    try { fit.fit(); } catch { /* not laid out yet */ }
    let id: string | null = null;
    let disposed = false;
    setEnded(false);
    setError(null);
    const unData = events.onTermData((d) => { if (d.id === id) term.write(d.data); });
    const unExit = events.onTermExit((d) => { if (d.id === id) setEnded(true); });
    api.termOpen(project.id, term.cols, term.rows)
      .then((tid) => { if (disposed) void api.termClose(tid); else { id = tid; term.focus(); } })
      .catch((e) => setError(errText(e)));
    const input = term.onData((data) => { if (id) void api.termWrite(id, data).catch(() => setEnded(true)); });
    const ro = new ResizeObserver(() => {
      try { fit.fit(); } catch { return; }
      if (id) void api.termResize(id, term.cols, term.rows).catch(() => { /* closed */ });
    });
    ro.observe(host.current);
    return () => {
      disposed = true;
      ro.disconnect();
      input.dispose();
      unData.then((f) => f());
      unExit.then((f) => f());
      if (id) void api.termClose(id);
      term.dispose();
    };
  }, [project.id, remote, nonce]);

  if (remote) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-2 px-6 text-center">
        <CloudOff className="size-5 text-fg-subtle" />
        <div className="text-xs font-medium text-fg">This project runs on Kaggle</div>
        <p className="text-[11px] leading-relaxed text-fg-muted">
          Kaggle notebooks have no shell to attach to. Runs and their logs are on the Runs page; the agent can still read and edit files here.
        </p>
      </div>
    );
  }
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {error && <div className="p-3"><ErrorNote error={error} /></div>}
      {ended && (
        <div className="flex items-center gap-2 border-b border-border/70 px-3 py-1.5 text-[11px] text-fg-muted">
          <span className="flex-1">The shell has exited.</span>
          <button type="button" className="text-accent hover:underline" onClick={() => setNonce((n) => n + 1)}>Start a new one</button>
        </div>
      )}
      <div ref={host} className="min-h-0 flex-1 bg-bg px-2 py-1" />
    </div>
  );
}

// ---------- panel ----------

export default function RightPanel() {
  const panel = useApp((s) => s.panel);
  const width = useApp((s) => s.panelWidth);
  const setWidth = useApp((s) => s.setPanelWidth);
  const togglePanel = useApp((s) => s.togglePanel);
  const project = useApp((s) => (s.projectOpen ? s.projects.find((p) => p.id === s.projectId) ?? null : null));
  const drag = useRef<{ x: number; w: number } | null>(null);

  const onMove = useCallback((e: PointerEvent) => {
    if (drag.current) setWidth(drag.current.w + (drag.current.x - e.clientX));
  }, [setWidth]);
  const onUp = useCallback(() => {
    drag.current = null;
    document.body.style.cursor = "";
    window.removeEventListener("pointermove", onMove);
    window.removeEventListener("pointerup", onUp);
  }, [onMove]);

  // The shell survives switching tabs and closing the panel; it ends with the project.
  const [termFor, setTermFor] = useState<string | null>(null);
  useEffect(() => { if (panel === "terminal" && project) setTermFor(project.id); }, [panel, project]);
  useEffect(() => { if (termFor && project?.id !== termFor) setTermFor(null); }, [project, termFor]);

  const tab = PANEL_TABS.find((t) => t.id === panel);
  const needsProject = !!tab?.needsProject && !project;
  return (
    <aside
      className={clsx("relative shrink-0 flex-col border-l border-border bg-surface", tab ? "flex" : "hidden")}
      style={{ width }}
      aria-label={tab?.label ?? "Panel"}
    >
      <div
        role="separator"
        aria-orientation="vertical"
        aria-label="Resize the panel"
        className="absolute inset-y-0 -left-1 z-10 w-2 cursor-col-resize hover:bg-accent/20"
        onPointerDown={(e) => {
          drag.current = { x: e.clientX, w: width };
          document.body.style.cursor = "col-resize";
          window.addEventListener("pointermove", onMove);
          window.addEventListener("pointerup", onUp);
        }}
      />
      {tab && (
        <div className="flex h-10 shrink-0 items-center gap-2 px-3">
          <tab.icon className="size-3.5 text-fg-subtle" />
          <h2 className="flex-1 text-[13px] font-semibold text-fg">{tab.label}</h2>
          <IconButton label="Close the panel" className="size-6" onClick={() => togglePanel(tab.id)}><X className="size-3.5" /></IconButton>
        </div>
      )}
      {needsProject && (
        <div className="px-4 py-6 text-center text-xs text-fg-muted">Open a project to see its {tab?.id === "files" ? "files" : "terminal"}.</div>
      )}
      {tab?.id === "files" && project && <FilesTab key={project.id} project={project} />}
      {termFor && project?.id === termFor && (
        <div className={clsx("min-h-0 flex-1 flex-col", tab?.id === "terminal" ? "flex" : "hidden")}>
          <TerminalTab key={project.id} project={project} />
        </div>
      )}
      {tab?.id === "tasks" && <TasksBody />}
    </aside>
  );
}
