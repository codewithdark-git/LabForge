// Dependency-free SVG metric charts: one small multiple per metric key.
// The scale helpers (niceStep, ticks, downsample, useWidth) are shared with ResourceChart.
// Hover or arrow keys read exact step/value; long series are downsampled (min/max per bucket)
// so extremes survive; an optional EMA smoothing line sits over the faint raw line.
import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent } from "react";
import clsx from "clsx";
import { LineChart } from "lucide-react";
import type { MetricPoint } from "../lib/api";
import { Toggle } from "./ui";

export interface Pt { x: number; y: number }
interface Series {
  key: string;
  /** Finite points, sorted by x, downsampled to at most MAX_POINTS. */
  points: Pt[];
  total: number;
  nonFinite: number;
  last: number | null;
  min: number | null;
  max: number | null;
  usesStep: boolean;
}

const H = 148;
const PAD = { l: 46, r: 10, t: 8, b: 20 };
const MAX_POINTS = 2000;
const SMOOTH_WEIGHT = 0.6;
const SMOOTH_KEY = "lf.metrics.smooth";

export function fmtMetric(v: number): string {
  if (!Number.isFinite(v)) return String(v);
  const a = Math.abs(v);
  if (a === 0) return "0";
  if (a >= 1e6 || a < 1e-3) return v.toExponential(2);
  if (a >= 1000) return v.toLocaleString(undefined, { maximumFractionDigits: 0 });
  if (a >= 100) return v.toFixed(1);
  if (a >= 1) return v.toFixed(3).replace(/\.?0+$/, "");
  return v.toPrecision(3);
}

/** "Nice" tick step (1, 2, 5 × 10^n) for about `count` intervals over [lo, hi]. */
export function niceStep(lo: number, hi: number, count: number) {
  const raw = (hi - lo) / Math.max(1, count);
  if (!(raw > 0) || !Number.isFinite(raw)) return 0;
  const mag = Math.pow(10, Math.floor(Math.log10(raw)));
  const norm = raw / mag;
  return (norm > 5 ? 10 : norm > 2 ? 5 : norm > 1 ? 2 : 1) * mag;
}

export function ticks(lo: number, hi: number, step: number): number[] {
  if (!(step > 0)) return [lo];
  const out: number[] = [];
  for (let v = Math.ceil(lo / step - 1e-9) * step; v <= hi + step * 1e-9; v += step) {
    out.push(Math.abs(v) < step * 1e-9 ? 0 : Number(v.toPrecision(12)));
    if (out.length > 12) break;
  }
  return out;
}

/** Keep the first/last point and the min and max of each bucket, in x order. */
export function downsample(pts: Pt[], max: number): Pt[] {
  if (pts.length <= max) return pts;
  const buckets = Math.max(1, Math.floor((max - 2) / 2));
  const size = (pts.length - 2) / buckets;
  const out: Pt[] = [pts[0]];
  for (let b = 0; b < buckets; b++) {
    const start = 1 + Math.floor(b * size);
    const end = Math.min(pts.length - 1, 1 + Math.floor((b + 1) * size));
    if (end <= start) continue;
    let lo = start, hi = start;
    for (let i = start; i < end; i++) {
      if (pts[i].y < pts[lo].y) lo = i;
      if (pts[i].y > pts[hi].y) hi = i;
    }
    if (lo === hi) out.push(pts[lo]);
    else if (lo < hi) out.push(pts[lo], pts[hi]);
    else out.push(pts[hi], pts[lo]);
  }
  out.push(pts[pts.length - 1]);
  return out;
}

/** Debiased exponential moving average (the TensorBoard smoothing). */
function ema(pts: Pt[], w: number): number[] {
  const out: number[] = [];
  let acc = 0, n = 0;
  for (const p of pts) {
    acc = acc * w + (1 - w) * p.y;
    n++;
    out.push(acc / (1 - Math.pow(w, n)));
  }
  return out;
}

function buildSeries(points: MetricPoint[]): Series[] {
  const by = new Map<string, MetricPoint[]>();
  for (const p of points) {
    if (!p || typeof p.key !== "string" || p.key === "step") continue;
    const arr = by.get(p.key);
    if (arr) arr.push(p); else by.set(p.key, [p]);
  }
  const out: Series[] = [];
  for (const [key, arr] of by) {
    // Use step as x when it is meaningful (finite and not all identical); otherwise the index.
    const usesStep = arr.every((p) => Number.isFinite(p.step)) && new Set(arr.map((p) => p.step)).size > 1;
    const all: Pt[] = arr.map((p, i) => ({ x: usesStep ? p.step : i, y: typeof p.value === "number" ? p.value : NaN }));
    if (usesStep) all.sort((a, b) => a.x - b.x);
    const finite = all.filter((p) => Number.isFinite(p.y));
    let min: number | null = null, max: number | null = null;
    for (const p of finite) {
      if (min == null || p.y < min) min = p.y;
      if (max == null || p.y > max) max = p.y;
    }
    out.push({
      key, total: all.length, nonFinite: all.length - finite.length,
      points: downsample(finite, MAX_POINTS),
      last: finite.length ? finite[finite.length - 1].y : null,
      min, max, usesStep,
    });
  }
  // Stable, readable order: loss-like keys first, then alphabetical.
  return out.sort((a, b) => {
    const la = /loss/i.test(a.key) ? 0 : 1;
    const lb = /loss/i.test(b.key) ? 0 : 1;
    return la - lb || a.key.localeCompare(b.key);
  });
}

export function useWidth<T extends HTMLElement>() {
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

function SmallChart({ s, smooth }: { s: Series; smooth: boolean }) {
  const [ref, width] = useWidth<HTMLDivElement>();
  const [hover, setHover] = useState<number | null>(null);
  const W = Math.max(160, width);
  const pts = s.points;
  const lossLike = /loss|err|perplex|ppl/i.test(s.key);

  const geom = useMemo(() => {
    if (!pts.length) return null;
    let x0 = pts[0].x, x1 = pts[pts.length - 1].x, y0 = s.min ?? 0, y1 = s.max ?? 0;
    if (x0 === x1) { x0 -= 1; x1 += 1; }
    if (y0 === y1) { const d = Math.abs(y0) * 0.1 || 1; y0 -= d; y1 += d; }
    const ystep = niceStep(y0, y1, 4);
    // Snap the y domain out to tick boundaries so gridlines frame the data.
    if (ystep > 0) { y0 = Math.floor(y0 / ystep) * ystep; y1 = Math.ceil(y1 / ystep) * ystep; }
    const iw = W - PAD.l - PAD.r, ih = H - PAD.t - PAD.b;
    const sx = (x: number) => PAD.l + ((x - x0) / (x1 - x0)) * iw;
    const sy = (y: number) => PAD.t + (1 - (y - y0) / (y1 - y0)) * ih;
    const path = (ys: number[]) => ys.map((y, i) => `${i ? "L" : "M"}${sx(pts[i].x).toFixed(1)},${sy(y).toFixed(1)}`).join("");
    const smoothed = pts.length > 2 ? ema(pts, SMOOTH_WEIGHT) : null;
    return {
      sx, sy,
      raw: path(pts.map((p) => p.y)),
      smoothed, smoothPath: smoothed ? path(smoothed) : "",
      xt: ticks(x0, x1, niceStep(x0, x1, Math.max(2, Math.floor(iw / 90)))).filter((t) => (s.usesStep ? true : Number.isInteger(t))),
      yt: ticks(y0, y1, ystep),
    };
  }, [pts, s.min, s.max, s.usesStep, W]);

  const nearest = (px: number) => {
    if (!geom) return null;
    // Points are sorted by x: binary search on screen x.
    let lo = 0, hi = pts.length - 1;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (geom.sx(pts[mid].x) < px) lo = mid; else hi = mid;
    }
    return Math.abs(geom.sx(pts[lo].x) - px) <= Math.abs(geom.sx(pts[hi].x) - px) ? lo : hi;
  };

  const onMove = (e: MouseEvent<SVGSVGElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    if (!rect.width) return;
    setHover(nearest(((e.clientX - rect.left) / rect.width) * W));
  };

  const onKey = (e: KeyboardEvent<SVGSVGElement>) => {
    if (!pts.length) return;
    const step = e.shiftKey ? Math.max(1, Math.round(pts.length / 20)) : 1;
    let next: number | null = null;
    if (e.key === "ArrowRight") next = Math.min(pts.length - 1, (hover ?? -1) + step);
    else if (e.key === "ArrowLeft") next = Math.max(0, (hover ?? pts.length) - step);
    else if (e.key === "Home") next = 0;
    else if (e.key === "End") next = pts.length - 1;
    else if (e.key === "Escape") { setHover(null); return; }
    if (next != null) { e.preventDefault(); setHover(next); }
  };

  const hp = hover != null ? pts[hover] : null;
  const hs = hover != null && smooth && geom?.smoothed ? geom.smoothed[hover] : null;
  const best = lossLike ? s.min : s.max;
  const hx = hp && geom ? geom.sx(hp.x) : 0;

  return (
    <figure className="m-0 min-w-0 rounded-md border border-border bg-surface px-2.5 pb-1.5 pt-2">
      <figcaption className="mb-0.5 flex items-baseline gap-2">
        <span className="min-w-0 flex-1 truncate font-mono text-xs text-fg-muted" title={s.key}>{s.key}</span>
        {best != null && s.points.length > 1 && (
          <span className="tabular shrink-0 text-[11px] text-fg-subtle" title={lossLike ? "Lowest value" : "Highest value"}>
            {lossLike ? "min" : "max"} {fmtMetric(best)}
          </span>
        )}
        <span className="tabular shrink-0 font-mono text-xs font-semibold text-fg" title="Latest value">
          {s.last != null ? fmtMetric(s.last) : "–"}
        </span>
      </figcaption>
      <div ref={ref} className="relative">
        {!geom ? (
          <div className="flex h-[148px] items-center justify-center text-xs text-fg-subtle">
            {s.total ? "All values are NaN or infinite" : "No data"}
          </div>
        ) : width === 0 ? (
          <div style={{ height: H }} />
        ) : (
          <svg
            width={W} height={H} viewBox={`0 0 ${W} ${H}`}
            onMouseMove={onMove} onMouseLeave={() => setHover(null)}
            onKeyDown={onKey} onBlur={() => setHover(null)}
            tabIndex={0}
            className="block select-none rounded focus:outline-none focus-visible:ring-2 focus-visible:ring-accent/40"
            role="img"
            aria-label={`${s.key}: ${s.total} point${s.total === 1 ? "" : "s"}, latest ${s.last != null ? fmtMetric(s.last) : "none"}. Use the arrow keys to read values.`}
          >
            {geom.yt.map((t) => (
              <g key={`y${t}`}>
                <line x1={PAD.l} x2={W - PAD.r} y1={geom.sy(t)} y2={geom.sy(t)} stroke="var(--lf-border)" strokeWidth={1} shapeRendering="crispEdges" />
                <text x={PAD.l - 6} y={geom.sy(t) + 3} textAnchor="end" fontSize={10} fill="var(--lf-fg-subtle)" className="tabular">{fmtMetric(t)}</text>
              </g>
            ))}
            {geom.xt.map((t) => (
              <text key={`x${t}`} x={geom.sx(t)} y={H - 5} textAnchor="middle" fontSize={10} fill="var(--lf-fg-subtle)" className="tabular">{fmtMetric(t)}</text>
            ))}
            <path
              d={geom.raw} fill="none" stroke="var(--lf-accent)"
              strokeOpacity={smooth && geom.smoothed ? 0.28 : 1}
              strokeWidth={1.5} strokeLinejoin="round" strokeLinecap="round"
            />
            {smooth && geom.smoothed && (
              <path d={geom.smoothPath} fill="none" stroke="var(--lf-accent)" strokeWidth={1.75} strokeLinejoin="round" strokeLinecap="round" />
            )}
            {pts.length === 1 && <circle cx={geom.sx(pts[0].x)} cy={geom.sy(pts[0].y)} r={3.5} fill="var(--lf-accent)" />}
            {hp && (
              <g pointerEvents="none">
                <line x1={hx} x2={hx} y1={PAD.t} y2={H - PAD.b} stroke="var(--lf-fg-subtle)" strokeDasharray="2 3" />
                <circle cx={hx} cy={geom.sy(hp.y)} r={3.5} fill="var(--lf-surface)" stroke="var(--lf-accent)" strokeWidth={2} />
              </g>
            )}
          </svg>
        )}
        {hp && geom && width > 0 && (
          <div
            role="status"
            className={clsx(
              "tabular pointer-events-none absolute top-1 rounded-md border border-border bg-surface px-2 py-1 font-mono text-[11px] leading-snug text-fg shadow-pop",
            )}
            style={hx > W / 2 ? { right: W - hx + 8 } : { left: hx + 8 }}
          >
            <div className="text-fg-subtle">{s.usesStep ? "step" : "point"} {fmtMetric(hp.x)}</div>
            <div>{fmtMetric(hp.y)}</div>
            {hs != null && <div className="text-fg-subtle">smoothed {fmtMetric(hs)}</div>}
          </div>
        )}
      </div>
      {(s.nonFinite > 0 || s.total > s.points.length + s.nonFinite) && (
        <div className="mt-0.5 flex gap-3 text-[10px] text-fg-subtle">
          {s.nonFinite > 0 && <span className="text-warn">{s.nonFinite} NaN/Inf value{s.nonFinite > 1 ? "s" : ""} skipped</span>}
          {s.total > s.points.length + s.nonFinite && <span>{s.points.length.toLocaleString()} of {(s.total - s.nonFinite).toLocaleString()} points drawn</span>}
        </div>
      )}
    </figure>
  );
}

function readSmooth() {
  try { return localStorage.getItem(SMOOTH_KEY) === "1"; } catch { return false; }
}

export default function MetricChart({ points }: { points: MetricPoint[] }) {
  const series = useMemo(() => buildSeries(points ?? []), [points]);
  const [smooth, setSmooth] = useState(readSmooth);
  const changeSmooth = (v: boolean) => {
    setSmooth(v);
    try { localStorage.setItem(SMOOTH_KEY, v ? "1" : "0"); } catch { /* per-viewer convenience only */ }
  };

  if (!series.length) {
    return (
      <div className="flex items-start gap-2 rounded-md border border-dashed border-border px-3 py-4 text-xs text-fg-muted">
        <LineChart className="mt-px size-4 shrink-0 text-fg-subtle" />
        <span>
          No metrics yet. Print lines like <code className="font-mono text-fg">{'::lf:: {"step": 10, "loss": 1.23}'}</code> from your script to chart them here.
        </span>
      </div>
    );
  }
  const canSmooth = series.some((s) => s.points.length > 2);
  return (
    <div className="space-y-2">
      {canSmooth && (
        <label className="flex items-center justify-end gap-2 text-xs text-fg-muted">
          Smoothing <Toggle checked={smooth} onChange={changeSmooth} label="Smooth metric lines" />
        </label>
      )}
      <div className="grid gap-2" style={{ gridTemplateColumns: "repeat(auto-fill, minmax(250px, 1fr))" }}>
        {series.map((s) => <SmallChart key={s.key} s={s} smooth={smooth && canSmooth} />)}
      </div>
    </div>
  );
}
