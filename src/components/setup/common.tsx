// Small helpers shared by the setup panels (onboarding wizard + Settings).
import { useEffect, useRef, useState, type ReactNode } from "react";
import clsx from "clsx";
import { Check, CircleCheck, CircleX, Copy, ExternalLink, Loader2, TriangleAlert } from "lucide-react";
import { openUrl } from "@tauri-apps/plugin-opener";
import { api, PROVIDER_PRESETS, type AgentInfo, type Provider, type SystemReport } from "../../lib/api";

// ---------- external links ----------

export async function openExternal(url: string) {
  try {
    await openUrl(url);
  } catch {
    // Outside Tauri (e.g. plain vite preview) fall back to the browser.
    window.open(url, "_blank", "noopener,noreferrer");
  }
}

export function ExtLink({ href, children, className }: { href: string; children: ReactNode; className?: string }) {
  return (
    <button
      type="button"
      onClick={() => void openExternal(href)}
      title={href}
      className={clsx(
        "inline-flex items-center gap-1 rounded text-accent underline-offset-2 hover:underline focus:outline-none focus-visible:ring-2 focus-visible:ring-accent/40",
        className,
      )}
    >
      {children}
      <ExternalLink className="size-3 shrink-0" />
    </button>
  );
}

// ---------- copy ----------

export function CopyButton({ text, label = "Copy" }: { text: string; label?: string }) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  return (
    <button
      type="button"
      aria-label={copied ? "Copied" : label}
      title={copied ? "Copied" : label}
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(text);
          setCopied(true);
          window.clearTimeout(timer.current);
          timer.current = window.setTimeout(() => setCopied(false), 1500);
        } catch {
          /* clipboard unavailable: nothing useful to show */
        }
      }}
      className="inline-flex size-7 shrink-0 items-center justify-center rounded-md text-fg-muted hover:bg-surface-3 hover:text-fg focus:outline-none focus-visible:ring-2 focus-visible:ring-accent/40"
    >
      {copied ? <Check className="size-3.5 text-good" /> : <Copy className="size-3.5" />}
    </button>
  );
}

/** A monospace command with a copy button. */
export function CommandLine({ cmd }: { cmd: string }) {
  return (
    <div className="flex items-center gap-1 rounded-md border border-border bg-surface-2 py-0.5 pl-2.5 pr-0.5">
      <code className="min-w-0 flex-1 truncate font-mono text-xs text-fg" title={cmd}>{cmd}</code>
      <CopyButton text={cmd} label="Copy command" />
    </div>
  );
}

// ---------- status rows ----------

export type CheckState = "ok" | "warn" | "bad" | "loading";

export function StatusIcon({ state, className }: { state: CheckState; className?: string }) {
  const cls = clsx("size-4 shrink-0", className);
  if (state === "ok") return <CircleCheck className={clsx(cls, "text-good")} aria-label="OK" />;
  if (state === "warn") return <TriangleAlert className={clsx(cls, "text-warn")} aria-label="Warning" />;
  if (state === "bad") return <CircleX className={clsx(cls, "text-danger")} aria-label="Missing" />;
  return <Loader2 className={clsx(cls, "animate-spin text-fg-subtle")} aria-label="Checking" />;
}

export function CheckRow({
  state, title, value, children, aside,
}: { state: CheckState; title: string; value?: ReactNode; children?: ReactNode; aside?: ReactNode }) {
  return (
    <div className="flex items-start gap-3 px-4 py-3">
      <StatusIcon state={state} className="mt-0.5" />
      <div className="min-w-0 flex-1 space-y-1">
        <div className="flex flex-wrap items-baseline gap-x-2">
          <span className="text-sm font-medium text-fg">{title}</span>
          {value && <span className="min-w-0 truncate text-xs text-fg-muted">{value}</span>}
        </div>
        {children && <div className="space-y-1.5 text-xs text-fg-muted">{children}</div>}
      </div>
      {aside && <div className="shrink-0">{aside}</div>}
    </div>
  );
}

export function Section({ title, description, children, actions }: { title: string; description?: ReactNode; children: ReactNode; actions?: ReactNode }) {
  return (
    <section className="space-y-3">
      <div className="flex items-end justify-between gap-3">
        <div className="min-w-0">
          <h2 className="text-sm font-semibold text-fg">{title}</h2>
          {description && <p className="mt-0.5 text-xs text-fg-muted">{description}</p>}
        </div>
        {actions && <div className="flex shrink-0 items-center gap-2">{actions}</div>}
      </div>
      {children}
    </section>
  );
}

export function Note({ children, tone = "neutral" }: { children: ReactNode; tone?: "neutral" | "warn" | "info" }) {
  return (
    <div
      className={clsx(
        "rounded-md border px-3 py-2 text-xs",
        tone === "neutral" && "border-border bg-surface-2 text-fg-muted",
        tone === "warn" && "border-warn/30 bg-warn/10 text-fg",
        tone === "info" && "border-accent/30 bg-accent/5 text-fg-muted",
      )}
    >
      {children}
    </div>
  );
}

// ---------- short-lived caches (system checks spawn processes; don't run them twice per screen) ----------

function cached<T>(ttlMs: number, load: () => Promise<T>) {
  let entry: { at: number; p: Promise<T> } | null = null;
  return {
    get(force = false): Promise<T> {
      if (!force && entry && Date.now() - entry.at < ttlMs) return entry.p;
      const p = load();
      entry = { at: Date.now(), p };
      p.catch(() => { if (entry?.p === p) entry = null; });
      return p;
    },
    set(value: T) { entry = { at: Date.now(), p: Promise.resolve(value) }; },
    clear() { entry = null; },
  };
}

export const systemReportCache = cached<SystemReport>(60_000, () => api.systemCheck());
export const agentsCache = cached<AgentInfo[]>(30_000, () => api.detectAgents());

// ---------- readiness helpers ----------

export function gpuSummary(r: SystemReport): { state: CheckState; text: string } {
  const cuda = r.gpus.filter((g) => g.cuda);
  if (cuda.length) {
    const torchOk = r.python.found && r.python.torch && r.python.torchCuda;
    return {
      state: torchOk ? "ok" : "warn",
      text: torchOk
        ? `${cuda.map((g) => g.name).join(", ")} ready for local runs`
        : `${cuda[0].name} found; PyTorch with CUDA is ${r.python.torch ? "not CUDA-enabled" : "not installed"}`,
    };
  }
  if (r.gpus.length) return { state: "warn", text: `${r.gpus[0].name} (no CUDA): local runs use the CPU` };
  return { state: "warn", text: "No GPU detected: local runs use the CPU" };
}

export function providerUsable(p: Provider) {
  return p.enabled && (p.hasKey || !PROVIDER_PRESETS[p.preset]?.needsKey);
}

export function agentUsable(a: AgentInfo) {
  return a.installed && a.enabled;
}

export function formatMb(mb?: number | null) {
  if (!mb) return null;
  return mb >= 1024 ? `${(mb / 1024).toFixed(mb % 1024 === 0 ? 0 : 1)} GB` : `${mb} MB`;
}
