import { useEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import clsx from "clsx";
import { KeyRound, Loader2, Pencil, Plug, Plus, Search, Trash2 } from "lucide-react";
import {
  api, errText, PROVIDER_PRESETS,
  type Provider, type ProviderPreset, type ProviderTest,
} from "../../lib/api";
import { Badge, Button, Card, Empty, ErrorNote, Field, Input, Select, Toggle } from "../ui";
import { ExtLink, StatusIcon, providerUsable } from "./common";

const PRESET_ORDER: ProviderPreset[] = ["nim", "openrouter", "groq", "together", "openai", "ollama", "lmstudio", "custom"];
const PRESET_LABELS = new Set(Object.values(PROVIDER_PRESETS).map((p) => p.label));

/** Setting "llm.context.<model>": a context-window override in tokens (the agent budgets history with it). */
const ctxKey = (model: string) => `llm.context.${model}`;

function readCtx(settings: Record<string, unknown>, model?: string | null): number | null {
  if (!model) return null;
  const v = settings[ctxKey(model)];
  const n = typeof v === "number" ? v : typeof v === "string" ? Number(v.trim()) : NaN;
  return Number.isFinite(n) && n >= 1 ? Math.round(n) : null;
}

function fmtTokens(n: number) {
  return n >= 1000 ? `${Math.round(n / 1024) === n / 1024 ? n / 1024 : Math.round(n / 100) / 10}k` : String(n);
}

interface Draft {
  id?: string;
  preset: ProviderPreset;
  name: string;
  baseUrl: string;
  apiKey: string;
  defaultModel: string;
  enabled: boolean;
  hasKey: boolean;
  models: string[];
  test: ProviderTest | null;
}

function newDraft(preset: ProviderPreset = "nim"): Draft {
  const p = PROVIDER_PRESETS[preset];
  return { preset, name: p.label, baseUrl: p.baseUrl, apiKey: "", defaultModel: "", enabled: true, hasKey: false, models: [], test: null };
}

function draftFrom(p: Provider): Draft {
  return {
    id: p.id, preset: p.preset, name: p.name, baseUrl: p.baseUrl, apiKey: "", defaultModel: p.defaultModel ?? "",
    enabled: p.enabled, hasKey: p.hasKey, models: p.models, test: null,
  };
}

/** LLM provider list + add/edit/test, and the default provider for the built-in agent. */
export default function ProvidersSetup({ onChange }: { onChange?: (providers: Provider[]) => void }) {
  const [providers, setProviders] = useState<Provider[] | null>(null);
  const [defaultId, setDefaultId] = useState<string>("");
  const [loadError, setLoadError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [editorKey, setEditorKey] = useState(0);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [settings, setSettings] = useState<Record<string, unknown>>({});
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;

  const openEditor = (d: Draft) => {
    setDraft(d);
    setEditingId(d.id ?? null);
    setEditorKey((k) => k + 1);
    setConfirmDelete(null);
  };
  const closeEditor = () => {
    setDraft(null);
    setEditingId(null);
  };

  const publish = (list: Provider[]) => {
    setProviders(list);
    onChangeRef.current?.(list);
  };

  const load = async () => {
    setLoadError(null);
    try {
      const [list, settings] = await Promise.all([api.listProviders(), api.getSettings()]);
      publish(list);
      setSettings(settings);
      const d = settings["builtin.providerId"];
      setDefaultId(typeof d === "string" ? d : "");
    } catch (e) {
      setLoadError(`Could not load providers: ${errText(e)}`);
    }
  };
  useEffect(() => { void load(); }, []);

  const refreshList = async () => {
    const [list, settings] = await Promise.all([api.listProviders(), api.getSettings()]);
    publish(list);
    setSettings(settings);
    const d = settings["builtin.providerId"];
    setDefaultId(typeof d === "string" ? d : "");
  };

  const setDefault = async (id: string) => {
    setError(null);
    const prev = defaultId;
    setDefaultId(id);
    try {
      await api.setSetting("builtin.providerId", id || null);
    } catch (e) {
      setDefaultId(prev);
      setError(`Could not save the default provider: ${errText(e)}`);
    }
  };

  const toggleEnabled = async (p: Provider, enabled: boolean) => {
    setError(null);
    setBusyId(p.id);
    try {
      await api.saveProvider({ id: p.id, name: p.name, preset: p.preset, baseUrl: p.baseUrl, defaultModel: p.defaultModel, enabled });
      await refreshList();
    } catch (e) {
      setError(`Could not update ${p.name}: ${errText(e)}`);
    } finally {
      setBusyId(null);
    }
  };

  const remove = async (p: Provider) => {
    setError(null);
    setBusyId(p.id);
    try {
      await api.deleteProvider(p.id);
      setConfirmDelete(null);
      if (editingId === p.id) closeEditor();
      await refreshList();
    } catch (e) {
      setError(`Could not delete ${p.name}: ${errText(e)}`);
    } finally {
      setBusyId(null);
    }
  };

  if (loadError) {
    return (
      <div className="space-y-3">
        <ErrorNote error={loadError} />
        <Button size="sm" onClick={() => void load()}>Try again</Button>
      </div>
    );
  }
  if (!providers) {
    return <div className="flex items-center gap-2 py-8 text-xs text-fg-muted"><Loader2 className="size-4 animate-spin" /> Loading providers…</div>;
  }

  // Mirrors the backend: the saved default if it exists and is enabled, else the first enabled provider.
  const effectiveDefault =
    providers.find((p) => p.id === defaultId && p.enabled)?.id ?? providers.find((p) => p.enabled)?.id ?? null;

  return (
    <div className="space-y-4">
      <p className="text-xs text-fg-muted">
        The built-in LabForge Agent talks to any OpenAI-compatible endpoint. Keys are stored in Windows Credential Manager, never in
        the database. OpenCode, Codex and Pi can also be routed through these providers (Local agents).
      </p>
      <ErrorNote error={error} />

      {providers.length === 0 && !draft ? (
        <Card>
          <Empty icon={<Plug className="size-6" />} title="No LLM providers yet">
            Add NVIDIA NIM, OpenRouter, Groq, a local Ollama / LM Studio server, or any OpenAI-compatible endpoint. NIM and OpenRouter
            have free tiers.
            <div className="mt-3">
              <Button variant="primary" size="sm" onClick={() => openEditor(newDraft())}><Plus className="size-3.5" /> Add provider</Button>
            </div>
          </Empty>
        </Card>
      ) : (
        <div className="space-y-2">
          {providers.map((p) =>
            editingId === p.id ? null : (
              <ProviderRow
                key={p.id}
                p={p}
                isDefault={effectiveDefault === p.id}
                contextOverride={readCtx(settings, p.defaultModel)}
                busy={busyId === p.id}
                confirming={confirmDelete === p.id}
                editingOther={!!draft}
                onEdit={() => openEditor(draftFrom(p))}
                onToggle={(v) => void toggleEnabled(p, v)}
                onAskDelete={() => setConfirmDelete(p.id)}
                onCancelDelete={() => setConfirmDelete(null)}
                onDelete={() => void remove(p)}
              />
            ),
          )}
        </div>
      )}

      {draft ? (
        <Editor
          key={editorKey}
          initial={draft}
          settings={settings}
          onClose={closeEditor}
          onSaved={async (id) => { setEditingId(id); await refreshList(); }}
        />
      ) : (
        providers.length > 0 && (
          <Button size="sm" onClick={() => openEditor(newDraft())}><Plus className="size-3.5" /> Add provider</Button>
        )
      )}

      {providers.length > 0 && (
        <Card title="Default provider for LabForge Agent">
          <div className="flex items-center gap-3">
            <Select
              value={defaultId}
              onChange={(e) => void setDefault(e.target.value)}
              className="max-w-sm"
              aria-label="Default provider for LabForge Agent"
            >
              <option value="">Automatic (first enabled provider)</option>
              {providers.map((p) => (
                <option key={p.id} value={p.id} disabled={!p.enabled}>
                  {p.name}{p.defaultModel ? ` · ${p.defaultModel}` : ""}{p.enabled ? "" : " (disabled)"}
                </option>
              ))}
            </Select>
            <span className="text-xs text-fg-muted">Used for new LabForge Agent chats; each chat can override it.</span>
          </div>
        </Card>
      )}
    </div>
  );
}

function ProviderRow({
  p, isDefault, contextOverride, busy, confirming, editingOther, onEdit, onToggle, onAskDelete, onCancelDelete, onDelete,
}: {
  p: Provider; isDefault: boolean; contextOverride: number | null; busy: boolean; confirming: boolean; editingOther: boolean;
  onEdit: () => void; onToggle: (v: boolean) => void; onAskDelete: () => void; onCancelDelete: () => void; onDelete: () => void;
}) {
  const preset = PROVIDER_PRESETS[p.preset] ?? PROVIDER_PRESETS.custom;
  const keyTone = p.hasKey ? "good" : preset.needsKey ? "warn" : "neutral";
  const keyText = p.hasKey ? "Key saved" : preset.needsKey ? "Key missing" : "No key";
  return (
    <div className={clsx("rounded-lg border border-border bg-surface px-4 py-3", !p.enabled && "opacity-70")}>
      <div className="flex items-start gap-3">
        <StatusIcon state={providerUsable(p) ? (p.defaultModel ? "ok" : "warn") : p.enabled ? "warn" : "bad"} className="mt-0.5" />
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-sm font-medium text-fg">{p.name}</span>
            <Badge>{preset.label}</Badge>
            <Badge tone={keyTone}><KeyRound className="size-3" /> {keyText}</Badge>
            {isDefault && p.enabled && <Badge tone="info">Default</Badge>}
          </div>
          <div className="truncate font-mono text-[11px] text-fg-subtle" title={p.baseUrl}>{p.baseUrl}</div>
          <div className="text-xs text-fg-muted">
            {p.defaultModel ? <>Model <span className="font-mono text-fg">{p.defaultModel}</span></> : <span className="text-warn">No default model: edit and run Test to pick one.</span>}
            {p.defaultModel && (
              <span className="ml-2 text-fg-subtle" title="Context window the agent budgets its history against">
                {contextOverride ? `context ${fmtTokens(contextOverride)} tokens (set by you)` : "context: auto"}
              </span>
            )}
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          {confirming ? (
            <>
              <span className="text-xs text-fg-muted">Delete {p.name}?</span>
              <Button size="sm" variant="danger" onClick={onDelete} loading={busy} autoFocus>Delete</Button>
              <Button size="sm" variant="ghost" onClick={onCancelDelete}>Cancel</Button>
            </>
          ) : (
            <>
              {busy && <Loader2 className="size-3.5 animate-spin text-fg-subtle" />}
              <Toggle checked={p.enabled} onChange={onToggle} label={`${p.enabled ? "Disable" : "Enable"} ${p.name}`} />
              <Button size="sm" variant="ghost" onClick={onEdit} disabled={editingOther} aria-label={`Edit ${p.name}`}><Pencil className="size-3.5" /> Edit</Button>
              <Button size="sm" variant="ghost" onClick={onAskDelete} aria-label={`Delete ${p.name}`}><Trash2 className="size-3.5" /></Button>
            </>
          )}
        </div>
      </div>
    </div>
  );
}

function Editor({
  initial, settings, onClose, onSaved,
}: { initial: Draft; settings: Record<string, unknown>; onClose: () => void; onSaved: (id: string) => Promise<void> }) {
  const [d, setD] = useState<Draft>(initial);
  const initialCtx = readCtx(settings, initial.defaultModel);
  const [ctx, setCtx] = useState(initialCtx ? String(initialCtx) : "");
  const ctxNum = Number(ctx.trim());
  const ctxValid = ctx.trim() === "" || (Number.isInteger(ctxNum) && ctxNum >= 1024 && ctxNum <= 10_000_000);
  // The override belongs to a model: show the saved value of whichever model is picked.
  const modelForCtx = d.defaultModel.trim();
  const lastModel = useRef(initial.defaultModel.trim());
  useEffect(() => {
    if (modelForCtx === lastModel.current) return;
    lastModel.current = modelForCtx;
    const v = readCtx(settings, modelForCtx);
    setCtx(v ? String(v) : "");
  }, [modelForCtx, settings]);
  const [busy, setBusy] = useState<"test" | "save" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const preset = PROVIDER_PRESETS[d.preset] ?? PROVIDER_PRESETS.custom;
  const isNew = !initial.id;
  const set = (patch: Partial<Draft>) => setD((prev) => ({ ...prev, ...patch }));

  const changePreset = (next: ProviderPreset) => {
    const np = PROVIDER_PRESETS[next];
    setD((prev) => ({
      ...prev,
      preset: next,
      name: !prev.name.trim() || PRESET_LABELS.has(prev.name) ? np.label : prev.name,
      baseUrl: next === "custom" ? (prev.preset === "custom" ? prev.baseUrl : "") : np.baseUrl,
      models: [],
      test: null,
    }));
  };

  const persist = async () => {
    const saved = await api.saveProvider({
      id: d.id, name: d.name.trim(), preset: d.preset, baseUrl: d.baseUrl.trim(),
      apiKey: d.apiKey.trim() || undefined, defaultModel: d.defaultModel.trim() || null, enabled: d.enabled,
    });
    setD((prev) => ({ ...prev, id: saved.id, hasKey: saved.hasKey, apiKey: "", baseUrl: saved.baseUrl }));
    const model = d.defaultModel.trim();
    if (model) {
      const next = ctx.trim() ? ctxNum : null;
      if (next !== readCtx(settings, model)) {
        try {
          await api.setSetting(ctxKey(model), next);
        } catch (e) {
          throw new Error(`Saved the provider, but not the context window: ${errText(e)}`);
        }
      }
    }
    await onSaved(saved.id);
    return saved;
  };

  const saveAndTest = async (e?: FormEvent) => {
    e?.preventDefault();
    setError(null);
    if (!ctxValid) { setError("Context window must be a whole number of tokens from 1024 to 10,000,000, or blank for automatic."); return; }
    if (preset.needsKey && !d.hasKey && !d.apiKey.trim()) {
      setError(`${preset.label} needs an API key.${preset.keyUrl ? " Create one with the link next to the field." : ""}`);
      return;
    }
    setBusy("test");
    try {
      const saved = await persist();
      const t = await api.testProvider(saved.id);
      setD((prev) => ({
        ...prev,
        test: t,
        models: t.ok ? t.models : prev.models,
        defaultModel: prev.defaultModel || (t.ok && t.models.length === 1 ? t.models[0] : ""),
      }));
      if (t.ok) await onSaved(saved.id);
    } catch (err) {
      setError(errText(err));
    } finally {
      setBusy(null);
    }
  };

  const saveAndClose = async () => {
    setError(null);
    if (!ctxValid) { setError("Context window must be a whole number of tokens from 1024 to 10,000,000, or blank for automatic."); return; }
    setBusy("save");
    try {
      await persist();
      onClose();
    } catch (err) {
      setError(errText(err));
      setBusy(null);
    }
  };

  const keyPlaceholder = d.hasKey ? "saved — leave blank to keep" : preset.needsKey ? "paste your API key" : "optional for local servers";

  return (
    <Card title={isNew ? "Add provider" : `Edit ${initial.name}`}>
      <form className="space-y-3" onSubmit={saveAndTest}>
        <div className="grid grid-cols-2 gap-3">
          <Field label="Preset">
            <Select value={d.preset} onChange={(e) => changePreset(e.target.value as ProviderPreset)} autoFocus={isNew}>
              {PRESET_ORDER.map((id) => <option key={id} value={id}>{PROVIDER_PRESETS[id].label}</option>)}
            </Select>
          </Field>
          <Field label="Name">
            <Input value={d.name} onChange={(e) => set({ name: e.target.value })} required autoComplete="off" />
          </Field>
        </div>
        <Field label="Base URL" hint={d.preset === "custom" ? "Any OpenAI-compatible /v1 endpoint. Must be HTTPS, or http on 127.0.0.1 / localhost." : undefined}>
          <Input
            value={d.baseUrl}
            onChange={(e) => {
              const baseUrl = e.target.value;
              // The backend drops the cached model list when the endpoint changes; don't offer stale models.
              const same = !!initial.id && baseUrl.trim().replace(/\/+$/, "") === initial.baseUrl.replace(/\/+$/, "");
              set({ baseUrl, test: null, models: same ? initial.models : [] });
            }}
            placeholder="https://example.com/v1"
            className="font-mono text-xs"
            spellCheck={false}
            required
          />
        </Field>
        <Field
          label={preset.needsKey ? "API key" : "API key (optional)"}
          hint={preset.keyUrl ? <>Get a key at <ExtLink href={preset.keyUrl}>{new URL(preset.keyUrl).host}</ExtLink></> : undefined}
        >
          <Input type="password" value={d.apiKey} onChange={(e) => set({ apiKey: e.target.value })} placeholder={keyPlaceholder} autoComplete="off" spellCheck={false} />
        </Field>

        {d.test && !d.test.ok && (
          <ErrorNote error={`Test failed: ${d.test.error || "the endpoint did not return a model list."} Check the base URL and key, then test again.`} />
        )}
        {d.test?.ok && (
          <p className="flex items-center gap-1.5 text-xs text-good">
            <StatusIcon state="ok" className="size-3.5" /> Connected. {d.test.models.length} model{d.test.models.length === 1 ? "" : "s"} available.
          </p>
        )}

        <Field label="Default model" hint={preset.hint}>
          <ModelPicker models={d.models} value={d.defaultModel} onChange={(m) => set({ defaultModel: m })} />
        </Field>

        <Field
          label="Context window (optional)"
          hint={d.defaultModel.trim()
            ? <>Tokens the agent may use for <span className="font-mono">{d.defaultModel.trim()}</span>. Leave blank to use LabForge's built-in table for known models (32k otherwise, 8k for local servers). Set it when a model has a smaller or larger window than LabForge assumes.</>
            : "Pick a default model first."}
        >
          <Input
            type="number"
            inputMode="numeric"
            min={1024}
            step={1024}
            value={ctx}
            onChange={(e) => setCtx(e.target.value)}
            placeholder="Automatic"
            disabled={!d.defaultModel.trim()}
            aria-invalid={!ctxValid}
            className={clsx("tabular w-40", !ctxValid && "border-danger/60")}
          />
        </Field>

        <label className="flex items-center gap-2 text-xs text-fg-muted">
          <Toggle checked={d.enabled} onChange={(v) => set({ enabled: v })} label="Enabled" /> Enabled
        </label>

        <ErrorNote error={error} />
        <div className="flex items-center gap-2 pt-1">
          <Button type="submit" variant={d.test?.ok ? "secondary" : "primary"} loading={busy === "test"} disabled={!!busy || !d.name.trim() || !d.baseUrl.trim()}>
            {busy === "test" ? "Testing…" : d.test ? "Save & test again" : "Save & test"}
          </Button>
          <Button type="button" variant={d.test?.ok ? "primary" : "secondary"} onClick={() => void saveAndClose()} loading={busy === "save"} disabled={!!busy || !d.name.trim() || !d.baseUrl.trim()}>
            Save
          </Button>
          <Button type="button" variant="ghost" onClick={onClose} disabled={!!busy}>{d.id ? "Close" : "Cancel"}</Button>
        </div>
      </form>
    </Card>
  );
}

/** Free-text model input with a filtered, keyboard-navigable list of the provider's models. */
function ModelPicker({ models, value, onChange }: { models: string[]; value: string; onChange: (m: string) => void }) {
  const [filter, setFilter] = useState("");
  const [active, setActive] = useState(0);
  const listRef = useRef<HTMLDivElement>(null);
  const matches = useMemo(() => {
    const f = filter.trim().toLowerCase();
    const list = f ? models.filter((m) => m.toLowerCase().includes(f)) : models;
    return list.slice(0, 300);
  }, [models, filter]);

  useEffect(() => { setActive(0); }, [filter, models]);
  useEffect(() => {
    listRef.current?.querySelector<HTMLElement>(`[data-idx="${active}"]`)?.scrollIntoView({ block: "nearest" });
  }, [active]);

  if (!models.length) {
    return (
      <Input
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder="Run Save & test to list models, or type a model id"
        className="font-mono text-xs"
        spellCheck={false}
      />
    );
  }

  const onKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "ArrowDown") { e.preventDefault(); setActive((i) => Math.min(i + 1, matches.length - 1)); }
    else if (e.key === "ArrowUp") { e.preventDefault(); setActive((i) => Math.max(i - 1, 0)); }
    else if (e.key === "Enter") {
      e.preventDefault();
      if (matches[active]) onChange(matches[active]);
      else if (filter.trim()) onChange(filter.trim());
    }
  };

  return (
    <div className="space-y-1.5">
      <div className="flex items-center gap-2 text-xs">
        <span className="text-fg-muted">Selected:</span>
        {value ? <span className="font-mono text-fg">{value}</span> : <span className="text-warn">none</span>}
      </div>
      <div className="rounded-md border border-border bg-surface">
        <div className="flex items-center gap-2 border-b border-border px-2.5">
          <Search className="size-3.5 text-fg-subtle" />
          <input
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            onKeyDown={onKey}
            placeholder={`Search ${models.length} models… (↑↓ Enter)`}
            className="h-8 flex-1 bg-transparent text-xs text-fg placeholder:text-fg-subtle focus:outline-none"
            spellCheck={false}
            role="combobox"
            aria-expanded="true"
            aria-controls="lf-model-list"
            aria-label="Search models"
          />
        </div>
        <div ref={listRef} id="lf-model-list" role="listbox" className="max-h-44 overflow-y-auto py-1">
          {matches.length === 0 ? (
            <div className="px-3 py-2 text-xs text-fg-muted">
              No match.{filter.trim() && <> Press Enter to use <span className="font-mono text-fg">{filter.trim()}</span> anyway.</>}
            </div>
          ) : (
            matches.map((m, i) => (
              <button
                key={m}
                type="button"
                role="option"
                aria-selected={m === value}
                data-idx={i}
                tabIndex={-1}
                onMouseEnter={() => setActive(i)}
                onClick={() => onChange(m)}
                className={clsx(
                  "block w-full truncate px-3 py-1 text-left font-mono text-xs",
                  i === active ? "bg-surface-2 text-fg" : "text-fg-muted",
                  m === value && "font-semibold text-accent",
                )}
              >
                {m}
              </button>
            ))
          )}
        </div>
      </div>
    </div>
  );
}
