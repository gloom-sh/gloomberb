import { logFailure } from "../../../utils/log-failure";
import { apiClient, type PaidCloudPlan } from "../../../api-client";
import { recordResearchActivity, researchUpgradeUrl } from "../../../api-client/research-activity";
import { getCurrentPluginTarget } from "../../current-target";
import type { RendererHost } from "../../../ui";
import { getSharedRegistry } from "../../registry";
import { requestAccountManagementTab } from "./account-management/navigation";
import { resolvePlanAccess } from "../../../api-client/plan-access";
import type { DialogApi } from "../../../ui/dialog";
import { promptCloudUpgrade } from "../../../account/upgrade-dialog";
import { isAuthDialogOpen, requestAuthDialog } from "../../../account/auth-dialog";
import type { AccountMode } from "../../../account/auth-model";
import { isPlanChoiceOpen, promptPlanChoice } from "../../../account/plan-choice-dialog";
import { type CheckoutHandoffTarget, promptCheckoutHandoff } from "../../../account/checkout-handoff";
import { promptMoveToPro } from "../../../account/plan-move-dialog";
import { isCloudPromptsActive } from "../../cloud-prompts";
import type { CloudUpgradeActionContext } from "../../cloud-ui";

function cloudUpgradeUrl(plan: PaidCloudPlan): string {
  return `https://gloom.sh/cloud?upgrade=${plan}`;
}

const CLOUD_PLANS_URL = "https://gloom.sh/cloud/account?view=plans";
const cloudUpgradeOpeners = new Set<(options?: unknown) => void>();

interface CloudUpgradeOptions {
  plan?: PaidCloudPlan;
  placement?: string;
  interval?: "month" | "year";
  recordIntent?: boolean;
  sheet?: boolean;
  onOpening?: () => void;
  /** Sign-in or an in-app plan change already supplied the requested access. */
  onEntitled?: () => void;
}

function recordUpgradeIntent(placement: string | undefined): void {
  recordResearchActivity("upgrade_intent", undefined, undefined, { placement });
}

type CloudUpgradePage = "checkout" | "portal" | "plans" | "cloud";

const CLOUD_UPGRADE_REOPEN_MS = 3_000;
const CLOUD_UPGRADE_PENDING_MS = 30_000;
const cloudUpgradeBlockedUntil = new Map<CloudUpgradePage, number>();

function currentCloudUpgradePage(): CloudUpgradePage {
  if (!apiClient.isSignedIn()) return "cloud";
  const { tier } = resolvePlanAccess(apiClient.getCurrentUser());
  return tier === "pro" ? "portal" : tier === "plus" ? "plans" : "checkout";
}

function hasUpgradePlan(plan: PaidCloudPlan | undefined): boolean {
  const access = resolvePlanAccess(apiClient.getCurrentUser());
  return access.hasProAccess || (plan === "plus" && access.hasLiveAccess);
}

function isCloudUpgradeBlocked(page: CloudUpgradePage): boolean {
  return (cloudUpgradeBlockedUntil.get(page) ?? 0) > Date.now();
}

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

function checkoutBrowserUrl({ url, link }: { url: string; link?: string }): string {
  return link ?? url;
}

async function resolveCloudUpgradeUrl(page: CloudUpgradePage, options: CloudUpgradeOptions): Promise<string> {
  const returnTo = cloudUpgradeReturnTo();
  if (page === "cloud") return researchUpgradeUrl(returnTo, options.plan ?? "pro");
  if (page === "portal") return (await apiClient.createBillingPortal()).url;
  if (page === "plans") return CLOUD_PLANS_URL;
  return checkoutBrowserUrl(await apiClient.createCloudCheckout(returnTo, options.interval ?? "month", options.plan ?? "pro"));
}

async function openCloudUpgrade(
  rendererHost: Pick<RendererHost, "openExternal">,
  page: CloudUpgradePage,
  options: CloudUpgradeOptions,
): Promise<void> {
  await rendererHost.openExternal(await resolveCloudUpgradeUrl(page, options));
}

async function openCheckoutWithHandoff(
  dialog: DialogApi,
  rendererHost: Pick<RendererHost, "openExternal">,
  options: CloudUpgradeOptions,
): Promise<void> {
  const open = (checkout: Awaited<ReturnType<typeof apiClient.createCloudCheckout>>): CheckoutHandoffTarget => {
    const url = checkoutBrowserUrl(checkout);
    return {
      url,
      link: checkout.link ?? null,
      trialSessionId: checkout.trialSessionId,
      opened: rendererHost.openExternal(url).then((result) => result !== false, logFailure("cloud.upgrade", "Open checkout in the browser failed", false)),
    };
  };
  const target = apiClient.createCloudCheckout(cloudUpgradeReturnTo(), options.interval ?? "month", options.plan ?? "pro").then(open);
  void promptCheckoutHandoff(dialog, target, options.plan ?? "pro", open);
  await (await target).opened;
}

const CLOUD_UPGRADE_OPTION_KEYS: ReadonlyArray<keyof CloudUpgradeOptions> = ["plan", "placement", "interval", "recordIntent", "sheet", "onOpening", "onEntitled"];

function isCloudUpgradeOptions(value: unknown): value is CloudUpgradeOptions {
  return !!value && typeof value === "object" && CLOUD_UPGRADE_OPTION_KEYS.some((key) => key in value);
}

export function registerCloudUpgradeOpener(opener: (options?: unknown) => void): () => void {
  cloudUpgradeOpeners.add(opener);
  return () => {
    cloudUpgradeOpeners.delete(opener);
  };
}

export function openCloudUpgradeUrlImpl(placement: string, plan: PaidCloudPlan = "pro"): boolean {
  if (!isCloudPromptsActive()) return false;
  const opener = [...cloudUpgradeOpeners].at(-1);
  if (!opener) return false;
  opener({ placement, plan });
  return true;
}

export async function runCloudUpgrade(context: CloudUpgradeActionContext, options?: unknown): Promise<void> {
  if (!isCloudPromptsActive()) return;
  const { rendererHost, dialog, getViewportWidth, placement, plan, continueUpgrade } = context;
  const checkout: CloudUpgradeOptions = { placement, plan, ...(isCloudUpgradeOptions(options) ? options : {}) };
  const openCheckout = async (resolved: CloudUpgradeOptions) => {
    if (resolved.recordIntent !== false) recordUpgradeIntent(resolved.placement);
    const page = currentCloudUpgradePage();
    await openCloudUpgradePage(page, async () => {
      resolved.onOpening?.();
      if (page === "checkout" && dialog) await openCheckoutWithHandoff(dialog, rendererHost, resolved);
      else await openCloudUpgrade(rendererHost, page, resolved);
    }).catch(() => (
      openCloudUpgradePage("cloud", async () => {
        await rendererHost.openExternal(cloudUpgradeUrl(resolved.plan ?? "pro"));
      })
    )).catch(logFailure("cloud.upgrade", "Open Cloud upgrade page failed"));
  };
  if (checkout.sheet !== false && !apiClient.isSignedIn()) {
    if (isAuthDialogOpen() || isPlanChoiceOpen()) return;
    const openAccountForm = (mode: AccountMode, chosen: CloudUpgradeOptions) => requestAuthDialog({
      mode,
      placement: chosen.placement ? `upgrade-${chosen.placement}` : "upgrade",
      onSignedIn: () => {
        if (hasUpgradePlan(chosen.plan)) {
          chosen.onEntitled?.();
          return;
        }
        return continueUpgrade({ ...chosen, recordIntent: false });
      },
      offer: { plan: chosen.plan ?? "pro", placement: chosen.placement, interval: chosen.interval },
    });
    // In the browser the plans come first, and Stripe's page takes the email. The apps still start with the account.
    if (dialog && getCurrentPluginTarget() === "web") {
      if (checkout.recordIntent !== false) recordUpgradeIntent(checkout.placement);
      const form = await promptPlanChoice(dialog, { plan: checkout.plan ?? "pro", interval: checkout.interval });
      if (!form) return;
      const chosen = { ...checkout, plan: form.plan, interval: form.interval, recordIntent: false };
      if (!openAccountForm(form.mode, chosen)) await openCheckout(chosen);
      return;
    }
    if (openAccountForm("signup", checkout)) {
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
  if (resolvePlanAccess(apiClient.getCurrentUser()).tier === "plus") {
    if (await promptMoveToPro(dialog, { viewportWidth: getViewportWidth() })) checkout.onEntitled?.();
    return;
  }
  if (isCloudUpgradeBlocked("checkout")) return;
  const choice = await promptCloudUpgrade(dialog, {
    plan: checkout.plan,
    placement: checkout.placement,
    interval: checkout.interval,
    viewportWidth: getViewportWidth(),
  });
  if (choice) await openCheckout({ ...checkout, ...choice, recordIntent: false });
}

export async function openBillingPortal(rendererHost: Pick<RendererHost, "openExternal">): Promise<void> {
  await openCloudUpgradePage("portal", () => openCloudUpgrade(rendererHost, "portal", {}))
    .catch(logFailure("cloud.upgrade", "Open billing portal failed"));
}

export function openCloudPlan(): void {
  if (!isCloudPromptsActive()) return;
  requestAccountManagementTab("pro");
  getSharedRegistry()?.showPane("account-management");
}
