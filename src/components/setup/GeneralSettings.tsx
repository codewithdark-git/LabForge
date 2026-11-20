import { useEffect, useState, type FormEvent } from "react";
import { FolderOpen, Laptop, Loader2, Moon, RotateCcw, ShieldCheck, Sun } from "lucide-react";
import { open } from "@tauri-apps/plugin-dialog";
import { api, errText } from "../../lib/api";
import { useApp } from "../../lib/store";
import { Button, Card, ErrorNote, Field, Input, Tabs } from "../ui";
import SystemCheck from "./SystemCheck";
import { Section, systemReportCache } from "./common";

type Theme = "system" | "light" | "dark";

export function applyTheme(theme: Theme) {
  if (theme === "system") delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = theme;
}

/** Theme, Python interpreter, system check, re-run wizard, privacy note. */
export default function GeneralSettings() {
  const setView = useApp((s) => s.setView);
  const [settings, setSettings] = useState<Record<string, unknown> | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [theme, setTheme] = useState<Theme>("system");
  const [themeError, setThemeError] = useState<string | null>(null);
  const [pyPath, setPyPath] = useState("");
  const [pySaved, setPySaved] = useState("");
  const [pyBusy, setPyBusy] = useState(false);
  const [pyError, setPyError] = useState<string | null>(null);
  const [pyMsg, setPyMsg] = useState<string | null>(null);
  const [checkKey, setCheckKey] = useState(0);
  const [wizardBusy, setWizardBusy] = useState(false);
  const [wizardError, setWizardError] = useState<string | null>(null);

  const load = async () => {
    setLoadError(null);
    try {
      const s = await api.getSettings();
      setSettings(s);
      const t = s["ui.theme"];
      setTheme(t === "light" || t === "dark" ? t : "system");
      const p = typeof s["python.path"] === "string" ? (s["python.path"] as string) : "";
      setPyPath(p);
      setPySaved(p);
    } catch (e) {
      setLoadError(`Could not load settings: ${errText(e)}`);
    }
  };
  useEffect(() => { void load(); }, []);

  const changeTheme = async (t: Theme) => {
    const prev = theme;
    setTheme(t);
    applyTheme(t);
    setThemeError(null);
    try {
      await api.setSetting("ui.theme", t);
    } catch (e) {
      setTheme(prev);
      applyTheme(prev);
      setThemeError(`Could not save the theme: ${errText(e)}`);
    }
  };

  const savePython = async (value: string) => {
    setPyBusy(true);
    setPyError(null);
    setPyMsg(null);
    try {
      const v = value.trim();
      await api.setSetting("python.path", v || null);
      setPyPath(v);
      setPySaved(v);
      setPyMsg(v ? "Saved. Re-checking with this interpreter…" : "Cleared. LabForge will auto-detect Python.");
      systemReportCache.clear();
      setCheckKey((k) => k + 1);
    } catch (e) {
      setPyError(`Could not save the interpreter path: ${errText(e)}`);
    } finally {
      setPyBusy(false);
    }
  };

  const browse = async () => {
    setPyError(null);
    try {
      const picked = await open({
        multiple: false,
        directory: false,
        title: "Choose python.exe",
        filters: [{ name: "Python interpreter", extensions: ["exe"] }],
      });
      if (typeof picked === "string" && picked) setPyPath(picked);
    } catch (e) {
      setPyError(`Could not open the file picker: ${errText(e)}`);
    }
  };

  const rerunWizard = async () => {
    setWizardBusy(true);
    setWizardError(null);
    try {
      await api.setSetting("onboarding.done", false);
      setView("onboarding");
    } catch (e) {
      setWizardError(`Could not restart the setup wizard: ${errText(e)}`);
      setWizardBusy(false);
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
  if (!settings) {
    return <div className="flex items-center gap-2 py-8 text-xs text-fg-muted"><Loader2 className="size-4 animate-spin" /> Loading settings…</div>;
  }

  return (
    <div className="space-y-8">
      <Section title="Appearance">
        <Card>
          <div className="flex items-center justify-between gap-4">
            <div>
              <div className="text-sm text-fg">Theme</div>
              <div className="text-xs text-fg-muted">System follows the Windows light/dark setting.</div>
            </div>
            <Tabs<Theme>
              value={theme}
              onChange={(t) => void changeTheme(t)}
              items={[
                { id: "system", label: <span className="flex items-center gap-1.5"><Laptop className="size-3.5" /> System</span> },
                { id: "light", label: <span className="flex items-center gap-1.5"><Sun className="size-3.5" /> Light</span> },
                { id: "dark", label: <span className="flex items-center gap-1.5"><Moon className="size-3.5" /> Dark</span> },
              ]}
            />
          </div>
          {themeError && <div className="mt-3"><ErrorNote error={themeError} /></div>}
        </Card>
      </Section>

      <Section title="System" description="The Python interpreter used for local runs and package installs, and what LabForge found on this PC.">
        <Card>
          <form
            className="space-y-2"
            onSubmit={(e: FormEvent) => { e.preventDefault(); void savePython(pyPath); }}
          >
            <Field label="Python interpreter" hint="Leave blank to auto-detect (python on PATH, then py -3). A venv or conda python.exe works too.">
              <div className="flex gap-2">
                <Input
                  value={pyPath}
                  onChange={(e) => { setPyPath(e.target.value); setPyMsg(null); }}
                  placeholder="Auto-detect"
                  className="font-mono text-xs"
                  spellCheck={false}
                />
                <Button type="button" onClick={() => void browse()} aria-label="Browse for python.exe"><FolderOpen className="size-3.5" /> Browse</Button>
              </div>
            </Field>
            <div className="flex items-center gap-2">
              <Button type="submit" size="sm" variant="primary" loading={pyBusy} disabled={pyPath.trim() === pySaved}>Save</Button>
              {pySaved && (
                <Button type="button" size="sm" variant="ghost" onClick={() => void savePython("")} disabled={pyBusy}>Use auto-detect</Button>
              )}
              {pyMsg && <span className="text-xs text-fg-muted">{pyMsg}</span>}
            </div>
            <ErrorNote error={pyError} />
          </form>
        </Card>
        <SystemCheck key={checkKey} />
      </Section>

      <Section title="Setup wizard" description="Walk through system check, Google, compute, providers and agents again. Nothing you configured is lost.">
        <div className="flex items-center gap-3">
          <Button onClick={() => void rerunWizard()} loading={wizardBusy}>
            {!wizardBusy && <RotateCcw className="size-3.5" />} Run setup wizard again
          </Button>
          <ErrorNote error={wizardError} />
        </div>
      </Section>

      <Section title="Data & privacy">
        <Card>
          <div className="flex gap-3">
            <ShieldCheck className="mt-0.5 size-4 shrink-0 text-good" />
            <ul className="list-disc space-y-1 pl-4 text-xs text-fg-muted">
              <li>LabForge has no server and no telemetry. Projects, chats, runs and settings live in a local SQLite database in your app data folder.</li>
              <li>API keys, Kaggle keys, Google tokens and agent secrets are stored in Windows Credential Manager, never in the database or plain files.</li>
              <li>Data leaves this PC only when you use a service: prompts go to the LLM provider or agent you chose, Kaggle and Colab runs upload your project snapshot to your own accounts, and literature search queries arXiv.</li>
              <li>Google access is limited to the drive.file scope: LabForge can see only the files it created in your Drive.</li>
            </ul>
          </div>
        </Card>
      </Section>
    </div>
  );
}
