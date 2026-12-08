// Settings → Hugging Face: token (kept in Windows Credential Manager), the huggingface_hub library used for
// uploads, and the default visibility of repos LabForge creates.
import { useEffect, useRef, useState, type FormEvent } from "react";
import { Download } from "lucide-react";
import { api, errText, type HfStatus } from "../../lib/api";
import { Button, SettingGroup, ErrorNote, SecretInput, SettingRow, Status, Toggle } from "../ui";
import { ExtLink, InlineConfirm, LogBlock, RowsSkeleton } from "./common";

export default function HuggingFaceSetup() {
  const [status, setStatus] = useState<HfStatus | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [token, setToken] = useState("");
  const [busy, setBusy] = useState<"save" | "clear" | "install" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [installError, setInstallError] = useState<string | null>(null);
  const [privateError, setPrivateError] = useState<string | null>(null);
  const [clearError, setClearError] = useState<string | null>(null);
  const [confirmClear, setConfirmClear] = useState(false);
  const [installLog, setInstallLog] = useState<string | null>(null);
  const [isPrivate, setIsPrivate] = useState(true);
  const [editing, setEditing] = useState(false);
  const disconnectRef = useRef<HTMLButtonElement>(null);

  const load = async () => {
    setLoadError(null);
    try {
      const [s, settings] = await Promise.all([api.hfStatus(), api.getSettings()]);
      setStatus(s);
      setIsPrivate(settings["hf.private"] !== false);
    } catch (e) {
      setLoadError(`Could not read the Hugging Face status: ${errText(e)}`);
    }
  };
  useEffect(() => { void load(); }, []);

  const save = async (e: FormEvent) => {
    e.preventDefault();
    if (!token.trim()) return;
    setBusy("save");
    setError(null);
    try {
      setStatus(await api.hfSave(token));
      setToken("");
      setEditing(false);
    } catch (err) {
      setError(errText(err));
    } finally {
      setBusy(null);
    }
  };

  const clear = async () => {
    setBusy("clear");
    setClearError(null);
    try {
      setStatus(await api.hfClear());
      setConfirmClear(false);
    } catch (e) {
      setClearError(`Could not disconnect: ${errText(e)}`);
    } finally {
      setBusy(null);
    }
  };

  const install = async () => {
    setBusy("install");
    setInstallError(null);
    try {
      setInstallLog(await api.installPythonPackage("huggingface_hub"));
      await load();
    } catch (e) {
      setInstallError(`Install failed: ${errText(e)}`);
    } finally {
      setBusy(null);
    }
  };

  const setPrivate = async (v: boolean) => {
    setIsPrivate(v);
    setPrivateError(null);
    try {
      await api.setSetting("hf.private", v);
    } catch (e) {
      setIsPrivate(!v);
      setPrivateError(`Could not save this setting: ${errText(e)}`);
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
  if (!status) return <RowsSkeleton rows={3} />;

  return (
    <div className="space-y-8">
      <SettingGroup title="Account">
        {status.configured && !editing ? (
          <SettingRow
            label={<>Signed in as <span className="font-mono">{status.user ?? "your account"}</span></>}
            description="The token is kept in Windows Credential Manager."
          >
            <Status tone="good">Connected</Status>
            <Button size="sm" variant="ghost" onClick={() => { setError(null); setEditing(true); }}>Replace token</Button>
          </SettingRow>
        ) : (
          <form onSubmit={save} className="animate-lf-fade space-y-3 py-2.5">
            <div className="space-y-1.5">
              <label htmlFor="lf-hf-token" className="block text-xs font-medium text-fg-muted">Access token</label>
              <div className="flex gap-2">
                <SecretInput
                  id="lf-hf-token"
                  value={token}
                  onChange={(e) => setToken(e.target.value)}
                  placeholder="hf_…"
                  autoComplete="off"
                  spellCheck={false}
                  aria-label="Hugging Face access token"
                  autoFocus={editing}
                  className="min-w-0 flex-1"
                />
                {editing && <Button type="button" variant="ghost" onClick={() => { setEditing(false); setToken(""); setError(null); }}>Cancel</Button>}
                <Button type="submit" variant="primary" loading={busy === "save"} disabled={!token.trim()}>{editing ? "Replace" : "Connect"}</Button>
              </div>
              <span className="block text-xs text-fg-subtle">
                Create one with the Write role at <ExtLink href="https://huggingface.co/settings/tokens">huggingface.co/settings/tokens</ExtLink>.
              </span>
            </div>
            <ErrorNote error={error} />
          </form>
        )}
      </SettingGroup>

      <SettingGroup title="Uploads">
        <SettingRow
          label="huggingface_hub library"
          description={<>Uploads run with <code className="font-mono">huggingface_hub</code> in your Python, which handles large checkpoints.</>}
          below={(installLog || installError) && (
            <>
              <ErrorNote error={installError} />
              {installLog && <LogBlock>{installLog.split("\n").slice(-12).join("\n")}</LogBlock>}
            </>
          )}
        >
          {status.libInstalled ? (
            <Status tone="good" detail={status.libVersion ? `v${status.libVersion}` : undefined}>Installed</Status>
          ) : (
            <Button size="sm" loading={busy === "install"} onClick={() => void install()}>
              {busy !== "install" && <Download className="size-3.5" />} Install
            </Button>
          )}
        </SettingRow>
        <SettingRow
          label="Create private repos"
          description="Applies to new project repos. Existing repos keep their visibility."
          below={privateError && <ErrorNote error={privateError} />}
        >
          <Toggle checked={isPrivate} onChange={(v) => void setPrivate(v)} label="Create private repos" />
        </SettingRow>
        <p className="pt-1 text-xs leading-relaxed text-fg-subtle">
          Each project pushes runs to <code className="font-mono">{status.user ?? "you"}/labforge-&lt;project&gt;</code> unless you set a repo in
          Project settings. Kaggle runs are pushed from this PC, so your token never goes into a notebook.
        </p>
      </SettingGroup>

      {status.configured && !editing && (
        <SettingGroup>
          {confirmClear ? (
            <InlineConfirm
              className="min-h-8 py-2.5"
              question="Disconnect Hugging Face?"
              consequence="Pushes stop until you connect again."
              verb="Disconnect"
              busy={busy === "clear"}
              onConfirm={() => void clear()}
              onCancel={() => setConfirmClear(false)}
              returnFocus={() => disconnectRef.current}
            />
          ) : (
            <SettingRow
              label="Disconnect Hugging Face"
              description="Deletes the token from Windows Credential Manager. Pushes stop until you connect again."
            >
              <Button ref={disconnectRef} size="sm" variant="secondary" tone="danger" onClick={() => setConfirmClear(true)}>Disconnect…</Button>
            </SettingRow>
          )}
          <ErrorNote error={clearError} />
        </SettingGroup>
      )}
    </div>
  );
}
