// The / menu of the message box: skills and agents in one list. Picking one adds a chip above the text.
import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type RefObject } from "react";
import { BookOpen, Bot, X } from "lucide-react";
import { api } from "../lib/api";
import { rank, slashQuery, type Mention } from "../lib/mentions";
import { IconButton, cn } from "./ui";

interface Item extends Mention { description: string }

export function MentionChip({ m, onRemove }: { m: Mention; onRemove?: () => void }) {
  const Icon = m.kind === "agent" ? Bot : BookOpen;
  return (
    <span className={cn("inline-flex h-7 max-w-[240px] items-center gap-1.5 rounded-md bg-surface-2 text-xs text-fg-muted", onRemove ? "pl-2 pr-0.5" : "px-2")} title={m.kind === "agent" ? "Agent" : "Skill"}>
      <Icon aria-hidden className="size-3.5 shrink-0 text-fg-subtle" />
      <span className="truncate">{m.name}</span>
      {onRemove && (
        <IconButton label={`Remove ${m.name}`} tip="Remove" size="sm" onClick={onRemove} className="text-fg-subtle hover:bg-surface-3"><X /></IconButton>
      )}
    </span>
  );
}

/** State of the menu for one message box. `onKey` returns true when the menu used the key. */
export function useSlashMenu({ projectId, draft, setDraft, box, picked, setPicked, enabled, agents }: {
  projectId: string; draft: string; setDraft: (s: string) => void; box: RefObject<HTMLTextAreaElement | null>;
  picked: Mention[]; setPicked: (f: (p: Mention[]) => Mention[]) => void; enabled: boolean;
  /** Installed agent CLIs can follow a skill, but not hand work to LabForge's agents. */
  agents: boolean;
}) {
  const [caret, setCaret] = useState(0);
  const [items, setItems] = useState<Item[] | null>(null);
  const [index, setIndex] = useState(0);
  // Escape closes the menu for the word being typed; a new slash opens it again.
  const [closedAt, setClosedAt] = useState<number | null>(null);
  const at = enabled ? slashQuery(draft, Math.min(caret, draft.length)) : null;
  const open = !!at && at.start !== closedAt;

  useEffect(() => { if (!at) setClosedAt(null); }, [at]);
  useEffect(() => {
    if (!open) return;
    let alive = true;
    // Read each time the menu opens, so a skill saved a minute ago is there.
    Promise.all([api.listSkills(projectId).catch(() => []), agents ? api.listAgentDefs().catch(() => []) : []]).then(([skills, defs]) => {
      if (!alive) return;
      setItems([
        ...skills.filter((s) => s.enabled).map((s) => ({ name: s.name, description: s.description, kind: "skill" as const })),
        ...defs.map((a) => ({ name: a.name, description: a.description, kind: "agent" as const })),
      ]);
    });
    return () => { alive = false; };
  }, [open, projectId, agents]);

  const query = at?.query ?? "";
  const shown = useMemo(
    () => rank((items ?? []).filter((i) => !picked.some((p) => p.name === i.name && p.kind === i.kind)), query),
    [items, picked, query],
  );
  useEffect(() => { setIndex(0); }, [query, open]);

  const pick = (i: Item) => {
    if (!at) return;
    const next = draft.slice(0, at.start) + draft.slice(at.start + 1 + at.query.length).replace(/^ /, "");
    setDraft(next);
    setPicked((p) => [...p, { name: i.name, kind: i.kind }]);
    setCaret(at.start);
    requestAnimationFrame(() => { box.current?.focus(); box.current?.setSelectionRange(at.start, at.start); });
  };

  const onKey = (e: KeyboardEvent): boolean => {
    if (!open) return false;
    if (e.key === "Escape") setClosedAt(at!.start);
    else if (!shown.length) return false;
    else if (e.key === "ArrowDown") setIndex((i) => (i + 1) % shown.length);
    else if (e.key === "ArrowUp") setIndex((i) => (i - 1 + shown.length) % shown.length);
    else if ((e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) || e.key === "Tab") pick(shown[Math.min(index, shown.length - 1)]);
    else return false;
    e.preventDefault();
    e.stopPropagation();
    return true;
  };

  return { open, shown, loading: items == null, index, setIndex, pick, onKey, query, track: () => setCaret(box.current?.selectionStart ?? 0) };
}

export function SlashMenu({ menu }: { menu: ReturnType<typeof useSlashMenu> }) {
  const list = useRef<HTMLDivElement>(null);
  useEffect(() => { list.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest" }); }, [menu.index, menu.shown]);
  if (!menu.open) return null;
  // Best match first while typing, so the groups show only for the plain list.
  const grouped = !menu.query;
  return (
    <div
      ref={list}
      id="lf-slash"
      role="listbox"
      aria-label="Skills and agents"
      className="absolute inset-x-0 bottom-full z-20 mb-2 max-h-80 animate-lf-rise overflow-y-auto rounded-xl bg-raised p-1.5 shadow-pop"
    >
      {menu.loading && <div className="px-2 py-2 text-xs text-fg-subtle">Loading…</div>}
      {!menu.loading && menu.shown.length === 0 && <div className="px-2 py-2 text-xs text-fg-muted">No skill or agent matches “{menu.query}”.</div>}
      {menu.shown.map((i, n) => {
        const Icon = i.kind === "agent" ? Bot : BookOpen;
        const head = grouped && (n === 0 || menu.shown[n - 1].kind !== i.kind);
        return (
          <div key={`${i.kind}:${i.name}`} role="presentation">
            {head && <div role="presentation" className="px-2 pb-1 pt-1.5 text-xs text-fg-subtle">{i.kind === "agent" ? "Agents" : "Skills"}</div>}
            <div
              id={`lf-slash-${n}`}
              role="option"
              aria-selected={n === menu.index}
              onMouseMove={(e) => { if ((e.movementX || e.movementY) && n !== menu.index) menu.setIndex(n); }}
              onMouseDown={(e) => { e.preventDefault(); menu.pick(i); }}
              className={cn("flex h-9 cursor-default items-center gap-2.5 rounded-lg px-2 text-[13px]", n === menu.index && "bg-surface-2")}
            >
              <Icon aria-hidden className="size-4 shrink-0 text-fg-subtle" />
              <span className="shrink-0 text-fg">{i.name}</span>
              <span className="min-w-0 flex-1 truncate text-xs text-fg-subtle" title={i.description}>{i.description}</span>
              {!grouped && <span className="shrink-0 text-xs text-fg-subtle">{i.kind === "agent" ? "Agent" : "Skill"}</span>}
            </div>
          </div>
        );
      })}
    </div>
  );
}
