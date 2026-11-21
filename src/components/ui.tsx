// Shared UI kit. Pages must use these instead of ad-hoc styling so the app looks consistent.
import clsx from "clsx";
import { Loader2 } from "lucide-react";
import { useEffect, useState } from "react";
import type { ButtonHTMLAttributes, InputHTMLAttributes, ReactNode, SelectHTMLAttributes, TextareaHTMLAttributes } from "react";

export function Button({
  variant = "secondary", size = "md", loading, className, children, disabled, ...rest
}: ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: "primary" | "secondary" | "ghost" | "danger"; size?: "sm" | "md"; loading?: boolean;
}) {
  return (
    <button
      {...rest}
      disabled={disabled || loading}
      className={clsx(
        "inline-flex select-none items-center justify-center gap-1.5 rounded-md font-medium transition-[background-color,border-color,color,opacity] duration-100 focus:outline-none focus-visible:ring-2 focus-visible:ring-accent/45 disabled:opacity-50 disabled:cursor-not-allowed whitespace-nowrap",
        size === "sm" ? "h-7 px-2.5 text-xs" : "h-9 px-3.5 text-sm",
        variant === "primary" && "bg-accent text-accent-fg hover:bg-accent/90 active:bg-accent/80",
        variant === "secondary" && "bg-surface-2 text-fg border border-border hover:bg-surface-3",
        variant === "ghost" && "text-fg-muted hover:text-fg hover:bg-surface-2",
        variant === "danger" && "bg-danger/10 text-danger border border-danger/30 hover:bg-danger/20",
        className,
      )}
    >
      {loading && <Loader2 className="size-3.5 animate-spin" />}
      {children}
    </button>
  );
}

export function Input({ className, ...rest }: InputHTMLAttributes<HTMLInputElement>) {
  return (
    <input
      {...rest}
      className={clsx(
        "h-9 rounded-md border border-border bg-surface px-3 text-sm text-fg placeholder:text-fg-subtle transition-[border-color,box-shadow] duration-100 focus:outline-none focus:border-accent/50 focus:ring-2 focus:ring-accent/25",
        !/(^|\s)w-/.test(className ?? "") && "w-full",
        className,
      )}
    />
  );
}

export function Textarea({ className, ...rest }: TextareaHTMLAttributes<HTMLTextAreaElement>) {
  return (
    <textarea
      {...rest}
      className={clsx(
        "w-full rounded-md border border-border bg-surface px-3 py-2 text-sm text-fg placeholder:text-fg-subtle transition-[border-color,box-shadow] duration-100 focus:outline-none focus:border-accent/50 focus:ring-2 focus:ring-accent/25",
        className,
      )}
    />
  );
}

export function Select({ className, children, ...rest }: SelectHTMLAttributes<HTMLSelectElement>) {
  return (
    <select
      {...rest}
      className={clsx(
        "h-9 rounded-md border border-border bg-surface px-2.5 text-sm text-fg transition-[border-color,box-shadow] duration-100 focus:outline-none focus:border-accent/50 focus:ring-2 focus:ring-accent/25",
        !/(^|\s)w-/.test(className ?? "") && "w-full",
        className,
      )}
    >
      {children}
    </select>
  );
}

export function Field({ label, hint, children, className }: { label: string; hint?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <label className={clsx("block space-y-1.5", className)}>
      <span className="text-xs font-medium text-fg-muted">{label}</span>
      {children}
      {hint && <span className="block text-xs text-fg-subtle">{hint}</span>}
    </label>
  );
}

export function Card({ title, actions, children, className }: { title?: ReactNode; actions?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <section className={clsx("rounded-lg border border-border bg-surface p-4", className)}>
      {(title || actions) && (
        <div className="mb-3 flex items-center justify-between gap-3">
          {title && <h3 className="text-sm font-semibold text-fg">{title}</h3>}
          {actions && <div className="flex items-center gap-2">{actions}</div>}
        </div>
      )}
      {children}
    </section>
  );
}

const TONES = {
  neutral: "bg-surface-2 text-fg-muted border-border",
  good: "bg-good/10 text-good border-good/30",
  warn: "bg-warn/10 text-warn border-warn/30",
  bad: "bg-danger/10 text-danger border-danger/30",
  info: "bg-accent/10 text-accent border-accent/30",
} as const;

export function Badge({ tone = "neutral", children, className }: { tone?: keyof typeof TONES; children: ReactNode; className?: string }) {
  return (
    <span className={clsx("inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium", TONES[tone], className)}>
      {children}
    </span>
  );
}

export function StatusDot({ tone }: { tone: "good" | "warn" | "bad" | "neutral" | "info" }) {
  return (
    <span
      className={clsx(
        "inline-block size-2 rounded-full",
        tone === "good" && "bg-good", tone === "warn" && "bg-warn", tone === "bad" && "bg-danger",
        tone === "neutral" && "bg-fg-subtle", tone === "info" && "bg-accent animate-pulse",
      )}
    />
  );
}

export function ErrorNote({ error }: { error?: string | null }) {
  if (!error) return null;
  return <div className="rounded-md border border-danger/30 bg-danger/10 px-3 py-2 text-xs text-danger whitespace-pre-wrap">{error}</div>;
}

export function Empty({ icon, title, children }: { icon?: ReactNode; title: string; children?: ReactNode }) {
  return (
    <div className="flex flex-col items-center justify-center gap-2 py-16 text-center">
      {icon && <div className="text-fg-subtle">{icon}</div>}
      <div className="text-sm font-medium text-fg">{title}</div>
      {children && <div className="max-w-md text-xs text-fg-muted">{children}</div>}
    </div>
  );
}

export function PageHeader({ title, subtitle, actions }: { title: ReactNode; subtitle?: ReactNode; actions?: ReactNode }) {
  return (
    <header className="flex items-start justify-between gap-4 border-b border-border px-6 py-4">
      <div className="min-w-0">
        <h1 className="truncate text-base font-semibold text-fg">{title}</h1>
        {subtitle && <p className="mt-0.5 truncate text-xs text-fg-muted">{subtitle}</p>}
      </div>
      {actions && <div className="flex shrink-0 items-center gap-2">{actions}</div>}
    </header>
  );
}

export function Tabs<T extends string>({ value, onChange, items }: { value: T; onChange: (v: T) => void; items: { id: T; label: ReactNode }[] }) {
  return (
    <div className="flex gap-1 rounded-md bg-surface-2 p-1">
      {items.map((it) => (
        <button
          key={it.id}
          onClick={() => onChange(it.id)}
          className={clsx(
            "rounded px-3 py-1 text-xs font-medium transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-accent/45",
            value === it.id ? "bg-surface text-fg shadow-sm" : "text-fg-muted hover:text-fg",
          )}
        >
          {it.label}
        </button>
      ))}
    </div>
  );
}

export function Toggle({ checked, onChange, label }: { checked: boolean; onChange: (v: boolean) => void; label?: string }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      onClick={() => onChange(!checked)}
      className={clsx("relative h-5 w-9 shrink-0 rounded-full transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-accent/45", checked ? "bg-accent" : "bg-surface-3")}
    >
      <span className={clsx("absolute top-0.5 size-4 rounded-full bg-white shadow transition-all", checked ? "left-[18px]" : "left-0.5")} />
    </button>
  );
}

export function formatTime(ms?: number | null) {
  if (!ms) return "";
  const d = new Date(ms);
  const now = Date.now();
  if (now - ms < 86_400_000) return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  return d.toLocaleDateString([], { month: "short", day: "numeric" }) + " " + d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

export function formatDuration(start?: number | null, end?: number | null) {
  if (!start) return "";
  const s = Math.max(0, Math.round(((end ?? Date.now()) - start) / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m ${s % 60}s`;
  return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
}

/** Compact elapsed clock: 42s, 3:07, 1:02:09. */
export function formatClock(ms: number) {
  const s = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), r = s % 60;
  if (h) return `${h}:${String(m).padStart(2, "0")}:${String(r).padStart(2, "0")}`;
  if (m) return `${m}:${String(r).padStart(2, "0")}`;
  return `${r}s`;
}

/** Current time, re-rendering every `intervalMs` while `active` (for ticking clocks). */
export function useNow(active = true, intervalMs = 1000) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const t = window.setInterval(() => setNow(Date.now()), intervalMs);
    return () => window.clearInterval(t);
  }, [active, intervalMs]);
  return now;
}

/** Square icon-only button. `label` is required: it is the accessible name and the tooltip. */
export function IconButton({
  label, className, children, active, ...rest
}: ButtonHTMLAttributes<HTMLButtonElement> & { label: string; active?: boolean }) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      {...rest}
      className={clsx(
        "inline-flex size-7 shrink-0 items-center justify-center rounded-md transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-accent/45 disabled:opacity-40",
        active ? "bg-surface-3 text-fg" : "text-fg-muted hover:bg-surface-2 hover:text-fg",
        className,
      )}
    >
      {children}
    </button>
  );
}

/** Hover/focus tooltip. Prefer `title` for plain text; use this when the tip needs formatting. */
export function Tooltip({
  content, children, side = "top", align = "center", className,
}: { content: ReactNode; children: ReactNode; side?: "top" | "bottom"; align?: "center" | "end"; className?: string }) {
  if (content == null || content === "") return <>{children}</>;
  return (
    <span className={clsx("lf-tip", className)} data-side={side} data-align={align}>
      {children}
      <span role="tooltip" className="rounded-md border border-border bg-surface px-2 py-1 text-[11px] leading-snug text-fg shadow-pop">
        {content}
      </span>
    </span>
  );
}

export function Kbd({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <kbd className={clsx("inline-flex h-4 min-w-4 items-center justify-center rounded border border-border bg-surface-2 px-1 font-sans text-[10px] font-medium leading-none text-fg-muted", className)}>
      {children}
    </kbd>
  );
}

export function Skeleton({ className }: { className?: string }) {
  return <div aria-hidden className={clsx("lf-skeleton rounded", className ?? "h-3 w-full")} />;
}

const BAR_TONES = { accent: "bg-accent", good: "bg-good", warn: "bg-warn", bad: "bg-danger", neutral: "bg-fg-subtle" } as const;

/** Horizontal meter. `value` and `max` may be null/NaN: the bar then renders empty and `aria-valuenow` is omitted. */
export function ProgressBar({
  value, max = 100, tone = "accent", className, label,
}: { value?: number | null; max?: number | null; tone?: keyof typeof BAR_TONES; className?: string; label?: string }) {
  const ok = value != null && Number.isFinite(value) && max != null && Number.isFinite(max) && max > 0;
  const pct = ok ? Math.min(100, Math.max(0, (value! / max!) * 100)) : 0;
  return (
    <div
      role="meter"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={ok ? max! : undefined}
      aria-valuenow={ok ? value! : undefined}
      className={clsx("h-1.5 w-full overflow-hidden rounded-full bg-surface-3", className)}
    >
      <div className={clsx("h-full rounded-full transition-[width] duration-500 ease-out", BAR_TONES[tone])} style={{ width: `${pct}%` }} />
    </div>
  );
}

/** Tiny pure-SVG trend line. Values are clamped to [min, max]; nulls break the line. */
export function Sparkline({
  values, min = 0, max = 100, width = 120, height = 24, className, label,
}: { values: (number | null | undefined)[]; min?: number; max?: number; width?: number; height?: number; className?: string; label?: string }) {
  const n = values.length;
  const span = max - min || 1;
  const pts: string[] = [];
  let seg: string[] = [];
  const flush = () => { if (seg.length) pts.push((seg.length === 1 ? seg.concat(seg) : seg).join(" ")); seg = []; };
  values.forEach((v, i) => {
    if (v == null || !Number.isFinite(v)) return flush();
    const x = n <= 1 ? width : (i / (n - 1)) * width;
    const y = height - 1 - ((Math.min(max, Math.max(min, v)) - min) / span) * (height - 2);
    seg.push(`${x.toFixed(1)},${y.toFixed(1)}`);
  });
  flush();
  return (
    <svg
      viewBox={`0 0 ${width} ${height}`}
      width="100%"
      height={height}
      preserveAspectRatio="none"
      role="img"
      aria-label={label ?? "trend"}
      className={clsx("block overflow-visible", className)}
    >
      <line x1="0" x2={width} y1={height - 0.5} y2={height - 0.5} stroke="currentColor" strokeOpacity="0.15" strokeWidth="1" vectorEffect="non-scaling-stroke" />
      {pts.map((p, i) => (
        <polyline key={i} points={p} fill="none" stroke="currentColor" strokeWidth="1.25" strokeLinejoin="round" strokeLinecap="round" vectorEffect="non-scaling-stroke" />
      ))}
    </svg>
  );
}

// ---------- layout + data primitives (v0.3) ----------

/** Small heading above a group of content: title, optional one-line description and actions. */
export function SectionHeader({
  title, description, actions, icon, className,
}: { title: ReactNode; description?: ReactNode; actions?: ReactNode; icon?: ReactNode; className?: string }) {
  return (
    <div className={clsx("mb-3 flex items-end justify-between gap-3", className)}>
      <div className="min-w-0">
        <h2 className="flex items-center gap-1.5 text-[13px] font-semibold text-fg">
          {icon && <span className="text-fg-subtle">{icon}</span>}
          {title}
        </h2>
        {description && <p className="mt-0.5 text-xs text-fg-muted">{description}</p>}
      </div>
      {actions && <div className="flex shrink-0 items-center gap-2">{actions}</div>}
    </div>
  );
}

/** Surface container without a built-in title (use SectionHeader inside or above it). */
export function Panel({ children, className, as: As = "section" }: { children: ReactNode; className?: string; as?: "section" | "div" | "article" }) {
  return <As className={clsx("rounded-xl border border-border bg-surface", className)}>{children}</As>;
}

/** Empty state that always says what to do next; `action` is usually a Button. */
export function EmptyState({
  icon, title, children, action, compact, className,
}: { icon?: ReactNode; title: string; children?: ReactNode; action?: ReactNode; compact?: boolean; className?: string }) {
  return (
    <div className={clsx("flex flex-col items-center justify-center text-center", compact ? "gap-1.5 py-6" : "gap-2.5 py-14", className)}>
      {icon && <div className={clsx("flex items-center justify-center rounded-full bg-surface-2 text-fg-subtle", compact ? "size-8" : "size-11")}>{icon}</div>}
      <div className="text-sm font-medium text-fg">{title}</div>
      {children && <div className="max-w-md text-xs leading-relaxed text-fg-muted">{children}</div>}
      {action && <div className="mt-1.5">{action}</div>}
    </div>
  );
}

/** Labelled value with a unit, for summary rows ("GPU time  4.2 h"). */
export function Stat({ label, value, unit, hint, className }: { label: ReactNode; value: ReactNode; unit?: string; hint?: string; className?: string }) {
  return (
    <div className={clsx("min-w-0", className)} title={hint}>
      <div className="truncate text-[11px] text-fg-subtle">{label}</div>
      <div className="tabular truncate text-sm font-medium text-fg">
        {value}{unit && <span className="ml-0.5 text-xs font-normal text-fg-muted">{unit}</span>}
      </div>
    </div>
  );
}

/** Label + value + bar, with an optional sparkline under it. `pct` is 0..100 or null. */
export function Meter({
  label, value, detail, pct, history, tone, sparkClass = "text-accent", className,
}: {
  label: ReactNode; value: ReactNode; detail?: ReactNode; pct: number | null | undefined;
  history?: (number | null | undefined)[]; tone?: keyof typeof BAR_TONES; sparkClass?: string; className?: string;
}) {
  const auto = pct == null || !Number.isFinite(pct) ? "neutral" : pct >= 90 ? "bad" : pct >= 75 ? "warn" : "accent";
  return (
    <div className={clsx("space-y-1", className)}>
      <div className="flex items-baseline gap-2 text-xs">
        <span className="text-fg-muted">{label}</span>
        <span className="tabular ml-auto font-medium text-fg">{value}</span>
        {detail && <span className="tabular text-[11px] text-fg-subtle">{detail}</span>}
      </div>
      <ProgressBar value={pct ?? null} tone={tone ?? auto} label={typeof label === "string" ? label : undefined} />
      {history && history.length > 1 && <Sparkline values={history} className={clsx("mt-0.5", sparkClass)} height={18} />}
    </div>
  );
}

/** Hours with one decimal ("4.2 h"); minutes under an hour ("25 min"). */
export function formatHours(seconds?: number | null): string {
  if (seconds == null || !Number.isFinite(seconds)) return "n/a";
  if (seconds < 60) return seconds <= 0 ? "0 min" : "< 1 min";
  if (seconds < 3600) return `${Math.round(seconds / 60)} min`;
  return `${(seconds / 3600).toFixed(1)} h`;
}

/** Megabytes as "812 MB" or "3.4 GB". */
export function formatMb(mb?: number | null): string {
  if (mb == null || !Number.isFinite(mb)) return "n/a";
  return mb >= 1024 ? `${(mb / 1024).toFixed(1)} GB` : `${Math.round(mb)} MB`;
}

/** Relative time: "just now", "5 min ago", "3 h ago", "2 d ago", else a date. */
export function timeAgo(ms?: number | null, now = Date.now()): string {
  if (!ms) return "";
  const s = Math.max(0, Math.round((now - ms) / 1000));
  if (s < 45) return "just now";
  if (s < 3600) return `${Math.max(1, Math.round(s / 60))} min ago`;
  if (s < 86_400) return `${Math.round(s / 3600)} h ago`;
  if (s < 7 * 86_400) return `${Math.round(s / 86_400)} d ago`;
  return new Date(ms).toLocaleDateString([], { month: "short", day: "numeric" });
}
