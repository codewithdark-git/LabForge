// Why a run failed: what happened, the log line that shows it, the likely cause, what the agent can try
// and what the user can do. Shown under the notice in chat and on the run page.
import { useEffect, useState } from "react";
import { api, type RunFailure } from "../lib/api";
import { cn } from "./ui";

export default function FailureDetails({ runId, className }: { runId: string; className?: string }) {
  const [f, setF] = useState<RunFailure | null>(null);
  useEffect(() => {
    let alive = true;
    setF(null);
    // Without an explanation (the run was deleted, say) the notice above still says that it failed.
    api.runFailure(runId).then((v) => { if (alive) setF(v); }, () => {});
    return () => { alive = false; };
  }, [runId]);
  if (!f) return null;

  const rows: [string, string][] = [
    ["Likely cause", f.cause],
    ["The agent can", f.next],
    ["You can", f.user],
  ];
  return (
    <div className={cn("animate-lf-fade space-y-2", className)}>
      <p className="text-[13px] text-fg">
        {f.title}.
        {f.attempt > 1 && <span className="text-fg-muted"> This is failure {f.attempt} in a row of this kind.</span>}
      </p>
      {f.evidence && (
        <pre className="overflow-x-auto whitespace-pre-wrap break-words rounded-lg bg-surface-2 px-3 py-2 font-mono text-xs leading-relaxed text-fg-muted">{f.evidence}</pre>
      )}
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1 text-xs leading-relaxed">
        {rows.filter(([, v]) => !/^Nothing( yet)?\.$/.test(v)).map(([k, v]) => (
          <div key={k} className="contents">
            <dt className="text-fg-subtle">{k}</dt>
            <dd className="text-fg-muted">{v}</dd>
          </div>
        ))}
      </dl>
    </div>
  );
}
