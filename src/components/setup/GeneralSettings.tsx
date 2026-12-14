import { useEffect, useState, type FormEvent } from "react";
import { FolderOpen } from "lucide-react";
import { open } from "@tauri-apps/plugin-dialog";
import { isPermissionGranted, requestPermission, sendNotification } from "@tauri-apps/plugin-notification";
import { api, errText } from "../../lib/api";
import { useApp } from "../../lib/store";
import { Button, SettingGroup, ErrorNote, Input, Segmented, SettingRow, Toggle } from "../ui";
import DataSettings, { WebSearchSettings } from "./DataSettings";
import SystemCheck from "./SystemCheck";
import { GOOGLE_ENABLED } from "../../lib/features";
import { RowsSkeleton, TextButton, systemReportCache } from "./common";

type Theme = "system" | "light" | "dark";

/** Desktop notifications on/off (setting "ui.notifications", default on) with a test button. */
function NotificationsRow({ initial }: { initial: boolean }) {
  const [on, setOn] = useState(initial);
  const [error, setError] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [testing, setTesting] = useState(false);

  const permit = async () => {
    try {
      if (await isPermissionGranted()) return true;
      return (await requestPermission()) === "granted";
    } catch {
      return false;
    }
  };

  const change = async (v: boolean) => {
    setOn(v);
    setError(null);
    setMsg(null);
    try {
      await api.setSetting("ui.notifications", v);
      if (v && !(await permit())) setMsg("Windows has notifications for LabForge turned off. Allow them in Settings → System → Notifications.");
    } catch (e) {
      setOn(!v);
      setError(`Could not save the notification setting: ${errText(e)}`);
    }
  };

  const test = async () => {
    setTesting(true);
    setError(null);
    setMsg(null);
    try {
      if (!(await permit())) {
        setMsg("Windows has notifications for LabForge turned off. Allow them in Settings → System → Notifications, then try again.");
        return;
      }
      sendNotification({ title: "LabForge", body: "Notifications work. You will see one when a run report arrives while LabForge is in the background." });
      setMsg("Sent. If nothing appeared, check Do not disturb in Windows.");
    } catch (e) {
      setError(`Could not send a test notification: ${errText(e)}`);
    } finally {
      setTesting(false);
    }
  };

  return (
    <SettingRow
      label="Desktop notifications"
      description="When LabForge is in the background: a run report arrives, an agent needs approval, or a run fails."
      below={(msg || error) && (
        <>
          {msg && <p className="animate-lf-fade text-xs text-fg-muted">{msg}</p>}
          <ErrorNote error={error} />
        </>
      )}
    >
      <Button size="sm" variant="secondary" onClick={() => void test()} loading={testing} disabled={!on}>Send a test</Button>
      <Toggle checked={on} onChange={(v) => void change(v)} label="Desktop notifications" />
    </SettingRow>
  );
}

export function applyTheme(theme: Theme) {
  if (theme === "system") delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = theme;
}

/** App-wide basics: theme, notifications, Python interpreter, system check, setup wizard, privacy. */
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
      setPyMsg(v ? "Saved. Checking this PC again with this interpreter." : "Cleared. LabForge will auto-detect Python.");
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
  if (!settings) return <RowsSkeleton rows={4} />;

  const pyDirty = pyPath.trim() !== pySaved;

  return (
    <div className="space-y-8">
      <SettingGroup title="Appearance">
        <SettingRow
          label="Theme"
          labelId="lf-theme-label"
          description="System follows the Windows light or dark setting."
          below={themeError && <ErrorNote error={themeError} />}
        >
          <Segmented<Theme>
            value={theme}
            onChange={(t) => void changeTheme(t)}
            labelledBy="lf-theme-label"
            items={[
              { id: "system", label: "System" },
              { id: "light", label: "Light" },
              { id: "dark", label: "Dark" },
            ]}
          />
        </SettingRow>
      </SettingGroup>

      <SettingGroup title="Notifications">
        <NotificationsRow initial={settings["ui.notifications"] !== false} />
      </SettingGroup>

      <SettingGroup title="This PC">
        <form onSubmit={(e: FormEvent) => { e.preventDefault(); void savePython(pyPath); }}>
          <SettingRow
            label="Python interpreter"
            htmlFor="lf-python"
            description="Blank auto-detects python on PATH, then py -3. A venv or conda python.exe works too."
            below={
              <>
                <div className="flex gap-2">
                  <Input
                    id="lf-python"
                    value={pyPath}
                    onChange={(e) => { setPyPath(e.target.value); setPyMsg(null); }}
                    placeholder="Auto-detect"
                    className="font-mono text-xs"
                    spellCheck={false}
                  />
                  <Button type="button" onClick={() => void browse()} aria-label="Browse for python.exe"><FolderOpen className="size-3.5" /> Browse</Button>
                  {pyDirty && <Button type="submit" loading={pyBusy}>Save</Button>}
                </div>
                {(pyMsg || (pySaved && !pyDirty)) && (
                  <div className="flex items-center gap-3 text-xs">
                    {pyMsg && <span className="animate-lf-fade text-fg-muted">{pyMsg}</span>}
                    {pySaved && !pyDirty && <TextButton onClick={() => void savePython("")} disabled={pyBusy}>Use auto-detect</TextButton>}
                  </div>
                )}
                <ErrorNote error={pyError} />
              </>
            }
          />
        </form>
        <div className="mt-2">
          <SystemCheck key={checkKey} />
        </div>
      </SettingGroup>

      <DataSettings settings={settings} />
      <WebSearchSettings />

      <SettingGroup title="Setup">
        <SettingRow
          label="Setup wizard"
          description="Walk through the setup steps again. Nothing you configured is lost."
          below={wizardError && <ErrorNote error={wizardError} />}
        >
          <Button size="sm" onClick={() => void rerunWizard()} loading={wizardBusy}>Run again</Button>
        </SettingRow>
      </SettingGroup>

      <SettingGroup title="Data and privacy">
        <ul className="space-y-2 py-1 text-xs leading-relaxed text-fg-muted">
          <li>No server and no telemetry. Projects, chats, runs and settings live in a local SQLite database in your app data folder.</li>
          <li>API keys{GOOGLE_ENABLED ? ", Kaggle keys and Google tokens are" : " and Kaggle keys are"} stored in Windows Credential Manager, never in the database or in plain files.</li>
          <li>
            Data leaves this PC only when you use a service: prompts go to the model provider you chose,
            {GOOGLE_ENABLED ? " Kaggle and Colab runs upload a copy of your project to your own accounts," : " Kaggle runs upload a copy of your project to your own Kaggle account,"}
            {" "}dataset search queries Hugging Face and Kaggle, and literature search queries arXiv.
          </li>
          {GOOGLE_ENABLED && <li>Google access is limited to the drive.file scope: LabForge sees only the files it created in your Drive.</li>}
        </ul>
      </SettingGroup>
    </div>
  );
}
