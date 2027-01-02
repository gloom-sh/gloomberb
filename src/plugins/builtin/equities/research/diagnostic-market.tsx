import { useCallback, useMemo } from "react";
import { apiClient } from "../../../../api-client";
import { isPermanentClientError } from "../../../../api-client/errors";
import {
  Badge, Prose, resolveChartPalette, SectionHeading, spanAxisFormatter, Spinner, StatGrid,
  StaticChartSurface, usePaneFooter, usePaneNoticeFooter, type StatItem,
} from "../../../../components";
import { ExternalLinkText } from "../../../../components/ui";
import { t, tf } from "../../../../i18n";
import { useAppLanguage } from "../../../../i18n/react";
import { useAsyncResource } from "../../../../react/async-resource";
import { priceColor } from "../../../../theme/colors";
import { useThemeColors } from "../../../../theme/theme-context";
import type { BrokerContractRef } from "../../../../types/instrument";
import type { PriceHistoryResult } from "../../../../types/price-history";
import { Box, Text } from "../../../../ui";
import { formatDay } from "../../../../utils/day-format";
import { canonicalTickerKey } from "../../../../utils/exchanges";
import { formatLevelPercent, formatPercent, formatPercentTo } from "../../../../utils/format";
import { useAssetData } from "../../../runtime";
import { DISCLOSURE_CATEGORY_LABELS, disclosureTitle, EXCHANGE_TO_COUNTRY, formatDisclosureFullLocalTime } from "../../filings/disclosures/model";
import { diagnosticPrices, listingReleases, type DiagnosticListing } from "./diagnostic";

type Prices = Extract<ReturnType<typeof diagnosticPrices>, { issue: null }>;

export function useDiagnosticMarket(listing: DiagnosticListing, contract: BrokerContractRef | null | undefined) {
  const provider = useAssetData();
  const { symbol, exchange, company } = listing;
  const history = useCallback(async (force: boolean): Promise<PriceHistoryResult> => {
    if (!provider) throw new Error("Market data unavailable");
    const context = { instrument: contract, cacheMode: force ? "refresh" as const : "default" as const };
    if (provider.getPriceHistoryForResolutionWithMetadata) {
      return provider.getPriceHistoryForResolutionWithMetadata(symbol, exchange, "6M", "1d", context);
    }
    if (provider.getPriceHistoryForResolution) {
      return { points: await provider.getPriceHistoryForResolution(symbol, exchange, "6M", "1d", context), resolution: "1d" as const };
    }
    if (provider.getPriceHistoryWithMetadata) return provider.getPriceHistoryWithMetadata(symbol, exchange, "6M", context);
    return { points: await provider.getPriceHistory(symbol, exchange, "6M", context), resolution: null };
  }, [contract, exchange, provider, symbol]);
  const prices = useAsyncResource(history, { clearOnError: isPermanentClientError });
  const data = prices.data;
  const result = useMemo(() => {
    if (!data) return null;
    if (data.resolution && data.resolution !== "1d") return { issue: "Daily closes are unavailable." } as const;
    return diagnosticPrices(data.points, listing);
  }, [data, listing]);

  const language = useAppLanguage();
  const releases = useCallback(async (_force: boolean, signal: AbortSignal) => {
    const payload = await apiClient.getCloudDisclosures({
      symbols: [canonicalTickerKey(symbol, exchange)], limit: 5,
    }, { signal });
    return listingReleases(payload.items, listing);
  }, [exchange, listing, symbol]);
  const supported = company && !!EXCHANGE_TO_COUNTRY[exchange];
  const filings = useAsyncResource(supported ? releases : null, { clearOnError: isPermanentClientError });
  const sources = useMemo(() => (filings.data ?? []).map((item) => {
    const category = t(DISCLOSURE_CATEGORY_LABELS[item.category] ?? item.category);
    const byline = [item.publisher, formatDisclosureFullLocalTime(item, language)].join(" · ");
    return { id: `release:${item.id}`, url: item.url, label: disclosureTitle(item, language), category, byline, finding: `${category} · ${byline}` };
  }), [filings.data, language]);
  return { prices, result, sources, filings, supported };
}

type Market = ReturnType<typeof useDiagnosticMarket>;

const returnAxis = spanAxisFormatter((value, digits) => formatPercentTo(value / 100, digits), 2);

function MarketChart({ prices, width, focused }: { prices: Prices; width: number; focused: boolean }) {
  const colors = useThemeColors();
  const points = useMemo(() => prices.closes.map(({ date, close }) => {
    const value = (close / prices.closes[0]!.close - 1) * 100;
    return { date: new Date(date), open: value, high: value, low: value, close: value, volume: 0 };
  }), [prices]);
  return (
    <Box flexDirection="column">
      <Prose width={width} color={colors.textDim} figures={false}
        text={tf("Price change from {start} to {end}", { start: formatDay(prices.closes[0]!.date), end: formatDay(prices.worst.through) })} />
      <StaticChartSurface width={width} height={9} points={points} showTimeAxis focused={focused}
        colors={{ ...resolveChartPalette(colors), lineColor: colors.borderFocused }} formatYAxisValue={returnAxis} />
    </Box>
  );
}

function MarketReadings({ prices, width, focused }: { prices: Prices; width: number; focused: boolean }) {
  const colors = useThemeColors();
  const { worst, volatility, previousVolatility, vsAverage, offHigh } = prices;
  const move = (label: string, value: number | null): StatItem => ({
    label, value: formatPercent(value), color: value == null ? colors.textMuted : priceColor(value, colors),
  });
  const returns = [move("Last move", prices.day), move("1 week", prices.week), move("1 month", prices.month), move("3 months", prices.quarter)];
  const risk = [move("From high", offHigh), move("Max drawdown", worst.drawdown)];
  if (vsAverage !== null) risk.push(move("vs 50-day avg", vsAverage));
  if (volatility !== null) risk.push({ label: "20-day vol", value: formatLevelPercent(volatility) });
  return (
    <>
      <StatGrid items={returns} width={width} />
      <MarketChart prices={prices} width={width} focused={focused} />
      <Box flexDirection="column" width={width}>
        <SectionHeading title="Risk and trend" />
        <StatGrid items={risk} width={width} />
      </Box>
      <Box flexDirection="column" width={width}>
        {prices.largerMoves !== null && <Prose width={width}
          text={tf("Larger moves in either direction occurred on {count} of the previous 60 trading days.", { count: prices.largerMoves })} />}
        {offHigh === 0
          ? <Prose width={width} text={t("The latest close is the highest in this period.")} />
          : <Prose width={width} text={tf("A gain of {move} would bring the price back to its {date} high.", {
            move: formatLevelPercent(prices.high.close / prices.closes.at(-1)!.close - 1), date: formatDay(prices.high.date),
          })} />}
        {worst.drawdown < 0 && <Prose width={width} text={[
          tf("The steepest drop began on {peak} and bottomed on {trough}.", { peak: formatDay(worst.peak.date), trough: formatDay(worst.trough.date) }),
          worst.recovered ? tf("It recovered on {date}.", { date: formatDay(worst.recovered) }) : t("The price has yet to recover."),
        ].join(" ")} />}
        {volatility !== null && <Prose width={width} text={previousVolatility !== null
          ? tf("Annualized volatility over the previous 20 sessions was {previous}.", { previous: formatLevelPercent(previousVolatility) })
          : tf("Volatility is annualized using {bars} sessions per year.", { bars: prices.annualization })} />}
      </Box>
    </>
  );
}

export function MarketReview({ market, width, focused }: { market: Market; width: number; focused: boolean }) {
  const colors = useThemeColors();
  const { result, prices, sources, filings, supported } = market;
  const data = prices.data;
  const source = data?.sourceName;
  const notes = result?.issue === null && result.previousVolatility !== null
    ? [tf("Volatility is annualized using {bars} sessions per year.", { bars: result.annualization })] : [];
  const notices = [
    prices.error && prices.data ? t("Daily closes could not be refreshed.") : null,
    filings.error && filings.data ? t("Exchange releases could not be refreshed.") : null,
    data?.savedCopyBehind ? t("Price history is out of date.") : null,
    result?.issue === null && result.shortened ? t("The calculation starts after a gap or an unreliable close.") : null,
    data?.truncatedBefore ? tf("Price history before {date} could not be loaded.", { date: formatDay(data.truncatedBefore) }) : null,
  ].filter((notice): notice is string => !!notice);
  usePaneNoticeFooter({ registrationId: "diagnostic-history", focused, notices: [...notices, ...notes], states: notices, explains: notes });
  usePaneFooter("diagnostic-market", () => ({ info: [
    ...(source && source !== "Gloom Cloud" && !/^(provider|broker):/.test(source)
      ? [{ id: "source", parts: [{ text: source, tone: "muted" as const }] }] : []),
    ...(prices.refreshing ? [{ id: "refresh", progress: true, parts: [{ text: t("refreshing"), tone: "muted" as const }] }] : []),
  ] }), [source, prices.refreshing]);
  return (
    <>
      {result?.issue === null
        ? <MarketReadings prices={result} width={width} focused={focused} />
        : prices.loading ? <Spinner label={t("Loading daily closes…")} />
        : <Prose width={width} text={prices.error ?? t(result?.issue ?? "Daily closes are unavailable.")} />}
      {supported && (
        <Box flexDirection="column" width={width} gap={1}>
          <SectionHeading title="Latest exchange releases" />
          {sources.map((source) => (
            <Box key={source.id} flexDirection="column" width={width}>
              <Box flexDirection="row" gap={1} flexWrap="wrap">
                <Badge label={source.category} />
                <Text fg={colors.textDim}>{source.byline}</Text>
              </Box>
              <ExternalLinkText label={source.label} url={source.url} color={colors.textBright} />
            </Box>
          ))}
          {filings.loading ? <Spinner label={t("Loading releases…")} />
            : !sources.length && <Prose width={width} color={colors.textDim} text={filings.error ?? t("No recent releases for this listing.")} />}
        </Box>
      )}
    </>
  );
}
