// The LabForge mark and wordmark, for the sidebar, the startup frame and onboarding.
import { cn } from "./ui";

/** Brand mark: a flask outline with a level line, drawn for LabForge, on an ink tile. */
export function BrandMark({ className }: { className?: string }) {
  return (
    <span aria-hidden className={cn("pointer-events-none flex size-5 shrink-0 items-center justify-center rounded-md bg-fg text-bg", className)}>
      <svg viewBox="0 0 24 24" className="size-3.5" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
        <path d="M9.5 3h5M10 3v5.5L5 18a2 2 0 0 0 1.8 3h10.4A2 2 0 0 0 19 18l-5-9.5V3" />
        <path d="M7.2 14h9.6" />
      </svg>
    </span>
  );
}

/**
 * Mark plus the 13px semibold "LabForge" wordmark. `dragRegion` makes it a window drag handle
 * (sidebar, startup frame). `className` sets the row's layout (height, padding).
 */
export default function Brand({ className, dragRegion }: { className?: string; dragRegion?: boolean }) {
  return (
    <div data-tauri-drag-region={dragRegion || undefined} className={cn("flex select-none items-center gap-2", className)}>
      <BrandMark />
      <span className="pointer-events-none text-[13px] font-semibold text-fg">LabForge</span>
    </div>
  );
}
