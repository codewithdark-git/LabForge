import { useEffect, useState, type FormEvent } from "react";
import { Bell, FolderOpen, Gauge, Laptop, Loader2, Moon, RotateCcw, ShieldCheck, Sun } from "lucide-react";
import { open } from "@tauri-apps/plugin-dialog";
import { isPermissionGranted, requestPermission, sendNotification } from "@tauri-apps/plugin-notification";
import { api, errText } from "../../lib/api";
import { useApp } from "../../lib/store";
import { Button, Card, ErrorNote, Field, Input, Tabs, Toggle } from "../ui";
import SystemCheck from "./SystemCheck";
import { GOOGLE_ENABLED } from "../../lib/features";
import { Section, systemReportCache } from "./common";

type Theme = "system" | "light" | "dark";

const RPM_DEFAULT = 30;
const RPM_MIN = 1;
const RPM_MAX = 600;

function readRpm(v: unknown): number {
  const n = typeof v === "number" ? v : typeof v === "string" ? Number(v.trim()) : NaN;
  return Number.isFinite(n) ? Math.min(RPM_MAX, Math.max(RPM_MIN, Math.round(n))) : RPM_DEFAULT;
}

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
      setMsg("Sent. If nothing appeared, check Focus assist / Do not disturb in Windows.");
    } catch (e) {
      setError(`Could not send a test notification: ${errText(e)}`);
    } finally {
      setTesting(false);
    }
  };

  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between gap-4">
        <div className="flex min-w-0 gap-3">
          <Bell className="mt-0.5 size-4 shrink-0 text-fg-muted" aria-hidden />
          <div className="min-w-0">
            <div className="text-sm text-fg">Desktop notifications</div>
            <div className="text-xs text-fg-muted">
              While LabForge is in the background: a run report arrived in a chat, an agent is waiting for your approval, or a run failed.
            </div>
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <Button size="sm" variant="ghost" onClick={() => void test()} loading={testing} disabled={!on}>Send test</Button>
          <Toggle checked={on} onChange={(v) => void change(v)} label="Desktop notifications" />
        </div>
      </div>
      {msg && <p className="pl-7 text-xs text-fg-muted">{msg}</p>}
      {error && <div className="pl-7"><ErrorNote error={error} /></div>}
    </div>
  );
}

/** Shared LLM request rate (setting "llm.rpm", 1–600, default 30). */
function RpmRow({ initial }: { initial: number }) {
  const [saved, setSaved] = useState(initial);
  const [text, setText] = useState(String(initial));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);

  const parsed = Number(text.trim());
  const valid = text.trim() !== "" && Number.isInteger(parsed) && parsed >= RPM_MIN && parsed <= RPM_MAX;

  const save = async (value: number) => {
    setBusy(true);
    setError(null);
    setMsg(null);
    try {
      await api.setSetting("llm.rpm", value);
      setSaved(value);
      setText(String(value));
      setMsg("Saved. Applies to the next request.");
    } catch (e) {
      setError(`Could not save the request rate: ${errText(e)}`);
    } finally {
      setBusy(false);
    }
  };

  return (
    <form
      className="space-y-2"
      onSubmit={(e: FormEvent) => { e.preventDefault(); if (valid && parsed !== saved) void save(parsed); }}
    >
      <div className="flex items-start justify-between gap-4">
        <div className="flex min-w-0 gap-3">
          <Gauge className="mt-0.5 size-4 shrink-0 text-fg-muted" aria-hidden />
          <div className="min-w-0">
            <label htmlFor="lf-rpm" className="text-sm text-fg">LLM requests per minute</label>
            <div id="lf-rpm-help" className="text-xs text-fg-muted">
              One limit shared by every chat and background report. NVIDIA NIM's free tier allows about 40 requests per minute, so the
              default of 30 leaves headroom. Raise it for paid or local endpoints. When a provider still answers 429, LabForge waits and retries.
            </div>
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <Input
            id="lf-rpm"
            type="number"
            inputMode="numeric"
            min={RPM_MIN}
            max={RPM_MAX}
            step={1}
            value={text}
            onChange={(e) => { setText(e.target.value); setMsg(null); }}
            aria-describedby="lf-rpm-help"
            aria-invalid={!valid}
            className={`tabular w-20 text-right ${valid ? "" : "border-danger/60"}`}
          />
          <Button type="submit" size="sm" variant="primary" loading={busy} disabled={!valid || parsed === saved}>Save</Button>
        </div>
      </div>
      <div className="flex items-center gap-2 pl-7 text-xs">
        {!valid && <span className="text-danger">Enter a whole number from {RPM_MIN} to {RPM_MAX}.</span>}
        {valid && msg && <span className="text-fg-muted">{msg}</span>}
        {saved !== RPM_DEFAULT && (
          <button type="button" className="text-accent hover:underline" onClick={() => void save(RPM_DEFAULT)} disabled={busy}>
            Reset to {RPM_DEFAULT}
          </button>
        )}
      </div>
      <ErrorNote error={error} />
    </form>
  );
}

export function applyTheme(theme: Theme) {
  if (theme === "system") delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = theme;
}

/** App-wide basics: theme, notifications, request rate, Python interpreter, system check, setup wizard, privacy. */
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

      <Section title="Notifications and requests" description="How LabForge tells you about background work, and how often it may call your model provider.">
        <Card className="space-y-4">
          <NotificationsRow initial={settings["ui.notifications"] !== false} />
          <div className="border-t border-border" />
          <RpmRow initial={readRpm(settings["llm.rpm"])} />
        </Card>
      </Section>

      <Section title="This PC" description="The Python used for runs on this PC, and what LabForge found here.">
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

      <Section title="Setup wizard" description="Walk through the setup steps again. Nothing you configured is lost.">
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
              <li>API keys{GOOGLE_ENABLED ? ", Kaggle keys and Google tokens are" : " and Kaggle keys are"} stored in Windows Credential Manager, never in the database or plain files.</li>
              <li>
                Data leaves this PC only when you use a service: prompts go to the model provider you chose,
                {GOOGLE_ENABLED ? " Kaggle and Colab runs upload a copy of your project to your own accounts," : " Kaggle runs upload a copy of your project to your own Kaggle account,"}
                {" "}and literature search queries arXiv.
              </li>
              {GOOGLE_ENABLED && <li>Google access is limited to the drive.file scope: LabForge can see only the files it created in your Drive.</li>}
            </ul>
          </div>
        </Card>
      </Section>
    </div>
  );
}
