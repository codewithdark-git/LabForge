// Effort + AutoResearch for the composer toolbar. One button opens a popover with a horizontal
// slider (Low → Medium → High → XHigh → Ultra) and, to its right, the AutoResearch switch,
// which works at every effort level.
import { useEffect, useState } from "react";
import clsx from "clsx";
import { ChevronDown, FlaskConical, Gauge, Sparkles } from "lucide-react";
import { AUTORESEARCH_HINT, EFFORT_INFO, type Effort } from "../lib/api";
import { Popover } from "./PermissionPicker";
import { Button } from "./ui";

export const EFFORT_ORDER: Effort[] = ["low", "medium", "high", "xhigh", "ultra"];
const TICK: Record<Effort, string> = { low: "Low", medium: "Medium", high: "High", xhigh: "XHigh", ultra: "Ultra" };

/** Five small bars, filled up to the level. */
function Meter({ level }: { level: Effort }) {
  const n = EFFORT_ORDER.indexOf(level) + 1;
  return (
    <span className="inline-flex h-3 items-end gap-[2px]" aria-hidden>
      {EFFORT_ORDER.map((_, i) => (
        <span
          key={i}
          className={clsx("w-[3px] rounded-[1px]", i < n ? (level === "ultra" ? "bg-accent" : "bg-fg-muted") : "bg-border")}
          style={{ height: `${4 + i * 2}px` }}
        />
      ))}
    </span>
  );
}

export function normalizeEffort(e?: string | null): Effort {
  return (EFFORT_ORDER as string[]).includes(e ?? "") ? (e as Effort) : "medium";
}

/** The horizontal effort slider: a native range input (keyboard and screen readers) with labelled stops. */
export function EffortSlider({ value, onChange, disabled }: { value: Effort; onChange: (e: Effort) => void; disabled?: boolean }) {
  const i = EFFORT_ORDER.indexOf(value);
  return (
    <div className="min-w-0 flex-1">
      <input
        type="range"
        min={0}
        max={EFFORT_ORDER.length - 1}
        step={1}
        value={i}
        disabled={disabled}
        onChange={(e) => onChange(EFFORT_ORDER[Number(e.target.value)])}
        aria-label="Effort"
        aria-valuetext={EFFORT_INFO[value].label}
        className="lf-range w-full accent-[var(--lf-accent)]"
      />
      <div className="mt-1 flex justify-between px-0.5 text-[10px]">
        {EFFORT_ORDER.map((e, k) => (
          <button
            key={e}
            type="button"
            disabled={disabled}
            onClick={() => onChange(e)}
            className={clsx("rounded px-0.5 transition-colors", k === i ? "font-semibold text-fg" : "text-fg-subtle hover:text-fg-muted")}
          >
            {TICK[e]}
          </button>
        ))}
      </div>
    </div>
  );
}

/** An on/off switch. */
export function Switch({ on, onChange, label, disabled }: { on: boolean; onChange: (v: boolean) => void; label: string; disabled?: boolean }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={on}
      aria-label={label}
      disabled={disabled}
      onClick={() => onChange(!on)}
      className={clsx(
        "relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors disabled:opacity-50",
        on ? "bg-accent" : "bg-surface-3",
      )}
    >
      <span className={clsx("inline-block size-4 rounded-full bg-white shadow transition-transform", on ? "translate-x-[18px]" : "translate-x-0.5")} />
    </button>
  );
}

function arConfirmed(chatId: string) {
  try { return localStorage.getItem(`lf.yolo.ar.${chatId}`) === "1"; } catch { return false; }
}
function rememberAr(chatId: string) {
  try { localStorage.setItem(`lf.yolo.ar.${chatId}`, "1"); } catch { /* ignore */ }
}

export default function EffortPicker({
  chatId, value, onChange, autoresearch, onAutoresearch, planMode, disabled,
}: {
  chatId: string; value?: string | null; onChange: (e: Effort) => void;
  autoresearch: boolean; onAutoresearch: (on: boolean) => void;
  /** Plan mode ignores AutoResearch; the switch is shown but disabled. */
  planMode?: boolean;
  disabled?: boolean;
}) {
  const effort = normalizeEffort(value);
  const [open, setOpen] = useState(false);
  const [confirming, setConfirming] = useState(false);
  useEffect(() => { if (!open) setConfirming(false); }, [open]);
  const ultra = effort === "ultra";
  const arOn = autoresearch && !planMode;

  const toggleAr = (on: boolean) => {
    if (on && !arConfirmed(chatId)) return setConfirming(true);
    onAutoresearch(on);
  };

  return (
    <Popover
      open={open}
      onOpenChange={setOpen}
      disabled={disabled}
      triggerLabel={`Effort: ${EFFORT_INFO[effort].label}${arOn ? ", AutoResearch on" : ""}`}
      triggerTitle={`Effort: ${EFFORT_INFO[effort].label}. ${EFFORT_INFO[effort].hint}${arOn ? " AutoResearch is on." : ""}`}
      triggerClass={ultra || arOn ? "text-accent hover:text-accent" : undefined}
      trigger={
        <>
          {ultra ? <Sparkles className="size-3.5 shrink-0" /> : <Meter level={effort} />}
          <span className="hidden @xl:inline">{EFFORT_INFO[effort].short}</span>
          {arOn && (
            <span className="inline-flex items-center gap-0.5 rounded bg-accent/15 px-1 text-[10px] font-semibold text-accent">
              <FlaskConical className="size-3" /> <span className="hidden @xl:inline">AutoResearch</span>
            </span>
          )}
          <ChevronDown className="size-3 shrink-0 opacity-60" />
        </>
      }
      panelClass="w-[440px]"
    >
      {confirming ? (
        <div className="space-y-2.5 p-2">
          <div className="flex items-start gap-2">
            <FlaskConical className="mt-px size-4 shrink-0 text-accent" />
            <div className="text-xs leading-relaxed text-fg">
              <div className="font-medium">Turn on AutoResearch in this chat?</div>
              <div className="mt-1 text-fg-muted">
                The agent works on its own toward the project's research goal: it proposes an idea, edits the code, launches a run,
                keeps or discards it by the goal metric, and repeats, up to the experiment budget on the Research page. With Auto
                permissions, edits inside the project and runs of a project script (like <code>python train.py</code>) go ahead
                without asking; in a local project those runs execute code the agent wrote on this PC. Shell commands and other run
                commands still ask. Kaggle GPUs are used only if you allowed them there.
              </div>
            </div>
          </div>
          <div className="flex justify-end gap-1.5">
            <Button size="sm" variant="ghost" onClick={() => setConfirming(false)}>Cancel</Button>
            <Button size="sm" variant="primary" onClick={() => { rememberAr(chatId); onAutoresearch(true); setConfirming(false); }}>
              <FlaskConical className="size-3.5" /> Turn on AutoResearch
            </Button>
          </div>
        </div>
      ) : (
        <div className="p-2">
          <div className="flex items-start gap-4">
            <div className="min-w-0 flex-1">
              <div className="mb-2 flex items-center gap-1.5 text-[11px] font-medium text-fg-subtle">
                <Gauge className="size-3" /> Effort
              </div>
              <EffortSlider value={effort} onChange={onChange} disabled={disabled} />
            </div>
            <div className="w-px self-stretch bg-border" />
            <div className="flex w-[104px] shrink-0 flex-col items-start gap-2">
              <div className="flex items-center gap-1.5 text-[11px] font-medium text-fg-subtle">
                <FlaskConical className="size-3" /> AutoResearch
              </div>
              <div className="flex items-center gap-2">
                <Switch on={arOn} onChange={toggleAr} label="AutoResearch" disabled={disabled || planMode} />
                <span className={clsx("text-[11px]", arOn ? "font-medium text-accent" : "text-fg-subtle")}>{arOn ? "On" : "Off"}</span>
              </div>
            </div>
          </div>
          <p className="mt-3 text-[11px] leading-snug text-fg-muted">
            <span className="font-medium text-fg">{EFFORT_INFO[effort].label}:</span> {EFFORT_INFO[effort].hint}
          </p>
          <p className="mt-1.5 text-[11px] leading-snug text-fg-subtle">
            {planMode ? "AutoResearch is paused in Plan mode." : AUTORESEARCH_HINT}
          </p>
        </div>
      )}
    </Popover>
  );
}
