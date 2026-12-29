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
import { SegmentedControl } from "../components/ui/toggle";
import { t, tf } from "../i18n";
import { useAppLanguage } from "../i18n/react";
import { scopedText } from "../i18n/scoped-display";
import { useThemeColors } from "../theme/theme-context";
import { Box, Text, TextAttributes } from "../ui";
import { type DialogApi, type PromptContext, useDialogKeyboard } from "../ui/dialog";
import { logFailure } from "../utils/log-failure";
import { AUTH_ACTION_HEIGHT } from "./auth-form";
import type { AccountMode } from "./auth-model";
import { type CloudBillingInterval, formatCloudPrice, formatTrialEnd, monthsFreeYearly, trialDaysOf } from "./billing";
import { planFeatureRows } from "./upgrade-dialog";

const PLANS: readonly PaidCloudPlan[] = ["plus", "pro"];
const MS_PER_DAY = 24 * 60 * 60 * 1000;

/** The account form to go on with, for the plan picked: to log in, or because this checkout needs an account first. */
export interface PlanChoiceAccountForm {
  mode: AccountMode;
  plan: PaidCloudPlan;
  interval: CloudBillingInterval;
}

function PlanCard({ plan, price, selected, opening, disabled, onStart }: {
  plan: PaidCloudPlan;
  price: string;
  selected: boolean;
  opening: boolean;
  disabled: boolean;
  onStart: () => void;
}) {
  const colors = useThemeColors();
  return (
    <Box
      flexDirection="column"
      style={{
        flex: "1 1 240px",
        minWidth: 0,
        gap: "var(--gloom-space-md)",
        padding: "var(--gloom-space-lg)",
        border: `1px solid ${selected ? colors.borderFocused : "var(--gloom-control-border)"}`,
        borderRadius: "var(--gloom-radius-lg)",
        boxSizing: "border-box",
      }}
    >
      <Box flexDirection="row" style={{ alignItems: "baseline", justifyContent: "space-between", gap: "var(--gloom-space-sm)" }}>
        <Text fg={colors.textBright} attributes={TextAttributes.BOLD} style={{ fontSize: "var(--gloom-type-heading)" }}>
          {plan === "plus" ? "Plus" : "Pro"}
        </Text>
        <Text fg={colors.textBright} attributes={TextAttributes.BOLD} style={{ fontSize: "var(--gloom-type-heading)" }}>{price}</Text>
      </Box>
      <Button
        label="Start free trial"
        variant={selected ? "primary" : "secondary"}
        desktopShortcut={selected ? "Enter" : undefined}
        pending={opening}
        pendingLabel="Opening checkout..."
        disabled={disabled}
        height={AUTH_ACTION_HEIGHT}
        onPress={onStart}
      />
      <Box flexDirection="column" style={{ gap: "var(--gloom-space-sm)" }}>
        {planFeatureRows(plan).map((feature) => (
          <Box key={feature.label} flexDirection="column">
            <Text fg={colors.text} attributes={TextAttributes.BOLD}>{t(feature.label)}</Text>
            <Text fg={colors.textDim} wrapText>{feature.value}</Text>
          </Box>
        ))}
      </Box>
    </Box>
  );
}

function PlanChoiceDialog({ dialogId, resolve, dismiss, initialPlan, initialInterval }: PromptContext<PlanChoiceAccountForm> & {
  initialPlan: PaidCloudPlan;
  initialInterval: CloudBillingInterval;
}) {
  const language = useAppLanguage();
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
    } else if (event.name === "escape") {
      event.stopPropagation?.();
      dismiss();
    }
  }, { scope: dialogId });

  const days = trialDaysOf(pricing);
  const monthsFree = Math.min(...PLANS.map((listed) => monthsFreeYearly(pricing, listed)));
  return (
    <DialogFrame
      title={tf("Try Gloom free for {days} days", { days })}
      translateTitle={false}
      subtitle={tf("$0 today. Card required. Cancel before {date} and you pay nothing.", { date: formatTrialEnd(new Date(Date.now() + days * MS_PER_DAY)) ?? "" })}
      onClose={dismiss}
      desktopFooter={null}
    >
      <Box data-gloom-role="plan-choice" flexDirection="column" style={{ gap: "var(--gloom-space-md)" }}>
        <Box flexDirection="row">
          <SegmentedControl
            accessibleLabel={scopedText("account:", "Billing", language)}
            options={[
              { label: t("Monthly"), value: "month" },
              { label: monthsFree > 0 ? tf("Yearly, {months} months free", { months: monthsFree }) : t("Yearly"), value: "year" },
            ]}
            value={interval}
            onChange={(value) => { if (!opening) setBillingInterval(value === "year" ? "year" : "month"); }}
          />
        </Box>
        {/* On a phone the cards stack, and the plan that opens what was pressed comes first. */}
        <Box style={{ display: "flex", flexDirection: "row", flexWrap: initialPlan === "pro" ? "wrap-reverse" : "wrap", gap: "var(--gloom-space-md)" }}>
          {PLANS.map((listed) => (
            <PlanCard
              key={listed}
              plan={listed}
              price={formatCloudPrice(pricing, interval, listed)}
              selected={plan === listed}
              opening={opening === listed}
              disabled={!pricing || (!!opening && opening !== listed)}
              onStart={() => start(listed)}
            />
          ))}
        </Box>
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
