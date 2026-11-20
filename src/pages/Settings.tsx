import { useApp, type SettingsTab } from "../lib/store";
import { PageHeader, Tabs } from "../components/ui";
import GeneralSettings from "../components/setup/GeneralSettings";
import GoogleSetup from "../components/setup/GoogleSetup";
import ComputeSetup from "../components/setup/ComputeSetup";
import ProvidersSetup from "../components/setup/ProvidersSetup";
import AgentsSetup from "../components/setup/AgentsSetup";
import { GOOGLE_ENABLED, LOCAL_AGENTS_ENABLED } from "../lib/features";

const ALL_TABS: { id: SettingsTab; label: string; subtitle: string }[] = [
  { id: "general", label: "General", subtitle: "Appearance, Python interpreter, system check and privacy." },
  { id: "google", label: "Google", subtitle: "Sign in with Google to run experiments on Colab through your Drive." },
  { id: "compute", label: "Compute", subtitle: GOOGLE_ENABLED ? "Where experiments run: this PC, Kaggle or Google Colab." : "Where experiments run: this PC or Kaggle." },
  { id: "providers", label: "LLM providers", subtitle: "OpenAI-compatible endpoints for the built-in LabForge Agent." },
  { id: "agents", label: "Local agents", subtitle: "Claude Code, Codex, Pi and OpenCode installed on this PC." },
];
const TABS = ALL_TABS.filter((t) => (LOCAL_AGENTS_ENABLED || t.id !== "agents") && (GOOGLE_ENABLED || t.id !== "google"));

export default function Settings() {
  const tab = useApp((s) => s.settingsTab);
  const openSettings = useApp((s) => s.openSettings);
  const current = TABS.find((t) => t.id === tab) ?? TABS[0];

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <PageHeader
        title="Settings"
        subtitle={current.subtitle}
        actions={<Tabs<SettingsTab> value={current.id} onChange={(t) => openSettings(t)} items={TABS.map((t) => ({ id: t.id, label: t.label }))} />}
      />
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto max-w-3xl px-6 py-6">
          {current.id === "general" && <GeneralSettings />}
          {GOOGLE_ENABLED && current.id === "google" && <GoogleSetup />}
          {current.id === "compute" && <ComputeSetup onGoToGoogle={() => openSettings("google")} />}
          {current.id === "providers" && <ProvidersSetup />}
          {LOCAL_AGENTS_ENABLED && current.id === "agents" && <AgentsSetup />}
        </div>
      </div>
    </div>
  );
}
