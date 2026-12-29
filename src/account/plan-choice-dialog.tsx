/**
 * The browser app's plans for someone with no account yet: Plus and Pro side
 * by side, then Stripe's trial page in the same tab, which asks for the email
 * the account is made with. Drawn for the DOM only.
 */
import { useCallback, useEffect, useState } from "react";
import { apiClient, type CloudPricing, type PaidCloudPlan } from "../api-client";
import { researchVisitorId } from "../api-client/research-activity";
import { Button } from "../components/ui/button";
import { DialogFrame } from "../components/ui/frame";
import { t } from "../i18n";
import { useAppLanguage } from "../i18n/react";
import { useThemeColors } from "../theme/theme-context";
import { Box, Text } from "../ui";
import { type DialogApi, type PromptContext, useDialogKeyboard } from "../ui/dialog";
import { logFailure } from "../utils/log-failure";
import type { AccountMode } from "./auth-model";
import type { CloudBillingInterval } from "./billing";
import { PLAN_CARDS_COLUMNS, PlanCards, PlanIntervalToggle } from "./plan-cards";
import { trialSheetCopy } from "./upgrade-dialog";

/** The account form to go on with, for the plan picked: to log in, or because this checkout needs an account first. */
export interface PlanChoiceAccountForm {
  mode: AccountMode;
  plan: PaidCloudPlan;
  interval: CloudBillingInterval;
}

function PlanChoiceDialog({ dialogId, resolve, dismiss, initialPlan, initialInterval }: PromptContext<PlanChoiceAccountForm> & {
  initialPlan: PaidCloudPlan;
  initialInterval: CloudBillingInterval;
}) {
  useAppLanguage();
  const colors = useThemeColors();
  const [plan, setPlan] = useState<PaidCloudPlan>(initialPlan);
  const [interval, setBillingInterval] = useState<CloudBillingInterval>(initialInterval);
  const [pricing, setPricing] = useState<CloudPricing | null>(null);
  const [opening, setOpening] = useState<PaidCloudPlan | null>(null);

  useEffect(() => {
    let live = true;
    const needsAccount = () => {
      if (live) resolve({ mode: "signup", plan: initialPlan, interval: initialInterval });
    };
    apiClient.getCloudPricing().then((prices) => {
      if (!live) return;
      if (prices.guestCheckout) setPricing(prices);
      else needsAccount();
    }, (error: unknown) => {
      logFailure("account-upgrade", "Plan prices request failed")(error);
      needsAccount();
    });
    return () => { live = false; };
  }, [initialInterval, initialPlan, resolve]);

  // Back from Stripe's page to this one as it was left: the plans can be picked again.
  useEffect(() => {
    const shown = (event: PageTransitionEvent) => { if (event.persisted) setOpening(null); };
    window.addEventListener("pageshow", shown);
    return () => window.removeEventListener("pageshow", shown);
  }, []);

  const start = useCallback((picked: PaidCloudPlan) => {
    if (!pricing || opening) return;
    setPlan(picked);
    setOpening(picked);
    apiClient.createGuestCheckout(picked, interval, window.location.href, researchVisitorId())
      .then(({ url }) => { window.location.assign(url); })
      // Someone with an invite, or a server that wants the account first: the form, on the plan they picked.
      .catch((error: unknown) => {
        logFailure("account-upgrade", "Trial checkout without an account failed")(error);
        resolve({ mode: "signup", plan: picked, interval });
      });
  }, [interval, opening, pricing, resolve]);

  useDialogKeyboard((event) => {
    if (event.name === "return" || event.name === "enter") {
      event.stopPropagation?.();
      start(plan);
    } else if (event.name === "left" || event.name === "right") {
      event.stopPropagation?.();
      if (!opening) setPlan(event.name === "left" ? "plus" : "pro");
    } else if (event.name === "up" || event.name === "down") {
      event.stopPropagation?.();
      if (!opening) setBillingInterval(event.name === "up" ? "month" : "year");
    } else if (event.name === "escape") {
      event.stopPropagation?.();
      dismiss();
    }
  }, { scope: dialogId });

  const copy = trialSheetCopy(pricing, new Date());
  return (
    <DialogFrame title={copy.title} translateTitle={false} subtitle={copy.subtitle} onClose={dismiss} desktopFooter={null}>
      <Box data-gloom-role="plan-choice" flexDirection="column" style={{ gap: "var(--gloom-space-md)" }}>
        <PlanIntervalToggle pricing={pricing} interval={interval} onChange={(next) => { if (!opening) setBillingInterval(next); }} />
        <PlanCards
          pricing={pricing}
          interval={interval}
          selected={plan}
          first={initialPlan}
          actionLabel={t("Start free trial")}
          opening={opening}
          disabled={!pricing}
          columns={PLAN_CARDS_COLUMNS}
          onSelect={setPlan}
          onStart={start}
        />
        <Box flexDirection="row" style={{ alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: "var(--gloom-space-sm)" }}>
          <Text fg={colors.textMuted} wrapText>{t("Your account uses the email you enter at checkout.")}</Text>
          <Button label="Log in" variant="ghost" flush height={2} disabled={!!opening} onPress={() => resolve({ mode: "login", plan, interval })} />
        </Box>
      </Box>
    </DialogFrame>
  );
}

/** Open while the plans are on screen, so a second press does nothing. */
let planChoiceOpen = false;

export function isPlanChoiceOpen(): boolean {
  return planChoiceOpen;
}

/**
 * Shows both plans, the one that opens what was pressed marked. Picking one
 * leaves for Stripe in this tab. Resolves with the account form to go on
 * with, or null when the person closes it.
 */
export async function promptPlanChoice(
  dialog: DialogApi,
  options: { plan: PaidCloudPlan; interval?: CloudBillingInterval },
): Promise<PlanChoiceAccountForm | null> {
  planChoiceOpen = true;
  try {
    const form = await dialog.prompt<PlanChoiceAccountForm>({
      closeOnClickOutside: true,
      content: (context) => (
        <PlanChoiceDialog {...context} initialPlan={options.plan} initialInterval={options.interval ?? "month"} />
      ),
    });
    return form ?? null;
  } finally {
    planChoiceOpen = false;
  }
}
