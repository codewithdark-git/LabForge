import { useEffect, useState } from "react";
import { getVersion } from "@tauri-apps/api/app";
import { openUrl } from "@tauri-apps/plugin-opener";
import { ExternalLink, FlaskConical, Heart, Server, Sparkles, Star, Wrench } from "lucide-react";
import { Button } from "./ui";
import { Modal } from "./ProjectDialog";

/** The contribution section of the studio's support page. */
export const SUPPORT_URL = "https://xcollab.pages.dev/support#contribute";
export const REPO_URL = "https://github.com/codewithdark-git/LabForge";

const FUNDS: [typeof Wrench, string, string][] = [
  [Wrench, "Maintenance", "Fixing bugs and keeping LabForge working as systems change"],
  [Server, "Infrastructure", "The services needed to build, test and publish"],
  [FlaskConical, "Research", "Time to try an idea properly before it ships"],
  [Sparkles, "New features", "What comes next in LabForge and the next product"],
];

/** Sidebar button: "Support us", with the supporters line underneath. Opens the dialog. */
export function SupportButton() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        className="group flex w-full items-center gap-2.5 rounded-lg border border-accent/25 bg-gradient-to-br from-accent/15 to-accent/5 px-2.5 py-2 text-left transition hover:border-accent/50 hover:from-accent/25"
      >
        <span className="grid size-7 shrink-0 place-items-center rounded-md bg-accent/20 text-accent transition group-hover:scale-105">
          <Heart className="size-3.5 fill-current" />
        </span>
        <span className="min-w-0 flex-1">
          <span className="block text-[13px] font-medium text-fg">Support us</span>
          <span className="block truncate text-[11px] text-fg-subtle">Join the supporters</span>
        </span>
      </button>
      <AppVersion />
      {open && <SupportDialog onClose={() => setOpen(false)} />}
    </>
  );
}

export function SupportDialog({ onClose }: { onClose: () => void }) {
  return (
    <Modal
      title="Support LabForge"
      onClose={onClose}
      footer={
        <>
          <button
            type="button"
            onClick={() => void openUrl(REPO_URL)}
            className="mr-auto inline-flex items-center gap-1.5 text-xs text-fg-muted hover:text-fg"
            title="Starring the repository on GitHub helps too"
          >
            <Star className="size-3.5" /> Star on GitHub
          </button>
          <Button onClick={onClose}>Not now</Button>
          <Button
            variant="primary"
            data-autofocus
            onClick={() => {
              void openUrl(SUPPORT_URL);
              onClose();
            }}
          >
            <Heart className="size-3.5 fill-current" /> Support LabForge <ExternalLink className="size-3.5" />
          </Button>
        </>
      }
    >
      <div className="flex items-start gap-3">
        <span className="grid size-10 shrink-0 place-items-center rounded-xl bg-accent/15 text-accent">
          <Heart className="size-5 fill-current" />
        </span>
        <p className="text-sm leading-relaxed text-fg-muted">
          LabForge is free, open source and has no ads. It keeps getting better because the people who use it choose to
          support the project with funds. Every contribution goes straight to development.
        </p>
      </div>

      <div className="mt-4 rounded-lg border border-border bg-bg/60 p-3">
        <div className="mb-2 text-xs font-medium text-fg-muted">What supporters fund</div>
        <ul className="grid grid-cols-2 gap-x-3 gap-y-2.5">
          {FUNDS.map(([Icon, title, detail]) => (
            <li key={title} className="flex gap-2">
              <Icon className="mt-0.5 size-3.5 shrink-0 text-accent" />
              <div>
                <div className="text-xs font-medium text-fg">{title}</div>
                <div className="text-[11px] leading-snug text-fg-muted">{detail}</div>
              </div>
            </li>
          ))}
        </ul>
      </div>

      <p className="mt-3 text-xs leading-relaxed text-fg-muted">
        Pick any amount from $20, paid once. The support page takes you through payment, which Polar processes securely
        and sends you a receipt.
      </p>
    </Modal>
  );
}

/** Quiet footer under the Support button: version and a link to the source. */
function AppVersion() {
  const [v, setV] = useState<string | null>(null);
  useEffect(() => { getVersion().then(setV, () => {}); }, []);
  return (
    <button
      type="button"
      onClick={() => void openUrl(REPO_URL)}
      className="mt-2 block w-full px-1 text-left text-[10px] text-fg-subtle transition-colors hover:text-fg-muted"
      title="Open the LabForge repository on GitHub"
    >
      LabForge{v ? ` v${v}` : ""} · Open source
    </button>
  );
}
