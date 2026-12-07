// "Context" in the composer toolbar: what the agent is told about the project folder at the start of
// every turn (the project map: tree, README, key configs, PDFs).
import { useState } from "react";
import { FileText, FolderTree, Loader2, RefreshCw } from "lucide-react";
import { api, errText, type ContextMap } from "../lib/api";
import { Popover } from "./PermissionPicker";

export default function ContextChip({ projectId }: { projectId: string }) {
  const [open, setOpen] = useState(false);
  const [map, setMap] = useState<ContextMap | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = async () => {
    setLoading(true);
    setError(null);
    try { setMap(await api.projectContext(projectId)); }
    catch (e) { setError(errText(e)); }
    finally { setLoading(false); }
  };
  const onOpen = (o: boolean) => { setOpen(o); if (o) void load(); };

  const facts = map ? [
    `${map.files} file${map.files === 1 ? "" : "s"}`,
    map.readme,
    ...map.configs,
    map.pdfs.length ? `${map.pdfs.length} PDF${map.pdfs.length === 1 ? "" : "s"}` : null,
  ].filter(Boolean) as string[] : [];

  return (
    <Popover
      open={open}
      onOpenChange={onOpen}
      triggerLabel="Project context"
      triggerTitle="What the agent is told about this project folder at the start of each turn"
      trigger={<><FolderTree className="size-3.5 shrink-0" /><span className="hidden @2xl:inline">Context</span></>}
      panelClass="w-[460px]"
    >
      <div className="p-2">
        <div className="mb-2 flex items-center gap-2">
          <div className="text-xs font-medium text-fg">Project context</div>
          <div className="flex-1" />
          <button
            type="button"
            onClick={() => void load()}
            disabled={loading}
            aria-label="Rebuild the project map"
            title="Rebuild"
            className="rounded p-1 text-fg-subtle hover:bg-surface-2 hover:text-fg disabled:opacity-50"
          >
            {loading ? <Loader2 className="size-3.5 animate-spin" /> : <RefreshCw className="size-3.5" />}
          </button>
        </div>
        <p className="mb-2 text-[11px] leading-snug text-fg-muted">
          At the start of every turn the agent gets this map of the project folder, so it knows the layout without listing
          files first. Data and output folders are counted, not expanded; PDFs are listed with their first lines.
        </p>
        {error && <div className="rounded-md bg-danger/10 px-2 py-1.5 text-[11px] text-danger">{error}</div>}
        {!map && loading && <div className="py-6 text-center text-xs text-fg-subtle">Reading the project folder…</div>}
        {map && (
          <>
            <div className="mb-2 flex flex-wrap gap-1">
              {facts.map((f) => (
                <span key={f} className="inline-flex items-center gap-1 rounded bg-surface-2 px-1.5 py-0.5 text-[10.5px] text-fg-muted">
                  {/\.pdf|PDF/.test(f) ? <FileText className="size-3" /> : null}{f}
                </span>
              ))}
              {map.truncated && <span className="rounded bg-surface-2 px-1.5 py-0.5 text-[10.5px] text-fg-subtle">shortened</span>}
            </div>
            <pre className="max-h-80 overflow-auto whitespace-pre-wrap rounded-md border border-border bg-bg p-2 font-mono text-[10.5px] leading-relaxed text-fg-muted">
              {map.text.trim()}
            </pre>
          </>
        )}
      </div>
    </Popover>
  );
}
