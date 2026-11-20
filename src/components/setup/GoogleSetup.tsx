import { useEffect, useRef, useState, type FormEvent } from "react";
import { ChevronDown, ChevronRight, Loader2, LogOut, ShieldCheck } from "lucide-react";
import { api, errText, type GoogleStatus } from "../../lib/api";
import { Badge, Button, Card, ErrorNote, Field, Input } from "../ui";
import { ExtLink, Note } from "./common";

const CREDENTIALS_URL = "https://console.cloud.google.com/apis/credentials";
const DRIVE_API_URL = "https://console.cloud.google.com/apis/library/drive.googleapis.com";
const CONSENT_URL = "https://console.cloud.google.com/apis/credentials/consent";
const PROJECT_URL = "https://console.cloud.google.com/projectcreate";

/** Google OAuth client setup + sign-in (used for the Colab backend via Drive). */
export default function GoogleSetup({ onChange }: { onChange?: (s: GoogleStatus) => void }) {
  const [status, setStatus] = useState<GoogleStatus | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<"save" | "signin" | "signout" | null>(null);
  const [editing, setEditing] = useState(false);
  const [guideOpen, setGuideOpen] = useState(false);
  const [clientId, setClientId] = useState("");
  const [clientSecret, setClientSecret] = useState("");
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const mounted = useRef(true);
  useEffect(() => () => { mounted.current = false; }, []);

  const apply = (s: GoogleStatus) => {
    if (!mounted.current) return;
    setStatus(s);
    onChangeRef.current?.(s);
  };

  const load = async () => {
    setLoadError(null);
    try {
      const s = await api.googleStatus();
      apply(s);
      if (!s.clientConfigured) setGuideOpen(true);
    } catch (e) {
      setLoadError(`Could not read the Google sign-in status: ${errText(e)}`);
    }
  };
  useEffect(() => { void load(); }, []);

  const importClientFile = async () => {
    setError(null);
    const { open } = await import("@tauri-apps/plugin-dialog");
    const picked = await open({
      multiple: false,
      directory: false,
      title: "Choose the client_secret_….json file from Google Cloud Console",
      filters: [{ name: "Google OAuth client", extensions: ["json"] }],
    });
    if (typeof picked !== "string") return;
    setBusy("save");
    try {
      const s = await api.googleImportClient(picked);
      apply(s);
      setEditing(false);
      setClientId("");
      setClientSecret("");
    } catch (err) {
      setError(errText(err));
    } finally {
      if (mounted.current) setBusy(null);
    }
  };

  const saveClient = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    setBusy("save");
    try {
      const s = await api.googleSetClient(clientId.trim(), clientSecret.trim() || undefined);
      apply(s);
      setEditing(false);
      setClientSecret("");
    } catch (err) {
      setError(errText(err));
    } finally {
      if (mounted.current) setBusy(null);
    }
  };

  const signIn = async () => {
    setError(null);
    setBusy("signin");
    try {
      apply(await api.googleSignIn());
    } catch (err) {
      if (mounted.current) setError(`Sign-in did not complete: ${errText(err)}`);
    } finally {
      if (mounted.current) setBusy(null);
    }
  };

  const signOut = async () => {
    setError(null);
    setBusy("signout");
    try {
      apply(await api.googleSignOut());
    } catch (err) {
      setError(`Could not sign out: ${errText(err)}`);
    } finally {
      if (mounted.current) setBusy(null);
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
  if (!status) {
    return (
      <div className="flex items-center gap-2 py-8 text-xs text-fg-muted">
        <Loader2 className="size-4 animate-spin" /> Checking Google sign-in…
      </div>
    );
  }

  const showClientForm = !status.clientConfigured || editing;

  return (
    <div className="space-y-4">
      <Note tone="info">
        <div className="flex gap-2">
          <ShieldCheck className="mt-0.5 size-4 shrink-0 text-accent" />
          <div className="space-y-1">
            <p className="text-fg">Optional. Google sign-in powers the Colab backend.</p>
            <p>
              LabForge uploads each Colab run to a <span className="font-mono">LabForge/</span> folder in your Google Drive and reads the
              logs back from there. It asks only for the <span className="font-mono">drive.file</span> scope, so it can see only the files
              it creates, never the rest of your Drive. Tokens stay in Windows Credential Manager on this PC.
            </p>
          </div>
        </div>
      </Note>

      <ErrorNote error={error} />

      {status.signedIn ? (
        <Card>
          <div className="flex items-center gap-3">
            <Avatar status={status} />
            <div className="min-w-0 flex-1">
              <div className="truncate text-sm font-medium text-fg">{status.name || "Google account"}</div>
              <div className="truncate text-xs text-fg-muted">{status.email}</div>
            </div>
            <Badge tone="good">Signed in</Badge>
            <Button size="sm" variant="ghost" onClick={() => void signOut()} loading={busy === "signout"}>
              {busy !== "signout" && <LogOut className="size-3.5" />} Sign out
            </Button>
          </div>
        </Card>
      ) : status.clientConfigured && !editing ? (
        <Card
          title="Sign in"
          actions={
            <Button size="sm" variant="ghost" onClick={() => { setClientId(status.builtIn ? "" : status.clientId ?? ""); setEditing(true); }} disabled={busy === "signin"}>
              {status.builtIn ? "Use my own OAuth client" : "Change OAuth client"}
            </Button>
          }
        >
          <div className="space-y-3">
            <p className="text-xs text-fg-muted">
              {status.builtIn ? (
                <>Sign in opens your browser; choose your Google account, approve access, and come back.</>
              ) : (
                <>
                  OAuth client <span className="font-mono text-fg">{shortId(status.clientId)}</span> is configured. Sign in opens your browser;
                  approve access there and come back.
                </>
              )}
            </p>
            {busy === "signin" ? (
              <div className="flex items-center gap-2 rounded-md border border-accent/30 bg-accent/5 px-3 py-2 text-sm text-fg" role="status">
                <Loader2 className="size-4 animate-spin text-accent" />
                Finish signing in in your browser…
                <span className="ml-auto text-xs text-fg-subtle">times out after 5 minutes</span>
              </div>
            ) : (
              <Button variant="primary" onClick={() => void signIn()}>Sign in with Google</Button>
            )}
            {!status.builtIn && <p className="text-[11px] text-fg-subtle">
              Seeing “Google hasn’t verified this app”? That is expected for your own OAuth client in testing mode: choose Continue. If
              access is blocked, add your account as a test user on the{" "}
              <ExtLink href={CONSENT_URL}>OAuth consent screen</ExtLink>.
            </p>}
          </div>
        </Card>
      ) : null}

      {showClientForm && !status.signedIn && (
        <>
          <Guide open={guideOpen} onToggle={() => setGuideOpen((v) => !v)} />
          <Card title={editing ? "Change OAuth client" : "Your OAuth client"}>
            <form className="space-y-3" onSubmit={saveClient}>
              <div className="flex flex-wrap items-center gap-2 rounded-md border border-border bg-surface-2 px-3 py-2.5">
                <Button type="button" variant="primary" onClick={() => void importClientFile()} loading={busy === "save"}>
                  Import client_secret.json
                </Button>
                <span className="text-xs text-fg-muted">The file Google Cloud Console downloads for a Desktop-app client. Or enter the values below.</span>
              </div>
              <Field label="Client ID" hint="Ends with .apps.googleusercontent.com">
                <Input
                  value={clientId}
                  onChange={(e) => setClientId(e.target.value)}
                  placeholder="1234567890-abc123.apps.googleusercontent.com"
                  spellCheck={false}
                  autoComplete="off"
                  autoFocus={editing}
                  required
                />
              </Field>
              <Field label="Client secret" hint="Desktop-app clients come with a secret; it is stored in Windows Credential Manager.">
                <Input
                  type="password"
                  value={clientSecret}
                  onChange={(e) => setClientSecret(e.target.value)}
                  placeholder="GOCSPX-…"
                  spellCheck={false}
                  autoComplete="off"
                />
              </Field>
              <div className="flex items-center gap-2">
                <Button type="submit" variant="primary" loading={busy === "save"} disabled={!clientId.trim()}>Save client</Button>
                {editing && <Button type="button" variant="ghost" onClick={() => { setEditing(false); setError(null); }}>Cancel</Button>}
              </div>
              {editing && (
                <p className="text-[11px] text-fg-subtle">Switching to a different client signs you out, because tokens belong to the client that issued them.</p>
              )}
            </form>
          </Card>
        </>
      )}
    </div>
  );
}

function shortId(id?: string | null) {
  if (!id) return "(built in)";
  const head = id.split(".apps.googleusercontent.com")[0];
  return head.length > 24 ? `${head.slice(0, 12)}…${head.slice(-8)}` : head;
}

function Avatar({ status }: { status: GoogleStatus }) {
  const [broken, setBroken] = useState(false);
  const initials = (status.name || status.email || "?")
    .split(/[\s@.]+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((w) => w[0]!.toUpperCase())
    .join("");
  if (status.picture && !broken) {
    return (
      <img
        src={status.picture}
        alt=""
        referrerPolicy="no-referrer"
        onError={() => setBroken(true)}
        className="size-10 shrink-0 rounded-full border border-border object-cover"
      />
    );
  }
  return (
    <div className="flex size-10 shrink-0 items-center justify-center rounded-full bg-accent/15 text-sm font-semibold text-accent">{initials}</div>
  );
}

function Guide({ open, onToggle }: { open: boolean; onToggle: () => void }) {
  return (
    <div className="rounded-lg border border-border bg-surface">
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={open}
        className="flex w-full items-center gap-2 rounded-lg px-4 py-3 text-left text-sm font-medium text-fg hover:bg-surface-2 focus:outline-none focus-visible:ring-2 focus-visible:ring-accent/40"
      >
        {open ? <ChevronDown className="size-4 text-fg-muted" /> : <ChevronRight className="size-4 text-fg-muted" />}
        How to create a Google OAuth client (about 5 minutes, free)
      </button>
      {open && (
        <ol className="list-decimal space-y-2.5 border-t border-border py-3 pl-9 pr-4 text-xs text-fg-muted marker:text-fg-subtle">
          <li>
            Open the <ExtLink href={PROJECT_URL}>Google Cloud Console</ExtLink> and create a project (any name, e.g. “LabForge”). Make sure
            it is selected in the top bar.
          </li>
          <li>
            Enable the <ExtLink href={DRIVE_API_URL}>Google Drive API</ExtLink> for that project.
          </li>
          <li>
            Set up the <ExtLink href={CONSENT_URL}>OAuth consent screen</ExtLink>: user type <b className="text-fg">External</b>, fill in the
            app name and your email. Under <b className="text-fg">Test users</b>, add your own Google account. Under scopes, add{" "}
            <span className="font-mono text-fg">…/auth/drive.file</span> (you can leave the app in Testing mode).
          </li>
          <li>
            Go to <ExtLink href={CREDENTIALS_URL}>Credentials</ExtLink> → <b className="text-fg">Create credentials</b> →{" "}
            <b className="text-fg">OAuth client ID</b>, application type <b className="text-fg">Desktop app</b>.
          </li>
          <li>Copy the <b className="text-fg">Client ID</b> and <b className="text-fg">Client secret</b> into the fields below, then Save and Sign in.</li>
        </ol>
      )}
    </div>
  );
}
