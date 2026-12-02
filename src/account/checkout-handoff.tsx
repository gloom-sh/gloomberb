/**
 * What follows "Start free trial": checkout opens in the browser, and this
 * dialog says so, keeps the way back to it and waits for the plan to arrive. The
 * browser button reopens the same checkout instead of starting another, and
 * a terminal that cannot open a browser (over SSH, say) gets the short link
 * and its QR code to finish on any device.
 */
import { useCallback, useEffect, useState } from "react";
import { apiClient, type PaidCloudPlan } from "../api-client";
import { ApiRequestError } from "../api-client/errors";
import { cloudTier, usePlanAccess, type PlanAccessUser } from "../api-client/plan-access";
import { Button } from "../components/ui/button";
import { DialogActions } from "../components/ui/dialog-actions";
import { FORM_DIALOG_WIDTH, DialogFrame } from "../components/ui/frame";
import { SignInCodePanel } from "../components/sign-in-code-panel";
import { t } from "../i18n";
import { useAppLanguage } from "../i18n/react";
import { useViewport } from "../react/input";
import { colors } from "../theme/colors";
import { Box, useUiCapabilities } from "../ui";
import { type DialogApi, type PromptContext, useDialogKeyboard } from "../ui/dialog";
import { logFailure } from "../utils/log-failure";
import { accountSession } from "./session";

/** The checkout once it exists; the browser may still be opening it. */
export interface CheckoutHandoffTarget {
  /**
   * What the browser opened for the checkout, and the browser button opens
   * again: the short link when there is one, else Stripe's page itself.
   */
  url: string;
  /** A short link to the same checkout, to read or scan; null when the server sent none. */
  link: string | null;
  /** Settles false when no browser could be opened from here. */
  opened: Promise<boolean>;
}

/** Where the account stands while checkout is open in the browser. */
type CheckoutHandoffPlan = "waiting" | "plus" | "pro" | "verify";

/**
 * The plan once the account has one; "verify" when checkout went through but
 * the plan waits for the email to be confirmed, which an unverified account
 * can reach.
 */
function checkoutHandoffPlan(user: PlanAccessUser | null | undefined): CheckoutHandoffPlan {
  const tier = cloudTier(user);
  if (tier !== "free") return tier;
  if ((user?.plan === "pro" || user?.plan === "plus") && user.emailVerified !== true) return "verify";
  return "waiting";
}

/** How often the account is asked again while checkout is open. */
const POLL_MS = 5_000;
let pollMs = POLL_MS;

/** Signed out, or a session the server no longer takes: asking again cannot help. */
function isAuthFailure(error: unknown): boolean {
  return error instanceof ApiRequestError && (error.status === 401 || error.status === 403);
}
/** Polling stops after this; coming back to the app still refreshes the account. */
const POLL_FOR_MS = 15 * 60_000;
/** How long "Pro is on" or "Plus is on" stays before the dialog closes itself. */
const PRO_HOLD_MS = 1_500;

/** Rows around the panel, as in the sign-in dialog: margins, frame, title block and key line. */
const TERMINAL_DIALOG_ROWS = 12;
const DESKTOP_DIALOG_ROWS = 10;

function handoffStatus(target: { url: string } | null, plan: CheckoutHandoffPlan, bought: PaidCloudPlan): { text: string; color: string } {
  if (plan === "pro") return { text: t("Pro is on."), color: colors.positive };
  if (plan === "plus") return { text: t("Plus is on."), color: colors.positive };
  if (plan === "verify") {
    return {
      text: bought === "plus" ? t("Checkout done. Confirm your email to turn Plus on.") : t("Checkout done. Confirm your email to turn Pro on."),
      color: colors.warning,
    };
  }
  if (!target) return { text: t("Opening checkout..."), color: colors.textDim };
  return { text: t("Waiting for checkout..."), color: colors.textDim };
}

function CheckoutHandoffDialog({
  resolve,
  dismiss,
  target: pending,
  bought,
}: PromptContext<true> & { target: Promise<CheckoutHandoffTarget>; bought: PaidCloudPlan }) {
  useAppLanguage();
  const { nativePaneChrome } = useUiCapabilities();
  const { height: termHeight } = useViewport();
  const [target, setTarget] = useState<CheckoutHandoffTarget | null>(null);
  // Null while the browser is still opening it; the button, link and QR show already.
  const [opened, setOpened] = useState<boolean | null>(null);
  // Re-renders when the account changes; the plan is read from the account itself.
  usePlanAccess();
  const plan = checkoutHandoffPlan(apiClient.getCurrentUser());

  useEffect(() => {
    let live = true;
    // A checkout that could not be created closes this; the caller opens the Cloud page.
    void pending.then(
      (value) => {
        if (!live) return;
        setTarget(value);
        void value.opened.then((result) => { if (live) setOpened(result); });
      },
      () => { if (live) dismiss(); },
    );
    return () => {
      live = false;
    };
  }, [dismiss, pending]);

  useEffect(() => {
    if (!target || plan !== "waiting") return;
    let live = true;
    let inFlight = false;
    const stopAt = Date.now() + POLL_FOR_MS;
    const timer = setInterval(() => {
      if (!live || inFlight) return;
      if (Date.now() > stopAt || !apiClient.isSignedIn()) {
        clearInterval(timer);
        return;
      }
      inFlight = true;
      // A plain read; the session (and with it every footer and tab) is
      // refreshed only once the account has changed.
      void apiClient.getAccountProfile()
        .then((profile) => {
          if (live && checkoutHandoffPlan(profile) !== "waiting") return accountSession.refreshSession();
        })
        .catch((error: unknown) => {
          if (isAuthFailure(error)) clearInterval(timer);
          else logFailure("account-upgrade", "Checking for the plan after checkout failed")(error);
        })
        .finally(() => {
          inFlight = false;
        });
    }, pollMs);
    return () => {
      live = false;
      clearInterval(timer);
    };
  }, [plan, target]);

  const finish = useCallback(() => resolve(true), [resolve]);
  const arrived = plan === "pro" || plan === "plus";
  useEffect(() => {
    if (!arrived) return;
    const timer = setTimeout(finish, PRO_HOLD_MS);
    return () => clearTimeout(timer);
  }, [arrived, finish]);

  useDialogKeyboard((event) => {
    if (event.name === "escape") {
      event.stopPropagation?.();
      dismiss();
    } else if ((event.name === "enter" || event.name === "return") && arrived) {
      event.stopPropagation?.();
      finish();
    }
  });

  const title = t("Finish checkout in your browser");
  // Where nothing opened, the terminal host left the link it was given on the clipboard.
  const subtitle = !target || opened !== false
    ? bought === "plus" ? t("Plus turns on here as soon as it's done.") : t("Pro turns on here as soon as it's done.")
    : target.link
      ? t("No browser opens from here. Open the link on any device.")
      : t("No browser opens from here. Paste the copied link in a browser.");
  const panel = (rows: number) => (
    <SignInCodePanel
      url={target?.url ?? null}
      link={target?.link ?? null}
      code={null}
      status={handoffStatus(target, plan, bought)}
      height={Math.max(4, rows)}
      shortcutScope="checkout-handoff:browser"
    />
  );

  if (nativePaneChrome) {
    return (
      <Box width={FORM_DIALOG_WIDTH} maxWidth="calc(100vw - 72px)" flexDirection="column">
        <DialogFrame title={title} subtitle={subtitle} onClose={dismiss} desktopFooter={null}>
          {panel(termHeight - DESKTOP_DIALOG_ROWS)}
          <Box style={{ marginTop: "var(--gloom-space-md)" }}>
            <DialogActions alignEnd>
              <Button label="Close" variant="secondary" desktopShortcut="Esc" onPress={dismiss} />
            </DialogActions>
          </Box>
        </DialogFrame>
      </Box>
    );
  }

  // The kit's frame, as every other dialog: its close button is a mouse's way out. A click outside never closes
  // it: from the first moment a checkout is being opened or paid for in the browser.
  return (
    <DialogFrame title={title} subtitle={subtitle} footer={t("esc to close")} onClose={dismiss}>
      <Box flexDirection="column" alignItems="center">
        {panel(termHeight - TERMINAL_DIALOG_ROWS)}
      </Box>
    </DialogFrame>
  );
}

/**
 * Shows the hand-off while `target` creates the checkout, with the way back
 * to it as soon as it exists, and keeps it up until the plan arrives or the
 * person closes it. Resolves true once the account has a plan, otherwise when
 * it is closed.
 */
export async function promptCheckoutHandoff(
  dialog: DialogApi,
  target: Promise<CheckoutHandoffTarget>,
  /** The plan the checkout is for, which the dialog names while it waits. */
  bought: PaidCloudPlan = "pro",
): Promise<boolean> {
  const result = await dialog
    .prompt<true>({
      size: "full",
      content: (context) => <CheckoutHandoffDialog {...context} target={target} bought={bought} />,
    })
    .catch(logFailure("account-upgrade", "Checkout hand-off failed", undefined));
  return result === true;
}
