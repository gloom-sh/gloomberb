import { useEffect, useMemo, useState } from "react";
import { usePlanAccess } from "../../api-client/plan-access";
import { choiceDialog } from "../../components/ui/choice-dialog";
import { useDialog } from "../../ui/dialog";
import { logFailure } from "../../utils/log-failure";
import { Box, Text, useActionShortcut, useUiCapabilities } from "../../ui";
import { Button, terminalButtonColumns } from "../../components/ui/button";
import { TickerBadge } from "../../components/ticker/badge";
import { getTickerBadgeText, TICKER_BADGE_CHROME_WIDTH } from "../../components/ticker/badge/format";
import { DesktopPaneLinkChip, TerminalPaneLinkChip } from "../../components/ui/pane-link-chip";
import { t, tf } from "../../i18n";
import { useAppLanguage } from "../../i18n/react";
import { useQuoteEntries } from "../../market-data/hooks";
import { buildQuoteKey, resolveEntryData } from "../../market-data/selectors";
import { useViewport } from "../../react/input";
import { useThemeColors } from "../../theme/theme-context";
import type { Quote } from "../../types/financials";
import { isUsListingExchange, parsePublicTickerKey } from "../../utils/exchanges";
import { displayWidth, truncateToDisplayWidth } from "../../utils/format";
import { bindSinceLastVisitKeys } from "./keys";
import { formatVisitTime, liveMovePercent } from "./model";
import { fitTerminalStrip, STRIP_GAP, type TerminalFit } from "./terminal-fit";
import type { SinceLastVisit, SinceLastVisitItem } from "./use-since-last-visit";

/** A window this wide (in cells) says "since your last visit" in full on the desktop and the web. */
const NATIVE_FULL_LEAD_COLUMNS = 110;

/** The most cells an alert's rule takes in its chip; a longer one is cut with an ellipsis. */
const MAX_ALERT_RULE_COLUMNS = 26;
/** The fewest cells a chip of words is cut to when it is the only one and has no room whole (`Alert · TSLA…`). */
const MIN_CUT_CHIP_COLUMNS = 16;

type MoveItem = Extract<SinceLastVisitItem, { kind: "move" }>;

/** A move is a ticker chip with its move since the visit; an alert or a report a chip of words that opens it. */
type StripChip =
  | { kind: "move"; key: string; item: MoveItem; percent: number; quote: Quote | null }
  | { kind: "named"; key: string; item: SinceLastVisitItem; text: string; tooltip: string };

/** A rule as the strip says it: a US listing by its ticker alone (`TSLA above 420.00`), as the app names one elsewhere. */
function shortRule(rule: string): string {
  const [listing = "", ...rest] = rule.split(" ");
  const { symbol, exchange } = parsePublicTickerKey(listing);
  return exchange && rest.length > 0 && isUsListingExchange(exchange) ? [symbol, ...rest].join(" ") : rule;
}

/** What a chip of words says, and what it opens, in its hover text. */
function namedChip(item: Exclude<SinceLastVisitItem, MoveItem>): Extract<StripChip, { kind: "named" }> {
  if (item.kind === "report") {
    const { symbol } = item.report;
    return { kind: "named", key: `report:${item.report.key}`, item, text: tf("{symbol} reported", { symbol }), tooltip: tf("Open {symbol} earnings", { symbol }) };
  }
  const { alert } = item;
  return {
    kind: "named",
    key: `alert:${alert.ruleId}`,
    item,
    text: tf("Alert · {rule}", { rule: truncateToDisplayWidth(shortRule(alert.rule), MAX_ALERT_RULE_COLUMNS) }),
    tooltip: alert.symbol ? tf("Open {symbol}, the alert selected in Alerts", { symbol: alert.symbol })
      : alert.release ? t("Open the release in the economic calendar") : t("Open the alert in Alerts"),
  };
}

/**
 * The strip a returning user sees above the layout: when they were last
 * here, then what happened since: the alerts that went off, the reports
 * their own companies put out, and what moved most in their portfolios and
 * watchlists, each a chip that opens it. Hide puts it away for this session
 * (the notification dismiss key too); Turn off puts it away for good, until
 * Since Last Visit in the command bar turns it on again.
 */
export function SinceLastVisitStrip({ strip }: { strip: SinceLastVisit }) {
  useAppLanguage();
  const colors = useThemeColors();
  const { nativePaneChrome = false } = useUiCapabilities();
  const { width } = useViewport();
  const dialog = useDialog();
  const { isTrialActive } = usePlanAccess();
  const dismissKey = useActionShortcut("notification-dismiss");
  // The chip under the pointer says its price, as ticker chips do.
  const [hovered, setHovered] = useState<string | null>(null);
  const recap = strip.recap;
  const items: readonly SinceLastVisitItem[] = recap?.items ?? [];
  const entries = useQuoteEntries(useMemo(
    () => items.flatMap((item) => (item.kind === "move" ? [item.instrument] : [])),
    [items],
  ));
  const now = Date.now();
  const chips = items.flatMap<StripChip>((item) => {
    if (item.kind !== "move") return [namedChip(item)];
    const quote = resolveEntryData(entries.get(buildQuoteKey(item.instrument))) ?? null;
    const percent = liveMovePercent(item.move, quote, now);
    return percent == null ? [] : [{ kind: "move", key: `move:${item.move.key}`, item, percent, quote }];
  });
  const first = chips[0]?.item ?? null;
  const when = recap ? formatVisitTime(recap.seenAt, now) : "";
  const openRecap = () => {
    // Capture the displayed prices at the press, so the reader can review
    // and select a row without ticks changing the order under the cursor.
    choiceDialog(dialog, {
      title: tf("What changed since {time}?", { time: when }),
      choices: chips.map((chip) => {
        if (chip.kind === "named") return {
          id: chip.key,
          label: chip.item.kind === "alert" ? chip.item.alert.rule : chip.text,
          group: chip.item.kind === "alert" ? t("Alerts") : t("Earnings"),
        };
        return {
          id: chip.key, label: chip.item.move.symbol,
          group: t("Watchlists and holdings"),
          detail: `${chip.percent > 0 ? "+" : ""}${chip.percent.toFixed(2)}%`,
          color: chip.percent > 0 ? colors.marketUp : chip.percent < 0 ? colors.marketDown : colors.text,
        };
      }),
    }).then((key) => {
      const match = chips.find((chip) => chip.key === key);
      if (match) strip.open(match.item);
    }).catch(logFailure("since-last-visit", "Open recap failed"));
  };

  useEffect(() => {
    if (!first) return;
    strip.noteShown();
    return bindSinceLastVisitKeys({ open: isTrialActive ? openRecap : () => strip.open(first), dismiss: strip.hide });
  }, [first, isTrialActive, openRecap, strip]);
  // Everything it named is gone (a move stopped comparing, a rule was re-armed): nothing is left to say.
  const exhausted = !!recap && chips.length === 0;
  useEffect(() => {
    if (exhausted) strip.hide();
  }, [exhausted, strip]);

  if (!recap || chips.length === 0) return null;

  const fullLead = isTrialActive ? tf("What changed since your last visit? ({count})", { count: chips.length })
    : tf("Since your last visit, {time}", { time: when });
  const shortLead = isTrialActive ? tf("Changes ({count})", { count: chips.length }) : tf("Since {time}", { time: when });
  const hideButton = { label: "Hide", compact: true, shortcut: dismissKey || undefined } as const;
  const bareHideButton = { label: "Hide", compact: true } as const;
  const turnOffButton = { label: "Turn off", compact: true } as const;
  const chipText = (chip: StripChip) => (chip.kind === "named" ? chip.text
    : getTickerBadgeText({ symbol: chip.item.move.symbol, status: "ready", quote: chip.quote, move: chip.percent }));

  // The desktop and the web lay the chips out in CSS: one that has no room wraps out of sight.
  const fit: TerminalFit = nativePaneChrome
    ? { lead: width >= NATIVE_FULL_LEAD_COLUMNS ? fullLead : shortLead, chips: chips.length, hideKey: true, turnOff: true }
    : fitTerminalStrip(
      width,
      [fullLead, shortLead],
      chips.map((chip) => displayWidth(chipText(chip)) + TICKER_BADGE_CHROME_WIDTH),
      { withKey: terminalButtonColumns(hideButton), bare: terminalButtonColumns(bareHideButton) },
      terminalButtonColumns(turnOffButton),
      chips[0]?.kind === "named" ? MIN_CUT_CHIP_COLUMNS : null,
    );

  const chipNodes = chips.slice(0, fit.chips).map((chip, index) => {
    if (chip.kind === "move") {
      return (
        <TickerBadge
          key={chip.key}
          symbol={chip.item.move.symbol}
          status="ready"
          quote={chip.quote}
          move={chip.percent}
          hovered={hovered === chip.key}
          onHoverStart={() => setHovered(chip.key)}
          onHoverEnd={() => setHovered((current) => (current === chip.key ? null : current))}
          onOpen={() => strip.open(chip.item)}
        />
      );
    }
    const content = { title: chip.text, detail: "", icon: "" };
    // The ticker chips' frame and spacing: a hairline of row above and below on the desktop, a cell after each.
    return (
      <Box key={chip.key} paddingRight={1} flexShrink={0} justifyContent={nativePaneChrome ? "center" : undefined}>
        {nativePaneChrome ? (
          <DesktopPaneLinkChip
            content={content}
            variant="inline"
            onOpen={() => strip.open(chip.item)}
            tooltip={chip.tooltip}
            role="since-last-visit-chip"
            linkKey={`since-last-visit:${chip.key}`}
          />
        ) : (
          <TerminalPaneLinkChip
            content={content}
            width={(index === 0 && fit.firstColumns ? fit.firstColumns : displayWidth(chip.text) + TICKER_BADGE_CHROME_WIDTH) - 1}
            onOpen={() => strip.open(chip.item)}
          />
        )}
      </Box>
    );
  });

  return (
    <Box
      flexDirection="row"
      height={1}
      alignItems="center"
      flexShrink={0}
      backgroundColor={colors.panel}
      data-gloom-role="since-last-visit"
      style={nativePaneChrome ? { paddingInline: "var(--gloom-inset)", gap: "var(--gloom-space-sm)" } : undefined}
      paddingX={nativePaneChrome ? undefined : 1}
    >
      <Box flexShrink={0} paddingRight={nativePaneChrome ? undefined : STRIP_GAP}>
        {isTrialActive ? (
          <Button label={fit.lead} compact variant="secondary" title={tf("Review changes since {time}", { time: when })}
            stopPropagation onPress={openRecap} />
        ) : <Text fg={colors.textDim}>{fit.lead}</Text>}
      </Box>
      <Box
        flexDirection="row"
        flexGrow={1}
        flexShrink={1}
        minWidth={0}
        overflow="hidden"
        // A chip the window has no room for wraps out of sight rather than being cut.
        style={nativePaneChrome ? { flexWrap: "wrap", height: "100%", alignContent: "flex-start" } : undefined}
      >
        {chipNodes}
      </Box>
      <Box
        flexDirection="row"
        flexShrink={0}
        paddingLeft={nativePaneChrome ? undefined : STRIP_GAP}
        style={nativePaneChrome ? { gap: "var(--gloom-space-sm)" } : undefined}
      >
        <Button
          {...(fit.hideKey ? hideButton : bareHideButton)}
          variant="plain"
          title={t("Hide until you next open Gloom")}
          stopPropagation
          onPress={strip.hide}
        />
        {fit.turnOff ? (
          <Box paddingLeft={nativePaneChrome ? undefined : STRIP_GAP}>
            <Button {...turnOffButton} variant="plain" title={t("Stop showing what happened since your last visit")} stopPropagation onPress={strip.turnOff} />
          </Box>
        ) : null}
      </Box>
    </Box>
  );
}
