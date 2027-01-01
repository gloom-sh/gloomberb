import { logFailure } from "../utils/log-failure";
import { getVerifiedCloudSession } from "../api-client/verified-session";
import { ConfirmDialog } from "../components/ui/confirm-dialog";
import type { PluginRegistry } from "../plugins/registry";
import type { PanePersonalData } from "../types/plugin";
import { createShare, openLiveShareUrl } from "./api";
import { claimCaptureFlow } from "./capture-flow";
import { personalDataNotice } from "./pane-image";
import type { SharePayload } from "./payload";
import { readyToShare } from "./ready";
import { errorMessage } from "../utils/errors";
import { localizedUiError } from "../utils/ui-error-text";

/** What Share reads from a pane: the view its public link opens, and whether it shows the person's own data. */
export interface PaneShareView {
  /** The pane as its link opens it, with the fields it keeps private left out; null when it has no public view. */
  sharePayload: Extract<SharePayload, { kind: "pane" }> | null;
  /** What personal data the pane shows now; null for market data. */
  personalData: PanePersonalData | null;
}

export interface PaneShareHost extends Pick<PluginRegistry, "notify" | "promptDialog"> {
  /** Flushes what the pane is in the middle of into its settings, then reads its view. */
  readShareView(paneId: string): Promise<PaneShareView>;
  copyText(text: string): Promise<void>;
}

/** Asked before a pane that shows the person's own data gets a public link. */
async function confirmPersonalLink(host: PaneShareHost, kind: PanePersonalData): Promise<boolean> {
  const answer = await host.promptDialog<boolean>({
    closeOnClickOutside: true,
    content: (context) => (
      <ConfirmDialog
        {...context}
        title="Copy a public link?"
        body={[personalDataNotice(kind), "Anyone with the link can open this pane with its settings."]}
        confirmLabel="Copy link"
        defaultAction="cancel"
      />
    ),
  }).catch(logFailure("shares.flow", "Opening personal share confirmation failed", undefined));
  return answer === true;
}

/**
 * A browser can refuse to copy once the press that asked for it is past: Safari after the wait for the
 * link, any browser when Share carries on by itself after a sign-in.
 */
function offerLinkCopy(host: PaneShareHost, url: string, signal: AbortSignal, refused = false): void {
  if (signal.aborted) return;
  const delivery = host.notify({
    body: refused ? "Couldn't copy the link." : "Link ready",
    type: refused ? "error" : "info",
    persistent: true,
    action: {
      label: "Copy link",
      onClick: () => {
        if (signal.aborted) return;
        void host.copyText(url).then(
          () => { if (!signal.aborted) host.notify({ body: "Link copied", type: "success" }); },
          () => { if (!signal.aborted) offerLinkCopy(host, url, signal, true); },
        );
      },
    },
  });
  if (delivery?.dismiss) signal.addEventListener("abort", delivery.dismiss, { once: true });
}

/** Share: copies the pane's public link and says so in a toast, with no dialog in between. */
export async function sharePaneLink(host: PaneShareHost, paneId: string): Promise<void> {
  // One at a time, Report a Bug's included.
  const release = claimCaptureFlow();
  if (!release) return;
  const session = getVerifiedCloudSession();
  try {
    if (!readyToShare(host.notify, () => { void sharePaneLink(host, paneId); }, "share")) return;
    const view = await host.readShareView(paneId);
    if (!session) throw new Error("Wait for your account to finish signing in before sharing.");
    if (session.signal.aborted) return;
    if (!view.sharePayload) throw new Error("A public link is unavailable for this pane.");
    if (view.personalData && !await confirmPersonalLink(host, view.personalData)) return;
    if (session.signal.aborted) return;
    const { id } = await createShare(view.sharePayload, undefined, session.signal);
    if (session.signal.aborted) return;
    const url = openLiveShareUrl(id);
    try {
      await host.copyText(url);
    } catch {
      if (!session.signal.aborted) offerLinkCopy(host, url, session.signal);
      return;
    }
    if (session.signal.aborted) return;
    host.notify({ body: "Link copied", type: "success" });
  } catch (error) {
    if (session?.signal.aborted) return;
    host.notify({ body: localizedUiError(errorMessage(error, "Could not share this pane.")), type: "error" });
  } finally {
    release();
  }
}
