// Settings → Hugging Face: token (kept in Windows Credential Manager), the huggingface_hub library used for
// uploads, and the default visibility of repos LabForge creates.
import { useEffect, useState, type FormEvent } from "react";
import { CheckCircle2, Download, Loader2, LogOut, UploadCloud } from "lucide-react";
import { api, errText, type HfStatus } from "../../lib/api";
import { Badge, Button, Card, ErrorNote, Field, Input, Toggle } from "../ui";
import { ExtLink, Note } from "./common";

export default function HuggingFaceSetup() {
  const [status, setStatus] = useState<HfStatus | null>(null);
  const [token, setToken] = useState("");
  const [busy, setBusy] = useState<"save" | "clear" | "install" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [installLog, setInstallLog] = useState<string | null>(null);
  const [isPrivate, setIsPrivate] = useState(true);

  const load = async () => {
    try {
      const [s, settings] = await Promise.all([api.hfStatus(), api.getSettings()]);
      setStatus(s);
      setIsPrivate(settings["hf.private"] !== false);
    } catch (e) {
      setError(errText(e));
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
    } catch (err) {
      setError(errText(err));
    } finally {
      setBusy(null);
    }
  };

  const clear = async () => {
    setBusy("clear");
    try { setStatus(await api.hfClear()); } catch (e) { setError(errText(e)); } finally { setBusy(null); }
  };

  const install = async () => {
    setBusy("install");
    setError(null);
    try {
      setInstallLog(await api.installPythonPackage("huggingface_hub"));
      await load();
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(null);
    }
  };

  const setPrivate = async (v: boolean) => {
    setIsPrivate(v);
    try { await api.setSetting("hf.private", v); } catch (e) { setError(errText(e)); }
  };

  return (
    <div className="space-y-4">
      <Card
        title={<span className="flex items-center gap-2"><span className="text-base leading-none">🤗</span> Hugging Face</span>}
        actions={status?.configured ? <Badge tone="good">Connected</Badge> : undefined}
      >
        <p className="mb-3 text-xs leading-relaxed text-fg-muted">
          Connect your account to keep every experiment reproducible on the Hub: each pushed run gets a folder
          <code className="mx-1 font-mono">runs/&lt;run id&gt;/</code> in the project's repo with the code snapshot, a run card,
          metrics, the full log and the checkpoints your script saved to <code className="font-mono">$LF_OUT</code>. The agent can
          also search Hub models, datasets and papers with your account.
        </p>
        {!status && !error && <div className="flex items-center gap-2 text-xs text-fg-muted"><Loader2 className="size-3.5 animate-spin" /> Checking…</div>}
        {status?.configured ? (
          <div className="flex items-center gap-3 rounded-lg bg-surface-2/70 px-3 py-2.5">
            <CheckCircle2 className="size-4 shrink-0 text-good" />
            <div className="min-w-0 flex-1 text-sm">
              Signed in as <span className="font-medium text-fg">{status.user ?? "your account"}</span>
              <div className="text-[11px] text-fg-muted">The token is stored in Windows Credential Manager, never in LabForge's database.</div>
            </div>
            <Button size="sm" variant="ghost" loading={busy === "clear"} onClick={() => void clear()}>
              {busy !== "clear" && <LogOut className="size-3.5" />} Disconnect
            </Button>
          </div>
        ) : status && (
          <form onSubmit={save} className="space-y-2">
            <Field
              label="Access token"
              hint={<>Create one at <ExtLink href="https://huggingface.co/settings/tokens">huggingface.co/settings/tokens</ExtLink> with the <b>Write</b> role (needed to create repos and upload).</>}
            >
              <Input type="password" value={token} onChange={(e) => setToken(e.target.value)} placeholder="hf_…" autoComplete="off" spellCheck={false} />
            </Field>
            <div className="flex justify-end">
              <Button type="submit" variant="primary" size="sm" loading={busy === "save"} disabled={!token.trim()}>Connect</Button>
            </div>
          </form>
        )}
        <ErrorNote error={error} />
      </Card>

      <Card title={<span className="flex items-center gap-2"><UploadCloud className="size-4 text-fg-muted" /> Uploads</span>}>
        <div className="space-y-3">
          <div className="flex items-center gap-3">
            <div className="min-w-0 flex-1">
              <div className="text-sm text-fg">huggingface_hub library</div>
              <div className="text-[11px] text-fg-muted">
                Uploads run with <code className="font-mono">huggingface_hub</code> in your Python, which handles large checkpoints (Xet / LFS).
              </div>
            </div>
            {status?.libInstalled ? (
              <Badge tone="good">v{status.libVersion}</Badge>
            ) : (
              <Button size="sm" variant="secondary" loading={busy === "install"} onClick={() => void install()}>
                {busy !== "install" && <Download className="size-3.5" />} Install
              </Button>
            )}
          </div>
          {installLog && <pre className="max-h-40 overflow-auto rounded bg-surface-2 p-2 font-mono text-[10px] text-fg-muted">{installLog.split("\n").slice(-12).join("\n")}</pre>}
          <label className="flex items-center gap-3">
            <span className="min-w-0 flex-1">
              <span className="block text-sm text-fg">Create private repos</span>
              <span className="block text-[11px] text-fg-muted">New project repos are private unless you turn this off. Existing repos keep their visibility.</span>
            </span>
            <Toggle checked={isPrivate} onChange={(v) => void setPrivate(v)} label="Create private repos" />
          </label>
          <Note>
            Each project pushes to <code className="font-mono">{status?.user ?? "you"}/labforge-&lt;project&gt;</code> unless you set a repo in
            Project settings, where you can also turn on automatic pushes for successful runs. Runs on Kaggle are pushed from this PC after their
            outputs are downloaded, so your token never goes into a notebook.
          </Note>
        </div>
      </Card>
    </div>
  );
}
