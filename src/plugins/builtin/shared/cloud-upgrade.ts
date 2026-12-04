import { logFailure } from "../../../utils/log-failure";
import { useCallback, useEffect, useMemo, useRef } from "react";
import { apiClient, type PaidCloudPlan } from "../../../api-client";
import { recordResearchActivity, researchUpgradeUrl } from "../../../api-client/research-activity";
import { getCurrentPluginTarget } from "../../current-target";
import type { PaneFooterSegment, PaneHint } from "../../../components";
import { delayedFooterSegment } from "../../../components/layout/pane/footer/model";
import { t, tf } from "../../../i18n";
import { useAppLanguage } from "../../../i18n/react";
import { useRendererHost } from "../../../ui";
import type { RendererHost } from "../../../ui";
import { getSharedRegistry } from "../../registry";
import { requestAccountManagementTab } from "../cloud/account-management/navigation";
import { freeQuotesDelayMinutes, resolvePlanAccess, usePlanAccess, type PlanAccess, type QuoteDelayFacts } from "../../../api-client/plan-access";
import { useViewport } from "../../../react/input";
import { type DialogApi, useOptionalDialog } from "../../../ui/dialog";
import { promptCloudUpgrade } from "../../../account/upgrade-dialog";
import { isAuthDialogOpen, requestAuthDialog } from "../../../account/auth-dialog";
import { type CheckoutHandoffTarget, promptCheckoutHandoff } from "../../../account/checkout-handoff";
import { promptMoveToPro } from "../../../account/plan-move-dialog";
import { CLOUD_PLAN_KEY, isCloudPromptsActive, proUpgradeHints, useCloudPromptsActive } from "../../cloud-prompts";

export { CLOUD_PLAN_KEY, proUpgradeHints };

/** The public Cloud page on `plan`, for when neither checkout nor a session handoff can be made. */
function cloudUpgradeUrl(plan: PaidCloudPlan): string {
  return `https://gloom.sh/cloud?upgrade=${plan}`;
}
/** Where a subscriber changes plan on the site, for an upgrade with no dialog to ask in. */
const CLOUD_PLANS_URL = "https://gloom.sh/cloud/account?view=plans";

/**
 * The renderer host only exists inside React, so UI that uses it publishes an
 * opener here for the command bar, which runs outside the tree. Every mounted
 * prompt publishes one, so a pane closing never leaves the command without.
 */
const cloudUpgradeOpeners = new Set<(options?: unknown) => void>();

/**
 * Signed-out users get the public Cloud page. Signed-in free accounts go
 * straight to Stripe checkout, verified or not (the trial only activates once
 * the email is confirmed, which the status bar keeps asking for), and accounts
 * that already have Pro (paying or trialing) get the billing portal, so nobody
 * re-buys a subscription they already hold. Both URLs are account-bound, so no
 * session handoff is needed. An account on Plus has one upgrade left, to Pro:
 * its subscription moves there, with no second checkout.
 */
interface CloudUpgradeOptions {
  /**
   * The plan the press is about: the one the upgrade sheet opens on, and the
   * one a checkout without the sheet buys. Plus from a delay, which Plus
   * ends, and from an upgrade that names no function (the UPGRADE command or
   * setup); Pro, the default, from anything only Pro has.
   */
  plan?: PaidCloudPlan;
  /**
   * The prompt the upgrade came from, sent with `upgrade_intent` so each one's
   * conversion can be read: a short id in the shape of a tab id (`srch-wall`,
   * `status-widget`), never the prompt's text or anything the user typed.
   */
  placement?: string;
  /** Billing interval for a fresh checkout; ignored when the account already has a plan. */
  interval?: "month" | "year";
  /** False when the upgrade sheet already recorded the intent on open. */
  recordIntent?: boolean;
  /** False when the caller already made the pitch, like onboarding's Pro step. */
  sheet?: boolean;
  /**
   * Called once checkout or the billing portal starts opening, after the sheet;
   * never for a press ignored as a repeat.
   */
  onOpening?: () => void;
  /** What the press is about, said under the sign-up dialog's title when it opens first (`Stock quotes are 15 min delayed`). */
  reason?: string;
}

function recordUpgradeIntent(placement: string | undefined): void {
  recordResearchActivity("upgrade_intent", undefined, undefined, { placement });
}

/**
 * The page an upgrade opens: Stripe checkout for a free account, the billing
 * portal for one that has Pro, the site's plans for one on Plus, and the
 * public Cloud page when signed out or when none of them can be opened.
 */
type CloudUpgradePage = "checkout" | "portal" | "plans" | "cloud";

/** How long another open of the same page is ignored once one has opened. */
const CLOUD_UPGRADE_REOPEN_MS = 3_000;

/**
 * How long a page may stay opening before another press tries again. The
 * checkout and portal requests have no deadline of their own, and one that
 * hangs must not block the page until the app restarts.
 */
const CLOUD_UPGRADE_PENDING_MS = 30_000;

/**
 * When each page may open again: not while its URL is being created or
 * opened (up to {@link CLOUD_UPGRADE_PENDING_MS}), and not for
 * {@link CLOUD_UPGRADE_REOPEN_MS} after it opened. Every
 * open creates a Stripe session and a browser tab, and a held Enter repeats a
 * press many times a second. Keyed by page, so a checkout that just opened
 * never swallows the billing portal or the Cloud page.
 */
const cloudUpgradeBlockedUntil = new Map<CloudUpgradePage, number>();

function currentCloudUpgradePage(): CloudUpgradePage {
  if (!apiClient.isSignedIn()) return "cloud";
  const { tier } = resolvePlanAccess(apiClient.getCurrentUser());
  return tier === "pro" ? "portal" : tier === "plus" ? "plans" : "checkout";
}

/**
 * Whether the account already has what a press about `plan` asks for: Pro
 * for any press, and Plus for one about a delay.
 */
function hasUpgradePlan(plan: PaidCloudPlan | undefined): boolean {
  const access = resolvePlanAccess(apiClient.getCurrentUser());
  return access.hasProAccess || (plan === "plus" && access.hasLiveAccess);
}

function isCloudUpgradeBlocked(page: CloudUpgradePage): boolean {
  return (cloudUpgradeBlockedUntil.get(page) ?? 0) > Date.now();
}

/**
 * Runs `open` unless `page` is already opening or opened moments ago. A failed
 * open releases the page at once, so a retry works, and rethrows. A call that
 * outlived its pending window leaves the block of the call after it alone.
 */
async function openCloudUpgradePage(page: CloudUpgradePage, open: () => Promise<void>): Promise<void> {
  if (isCloudUpgradeBlocked(page)) return;
  const pending = Date.now() + CLOUD_UPGRADE_PENDING_MS;
  cloudUpgradeBlockedUntil.set(page, pending);
  const settle = (until: number | null) => {
    if (cloudUpgradeBlockedUntil.get(page) !== pending) return;
    if (until === null) cloudUpgradeBlockedUntil.delete(page);
    else cloudUpgradeBlockedUntil.set(page, until);
  };
  try {
    await open();
  } catch (error) {
    settle(null);
    throw error;
  }
  settle(Date.now() + CLOUD_UPGRADE_REOPEN_MS);
}

function cloudUpgradeReturnTo(): string | undefined {
  return getCurrentPluginTarget() === "web" ? window.location.href : undefined;
}

async function resolveCloudUpgradeUrl(page: CloudUpgradePage, options: CloudUpgradeOptions): Promise<string> {
  const returnTo = cloudUpgradeReturnTo();
  if (page === "cloud") return researchUpgradeUrl(returnTo, options.plan ?? "pro");
  if (page === "portal") return (await apiClient.createBillingPortal()).url;
  if (page === "plans") return CLOUD_PLANS_URL;
  return checkoutBrowserUrl(await apiClient.createCloudCheckout(returnTo, options.interval ?? "month", options.plan ?? "pro"));
}

/**
 * The page a checkout opens in the browser: its short link when the server
 * sent one, which leads to the same checkout. The app makes the checkout from
 * its own process, so an invite link opened in the browser only reaches the
 * checkout (and its friend's discount) when the browser goes through the
 * server first. Stripe's own page from older servers.
 */
function checkoutBrowserUrl({ url, link }: { url: string; link?: string }): string {
  return link ?? url;
}

/** Opens checkout, the billing portal or the Cloud page in the user's browser. */
async function openCloudUpgrade(
  rendererHost: Pick<RendererHost, "openExternal">,
  page: CloudUpgradePage,
  options: CloudUpgradeOptions,
): Promise<void> {
  await rendererHost.openExternal(await resolveCloudUpgradeUrl(page, options));
}

/**
 * Opens checkout with the hand-off over the app: it says checkout is in the
 * browser, reopens that same checkout, shows the short link where no browser
 * opened, and waits for Pro. Settles once the browser was asked to open it;
 * the dialog stays until Pro arrives or it is closed. Only a checkout that
 * cannot be created rejects: a browser that fails to open leaves the link.
 */
async function openCheckoutWithHandoff(
  dialog: DialogApi,
  rendererHost: Pick<RendererHost, "openExternal">,
  options: CloudUpgradeOptions,
): Promise<void> {
  const target = apiClient.createCloudCheckout(cloudUpgradeReturnTo(), options.interval ?? "month", options.plan ?? "pro")
    .then((checkout): CheckoutHandoffTarget => {
      const url = checkoutBrowserUrl(checkout);
      return {
        url,
        link: checkout.link ?? null,
        opened: rendererHost.openExternal(url).then((result) => result !== false, logFailure("shared.cloud-upgrade", "Open checkout in the browser failed", false)),
      };
    });
  void promptCheckoutHandoff(dialog, target, options.plan ?? "pro");
  await (await target).opened;
}

/**
 * Opens the checkout page when any cloud UI has published an opener, counted
 * under `placement` rather than the UI that published it, for `plan` (see
 * {@link CloudUpgradeOptions.plan}).
 */
export function openCloudUpgradeUrl(placement: string, plan: PaidCloudPlan = "pro"): boolean {
  if (!isCloudPromptsActive()) return false;
  const opener = [...cloudUpgradeOpeners].at(-1);
  if (!opener) return false;
  // The opener is whichever prompt mounted last: the plan is said here, not left to it.
  opener({ placement, plan });
  return true;
}

const CLOUD_UPGRADE_OPTION_KEYS: ReadonlyArray<keyof CloudUpgradeOptions> = ["plan", "placement", "interval", "recordIntent", "sheet", "onOpening", "reason"];

/** A press event carries none of these keys, so it never reads as options. */
function isCloudUpgradeOptions(value: unknown): value is CloudUpgradeOptions {
  return !!value && typeof value === "object" && CLOUD_UPGRADE_OPTION_KEYS.some((key) => key in value);
}

/**
 * Opens the checkout page in the user's browser, counting the intent under
 * `placement` (see {@link CloudUpgradeOptions.placement}). `plan` is the plan
 * the press is about (see {@link CloudUpgradeOptions.plan}). The action doubles
 * as a press handler for buttons and footer segments, which hand it their
 * event, so only an explicit options object changes the checkout. It settles
 * once checkout has opened or the person backed out of the sheet. A call while
 * the same page is opening, or for a few seconds after it opened, is ignored:
 * a held Enter would otherwise open a checkout per keypress.
 *
 * A signed-in free account sees the upgrade sheet first (what each plan adds,
 * what today costs), and checkout opens only once they choose to go on, with
 * the checkout hand-off over the app until the plan arrives. An account on
 * Plus is asked whether to move its subscription to Pro. Signed out, the
 * sign-up dialog opens first, as the UPGRADE command's does, and the upgrade
 * goes on once signed in, to the sheet for an account without Pro and to
 * nothing for one that has it: the Cloud page it opened before left a
 * terminal over SSH with no browser looking as if `$` did nothing. A press
 * while the dialog is up does nothing. Only with no dialog host (an isolated
 * render) does it open the public Cloud page. Pro accounts get the billing
 * portal.
 */
export function useCloudUpgradeAction(placement: string, plan: PaidCloudPlan = "pro"): (options?: unknown) => Promise<void> {
  const rendererHost = useRendererHost();
  // Null in isolated renders (tests, previews): checkout then opens directly.
  const dialog = useOptionalDialog();
  const viewport = useViewport();
  const viewportWidthRef = useRef(viewport.width);
  viewportWidthRef.current = viewport.width;
  const openUpgrade = useCallback(async (options?: unknown) => {
    if (!isCloudPromptsActive()) return;
    const checkout: CloudUpgradeOptions = { placement, plan, ...(isCloudUpgradeOptions(options) ? options : {}) };
    const openCheckout = async (resolved: CloudUpgradeOptions) => {
      if (resolved.recordIntent !== false) recordUpgradeIntent(resolved.placement);
      const page = currentCloudUpgradePage();
      await openCloudUpgradePage(page, async () => {
        resolved.onOpening?.();
        if (page === "checkout" && dialog) await openCheckoutWithHandoff(dialog, rendererHost, resolved);
        else await openCloudUpgrade(rendererHost, page, resolved);
      }).catch(() => (
        // Keep the Cloud page reachable when checkout cannot be created; a native
        // session still rides along on the server's one-time handoff URL. Under
        // the Cloud page's guard, so a retry that fails again moments later
        // opens no second tab.
        openCloudUpgradePage("cloud", async () => {
          const url = await apiClient.createBrowserHandoff()
            .then((handoff) => handoff.url)
            .catch(logFailure("shared.cloud-upgrade", "Create Cloud page handoff failed", cloudUpgradeUrl(resolved.plan ?? "pro")));
          await rendererHost.openExternal(url);
        })
      )).catch(logFailure("shared.cloud-upgrade", "Open Cloud upgrade page failed"));
    };
    if (checkout.sheet !== false && !apiClient.isSignedIn()) {
      // A press while the sign-up dialog is up asks for nothing new, and counts nothing.
      if (isAuthDialogOpen()) return;
      // Counted once, on this press: the upgrade that goes on after sign-up does not count it again. An account that
      // signs in with the plan already has what the press was for, so nothing more opens.
      const continueSignedIn = () => {
        if (hasUpgradePlan(checkout.plan)) return;
        void openUpgradeRef.current({ ...checkout, recordIntent: false });
      };
      if (requestAuthDialog({ mode: "signup", onSignedIn: continueSignedIn, checkout: true, ...(checkout.reason ? { reason: checkout.reason } : {}) })) {
        if (checkout.recordIntent !== false) recordUpgradeIntent(checkout.placement);
        return;
      }
    }
    if (
      checkout.sheet === false ||
      !dialog ||
      !apiClient.isSignedIn() ||
      resolvePlanAccess(apiClient.getCurrentUser()).hasProAccess
    ) {
      await openCheckout(checkout);
      return;
    }
    if (checkout.recordIntent !== false) recordUpgradeIntent(checkout.placement);
    // On Plus the subscription moves to Pro where it is: asked here, with no checkout to open.
    if (resolvePlanAccess(apiClient.getCurrentUser()).tier === "plus") {
      await promptMoveToPro(dialog, { viewportWidth: viewportWidthRef.current });
      return;
    }
    // Checkout is opening or just opened: a second sheet would lead nowhere.
    if (isCloudUpgradeBlocked("checkout")) return;
    const choice = await promptCloudUpgrade(dialog, {
      plan: checkout.plan,
      interval: checkout.interval,
      viewportWidth: viewportWidthRef.current,
    });
    if (choice) await openCheckout({ ...checkout, ...choice, recordIntent: false });
  }, [dialog, placement, plan, rendererHost]);
  // The sign-up dialog's continuation runs the newest action, after the sign-in re-rendered it.
  const openUpgradeRef = useRef(openUpgrade);
  openUpgradeRef.current = openUpgrade;
  useEffect(() => {
    cloudUpgradeOpeners.add(openUpgrade);
    return () => {
      cloudUpgradeOpeners.delete(openUpgrade);
    };
  }, [openUpgrade]);
  return openUpgrade;
}

/**
 * Opens the billing portal (card, invoices) in the browser, for an account
 * whose upgrade button leads elsewhere: on Plus that button moves the plan to
 * Pro. Under the portal's own guard, so a held Enter opens one tab.
 */
export function useBillingPortalAction(): () => Promise<void> {
  const rendererHost = useRendererHost();
  return useCallback(
    () => openCloudUpgradePage("portal", () => openCloudUpgrade(rendererHost, "portal", {}))
      .catch(logFailure("shared.cloud-upgrade", "Open billing portal failed")),
    [rendererHost],
  );
}

/** Opens the account pane on its plan tab, where plan and billing live. */
export function useCloudPlanAction(): () => void {
  return useCallback(() => {
    if (!isCloudPromptsActive()) return;
    requestAccountManagementTab("pro");
    getSharedRegistry()?.showPane("account-management");
  }, []);
}

export interface CloudAccessFooterOptions {
  /** Compact delay the free tier gets on this pane's data, e.g. "15m" or "12h". */
  delayLabel: string;
  focused: boolean;
  /**
   * Set when the pane renders the returned `hint`: the call to action then
   * takes the {@link CLOUD_PLAN_KEY} key, which the pane footer binds. Omit to
   * keep the pitch inside `segment` with no key.
   */
  shortcutScope?: string;
  /** Set false while the pane happens to show data that is not cloud-delayed. */
  degraded?: boolean;
  showDelayLabel?: boolean;
  segmentId?: string;
  /** The upgrade intent's placement id (see {@link CloudUpgradeOptions.placement}); the segment id when omitted. */
  placement?: string;
}

export interface CloudAccessFooter {
  access: PlanAccess;
  /** Null while the account already reads real-time data, or when nothing is degraded. */
  segment: PaneFooterSegment | null;
  /**
   * The call to action, for the pane to render beside its own shortcuts. Null
   * without a `shortcutScope`, which leaves the pitch inside `segment`.
   */
  hint: PaneHint | null;
  openUpgrade: () => void;
}

/**
 * One compact footer status for cloud data entitlements: the delay free accounts
 * get on this pane, or the remaining trial days while the plan is on loan. A
 * delay is what Plus ends, so its upgrade opens on Plus. Panes keep
 * ownership of their own richer states (e.g. options stream coverage) and only
 * render this segment when it is non-null.
 */
export function useCloudAccessFooter({
  delayLabel,
  degraded = true,
  showDelayLabel,
  segmentId = "cloud-access",
  shortcutScope,
  placement = segmentId,
}: CloudAccessFooterOptions): CloudAccessFooter {
  const language = useAppLanguage();
  const access = usePlanAccess();
  const cloudPrompts = useCloudPromptsActive();
  const openUpgrade = useCloudUpgradeAction(placement, "plus");
  const openPlan = useCloudPlanAction();

  const showTrial = cloudPrompts && access.isTrialActive;
  const showUpgrade = !showTrial && !access.hasLiveAccess && degraded;
  const plusTrial = access.tier === "plus";

  const segment = useMemo<PaneFooterSegment | null>(() => {
    if (showTrial) {
      const label = plusTrial ? t("Manage Plus plan") : t("Manage Pro plan");
      return {
        id: segmentId,
        onPress: openPlan,
        // The footer binds the key, and the pane menu lists the segment by its label.
        ...(shortcutScope ? { shortcut: CLOUD_PLAN_KEY, label, title: `${label} (${CLOUD_PLAN_KEY})` } : {}),
        parts: [{
          text: plusTrial
            ? tf("Plus trial · {days}d left", { days: access.trialDaysLeft })
            : tf("Pro trial · {days}d left", { days: access.trialDaysLeft }),
          tone: "positive",
        }],
      };
    }
    if (!showUpgrade) return null;
    // The footer's clock, pressed for the upgrade. With a key the pitch is the
    // upgrade hint, so the clock says only what is true of the data; without
    // one its tooltip carries the pitch too. When Gloom Cloud is disabled, keep
    // only the factual delay label with no upgrade link.
    return delayedFooterSegment({
      id: segmentId,
      detail: !cloudPrompts || shortcutScope
        ? tf("{delay} delayed", { delay: delayLabel })
        : tf("{delay} delayed · try Plus live", { delay: delayLabel }),
      delay: delayLabel,
      onPress: cloudPrompts ? openUpgrade : undefined,
      showLabel: showDelayLabel,
    });
  }, [
    access.trialDaysLeft,
    cloudPrompts,
    delayLabel,
    language,
    openPlan,
    openUpgrade,
    plusTrial,
    segmentId,
    shortcutScope,
    showTrial,
    showUpgrade,
    showDelayLabel,
  ]);

  const hint = useMemo<PaneHint | null>(
    () => (cloudPrompts && shortcutScope && showUpgrade
      ? { id: `${segmentId}-upgrade`, key: CLOUD_PLAN_KEY, label: t("upgrade"), title: t("Upgrade to Plus"), onPress: openUpgrade }
      : null),
    [cloudPrompts, language, openUpgrade, segmentId, shortcutScope, showUpgrade],
  );

  return { access, hint, openUpgrade, segment };
}

/**
 * The footer's clock for a pane whose prices this account sees late: the free
 * tier's delay (`freeQuotesDelayMinutes`) on any of `quotes`, pressed for the
 * upgrade, as the quote footer's clock is. Null with Plus, Pro or a trial, and while
 * every price shown is live, so those accounts see nothing new. A pane whose
 * data comes as one board says so with one `{ dataSource }` for the board.
 */
export function useQuoteDelayFooter(
  quotes: Iterable<QuoteDelayFacts | null | undefined>,
  placement: string,
  observedDelayMinutes?: number,
): PaneFooterSegment | null {
  const language = useAppLanguage();
  const access = usePlanAccess();
  const cloudPrompts = useCloudPromptsActive();
  const minutes = access.hasLiveAccess ? null : Math.max(observedDelayMinutes ?? 0, freeQuotesDelayMinutes(access, quotes) ?? 0) || null;
  const openUpgrade = useCloudUpgradeAction(placement, "plus");
  return useMemo(() => (minutes == null ? null : delayedFooterSegment({
    id: "quote-delay",
    detail: cloudPrompts
      ? tf("{delay} delayed · try Plus live", { delay: `${minutes}m` })
      : tf("{delay} delayed", { delay: `${minutes}m` }),
    delay: `${minutes}m`,
    onPress: cloudPrompts ? openUpgrade : undefined,
    quoteStatus: true,
  })), [cloudPrompts, language, minutes, openUpgrade]);
}

export function useListDelayFooter(delayMinutes: number | null, placement: string): PaneFooterSegment | null {
  const language = useAppLanguage();
  const { hasLiveAccess } = usePlanAccess();
  const cloudPrompts = useCloudPromptsActive();
  const openUpgrade = useCloudUpgradeAction(placement, "plus");
  return useMemo(() => delayMinutes == null ? null : delayedFooterSegment({
    id: "list-delay",
    detail: tf("{delay} delayed", { delay: tf("{count}m", { count: delayMinutes }) }),
    showLabel: true,
    onPress: !cloudPrompts || hasLiveAccess ? undefined : openUpgrade,
  }), [cloudPrompts, delayMinutes, hasLiveAccess, language, openUpgrade]);
}
