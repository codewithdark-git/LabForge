// Model picker for the composer toolbar: provider + model of a built-in agent chat.
// The trigger shows the short model name (full id in the tooltip); the menu lists every
// enabled provider's models with a filter, and accepts any typed model id.
import { useEffect, useMemo, useRef, useState } from "react";
import clsx from "clsx";
import { ChevronDown, Cpu, Settings2 } from "lucide-react";
import type { Provider } from "../lib/api";
import { useApp } from "../lib/store";
import { MenuItem, Popover } from "./PermissionPicker";

/** "meta/llama-3.3-70b-instruct" -> "llama-3.3-70b-instruct". */
export function shortModel(id?: string | null): string {
  if (!id) return "";
  const parts = id.split("/").filter(Boolean);
  return parts[parts.length - 1] ?? id;
}

/**
 * The provider a chat actually uses, mirroring the backend: its own if still enabled, else the
 * app default (if enabled), else the first enabled one.
 */
export function effectiveProvider(providers: Provider[], providerId?: string | null, defaultId?: string | null): Provider | null {
  const enabled = providers.filter((p) => p.enabled);
  return enabled.find((p) => p.id === providerId) ?? enabled.find((p) => p.id === defaultId) ?? enabled[0] ?? null;
}

const MAX_PER_PROVIDER = 200;

export default function ModelPicker({
  providers, providerId, defaultProviderId, model, onChange, disabled, loading,
}: {
  providers: Provider[]; providerId?: string | null; defaultProviderId?: string | null; model?: string | null;
  onChange: (providerId: string, model: string) => void; disabled?: boolean; loading?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [filter, setFilter] = useState("");
  const input = useRef<HTMLInputElement>(null);
  const enabled = useMemo(() => providers.filter((p) => p.enabled), [providers]);
  const current = effectiveProvider(providers, providerId, defaultProviderId);
  const currentModel = (model && model.trim()) || current?.defaultModel || "";

  useEffect(() => {
    if (!open) { setFilter(""); return; }
    const t = window.setTimeout(() => input.current?.focus(), 0);
    return () => window.clearTimeout(t);
  }, [open]);

  if (!loading && enabled.length === 0) {
    return (
      <button
        type="button"
        onClick={() => useApp.getState().openSettings("providers")}
        className="inline-flex h-7 items-center gap-1.5 rounded-md px-2 text-xs text-warn hover:bg-surface-2"
        title="The agent needs a model provider (NVIDIA NIM, OpenRouter, Ollama…)"
      >
        <Settings2 className="size-3.5" /> Add a model provider
      </button>
    );
  }

  const q = filter.trim().toLowerCase();
  const groups = enabled.map((p) => {
    const all = Array.from(new Set([...(p.defaultModel ? [p.defaultModel] : []), ...p.models]));
    const hits = q ? all.filter((m) => m.toLowerCase().includes(q)) : all;
    return { p, models: hits.slice(0, MAX_PER_PROVIDER), more: Math.max(0, hits.length - MAX_PER_PROVIDER) };
  });
  const anyHit = groups.some((g) => g.models.length);
  const exact = groups.some((g) => g.models.some((m) => m.toLowerCase() === q));
  const typed = filter.trim();

  const choose = (pid: string, m: string) => {
    setOpen(false);
    if (pid === current?.id && m === currentModel && pid === providerId) return;
    onChange(pid, m);
  };

  const label = currentModel ? shortModel(currentModel) : loading ? "Loading models…" : "Choose a model";
  const title = currentModel
    ? `Model: ${currentModel}${current ? ` (${current.name})` : ""}`
    : "Choose the model this chat uses";

  return (
    <Popover
      open={open}
      onOpenChange={setOpen}
      disabled={disabled || loading}
      triggerLabel={title}
      triggerTitle={disabled ? `${title}. You can change the model when the agent is idle.` : title}
      triggerClass={clsx("max-w-[16rem]", !currentModel && "text-warn hover:text-warn")}
      trigger={<><Cpu className="size-3.5 shrink-0" /><span className="truncate">{label}</span><ChevronDown className="size-3 shrink-0 opacity-60" /></>}
      panelClass="w-96 max-w-[calc(100vw-2rem)]"
    >
      <div className="p-1">
        <input
          ref={input}
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && typed && current) {
              e.preventDefault();
              const first = groups.find((g) => g.models.length);
              if (first && (exact || first.models.length === 1)) choose(first.p.id, first.models.find((m) => m.toLowerCase() === q) ?? first.models[0]);
              else choose(current.id, typed);
            }
          }}
          placeholder="Filter models or type a model id"
          spellCheck={false}
          aria-label="Filter models"
          className="h-8 w-full rounded-md border border-border bg-bg px-2.5 text-xs text-fg placeholder:text-fg-subtle focus:border-accent/50 focus:outline-none focus:ring-2 focus:ring-accent/20"
        />
      </div>
      <div className="max-h-72 overflow-y-auto">
        {groups.map(({ p, models, more }) => (models.length || !q) ? (
          <div key={p.id} className="py-0.5">
            <div className="px-2 pb-0.5 pt-1.5 text-[11px] font-medium text-fg-subtle">{p.name}</div>
            {models.length === 0 && (
              <div className="px-2 py-1 text-[11px] text-fg-muted">
                No model list yet. Type a model id above, or press Test for this provider in Settings.
              </div>
            )}
            {models.map((m) => (
              <MenuItem
                key={m}
                selected={p.id === current?.id && m === currentModel}
                onSelect={() => choose(p.id, m)}
                label={<span className="block truncate font-mono font-normal" title={m}>{m}</span>}
              />
            ))}
            {more > 0 && <div className="px-2 py-1 text-[11px] text-fg-subtle">{more} more: type to narrow the list</div>}
          </div>
        ) : null)}
        {q && !anyHit && <div className="px-2 py-2 text-xs text-fg-muted">No listed model matches “{typed}”.</div>}
      </div>
      {typed && !exact && current && (
        <div className="border-t border-border p-1">
          <MenuItem
            onSelect={() => choose(current.id, typed)}
            label={<span className="block truncate">Use <span className="font-mono">{typed}</span></span>}
            hint={`on ${current.name}`}
          />
        </div>
      )}
      <div className="border-t border-border p-1">
        <MenuItem
          onSelect={() => { setOpen(false); useApp.getState().openSettings("providers"); }}
          icon={<Settings2 className="size-3.5" />}
          label="Manage model providers"
        />
      </div>
    </Popover>
  );
}
