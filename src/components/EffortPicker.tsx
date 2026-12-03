// Effort picker for the composer toolbar: how hard the built-in agent works per turn
// (Low / Medium / High / Extra high / Ultra).
import { useState } from "react";
import clsx from "clsx";
import { ChevronDown, Gauge, Sparkles } from "lucide-react";
import { EFFORT_INFO, type Effort } from "../lib/api";
import { MenuItem, Popover } from "./PermissionPicker";

const ORDER: Effort[] = ["low", "medium", "high", "xhigh", "ultra"];

/** Five small bars, filled up to the level. */
function Meter({ level }: { level: Effort }) {
  const n = ORDER.indexOf(level) + 1;
  return (
    <span className="inline-flex h-3 items-end gap-[2px]" aria-hidden>
      {ORDER.map((_, i) => (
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
  return (ORDER as string[]).includes(e ?? "") ? (e as Effort) : "medium";
}

export default function EffortPicker({
  value, onChange, disabled,
}: { value?: string | null; onChange: (e: Effort) => void; disabled?: boolean }) {
  const effort = normalizeEffort(value);
  const [open, setOpen] = useState(false);
  const ultra = effort === "ultra";
  return (
    <Popover
      open={open}
      onOpenChange={setOpen}
      disabled={disabled}
      triggerLabel={`Effort: ${EFFORT_INFO[effort].label}`}
      triggerTitle={`Effort: ${EFFORT_INFO[effort].label}. ${EFFORT_INFO[effort].hint}`}
      triggerClass={ultra ? "text-accent hover:text-accent" : undefined}
      trigger={
        <>
          {ultra ? <Sparkles className="size-3.5 shrink-0" /> : <Meter level={effort} />}
          <span className="hidden @xl:inline">{EFFORT_INFO[effort].short}</span>
          <ChevronDown className="size-3 shrink-0 opacity-60" />
        </>
      }
      panelClass="w-80"
    >
      <div className="flex items-center gap-1.5 px-2 pb-1 pt-1.5 text-[11px] font-medium text-fg-subtle">
        <Gauge className="size-3" /> How hard the agent works
      </div>
      {ORDER.map((e) => (
        <MenuItem
          key={e}
          selected={e === effort}
          onSelect={() => { onChange(e); setOpen(false); }}
          icon={e === "ultra" ? <Sparkles className="size-3.5 text-accent" /> : <Meter level={e} />}
          label={<span className={clsx(e === "ultra" && "text-accent")}>{EFFORT_INFO[e].label}</span>}
          hint={EFFORT_INFO[e].hint}
        />
      ))}
    </Popover>
  );
}
