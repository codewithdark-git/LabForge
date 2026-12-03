// Research memory for the current project: the goal that drives AutoResearch, every archived
// experiment with its metric (keep or discard is decided by the metric), a progress plot of
// best-so-far over time, and the lessons that are shown to every future agent chat.
import { useCallback, useEffect, useId, useMemo, useRef, useState, type FormEvent, type KeyboardEvent, type MouseEvent, type ReactNode } from "react";
import clsx from "clsx";
import {
  Check, ChevronDown, ChevronRight, Crown, FlaskConical, GitBranch, Lightbulb, Plus, RefreshCw, Target, Trash2,
} from "lucide-react";
import {
  api, errText, events,
  type Experiment, type Lesson, type Project, type ResearchGoal, type ResearchOverview,
} from "../lib/api";
import { useApp } from "../lib/store";
import {
  Badge, Button, EmptyState, ErrorNote, Field, Input, PageHeader, Panel, SectionHeader, Skeleton, Stat, Textarea, Toggle, timeAgo,
} from "../components/ui";
import { fmtMetric, niceStep, ticks, useWidth } from "../components/MetricChart";

type Direction = ResearchGoal["direction"];
type Status = Experiment["status"];

const STATUS: Record<Status, { label: string; tone: "good" | "neutral" | "bad" | "info" }> = {
  keep: { label: "Kept", tone: "good" },
  discard: { label: "Discarded", tone: "neutral" },
  crash: { label: "Crashed", tone: "bad" },
  baseline: { label: "Baseline", tone: "info" },
};

const REFRESH_DEBOUNCE_MS = 1200;
const shortId = (id?: string | null) => (id ? id.slice(0, 8) : "");
const isNum = (v: number | null | undefined): v is number => typeof v === "number" && Number.isFinite(v);
const better = (a: number, b: number, dir: Direction) => (dir === "min" ? a < b : a > b);

// ---------- page ----------

export default function ResearchPage() {
  const project = useApp((s) => s.projects.find((p) => p.id === s.projectId) ?? null);
  if (!project) {
    return (
      <div className="flex min-h-0 flex-1 flex-col">
        <PageHeader title="Research" subtitle="Goal, experiments and lessons for a project" />
        <EmptyState icon={<FlaskConical className="size-5" />} title="No project selected">
          Research memory belongs to a project. Pick or create a project first.
        </EmptyState>
      </div>
    );
  }
  return <ResearchView key={project.id} project={project} />;
}

function ResearchView({ project }: { project: Project }) {
  const [overview, setOverview] = useState<ResearchOverview | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const alive = useRef(true);

  const load = useCallback(async () => {
    setRefreshing(true);
    try {
      const o = await api.researchOverview(project.id);
      if (!alive.current) return;
      setOverview(o);
      setLoadError(null);
    } catch (e) {
      if (alive.current) setLoadError(errText(e));
    } finally {
      if (alive.current) setRefreshing(false);
    }
  }, [project.id]);

  // Load on mount; reload (debounced) whenever a run of this project changes, since the agent
  // archives an experiment when a run ends.
  useEffect(() => {
    alive.current = true;
    void load();
    let timer: number | undefined;
    const un = events.onRunUpdate((r) => {
      if (r.projectId !== project.id) return;
      window.clearTimeout(timer);
      timer = window.setTimeout(() => void load(), REFRESH_DEBOUNCE_MS);
    });
    return () => {
      alive.current = false;
      window.clearTimeout(timer);
      un.then((f) => f()).catch(() => { /* already gone */ });
    };
  }, [load, project.id]);

  const goal = overview ? overview.goal ?? null : project.settings?.goal ?? null;
  const direction: Direction = goal?.direction ?? "max";

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <PageHeader
        title="Research"
        subtitle="Every experiment is archived with its metric; the agent keeps what improves the goal and learns from the rest."
        actions={
          <Button variant="ghost" size="sm" onClick={() => void load()} loading={refreshing && !!overview} aria-label="Refresh research memory">
            {!(refreshing && overview) && <RefreshCw className="size-3.5" />} Refresh
          </Button>
        }
      />
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto max-w-5xl space-y-8 px-6 pb-16 pt-6">
          {loadError && <ErrorNote error={`Could not load research memory: ${loadError}`} />}
          <GoalSection project={project} goal={goal} loaded={!!overview || !!loadError} onSaved={() => void load()} />
          {!overview && !loadError ? (
            <Panel className="space-y-3 p-4">
              <Skeleton className="h-4 w-1/3" />
              <Skeleton className="h-40" />
              <Skeleton className="h-3.5 w-2/3" />
            </Panel>
          ) : overview ? (
            <>
              <ProgressSection overview={overview} goal={goal} direction={direction} />
              <ExperimentsSection overview={overview} onChanged={() => void load()} />
              <LessonsSection projectId={project.id} lessons={overview.lessons} experiments={overview.experiments} onChanged={() => void load()} />
            </>
          ) : null}
        </div>
      </div>
    </div>
  );
}

// ---------- goal ----------

interface GoalForm {
  objective: string; metric: string; direction: Direction;
  baseline: string; target: string; maxRuns: string; allowGpu: boolean;
}

const numText = (v?: number | null) => (isNum(v) ? String(v) : "");

function toGoalForm(g: ResearchGoal | null): GoalForm {
  return {
    objective: g?.objective ?? "",
    metric: g?.metric ?? "",
    direction: g?.direction ?? "max",
    baseline: numText(g?.baseline),
    target: numText(g?.target),
    maxRuns: numText(g?.maxRuns),
    allowGpu: g?.allowGpu ?? false,
  };
}

function parseOptional(s: string): number | null | "invalid" {
  const t = s.trim();
  if (!t) return null;
  const n = Number(t);
  return Number.isFinite(n) ? n : "invalid";
}

function GoalSection({
  project, goal, loaded, onSaved,
}: { project: Project; goal: ResearchGoal | null; loaded: boolean; onSaved: () => void }) {
  const [form, setForm] = useState<GoalForm>(() => toGoalForm(goal));
  const [editing, setEditing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [justSaved, setJustSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const ids = useId();

  // Follow the stored goal (the agent can change it with set_research_goal) unless the user is mid-edit.
  const savedKey = JSON.stringify(toGoalForm(goal));
  const dirty = JSON.stringify(form) !== savedKey;
  const dirtyRef = useRef(dirty);
  dirtyRef.current = dirty;
  useEffect(() => {
    if (!dirtyRef.current) setForm(JSON.parse(savedKey) as GoalForm);
  }, [savedKey]);

  const set = (patch: Partial<GoalForm>) => { setForm((f) => ({ ...f, ...patch })); setJustSaved(false); };

  const baseline = parseOptional(form.baseline);
  const target = parseOptional(form.target);
  const maxRuns = parseOptional(form.maxRuns);
  const problems: string[] = [];
  if (!form.objective.trim()) problems.push("Describe the objective.");
  if (!form.metric.trim()) problems.push("Name the metric key the runs report.");
  else if (/\s/.test(form.metric.trim())) problems.push("The metric key cannot contain spaces.");
  if (baseline === "invalid") problems.push("Baseline must be a number.");
  if (target === "invalid") problems.push("Target must be a number.");
  if (maxRuns === "invalid" || (typeof maxRuns === "number" && (!Number.isInteger(maxRuns) || maxRuns < 1))) problems.push("The experiment budget must be a whole number of at least 1.");
  const valid = problems.length === 0;

  const persist = async (next: ResearchGoal | null) => {
    setSaving(true);
    setError(null);
    try {
      // Read the project fresh so no other setting is overwritten with a stale copy.
      const fresh = (await api.listProjects()).find((p) => p.id === project.id) ?? project;
      const p = await api.saveProject({
        id: fresh.id,
        name: fresh.name,
        path: fresh.path,
        runCommand: fresh.runCommand,
        defaultBackend: fresh.defaultBackend,
        settings: { ...(fresh.settings ?? { kaggleGpu: false, instructions: "" }), goal: next },
      });
      useApp.setState((s) => ({ projects: s.projects.map((x) => (x.id === p.id ? p : x)) }));
      setForm(toGoalForm(next));
      setEditing(false);
      setJustSaved(true);
      onSaved();
    } catch (e) {
      setError(errText(e));
    } finally {
      setSaving(false);
    }
  };

  const save = (e?: FormEvent) => {
    e?.preventDefault();
    if (!valid || saving) return;
    void persist({
      objective: form.objective.trim(),
      metric: form.metric.trim(),
      direction: form.direction,
      baseline: typeof baseline === "number" ? baseline : null,
      target: typeof target === "number" ? target : null,
      maxRuns: typeof maxRuns === "number" ? maxRuns : null,
      allowGpu: form.allowGpu,
    });
  };

  const showForm = !!goal || editing;

  return (
    <section aria-labelledby={`${ids}-h`}>
      <SectionHeader
        title={<span id={`${ids}-h`}>Goal</span>}
        icon={<Target className="size-3.5" />}
        description="What AutoResearch optimizes. Every run is judged by this metric."
      />
      <Panel className="p-4">
        {!loaded ? (
          <div className="space-y-2.5"><Skeleton className="h-9" /><Skeleton className="h-9 w-1/2" /></div>
        ) : !showForm ? (
          <EmptyState
            compact
            icon={<Target className="size-4" />}
            title="No research goal yet"
            action={<Button variant="primary" size="sm" onClick={() => setEditing(true)}><Plus className="size-3.5" /> Set a goal</Button>}
          >
            Set the objective and the metric your runs report. The agent can also set it for you with the
            {" "}<code className="font-mono text-fg">set_research_goal</code> tool. AutoResearch mode in the chat composer uses this goal to decide
            what to keep and when to stop.
          </EmptyState>
        ) : (
          <form onSubmit={save} className="space-y-4">
            <Field label="Objective">
              <Textarea
                rows={3}
                value={form.objective}
                onChange={(e) => set({ objective: e.target.value })}
                placeholder="e.g. Improve CIFAR-10 validation accuracy of the ResNet-18 baseline without increasing training time."
              />
            </Field>
            <div className="grid gap-4 sm:grid-cols-[1fr_auto]">
              <Field label="Metric key" hint={<>The key your script prints, e.g. <code className="font-mono">{'::lf:: {"val_acc": 0.91}'}</code>.</>}>
                <Input value={form.metric} onChange={(e) => set({ metric: e.target.value })} placeholder="val_acc" className="font-mono text-xs" spellCheck={false} />
              </Field>
              <div className="space-y-1.5">
                <span className="block text-xs font-medium text-fg-muted" id={`${ids}-dir`}>Direction</span>
                <Segmented
                  labelledBy={`${ids}-dir`}
                  value={form.direction}
                  onChange={(direction) => set({ direction })}
                  items={[{ id: "max", label: "Maximize" }, { id: "min", label: "Minimize" }]}
                />
              </div>
            </div>
            <div className="grid gap-4 sm:grid-cols-3">
              <Field label="Baseline" hint="Optional. The value to beat.">
                <Input inputMode="decimal" value={form.baseline} onChange={(e) => set({ baseline: e.target.value })} placeholder="e.g. 0.82" className="tabular" aria-invalid={baseline === "invalid"} />
              </Field>
              <Field label="Target" hint="Optional. AutoResearch stops when reached.">
                <Input inputMode="decimal" value={form.target} onChange={(e) => set({ target: e.target.value })} placeholder="e.g. 0.90" className="tabular" aria-invalid={target === "invalid"} />
              </Field>
              <Field label="Experiment budget per chat" hint="Most runs one AutoResearch chat may launch.">
                <Input inputMode="numeric" value={form.maxRuns} onChange={(e) => set({ maxRuns: e.target.value })} placeholder="20" className="tabular" aria-invalid={maxRuns === "invalid"} />
              </Field>
            </div>
            <label className="flex items-center justify-between gap-3 rounded-lg bg-surface-2/70 px-3 py-2.5">
              <span className="min-w-0">
                <span className="block text-sm text-fg">AutoResearch may use Kaggle GPUs</span>
                <span className="block text-[11px] text-fg-muted">Off: AutoResearch runs on this PC or Kaggle CPU only. On: it may spend your weekly Kaggle GPU time.</span>
              </span>
              <Toggle checked={form.allowGpu} onChange={(allowGpu) => set({ allowGpu })} label="AutoResearch may use Kaggle GPUs" />
            </label>

            <ErrorNote error={error} />
            <div className="flex flex-wrap items-center gap-2 border-t border-border pt-3">
              <div className="min-w-0 flex-1 text-xs">
                {dirty && !valid ? (
                  <span className="text-danger">{problems[0]}</span>
                ) : dirty ? (
                  <span className="text-fg-muted">Unsaved changes.</span>
                ) : justSaved ? (
                  <span className="inline-flex items-center gap-1 text-good"><Check className="size-3.5" /> Saved. New AutoResearch chats use this goal.</span>
                ) : (
                  <span className="text-fg-subtle">Saved in the project settings.</span>
                )}
              </div>
              {goal && (
                <Button type="button" variant="ghost" size="sm" onClick={() => void persist(null)} disabled={saving}>Clear goal</Button>
              )}
              {(dirty || (!goal && editing)) && (
                <Button type="button" variant="ghost" size="sm" disabled={saving} onClick={() => { setForm(toGoalForm(goal)); setEditing(false); setError(null); }}>
                  {goal ? "Discard" : "Cancel"}
                </Button>
              )}
              <Button type="submit" variant="primary" size="sm" loading={saving} disabled={!dirty || !valid}>Save goal</Button>
            </div>
          </form>
        )}
      </Panel>
    </section>
  );
}

function Segmented<T extends string>({
  value, onChange, items, labelledBy,
}: { value: T; onChange: (v: T) => void; items: { id: T; label: ReactNode }[]; labelledBy: string }) {
  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key !== "ArrowRight" && e.key !== "ArrowLeft") return;
    e.preventDefault();
    const i = items.findIndex((it) => it.id === value);
    const next = items[(i + (e.key === "ArrowRight" ? 1 : items.length - 1)) % items.length];
    onChange(next.id);
    const el = e.currentTarget.querySelector<HTMLButtonElement>(`[data-id="${next.id}"]`);
    el?.focus();
  };
  return (
    <div role="radiogroup" aria-labelledby={labelledBy} onKeyDown={onKey} className="flex h-9 gap-1 rounded-md bg-surface-2 p-1">
      {items.map((it) => (
        <button
          key={it.id}
          type="button"
          role="radio"
          data-id={it.id}
          aria-checked={value === it.id}
          tabIndex={value === it.id ? 0 : -1}
          onClick={() => onChange(it.id)}
          className={clsx(
            "rounded px-3 text-xs font-medium transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-accent/45",
            value === it.id ? "bg-surface text-fg shadow-sm" : "text-fg-muted hover:text-fg",
          )}
        >
          {it.label}
        </button>
      ))}
    </div>
  );
}

// ---------- progress ----------

function ProgressSection({ overview, goal, direction }: { overview: ResearchOverview; goal: ResearchGoal | null; direction: Direction }) {
  const exps = overview.experiments;
  const counts = useMemo(() => {
    const c: Record<Status, number> = { keep: 0, discard: 0, crash: 0, baseline: 0 };
    for (const e of exps) c[e.status] = (c[e.status] ?? 0) + 1;
    return c;
  }, [exps]);

  const best = useMemo(() => {
    const byId = exps.find((e) => e.id === overview.bestId);
    if (byId && isNum(byId.metric)) return byId.metric;
    let b: number | null = null;
    for (const e of exps) {
      if ((e.status === "keep" || e.status === "baseline") && isNum(e.metric) && (b == null || better(e.metric, b, direction))) b = e.metric;
    }
    return b;
  }, [exps, overview.bestId, direction]);

  const baseline = isNum(goal?.baseline) ? goal.baseline : exps.find((e) => e.status === "baseline" && isNum(e.metric))?.metric ?? null;
  const target = isNum(goal?.target) ? goal.target : null;
  const delta = best != null && baseline != null ? best - baseline : null;
  const improved = delta != null && delta !== 0 && better(best as number, baseline as number, direction);
  const metricName = goal?.metric || "metric";

  return (
    <section>
      <SectionHeader
        title="Progress"
        icon={<FlaskConical className="size-3.5" />}
        description={`Each dot is one experiment in the order it ran. The line is the best ${metricName} so far (${direction === "min" ? "lower" : "higher"} is better).`}
        actions={overview.targetReached ? <Badge tone="good"><Check className="size-3" /> Target reached</Badge> : undefined}
      />
      <Panel className="space-y-4 p-4">
        <div className="grid grid-cols-2 gap-x-6 gap-y-3 sm:grid-cols-4">
          <Stat
            label={`Best ${metricName}`}
            value={best != null ? (
              <span className="inline-flex items-baseline gap-1.5">
                {fmtMetric(best)}
                {delta != null && delta !== 0 && (
                  <span className={clsx("text-[11px] font-normal", improved ? "text-good" : "text-danger")}>
                    {delta > 0 ? "+" : ""}{fmtMetric(delta)}
                  </span>
                )}
              </span>
            ) : "–"}
            hint={delta != null ? "Change versus the baseline" : undefined}
          />
          <Stat label="Baseline" value={baseline != null ? fmtMetric(baseline) : "–"} />
          <Stat label="Target" value={target != null ? fmtMetric(target) : "–"} />
          <Stat
            label="Experiments"
            className="[&>div:last-child]:whitespace-normal"
            value={
              <span className="flex flex-wrap items-baseline gap-x-2">
                {exps.length}
                <span className="text-[11px] font-normal leading-snug text-fg-muted">
                  {counts.keep} kept · {counts.discard} discarded · {counts.crash} crashed
                </span>
              </span>
            }
          />
        </div>
        {exps.length === 0 ? (
          <EmptyState compact icon={<FlaskConical className="size-4" />} title="No experiments yet">
            When the agent runs an experiment it archives the hypothesis, the change and the resulting metric here.
            Try AutoResearch mode in the chat composer to start a loop.
          </EmptyState>
        ) : (
          <ProgressChart experiments={exps} direction={direction} target={target} metricName={metricName} />
        )}
      </Panel>
    </section>
  );
}

interface ChartPt { idx: number; exp: Experiment; y: number | null; bestSoFar: number | null }

const CH = 260;
const CPAD = { l: 52, r: 16, t: 14, b: 30 };

function ProgressChart({
  experiments, direction, target, metricName,
}: { experiments: Experiment[]; direction: Direction; target: number | null; metricName: string }) {
  const [ref, width] = useWidth<HTMLDivElement>();
  const [hover, setHover] = useState<number | null>(null);
  const W = Math.max(260, width);

  const pts = useMemo<ChartPt[]>(() => {
    const chron = [...experiments].sort((a, b) => a.createdAt - b.createdAt);
    let best: number | null = null;
    return chron.map((exp, i) => {
      const y = isNum(exp.metric) ? exp.metric : null;
      if (y != null && (exp.status === "keep" || exp.status === "baseline") && (best == null || better(y, best, direction))) best = y;
      return { idx: i + 1, exp, y, bestSoFar: best };
    });
  }, [experiments, direction]);

  const geom = useMemo(() => {
    const ys = pts.map((p) => p.y).filter(isNum);
    if (target != null) ys.push(target);
    if (!ys.length) return null;
    const n = pts.length;
    let x0 = 1, x1 = Math.max(1, n);
    if (x0 === x1) { x0 = 0; x1 = 2; }
    let y0 = Math.min(...ys), y1 = Math.max(...ys);
    if (y0 === y1) { const d = Math.abs(y0) * 0.1 || 1; y0 -= d; y1 += d; }
    const ystep = niceStep(y0, y1, 4);
    if (ystep > 0) { y0 = Math.floor(y0 / ystep) * ystep; y1 = Math.ceil(y1 / ystep) * ystep; }
    const iw = W - CPAD.l - CPAD.r, ih = CH - CPAD.t - CPAD.b;
    // Half a slot of padding left and right so the first and last dots are not clipped.
    const sx = (x: number) => CPAD.l + 8 + ((x - x0) / (x1 - x0)) * (iw - 16);
    const sy = (y: number) => CPAD.t + (1 - (y - y0) / (y1 - y0)) * ih;

    // Running best as a step line: flat until the next improvement, then a vertical jump.
    let d = "";
    let last: number | null = null;
    for (const p of pts) {
      if (p.bestSoFar == null) continue;
      if (last == null) d = `M${sx(p.idx).toFixed(1)},${sy(p.bestSoFar).toFixed(1)}`;
      else if (p.bestSoFar !== last) d += `H${sx(p.idx).toFixed(1)}V${sy(p.bestSoFar).toFixed(1)}`;
      last = p.bestSoFar;
    }
    if (d) d += `H${sx(pts[pts.length - 1].idx).toFixed(1)}`;

    const xt = ticks(x0, x1, Math.max(1, niceStep(x0, x1, Math.max(2, Math.floor(iw / 70))))).filter((t) => Number.isInteger(t) && t >= 1 && t <= n);
    return { sx, sy, bestPath: d, yt: ticks(y0, y1, ystep), xt, y0 };
  }, [pts, target, W]);

  const nearest = (px: number) => {
    if (!geom || !pts.length) return null;
    let bi = 0, bd = Infinity;
    pts.forEach((p, i) => {
      const dd = Math.abs(geom.sx(p.idx) - px);
      if (dd < bd) { bd = dd; bi = i; }
    });
    return bi;
  };
  const onMove = (e: MouseEvent<SVGSVGElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    if (rect.width) setHover(nearest(((e.clientX - rect.left) / rect.width) * W));
  };
  const onKey = (e: KeyboardEvent<SVGSVGElement>) => {
    if (!pts.length) return;
    let next: number | null = null;
    if (e.key === "ArrowRight") next = Math.min(pts.length - 1, (hover ?? -1) + 1);
    else if (e.key === "ArrowLeft") next = Math.max(0, (hover ?? pts.length) - 1);
    else if (e.key === "Home") next = 0;
    else if (e.key === "End") next = pts.length - 1;
    else if (e.key === "Escape") { setHover(null); return; }
    if (next != null) { e.preventDefault(); setHover(next); }
  };

  const hp = hover != null ? pts[hover] : null;
  const hx = hp && geom ? geom.sx(hp.idx) : 0;
  const withMetric = pts.filter((p) => p.y != null).length;

  if (!geom) {
    return (
      <div className="rounded-md border border-dashed border-border px-3 py-6 text-center text-xs text-fg-muted">
        No experiment reported <span className="font-mono">{metricName}</span> yet, so there is nothing to plot.
      </div>
    );
  }

  return (
    <figure className="m-0 space-y-2">
      <div ref={ref} className="relative">
        {width === 0 ? <div style={{ height: CH }} /> : (
          <svg
            width={W} height={CH} viewBox={`0 0 ${W} ${CH}`}
            onMouseMove={onMove} onMouseLeave={() => setHover(null)}
            onKeyDown={onKey} onBlur={() => setHover(null)}
            tabIndex={0}
            role="img"
            aria-label={`${metricName} across ${pts.length} experiments, ${withMetric} with a value. Use the arrow keys to read each experiment.`}
            className="block select-none rounded focus:outline-none focus-visible:ring-2 focus-visible:ring-accent/40"
          >
            {geom.yt.map((t) => (
              <g key={`y${t}`}>
                <line x1={CPAD.l} x2={W - CPAD.r} y1={geom.sy(t)} y2={geom.sy(t)} stroke="var(--lf-border)" strokeWidth={1} shapeRendering="crispEdges" />
                <text x={CPAD.l - 6} y={geom.sy(t) + 3} textAnchor="end" fontSize={10} fill="var(--lf-fg-subtle)" className="tabular">{fmtMetric(t)}</text>
              </g>
            ))}
            {geom.xt.map((t) => (
              <text key={`x${t}`} x={geom.sx(t)} y={CH - CPAD.b + 14} textAnchor="middle" fontSize={10} fill="var(--lf-fg-subtle)" className="tabular">{t}</text>
            ))}
            <text x={W - CPAD.r} y={CH - 3} textAnchor="end" fontSize={10} fill="var(--lf-fg-subtle)">experiment #</text>

            {target != null && (
              <g>
                <line x1={CPAD.l} x2={W - CPAD.r} y1={geom.sy(target)} y2={geom.sy(target)} stroke="var(--lf-good)" strokeWidth={1.25} strokeDasharray="5 4" />
                <text x={W - CPAD.r - 2} y={geom.sy(target) - 4} textAnchor="end" fontSize={10} fill="var(--lf-good)">target {fmtMetric(target)}</text>
              </g>
            )}

            {geom.bestPath && (
              <path d={geom.bestPath} fill="none" stroke="var(--lf-accent)" strokeWidth={1.75} strokeLinejoin="round" strokeOpacity={0.85} />
            )}

            {pts.map((p, i) => {
              const cx = geom.sx(p.idx);
              const active = hover === i;
              if (p.y == null) {
                // No metric (usually a crash): a small cross on the baseline of the plot.
                const cy = CH - CPAD.b - 4;
                return (
                  <g key={p.exp.id} stroke={p.exp.status === "crash" ? "var(--lf-danger)" : "var(--lf-fg-subtle)"} strokeOpacity={active ? 1 : 0.55} strokeWidth={1.5}>
                    <line x1={cx - 3} x2={cx + 3} y1={cy - 3} y2={cy + 3} />
                    <line x1={cx - 3} x2={cx + 3} y1={cy + 3} y2={cy - 3} />
                  </g>
                );
              }
              const cy = geom.sy(p.y);
              const kept = p.exp.status === "keep" || p.exp.status === "baseline";
              return kept ? (
                <circle key={p.exp.id} cx={cx} cy={cy} r={active ? 5 : 4} fill="var(--lf-accent)" stroke="var(--lf-surface)" strokeWidth={1.5} />
              ) : (
                <circle
                  key={p.exp.id} cx={cx} cy={cy} r={active ? 4.5 : 3.25}
                  fill="var(--lf-fg-subtle)" fillOpacity={active ? 0.9 : 0.4}
                  stroke={p.exp.status === "crash" ? "var(--lf-danger)" : "none"} strokeWidth={1}
                />
              );
            })}

            {hp && (
              <line x1={hx} x2={hx} y1={CPAD.t} y2={CH - CPAD.b} stroke="var(--lf-fg-subtle)" strokeDasharray="2 3" pointerEvents="none" />
            )}
          </svg>
        )}
        {hp && width > 0 && (
          <div
            role="status"
            className="pointer-events-none absolute top-1 z-10 w-64 rounded-md border border-border bg-surface px-2.5 py-2 text-[11px] leading-snug text-fg shadow-pop"
            style={hx > W / 2 ? { right: W - hx + 10 } : { left: hx + 10 }}
          >
            <div className="mb-1 flex items-center gap-2">
              <span className="tabular text-fg-subtle">#{hp.idx}</span>
              <Badge tone={STATUS[hp.exp.status].tone}>{STATUS[hp.exp.status].label}</Badge>
              <span className="tabular ml-auto font-mono font-semibold">{hp.y != null ? fmtMetric(hp.y) : "no value"}</span>
            </div>
            <div className="line-clamp-3 text-fg-muted">{hp.exp.hypothesis || "No hypothesis recorded."}</div>
            {hp.bestSoFar != null && (
              <div className="tabular mt-1 text-fg-subtle">best so far {fmtMetric(hp.bestSoFar)}</div>
            )}
          </div>
        )}
      </div>
      <figcaption className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] text-fg-muted">
        <LegendDot className="bg-accent" label="Kept or baseline" />
        <LegendDot className="bg-fg-subtle/50" label="Discarded" />
        <span className="inline-flex items-center gap-1.5"><span className="text-danger">×</span> Crashed (no value)</span>
        <span className="inline-flex items-center gap-1.5"><span className="h-0.5 w-4 rounded bg-accent" /> Best so far</span>
        {target != null && <span className="inline-flex items-center gap-1.5"><span className="w-4 border-t border-dashed border-good" /> Target</span>}
      </figcaption>
    </figure>
  );
}

function LegendDot({ className, label }: { className: string; label: string }) {
  return <span className="inline-flex items-center gap-1.5"><span className={clsx("size-2 rounded-full", className)} />{label}</span>;
}

// ---------- experiments ----------

function ExperimentsSection({ overview, onChanged }: { overview: ResearchOverview; onChanged: () => void }) {
  const list = useMemo(() => [...overview.experiments].sort((a, b) => b.createdAt - a.createdAt), [overview.experiments]);
  const index = useMemo(() => {
    const chron = [...overview.experiments].sort((a, b) => a.createdAt - b.createdAt);
    return new Map(chron.map((e, i) => [e.id, i + 1]));
  }, [overview.experiments]);
  if (!list.length) return null;
  return (
    <section>
      <SectionHeader title="Experiments" description="Newest first. Discarded and crashed experiments stay here so the agent does not repeat them." />
      <Panel as="div" className="divide-y divide-border">
        <ul className="divide-y divide-border">
          {list.map((e) => (
            <ExperimentRow
              key={e.id}
              e={e}
              n={index.get(e.id) ?? 0}
              parentN={e.parentId ? index.get(e.parentId) ?? null : null}
              isBest={e.id === overview.bestId}
              isNext={e.id === overview.suggestedParentId}
              onChanged={onChanged}
            />
          ))}
        </ul>
      </Panel>
    </section>
  );
}

function ExperimentRow({
  e, n, parentN, isBest, isNext, onChanged,
}: { e: Experiment; n: number; parentN: number | null; isBest: boolean; isNext: boolean; onChanged: () => void }) {
  const openRun = useApp((s) => s.openRun);
  const [showChange, setShowChange] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const changeId = useId();
  const st = STATUS[e.status] ?? STATUS.discard;

  const remove = async () => {
    setBusy(true);
    setError(null);
    try {
      await api.deleteExperiment(e.id);
      onChanged();
    } catch (err) {
      setError(errText(err));
      setBusy(false);
    }
  };

  return (
    <li className={clsx("px-4 py-3", isBest && "bg-accent/[0.04]")}>
      <div className="flex items-start gap-3">
        <span className="tabular w-8 shrink-0 pt-0.5 text-right text-[11px] text-fg-subtle" title="Experiment number, in the order they ran">#{n}</span>
        <div className="min-w-0 flex-1 space-y-1.5">
          <div className="flex flex-wrap items-center gap-1.5">
            <Badge tone={st.tone}>{st.label}</Badge>
            {isBest && <Badge tone="info"><Crown className="size-3" /> Best</Badge>}
            {isNext && <Badge tone="neutral"><GitBranch className="size-3" /> Suggested next parent</Badge>}
            <span className="tabular ml-1 font-mono text-sm font-semibold text-fg">{isNum(e.metric) ? fmtMetric(e.metric) : <span className="font-sans text-xs font-normal text-fg-subtle">no value</span>}</span>
            <span className="ml-auto text-[11px] text-fg-subtle" title={new Date(e.createdAt).toLocaleString()}>{timeAgo(e.createdAt)}</span>
          </div>
          <p className="text-[13px] leading-snug text-fg">{e.hypothesis || <span className="text-fg-subtle">No hypothesis recorded.</span>}</p>
          {e.lesson && (
            <p className="flex items-start gap-1.5 text-xs leading-relaxed text-fg-muted">
              <Lightbulb className="mt-0.5 size-3 shrink-0 text-warn" aria-hidden /> <span>{e.lesson}</span>
            </p>
          )}
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-fg-subtle">
            {e.change && (
              <button
                type="button"
                onClick={() => setShowChange((v) => !v)}
                aria-expanded={showChange}
                aria-controls={changeId}
                className="inline-flex items-center gap-0.5 rounded text-fg-muted hover:text-fg focus:outline-none focus-visible:ring-2 focus-visible:ring-accent/45"
              >
                {showChange ? <ChevronDown className="size-3" /> : <ChevronRight className="size-3" />} Change
              </button>
            )}
            {e.parentId && (
              <span title={`Parent experiment ${e.parentId}`}>
                parent {parentN ? `#${parentN}` : <span className="font-mono">{shortId(e.parentId)}</span>}
              </span>
            )}
            {e.runId && (
              <button
                type="button"
                onClick={() => openRun(e.runId ?? null)}
                className="rounded font-mono text-accent hover:underline focus:outline-none focus-visible:ring-2 focus-visible:ring-accent/45"
                title="Open this run"
              >
                run {shortId(e.runId)}
              </button>
            )}
            <span className="flex-1" />
            {confirm ? (
              <span className="inline-flex items-center gap-1.5">
                <span className="text-fg-muted">Delete this experiment?</span>
                <Button size="sm" variant="danger" loading={busy} onClick={() => void remove()}>Delete</Button>
                <Button size="sm" variant="ghost" disabled={busy} onClick={() => setConfirm(false)} autoFocus>Keep</Button>
              </span>
            ) : (
              <button
                type="button"
                onClick={() => setConfirm(true)}
                aria-label={`Delete experiment #${n}`}
                title="Delete experiment"
                className="inline-flex size-6 items-center justify-center rounded text-fg-subtle hover:bg-surface-2 hover:text-danger focus:outline-none focus-visible:ring-2 focus-visible:ring-accent/45"
              >
                <Trash2 className="size-3.5" />
              </button>
            )}
          </div>
          {showChange && e.change && (
            <pre id={changeId} className="max-h-72 overflow-auto whitespace-pre-wrap rounded-md border border-border bg-surface-2/60 px-3 py-2 font-mono text-[11px] leading-relaxed text-fg">{e.change}</pre>
          )}
          <ErrorNote error={error} />
        </div>
      </div>
    </li>
  );
}

// ---------- lessons ----------

function LessonsSection({
  projectId, lessons, experiments, onChanged,
}: { projectId: string; lessons: Lesson[]; experiments: Experiment[]; onChanged: () => void }) {
  const [text, setText] = useState("");
  const [adding, setAdding] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const ids = useId();
  const index = useMemo(() => {
    const chron = [...experiments].sort((a, b) => a.createdAt - b.createdAt);
    return new Map(chron.map((e, i) => [e.id, i + 1]));
  }, [experiments]);
  const sorted = useMemo(() => [...lessons].sort((a, b) => b.createdAt - a.createdAt), [lessons]);

  const add = async (e?: FormEvent) => {
    e?.preventDefault();
    const t = text.trim();
    if (!t || adding) return;
    setAdding(true);
    setError(null);
    try {
      await api.saveLesson(projectId, t);
      setText("");
      onChanged();
    } catch (err) {
      setError(errText(err));
    } finally {
      setAdding(false);
    }
  };

  return (
    <section>
      <SectionHeader
        title="Lessons"
        icon={<Lightbulb className="size-3.5" />}
        description="Short, reusable findings. Every future agent chat in this project sees them."
      />
      <Panel className="p-4">
        {sorted.length === 0 ? (
          <p className="pb-3 text-xs text-fg-muted">No lessons yet. The agent distills them from experiments; you can add your own too.</p>
        ) : (
          <ul className="mb-4 space-y-1">
            {sorted.map((l) => <LessonRow key={l.id} l={l} n={l.experimentId ? index.get(l.experimentId) ?? null : null} onChanged={onChanged} />)}
          </ul>
        )}
        <form onSubmit={add} className="space-y-2">
          <label htmlFor={`${ids}-new`} className="text-xs font-medium text-fg-muted">Add a lesson</label>
          <Textarea
            id={`${ids}-new`}
            rows={2}
            value={text}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) { e.preventDefault(); void add(); } }}
            placeholder="e.g. Label smoothing above 0.1 hurts val_acc on this dataset."
          />
          <div className="flex items-center gap-2">
            <span className="flex-1 text-[11px] text-fg-subtle">Ctrl+Enter to add.</span>
            <Button type="submit" size="sm" variant="primary" loading={adding} disabled={!text.trim()}><Plus className="size-3.5" /> Add</Button>
          </div>
          <ErrorNote error={error} />
        </form>
      </Panel>
    </section>
  );
}

function LessonRow({ l, n, onChanged }: { l: Lesson; n: number | null; onChanged: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const remove = async () => {
    setBusy(true);
    setError(null);
    try {
      await api.deleteLesson(l.id);
      onChanged();
    } catch (e) {
      setError(errText(e));
      setBusy(false);
    }
  };
  return (
    <li className="group rounded-md px-2 py-1.5 hover:bg-surface-2/60">
      <div className="flex items-start gap-2">
        <span aria-hidden className="mt-[7px] size-1.5 shrink-0 rounded-full bg-fg-subtle" />
        <p className="min-w-0 flex-1 text-[13px] leading-relaxed text-fg">
          {l.text}
          <span className="ml-2 text-[11px] text-fg-subtle">{n ? `from #${n} · ` : ""}{timeAgo(l.createdAt)}</span>
        </p>
        <button
          type="button"
          onClick={() => void remove()}
          disabled={busy}
          aria-label="Delete lesson"
          title="Delete lesson"
          className="inline-flex size-6 shrink-0 items-center justify-center rounded text-fg-subtle opacity-0 transition-opacity hover:bg-surface-3 hover:text-danger focus:opacity-100 focus:outline-none focus-visible:ring-2 focus-visible:ring-accent/45 group-hover:opacity-100 disabled:opacity-40"
        >
          <Trash2 className="size-3.5" />
        </button>
      </div>
      <ErrorNote error={error} />
    </li>
  );
}
