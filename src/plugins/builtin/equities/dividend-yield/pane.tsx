import { t, tf } from "../../../../i18n";
import { useAppLanguage } from "../../../../i18n/react";
import { SCHEDULED_DIVIDEND } from "../../../../utils/declared-dividends";
import { dayCell, formatDay } from "../../../../components/ui/day-cell";
import { formatDaysInText, withoutPaddedDays } from "../../../../utils/day-format";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { regularSessionValuationPrice } from "../../../../market-data/quotes/regular-session-valuation";
import {
  chartTableChromeRows,
  ChartTableHeader,
  chartTableLayout,
  DataTableView,
  ExternalLinkText,
  scalarPoint,
  spanAxisFormatter,
  statGridColumns,
  staticSeries,
  useChartTableSelection,
  usePaneFooter,
  usePaneMenuItems,
  usePaneNoticeFooter,
  usePaneTicker,
  type DataTableCell,
  type DataTableKeyEvent,
  type StatItem,
} from "../../../../components";
import { useAsyncResource } from "../../../../react/async-resource";
import { colors, priceColor } from "../../../../theme/colors";
import { Box, TextAttributes, useUiCapabilities } from "../../../../ui";
import { MISSING_VALUE, displayWidth, formatCurrency, formatDistributionAmount, formatPercentRaw } from "../../../../utils/format";
import { NOT_MEANINGFUL_TEXT } from "../../../../utils/growth";
import { resolveCurrencyUnit } from "../../../../utils/currency-units";
import { savedStockDisplay } from "../../../../tickers/search/listing-index";
import { useListingTitle } from "../../../../tickers/use-header-listing";
import { parsePublicTickerKey, publicTickerKey } from "../../../../utils/exchanges";
import { forwardDividendNote, lapseValue, lastPaidNote, UNEVEN_REGULAR_PAYMENTS } from "../../../../utils/forward-dividend";
import { nextHeaderSort } from "../../../../utils/sort-values";
import { handleRefreshKey, loadingErrorFooterInfo } from "../../../../components/data-table/table-pane";
import { SignInWall } from "../../../cloud-ui";
import { useOpenFilingLink } from "../../shared/open-filing";
import { isCloudSessionRequired, useResearchCloudSession } from "../../shared/research-cloud-session";
import { fetchDividendData, filedTrailingEpsBasis, reconcileDividendPayout, repriceDividendMetrics, statedForwardRate, type DividendData } from "./client";
import { dividendReferencePrice } from "../../../../utils/trailing-dividend";
import { useTickerQuoteStream } from "../../../../state/hooks/live-ticker-financials";
import { buildTrailingCashChartPoints, convertedFromText, declaredDividendRow, dividendAmountDigits, dividendRowStatus, formatConvertedAmount, formatDeclaredAmount, formatDividendRowAmount, formatDividendYield, formatTrailingCash, formatYearChange, forwardEstimateText, growthPaymentsDetail, PAYOUT_BASIS, PAYOUT_NOT_MEANINGFUL, recentAmountDigits, staleHistoryText, toDividendRows, trailingPaymentsText, trailingSpecialText, withDividendTrend, type DividendAmountDigits, type DividendRow } from "./view";
import {
  DEFAULT_SORT_PREFERENCE,
  SCHEDULE_LINK_LABEL,
  buildDividendColumns,
  sortRows,
  sourceLinksWidth,
  type DividendColumn,
  type DividendColumnId,
  type DividendSortPreference,
} from "./model";
import type { DividendMetrics, GrowthPayments } from "./types";
import { dividendPriceStatus, dividendPriceTime, dividendQuotePriceMetadata } from "./reference-price";
import { footerStamp } from "../../../../components/layout/pane/footer/freshness";
import type { FundBondFacts } from "../../../../api-client/fund-facts";
import { resolveTickerInstrumentKind } from "../../../../tickers/instrument-kind";
import { mayBeUsEquityOrFundTicker } from "../../../../utils/sec";
import { useFundFacts } from "../../filings/sec/fund-facts-view";
import { usePaneInstance } from "../../../../state/app/context";
import { useRemoteUiNode } from "../../../../remote/semantic-tree";
import { DividendRankingView, rankSymbolsOf } from "./ranking-view";
import { bondFigures } from "../../../../market-data/bond-funds";

/** A per-share rate; one converted from the currency the company declares in goes to two decimals of its source's unit. */
function formatRate(value: number | null, currency: string, converted = false, subUnit?: string): string {
  if (value == null) return MISSING_VALUE;
  return converted ? formatConvertedAmount(value, currency, subUnit) : formatDistributionAmount(value, currency);
}

function formatGrowth(value: number | null): string {
  if (value == null) return MISSING_VALUE;
  return formatPercentRaw(value * 100);
}

/** A growth figure, "N/M" off a year that paid nothing, or "n/a" with how many payments its short year holds. */
function growthItem(id: string, label: string, growth: number | null, payments: GrowthPayments | null | undefined, notMeaningful?: boolean): StatItem {
  if (growth == null && notMeaningful) return { id, label, value: NOT_MEANINGFUL_TEXT };
  if (growth == null && payments) {
    return { id, label, value: "n/a", detail: growthPaymentsDetail(payments) };
  }
  return { id, label, value: formatGrowth(growth), color: priceColor(growth ?? 0) };
}

function formatDate(date: Date | null): string {
  return date ? formatDay(date) : MISSING_VALUE;
}

function formatFrequency(freq: DividendMetrics["paymentFrequency"]): string {
  if (!freq) return MISSING_VALUE;
  switch (freq) {
    case "monthly": return t("Monthly");
    case "quarterly": return t("Quarterly");
    case "semi-annual": return t("Semi-Annual");
    case "annual": return t("Annual");
    case "irregular": return t("Irregular");
  }
}

/** The dividend figures over the history chart, most important first so a short pane keeps the yields. */
function buildMetricItems(metrics: DividendMetrics, currency: string, hasHistory: boolean, short: boolean,
  declared: DividendData["declared"], bond: FundBondFacts | null = null, convertedFrom?: string, convertedSubUnit?: string): StatItem[] {
  // The rates of a listing paid in a conversion of what its company declares say what they were converted from.
  const converted = convertedFrom ? { detail: convertedFromText(convertedFrom) } : {};
  const scheduledPay = !!metrics.scheduled && metrics.nextPayDate?.toISOString().slice(0, 10) === metrics.scheduled.payDate;
  const exDate: StatItem[] = metrics.nextExDividendDate
    ? [{ id: "next-ex", label: "Next ex", value: formatDate(metrics.nextExDividendDate), essential: true,
      ...metrics.scheduled ? { detail: SCHEDULED_DIVIDEND } : metrics.nextExDividendDateListing ? { detail: `from ${metrics.nextExDividendDateListing}` } : {} }]
    : hasHistory ? [] : [{ id: "last-ex", label: "Last ex", value: formatDate(metrics.lastExDividendDate) }];
  const basis = metrics.lapse ? lastPaidNote(metrics.lapse)
    : metrics.forwardYield == null ? null
    : forwardEstimateText(metrics) ?? (metrics.forwardBasis === "uneven" ? UNEVEN_REGULAR_PAYMENTS : forwardDividendNote(metrics.forwardRateAsOf, { declared, currency }));
  // Its day reads first, as the figures' dates do.
  const dated = basis?.startsWith("as of ")
    ? tf("as of {date}", { date: formatDaysInText(basis.slice(6)) })
    : basis ? formatDaysInText(basis) : null;
  // "not SEC" in the grid: the SEC yield is the next cell, and the long form costs the header a column.
  const notSec = (note: string | null) => bond ? [note, "not SEC"].filter(Boolean).join(", ") : note;
  const forwardNote = metrics.forwardEstimate ? null : notSec(dated);
  // A regular payer's year with fewer payments than its cadence pays says how many the yield counts.
  const trailingNote = notSec([trailingPaymentsText(metrics.trailingPayments), trailingSpecialText(metrics, currency)]
    .filter(Boolean).join(", ") || null);
  const ttmLabel = bond ? (short ? "TTM dist" : "TTM dist yld") : short ? "TTM yld" : "TTM yield";
  const fwdLabel = bond ? (short ? "Fwd dist" : "Fwd dist yld") : short ? "Fwd yld" : "Fwd yield";
  const sec = bond ? bondFigures(bond).find((figure) => figure.key === "secYield") : undefined;
  return [
    { id: "ttm-yield", essential: true, label: ttmLabel, value: `${formatDividendYield(metrics.trailingYield)}${metrics.trailingEstimates?.length ? " estimated" : ""}`,
      ...(trailingNote ? { detail: trailingNote } : {}) },
    // Dated by the distribution it annualizes, or marked declared (with its stated amount) beside the next ex-date;
    // a dividend that stopped has none, dated by its last ex-date, and a monthly payer's history that ends says so.
    metrics.lapse
      ? { id: "forward-yield", essential: true, label: fwdLabel, value: lapseValue(metrics.lapse), ...(forwardNote ? { detail: forwardNote } : {}) }
      : { id: "forward-yield", essential: true, label: fwdLabel, value: `${formatDividendYield(metrics.forwardYield)}${metrics.forwardEstimate ? " estimated" : ""}`,
        ...(forwardNote ? { detail: forwardNote } : {}) },
    ...(metrics.forwardEstimate ? [{ id: "forward-fx", essential: true, label: metrics.forwardEstimate.fixingDate ? "FX fixing" : "FX basis",
      value: metrics.forwardEstimate.fixingDate ? formatDay(metrics.forwardEstimate.fixingDate) : `${metrics.forwardEstimate.declaredCurrency}, ${metrics.forwardEstimate.declaredAmount != null ? "not fixed" : "FX unknown"}` }] : []),
    // The 30-day SEC yield as the fund's sponsor publishes it, dated.
    ...(sec ? [{ id: "sec-yield", label: short ? "SEC yld" : "SEC yield", value: sec.text, ...(sec.date ? { detail: `as of ${formatDay(sec.date)}` } : {}) }] : []),
    { id: "ttm-rate", essential: false, label: short ? "TTM/sh" : "TTM/share", value: formatRate(metrics.trailingRate, currency, !!convertedFrom, convertedSubUnit),
      ...metrics.trailingRate != null ? converted : {} },
    // The trailing year's total says so here too, as beside the forward yield.
    { id: "forward-rate", essential: false, label: short ? "Fwd/sh" : "Fwd/share", value: formatRate(metrics.forwardRate, currency, !!convertedFrom, convertedSubUnit),
      ...metrics.forwardRate == null ? {} : metrics.forwardBasis === "uneven" ? { detail: [UNEVEN_REGULAR_PAYMENTS, converted.detail].filter(Boolean).join(", ") } : converted },
    { ...growthItem("growth-1y", short ? "1Y chg" : "1Y growth", metrics.growth1Y, metrics.growth1YPayments, metrics.growth1YNotMeaningful), essential: false },
    { ...growthItem("cagr-3y", "3Y CAGR", metrics.growth3Y, metrics.growth3YPayments, metrics.growth3YNotMeaningful), essential: false },
    { id: "payout", essential: false, label: "Payout", value: metrics.payoutNotMeaningful ? PAYOUT_NOT_MEANINGFUL : metrics.payoutRatio != null ? `${(metrics.payoutRatio * 100).toFixed(1)}%` : MISSING_VALUE,
      detail: t(PAYOUT_BASIS) },
    { id: "cadence", essential: false, label: "Cadence", value: formatFrequency(metrics.paymentFrequency) },
    ...exDate,
    ...(metrics.scheduled ? [{ id: "record", label: "Record date", value: formatDay(metrics.scheduled.recordDate),
      essential: true, detail: SCHEDULED_DIVIDEND }] : []),
    ...(metrics.scheduled && !scheduledPay ? [{ id: "scheduled-pay", label: "Scheduled pay", value: formatDay(metrics.scheduled.payDate),
      essential: true, detail: SCHEDULED_DIVIDEND }] : []),
    // A pay date only the company's other listing states names it (from HSBA:LSE).
    ...(metrics.nextPayDate ? [{ id: "next-pay", essential: true, label: "Next pay", value: formatDate(metrics.nextPayDate),
      ...scheduledPay ? { detail: SCHEDULED_DIVIDEND } : metrics.nextPayDateListing ? { detail: `from ${metrics.nextPayDateListing}` } : {} }] : []),
  ];
}

/**
 * The terminal grid gives a label at most half its cell; where the figures the
 * kit keeps come out in columns narrower than that, the labels would clip.
 */
function labelsClip(items: readonly StatItem[], width: number): boolean {
  if (items.length < 2) return false;
  const columns = statGridColumns([...items], width);
  const cell = Math.floor((width - 2 - 2 * (columns - 1)) / columns);
  const labels = Math.max(...items.map((item) => displayWidth(t(item.label))));
  return Math.floor(cell / 2) < labels + 1;
}

const rowKey = (row: DividendRow) => row.key;

function renderCell(
  row: DividendRow,
  column: DividendColumn,
  digits: { amount: DividendAmountDigits; declared: DividendAmountDigits },
  converted = false,
  subUnit?: string,
  openNotice?: (url: string) => void,
): DataTableCell {
  switch (column.id) {
    case "exDate":
      return { ...dayCell(row.exDate), color: colors.textDim };
    case "amount":
      return {
        text: formatDividendRowAmount(row, converted, subUnit, digits.amount),
        color: colors.textBright,
        attributes: TextAttributes.BOLD,
      };
    case "yearChange":
      return { text: formatYearChange(row), color: row.yearChange == null ? colors.textDim : priceColor(row.yearChange) };
    case "trailingCash":
      return { text: formatTrailingCash(row, digits.amount, converted, subUnit), color: row.trailingCash == null ? colors.textDim : colors.text };
    case "declared":
      return { text: row.declared ? formatDeclaredAmount(row.declared, digits.declared) : "", color: colors.textDim };
    case "currency":
      return { text: row.currency, color: colors.textDim };
    case "status":
      return { text: dividendRowStatus(row), color: colors.textDim };
    case "source":
      return sourceCell(row, column.width, openNotice);
  }
}

/**
 * A sourced row's links: its publisher opens the notice, and the schedule
 * follows it only in a column with the room for both whole. In less (the
 * column the pane fits to its width, or the cells of it the pane's edge
 * leaves), the publisher's link stands alone, cut where its room ends, and
 * the schedule opens from the selected row's menu.
 */
function sourceCell(row: DividendRow, width: number, openNotice?: (url: string) => void): DataTableCell {
  const text = row.source ?? "";
  if (!row.sourceUrl) return { text, color: colors.textDim };
  const schedule = sourceLinksWidth(row) <= width ? row.sourceScheduleUrl : undefined;
  return {
    text,
    color: colors.textDim,
    contentWidth: sourceLinksWidth(row, !!schedule),
    content: (
      <Box flexDirection="row" gap={1}>
        <ExternalLinkText url={row.sourceUrl} label={text} width={schedule ? displayWidth(text) : width} onOpen={openNotice} />
        {schedule ? <ExternalLinkText url={schedule} label={SCHEDULE_LINK_LABEL} width={displayWidth(SCHEDULE_LINK_LABEL)} onOpen={openNotice} /> : null}
      </Box>
    ),
  };
}

type DividendPaneProps = { focused: boolean; width: number; height: number; loadData?: typeof fetchDividendData };

/** One ticker's dividends, or several ranked by yield when the pane was opened with a list (`shot DVD KO JNJ`). */
export function DividendYieldPane(props: DividendPaneProps) {
  const ranked = rankSymbolsOf(usePaneInstance()?.settings);
  return ranked.length > 1 ? <DividendRankingView symbols={ranked} {...props} /> : <DividendTickerPane {...props} />;
}

function DividendTickerPane({ focused, width, height, loadData = fetchDividendData }: DividendPaneProps) {
  const { symbol, ticker, financials } = usePaneTicker();
  const language = useAppLanguage();
  // A saved label that differs from the listing's name may be the user's own.
  const binding = usePaneInstance()?.binding;
  const listing = binding?.kind === "fixed" && binding.symbol === symbol ? binding.listing : undefined;
  const savedName = ticker?.metadata.name?.trim();
  const sourceName = financials?.quote?.name?.trim() || listing?.name.trim();
  const preferSaved = language === "zh-CN" && ticker && savedName && savedName !== sourceName
    && !savedStockDisplay(ticker.metadata);
  useListingTitle(symbol, financials?.quote, "DVD ", preferSaved ? savedName : undefined);
  // A US company's 8-K opens in its SEC pane; an exchange's notice in the browser.
  const openFilingLink = useOpenFilingLink();
  const openNotice = useCallback((url: string) => openFilingLink(url, { symbol }), [openFilingLink, symbol]);
  const { nativePaneChrome } = useUiCapabilities();
  // Yields are repriced from the quote on every render, so streaming it is all
  // it takes for them to move with the stock. A yield to two decimals needs
  // about one update a second, not the fast lane of a price on screen.
  useTickerQuoteStream(ticker ? symbol : null, ticker, { surface: "detail", visible: false, weight: 40 });
  const cloudSession = useResearchCloudSession();
  // A US-listed bond fund's SEC yield, from the same fund facts ETF and DES read.
  const fundSymbol = ticker && resolveTickerInstrumentKind(ticker, financials) === "fund" && mayBeUsEquityOrFundTicker(ticker) ? ticker.metadata.ticker : null;
  const bond = useFundFacts(fundSymbol).data?.payload?.bond ?? null;
  const quoteCurrency = financials?.quote?.currency;
  // The listing's own symbol beside its venue: a `ULVR:LSE` key is ULVR on LSE, never a symbol of that name.
  const listingKey = ticker?.metadata.ticker ?? symbol;
  const parsedListing = listingKey ? parsePublicTickerKey(listingKey) : null;
  const listingSymbol = parsedListing?.symbol ?? null;
  const exchange = parsedListing?.exchange ?? ticker?.metadata.exchange ?? "";
  // The regular session's price: after the close, the close rather than an after-hours print.
  const quotePrice = regularSessionValuationPrice(financials?.quote);

  const [sortPreference, setSortPreference] = useState<DividendSortPreference>(DEFAULT_SORT_PREFERENCE);
  // Null follows the table's first row, including after a reload.
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  // Ten years of history must not be refetched on every live price tick, so the
  // quote is read through a ref instead of being an effect dependency.
  const quoteRef = useRef({ price: quotePrice, currency: quoteCurrency });
  quoteRef.current = { price: quotePrice, currency: quoteCurrency };
  // The forward rate the ticker's fundamentals state, read only when the summary is missing. Fundamentals can
  // arrive after the read, so a new stated rate reads again; a price tick does not.
  const stated = statedForwardRate(financials);
  const statedKey = stated ? `${stated.rate}|${stated.exDate}|${stated.currency}` : "";
  const statedRef = useRef(stated);
  statedRef.current = stated;

  const request = useCallback(() => loadData(listingSymbol!, quoteRef.current.price, exchange, quoteRef.current.currency, {
    noDataMessage: language === "zh-CN"
      ? tf("No dividend data found for {symbol}", { symbol: publicTickerKey(listingSymbol!, exchange) })
      : undefined,
    loadStatedForwardRate: () => statedRef.current,
  }), [exchange, language, loadData, listingSymbol, cloudSession.requestKey, cloudSession.displayScope, statedKey]);
  const { data, loading, error, updatedAt, reload: refresh } = useAsyncResource(listingSymbol ? request : null, {
    savedCopy: cloudSession.displayScope ? { key: ["dividend-yield", listingSymbol, exchange, cloudSession.displayScope] } : null,
  });
  // An integrity response may contain no usable rows. Retain only historical
  // rows from this resource; its new unavailable metrics remain authoritative.
  const lastHistory = useRef<{ request: typeof request; data: DividendData } | null>(null);
  useEffect(() => {
    if (data && (data.historyAvailable !== false || data.payments.length > 0)) lastHistory.current = { request, data };
  }, [data, request]);
  const historyData = data?.historyError && data.payments.length === 0 && lastHistory.current?.request === request
    ? lastHistory.current.data : data;
  const authWall = !data && isCloudSessionRequired(error);
  useEffect(() => { if (updatedAt !== null) setSelectedKey(null); }, [updatedAt]);

  const payments = historyData?.payments ?? [];
  const currency = data?.currency ?? payments[0]?.currency ?? resolveCurrencyUnit(ticker?.metadata.currency).currency;
  const paneReferencePrice = dividendReferencePrice(quotePrice, quoteCurrency, currency);
  const currentPrice = paneReferencePrice ?? data?.price ?? null;
  const priceMetadata = paneReferencePrice != null && financials?.quote
    ? dividendQuotePriceMetadata(financials.quote) : data;
  const priceAsOf = dividendPriceTime(priceMetadata?.priceAsOf);
  const priceStatus = dividendPriceStatus(currentPrice, priceAsOf, priceMetadata?.priceStale);

  usePaneFooter("dividend-yield", () => {
    const active = loadingErrorFooterInfo(loading, authWall ? null : error ?? data?.historyError ?? data?.summaryError ?? null);
    if (active.length > 0) return { info: active };
    // The reference price's date when it is not today's, as every footer dates its data; a stale one says so
    // whatever its day. When the history was fetched is not the footer's: a stale history is a notice.
    const stamp = footerStamp(priceAsOf);
    if (priceStatus === "unknown-time") return { info: [{ id: "source-time", notice: t("The price behind the yield has no time, so it may be out of date."), parts: [{ text: t("Reference price time unavailable"), tone: "warning" }] }] };
    const stale = priceStatus === "stale";
    if (!stale && (currentPrice == null || !stamp)) return { info: [] };
    const label = stale ? t("Stale price") : t("price as of");
    const tone = stale ? "warning" as const : "muted" as const;
    return { info: [{ id: "source-time",
      ...(stale ? {
        notice: t("The price behind the yield is out of date."),
        ...(stamp ? { row: { parts: [{ text: `${t("price as of")} ${stamp.full}`, tone: "muted" as const }], variants: [[{ text: stamp.day, tone: "muted" as const }]] } } : {}),
      } : {}),
      parts: [{ text: stamp ? `${label} ${stamp.full}` : label, tone }],
      variants: stamp && stamp.full !== stamp.day ? [[{ text: `${label} ${stamp.day}`, tone }]] : [] }] };
  }, [authWall, currentPrice, data?.historyError, data?.summaryError, error, loading, priceAsOf, priceStatus]);

  const sourceWarnings = [
    ...(data?.stale ? [staleHistoryText(data.fetchedAt)] : []),
    ...(data?.cashVerificationWarning ? [data.cashVerificationWarning] : []),
  ];
  usePaneNoticeFooter({
    registrationId: "dividend-yield-notices",
    notices: sourceWarnings,
    states: sourceWarnings,
    focused,
    enabled: !authWall,
  });
  const trailingEps = filedTrailingEpsBasis(financials);
  const metrics = data?.metrics
    ? reconcileDividendPayout(repriceDividendMetrics(data.metrics, currentPrice), trailingEps, currency || undefined)
    : undefined;
  const nextPayDate = metrics?.nextPayDate?.toISOString().slice(0, 10);
  const chartPoints = useMemo(
    () => data?.historyAvailable === false ? [] : buildTrailingCashChartPoints(payments),
    [data?.historyAvailable, payments],
  );
  const rows = useMemo(() => {
    // The pay date a history record carries dates its status here; a report states it as the row's `paymentDate`.
    const listed = toDividendRows(payments).map((row, index): DividendRow => {
      const paidOn = payments[index]?.paymentDate;
      return paidOn ? { ...row, payDate: paidOn.toISOString().slice(0, 10) } : row;
    });
    const listedDates = new Set(listed.map((row) => row.exDate));
    const notices = new Map<string, Partial<DividendRow>>();
    const ahead: DividendRow[] = [];
    for (const dividend of data?.declared ?? []) {
      if (!dividend.source || !currency) continue;
      const notice = { pending: true as const, ...(dividend.payDate ? { payDate: dividend.payDate } : {}), ...(dividend.special ? { special: true as const } : {}),
        source: dividend.source.publisher, sourceUrl: dividend.source.url, sourceScheduleUrl: dividend.source.scheduleUrl };
      // A declaration the history already holds (ex-dated, its cash not fixed yet) is that row: the row keeps the
      // cash the listing and the issuer state and takes the notice. One still ahead of the history is a row of its own.
      if (listedDates.has(dividend.exDate)) notices.set(dividend.exDate, notice);
      else ahead.push({ ...declaredDividendRow(dividend, currency), ...notice });
    }
    return withDividendTrend([...ahead, ...listed.map((row): DividendRow => ({ ...row, ...notices.get(row.exDate) }))], payments, chartPoints);
  }, [chartPoints, currency, data?.declared, payments]);
  const sortedRows = useMemo(() => sortRows(rows, sortPreference), [rows, sortPreference]);
  const convertedFrom = historyData?.convertedFrom;
  const convertedSubUnit = historyData?.convertedSubUnit;
  const columns = useMemo(() => buildDividendColumns(rows, !!convertedFrom, convertedSubUnit, width)
    .map(column => ({ ...column, label: t(column.label), ...(column.title ? { title: t(column.title) } : {}) })), [rows, convertedFrom, convertedSubUnit, width, language]);
  const formatCash = useCallback((value: number) => formatDistributionAmount(value, currency), [currency]);
  const formatCashAxis = useMemo(
    () => spanAxisFormatter((value, digits) => formatCurrency(value, currency, Math.max(2, digits)), 2),
    [currency],
  );
  // Payments before the first full trailing year or after today have no point on the line.
  const chartSpan = chartPoints.length >= 2
    ? { first: chartPoints[0]!.date.getTime(), last: chartPoints.at(-1)!.date.getTime() } : null;
  const rowDate = useCallback((row: DividendRow) => {
    const time = Date.parse(`${row.exDate}T00:00:00Z`);
    return chartSpan && time >= chartSpan.first && time <= chartSpan.last ? new Date(time) : null;
  }, [chartSpan?.first, chartSpan?.last]);
  const selectedId = sortedRows.some((row) => row.key === selectedKey) ? selectedKey : sortedRows[0]?.key ?? null;
  const selectedSchedule = sortedRows.find((row) => row.key === selectedId)?.sourceScheduleUrl;
  usePaneMenuItems("dividend-notice-schedule", () => selectedSchedule ? [{
    id: "dividend-notice-schedule", label: t("Open dividend schedule"),
    onSelect: () => openNotice(selectedSchedule),
  }] : [], [language, openNotice, selectedSchedule]);
  const link = useChartTableSelection({
    rows: sortedRows, getId: rowKey, getDate: rowDate, selectedId, onSelect: setSelectedKey, focused,
  });
  // When the chart cursor is pinned to a selected ex-date, date the legend so it never contradicts current TTM/share above.
  const legendDate = link.cursorDate ? withoutPaddedDays(formatDay(link.cursorDate.toISOString().slice(0, 10))) : null;
  // A step through the kit, so an annual raise reads as a stair in the legend's units.
  const series = useMemo(() => [staticSeries(
    chartPoints.map((point) => scalarPoint(point.date, point.close)),
    { id: "ttm-dividend", label: legendDate ? `${t("TTM dividend")} (${legendDate})` : t("TTM dividend"), color: colors.positive, style: "step", calendarSpaced: true },
  )], [chartPoints, legendDate, language]);
  // The header row, plus the scrollbar row once the columns overflow the pane.
  const tableChromeRows = chartTableChromeRows(columns, width);
  // One precision down the recent rows of each amount column, in each unit it writes.
  const digits = useMemo(() => ({
    amount: recentAmountDigits(rows, !!convertedFrom, convertedSubUnit),
    declared: dividendAmountDigits(rows.flatMap((row) => row.declared ? [row.declared] : [])),
  }), [rows, convertedFrom, convertedSubUnit]);
  const renderRowCell = useCallback((row: DividendRow, column: DividendColumn) => renderCell(row, column, digits, !!convertedFrom, convertedSubUnit, openNotice),
    [convertedFrom, convertedSubUnit, digits, openNotice]);
  const fullFigures = metrics ? buildMetricItems(metrics, currency, payments.length > 0, false, data?.declared, bond, convertedFrom, convertedSubUnit) : [];
  const keptFigures = chartTableLayout({
    width, height, figures: fullFigures, tableRows: sortedRows.length, tableChromeRows, chart: chartPoints.length >= 2 ? {} : null,
  }).figures;
  // The desktop grid never clips a label; the terminal shortens them rather than clip.
  const figures = metrics && !nativePaneChrome && labelsClip(keptFigures, width)
    ? buildMetricItems(metrics, currency, payments.length > 0, true, data?.declared, bond, convertedFrom, convertedSubUnit) : fullFigures;

  const handleHeaderClick = useCallback((columnId: string) => {
    setSortPreference((current) => nextHeaderSort(current, columnId as DividendColumnId, {
      firstDirection: "desc",
      resetTo: DEFAULT_SORT_PREFERENCE,
    }));
  }, []);

  // Only a bare r refreshes; Cmd/Ctrl+Shift+R belongs to the window.
  const handleKeyDown = useCallback((event: DataTableKeyEvent) => (
    handleRefreshKey(event, refresh, { stopPropagation: true })
  ), [refresh]);

  const emptyTitle = !symbol
    ? "Select a ticker."
    : loading
      ? "Loading dividends..."
      : error ?? (data?.historyAvailable ? "No cash distributions reported." : "Dividend history unavailable.");
  // The cash history read and holding no distribution: the empty table is the answer, which a report of the view gives
  // and succeeds on, not a view with no data.
  const noDistributions = !!symbol && !authWall && !loading && !error && data?.historyAvailable === true && rows.length === 0;
  useRemoteUiNode(noDistributions ? { role: "report-empty-answer", label: "Cash distributions", getMetadata: () => ({ text: emptyTitle }) } : null);

  if (authWall) return <SignInWall placement="dividend-yield-signin" action="view dividend history" needsVerification={cloudSession.needsVerification} />;

  return (
    <DataTableView<DividendRow, DividendColumn>
      focused={focused}
      selection={{ kind: "id", selectedId, getId: rowKey, onChange: (id) => setSelectedKey(id) }}
      onActivate={(row) => { if (row.sourceUrl) openNotice(row.sourceUrl); }}
      rowNote={(row) => row.pending && row.payDate && row.payDate !== nextPayDate
        ? { text: tf("Payable {date}", { date: formatDay(row.payDate) }), tone: "muted" } : null}
      onRootKeyDown={handleKeyDown}
      resetScrollKey={symbol}
      rootWidth={width}
      rootHeight={height}
      rootBefore={metrics || chartPoints.length >= 2 ? (
        <ChartTableHeader width={width} height={height} tableRows={sortedRows.length} tableChromeRows={tableChromeRows}
          figures={figures}
          chart={chartPoints.length >= 2 ? {
            series, formatValue: formatCash, formatAxisValue: formatCashAxis, remoteKind: "dividend-ttm-history", ...link,
          } : null} />
      ) : undefined}
      columns={columns}
      items={sortedRows}
      sortColumnId={sortPreference.columnId}
      sortDirection={sortPreference.direction}
      onHeaderClick={handleHeaderClick}
      getItemKey={rowKey}
      renderCell={renderRowCell}
      selectedTextOverridesCellColor
      emptyStateTitle={emptyTitle}
    />
  );
}
