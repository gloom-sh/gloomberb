import { Box, Text, useTickerContextMenu, useUiCapabilities, TextAttributes } from "../../../ui";
import { colors, priceColor } from "../../../theme/colors";
import { getSharedRegistry } from "../../../plugins/registry";
import type { Quote } from "../../../types/financials";
import { useInlineTickerQuote, type InlineTickerCatalogEntry } from "../../../state/hooks/inline-tickers";
import { getTickerBadgeHoverText, getTickerBadgeText, tickerBadgeColors, type TickerBadgeStatus } from "./format";
import { displayWidth, padTo } from "../../../utils/format";
import { tf } from "../../../i18n";
import { usePaneLinkMenuEntry } from "../../ui/external-link";
import { useDataTableRowMuted } from "../../ui/data-table/muted-row";
import { CompanyLogoMark } from "../../company-logo";

export interface TickerBadgeProps {
  symbol: string;
  /** The listing the chip stands for when it is not the symbol as written (`2330` is `2330:TWSE`): what it resolves, prices and opens. */
  listing?: string;
  status: TickerBadgeStatus;
  quote: Quote | null;
  liveQuote?: boolean;
  hovered?: boolean;
  /** Text budget for the chip, so a narrow column drops the price, not the badge. */
  maxTextWidth?: number;
  /** Trailing gap to the next chip, which the last chip in a row does not need. */
  trailingGap?: boolean;
  /** A move in percent the chip says and takes its tone from, instead of the day's change. */
  move?: number;
  /** Draws the company's logo icon inside the chip on desktop and web. */
  showLogo?: boolean;
  onHoverStart?: () => void;
  onHoverEnd?: () => void;
  onOpen: (symbol: string) => void;
}

/** The one chip (display.tsx Badge): 16px in an 18px row, the small-mark radius. */
const NATIVE_CHIP_STYLE = { height: "calc(100% - 2px)", borderRadius: "var(--gloom-radius-sm)", position: "relative" };
const NATIVE_LOGO_CHIP_STYLE = { height: "calc(100% - 2px)", borderRadius: "var(--gloom-radius-sm)", position: "relative", alignItems: "center", gap: "var(--gloom-space-xs)" };
/** Desktop and web: under the pointer the resting text stays in the flow, unseen, and the price is laid over it. */
const NATIVE_RESTING_TEXT_UNDER_PRICE = { color: "transparent" };
const NATIVE_PRICE_OVER_RESTING_TEXT = { position: "absolute", inset: 0, overflow: "hidden", pointerEvents: "none" };

export function TickerBadge({
  symbol,
  listing,
  status,
  quote,
  liveQuote = true,
  hovered = false,
  maxTextWidth,
  trailingGap = true,
  move,
  showLogo = false,
  onHoverStart,
  onHoverEnd,
  onOpen,
}: TickerBadgeProps) {
  const registry = getSharedRegistry();
  const { nativeContextMenu, nativePaneChrome } = useUiCapabilities();
  const key = listing ?? symbol;
  const ticker = typeof registry?.getTicker === "function" ? registry.getTicker(key) : null;
  const financials = typeof registry?.getData === "function" ? registry.getData(key) : null;
  const openTickerContextMenu = useTickerContextMenu({
    ticker,
    financials,
    onOpen,
  });
  const quoteForDisplay = liveQuote ? quote : null;
  const shownMove = liveQuote && move != null && Number.isFinite(move) ? move : null;
  // A badge in a muted table row reads as the row does: muted, plain, no tone of its move.
  const muted = useDataTableRowMuted();
  const weight = muted ? TextAttributes.NONE : TextAttributes.BOLD;
  const text = getTickerBadgeText({ symbol, status, quote, liveQuote, maxTextWidth, move });
  // Never encode a live move by colour alone: if width forced the chip back to the bare symbol without % or ▲/▼, keep the neutral accent tint.
  const showsMoveIndicator = text !== symbol;
  const tone = muted ? colors.textMuted
    : status === "ready" && shownMove != null && showsMoveIndicator
    ? priceColor(shownMove)
    : status === "ready" && quoteForDisplay && showsMoveIndicator
    ? priceColor(quoteForDisplay.changePercent)
    : colors.borderFocused;
  const price = hovered ? getTickerBadgeHoverText({ symbol, status, quote, liveQuote, maxTextWidth, move }) : null;
  const { fg: color, bg: backgroundColor } = tickerBadgeColors(tone, hovered);
  // An ambiguous symbol is worth opening: that is how the listing gets picked.
  const interactive = status !== "loading";
  usePaneLinkMenuEntry(interactive ? `ticker:${key}` : null, tf("Open {ticker}", { ticker: symbol }), () => onOpen(key));

  return (
    <Box paddingRight={trailingGap ? 1 : 0} flexShrink={0} justifyContent={nativePaneChrome ? "center" : undefined}>
      <Box
        flexDirection="row"
        paddingX={1}
        backgroundColor={backgroundColor}
        // A chip as tall as its row runs into the one below in a column of
        // badges; the desktop leaves a hairline of row above and below.
        justifyContent={nativePaneChrome ? "center" : undefined}
        style={nativePaneChrome ? (showLogo ? NATIVE_LOGO_CHIP_STYLE : NATIVE_CHIP_STYLE) : undefined}
        role="button"
        aria-label={symbol}
        data-gloom-context-menu-surface="true"
        onMouseOver={() => {
          onHoverStart?.();
        }}
        onMouseOut={() => {
          onHoverEnd?.();
        }}
        onMouseDown={(event: any) => {
          if (event.button === 2) {
            if (nativeContextMenu !== true) {
              void openTickerContextMenu(event);
            }
            return;
          }
          event.stopPropagation?.();
          event.preventDefault?.();
          if (!interactive) return;
          onOpen(key);
        }}
        onContextMenu={(event: any) => {
          void openTickerContextMenu(event);
        }}
      >
        {nativePaneChrome ? (
          <>
            {showLogo ? (
              <CompanyLogoMark
                symbol={key}
                exchange={ticker?.metadata?.exchange}
                assetCategory={ticker?.metadata?.assetCategory}
                name={ticker?.metadata?.name ?? symbol}
                size="row"
              />
            ) : null}
            <Text fg={color} attributes={weight} style={price ? NATIVE_RESTING_TEXT_UNDER_PRICE : undefined}>
              {text}
            </Text>
            {price ? (
              <Box flexDirection="row" justifyContent="center" alignItems="center" style={NATIVE_PRICE_OVER_RESTING_TEXT}>
                <Text fg={color} attributes={weight}>{price}</Text>
              </Box>
            ) : null}
          </>
        ) : (
          // Cells are exact: the price, centred in the resting text's cells, takes as many.
          <Text fg={color} attributes={weight}>
            {price ? padTo(price, displayWidth(text), "center") : text}
          </Text>
        )}
      </Box>
    </Box>
  );
}

export interface InlineTickerBadgeProps extends Omit<TickerBadgeProps, "status" | "quote"> {
  entry: InlineTickerCatalogEntry;
}

function inlineBadgeStatus(entry: InlineTickerCatalogEntry): TickerBadgeStatus {
  if (entry.status === "ambiguous" || entry.status === "loading") return entry.status;
  return "ready";
}

/**
 * The badge for one catalog entry in running text. A catalog built with
 * `badgeQuotes` leaves the price to this badge, which follows its own symbol's
 * quote, so a tick re-renders the chip instead of the message or document
 * around it.
 */
export function InlineTickerBadge({ entry, ...props }: InlineTickerBadgeProps) {
  const liveQuote = useInlineTickerQuote(entry.liveBadge ? props.symbol : null, entry.ticker);
  return <TickerBadge {...props} status={inlineBadgeStatus(entry)} quote={liveQuote ?? entry.quote} />;
}
