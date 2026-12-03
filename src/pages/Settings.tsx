// Global settings: apply to every project. Project-specific settings live in ProjectSettings.
import { useApp, type SettingsTab } from "../lib/store";
import { PageHeader, Tabs } from "../components/ui";
import GeneralSettings from "../components/setup/GeneralSettings";
import GoogleSetup from "../components/setup/GoogleSetup";
import { KaggleAccount } from "../components/setup/ComputeSetup";
import ProvidersSetup from "../components/setup/ProvidersSetup";
import AgentsSetup from "../components/setup/AgentsSetup";
import HuggingFaceSetup from "../components/setup/HuggingFaceSetup";
import { GOOGLE_ENABLED, LOCAL_AGENTS_ENABLED } from "../lib/features";

// Tab ids are fixed by the store ("compute" is the Kaggle account tab, "providers" the Models tab).
const ALL_TABS: { id: SettingsTab; label: string }[] = [
  { id: "general", label: "General" },
  { id: "providers", label: "Models" },
  { id: "compute", label: "Kaggle account" },
  { id: "huggingface", label: "Hugging Face" },
  { id: "google", label: "Google" },
  { id: "agents", label: "Local agents" },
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
        subtitle="Apply to every project"
        actions={<Tabs<SettingsTab> value={current.id} onChange={(t) => openSettings(t)} items={TABS.map((t) => ({ id: t.id, label: t.label }))} />}
      />
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto max-w-3xl px-6 pb-16 pt-6">
          {current.id === "general" && <GeneralSettings />}
          {current.id === "providers" && <ProvidersSetup />}
          {current.id === "compute" && <KaggleAccount />}
          {current.id === "huggingface" && <HuggingFaceSetup />}
          {GOOGLE_ENABLED && current.id === "google" && <GoogleSetup />}
          {LOCAL_AGENTS_ENABLED && current.id === "agents" && <AgentsSetup />}
        </div>
      </div>
    </div>
  );
}
