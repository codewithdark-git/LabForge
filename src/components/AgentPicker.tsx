// Which agent a new chat talks to: Labmoss's own, or an installed agent CLI. Fixed once the chat has messages.
import { useEffect, useState } from "react";
import { Bot, ChevronDown } from "lucide-react";
import type { AgentId, AgentInfo } from "../lib/api";
import { agentLabel } from "../lib/labels";
import { useApp } from "../lib/store";
import { MenuItem, MenuLabel, MenuSeparator, Popover } from "./PermissionPicker";
import { agentsCache } from "./setup/common";

// One unified agent for new chats. Older "mlintern" chats keep working (and keep their badge): they are
// the same agent with the full ML workflow.
const OWN: { id: AgentId; label: string; hint: string }[] = [
  { id: "builtin", label: "Labmoss", hint: "Research, code, ML training and Hub, on your model provider." },
];

export default function AgentPicker({ value, onChange, disabled }: { value: AgentId; onChange: (id: AgentId) => void; disabled?: boolean }) {
  const [open, setOpen] = useState(false);
  const [agents, setAgents] = useState<AgentInfo[] | null>(null);
  useEffect(() => { if (open) agentsCache.get().then(setAgents, () => setAgents([])); }, [open]);
  const label = OWN.find((o) => o.id === value)?.label ?? agentLabel(value);
  const usable = (agents ?? []).filter((a) => a.installed && a.enabled);
  const pick = (id: AgentId) => { setOpen(false); if (id !== value) onChange(id); };
  return (
    <Popover
      open={open}
      onOpenChange={setOpen}
      disabled={disabled}
      triggerLabel={`Agent: ${label}`}
      trigger={<><Bot className="size-3.5 shrink-0" /><span className="truncate">{label}</span><ChevronDown className="size-3 shrink-0 opacity-60" /></>}
      panelClass="w-80"
    >
      {OWN.map((o) => <MenuItem key={o.id} selected={o.id === value} onSelect={() => pick(o.id)} label={o.label} hint={o.hint} />)}
      <MenuSeparator />
      <MenuLabel>On this PC, with their own sign-in</MenuLabel>
      {agents === null && <div className="px-2 py-1 text-xs text-fg-subtle">Looking for installed agents…</div>}
      {usable.map((a) => <MenuItem key={a.id} selected={a.id === value} onSelect={() => pick(a.id)} label={a.name} hint={a.model ?? (a.version ? `Version ${a.version}` : undefined)} />)}
      {agents !== null && !usable.length && <div className="px-2 py-1 text-xs text-fg-subtle">None installed or turned on.</div>}
      <MenuItem onSelect={() => { setOpen(false); useApp.getState().openSettings("agents"); }} label="Set up agents…" />
    </Popover>
  );
}
