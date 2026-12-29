/** Plus and Pro side by side: the plans everyone sees before a checkout, on every host. */
import type { CloudPricing, PaidCloudPlan } from "../api-client";
import { Button } from "../components/ui/button";
import { SegmentedControl } from "../components/ui/toggle";
import { t, tf } from "../i18n";
import { useAppLanguage } from "../i18n/react";
import { scopedText } from "../i18n/scoped-display";
import { useThemeColors } from "../theme/theme-context";
import { Box, Text, TextAttributes, useUiCapabilities } from "../ui";
import { displayWidth } from "../utils/format";
import { wrapTextLines } from "../utils/text-wrap";
import { AUTH_ACTION_HEIGHT } from "./auth-form";
import { type CloudBillingInterval, formatCloudPrice, monthsFreeYearly } from "./billing";

const PLANS: readonly PaidCloudPlan[] = ["plus", "pro"];
const PLAN_NAMES: Record<PaidCloudPlan, string> = { plus: "Plus", pro: "Pro" };

/** What Pro adds to Plus: the research first, since that is what a Pro buyer comes for. */
const PRO_FEATURES: Array<{ label: string; value: string }> = [
  { label: "Earnings calls", value: "Full transcripts, summaries and guidance" },
  { label: "Research data", value: "Supply chain, hiring, KPIs, credit, options flow" },
  { label: "Ask Gloom, MCP", value: "The Pro model, and Gloom's tools in your agents" },
  { label: "Real-time data", value: "Everything in Plus, CME futures and FX" },
];

/** What Plus is: the free terminal's own data, as it happens. Only what sells it. */
const PLUS_FEATURES: Array<{ label: string; value: string }> = [
  { label: "Real-time data", value: "US/HK stocks and ETFs, US options and indices" },
  { label: "News and X", value: "The wire and the X feed as they publish" },
  { label: "Ask Gloom, MCP", value: "A daily allowance of questions and tool calls" },
];

/** A plan's feature list, its values translated. */
export function planFeatureRows(plan: PaidCloudPlan): Array<{ label: string; value: string }> {
  return (plan === "plus" ? PLUS_FEATURES : PRO_FEATURES).map((feature) => ({ label: feature.label, value: t(feature.value) }));
}

/** Terminal cells between the two cards, and what a card spends on its border and padding. */
const CARD_GAP = 2;
const CARD_INSET = 4;
/** Below this a card's words wrap so often that one plan at a time reads better. */
const CARD_MIN_COLUMNS = 34;
/** The widest the terminal draws the pair. */
export const PLAN_CARDS_COLUMNS = 84;

function cardTextColumns(columns: number): number {
  return Math.floor((columns - CARD_GAP) / 2) - CARD_INSET;
}

/** Terminal rows the pair takes at `columns` cells, or null where the two do not fit side by side. */
export function planCardsRows(columns: number): number | null {
  if (Math.floor((columns - CARD_GAP) / 2) < CARD_MIN_COLUMNS) return null;
  const width = cardTextColumns(columns);
  const listRows = PLANS.map((plan) => planFeatureRows(plan)
    .reduce((rows, feature) => rows + 1 + wrapTextLines(feature.value, width).length, 0));
  // Border, name and price, action, a blank row, the longer list.
  return 2 + 1 + 1 + 1 + Math.max(...listRows);
}

/** Monthly or yearly, for both plans at once: the months free are the ones either plan gives. */
export function PlanIntervalToggle({ pricing, interval, onChange }: {
  pricing: CloudPricing | null;
  interval: CloudBillingInterval;
  onChange: (interval: CloudBillingInterval) => void;
}) {
  const language = useAppLanguage();
  const monthsFree = Math.min(...PLANS.map((plan) => monthsFreeYearly(pricing, plan)));
  return (
    <Box flexDirection="row">
      <SegmentedControl
        accessibleLabel={scopedText("account:", "Billing", language)}
        options={[
          { label: t("Monthly"), value: "month" },
          { label: monthsFree > 0 ? tf("Yearly, {months} months free", { months: monthsFree }) : t("Yearly"), value: "year" },
        ]}
        value={interval}
        onChange={(value) => onChange(value === "year" ? "year" : "month")}
      />
    </Box>
  );
}

export interface PlanCardsProps {
  pricing: CloudPricing | null;
  interval: CloudBillingInterval;
  /** The plan Enter starts. */
  selected: PaidCloudPlan;
  /** The plan that opens what was pressed: on a phone, where the cards stack, it comes first. */
  first: PaidCloudPlan;
  /** What each card's button says: the trial, or checkout once it is used. */
  actionLabel: string;
  /** The plan whose checkout is opening. */
  opening?: PaidCloudPlan | null;
  disabled?: boolean;
  /** Terminal cells the pair is laid out in. */
  columns: number;
  onSelect: (plan: PaidCloudPlan) => void;
  onStart: (plan: PaidCloudPlan) => void;
}

function DesktopPlanCard({ plan, price, props }: { plan: PaidCloudPlan; price: string; props: PlanCardsProps }) {
  const colors = useThemeColors();
  const selected = props.selected === plan;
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
        <Text fg={colors.textBright} attributes={TextAttributes.BOLD} style={{ fontSize: "var(--gloom-type-heading)" }}>{PLAN_NAMES[plan]}</Text>
        <Text fg={colors.textBright} attributes={TextAttributes.BOLD} style={{ fontSize: "var(--gloom-type-heading)" }}>{price}</Text>
      </Box>
      <Button
        label={props.actionLabel}
        title={`${props.actionLabel}: ${PLAN_NAMES[plan]}`}
        variant={selected ? "primary" : "secondary"}
        desktopShortcut={selected ? "Enter" : undefined}
        pending={props.opening === plan}
        pendingLabel="Opening checkout..."
        disabled={props.disabled || (!!props.opening && props.opening !== plan)}
        height={AUTH_ACTION_HEIGHT}
        onPress={() => props.onStart(plan)}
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

function TerminalPlanCard({ plan, price, props, height }: { plan: PaidCloudPlan; price: string; props: PlanCardsProps; height: number }) {
  const colors = useThemeColors();
  const selected = props.selected === plan;
  const width = cardTextColumns(props.columns);
  const name = PLAN_NAMES[plan];
  return (
    <Box
      flexDirection="column"
      width={width + CARD_INSET}
      height={height}
      paddingX={1}
      border
      borderStyle="single"
      borderColor={selected ? colors.borderFocused : colors.border}
      onMouseDown={() => props.onSelect(plan)}
    >
      <Box height={1}>
        <Text fg={selected ? colors.textBright : colors.text} attributes={TextAttributes.BOLD}>
          {`${name}${" ".repeat(Math.max(1, width - displayWidth(name) - displayWidth(price)))}${price}`}
        </Text>
      </Box>
      <Box height={1} flexDirection="row">
        <Button
          label={props.actionLabel}
          variant={selected ? "primary" : "ghost"}
          shortcut={selected ? "Enter" : undefined}
          pending={props.opening === plan}
          pendingLabel="Opening checkout..."
          disabled={props.disabled}
          onPress={() => props.onStart(plan)}
        />
      </Box>
      <Box height={1} />
      {planFeatureRows(plan).map((feature) => (
        <Box key={feature.label} flexDirection="column">
          <Box height={1}><Text fg={selected ? colors.text : colors.textDim} attributes={TextAttributes.BOLD}>{t(feature.label)}</Text></Box>
          {wrapTextLines(feature.value, width).map((line, index) => (
            <Box key={index} height={1}><Text fg={colors.textDim}>{line}</Text></Box>
          ))}
        </Box>
      ))}
    </Box>
  );
}

/** The two cards. In the terminal the caller has checked `planCardsRows` first. */
export function PlanCards(props: PlanCardsProps) {
  useAppLanguage();
  const desktop = useUiCapabilities().nativePaneChrome === true;
  const priceOf = (plan: PaidCloudPlan) => formatCloudPrice(props.pricing, props.interval, plan);
  if (desktop) {
    return (
      <Box style={{ display: "flex", flexDirection: "row", flexWrap: props.first === "pro" ? "wrap-reverse" : "wrap", gap: "var(--gloom-space-md)" }}>
        {PLANS.map((plan) => <DesktopPlanCard key={plan} plan={plan} price={priceOf(plan)} props={props} />)}
      </Box>
    );
  }
  const height = planCardsRows(props.columns) ?? 0;
  return (
    <Box flexDirection="row" gap={CARD_GAP} height={height}>
      {PLANS.map((plan) => <TerminalPlanCard key={plan} plan={plan} price={priceOf(plan)} props={props} height={height} />)}
    </Box>
  );
}
