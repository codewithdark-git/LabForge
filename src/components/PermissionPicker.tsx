// Permission picker for the composer toolbar (Manual / Auto / YOLO), plus the small Popover
// primitive the composer, model picker and chat header menus share.
import { useEffect, useRef, useState, type ReactNode } from "react";
import clsx from "clsx";
import { AlertTriangle, Check, ChevronDown, FlaskConical, Shield, ShieldCheck, Zap } from "lucide-react";
import { PERMISSION_INFO, type PermissionMode } from "../lib/api";
import { Button } from "./ui";

// ---------- popover ----------

/**
 * A button that opens a floating panel. Closes on outside click and Escape (Escape is swallowed in
 * the capture phase so the approval bar and composer never see it while a menu is open).
 */
export function Popover({
  open, onOpenChange, trigger, triggerClass, triggerTitle, triggerLabel, disabled,
  side = "top", align = "start", panelClass, children,
}: {
  open: boolean; onOpenChange: (o: boolean) => void; trigger: ReactNode; triggerClass?: string;
  triggerTitle?: string; triggerLabel?: string; disabled?: boolean;
  side?: "top" | "bottom"; align?: "start" | "end"; panelClass?: string; children: ReactNode;
}) {
  const wrap = useRef<HTMLDivElement>(null);
  const btn = useRef<HTMLButtonElement>(null);
  const closeRef = useRef(onOpenChange);
  closeRef.current = onOpenChange;

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (wrap.current && !wrap.current.contains(e.target as Node)) closeRef.current(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      closeRef.current(false);
      btn.current?.focus();
    };
    document.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey, true);
    };
  }, [open]);

  useEffect(() => { if (disabled && open) onOpenChange(false); }, [disabled, open, onOpenChange]);

  return (
    <div ref={wrap} className="relative inline-flex min-w-0">
      <button
        ref={btn}
        type="button"
        disabled={disabled}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={triggerLabel}
        title={triggerTitle}
        onClick={() => onOpenChange(!open)}
        className={clsx(
          "inline-flex h-7 min-w-0 items-center gap-1.5 rounded-md px-2 text-xs transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-accent/45 disabled:cursor-not-allowed disabled:opacity-50",
          open ? "bg-surface-2 text-fg" : "text-fg-muted hover:bg-surface-2 hover:text-fg",
          triggerClass,
        )}
      >
        {trigger}
      </button>
      {open && (
        <div
          role="menu"
          className={clsx(
            "animate-lf-fade absolute z-40 rounded-lg border border-border bg-surface p-1 shadow-pop",
            side === "top" ? "bottom-full mb-1.5" : "top-full mt-1.5",
            align === "start" ? "left-0" : "right-0",
            panelClass ?? "w-72",
          )}
        >
          {children}
        </div>
      )}
    </div>
  );
}

/** One row of a Popover menu. */
export function MenuItem({
  onSelect, selected, icon, label, hint, tone, disabled,
}: {
  onSelect: () => void; selected?: boolean; icon?: ReactNode; label: ReactNode; hint?: ReactNode;
  tone?: "danger"; disabled?: boolean;
}) {
  return (
    <button
      type="button"
      role="menuitemradio"
      aria-checked={!!selected}
      disabled={disabled}
      onClick={onSelect}
      className={clsx(
        "flex w-full items-start gap-2 rounded-md px-2 py-1.5 text-left text-xs transition-colors hover:bg-surface-2 focus:outline-none focus-visible:bg-surface-2 disabled:opacity-50",
        tone === "danger" ? "text-danger" : "text-fg",
      )}
    >
      {icon && <span className="mt-px shrink-0 text-fg-muted">{icon}</span>}
      <span className="min-w-0 flex-1">
        <span className="block font-medium">{label}</span>
        {hint && <span className="mt-0.5 block leading-snug text-fg-muted">{hint}</span>}
      </span>
      <Check className={clsx("mt-px size-3.5 shrink-0 text-accent", !selected && "invisible")} />
    </button>
  );
}

// ---------- permission picker ----------

/** Map any stored value (including legacy "full" / "bypass") to the three modes. */
export function normalizePermission(m?: string | null): PermissionMode {
  const v = (m ?? "").trim().toLowerCase();
  if (v === "auto") return "auto";
  if (v === "yolo" || v === "full" || v === "bypass") return "yolo";
  if (v === "autoresearch") return "autoresearch";
  return "ask";
}

const ICONS: Record<PermissionMode, typeof Shield> = { ask: Shield, auto: ShieldCheck, yolo: Zap, autoresearch: FlaskConical };
const ORDER: PermissionMode[] = ["ask", "auto", "yolo"];

// Chats whose YOLO warning was confirmed this session (also remembered per chat in localStorage).
const yoloOk = new Set<string>();
function yoloConfirmed(chatId: string) {
  if (yoloOk.has(chatId)) return true;
  try { return localStorage.getItem(`lf.yolo.${chatId}`) === "1"; } catch { return false; }
}
function rememberYolo(chatId: string) {
  yoloOk.add(chatId);
  try { localStorage.setItem(`lf.yolo.${chatId}`, "1"); } catch { /* ignore */ }
}

// Modes of the local agent CLIs (agents/external.rs norm_perm). Shown read-only: they are not the
// built-in agent's Manual / Auto / YOLO and must not be rewritten as those.
const EXTERNAL_MODES: Record<string, { label: string; hint: string; icon: typeof Shield }> = {
  ask: { label: "Ask first", hint: "File edits are allowed; other actions need approval.", icon: Shield },
  auto: { label: "Sandboxed", hint: "Works on its own inside a sandbox or allowlist.", icon: ShieldCheck },
  full: { label: "Full access", hint: "No sandbox and no approvals.", icon: Zap },
  plan: { label: "Plan only", hint: "Reads and plans; does not change files.", icon: Shield },
};
const EXTERNAL_ALIASES: Record<string, string> = {
  default: "ask", acceptedits: "ask", manual: "ask", yolo: "full", bypass: "full", "read-only": "plan", readonly: "plan",
};

function ExternalMode({ value }: { value: string }) {
  const raw = (value ?? "").trim();
  const key = EXTERNAL_ALIASES[raw.toLowerCase()] ?? raw.toLowerCase();
  const info = EXTERNAL_MODES[key];
  const I = info?.icon ?? Shield;
  const label = info?.label ?? (raw || "Default");
  return (
    <span
      className={clsx("inline-flex h-7 items-center gap-1.5 px-2 text-xs text-fg-muted", key === "full" && "text-warn")}
      title={`Permissions: ${label}.${info ? ` ${info.hint}` : ""} Set by this chat's local agent.`}
    >
      <I className="size-3.5 shrink-0" />
      <span>{label}</span>
    </span>
  );
}

export default function PermissionPicker({
  chatId, value, onChange, disabled, builtin = true, pendingCount = 0,
}: {
  chatId: string; value: string; onChange: (m: PermissionMode) => void; disabled?: boolean;
  /** False for local agent chats: their own mode is shown read-only. */
  builtin?: boolean;
  /** Tool calls waiting for approval right now (switching to YOLO approves them). */
  pendingCount?: number;
}) {
  const mode = normalizePermission(value);
  const [open, setOpen] = useState(false);
  const [confirming, setConfirming] = useState<false | "yolo" | "autoresearch">(false);
  const Icon = ICONS[mode];

  useEffect(() => { if (!open) setConfirming(false); }, [open]);

  if (!builtin) return <ExternalMode value={value} />;

  const pick = (m: PermissionMode) => {
    if (m === mode) return setOpen(false);
    if (m === "yolo" && !yoloConfirmed(chatId)) return setConfirming("yolo");
    if (m === "autoresearch" && !yoloConfirmed(`ar.${chatId}`)) return setConfirming("autoresearch");
    if (m === "yolo") rememberYolo(chatId);
    onChange(m);
    setOpen(false);
  };

  return (
    <Popover
      open={open}
      onOpenChange={setOpen}
      disabled={disabled}
      triggerLabel={`Permissions: ${PERMISSION_INFO[mode].label}`}
      triggerTitle={`Permissions: ${PERMISSION_INFO[mode].label}. ${PERMISSION_INFO[mode].hint}`}
      triggerClass={mode === "yolo" ? "text-warn hover:text-warn" : mode === "autoresearch" ? "text-accent hover:text-accent" : undefined}
      trigger={<><Icon className="size-3.5 shrink-0" /><span>{PERMISSION_INFO[mode].label}</span><ChevronDown className="size-3 shrink-0 opacity-60" /></>}
      panelClass="w-80"
    >
      {confirming === "autoresearch" ? (
        <div className="space-y-2.5 p-2">
          <div className="flex items-start gap-2">
            <FlaskConical className="mt-px size-4 shrink-0 text-accent" />
            <div className="text-xs leading-relaxed text-fg">
              <div className="font-medium">Start AutoResearch in this chat?</div>
              <div className="mt-1 text-fg-muted">
                The agent works on its own toward the project's research goal: it proposes an idea, edits the code,
                launches a run, keeps or discards it by the goal metric, and repeats. Edits inside the project and runs of
                a project script (like <code>python train.py</code>) go ahead without asking, up to the experiment budget
                on the Research page. In a local project those runs execute code the agent wrote on this PC. Shell
                commands and any other run command still ask. Kaggle GPUs are used only if you allowed them there.
              </div>
            </div>
          </div>
          <div className="flex justify-end gap-1.5">
            <Button size="sm" variant="ghost" onClick={() => setConfirming(false)}>Cancel</Button>
            <Button size="sm" variant="primary" onClick={() => { rememberYolo(`ar.${chatId}`); onChange("autoresearch"); setOpen(false); }}>
              <FlaskConical className="size-3.5" /> Turn on AutoResearch
            </Button>
          </div>
        </div>
      ) : confirming ? (
        <div className="space-y-2.5 p-2">
          <div className="flex items-start gap-2">
            <AlertTriangle className="mt-px size-4 shrink-0 text-warn" />
            <div className="text-xs leading-relaxed text-fg">
              <div className="font-medium">Turn on YOLO for this chat?</div>
              <div className="mt-1 text-fg-muted">
                The agent will edit files, run any shell command on this PC and start Kaggle GPU runs without asking you.
                Use it only for a project you can restore (for example, one in git).
              </div>
              {pendingCount > 0 && (
                <div className="mt-1 font-medium text-warn">
                  The request waiting now will be approved too.
                </div>
              )}
            </div>
          </div>
          <div className="flex justify-end gap-1.5">
            <Button size="sm" variant="ghost" onClick={() => setConfirming(false)}>Cancel</Button>
            <Button size="sm" variant="danger" onClick={() => { rememberYolo(chatId); onChange("yolo"); setOpen(false); }}>
              <Zap className="size-3.5" /> Turn on YOLO
            </Button>
          </div>
        </div>
      ) : (
        <>
          <div className="px-2 pb-1 pt-1.5 text-[11px] font-medium text-fg-subtle">What the agent may do without asking</div>
          {pendingCount > 0 && (
            <div className="px-2 pb-1 text-[11px] leading-snug text-fg-muted">
              YOLO also approves the request waiting now. Auto applies from the next request.
            </div>
          )}
          {ORDER.map((m) => {
            const I = ICONS[m];
            return (
              <MenuItem
                key={m}
                selected={m === mode}
                onSelect={() => pick(m)}
                icon={<I className={clsx("size-3.5", m === "yolo" && "text-warn")} />}
                label={PERMISSION_INFO[m].label}
                hint={PERMISSION_INFO[m].hint}
              />
            );
          })}
          <div className="mx-2 my-1 border-t border-border" />
          <div className="px-2 pb-1 pt-1 text-[11px] font-medium text-fg-subtle">Autonomous</div>
          <MenuItem
            selected={mode === "autoresearch"}
            onSelect={() => pick("autoresearch")}
            icon={<FlaskConical className="size-3.5 text-accent" />}
            label={PERMISSION_INFO.autoresearch.label}
            hint={PERMISSION_INFO.autoresearch.hint}
          />
        </>
      )}
    </Popover>
  );
}
