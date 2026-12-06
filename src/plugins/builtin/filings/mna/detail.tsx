import { useCallback, useEffect, useMemo, useState } from "react";
import {
  CompositeChart,
  DataTableView,
  PaneStatusBody,
  StatGrid,
  type DataTableColumn,
  type PaneHint,
  type StatItem,
} from "../../../../components";
import { usePaneStatusFooter } from "../../../../components/layout/pane/status-footer";
import { staticSeries } from "../../../../components/chart/static/series";
import { isAccessDenied } from "../../../../api-client/errors";
import type { MnaDeal, MnaDealEvent } from "../../../../api-client/mna";
import { usePlanAccess } from "../../../../api-client/plan-access";
import { useAsyncResource, usePluginPaneState, useShortcut } from "../../../../public/react";
import { useThemeColors } from "../../../../theme/theme-context";
import type { PricePoint } from "../../../../types/financials";
import type { AssetDataProvider } from "../../../../types/data-provider";
import type { TimeRange } from "../../../../time-series/range";
import { Box } from "../../../../ui";
import { useAssetData, usePluginTickerActions } from "../../../runtime";
import { useOpenFilingLink } from "../../shared/open-filing";
import { useResearchCloudSession } from "../../shared/research-cloud-session";
import { useQuoteBoard } from "../../shared/use-quote-board";
import { cachedMnaDeal, loadMnaDeal } from "./client";
import {
  dealSpread,
  electionLeg,
  formatDealValue,
  formatExpectedClose,
  formatListDate,
  formatPercentShort,
  formatPerShare,
  formatPrice,
  inQuoteCurrency,
  isElection,
  legsApart,
  MISSING,
  needsRatioQuote,
  offerSeries,
  outsideDateParts,
  printWhen,
  spreadBasisLabel,
  spreadWithheldReason,
  stageLabel,
  termsDetailLabel,
  termsLabel,
  type SpreadLeg,
} from "./model";
import { formatReaderStamp } from "../../../../utils/utc-time";
import { quoteAgeText } from "../../../../market-data/quotes/freshness";

/** "ACV Auctions Inc. ← Copart, Inc.": the target, then who is buying it. */
export function mnaDealTitle(deal: MnaDeal): string {
  return deal.acquirer ? `${deal.target.name} ← ${deal.acquirer.name}` : deal.target.name;
}

const TIMELINE_COLUMNS: DataTableColumn[] = [
  { id: "date", label: "DATE", width: 8, align: "left" },
  { id: "title", label: "EVENT", width: 30, align: "left", flexGrow: 1 },
  { id: "source", label: "SOURCE", width: 14, align: "left" },
];

const NO_SYMBOLS: string[] = [];
const NO_EVENTS: MnaDealEvent[] = [];

/** History starts this long before the announcement, so the jump shows. */
const LEAD_DAYS = 45;

function shiftDay(date: string, days: number): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
}

const dayOf = (point: PricePoint) => point.date.toISOString().slice(0, 10);

async function dailyCloses(provider: AssetDataProvider, symbol: string, from: string): Promise<PricePoint[]> {
  const ageDays = (Date.now() - Date.parse(`${from}T00:00:00Z`)) / 86_400_000;
  const range: TimeRange = ageDays < 170 ? "6M" : ageDays < 350 ? "1Y" : "5Y";
  const points = provider.getPriceHistoryForResolutionWithMetadata
    ? (await provider.getPriceHistoryForResolutionWithMetadata(symbol, "", range, "1d")).points
    : provider.getPriceHistoryForResolution
      ? await provider.getPriceHistoryForResolution(symbol, "", range, "1d")
      : await provider.getPriceHistory(symbol, "", range);
  return points.filter((point) => Number.isFinite(point.close) && dayOf(point) >= from);
}

/**
 * The target's daily closes since before the announcement, and the listing a
 * ratio pays in when the offer line needs it (an election priced at its cash
 * leg does not).
 */
function useDealHistory(deal: MnaDeal | null, leg: "cash" | "stock" | null) {
  const provider = useAssetData();
  const target = deal?.target.symbol ?? null;
  const ratio = deal && needsRatioQuote(deal.terms) && (leg !== "cash" || !!deal.terms.electionMix) ? deal.terms.ratioSymbol : null;
  const from = deal ? shiftDay(deal.announced, -LEAD_DAYS) : null;
  const [history, setHistory] = useState<{ key: string; target: PricePoint[]; ratio: PricePoint[] } | null>(null);
  const key = `${target}:${ratio}:${from}`;
  useEffect(() => {
    if (!provider || !target || !from) return;
    let cancelled = false;
    void Promise.all([
      dailyCloses(provider, target, from),
      ratio ? dailyCloses(provider, ratio, from) : Promise.resolve([]),
    ]).then(([targetPoints, ratioPoints]) => {
      if (!cancelled) setHistory({ key, target: targetPoints, ratio: ratioPoints });
    }).catch(() => {
      if (!cancelled) setHistory({ key, target: [], ratio: [] });
    });
    return () => { cancelled = true; };
  }, [from, key, provider, ratio, target]);
  return history?.key === key ? history : null;
}

/** A print's time on the reader's clock with its timezone named: `04:24 UTC`, `Fri 19:47 ET`. */
const printClock = (at: number) => formatReaderStamp(at);

/**
 * A leg's latest print as its figure says it: when it traded, after its
 * session when that is not the regular one, and how old it is
 * (`pre-market 04:24 · 2h 50m old`); in a narrow cell the session and time,
 * which are never dropped.
 */
function legFigure(entry: SpreadLeg, now: number, labelSuffix = ""): StatItem {
  const label = labelSuffix ? `${entry.symbol} ${labelSuffix}` : entry.symbol;
  if (entry.at == null) return { id: `leg:${entry.symbol}:${labelSuffix || "last"}`, label, value: formatPrice(entry.price) };
  const when = printWhen(entry.at, entry.session, printClock);
  return {
    id: `leg:${entry.symbol}:${labelSuffix || "last"}`,
    label,
    value: formatPrice(entry.price),
    detail: `${when} · ${quoteAgeText(entry.at, now)}`,
    detailVariants: [when],
    // A row of its own, so its age is never what a narrow cell drops.
    wide: true,
  };
}

export function MnaDealDetail({ id, seed, focused, width, height }: {
  id: string;
  /** The list's copy, drawn while the full deal loads. */
  seed: MnaDeal | null;
  focused: boolean;
  width: number;
  height: number;
}) {
  const colors = useThemeColors();
  const openFilingLink = useOpenFilingLink();
  // Deals as they are announced: Plus and Pro. Free reads them late.
  const pro = usePlanAccess().hasLiveAccess;
  const session = useResearchCloudSession();
  const { pinTicker } = usePluginTickerActions();
  const loader = useCallback(
    (force: boolean) => loadMnaDeal(id, pro, force),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [id, pro, session.requestKey],
  );
  const resource = useAsyncResource(loader, { initialData: () => cachedMnaDeal(id, pro), clearOnError: isAccessDenied });
  const payload = resource.data?.payload ?? null;
  const deal = payload?.deal ?? seed;
  const events = payload?.events ?? NO_EVENTS;
  const [selectedEvent, setSelectedEvent] = usePluginPaneState<string | null>(`mna:event:${id}`, null);

  const symbols = useMemo(
    () => [deal?.target.symbol, deal && needsRatioQuote(deal.terms) ? deal.terms.ratioSymbol : null]
      .filter((value): value is string => !!value),
    [deal],
  );
  const { quotes } = useQuoteBoard(deal?.status === "pending" ? symbols : NO_SYMBOLS);
  const targetQuote = deal?.target.symbol ? quotes.get(deal.target.symbol)?.quote ?? null : null;
  const ratioQuote = deal?.terms.ratioSymbol ? quotes.get(deal.terms.ratioSymbol)?.quote ?? null : null;
  const spread = deal ? dealSpread(deal, targetQuote, ratioQuote) : null;
  const withheldReason = deal && !spread ? spreadWithheldReason(deal, targetQuote, ratioQuote) : null;
  // The leg an election's Offer, premium and offer line are priced at; null for other terms.
  const leg = deal && isElection(deal.terms) ? electionLeg(deal.terms, targetQuote) : null;
  const history = useDealHistory(deal, leg);

  const unaffected = useMemo(() => {
    if (!deal || !history) return null;
    const before = history.target.filter((point) => dayOf(point) < deal.announced);
    return before.at(-1) ?? null;
  }, [deal, history]);

  const stats = useMemo<StatItem[]>(() => {
    if (!deal) return [];
    const items: StatItem[] = [];
    const terms = termsLabel(deal.terms);
    const fullTerms = termsDetailLabel(deal.terms);
    if (spread) {
      const stock = deal.terms.exchangeRatio != null || deal.terms.collar != null || deal.terms.stockValuePerShare != null;
      const currency = targetQuote?.currency ?? null;
      items.push({ id: "offer", label: "Offer", value: formatPerShare(spread.offer, currency, 2), detail: stock || fullTerms !== terms ? fullTerms : undefined });
      // The spread says what its prices are: a dated session close, or two trades and when (or how far apart).
      const basis = spreadBasisLabel(spread.basis, printClock, Date.now(), { dated: true });
      items.push({
        id: "spread",
        label: "Spread",
        value: formatPercentShort(spread.spread),
        detail: `${formatPerShare(Math.abs(spread.offer - spread.price), currency, 2)} · ${basis}`,
        detailVariants: [basis],
        tone: spread.spread < 0 || legsApart(spread.basis) ? "warning" : undefined,
      });
      // Beside a close, the spread at the trades since it (pre-market, after hours), with when or how far apart.
      if (spread.latest) {
        items.push({
          id: "latest",
          label: "Latest",
          value: formatPercentShort(spread.latest.spread),
          detail: spreadBasisLabel(spread.latest.basis, printClock),
          tone: legsApart(spread.latest.basis) ? "warning" : undefined,
        });
      }
      if (spread.annualized != null) items.push({ id: "ann", label: "Ann.", value: formatPercentShort(spread.annualized) });
      if (unaffected && unaffected.close > 0 && (deal.terms.exchangeRatio == null || leg === "cash")) {
        items.push({
          id: "premium",
          label: "Premium",
          value: formatPercentShort(spread.offer / unaffected.close - 1),
          detail: `vs ${formatPrice(unaffected.close)} ${formatListDate(dayOf(unaffected))}`,
        });
      }
    } else {
      items.push({ id: "stage", label: "Status", value: stageLabel(deal) });
      if (terms !== MISSING) {
        items.push({ id: "terms", label: "Terms", value: fullTerms });
      } else if (deal.terms.cashPerShare != null) {
        items.push({ id: "terms", label: "Terms", value: formatPerShare(deal.terms.cashPerShare, deal.terms.currency) });
      }
      if (withheldReason) {
        items.push({ id: "spread", label: "Spread", value: "Withheld", detail: withheldReason, tone: "warning", wide: true });
      }
    }
    items.push({ id: "value", label: "Value", value: formatDealValue(deal.value, deal.valueCurrency, deal.valueUsd) });
    if (deal.status === "completed" || deal.status === "terminated") {
      items.push({ id: "closed", label: deal.status === "completed" ? "Closed" : "Ended", value: deal.closed ? formatListDate(deal.closed) : MISSING });
    } else {
      items.push({ id: "close", label: "Close", value: formatExpectedClose(deal.expectedClose) });
      // The agreement's deadline, with the later one it moves to and on what, and the filing it is read from.
      if (deal.outsideDate) {
        const outside = outsideDateParts(deal.outsideDate);
        items.push({
          id: "outside",
          label: "Outside",
          value: outside.date,
          detail: [outside.extension, outside.source].filter(Boolean).join(" · "),
          detailVariants: [outside.extension ?? outside.source, ""],
          wide: true,
        });
      }
      if (spread) items.push({ id: "stage", label: "Stage", value: stageLabel(deal) });
    }
    // When the headline Offer/Spread is on a session close and extended-hours prints exist since then,
    // show the session-close leg prices first (matching the headline Offer/Spread) before the labeled latest prints.
    const now = Date.now();
    if (spread?.basis.kind === "close" && spread.latest && spread.closeLegs?.length) {
      const closeLabel = spreadBasisLabel(spread.basis, printClock, now, { dated: true });
      for (const entry of spread.closeLegs) {
        items.push({
          id: `close-leg:${entry.symbol}`,
          label: entry.symbol,
          value: formatPrice(entry.price),
          detail: closeLabel,
        });
      }
      for (const entry of spread.legs) items.push(legFigure(entry, now, "latest"));
    } else {
      for (const entry of spread?.legs ?? []) items.push(legFigure(entry, now));
    }
    return items;
  }, [deal, leg, spread, targetQuote?.currency, unaffected, withheldReason]);

  const series = useMemo(() => {
    if (!deal?.target.symbol || !history || history.target.length < 3) return [];
    const days = history.target.map(dayOf);
    const offer = leg === "stock"
      ? offerSeries(deal, history.ratio, days, leg, (close) => inQuoteCurrency(close, ratioQuote?.currency ?? null, targetQuote?.currency))
      : offerSeries(deal, history.ratio, days, leg);
    // Daily closes, so the legend leads with the day its values are (`16 Nov`): the
    // spread beside it says its own basis, and the two are read on the same day's terms.
    const daily = (series: ReturnType<typeof staticSeries>) => ({ ...series, observationKind: "dataset" as const });
    const priced = [
      daily(staticSeries(
        history.target.map((point) => ({ date: point.date, observedAt: point.date, value: point.close })),
        { id: "target", label: deal.target.symbol, color: colors.text, calendarSpaced: true },
      )),
    ];
    if (offer.length >= 2) {
      priced.push(daily(staticSeries(
        offer.map((row) => {
          const date = new Date(`${row.day}T00:00:00Z`);
          return { date, observedAt: date, value: row.value };
        }),
        { id: "offer", label: "Offer", color: colors.positive, calendarSpaced: true },
      )));
    }
    return priced;
  }, [colors.positive, colors.text, deal, history, leg, ratioQuote?.currency, targetQuote?.currency]);

  const selected = events.find((event) => event.id === selectedEvent) ?? events[0] ?? null;
  // A deal's filings are the target's (its proxy, the tender offer for it) or the acquirer's (its S-4, its own 8-K):
  // each opens in the SEC pane of the company whose list holds it, else in the browser.
  const openSource = useCallback((event: MnaDealEvent | null) => {
    if (event?.url) openFilingLink(event.url, { listings: [deal?.target.symbol, deal?.acquirer?.symbol] });
  }, [deal?.acquirer?.symbol, deal?.target.symbol, openFilingLink]);
  const openTarget = useCallback(() => {
    if (deal?.target.symbol) pinTicker(deal.target.symbol, { floating: true });
  }, [deal?.target.symbol, pinTicker]);
  useShortcut((event) => {
    if (!focused || event.targetEditable || event.ctrl || event.meta || event.alt || event.super) return;
    if (event.name === "o" && selected?.url) { event.preventDefault(); openSource(selected); }
    if (event.name === "t" && deal?.target.symbol) { event.preventDefault(); openTarget(); }
  });
  const hints = useMemo<PaneHint[]>(() => [
    ...(selected?.url ? [{ id: "mna-open", key: "o", label: "pen source", onPress: () => openSource(selected) }] : []),
    ...(deal?.target.symbol ? [{ id: "mna-detail-target", key: "t", label: "arget", onPress: openTarget }] : []),
  ], [deal?.target.symbol, openSource, openTarget, selected]);
  usePaneStatusFooter({
    registrationId: "mna:detail",
    loading: resource.loading && !!payload,
    error: payload ? resource.error : null,
    hints,
  });

  const grid = <StatGrid items={stats} width={width} />;
  const gridRows = Math.max(1, Math.ceil(stats.length / Math.max(1, Math.floor(width / 18))));
  const bodyHeight = Math.max(3, height - gridRows);
  const chartHeight = series.length > 0 && bodyHeight >= 14 ? Math.max(6, Math.floor(bodyHeight * 0.45)) : 0;

  return (
    <PaneStatusBody loading={resource.loading && !payload && !seed} error={!payload && !seed ? resource.error : null} subject="deal">
      {deal ? (
        <Box width={width} height={height} flexDirection="column">
          {grid}
          {chartHeight > 0 ? (
            <CompositeChart
              series={series}
              panels={[{ id: "main" }]}
              width={width}
              height={chartHeight}
              focused={false}
              showLegend
              showTimeAxis
              navigable={false}
              formatValue={(value) => formatPrice(value)}
              remoteKind="mna-deal"
            />
          ) : null}
          <DataTableView<MnaDealEvent>
            columns={TIMELINE_COLUMNS}
            items={events}
            focused={focused}
            rootWidth={width}
            rootHeight={Math.max(3, bodyHeight - chartHeight)}
            selection={{ kind: "id", selectedId: selected?.id ?? null, getId: (event) => event.id, onChange: setSelectedEvent }}
            getItemKey={(event) => event.id}
            onActivate={(event) => openSource(event)}
            sortColumnId={null}
            sortDirection="desc"
            renderCell={(event, column, _index, state) => {
              const base = state.selected ? colors.selectedText : colors.text;
              const muted = state.selected ? colors.selectedText : colors.textMuted;
              if (column.id === "date") return { text: formatListDate(event.date), color: muted };
              if (column.id === "source") return { text: event.source, color: muted };
              return { text: event.title, color: base };
            }}
            emptyStateTitle={resource.loading ? "Loading the timeline..." : "No events yet."}
          />
        </Box>
      ) : null}
    </PaneStatusBody>
  );
}
