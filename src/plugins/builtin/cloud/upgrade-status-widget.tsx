import { useEffect, useState } from "react";
import { apiClient } from "../../../api-client";
import { t, tf } from "../../../i18n";
import { useAppLanguage } from "../../../i18n/react";
import { Button } from "../../../components/ui/button";
import { DelayedMark, delayedMarkWidth, useStateQuoteDelay } from "../../../components/ui/delayed-mark";
import { Box, Text, useCommandBarShortcut, useUiCapabilities } from "../../../ui";
import { useViewport } from "../../../react/input";
import { useThemeColors } from "../../../theme/theme-context";
import { chatController, type ChatController } from "./chat/controller";
import { useCloudPlanAction, useCloudUpgradeAction } from "../../cloud-ui";
import { CLOUD_QUOTE_DELAY_MINUTES, resolvePlanAccess } from "../../../api-client/plan-access";
import {
  NARROW_STATUS_BAR_COLUMNS,
  STATUS_WIDGET_COLUMNS,
  useStatusWidgetClaim,
} from "../../../components/layout/status-widget-space";

const CLAIM_ID = "cloud-upgrade";

interface CloudUpgradeStatusWidgetProps {
  controller?: Pick<ChatController, "getSnapshot" | "subscribe">;
}

/**
 * Global entitlement status: the trial countdown while a plan is on loan, or, signed out or on the
 * free plan, the one place that says the app's prices are late (`◷ 15m delayed`), pressed for the upgrade, which opens on Plus: the plan that ends the delay.
 */
export function CloudUpgradeStatusWidget({ controller = chatController }: CloudUpgradeStatusWidgetProps) {
  useAppLanguage();
  const colors = useThemeColors();
  const openUpgrade = useCloudUpgradeAction("status-widget", "plus");
  const openPlan = useCloudPlanAction();
  const { nativePaneChrome } = useUiCapabilities();
  // The status bar takes no keyboard focus; the chip names the command instead.
  const commandBarKey = useCommandBarShortcut();
  const [access, setAccess] = useState(() => resolvePlanAccess(apiClient.getCurrentUser()));
  const delayed = !access.isTrialActive && !access.hasLiveAccess;
  // The terminal mark includes the word so screen readers can announce the delay.
  const { width: barColumns } = useViewport();
  const word = t("delayed");
  const overflow = Math.max(0, delayedMarkWidth(CLOUD_QUOTE_DELAY_MINUTES, false) + 1 - STATUS_WIDGET_COLUMNS / 2);
  const spelled = nativePaneChrome && barColumns >= NARROW_STATUS_BAR_COLUMNS;
  useStatusWidgetClaim(CLAIM_ID, delayed && !nativePaneChrome ? overflow : 0);
  useStateQuoteDelay(delayed);

  useEffect(
    // The chat widget already drives session refreshes; this only follows them.
    () => controller.subscribe(() => setAccess(resolvePlanAccess(apiClient.getCurrentUser()))),
    [controller],
  );

  if (access.isTrialActive) {
    return (
      <Button
        label={access.tier === "plus"
          ? tf("Plus trial {days}d", { days: access.trialDaysLeft })
          : tf("Pro trial {days}d", { days: access.trialDaysLeft })}
        title={tf("Your plan ({key}, then {command})", { key: commandBarKey, command: "ACM" })}
        variant="plain"
        compact
        stopPropagation
        onPress={openPlan}
      />
    );
  }
  if (access.hasLiveAccess) return null;

  const mark = <DelayedMark minutes={CLOUD_QUOTE_DELAY_MINUTES} />;
  const detail = tf("{delay} delayed", { delay: `${CLOUD_QUOTE_DELAY_MINUTES}m` });
  // What is late, and by how much: stock quotes. A crypto exchange's own prices are not held back.
  const reason = tf("Stock quotes are {minutes} min delayed without Plus.", { minutes: CLOUD_QUOTE_DELAY_MINUTES });
  return (
    <Box flexDirection="row" alignItems="center" flexShrink={0} paddingRight={1} data-gloom-role="delayed-status">
      <Button
        label={detail}
        title={`${reason} ${tf("Upgrade to Plus ({key}, then {command})", { key: commandBarKey, command: "UPGRADE" })}`}
        variant="plain"
        compact
        stopPropagation
        onPress={openUpgrade}
      >
        <Box flexDirection="row" alignItems="center" gap={1}>
          {mark}
          {spelled ? <Text fg={colors.textDim} selectable={false}>{word}</Text> : null}
        </Box>
      </Button>
    </Box>
  );
}
