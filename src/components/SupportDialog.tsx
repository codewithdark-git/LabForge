// Support LabForge: the dialog and the quiet version menu in the sidebar footer that opens it.
// The footer menu sits on the chrome, so its trigger uses the chrome hover / selected tones.
import { useEffect, useState } from "react";
import { getVersion } from "@tauri-apps/api/app";
import { openUrl } from "@tauri-apps/plugin-opener";
import { ChevronUp, ExternalLink, Heart, Star } from "lucide-react";
import { Button, Tooltip, cn } from "./ui";
import { Modal } from "./dialog";
import { MenuItem, Popover } from "./PermissionPicker";

/** The contribution section of the studio's support page. */
export const SUPPORT_URL = "https://xcollab.pages.dev/support#contribute";
export const REPO_URL = "https://github.com/codewithdark-git/LabForge";

export function SupportDialog({ onClose }: { onClose: () => void }) {
  return (
    <Modal
      title="Support LabForge"
      onClose={onClose}
      footer={
        <>
          <Button variant="ghost" className="mr-auto" onClick={() => void openUrl(REPO_URL)}>
            <Star className="size-3.5" /> Star on GitHub
          </Button>
          <Button variant="ghost" onClick={onClose}>Close</Button>
          <Button
            variant="primary"
            data-autofocus
            onClick={() => {
              void openUrl(SUPPORT_URL);
              onClose();
            }}
          >
            Open support page <ExternalLink className="size-3.5" />
          </Button>
        </>
      }
    >
      <p className="text-[14px] leading-relaxed text-fg">
        LabForge is free and open source, with no ads. Supporters fund its maintenance, release
        infrastructure and new features directly.
      </p>
      <p className="mt-2 text-xs leading-relaxed text-fg-muted">
        Any amount from $20, paid once. Polar handles the payment and sends you a receipt.
      </p>
    </Modal>
  );
}

/**
 * Version line in the sidebar footer. A quiet menu holds the project links: support and the
 * source on GitHub, so the footer itself stays just the version and settings.
 * It sits on the chrome, so it uses the chrome hover / selected tones.
 */
export function AppVersion({ className }: { className?: string }) {
  const [v, setV] = useState<string | null>(null);
  const [menu, setMenu] = useState(false);
  const [support, setSupport] = useState(false);
  useEffect(() => { getVersion().then(setV, () => {}); }, []);
  return (
    <>
      {/* Styled tip, hidden while the menu is open (no native title next to the other tips). */}
      <Tooltip content="Support and source" side="top" align="start" suppress={menu} className="flex min-w-0">
        <Popover
          open={menu}
          onOpenChange={setMenu}
          side="top"
          align="start"
          triggerLabel={`${v ? `LabForge v${v}` : "LabForge"}. Support and source`}
          triggerClass={cn(
            "tabular h-7 gap-1 px-2 text-[11px] text-fg-subtle hover:bg-chrome-hover hover:text-fg-muted active:bg-chrome-selected aria-expanded:bg-chrome-selected aria-expanded:text-fg-muted",
            className,
          )}
          trigger={
            <>
              <span className="truncate">{v ? `LabForge v${v}` : "LabForge"}</span>
              <ChevronUp aria-hidden className="size-3.5 shrink-0 text-fg-subtle" />
            </>
          }
          panelClass="w-56"
        >
          <MenuItem icon={<Heart />} label="Support LabForge…" onSelect={() => { setMenu(false); setSupport(true); }} />
          <MenuItem icon={<ExternalLink />} label="View source on GitHub" onSelect={() => { setMenu(false); void openUrl(REPO_URL); }} />
        </Popover>
      </Tooltip>
      {support && <SupportDialog onClose={() => setSupport(false)} />}
    </>
  );
}
