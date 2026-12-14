// Settings → General → Data for runs: where datasets are kept and whether local commands get the saved accounts.
import { useEffect, useState } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import { api, errText } from "../../lib/api";
import { Button, ErrorNote, SettingGroup, SettingRow, Toggle, formatMb } from "../ui";
import { TextButton } from "./common";

export default function DataSettings({ settings }: { settings: Record<string, unknown> }) {
  const [dir, setDir] = useState<{ path: string; free: number | null } | null>(null);
  const [custom, setCustom] = useState(typeof settings["datasets.dir"] === "string" && !!settings["datasets.dir"]);
  const [dirError, setDirError] = useState<string | null>(null);
  const [pass, setPass] = useState(settings["compute.passTokens"] !== false);
  const [passError, setPassError] = useState<string | null>(null);

  const load = () => api.datasetsDir().then(setDir, (e) => setDirError(`Could not read the datasets folder: ${errText(e)}`));
  useEffect(() => { void load(); }, []);

  const saveDir = async (path: string | null) => {
    setDirError(null);
    try {
      await api.setSetting("datasets.dir", path);
      setCustom(!!path);
      await load();
    } catch (e) {
      setDirError(`Could not save the folder: ${errText(e)}`);
    }
  };

  const change = async () => {
    setDirError(null);
    try {
      const picked = await open({ directory: true, multiple: false, title: "Choose the datasets folder", defaultPath: dir?.path });
      if (typeof picked === "string" && picked) await saveDir(picked);
    } catch (e) {
      setDirError(`Could not open the folder picker: ${errText(e)}`);
    }
  };

  const changePass = async (v: boolean) => {
    setPass(v);
    setPassError(null);
    try {
      await api.setSetting("compute.passTokens", v);
    } catch (e) {
      setPass(!v);
      setPassError(`Could not save this setting: ${errText(e)}`);
    }
  };

  return (
    <SettingGroup title="Data for runs">
      <SettingRow
        label="Datasets folder"
        description={dir
          ? <><span className="break-all font-mono">{dir.path}</span>{dir.free != null && <span className="tabular"> · {formatMb(dir.free / 1048576)} free</span>}</>
          : "Loading"}
        below={(custom || dirError) && (
          <>
            {custom && (
              <p className="text-xs text-fg-subtle">
                Data in the previous folder stays there. <TextButton onClick={() => void saveDir(null)}>Use the default folder</TextButton>
              </p>
            )}
            <ErrorNote error={dirError} />
          </>
        )}
      >
        <Button type="button" size="sm" onClick={() => void change()}>Change…</Button>
      </SettingRow>
      <SettingRow
        label="Use my accounts in local runs"
        description="Scripts on this PC can load your private Hugging Face and Kaggle data without a login. The tokens are hidden in logs."
        below={passError && <ErrorNote error={passError} />}
      >
        <Toggle checked={pass} onChange={(v) => void changePass(v)} label="Use my accounts in local runs" />
      </SettingRow>
    </SettingGroup>
  );
}
