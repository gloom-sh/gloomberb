/** The pitch between an upgrade button and Stripe. */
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
import { Box, Text, useUiCapabilities } from "../ui";
import { type DialogApi, type PromptContext, useDialogKeyboard } from "../ui/dialog";
import { displayWidth } from "../utils/format";
import { accountPricing, type CloudBillingInterval, formatCloudPrice, formatPlanAmount, formatTrialEnd, trialDaysOf } from "./billing";
import { PLAN_CARDS_COLUMNS, PlanCards, PlanIntervalToggle, planCardsRows, planFeatureRows } from "./plan-cards";

const CONTENT_WIDTH = 64;
/** Border plus padding the terminal dialog host draws around the content. */
const TERMINAL_DIALOG_CHROME = 6;
/** Rows the terminal's dialog takes around the two cards: its frame, the title and terms, billing and the key line. */
const TERMINAL_SHEET_ROWS = 12;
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

export interface PlanTermsCopy {
  title: string;
  /** What starting costs and how it ends. Each card says its own price, so this names none. */
  subtitle: string;
  confirmLabel: string;
}

/**
 * What stands over the two plans, on the sheet and on setup's plan step: the free trial and "$0 today" only
 * when the server confirmed this account still has its trial.
 */
export function planTermsCopy(offer: UpgradeOffer | null, now: Date): PlanTermsCopy {
  if (!offer) return { title: t("Choose a plan"), subtitle: t("Loading…"), confirmLabel: t("Start free trial") };
  if (offer.trialAvailable === true) return { ...trialSheetCopy(offer.pricing, now), confirmLabel: t("Start free trial") };
  return {
    title: t("Choose a plan"),
    subtitle: offer.trialAvailable === false ? t("Billed today. Cancel anytime.") : t("Card required. Cancel anytime."),
    confirmLabel: t("Continue to checkout"),
  };
}

interface UpgradeDialogCopy extends PlanTermsCopy {
  /** The plans and the billing toggle; hidden while fixing a failed payment. */
  showPlan: boolean;
}

function upgradeDialogCopy(offer: UpgradeOffer | null, now: Date): UpgradeDialogCopy {
  if (!offer?.paymentFailed) return { ...planTermsCopy(offer, now), showPlan: true };
  return {
    title: t("Your last payment didn't go through"),
    subtitle: offer.failedPlan === "plus"
      ? t("Plus is paused until your open invoice is paid. Pay it with another card and real-time data comes straight back.")
      : t("Pro is paused until your open invoice is paid. Pay it with another card and real-time data comes straight back."),
    confirmLabel: t("Pay with another card"),
    showPlan: false,
  };
}

/** The title and terms over the two plans for anyone who still has the free trial, signed in or not. */
export function trialSheetCopy(pricing: CloudPricing | null, now: Date): { title: string; subtitle: string } {
  const days = trialDaysOf(pricing);
  return {
    title: tf("Try Gloom free for {days} days", { days }),
    subtitle: tf("{zero} today. Card required. Cancel before {date} and you pay nothing.", {
      zero: formatPlanAmount(0, pricing?.currency),
      date: formatTrialEnd(new Date(now.getTime() + days * MS_PER_DAY)) ?? "",
    }),
  };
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
    pricing: accountPricing(pricing.status === "fulfilled" ? pricing.value : null, plan),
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
  sideBySide,
  initialPlan,
}: PromptContext<UpgradeChoice | null> & {
  initialInterval: CloudBillingInterval;
  initialPlan: PaidCloudPlan;
  loadOffer: () => Promise<UpgradeOffer>;
  width: number;
  /** The terminal has room for both cards; the desktop and the web always do. */
  sideBySide: boolean;
}) {
  useAppLanguage();
  const desktop = useUiCapabilities().nativePaneChrome === true;
  const [interval, setBillingInterval] = useState<CloudBillingInterval>(initialInterval);
  const [plan, setPlan] = useState<PaidCloudPlan>(initialPlan);
  const [offer, setOffer] = useState<UpgradeOffer | null>(null);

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

  const copy = upgradeDialogCopy(offer, new Date());
  const start = useCallback((picked: PaidCloudPlan) => {
    if (offer) resolve({ plan: picked, interval });
  }, [interval, offer, resolve]);

  useDialogKeyboard((event) => {
    if (event.name === "return" || event.name === "enter") {
      event.stopPropagation?.();
      start(plan);
      return;
    }
    if (copy.showPlan && (event.name === "left" || event.name === "right")) {
      event.stopPropagation?.();
      setPlan(event.name === "left" ? "plus" : "pro");
      return;
    }
    if (copy.showPlan && (event.name === "up" || event.name === "down")) {
      event.stopPropagation?.();
      setBillingInterval(event.name === "up" ? "month" : "year");
      return;
    }
    if (event.name === "escape") {
      event.stopPropagation?.();
      dismiss();
    }
  }, { scope: dialogId });

  const action = copy.confirmLabel.toLowerCase();
  // With both plans the line names four keys: where a long action leaves no room, Esc goes, which Not now says anyway.
  const planKeys = tf("Enter {action} · ←/→ plan · ↑/↓ billing · Esc not now", { action });
  const footer = !copy.showPlan
    ? tf("Enter {action} · Esc not now", { action })
    : displayWidth(planKeys) <= width ? planKeys : tf("Enter {action} · ←/→ plan · ↑/↓ billing", { action });

  if (copy.showPlan && (desktop || sideBySide)) {
    return (
      <DialogFrame title={copy.title} translateTitle={false} subtitle={copy.subtitle} footer={footer} desktopFooter={null} onClose={dismiss}>
        <Box data-gloom-role="plan-choice" flexDirection="column" style={desktop ? { gap: "var(--gloom-space-md)" } : undefined}>
          <PlanIntervalToggle pricing={offer?.pricing ?? null} interval={interval} onChange={setBillingInterval} />
          {desktop ? null : <Box height={1} />}
          <PlanCards
            pricing={offer?.pricing ?? null}
            interval={interval}
            selected={plan}
            first={initialPlan}
            actionLabel={copy.confirmLabel}
            disabled={!offer}
            columns={width}
            onSelect={setPlan}
            onStart={start}
          />
        </Box>
      </DialogFrame>
    );
  }

  const features = planFeatureRows(plan);
  const planLists = [planFeatureRows("plus"), planFeatureRows("pro")];
  // Wrapped or not for both plans alike, so the list keeps its shape when the plan changes.
  const featuresFit = planLists.flat()
    .every((feature) => FEATURE_LABEL_WIDTH + displayWidth(feature.value) <= width);
  // One row each when unwrapped: the shorter list keeps the longer one's rows, so picking a plan never resizes the sheet.
  const spareRows = featuresFit ? Math.max(...planLists.map((list) => list.length)) - features.length : 0;
  return (
    <DialogFrame title={copy.title} translateTitle={false} subtitle={copy.subtitle} footer={footer} desktopFooter={null}>
      <Box flexDirection="column" width={width}>
        {copy.showPlan ? (
          <>
            <SegmentedControl
              options={[
                { label: `Plus ${formatCloudPrice(offer?.pricing, interval, "plus")}`, value: "plus" },
                { label: `Pro ${formatCloudPrice(offer?.pricing, interval, "pro")}`, value: "pro" },
              ]}
              value={plan}
              onChange={(value) => setPlan(value === "plus" ? "plus" : "pro")}
            />
            <PlanIntervalToggle pricing={offer?.pricing ?? null} interval={interval} onChange={setBillingInterval} />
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
          <Button label={copy.confirmLabel} variant="primary" desktopShortcut="Enter" disabled={!offer} onPress={() => start(plan)} />
          <Button label="Not now" variant="secondary" desktopShortcut="Esc" onPress={dismiss} />
        </DialogActions>
      </Box>
    </DialogFrame>
  );
}

/**
 * How the terminal lays the sheet out in its window: both cards while they fit, one plan at a time in a
 * smaller one.
 */
function sheetLayout(viewport: { width: number; height: number }): { width: number; sideBySide: boolean } {
  const room = viewport.width - TERMINAL_DIALOG_CHROME - 4;
  const wide = Math.min(PLAN_CARDS_COLUMNS, room);
  const cardRows = planCardsRows(wide);
  return cardRows !== null && cardRows + TERMINAL_SHEET_ROWS <= viewport.height
    ? { width: wide, sideBySide: true }
    : { width: Math.max(36, Math.min(CONTENT_WIDTH, room)), sideBySide: false };
}

/**
 * Shows both plans with `plan` marked (Pro when none is named: a caller with no
 * function in mind names Plus), and resolves with
 * the plan and interval to check out on, or null when the person backs out
 * (Esc, the close button, a click outside).
 */
export async function promptCloudUpgrade(
  dialog: DialogApi,
  options: { viewport: { width: number; height: number }; plan?: PaidCloudPlan; interval?: CloudBillingInterval },
): Promise<UpgradeChoice | null> {
  const { width, sideBySide } = sheetLayout(options.viewport);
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
          sideBySide={sideBySide}
        />
      ),
    })
    .catch(logFailure("account-upgrade", "Upgrade prompt failed", null));
  return choice ?? null;
}
