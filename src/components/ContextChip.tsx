// "Context" in the composer toolbar: what the agent is told about the project folder at the start of
// every turn (the project map: tree, README, key configs, PDFs).
import { useState } from "react";
import { FolderTree, RefreshCw } from "lucide-react";
import { api, errText, type ContextMap } from "../lib/api";
import { Popover } from "./PermissionPicker";
import { ErrorNote, IconButton, Skeleton, Tooltip, cn } from "./ui";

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
    <Tooltip suppress={open} className="min-w-0" content="Project context">
    <Popover
      open={open}
      onOpenChange={onOpen}
      triggerLabel="Project context"
      trigger={<><FolderTree className="size-3.5 shrink-0" /><span className="hidden @2xl:inline">Context</span></>}
      panelClass="w-[460px]"
    >
      <div className="p-2">
        <div className="flex items-start gap-2">
          <div className="min-w-0 flex-1">
            <div className="text-[13px] font-medium leading-5 text-fg">Project context</div>
            <div className="text-xs leading-snug text-fg-subtle">Sent to the agent at the start of every turn</div>
          </div>
          <IconButton label="Refresh" tipAlign="end" onClick={() => void load()} disabled={loading} aria-busy={loading} className="disabled:opacity-100">
            <RefreshCw className={cn("size-4", loading && "animate-spin")} />
          </IconButton>
        </div>
        {error && <div className="mt-2"><ErrorNote error={error} /></div>}
        {!map && loading && (
          <div className="mt-3 space-y-2" role="status" aria-label="Reading the project folder">
            <Skeleton className="h-3 w-2/5" />
            <Skeleton className="h-28 w-full rounded-lg" />
          </div>
        )}
        {map && (
          <>
            <div className="tabular mt-2.5 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-xs text-fg-muted">
              {facts.map((f, i) => (
                <span key={f} className="inline-flex items-center gap-1.5">
                  {i > 0 && <span className="text-fg-subtle" aria-hidden>·</span>}
                  <span className={/\.(json|toml|ya?ml|cfg|txt|md)$/i.test(f) ? "font-mono" : undefined}>{f}</span>
                </span>
              ))}
              {map.truncated && <span className="text-fg-subtle">· shortened</span>}
            </div>
            <pre className={cn("mt-2 max-h-80 overflow-auto whitespace-pre-wrap rounded-lg bg-chrome px-3 py-2.5 font-mono text-[11px] leading-relaxed text-fg-muted transition-opacity duration-150", loading && "opacity-60")}>
              {map.text.trim()}
            </pre>
            <p className="mt-2 text-xs leading-snug text-fg-subtle">
              Data and output folders are counted, not expanded. PDFs are listed with their first lines.
            </p>
          </>
        )}
      </div>
    </Popover>
    </Tooltip>
  );
}
