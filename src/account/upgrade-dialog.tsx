/**
 * The pitch between an upgrade button and Stripe. Signed-in free accounts
 * used to land straight on a card form with nothing on it but a price; this
 * says what the plan adds, what today costs and when the first charge lands,
 * and only then opens checkout. It offers both plans: Plus, the free terminal
 * in real time, and Pro, which adds the research functions. It opens on the
 * one the press was about, Plus from a delay and Pro from a research wall.
 */
import { logFailure } from "../utils/log-failure";
import { useCallback, useEffect, useState } from "react";
import { apiClient, type CloudAccountPlan, type CloudPricing, type PaidCloudPlan } from "../api-client";
import { Button } from "../components/ui/button";
import { DialogActions } from "../components/ui/dialog-actions";
import { KeyValueRow } from "../components/ui/display";
import { DialogFrame } from "../components/ui/frame";
import { SegmentedControl } from "../components/ui/toggle";
import { t, tf } from "../i18n";
import { useAppLanguage } from "../i18n/react";
import { useThemeColors } from "../theme/theme-context";
import { Box, Text } from "../ui";
import { type DialogApi, type PromptContext, useDialogKeyboard } from "../ui/dialog";
import { displayWidth } from "../utils/format";
import {
  type CloudBillingInterval,
  formatCloudPrice,
  formatTrialEnd,
  monthsFreeYearly,
  trialDaysOf,
} from "./billing";

const CONTENT_WIDTH = 64;
/** Border plus padding the terminal dialog host draws around the content. */
const TERMINAL_DIALOG_CHROME = 6;
const FEATURE_LABEL_WIDTH = 16;
const MS_PER_DAY = 24 * 60 * 60 * 1000;

/** What the account can buy right now. Null fields mean the server could not say. */
export interface UpgradeOffer {
  pricing: CloudPricing | null;
  trialAvailable: boolean | null;
  paymentFailed: boolean;
  /** The plan the failed payment was for, when the server says; Pro otherwise. */
  failedPlan?: PaidCloudPlan;
}

/** What the sheet resolves with: the plan and the billing interval to check out on. */
export interface UpgradeChoice {
  plan: PaidCloudPlan;
  interval: CloudBillingInterval;
}

/** Whether the sheet offers Plus: always, unless `/pricing` answered without it (a server from before Plus). */
export function plusOffered(offer: UpgradeOffer | null): boolean {
  return !offer?.pricing || !!offer.pricing.plus;
}

interface UpgradeDialogCopy {
  title: string;
  subtitle: string;
  confirmLabel: string;
  /** The interval toggle and the feature list; hidden while fixing a failed payment. */
  showPlan: boolean;
}

/**
 * What the plan gets them, not its name: the same title while the offer
 * loads, with or without a trial, so only the terms under it change.
 */
export function planPitch(plan: PaidCloudPlan): string {
  return plan === "plus" ? t("The price now, not 15 minutes ago") : t("One better trade pays for Pro");
}

/**
 * The words on the sheet for each state. "$0 today" is only ever said when the
 * server confirmed this account still has its trial: an account that used it
 * is billed on the spot, and one we could not check might be.
 */
function upgradeDialogCopy(
  offer: UpgradeOffer | null,
  plan: PaidCloudPlan,
  interval: CloudBillingInterval,
  now: Date,
): UpgradeDialogCopy {
  const title = planPitch(plan);
  if (!offer) {
    return { title, subtitle: t("Loading…"), confirmLabel: t("Start free trial"), showPlan: true };
  }
  if (offer.paymentFailed) {
    return {
      title: t("Your last payment didn't go through"),
      subtitle: offer.failedPlan === "plus"
        ? t("Plus is paused until your open invoice is paid. Pay it with another card and real-time data comes straight back.")
        : t("Pro is paused until your open invoice is paid. Pay it with another card and real-time data comes straight back."),
      confirmLabel: t("Pay with another card"),
      showPlan: false,
    };
  }
  const price = formatCloudPrice(offer.pricing, interval, plan);
  if (offer.trialAvailable === true) {
    const days = trialDaysOf(offer.pricing);
    const firstCharge = formatTrialEnd(new Date(now.getTime() + days * MS_PER_DAY));
    const terms = { days, price, date: firstCharge ?? "" };
    return {
      title,
      subtitle: plan === "plus"
        ? tf("Plus is free for {days} days. $0 today, then {price} from {date}. Card required. Cancel before and you pay nothing.", terms)
        : tf("Pro is free for {days} days. $0 today, then {price} from {date}. Card required. Cancel before and you pay nothing.", terms),
      confirmLabel: t("Start free trial"),
      showPlan: true,
    };
  }
  return {
    title,
    subtitle: offer.trialAvailable === false
      ? tf("{price}, billed today. Cancel anytime.", { price })
      : tf("{price}. Cancel anytime.", { price }),
    confirmLabel: t("Continue to checkout"),
    showPlan: true,
  };
}

export interface ProStepCopy {
  confirmLabel: string;
  /** The line under the price. */
  note: string;
}

/**
 * Onboarding's plan step makes the pitch itself and opens checkout without the
 * sheet, so it keeps the sheet's rule: the free trial and "$0 today" only when
 * the server confirmed this account still has its trial.
 */
export function proStepCopy(offer: UpgradeOffer | null): ProStepCopy {
  if (offer?.trialAvailable === true) {
    const days = trialDaysOf(offer.pricing);
    return {
      confirmLabel: tf("Start {days}-day free trial", { days }),
      note: tf("$0 today, free for {days} days. Card required. Cancel anytime.", { days }),
    };
  }
  return {
    confirmLabel: t("Continue to checkout"),
    note: offer?.trialAvailable === false ? t("Billed today. Cancel anytime.") : t("Card required. Cancel anytime."),
  };
}

/** What Pro adds to Plus: the research first, since that is what a Pro buyer comes for. */
const PRO_FEATURES: Array<{ label: string; value: string }> = [
  { label: "Earnings calls", value: "Full transcripts, summaries and guidance" },
  { label: "Research data", value: "Supply chain, hiring, KPIs, credit, options flow" },
  { label: "Ask Gloom, MCP", value: "The Pro model, and Gloom's tools in your agents" },
  { label: "Real-time data", value: "Everything in Plus, and FX" },
];

/** What Plus is: the free terminal's own data, as it happens. Only what sells it. */
const PLUS_FEATURES: Array<{ label: string; value: string }> = [
  { label: "Real-time data", value: "US stocks, ETFs and options as they trade" },
  { label: "News and X", value: "The wire and the X feed as they publish" },
  { label: "Ask Gloom, MCP", value: "A daily allowance of questions and tool calls" },
];

/** A plan's feature list, its values translated: the sheet's, and the plan step's in setup. */
export function planFeatureRows(plan: PaidCloudPlan): Array<{ label: string; value: string }> {
  return (plan === "plus" ? PLUS_FEATURES : PRO_FEATURES).map((feature) => ({ label: feature.label, value: t(feature.value) }));
}

/**
 * A feature on a sheet too narrow for its line (a phone, a small terminal):
 * the value wraps beside its label instead of being cut mid-sentence.
 */
function WrappedFeatureRow({ label, value, width }: { label: string; value: string; width: number }) {
  const colors = useThemeColors();
  return (
    <Box flexDirection="row" width={width}>
      <Box width={FEATURE_LABEL_WIDTH} flexShrink={0}>
        <Text fg={colors.textDim}>{t(label)}</Text>
      </Box>
      <Box width={Math.max(1, width - FEATURE_LABEL_WIDTH)} flexShrink={1} flexDirection="column">
        <Text fg={colors.text} wrapText>{value}</Text>
      </Box>
    </Box>
  );
}

/** Pricing and this account's trial and billing state; never rejects, unknowns come back null. */
export async function loadUpgradeOffer(): Promise<UpgradeOffer> {
  const [pricing, account] = await Promise.allSettled([
    apiClient.getCloudPricing(),
    apiClient.getCloudAccountPlan(),
  ]);
  const plan: CloudAccountPlan | null = account.status === "fulfilled" ? account.value : null;
  return {
    pricing: pricing.status === "fulfilled" ? pricing.value : null,
    trialAvailable: typeof plan?.trialAvailable === "boolean" ? plan.trialAvailable : null,
    paymentFailed: plan?.paymentFailed === true,
    ...(plan?.subscription?.plan === "plus" ? { failedPlan: "plus" as const } : {}),
  };
}

function UpgradeDialog({
  dialogId,
  resolve,
  dismiss,
  initialInterval,
  loadOffer,
  width,
  initialPlan,
}: PromptContext<UpgradeChoice | null> & {
  initialInterval: CloudBillingInterval;
  initialPlan: PaidCloudPlan;
  loadOffer: () => Promise<UpgradeOffer>;
  width: number;
}) {
  useAppLanguage();
  const [interval, setBillingInterval] = useState<CloudBillingInterval>(initialInterval);
  const [chosenPlan, setPlan] = useState<PaidCloudPlan>(initialPlan);
  const [offer, setOffer] = useState<UpgradeOffer | null>(null);
  const bothPlans = plusOffered(offer);
  const plan: PaidCloudPlan = bothPlans ? chosenPlan : "pro";

  useEffect(() => {
    let live = true;
    const show = (loaded: UpgradeOffer) => {
      if (live) setOffer(loaded);
    };
    // A failed request still opens the dialog, with list prices.
    loadOffer().then(show, (error: unknown) => {
      logFailure("account-upgrade", "Upgrade offer request failed")(error);
      show({ pricing: null, trialAvailable: null, paymentFailed: false });
    });
    return () => {
      live = false;
    };
  }, [loadOffer]);

  const copy = upgradeDialogCopy(offer, plan, interval, new Date());
  const showPlans = copy.showPlan && bothPlans;
  const confirm = useCallback(() => {
    if (offer) resolve({ plan, interval });
  }, [interval, offer, plan, resolve]);

  useDialogKeyboard((event) => {
    if (event.name === "return" || event.name === "enter") {
      event.stopPropagation?.();
      confirm();
      return;
    }
    // Left and right belong to the billing toggle; up and down pick the plan.
    if (showPlans && (event.name === "up" || event.name === "down")) {
      event.stopPropagation?.();
      setPlan(plan === "plus" ? "pro" : "plus");
      return;
    }
    if (event.name === "escape") {
      event.stopPropagation?.();
      dismiss();
    }
  }, { scope: dialogId });

  const monthsFree = monthsFreeYearly(offer?.pricing, plan);
  const features = planFeatureRows(plan);
  const planLists = [planFeatureRows("plus"), planFeatureRows("pro")];
  // Wrapped or not for both plans alike, so the list keeps its shape when the plan changes.
  const featuresFit = planLists.flat()
    .every((feature) => FEATURE_LABEL_WIDTH + displayWidth(feature.value) <= width);
  // One row each when unwrapped: the shorter list keeps the longer one's rows, so picking a plan never resizes the sheet.
  const spareRows = showPlans && featuresFit ? Math.max(...planLists.map((list) => list.length)) - features.length : 0;
  const action = copy.confirmLabel.toLowerCase();
  // With both plans the line names four keys: where a long action leaves no room, Esc goes, which Not now says anyway.
  const planKeys = tf("Enter {action} · ↑/↓ plan · ←/→ billing · Esc not now", { action });
  const footer = showPlans
    ? displayWidth(planKeys) <= width ? planKeys : tf("Enter {action} · ↑/↓ plan · ←/→ billing", { action })
    : copy.showPlan
      ? tf("Enter {action} · ←/→ billing · Esc not now", { action })
      : tf("Enter {action} · Esc not now", { action });

  return (
    <DialogFrame title={copy.title} subtitle={copy.subtitle} footer={footer} desktopFooter={null}>
      <Box flexDirection="column" width={width}>
        {copy.showPlan ? (
          <>
            {showPlans ? (
              <SegmentedControl
                options={[
                  { label: `Plus ${formatCloudPrice(offer?.pricing, interval, "plus")}`, value: "plus" },
                  { label: `Pro ${formatCloudPrice(offer?.pricing, interval, "pro")}`, value: "pro" },
                ]}
                value={plan}
                onChange={(value) => setPlan(value === "plus" ? "plus" : "pro")}
              />
            ) : null}
            <SegmentedControl
              options={[
                { label: t("Monthly"), value: "month" },
                {
                  label: monthsFree > 0 ? tf("Yearly, {months} months free", { months: monthsFree }) : t("Yearly"),
                  value: "year",
                },
              ]}
              value={interval}
              onChange={(value) => setBillingInterval(value === "year" ? "year" : "month")}
              focused
              shortcutScope={dialogId}
            />
            <Box height={1} />
            {features.map((feature) => featuresFit ? (
              <KeyValueRow
                key={feature.label}
                label={feature.label}
                value={feature.value}
                labelWidth={FEATURE_LABEL_WIDTH}
                width={width}
                emphasis={false}
              />
            ) : (
              <WrappedFeatureRow key={feature.label} label={feature.label} value={feature.value} width={width} />
            ))}
            <Box height={1 + spareRows} />
          </>
        ) : null}
        <DialogActions>
          <Button label={copy.confirmLabel} variant="primary" desktopShortcut="Enter" disabled={!offer} onPress={confirm} />
          <Button label="Not now" variant="secondary" desktopShortcut="Esc" onPress={dismiss} />
        </DialogActions>
      </Box>
    </DialogFrame>
  );
}

/**
 * Shows the sheet, open on `plan` (Pro when none is named: a caller with no
 * function in mind names Plus), and resolves with
 * the plan and interval to check out on, or null when the person backs out
 * (Not now, Esc, a click outside).
 */
export async function promptCloudUpgrade(
  dialog: DialogApi,
  options: { plan?: PaidCloudPlan; interval?: CloudBillingInterval; viewportWidth?: number } = {},
): Promise<UpgradeChoice | null> {
  const width = Math.max(
    36,
    Math.min(CONTENT_WIDTH, (options.viewportWidth ?? CONTENT_WIDTH + TERMINAL_DIALOG_CHROME + 4) - TERMINAL_DIALOG_CHROME - 4),
  );
  const choice = await dialog
    .prompt<UpgradeChoice | null>({
      closeOnClickOutside: true,
      // The terminal host defaults to 60 columns; the desktop sizes to the content.
      style: { width: width + TERMINAL_DIALOG_CHROME },
      content: (context) => (
        <UpgradeDialog
          {...context}
          initialInterval={options.interval ?? "month"}
          initialPlan={options.plan ?? "pro"}
          loadOffer={loadUpgradeOffer}
          width={width}
        />
      ),
    })
    .catch(logFailure("account-upgrade", "Upgrade prompt failed", null));
  return choice ?? null;
}
