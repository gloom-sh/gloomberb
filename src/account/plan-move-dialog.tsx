/**
 * Moving a Plus subscription to Pro where it is: the card on file pays, so
 * there is no second checkout to open. The sheet says what Pro adds and what
 * the move costs before anything is charged, asks once, and stays until Pro
 * is on or the server says why it is not.
 */
import { useCallback, useEffect, useState } from "react";
import { apiClient, type CloudPricing } from "../api-client";
import { ApiRequestError } from "../api-client/errors";
import { Button } from "../components/ui/button";
import { DialogActions } from "../components/ui/dialog-actions";
import { DialogFrame } from "../components/ui/frame";
import { t, tf } from "../i18n";
import { useAppLanguage } from "../i18n/react";
import { useThemeColors } from "../theme/theme-context";
import { Box, Text } from "../ui";
import { type DialogApi, type PromptContext, useDialogKeyboard } from "../ui/dialog";
import { logFailure } from "../utils/log-failure";
import { type CloudBillingInterval, formatCloudPrice } from "./billing";
import { accountSession } from "./session";

const CONTENT_WIDTH = 64;
/** Border plus padding the terminal dialog host draws around the content. */
const TERMINAL_DIALOG_CHROME = 6;
/** How long "Pro is on" stays before the sheet closes itself. */
const DONE_HOLD_MS = 1_500;

/** What the subscription is on now. Null fields mean the server could not say. */
interface PlanMoveTerms {
  pricing: CloudPricing | null;
  /** The interval the subscription bills on, which the move keeps. */
  interval: CloudBillingInterval | null;
  trialing: boolean;
}

/** Pricing and the subscription's billing state; never rejects, unknowns come back null. */
async function loadPlanMoveTerms(): Promise<PlanMoveTerms> {
  const [pricing, account] = await Promise.allSettled([
    apiClient.getCloudPricing(),
    apiClient.getCloudAccountPlan(),
  ]);
  const subscription = account.status === "fulfilled" ? account.value.subscription : undefined;
  const interval = subscription?.billingInterval;
  return {
    pricing: pricing.status === "fulfilled" ? pricing.value : null,
    interval: interval === "month" || interval === "year" ? interval : null,
    trialing: subscription?.status === "trialing",
  };
}

/** What the move costs, said before it is made. The price is left out when the billing interval is unknown. */
function moveTerms(terms: PlanMoveTerms): string {
  const price = terms.interval ? formatCloudPrice(terms.pricing, terms.interval, "pro") : null;
  if (terms.trialing) {
    return price
      ? tf("Your trial runs on as it is, then {price}.", { price })
      : t("Your trial runs on as it is, then Pro's price.");
  }
  const charge = t("The difference for the days left on Plus is charged to your card now.");
  return price ? `${tf("{price} from your next bill.", { price })} ${charge}` : charge;
}

/** The server's own reason when it refused the move (a declined card, no subscription), else a plain one. */
function moveFailure(error: unknown): string {
  if (error instanceof ApiRequestError && (error.status === 402 || error.status === 409 || error.status === 400) && error.message) {
    return error.message;
  }
  return t("The move did not go through. Nothing was charged. Try again in a moment.");
}

type MoveState = "ready" | "moving" | "done";

function PlanMoveDialog({ resolve, dismiss, dialogId, width }: PromptContext<boolean> & { width: number }) {
  useAppLanguage();
  const colors = useThemeColors();
  const [terms, setTerms] = useState<PlanMoveTerms | null>(null);
  const [state, setState] = useState<MoveState>("ready");
  const [failure, setFailure] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    loadPlanMoveTerms().then((loaded) => {
      if (live) setTerms(loaded);
    }, logFailure("account-upgrade", "Loading the plan move terms failed"));
    return () => {
      live = false;
    };
  }, []);

  const move = useCallback(() => {
    if (!terms || state !== "ready") return;
    setState("moving");
    setFailure(null);
    void apiClient.switchCloudPlan("pro").then(
      () => {
        setState("done");
        // Every footer and wall reads the plan from the session.
        void accountSession.refreshSession().catch(logFailure("account-upgrade", "Refreshing the session after the move to Pro failed"));
      },
      (error: unknown) => {
        logFailure("account-upgrade", "Moving the subscription to Pro failed")(error);
        setFailure(moveFailure(error));
        setState("ready");
      },
    );
  }, [state, terms]);

  const finish = useCallback(() => resolve(true), [resolve]);
  useEffect(() => {
    if (state !== "done") return;
    const timer = setTimeout(finish, DONE_HOLD_MS);
    return () => clearTimeout(timer);
  }, [finish, state]);

  useDialogKeyboard((event) => {
    if (event.name === "return" || event.name === "enter") {
      event.stopPropagation?.();
      if (state === "done") finish();
      else move();
      return;
    }
    if (event.name === "escape" && state !== "moving") {
      event.stopPropagation?.();
      if (state === "done") finish();
      else dismiss();
    }
  }, { scope: dialogId });

  // What the move costs sits under the title, where the upgrade sheet says its terms.
  const subtitle = state === "done" ? t("Pro is on.") : terms ? moveTerms(terms) : t("Loading…");
  const confirmLabel = state === "moving" ? t("Moving...") : t("Move to Pro");

  return (
    <DialogFrame
      title={t("Move to Pro")}
      subtitle={subtitle}
      footer={state === "done" ? t("Enter close") : t("Enter move to Pro · Esc not now")}
      desktopFooter={null}
    >
      <Box flexDirection="column" width={width}>
        {state === "done" ? null : (
          <>
            <Text fg={colors.text} wrapText>
              {t("Pro adds the research functions: earnings calls, options flow, alerts on research searches, every MCP tool and the REST API.")}
            </Text>
            <Box height={1} />
          </>
        )}
        {failure ? (
          <>
            <Text fg={colors.negative} wrapText>{failure}</Text>
            <Box height={1} />
          </>
        ) : null}
        <DialogActions>
          {state === "done" ? (
            <Button label="Close" variant="primary" desktopShortcut="Enter" onPress={finish} />
          ) : (
            <>
              <Button label={confirmLabel} variant="primary" desktopShortcut="Enter" disabled={!terms || state === "moving"} onPress={move} />
              <Button label="Not now" variant="secondary" desktopShortcut="Esc" disabled={state === "moving"} onPress={dismiss} />
            </>
          )}
        </DialogActions>
      </Box>
    </DialogFrame>
  );
}

/**
 * Asks whether to move the account's Plus subscription to Pro, and makes the
 * move when the person says so. Resolves true once Pro is on, false when they
 * back out (Not now, Esc).
 */
export async function promptMoveToPro(dialog: DialogApi, options: { viewportWidth?: number } = {}): Promise<boolean> {
  const width = Math.max(
    36,
    Math.min(CONTENT_WIDTH, (options.viewportWidth ?? CONTENT_WIDTH + TERMINAL_DIALOG_CHROME + 4) - TERMINAL_DIALOG_CHROME - 4),
  );
  const moved = await dialog
    .prompt<boolean>({
      // A click outside never closes it: a move may be on its way to the card.
      style: { width: width + TERMINAL_DIALOG_CHROME },
      content: (context) => <PlanMoveDialog {...context} width={width} />,
    })
    .catch(logFailure("account-upgrade", "Plan move prompt failed", false));
  return moved === true;
}
