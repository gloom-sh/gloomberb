import { MISSING_VALUE } from "../../../../utils/format";
import { useCallback, useMemo, useRef, useState } from "react";
import { Box, Text, TextAttributes, useUiCapabilities, type ScrollBoxRenderable } from "../../../../ui";
import { t } from "../../../../i18n";
import { formatDaysInText } from "../../../../utils/day-format";
import { wrapTextLines } from "../../../../utils/text-wrap";
import { usePaneSettingValue, useShortcut } from "../../../../public/react";
import { createDataTableCsv } from "../../../../components/data-table/export";
import { dropColumnsToFit } from "../../../../components/ui/table-layout";
import { delayedFooterSegment, DataTableStackView, DetailScrollBody, KeyValueRow, PaneStatusBody, StatGrid, usePaneFooter, usePaneNoticeFooter, usePaneStatusFooter, usePaneTabs, usePaneTicker, type DataTableCell, type DataTableColumn } from "../../../../components";
import { useThemeColors } from "../../../../theme/theme-context";
import type { PaneProps } from "../../../../types/plugin";
import type { TapeQuote, TapeSnapshot, TapeTrade } from "../../../../api-client/tape";
import { canonicalExchange } from "../../../../utils/exchanges";
import { listingIdentity } from "../../shared/ticker-request";
import { SignInWall } from "../../../cloud-ui";
import { isCloudSessionRequired, useResearchCloudSession } from "../../shared/research-cloud-session";
import { newestFirst, quoteKey, quoteSpread, stickyTapePriceDigits, tapeClockNewYork, tapeConnection, tapeConditionWords, tapePrice, tapeQuantity, tapeStampNewYork, tapeStatistics, tapeTicks, tapeAfterMoment, tapeMoment, tapeTimeOrder, tapeVenue, tradeKey, type TapeDigits } from "./model";
import { activeUsMarketSession } from "../../../../market-data/market/freshness";
import { useMinuteClock } from "../../../../react/minute-clock";
import { usePinnedList } from "../../../../components/use-pinned-moment";
import { useAppLanguage } from "../../../../i18n/react";
import { displayCell, scopedHint } from "../../../../i18n/scoped-display";
import { useReaderClockZone } from "../../../../components/use-reader-clock-zone";
import { shownTapeConditions, tapeColumns, tapeFieldLayout, tapeLots, tapeRange, tapeRank, tapeTemplate, tapeText } from "./display";
import { useTape } from "./use-tape";
import { lastSessionDay, readerTapeStamp } from "./window";

const TABS = [{ value: "trades", label: "Trades" }, { value: "quotes", label: "NBBO" }];
const TRADES: DataTableColumn[] = [
  { id: "time", label: "TIME ET", width: 13, align: "left" },
  { id: "price", label: "PRICE", width: 12, align: "right" },
  { id: "size", label: "SHARES", width: 12, align: "right" },
  { id: "venue", label: "VENUE", width: 9, align: "left" },
  { id: "conditions", label: "CONDITIONS", width: 12, align: "left", flexGrow: 1 },
  { id: "tape", label: "TAPE", width: 4, align: "left", omitWhenSame: true },
];
const QUOTES: DataTableColumn[] = [
  { id: "time", label: "TIME ET", width: 13, align: "left" },
  { id: "bid", label: "BID", width: 11, align: "right" },
  { id: "bidSize", label: "LOTS", width: 8, align: "right" },
  { id: "bidExchange", label: "VENUE", width: 9, align: "left" },
  { id: "ask", label: "ASK", width: 11, align: "right" },
  { id: "askSize", label: "LOTS", width: 8, align: "right" },
  { id: "askExchange", label: "VENUE", width: 9, align: "left" },
  { id: "spread", label: "SPREAD BP", width: 10, align: "right" },
];
/**
 * A narrow pane gives up the venues, then the lots, before the right edge cuts
 * the spread: each pair together, since one side's alone would not say which
 * side it is. The scrollbar keeps one cell, and exports keep every column.
 */
const QUOTE_DROP_ORDER = [["bidExchange", "askExchange"], ["bidSize", "askSize"]];
type TapeRow = { id: string; trade?: TapeTrade; quote?: TapeQuote };
const tapeRowId = (row: TapeRow) => row.id;
function venueCell(code: string, color: string): DataTableCell {
  const raw = tapeVenue(code);
  const label = code.trim().toUpperCase() === "D" ? tapeText(raw) : raw;
  return { ...displayCell(raw, label), color };
}
const rowTime = (row: TapeRow) => (row.trade ?? row.quote)!.timestamp;
const tapeRowMoment = (row: TapeRow) => tapeMoment(rowTime(row));
const tapeRowAfter = (row: TapeRow, at: number) => tapeAfterMoment(rowTime(row), at);
const tapeRowOrder = (a: TapeRow, b: TapeRow) => tapeTimeOrder(rowTime(a), rowTime(b));

export function TimeSalesPane(props: PaneProps) {
  const { symbol, ticker } = usePaneTicker();
  const session = useResearchCloudSession();
  const identity = listingIdentity(symbol, ticker?.metadata.exchange ?? "");
  const exchange = canonicalExchange(identity?.exchange ?? "");
  if (!identity) return <PaneStatusBody empty emptyTitle="Select a US equity." subject="time and sales" />;
  return <TimeSalesView key={`${identity.symbol}:${exchange}:${session.requestKey}`} {...props} symbol={identity.symbol} exchange={exchange} />;
}
function TimeSalesView({ width, height, focused, symbol, exchange }: PaneProps & { symbol: string; exchange: string }) {
  const colors = useThemeColors();
  const language = useAppLanguage();
  const tabs = useMemo(() => language === "zh-CN"
    ? TABS.map((tab) => ({ ...tab, label: tapeText(tab.label, language) }))
    : TABS, [language]);
  const session = useResearchCloudSession();
  const [refresh, setRefresh] = useState(0);
  const resource = useTape(symbol, exchange, session.requestKey, refresh);
  const [tab, setTab] = usePaneSettingValue("tab", "trades");
  const [paused, setPaused] = useState<{ data: TapeSnapshot; epoch: number } | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const detailScrollRef = useRef<ScrollBoxRenderable | null>(null);
  const [detailState, setDetail] = useState<{ row: TapeRow; epoch: number } | null>(null);
  const detail = detailState?.epoch === resource.epoch ? detailState.row : null;
  const frozen = paused?.epoch === resource.epoch ? paused.data : null;
  // A session change clears live and frozen copies before a different tier arrives.
  const data = resource.data ? frozen?.access === resource.data.access ? frozen : resource.data : null;
  const stats = useMemo(() => data ? tapeStatistics(data) : null, [data]);
  const ticks = useMemo(() => tapeTicks(data?.trades ?? []), [data]);
  const rows: TapeRow[] = useMemo(() => !data ? [] : tab === "quotes"
    ? newestFirst(data.quotes).map((quote) => ({ id: quoteKey(quote), quote }))
    : newestFirst(data.trades).map((trade) => ({ id: tradeKey(trade), trade })), [data, tab]);
  // A crosshair pinned in the tab picks the print at that moment out of the
  // tape and mutes the later ones, on the same nanosecond comparison; a
  // moment before the tape's window selects its first print, to the
  // nanosecond, and says so. The
  // selection follows the pin when it moves or the tab changes, not on each
  // new print, so a streaming tape never pulls away a row the user picked
  // (another listing remounts).
  const { beforeRows: pinnedBeforeTape, isAfterPin } = usePinnedList<TapeRow>("time-sales:pin", {
    enabled: !detail,
    rows,
    getId: tapeRowId,
    moment: tapeRowMoment,
    isAfter: tapeRowAfter,
    order: tapeRowOrder,
    selectedId: selected,
    select: setSelected,
    followKey: tab,
  });
  const spreads = useMemo(() => {
    const quotes = data?.quotes ?? [];
    const bps = quotes.map((quote) => quoteSpread(quote)).filter((spread) => spread.state === "normal" && spread.bps != null).map((spread) => spread.bps!).sort((a, b) => a - b);
    return {
      median: bps.length ? bps[Math.floor((bps.length - 1) / 2)]! : null,
      widest: bps.length ? bps[bps.length - 1]! : null,
      abnormal: quotes.filter((quote) => { const state = quoteSpread(quote).state; return state === "locked" || state === "crossed"; }).length,
    };
  }, [data]);
  const tradeDecision = useRef<TapeDigits | null>(null);
  const quoteDecision = useRef<TapeDigits | null>(null);
  // Decimals come from the prints alone: a session extreme can sit a fraction of a cent off a tick (NVDA's 200.9199 low)
  // and must not turn every trade into four decimals. The session range reads at the prints' decimals instead.
  const tradeDigits = useMemo(() => (tradeDecision.current = stickyTapePriceDigits(tradeDecision.current, symbol,
    data?.trades.map((trade) => trade.price) ?? []))?.digits ?? 2, [data, symbol]);
  const quoteDigits = useMemo(() => (quoteDecision.current = stickyTapePriceDigits(quoteDecision.current, symbol,
    data?.quotes.flatMap((quote) => [quote.bid, quote.ask]) ?? []))?.digits ?? 2, [data, symbol]);
  // The session range stands beside the tab's own prices, so it reads at their decimals: the quote tab's bid and ask, not the trades'.
  const sessionDigits = tab === "quotes" ? quoteDigits : tradeDigits;
  const freeze = () => { setPaused(frozen || !resource.data ? null : { data: resource.data, epoch: resource.epoch }); setDetail(null); };
  const reload = () => { setPaused(null); setDetail(null); setRefresh((value) => value + 1); };
  useShortcut((event) => {
    if (!focused || event.targetEditable || event.ctrl || event.meta) return;
    if (event.name === "space") { event.preventDefault(); freeze(); }
    if (event.name === "r") { event.preventDefault(); reload(); }
  });
  const action = frozen ? "resume" : "pause";
  usePaneFooter("time-sales:actions", () => ({ hints: [{ id: "pause", key: "space", label: scopedHint("tape:", action, action, language), onPress: freeze }] }), [frozen, resource.data, resource.epoch, language]);
  const pinnedStamp = pinnedBeforeTape ? tapeStampNewYork(rowTime(rows.at(-1)!)) : null;
  const pinnedTemplate = tab === "quotes"
    ? "The pinned moment is before this tape's first quote, {stamp}."
    : "The pinned moment is before this tape's first print, {stamp}.";
  const pinnedNotice = pinnedStamp && pinnedTemplate.replace("{stamp}", pinnedStamp);
  const displayNotice = useCallback((notice: string) => {
    if (data?.gaps.includes(notice)) return notice;
    if (pinnedStamp && notice === pinnedNotice) return tapeTemplate(pinnedTemplate, { stamp: pinnedStamp });
    if (notice === resource.transport && (notice === "Stream session changed" || notice === "Stream disconnected; observed window may contain gaps")) {
      return tapeText(notice);
    }
    return notice;
  }, [data?.gaps, pinnedNotice, pinnedStamp, pinnedTemplate, resource.transport]);
  usePaneNoticeFooter({ registrationId: "time-sales:notices", focused, states: [...(data?.gaps ?? []), resource.transport],
    displayNotice: language === "zh-CN" ? displayNotice : undefined,
    notices: [...(data?.gaps ?? []), ...(resource.transport ? [resource.transport] : []),
    ...(pinnedNotice ? [pinnedNotice] : [])] });
  const day = data && lastSessionDay(data);
  const stamp = data && resource.savedAt != null ? tapeStampNewYork(data.asOf, language === "zh-CN" ? language : "en") : null;
  // With data on screen the only transport left is a lost stream; a new session has none until its snapshot arrives.
  const down = !!data && (!data.connected || resource.transport !== null);
  // Looks again each minute, so that the words go once the session has ended.
  useMinuteClock(down && resource.wasLive);
  const connection = data && tapeConnection({ connected: data.connected, interrupted: resource.transport !== null, wasLive: resource.wasLive,
    trading: activeUsMarketSession(Date.now(), exchange) !== null, snapshotOnly: resource.snapshotOnly });
  usePaneStatusFooter({ registrationId: "time-sales:status", loading: resource.loading, error: resource.error,
    // The delay clock for a delayed tape and the session a tape from before today is of; the rows time today's prints.
    info: data ? [
      ...stamp != null ? [{ id: "feed", quoteStatus: true, asOf: true, parts: [{ text: tapeTemplate("as of {stamp}", { stamp }), tone: "muted" as const }] }]
        : data.feed === "sip" ? [] : [delayedFooterSegment({ id: "feed-delay", quoteStatus: true, delay: "15m", detail: tapeText("15m delayed") })],
      ...(day ? [{ id: "last-session", parts: [{ text: tapeTemplate("last session {day}", { day }), tone: "muted" as const }] }] : []),
      ...(frozen ? [{ id: "paused", inWords: "state" as const, parts: [{ text: tapeText("paused"), tone: "warning" as const }] }] : []),
      // A tape that was live and went down leaves the prints on screen behind the market: said in the row.
      ...(connection === "dropped" ? [{ id: "disconnected", inWords: "act-now" as const, parts: [{ text: tapeText("Tape disconnected"), tone: "warning" as const }] }] : []),
      ...(connection === "snapshot" ? [{ id: "snapshot", notice: t("The live tape is not connected: these prints are a snapshot."), parts: [{ text: tapeText("snapshot"), tone: "warning" as const }] }] : [])] : [] });
  const columns = useMemo(() => tab === "quotes"
    ? dropColumnsToFit(tapeColumns(QUOTES, language), width - 1, QUOTE_DROP_ORDER)
    : tapeColumns(TRADES, language), [tab, width, language]);
  // Kept between prints, so the tab strip skips the renders the tape gives the pane.
  const selectTab = useCallback((value: string) => { setTab(value); setDetail(null); setSelected(null); }, [setTab]);
  const { strip: tabStrip, rows: tabRows } = usePaneTabs({ tabs, activeValue: tab, onSelect: selectTab, focused: focused && !detail, dense: true });
  const renderCell = (row: TapeRow, column: DataTableColumn): DataTableCell => {
    if (row.trade) {
      const trade = row.trade;
      const tick = ticks.get(trade);
      // Price by tick, as on a tape; a block print lights the rest of its row.
      const color = column.id === "price" ? tick === "up" ? colors.marketUp : tick === "down" ? colors.marketDown : colors.text
        : trade.size >= 10_000 ? colors.textBright : colors.textMuted;
      if (column.id === "venue") return venueCell(trade.exchange, color);
      if (column.id === "conditions") {
        const raw = tapeConditionWords(trade.conditions);
        return { ...displayCell(raw, language === "zh-CN" ? shownTapeConditions(trade.conditions) : raw), color };
      }
      return { text: column.id === "time" ? tapeClockNewYork(trade.timestamp) : column.id === "price" ? tapePrice(trade.price, tradeDigits)
        : column.id === "size" ? tapeQuantity(trade.size)
        : trade.tape, color };
    }
    const quote = row.quote!, spread = quoteSpread(quote);
    const color = spread.state === "normal" ? colors.text : colors.warning;
    if (column.id === "bidExchange") return venueCell(quote.bidExchange, color);
    if (column.id === "askExchange") return venueCell(quote.askExchange, color);
    return { text: column.id === "time" ? tapeClockNewYork(quote.timestamp) : column.id === "bid" ? tapePrice(quote.bid, quoteDigits) : column.id === "ask" ? tapePrice(quote.ask, quoteDigits)
      : column.id === "bidSize" ? tapeQuantity(quote.bidSize) : column.id === "askSize" ? tapeQuantity(quote.askSize)
      : spread.bps == null ? MISSING_VALUE : spread.bps.toFixed(2), color };
  };
  if (!data && isCloudSessionRequired(resource.error)) return <SignInWall placement="time-sales-signin" action="view time and sales" needsVerification={session.needsVerification} />;
  return <Box width={width} height={height} flexDirection="column">
    {tabStrip}
    <PaneStatusBody loading={resource.loading && !data} error={!data ? resource.error : null} empty={!!data && !rows.length} emptyTitle="No observations in this window." subject={tab === "quotes" ? "NBBO observations" : "trade observations"}>
      {data && stats ? <DataTableStackView<TapeRow> columns={columns} items={rows}
        focused={focused} rootWidth={width} rootHeight={Math.max(3, height - tabRows)}
        selection={{ kind: "id", selectedId: selected, getId: (row) => row.id, onChange: setSelected }}
        onActivate={(row) => { setPaused({ data, epoch: resource.epoch }); setDetail({ row, epoch: resource.epoch }); }} getItemKey={(row) => row.id}
        sortColumnId={null} sortDirection="desc" freezeFirstColumn
        detailOpen={!!detail && !!resource.data} onBack={() => setDetail(null)} detailTitle={detail?.trade ? `Trade ${detail.trade.id}` : "Quote"}
        displayDetailTitle={language === "zh-CN" && detail ? detail.trade ? tapeTemplate("Trade {id}", { id: detail.trade.id }) : tapeText("Quote") : undefined}
        detailScrollRef={detailScrollRef}
        detailContent={detail && resource.data ? (
          <DetailScrollBody ref={detailScrollRef} resetScrollKey={`${detail.trade ? "trade" : "quote"}:${detail.id}`}>
            <TapeDetail row={detail} data={data} width={width} />
          </DetailScrollBody>
        ) : null}
        rootBefore={<StatGrid width={width} items={[
          ...(tab === "quotes" ? [
            { id: "spread", label: tapeText("Spread"), value: spreads.median == null ? MISSING_VALUE : `${spreads.median.toFixed(2)} bp`, detail: tapeText("median") },
            { id: "widest", label: tapeText("Widest"), value: spreads.widest == null ? MISSING_VALUE : `${spreads.widest.toFixed(2)} bp` },
            ...(spreads.abnormal ? [{ id: "abnormal", label: tapeText("Locked"), value: String(spreads.abnormal), tone: "warning" as const, detail: tapeText("or crossed") }] : []),
          ] : [
            { id: "vwap", label: "VWAP", value: tapePrice(stats.vwap, tradeDigits), detail: tapeTemplate("{n} shares since {time}", { n: tapeQuantity(stats.volume), time: stats.from ? tapeClockNewYork(stats.from) : MISSING_VALUE }) },
            { id: "range", label: tapeText("Range"), value: tapeRange(stats.low, stats.high, tradeDigits), detail: tapeRank(stats.pricePercentile) },
          ]),
          ...(data.session.high != null && data.session.low != null ? [{ id: "session", label: tapeText("Session"), value: tapeRange(data.session.low, data.session.high, sessionDigits) }] : []),
        ]} />}
        renderCell={renderCell} isRowMuted={isAfterPin} exportCsv={() => createDataTableCsv({ columns: tab === "quotes" ? QUOTES : TRADES, items: rows, renderCell })}
        emptyStateTitle="No observations in this window." /> : null}
    </PaneStatusBody>
  </Box>;
}

function TapeField({ width, label, value: rawValue, detail }: {
  width: number;
  label: string;
  value: string;
  detail?: string;
}) {
  const colors = useThemeColors();
  const { nativePaneChrome } = useUiCapabilities();
  const name = t(label);
  // Measure the same date spelling as KeyValueRow, keeping every fractional digit.
  const value = formatDaysInText(rawValue);
  if (nativePaneChrome) {
    const text = { minWidth: 0, maxWidth: "100%", flexShrink: 1, whiteSpace: "pre-wrap", overflowWrap: "anywhere" } as const;
    return (
      <Box flexDirection="row" flexShrink={0} style={{ flexWrap: "wrap", columnGap: "var(--gloom-space-md)", minWidth: 0 }}>
        <Text fg={colors.textDim} style={{ ...text, flexBasis: "14ch" }}>{name}</Text>
        <Text fg={colors.text} attributes={TextAttributes.BOLD} style={text}>{value}</Text>
        {detail && <Text fg={colors.textDim} style={text}>{detail}</Text>}
      </Box>
    );
  }

  const layout = tapeFieldLayout(width, name, value, detail);
  if (layout.inline) {
    return <KeyValueRow label={label} labelWidth={layout.labelWidth} value={value} detail={detail} />;
  }
  return (
    <Box width={layout.room} flexDirection="column" flexShrink={0}>
      {layout.labelWidth ? (
        <KeyValueRow label={label} labelWidth={layout.labelWidth} value={value} />
      ) : (
        <>
          <Text fg={colors.textDim}>{wrapTextLines(name, layout.room).join("\n")}</Text>
          <Text fg={colors.text} attributes={TextAttributes.BOLD}>{wrapTextLines(value, layout.room).join("\n")}</Text>
        </>
      )}
      {detail && <Text fg={colors.textDim}>{wrapTextLines(detail, layout.room).join("\n")}</Text>}
    </Box>
  );
}

function TapeDetail({ row, data, width }: { row: TapeRow; data: TapeSnapshot; width: number }) {
  const language = useAppLanguage();
  useReaderClockZone();
  const trade = row.trade, quote = row.quote;
  return <Box flexDirection="column" flexShrink={0}>
    <TapeField width={width} label={tapeText("As of")} value={readerTapeStamp((trade ?? quote)!.timestamp)} />
    {trade ? <>
      <TapeField width={width} label={tapeText("Price")} value={tapePrice(trade.price)} />
      <TapeField width={width} label={tapeText("Shares")} value={tapeQuantity(trade.size)} detail={trade.size >= 10_000 ? tapeText("large print") : undefined} />
      <TapeField width={width} label={tapeText("Venue")} value={trade.exchange} detail={tapeTemplate("Tape {code}", { code: trade.tape })} />
    </> : quote ? <>
      <TapeField width={width} label="Bid" value={tapePrice(quote.bid)} detail={tapeLots(quote.bidSize, quote.bidExchange)} />
      <TapeField width={width} label="Ask" value={tapePrice(quote.ask)} detail={tapeLots(quote.askSize, quote.askExchange)} />
      <TapeField width={width} label={language === "zh-CN" ? tapeText("Bid-ask spread") : "Spread"} value={tapePrice(quoteSpread(quote).spread)} detail={tapeText(quoteSpread(quote).state)} />
    </> : null}
    <TapeField width={width} label={language === "zh-CN" && !trade ? tapeText("Quote conditions") : tapeText("Conditions")} value={trade
      ? `${shownTapeConditions(trade.conditions) || tapeText("regular sale")}${trade.conditions.length ? ` (${trade.conditions.join(" ")})` : ""}`
      : quote!.conditions.join(" ") || MISSING_VALUE} />
    <TapeField width={width} label={tapeText("Window")} value={readerTapeStamp(data.observedFrom)} detail={tapeTemplate("{n} corrections · {m} cancels", { n: data.corrections, m: data.cancels })} />
  </Box>;
}
