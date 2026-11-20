// Dependency-free SVG metric charts: one small multiple per metric key.
import { useEffect, useMemo, useRef, useState, type MouseEvent } from "react";
import { LineChart } from "lucide-react";
import type { MetricPoint } from "../lib/api";

interface Pt { x: number; y: number }
interface Series { key: string; points: Pt[]; last: number | null; usesStep: boolean }

const H = 150;
const PAD = { l: 44, r: 12, t: 10, b: 22 };

function fmt(v: number): string {
  if (!Number.isFinite(v)) return String(v);
  const a = Math.abs(v);
  if (a === 0) return "0";
  if (a >= 1e6 || a < 1e-3) return v.toExponential(2);
  if (a >= 1000) return v.toLocaleString(undefined, { maximumFractionDigits: 0 });
  if (a >= 100) return v.toFixed(1);
  if (a >= 1) return v.toFixed(3).replace(/\.?0+$/, "");
  return v.toPrecision(3);
}

/** "Nice" ticks between lo and hi. */
function ticks(lo: number, hi: number, count: number): number[] {
  if (!Number.isFinite(lo) || !Number.isFinite(hi)) return [];
  if (lo === hi) return [lo];
  const span = hi - lo;
  const raw = span / Math.max(1, count);
  const mag = Math.pow(10, Math.floor(Math.log10(raw)));
  const norm = raw / mag;
  const step = (norm >= 5 ? 10 : norm >= 2 ? 5 : norm >= 1 ? 2 : 1) * mag;
  const out: number[] = [];
  for (let v = Math.ceil(lo / step) * step; v <= hi + step * 1e-9; v += step) {
    out.push(Math.abs(v) < step * 1e-9 ? 0 : v);
    if (out.length > 20) break;
  }
  return out;
}

function buildSeries(points: MetricPoint[]): Series[] {
  const by = new Map<string, MetricPoint[]>();
  for (const p of points) {
    if (!p || typeof p.key !== "string") continue;
    const arr = by.get(p.key);
    if (arr) arr.push(p); else by.set(p.key, [p]);
  }
  const out: Series[] = [];
  for (const [key, arr] of by) {
    // Use step as x when it is meaningful (finite and not all identical); otherwise the index.
    const steps = arr.map((p) => p.step);
    const usesStep = steps.every((s) => Number.isFinite(s)) && new Set(steps).size > 1;
    const pts: Pt[] = arr.map((p, i) => ({ x: usesStep ? p.step : i, y: p.value }));
    if (usesStep) pts.sort((a, b) => a.x - b.x);
    let last: number | null = null;
    for (let i = pts.length - 1; i >= 0; i--) if (Number.isFinite(pts[i].y)) { last = pts[i].y; break; }
    out.push({ key, points: pts, last, usesStep });
  }
  // Stable, readable order: loss-like keys first, then alphabetical.
  return out.sort((a, b) => {
    const la = /loss/i.test(a.key) ? 0 : 1;
    const lb = /loss/i.test(b.key) ? 0 : 1;
    return la - lb || a.key.localeCompare(b.key);
  });
}

function useWidth<T extends HTMLElement>() {
  const ref = useRef<T>(null);
  const [w, setW] = useState(0);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const ro = new ResizeObserver((e) => setW(Math.floor(e[0].contentRect.width)));
    ro.observe(el);
    setW(Math.floor(el.getBoundingClientRect().width));
    return () => ro.disconnect();
  }, []);
  return [ref, w] as const;
}

function SmallChart({ s }: { s: Series }) {
  const [ref, width] = useWidth<HTMLDivElement>();
  const [hover, setHover] = useState<number | null>(null);
  const W = Math.max(160, width);
  const finite = s.points.filter((p) => Number.isFinite(p.y));
  const nonFinite = s.points.length - finite.length;

  const geom = useMemo(() => {
    if (!finite.length) return null;
    let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
    for (const p of finite) {
      if (p.x < x0) x0 = p.x; if (p.x > x1) x1 = p.x;
      if (p.y < y0) y0 = p.y; if (p.y > y1) y1 = p.y;
    }
    if (x0 === x1) { x0 -= 1; x1 += 1; }
    if (y0 === y1) { const d = Math.abs(y0) * 0.05 || 1; y0 -= d; y1 += d; }
    else { const d = (y1 - y0) * 0.06; y0 -= d; y1 += d; }
    const iw = W - PAD.l - PAD.r, ih = H - PAD.t - PAD.b;
    const sx = (x: number) => PAD.l + ((x - x0) / (x1 - x0)) * iw;
    const sy = (y: number) => PAD.t + (1 - (y - y0) / (y1 - y0)) * ih;
    // Break the line at NaN/Inf values.
    let d = "", pen = false;
    for (const p of s.points) {
      if (!Number.isFinite(p.y)) { pen = false; continue; }
      d += `${pen ? "L" : "M"}${sx(p.x).toFixed(1)},${sy(p.y).toFixed(1)}`;
      pen = true;
    }
    return { x0, x1, y0, y1, sx, sy, d, xt: ticks(x0, x1, Math.max(2, Math.floor(iw / 80))), yt: ticks(y0, y1, 4) };
  }, [s, W]);

  const onMove = (e: MouseEvent<SVGSVGElement>) => {
    if (!geom || !finite.length) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const px = ((e.clientX - rect.left) / rect.width) * W;
    let best = 0, bd = Infinity;
    finite.forEach((p, i) => { const dd = Math.abs(geom.sx(p.x) - px); if (dd < bd) { bd = dd; best = i; } });
    setHover(best);
  };

  const hp = hover != null ? finite[hover] : null;

  return (
    <div className="rounded-md border border-border bg-surface p-2.5">
      <div className="mb-1 flex items-baseline justify-between gap-2">
        <span className="truncate font-mono text-xs text-fg-muted" title={s.key}>{s.key}</span>
        <span className="shrink-0 font-mono text-xs font-semibold text-fg">
          {s.last != null ? fmt(s.last) : "–"}
        </span>
      </div>
      <div ref={ref} className="relative">
        {!geom ? (
          <div className="flex h-[150px] items-center justify-center text-xs text-fg-subtle">
            {s.points.length ? "All values are NaN or infinite" : "No data"}
          </div>
        ) : (
          <svg
            width="100%" height={H} viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none"
            onMouseMove={onMove} onMouseLeave={() => setHover(null)} className="block select-none"
            role="img" aria-label={`Chart of ${s.key}`}
          >
            {geom.yt.map((t) => (
              <g key={`y${t}`}>
                <line x1={PAD.l} x2={W - PAD.r} y1={geom.sy(t)} y2={geom.sy(t)} stroke="var(--lf-border)" strokeWidth={1} />
                <text x={PAD.l - 6} y={geom.sy(t) + 3} textAnchor="end" fontSize={10} fill="var(--lf-fg-subtle)">{fmt(t)}</text>
              </g>
            ))}
            {geom.xt.map((t) => (
              <text key={`x${t}`} x={geom.sx(t)} y={H - 6} textAnchor="middle" fontSize={10} fill="var(--lf-fg-subtle)">{fmt(t)}</text>
            ))}
            <path d={geom.d} fill="none" stroke="var(--lf-accent)" strokeWidth={1.6} strokeLinejoin="round" strokeLinecap="round" vectorEffect="non-scaling-stroke" />
            {finite.length === 1 && <circle cx={geom.sx(finite[0].x)} cy={geom.sy(finite[0].y)} r={3} fill="var(--lf-accent)" />}
            {hp && (
              <g pointerEvents="none">
                <line x1={geom.sx(hp.x)} x2={geom.sx(hp.x)} y1={PAD.t} y2={H - PAD.b} stroke="var(--lf-fg-subtle)" strokeDasharray="3 3" />
                <circle cx={geom.sx(hp.x)} cy={geom.sy(hp.y)} r={3.5} fill="var(--lf-surface)" stroke="var(--lf-accent)" strokeWidth={2} />
              </g>
            )}
          </svg>
        )}
        {hp && geom && (
          <div
            className="pointer-events-none absolute top-1 rounded border border-border bg-surface-2 px-2 py-1 font-mono text-[11px] text-fg shadow-sm"
            style={geom.sx(hp.x) > W / 2 ? { right: `${((W - geom.sx(hp.x)) / W) * 100 + 2}%` } : { left: `${(geom.sx(hp.x) / W) * 100 + 2}%` }}
          >
            <div className="text-fg-subtle">{s.usesStep ? "step" : "#"} {fmt(hp.x)}</div>
            <div>{fmt(hp.y)}</div>
          </div>
        )}
      </div>
      {nonFinite > 0 && <div className="mt-1 text-[10px] text-warn">{nonFinite} NaN/Inf value{nonFinite > 1 ? "s" : ""} skipped</div>}
    </div>
  );
}

export default function MetricChart({ points }: { points: MetricPoint[] }) {
  const series = useMemo(() => buildSeries(points ?? []), [points]);
  if (!series.length) {
    return (
      <div className="flex items-center gap-2 rounded-md border border-dashed border-border px-3 py-4 text-xs text-fg-muted">
        <LineChart className="size-4 text-fg-subtle" />
        <span>
          No metrics yet. Print lines like <code className="font-mono text-fg">{'::lf:: {"step": 10, "loss": 1.23}'}</code> from your script to chart them here.
        </span>
      </div>
    );
  }
  return (
    <div className="grid gap-2.5" style={{ gridTemplateColumns: "repeat(auto-fill, minmax(260px, 1fr))" }}>
      {series.map((s) => <SmallChart key={s.key} s={s} />)}
    </div>
  );
}
