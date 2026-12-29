import { useMemo } from "react";
import type { PaneFooterSegment, PaneHint } from "../../../../components";
import { delayedFooterSegment, savedCopyFooterSegment } from "../../../../components/layout/pane/footer/model";
import { footerDate } from "../../../../components/layout/pane/footer/freshness";
import { getLanguage, t, tf, type AppLanguage } from "../../../../i18n";
import { useAppLanguage } from "../../../../i18n/react";
import type { OptionsChain } from "../../../../types/financials";
import { formatRelativeTime } from "../../../../utils/datetime-format";
import { useCloudAccessFooter } from "../../../cloud-ui";
import { usePaneStatusFooter } from "../../../../components/layout/pane/status-footer";
import { CLOUD_QUOTE_DELAY_MINUTES } from "../../../../api-client/plan-access";
import type { OptionQuoteCoverage, OptionQuoteCoverageStatus } from "./live-quotes";
import { formatOptionPrice, optionSpread, type OptionMarketReference } from "./market-reference";
import type { optionSnapshotFreshness } from "../../shared/volatility/option-snapshot";
import { optionsTemplate, optionsText } from "./display";

/** Stream coverage the pane reports once the account is entitled to real-time options. */
function optionsCoverageSegment(status: OptionQuoteCoverageStatus, delayLabel?: string): PaneFooterSegment | null {
  const id = "options-access";
  if (status === "live") return null;
  if (status === "mixed") return delayedFooterSegment({ id, detail: t("mixed real-time and delayed options") });
  // The stream connects in the background; nothing to report until it answers.
  if (status === "connecting") return null;
  return delayedFooterSegment({ id, detail: t("Delayed options quotes, real-time stream unavailable"), delay: delayLabel });
}

/**
 * The selected contract belongs in the status bar rather than above the chain: it changes on every
 * cursor move, and the chain already carries the contract's bid, ask and last as columns, its expiry as the tab strip above them.
 */
function optionContractFooterSegments(
  reference: OptionMarketReference | undefined,
  spreadColumnVisible = false,
  language: AppLanguage = getLanguage(),
  now = Date.now(),
): PaneFooterSegment[] {
  if (!reference) return [];
  const spread = optionSpread(reference);
  const age = (milliseconds: number | undefined) => milliseconds && milliseconds > 0
    ? formatRelativeTime(milliseconds, now) : null;
  const quoteAge = age(reference.lastUpdated);
  const tradeAge = age(reference.lastTradeDate * 1000);
  // A visible SPRD column already prints the percentage on every row, so the status bar only adds the absolute width it leaves out.
  const spreadSegment: PaneFooterSegment | null = spread.kind !== "two-sided"
    ? {
      id: "options-spread",
      // Of the contract under the cursor, whichever it is, so a move of the cursor is no new warning.
      notice: spread.kind === "crossed" ? t("The selected contract has a bid above its ask, so its spread means nothing.")
        : spread.kind === "one-sided" ? t("The selected contract is quoted on one side only, so it has no spread.")
          : t("The selected contract has no bid and no ask."),
      parts: [{
        text: spread.kind === "crossed" ? t("crossed quote")
          : spread.kind === "one-sided" ? t("one-sided quote") : t("no bid/ask"),
        tone: "warning",
      }],
    }
    : spreadColumnVisible ? null : {
      id: "options-spread",
      parts: [
        { text: optionsText("spread", language), tone: "label" },
        {
          text: optionsTemplate("{price} ({percent}% of mid)", {
            price: formatOptionPrice(spread.spread),
            percent: spread.percentOfMid.toFixed(1),
          }, language),
          tone: "value",
        },
      ],
    };
  return [
    { id: "options-contract", parts: [{ text: reference.contractSymbol, tone: "value" }] },
    ...(spreadSegment ? [spreadSegment] : []),
    ...(quoteAge ? [{
      id: "options-quote-age",
      parts: [{ text: optionsText("quote", language), tone: "label" as const }, { text: quoteAge, tone: "value" as const }],
    }] : []),
    ...(tradeAge ? [{
      id: "options-trade-age",
      parts: [{ text: optionsText("trade", language), tone: "label" as const }, { text: tradeAge, tone: "value" as const }],
    }] : []),
  ];
}

function resolveOptionsDelayLabel(chain: OptionsChain | null | undefined): string {
  const delayMinutes = chain?.delayMinutes && chain.delayMinutes > 0
    ? chain.delayMinutes
    : CLOUD_QUOTE_DELAY_MINUTES;
  return tf("{count}m", { count: delayMinutes });
}

export function useOptionsAccessFooter({
  broker = false,
  chain,
  closed = false,
  snapshot,
  error,
  focused,
  hints,
  loading,
  quoteCoverage,
  reference,
  savedAt,
  savedRefreshing = false,
  spreadColumnVisible,
  unserved = false,
}: {
  /** The chain is a broker profile's, quoted by that broker: it has no Gloom Cloud delay to report or upgrade from. */
  broker?: boolean;
  chain: OptionsChain | null | undefined;
  /** True when the underlying's options market is closed (never set for 24/7 coin options). */
  closed?: boolean;
  snapshot: ReturnType<typeof optionSnapshotFreshness> | null;
  error?: string | null;
  focused: boolean;
  hints?: PaneHint[];
  loading?: boolean;
  quoteCoverage: Pick<OptionQuoteCoverage, "status">;
  /** The contract under the cursor, reported as status rather than as a header. */
  reference?: OptionMarketReference | undefined;
  /** When the chain shown was saved, if a refresh that could not get through left it standing. */
  savedAt?: number | null;
  /** That chain is being read again, so its refresh has not failed. */
  savedRefreshing?: boolean;
  /** Set while the chain prints a SPRD column, so the status bar stops repeating it. */
  spreadColumnVisible?: boolean;
  /**
   * No chain is served for the instrument (a spot FX pair, a future): the body says so. There are no quotes to
   * be late or to upgrade, so the footer offers neither.
   */
  unserved?: boolean;
}): void {
  const language = useAppLanguage();
  const delayLabel = resolveOptionsDelayLabel(chain);
  const { access, hint: upgradeHint, segment } = useCloudAccessFooter({
    delayLabel,
    degraded: !broker,
    focused,
    segmentId: "options-access",
    placement: "omon-footer",
    shortcutScope: "options:upgrade",
  });
  // Trial accounts stream real-time too, but the countdown is the status worth the row. A broker's
  // chain streams from the broker whatever the plan, so its coverage is the status, and its delay
  // is the chain's own, not Gloom Cloud's.
  const proCoverage = broker || (access.hasLiveAccess && !access.isTrialActive);
  const coverageDelay = broker && !(chain?.delayMinutes && chain.delayMinutes > 0) ? undefined : delayLabel;
  const accessInfo = useMemo<PaneFooterSegment[]>(() => {
    if (unserved) return [];
    if (snapshot?.status === "stale" || snapshot?.status === "unreported") {
      const stamp = footerDate(snapshot.asOf)?.full;
      const stale = snapshot.status === "stale";
      const title = stale ? `${optionsText("Stale options snapshot", language)}${stamp ? ` · ${stamp}` : ""}`
        : snapshot.note && optionsText(snapshot.note, language);
      // The plan's clock stays in the row beside the warning; a picture prints the snapshot's words in its place.
      const snapshotStatus: PaneFooterSegment = { ...segment, id: "options-snapshot", title,
        notice: stale ? stamp ? tf("The options chain is an old snapshot, from {date}.", { date: stamp }) : t("The options chain is an old snapshot.") : title ?? undefined,
        ...(segment ? { row: { parts: segment.parts } } : {}),
        parts: [{ text: optionsText(stale ? "stale snapshot" : "undated snapshot", language), tone: "warning" }] };
      // Live bids and asks need no word; mixed with the snapshot's, they are said.
      if (quoteCoverage.status === "mixed") {
        return [{
          id: "options-access",
          title: optionsText("Real-time bids/asks mixed with snapshot quotes", language),
          notice: t("Some bids and asks are real-time and the rest are from a snapshot."),
          parts: [{ text: optionsText("mixed option quotes", language), tone: "warning" }],
        }, snapshotStatus];
      }
      return [snapshotStatus];
    }
    const coverage = proCoverage ? optionsCoverageSegment(quoteCoverage.status, coverageDelay) : null;
    if (coverage) return [coverage];
    return segment ? [segment] : [];
  }, [coverageDelay, language, proCoverage, quoteCoverage.status, segment, snapshot, unserved]);

  // Rebuilt every render so the quote and trade ages keep counting with the stream.
  const info = [
    ...(savedAt != null ? [savedCopyFooterSegment("options-saved-copy", savedAt, Date.now(), savedRefreshing)] : []),
    ...accessInfo,
    ...(closed && !unserved && snapshot?.status !== "stale"
      ? [{ id: "options-market-closed", parts: [{ text: optionsText("markets closed", language), tone: "muted" as const }] }] : []),
    ...optionContractFooterSegments(reference, spreadColumnVisible, language),
  ];

  usePaneStatusFooter({
    registrationId: "options",
    loading,
    error,
    info,
    // The pane's own actions keep the right edge they already hold.
    hints: upgradeHint && !unserved ? [upgradeHint, ...(hints ?? [])] : hints,
  });
}
