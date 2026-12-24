import { useEffect } from "react";
import { getSharedMarketDataCoordinator } from "../../market-data/coordinator";
import { useInstrumentFinancials } from "../../market-data/hooks";
import type { InstrumentRef } from "../../market-data/request-types";
import { formatMarketPriceWithCurrency, formatSignedMarketPrice, liveQuoteFormatOptions } from "../../market-data/market/format";
import { exchangeShortName, getActiveQuoteDisplay } from "../../market-data/market/status";
import { t } from "../../i18n";
import { useThemeColors } from "../../theme/theme-context";
import { Box, Text, TextAttributes, useUiCapabilities } from "../../ui";
import { logFailure } from "../../utils/log-failure";
import { formatPercentRaw } from "../../utils/format";
import { instrumentIdentityKey } from "../../utils/instrument-identity";
import { PriceSparkline } from "../price-sparkline/view";
import { ClippedText } from "../ui/display";
import { FigureText } from "../ui/figure";
import { usePriceTick } from "../quote-flash";

/** The rows a preview needs: its price, its move and a chart worth reading. */
export const TICKER_PREVIEW_ROWS = 6;
/** A cursor passing down a list asks for nothing; one that stays has the figures refreshed. */
const REFRESH_REST_MS = 250;

/**
 * One instrument at a glance: its price, the day's move and its last year. It draws what the market data store
 * has at once and brings it up to date; a price kept from an earlier session is dimmed until then.
 */
export function TickerPreview({ instrument, name, width, height = TICKER_PREVIEW_ROWS, heading = false }: {
  instrument: InstrumentRef;
  name?: string;
  width: number;
  height?: number;
  /** Names the instrument above its price, where nothing beside the preview does. */
  heading?: boolean;
}) {
  const colors = useThemeColors();
  const { nativePaneChrome } = useUiCapabilities();
  const financials = useInstrumentFinancials(instrument);
  const key = instrumentIdentityKey(instrument);
  const coordinator = getSharedMarketDataCoordinator();
  const saved = coordinator?.getSnapshotEntry(instrument).savedCopyAt != null;
  useEffect(() => {
    if (!coordinator) return;
    const timer = setTimeout(() => {
      coordinator.warmTickerGaps(instrument);
      void coordinator.loadSnapshot(instrument).catch(logFailure("ticker.preview", "Loading a ticker preview failed"));
    }, REFRESH_REST_MS);
    return () => clearTimeout(timer);
  }, [coordinator, key]);

  const quote = financials?.quote;
  const display = getActiveQuoteDisplay(quote);
  const tick = usePriceTick(key, display?.price);
  const options = liveQuoteFormatOptions(quote, quote?.currency, undefined, financials?.quoteMetadata?.instrumentType);
  const change = saved ? null : display?.change;
  const percent = saved ? null : display?.changePercent;
  const venue = exchangeShortName(quote?.exchangeName, quote?.fullExchangeName) || instrument.exchange || "";
  // An index is known by its name, not by the caret feeds put before it.
  const shownSymbol = instrument.symbol.replace(/^\^/, "");
  const shownName = name || quote?.name || "";
  const chartRows = Math.max(1, height - (heading ? 4 : 3));

  return (
    <Box flexDirection="column" width={width} data-gloom-role="ticker-preview">
      {heading && (
        <Box flexDirection="row" gap={1} height={1}>
          <Text flexShrink={0} fg={colors.textBright} attributes={TextAttributes.BOLD}>{shownSymbol}</Text>
          <Box flexGrow={1} flexBasis={0} minWidth={0} overflow="hidden">
            <ClippedText fg={colors.textDim} text={shownName} width={Math.max(1, width - shownSymbol.length - 1)} />
          </Box>
        </Box>
      )}
      <Box flexDirection="row" alignItems={nativePaneChrome ? "baseline" : undefined} justifyContent="space-between"
        style={nativePaneChrome ? { minHeight: "calc(var(--cell-h) * 1.4)" } : undefined}>
        <FigureText tick={tick} fg={saved ? colors.textDim : undefined}>{display ? formatMarketPriceWithCurrency(display.price, quote!.currency, options) : " "}</FigureText>
        {heading && <Text fg={colors.textMuted}>{venue}</Text>}
      </Box>
      <Box flexDirection="row" gap={1} height={1}>
        {change != null && <FigureText part="sub" change={change}>{formatSignedMarketPrice(change, options)}</FigureText>}
        {percent != null && <FigureText part="sub" change={percent}>{formatPercentRaw(percent)}</FigureText>}
      </Box>
      <Box flexDirection="row" alignItems="flex-end" gap={1} height={chartRows} style={nativePaneChrome ? { marginTop: "var(--gloom-space-xs)" } : undefined}>
        <PriceSparkline priceHistory={financials?.priceHistory} width={Math.max(4, width - 3)} height={chartRows} period="1Y" />
        <Text fg={colors.textMuted}>{(financials?.priceHistory?.length ?? 0) > 1 ? t("1Y") : ""}</Text>
      </Box>
    </Box>
  );
}
