// The Labmoss mark and wordmark, for the title bar.
import { cn } from "./ui";

const STALKS = [{ x: 74, y: 114 }, { x: 128, y: 84 }, { x: 182, y: 54 }];

/** Brand mark: a cushion of moss whose three stalks rise like the points of a chart. The colours are
 *  the brand's own and do not follow the theme. The same drawing is public/logo.svg and the app icon. */
export function BrandMark({ className }: { className?: string }) {
  return (
    <svg aria-hidden viewBox="0 0 256 256" className={cn("pointer-events-none size-5 shrink-0", className)}>
      <rect width="256" height="256" rx="58" fill="#2f5237" />
      <g fill="#e9f0d8">
        <path d="M34 206a94 60 0 0 1 188 0z" />
        {STALKS.map((s) => <circle key={s.x} cx={s.x} cy={s.y} r="20" />)}
      </g>
      <path stroke="#e9f0d8" strokeWidth="15" d={STALKS.map((s) => `M${s.x} 190V${s.y}`).join("")} />
    </svg>
  );
}

/** Mark plus the 13px semibold wordmark. `className` sets the row's layout (height, padding). */
export default function Brand({ className }: { className?: string }) {
  return (
    <div className={cn("flex select-none items-center gap-2", className)}>
      <BrandMark />
      <span className="pointer-events-none text-[13px] font-semibold text-fg">Labmoss</span>
    </div>
  );
}
