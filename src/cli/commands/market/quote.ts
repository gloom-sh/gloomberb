import { logFailure } from "../../../utils/log-failure";
import type { CliCommandDef } from "../../../types/plugin";
import { regularSessionCloseOn } from "../../../market-data/market/freshness";
import type { QuoteBatchResult, QuoteSubscriptionTarget } from "../../../types/data-provider";
import type { Quote } from "../../../types/financials";
import { nearParCoinPriceDigits, quoteFormatOptions, currencyPriceMinDigits, formatMarketPrice, formatMarketPriceWithCurrency, penceFigure, withCurrencyMinorDigits } from "../../../market-data/market/format";
import { quoteVolumeCurrency, isIndexLevel, reportedQuoteVolume, YIELD_INDEX_EXPORT_UNIT, INDEX_POINTS_EXPORT_UNIT } from "../../../market-data/market/index-level";
import { quoteChangeBasis, changeBasisLabel, changeBasisNote, quotePreviousCloseDate, printPredatesChangeBasis, closeDayLabel, futuresQuoteFromSettle, changeBasisJson, quoteSettleText, twseQuoteSnapshotFields } from "../../../market-data/market/change-basis";
import { formatDatedReaderClock } from "../../../market-data/quotes/time";
import { type ExtendedSession, EXTENDED_SESSION_LABELS, getExtendedSessionDisplay, getQuoteSessionFields, headlineCloseDate, extendedPrintTime, quoteSessionStateLabel, quoteSessionLabel, quoteHeadlineTime, getRegularSessionDisplay } from "../../../market-data/market/status";
import { withMarketData } from "../../context";
import { takeOption, takeFlagOption } from "../command-utils";
import { CLI_EXIT_CODES } from "../../exit-codes";
import { formatChangePercentCell, formatCountCell, roundedPercent, formatPriceRange, quoteChangeText } from "../../helpers";
import { cliStyles, colorBySign, renderSection, renderStats } from "../../../utils/cli-output";
import { isQuoteStaleForDisplay, nominalSessionLabel, dailyCloseSessionLabel, awaitingFirstDelayedPrint, nominalPriceText, dailyCloseText, noPrintsTodayText } from "../../../market-data/quotes/freshness";
import { cliFuturesContract, futuresContractMetrics } from "../ticker";
import type { FuturesContractTermsPayload } from "../../../api-client/futures-curve";
import { futuresTickOption, futuresPricePer, loadUsdPerMmbtu, isFuturesInstrument, futuresPriceUnitLabel, usdPerMmbtuText, futuresRollLines, futuresContractLines } from "../../../market-data/futures-contract";
import { exportNumber } from "../../report-tables";
import { settleWithin } from "../../../utils/async-deadline";
import { historyUnit } from "../../history-rows";
import { quoteNotes } from "../crypto-hints";
import { futuresContractByCode, futuresBoardContract } from "../../../market-data/futures-board";
import { futuresListingVenue } from "../../../utils/futures-generic";
import { formatReaderClockLabel, formatReaderMoment, formatUtcDayTime, parseReportTime } from "../../../utils/utc-time";
import { quotesFreshness } from "../../freshness";
import { quoteBarNotes } from "../../../market-data/quotes/intraday-bar";
import { listingCedearRatio, cedearRatioText, listingDepositaryPair, isReceiptSide, depositaryPairText, controlledSpotRateNote, fxSymbolSpotRate } from "../../../market-data/depositary-pair";
import { regularSessionValuationPrice } from "../../../market-data/quotes/regular-session-valuation";
import { quoteSourceName } from "../../../market-data/quotes/export-identity";
import { viewMarketCapitalization } from "../../../utils/market-capitalization";
import { requireCliListing, resolveCliListing, ListingArgError, MAX_CHOICE_LOOKUPS, loadBareVenues, listingIdentity, futureByWordLine, type CliListing } from "../../listing-arg";
import { currencyNameStop } from "../../currency-name-hint";
import { liveCompanyQuestion } from "../../company-name-hint";
import { bareListingNote, SUCCESSOR_CHANGE_WAIT_MS, tradingListing, loadNoQuoteLastTraded, searchRecordedListingEnd, noQuoteLastTradeNote, noLongerTradingNote } from "../../../tickers/listing-fate";
import { isYieldIndexSymbol } from "../../../tickers/index-roots";
import { CBOE_YIELD_INDEX_CLOSE } from "../../../plugins/builtin/shared/treasury-cutoffs";
import { formatBasisPoints, toBasisPoints } from "../../../utils/basis-points";
import { withSavedCopy } from "../../pane-functions/freshness";
import { isNotATickerMessage } from "../../not-a-ticker";
import { useKnownCoins } from "../../board-coins";
import { suggestUsTicker } from "../../listing-suggestion";
import { quotedPhrase, sameListingKey, splitSymbolArgs, symbolInputKey } from "../../symbol-args";
import { readPhraseArgument } from "../../name-entries";
import type { TypedForm } from "../../symbol-list";
import { notASymbolError } from "../../symbol-cells";
import { cliPerpetualContract, perpetualContractStats } from "../../perpetual-contract";
import { knownGapMessage } from "../../known-gaps";
import { phraseSearchReport } from "../search";
import { canonicalExchange, parsePublicTickerKey } from "../../../utils/exchanges";
import { listingSuffixVenue } from "../../../sources/listing-symbols";
import { classifyInstrumentType } from "../../../tickers/instrument-kind";
import { startTickerChangeLookup, describeTickerChange, describeFormerIssuer } from "../../../tickers/ticker-changes";
import type { MarketContext } from "../../types";
import { indexFormRead, type QuoteAnswer, answerQuote, withJoinedCompanyNames, errorMessage } from "../../quote-answer";
import { QUOTE_PROGRESS_MIN_SYMBOLS, quotesWithRetries } from "../../quote-list-reads";
import { listProgressNotice } from "../../list-progress";
import { LIST_INPUT_EXPORT_COLUMNS, type QuoteCliRecord, currencyCell, listRows, listingMetadata, listingRepeats, normalizeSymbols, notUsTickerLine, quoteChangeLine, readListedSymbols, refusedLine, refusedList, repeatsLine, searchedDelisting, typedRepeats, uniqueEntries, unlistedLineStatus, unreadLine } from "./shared";

/** What `quote --csv` and `compare --csv` write, for `help quote` and `help compare`. */
export const QUOTE_CSV_SECTION = {
  title: "CSV",
  lines: [
    "Last, Chg%, Prev Close and each extended print are plain numbers. Cur is the currency; currency_or_unit is the unit: the currency, a pair's quote currency per base (JPY per USD for USDJPY=X), index points or pct for a yield. A pre-market, after-hours or overnight print's move is in Pre-Market Chg%, After Hours Chg% or Overnight Chg%, and compare's day range in Day Low and Day High, after the columns the export already had. Updated is when Last was observed (a close beside an extended print, at the venue's close), and each print's own time is in Pre-Market Updated, After Hours Updated or Overnight Updated, last of all.",
    "A row with no figure says why in its status column, never NaN; a symbol with no quote is also named on standard error.",
    "A list from --file or standard input has a row for every line, in its order, one that names no listing with its reason in status; its export adds input, the line as typed, and duplicate_of, the input of an earlier row that is the same listing.",
  ],
};

// Fitted to a narrow width, quote's Updated, Feed, Cur, Chg Basis and session prints move to labelled lines under
// their row, in that order, before Name wraps: quote never drops a column. What a user types or reads the price by stays whole.
const QUOTE_LEAD_COLUMNS = [
  { key: "symbol", header: "Symbol", shrink: false },
  { key: "name", header: "Name" },
  {
    key: "price",
    header: "Last",
    align: "right" as const,
    // An export writes the number; the row's Cur and currency_or_unit name what it is in.
    value: (row: QuoteRow) => exportFigure(row.rawPrice),
    format: (_value: unknown, row: QuoteRow) => (
      row.error && !row.price
        // A typo is not an outage: say what is wrong with the symbol itself.
        ? isNotATickerMessage(row.error) ? cliStyles.warning("not a ticker") : cliStyles.danger("unavailable")
        // A London line adds the pence it trades in, as the exchange and RNS write it, muted as a table cell's note is: £6.308 630.8p.
        : `${yieldLevelCell(row.price, row)}${row.pence ? ` ${cliStyles.muted(row.pence)}` : ""}`
    ),
  },
  {
    key: "changePercent",
    header: "Chg%",
    align: "right" as const,
    format: (value: unknown, row: QuoteRow) => {
      // A print older than what the move is from has no move as of now.
      if (row.predatesChangeBasis) return "—";
      const move = row.yieldIndex ? yieldChangeCell(row) : formatChangePercentCell(value);
      // Keep a rolling move's short label with the value when narrow tables drop Chg Basis.
      return move && row.changeBasis === "24h" ? `${move} ${cliStyles.muted("24h")}` : move;
    },
  },
  // Text drops a column no row fills, so a table without an extended print stays as narrow as before.
  extendedColumn("PRE"),
  extendedColumn("POST"),
  extendedColumn("OVERNIGHT"),
  // An export keeps the market state (PRE-MKT); the table names the close a pre-market with no trade stands at (Thu close).
  // A print older than its move's basis has no session of its own either.
  { key: "session", header: "Session", shrink: false, format: (_value: unknown, row: QuoteRow) => row.predatesChangeBasis ? "—" : row.sessionLabel },
];

type QuoteRow = ReturnType<typeof quoteRows>[number];

/**
 * What Chg% is measured from, as every change line says it ("vs Fri 16 Oct
 * close", "since 00:00 UTC"): the table sets it after Chg% and names the
 * venue's holidays under it; an export adds it, and the holiday note, after
 * its existing columns, so a column read by position stays where it was.
 */
const CHANGE_BASIS_COLUMN = {
  key: "changeBasis", header: "Chg Basis", shrink: false, stackPriority: 2,
  format: (value: unknown) => value === "24h" ? "" : cliStyles.muted(String(value ?? "")),
};

const CHANGE_BASIS_EXPORT_COLUMNS = [
  { key: "changeBasis", header: "Chg Basis" },
  { key: "changeBasisNote", header: "Chg Basis Note" },
];

/**
 * The table's columns: Chg Basis follows Chg%, and the note is a line under
 * the table. The figures an export adds (an extended print's move, the day's
 * low and high) are already in the table's own cells.
 */
function quoteTextColumns<Column extends { key: string }>(columns: Column[]): Array<Column | typeof CHANGE_BASIS_COLUMN> {
  const exported = new Set([...CHANGE_BASIS_EXPORT_COLUMNS, ...EXTENDED_CHANGE_EXPORT_COLUMNS, ...DAY_RANGE_EXPORT_COLUMNS, CHANGE_BP_EXPORT_COLUMN,
    ...LIST_INPUT_EXPORT_COLUMNS, ...EXTENDED_TIME_EXPORT_COLUMNS, VOLUME_UNIT_EXPORT_COLUMN, ...VOLUME_BASIS_EXPORT_COLUMNS].map((column) => column.key));
  const kept = columns.filter((column) => !exported.has(column.key));
  const at = kept.findIndex((column) => column.key === "changePercent") + 1;
  return [...kept.slice(0, at), CHANGE_BASIS_COLUMN, ...kept.slice(at)];
}

/** A Cboe yield index level is a yield: `5.24%`, not a price. */
function yieldLevelCell(value: unknown, row: QuoteRow): string {
  const text = String(value ?? "");
  return row.yieldIndex && text ? `${text}%` : text;
}

/** A yield index moves in basis points: `+1.3bp`, from the real previous close, not a percent of a percent. */
function yieldChangeCell(row: QuoteRow): string {
  return row.changeBasisPoints == null ? "" : colorBySign(formatBasisPoints(row.changeBasisPoints / 100, 1), row.changeBasisPoints);
}

/** A figure as an export writes it: the number without float noise, nothing for none. */
function exportFigure(value: number | null | undefined): number | null {
  return value == null ? null : Number.isFinite(value) ? exportNumber(value) : value;
}

const EXTENDED_SESSIONS = ["PRE", "POST", "OVERNIGHT"] as const satisfies readonly ExtendedSession[];

function extendedKey(session: ExtendedSession): string {
  return session === "PRE" ? "preMarket" : session === "POST" ? "afterHours" : "overnight";
}

/**
 * The pre-market, after-hours or overnight print and its move from the
 * regular close, in its own column; "mid" when it is a bid and ask midpoint.
 * An export writes the price alone, its move going to `<session> Chg%`
 * (EXTENDED_CHANGE_EXPORT_COLUMNS) and a midpoint to a closing note.
 */
function extendedColumn(session: ExtendedSession) {
  const price = (row: QuoteRow) => row.extendedMark ? `${row.extendedPrice} mid` : row.extendedPrice;
  return {
    key: extendedKey(session),
    header: EXTENDED_SESSION_LABELS[session],
    align: "right" as const,
    value: (row: QuoteRow) => row.extendedSession === session ? exportFigure(row.rawExtendedPrice) : null,
    // Beside a close, the print says when it was observed (`$161.72 +4.02% 00:10 UTC`), Updated dating the close.
    format: (_value: unknown, row: QuoteRow) => (
      row.extendedSession === session && row.extendedPrice
        ? [price(row), formatChangePercentCell(row.extendedChangePercent), row.extendedAt ? cliStyles.muted(row.extendedAt) : ""].join(" ").trim()
        : ""
    ),
  };
}

/**
 * Each extended print's move from the regular close, as a number: the
 * columns an export adds after those it had, so a column read by position
 * stays where it was. The table keeps the move beside the price.
 */
const EXTENDED_CHANGE_EXPORT_COLUMNS = EXTENDED_SESSIONS.map((session) => ({
  key: `${extendedKey(session)}ChangePercent`,
  header: `${EXTENDED_SESSION_LABELS[session]} Chg%`,
  value: (row: QuoteRow) => row.extendedSession === session ? row.extendedChangePercent : null,
}));

/**
 * When each extended print was observed, as Updated dates Last: SHEL:NYSE's
 * after-hours print at 00:04 UTC beside its 21:00 UTC close. Last of all an
 * export's columns, so one read by position stays where it was; the table
 * puts the time beside the print.
 */
const EXTENDED_TIME_EXPORT_COLUMNS = EXTENDED_SESSIONS.map((session) => ({
  key: `${extendedKey(session)}UpdatedAt`,
  header: `${EXTENDED_SESSION_LABELS[session]} Updated`,
  value: (row: QuoteRow) => row.extendedSession === session && row.extendedUpdatedAt ? row.extendedUpdatedAt : null,
}));

/**
 * Why an exported quote row's figures are empty, for its status column: the
 * symbol's failure as the warning says it, or the figure it has no value for.
 */
/** A pair's rate unit for an export (`JPY per USD` for USDJPY=X) when its quote is in the counter currency; null otherwise. */
function pairExportUnit(symbol: string, currency: string): string | null {
  const unit = historyUnit(symbol, { currency });
  return unit.kind === "pair" && unit.currency === currency ? unit.unit : null;
}

function quoteExportStatus(row: QuoteRow): string {
  if (row.rawPrice == null || !Number.isFinite(row.rawPrice)) return row.error || "Last: no price";
  if (row.predatesChangeBasis) return row.predatesChangeBasis;
  if (row.changePercent == null || !Number.isFinite(row.changePercent)) return "Chg%: no previous close";
  return "";
}

/** The closing note of an export with an extended price that is a bid and ask midpoint: the cell holds the bare number. */
function extendedMidNotes(data: readonly QuoteCliRecord[]): string[] {
  return data.flatMap((row) => {
    const extended = getExtendedSessionDisplay(row.quote);
    return extended?.mark ? [`${row.target.symbol} ${EXTENDED_SESSION_LABELS[extended.session]} is the bid and ask midpoint; nothing has traded in that session`] : [];
  });
}

/** The session prints of a narrow quote table move under their row after its other columns, before the name. */
const EXTENDED_KEYS = new Set(["preMarket", "afterHours", "overnight"]);

/** Volatility and dispersion indices quoted in dimensionless points, not a currency. */
const VOLATILITY_POINTS_INDICES = new Set([
  "^VIX", "^VIX1D", "^VIX9D", "^VIX3M", "^VIX6M", "^VIX1Y",
  "^VVIX", "^SKEW", "^MOVE", "^VXN", "^RVX", "^OVX", "^GVZ",
  "^VXD", "^VHSI", "^VSTOXX", "^V2TX",
]);

function isVolatilityPointsIndex(symbol: string): boolean {
  const bare = symbol.split(":")[0]?.trim().toUpperCase() ?? "";
  return VOLATILITY_POINTS_INDICES.has(bare);
}

function quoteColumns() {
  return [
    ...QUOTE_LEAD_COLUMNS.map((column) => EXTENDED_KEYS.has(column.key) ? { ...column, stackPriority: 1 } : column),
    { key: "currency", header: "Cur", shrink: false, stackPriority: 3, format: (value: unknown, row: QuoteRow) => row.volatilityPoints ? "pts" : currencyCell(value) },
    ...FEED_COLUMNS,
    ...CHANGE_BASIS_EXPORT_COLUMNS,
    ...EXTENDED_CHANGE_EXPORT_COLUMNS,
  ];
}

/**
 * Whether the price is real-time, delayed, stale or nominal: a feed state, not where it came from. A stale or
 * nominal row says so here, so the closing line's "N of M stale" or "N of M nominal" always points at rows the
 * table marks, in `quote` and in `compare`.
 */
const FEED_COLUMNS = [
  {
    key: "feed",
    header: "Feed",
    shrink: false,
    stackPriority: 4,
    // A coin priced by one exchange's own trade names it on its row: `live · Coinbase`.
    format: (value: unknown, row: QuoteRow) => value === "stale" || value === "nominal" ? cliStyles.warning(value)
      : `${String(value ?? "")}${row.priceVenue ? ` · ${row.priceVenue}` : ""}`,
  },
  // A nominal price names the session it is from ("6 Nov close"), not the last print; JSON keeps both.
  { key: "updatedAt", header: "Updated", shrink: false, stackPriority: 5,
    format: (value: unknown, row: QuoteRow) => {
      if (row.nominalLabel) return row.nominalLabel;
      const time = typeof value === "string" ? parseReportTime(value) : null;
      return time ? (time.dateOnly ? formatUtcDayTime(time, 0) : formatReaderMoment(time.time, 0)) : "";
    } },
];

/**
 * A yield index's move in basis points, the move the table shows (`+2.2bp`), which an export of a table holding a
 * yield adds after its other columns; Chg% keeps the percent change it always held, blank for no yield.
 */
const CHANGE_BP_EXPORT_COLUMN = {
  key: "changeBasisPoints", header: "Chg bp", value: (row: QuoteRow) => row.yieldIndex ? row.changeBasisPoints : null,
};

/** The day's low and high as numbers, after the columns an export already had. */
const DAY_RANGE_EXPORT_COLUMNS = [
  { key: "dayLow", header: "Day Low", value: (row: QuoteRow) => exportFigure(row.rawDayLow) },
  { key: "dayHigh", header: "Day High", value: (row: QuoteRow) => exportFigure(row.rawDayHigh) },
];

/** What an exported row's Volume counts, after every column compare's export already had, so one read by position stays where it was. */
const VOLUME_UNIT_EXPORT_COLUMN = { key: "volumeUnit", header: "Volume unit", value: (row: QuoteRow) => row.volume == null ? null : row.volumeUnit || null };

const REFERENCE_PRICE_COLUMN = {
  key: "sessionReferencePrice", header: "Ref Price", align: "right" as const, stackPriority: 1,
  value: (row: QuoteRow) => exportFigure(row.rawSessionReference),
  format: (_value: unknown, row: QuoteRow) => row.sessionReferencePrice,
};

const VOLUME_BASIS_EXPORT_COLUMNS = [
  { key: "volumeBasis", header: "Volume Basis" },
  { key: "volumeAsOf", header: "Volume As Of" },
];

function compareColumns() {
  return [
    ...QUOTE_LEAD_COLUMNS,
    {
      key: "previousClose", header: "Prev Close", align: "right" as const,
      value: (row: QuoteRow) => exportFigure(row.rawPreviousClose),
      format: (_value: unknown, row: QuoteRow) => yieldLevelCell(row.previousClose, row),
    },
    // A narrow terminal moves these under their row, as the quote table does, before it cuts the names short.
    // An export writes the range as plain numbers (12.5-13.1), and each end as a number in Day Low and Day High.
    {
      key: "dayRange", header: "Day Range", align: "right" as const, stackPriority: 1,
      value: (row: QuoteRow) => row.rawDayLow != null && row.rawDayHigh != null ? `${exportFigure(row.rawDayLow)}-${exportFigure(row.rawDayHigh)}` : "",
      format: (_value: unknown, row: QuoteRow) => row.dayRange,
    },
    // A coin's volume is the value it traded, a stock's the shares: each cell says which, as one column holds both.
    {
      key: "volume", header: "Volume", align: "right" as const, stackPriority: 2,
      format: (value: unknown, row: QuoteRow) => {
        const count = formatCountCell(value);
        return value == null ? count : `${count}${row.volumeUnit ? ` ${row.volumeUnit}` : ""}${row.volumeBasis ? " (snapshot)" : ""}`;
      },
    },
    { key: "currency", header: "Cur", shrink: false, stackPriority: 3, format: (value: unknown, row: QuoteRow) => row.volatilityPoints ? "pts" : currencyCell(value) },
    ...CHANGE_BASIS_EXPORT_COLUMNS,
    ...EXTENDED_CHANGE_EXPORT_COLUMNS,
    ...DAY_RANGE_EXPORT_COLUMNS,
    // After the columns an export already had, so one read by position stays where it was; the table shows them after Cur.
    ...FEED_COLUMNS,
  ];
}

/**
 * What a quote's volume counts: a coin's traded value in its quote currency
 * (`USD`, quoteVolumeCurrency), a future's or option's contracts, a stock's or
 * fund's shares. Empty where it is not known (an index, a perpetual).
 */
function quoteVolumeUnit(quote: QuoteCliRecord["quote"]): string {
  if (!quote) return "";
  const currency = quoteVolumeCurrency(quote);
  if (currency) return currency;
  const kind = classifyInstrumentType(quote.instrumentType);
  return kind === "future" || kind === "option" ? "contracts" : kind === "equity" || kind === "fund" ? "shares" : "";
}

/**
 * What the Feed cell says: nominal for a price nothing traded at (Quote.nominalPrice), then stale, over the feed's
 * own live or delayed, as the closing line counts them.
 */
function quoteFeedState(quote: QuoteCliRecord["quote"], now: number): "nominal" | "stale" | "live" | "delayed" | "" {
  if (!quote) return "";
  if (quote.nominalPrice) return "nominal";
  if (isQuoteStaleForDisplay(quote, now)) return "stale";
  return quote.dataSource === "live" || quote.dataSource === "delayed" ? quote.dataSource : "";
}

/** What a row's move is measured from, worded as its Chg Basis cell: empty without a move. */
function rowChangeBasis(result: Pick<QuoteCliRecord, "quote" | "futuresContract" | "twseExDividendDate">) {
  return quoteChangeBasis(result.quote, { terms: result.futuresContract, exDividendDate: result.twseExDividendDate });
}

function basisLabel(result: Pick<QuoteCliRecord, "quote" | "futuresContract" | "twseExDividendDate">, now: number): string {
  const basis = rowChangeBasis(result);
  return basis ? changeBasisLabel(basis, now, "en") : "";
}

/**
 * The lines under the table naming the days a row's venue was closed since
 * the close its move is from ("HKEX closed Mon 19 Oct, holiday"), once each.
 */
function changeBasisNotes(results: QuoteCliRecord[], now = Date.now()): string[] {
  return [...new Set(results.flatMap((result) => changeBasisNote(rowChangeBasis(result), now, "en") ?? []))];
}

/** How long `quote --json` waits for the share counts its market caps are put on; a row without one keeps its source's cap. */
const QUOTE_MARKET_CAP_WAIT_MS = 4_000;

/**
 * Each quote's market cap on the basis valuation and RV show it
 * (viewMarketCapitalization): the share count they show times the regular
 * session's price, the source's own figure where the count is not the cap's.
 * NPN:JSE read 568.36B ZAR in `quote --json` beside 579.69B in `valuation`
 * and RV on 11 Nov 2026, on the source's count. Read in one batch, waited for
 * briefly; null where no count came in time.
 */
async function quoteViewMarketCaps(results: readonly QuoteBatchResult[], market: MarketContext): Promise<Array<number | null> | null> {
  const asked = results.flatMap((result, index) => result.quote?.marketCap != null && result.quote.instrumentType !== "INDEX" ? [index] : []);
  if (asked.length === 0 || !market.dataProvider.getTickerFinancialsBatch) return null;
  const read = await settleWithin(market.dataProvider.getTickerFinancialsBatch(asked.map((index) => ({
    symbol: results[index]!.target.symbol, exchange: results[index]!.target.exchange,
  }))), QUOTE_MARKET_CAP_WAIT_MS).catch(logFailure("cli.commands-market", "Read share counts for quote market caps failed", null));
  if (!read) return null;
  return results.map((result, index) => {
    const at = asked.indexOf(index);
    const fundamentals = at < 0 ? undefined : read[at]?.financials?.fundamentals;
    if (!result.quote || !fundamentals) return null;
    const cap = viewMarketCapitalization(result.quote, fundamentals, regularSessionValuationPrice(result.quote));
    return cap && cap.currency === result.quote.currency ? cap.value : null;
  });
}

/** A quote with the market cap valuation and RV show for it, where one was read. */
function withViewMarketCap(quote: Quote | null | undefined, marketCap: number | null | undefined): Quote | null | undefined {
  return quote && marketCap != null && marketCap !== quote.marketCap ? { ...quote, marketCap } : quote;
}

/** The quote as `--json` gives it: `previousCloseDate`, the exchange-local date of its previous close, follows `previousClose`. */
function withPreviousCloseDate(quote: Quote | null | undefined) {
  if (!quote) return null;
  const previousCloseDate = quotePreviousCloseDate(quote);
  const entries = Object.entries(quote).filter(([key]) => key !== "previousCloseDate");
  const at = entries.findIndex(([key]) => key === "previousClose");
  entries.splice(at < 0 ? entries.length : at + 1, 0, ["previousCloseDate", previousCloseDate]);
  return Object.fromEntries(entries) as Quote & { previousCloseDate?: string | null };
}

function quoteForExport(quote: Quote | null | undefined) {
  const twse = twseQuoteSnapshotFields(quote);
  if (!quote || !twse) return quote ?? null;
  const { previousClose: _price, previousCloseDate: _day, ...rest } = quote;
  return { ...rest, ...twse };
}

async function compareExDividendDate(quote: Quote | null, provider: MarketContext["dataProvider"]) {
  const date = twseQuoteSnapshotFields(quote)?.sessionReferenceDate;
  if (!date || !quote || !provider.getCorporateActions) return undefined;
  const actions = await settleWithin(provider.getCorporateActions(quote.symbol, "TWSE"), 600);
  if (!actions || canonicalExchange(actions.exchange) !== "TWSE" ||
    sameListingKey(actions.symbol, actions.exchange) !== sameListingKey(quote.symbol, "TWSE")) return undefined;
  return [...actions.dividends, ...actions.declaredDividends ?? []].some(row => row.exDate === date && typeof row.amount === "number" && row.amount > 0) ? date : undefined;
}

/** An explicit missing comparison wins over any leftover numeric move in a CLI quote. */
function quoteSessionFields(quote: Quote | null | undefined) {
  const fields = getQuoteSessionFields(quote);
  return quote?.changeBasis === "none" ? { ...fields, change: null, changePercent: null } : fields;
}

/**
 * The listing a row names: a vendor's suffixed symbol as the listing its
 * quote confirms (2330.TW as 2330:TWSE), as RV, the portfolios and the panes
 * name it; any other as asked.
 */
function quoteRowSymbol(result: Pick<QuoteCliRecord, "target" | "quote">): string {
  const venue = listingSuffixVenue(result.target.symbol, canonicalExchange(result.quote?.listingExchangeName || result.quote?.exchangeName) || undefined);
  return venue ? `${venue.symbol}:${venue.exchange}` : result.target.symbol;
}

function quoteRows(results: QuoteCliRecord[], now = Date.now()) {
  return results.map((result) => {
    const quote = result.quote;
    // A print older than what its move is from (a coin's last trade before 00:00 UTC) has no move as of now,
    // and the session the market is in is not its own: both read "—", and the Feed cell says it is stale.
    const basis = rowChangeBasis(result);
    const predates = printPredatesChangeBasis(quote, basis, now);
    // Last and Chg% are the regular session, as `ticker` and the quote monitor read it; a
    // pre-market or after-hours print is its own column, measured from that session's close.
    const display = quoteSessionFields(quote);
    const extended = getExtendedSessionDisplay(quote);
    const yieldIndex = isYieldIndexSymbol(result.target.symbol);
    const volatilityPoints = quote?.priceBasis === "points" || isVolatilityPointsIndex(result.target.symbol);
    // An index level is in points, not in the currency its members trade in.
    const indexPoints = isIndexLevel(quote?.instrumentType) || volatilityPoints;
    // Pad to two decimals so a column lines up, but never past the currency's minor unit (JPY has none).
    // Points have no minor unit, so a yen-listed index still pads to two.
    const nearParDigits = nearParCoinPriceDigits(quote);
    const options = {
      ...quoteFormatOptions(quote),
      // A contract prints to its tick: the yen's 0.0063270, the euro's 1.11570.
      ...futuresTickOption(result.futuresContract),
      minimumFractionDigits: indexPoints ? 2 : currencyPriceMinDigits(quote?.currency),
      // A coin near a dollar prints to four decimals, as `ticker`, `G` and CRYP print it.
      ...nearParDigits != null ? { fixedFractionDigits: nearParDigits } : {},
    };
    const price = (value: number | null | undefined) => (
      quote && value != null
        ? indexPoints ? formatMarketPrice(value, options) : formatMarketPriceWithCurrency(value, quote.currency, options)
        : ""
    );
    // A price in cents says what it is per, as the contract terms word it: 314.95¢/lb.
    const per = display.price != null ? futuresPricePer(result.futuresContract, quote?.currency) : "";
    const previousClose = display.price != null && display.change != null ? display.price - display.change : quote?.previousClose;
    const twse = twseQuoteSnapshotFields(quote);
    const last = price(display.price);
    // A completed session's close (with or without a later extended print) dates Last by its session close day.
    const closeDate = !result.futuresContract && !quote?.nominalPrice && !quote?.dailyClose ? headlineCloseDate(quote) : null;
    const printedAt = closeDate && extended ? extendedPrintTime(quote) : null;
    const closeBesidePrint = closeDate && printedAt != null ? { date: closeDate, printedAt } : null;
    // Last and an extended print are two observations: a completed close is dated by the venue's close, any extended print by its own time.
    const closedAt = closeDate ? regularSessionCloseOn(quote?.listingExchangeName || quote?.exchangeName, closeDate) : null;
    const extendedAt = extended ? extendedPrintTime(quote) : null;
    return {
      symbol: quoteRowSymbol(result),
      name: quote?.name || result.listing?.name || "",
      price: `${last}${per}`,
      pence: penceFigure(display.price, quote, /\.(\d+)/.exec(last)?.[1]?.length ?? 0),
      rawPrice: display.price,
      priceBasis: quote?.priceBasis ?? null,
      instrumentType: quote?.instrumentType ?? null,
      change: predates ? null : display.change,
      changePercent: predates ? null : roundedPercent(display.changePercent ?? undefined),
      // Why Chg% is empty when it is for that reason, for an export's status column.
      predatesChangeBasis: !predates ? "" : basis?.kind === "24h" ? "Chg%: last print over 24h old" : "Chg%: last print before 00:00 UTC",
      // A Cboe yield index is read as a yield in percent and moves in basis points.
      yieldIndex,
      changeBasisPoints: yieldIndex && display.change != null ? toBasisPoints(display.change, 1) : null,
      extendedSession: extended?.session ?? null,
      extendedPrice: price(extended?.price),
      rawExtendedPrice: extended?.price ?? null,
      extendedChange: extended?.change ?? null,
      extendedChangePercent: roundedPercent(extended?.changePercent),
      // The extended price is the session's bid and ask midpoint, nothing having traded in it.
      extendedMark: extended?.mark === true,
      session: predates ? "" : quoteSessionStateLabel(quote, now) ?? result.listingEnd ?? "",
      sessionLabel: predates ? "" : quoteSessionLabel(quote, now) ?? result.listingEnd ?? "",
      // The close the shown move is measured from: the one before the session Last is.
      previousClose: twse ? "" : price(previousClose),
      rawPreviousClose: twse ? null : previousClose ?? null,
      sessionReferencePrice: twse ? price(twse.sessionReferencePrice ?? previousClose) : "",
      rawSessionReference: twse ? twse.sessionReferencePrice ?? previousClose ?? null : null,
      rawDayLow: quote?.low != null && quote.high != null ? quote.low : null,
      rawDayHigh: quote?.low != null && quote.high != null ? quote.high : null,
      dayRange: quote?.low != null && quote.high != null
        ? indexPoints ? `${price(quote.low)}-${price(quote.high)}` : formatPriceRange(quote.low, quote.high, quote.currency, options, "-")
        : "",
      // An index's 0 is volume nobody counts.
      volume: reportedQuoteVolume(quote),
      volumeUnit: quoteVolumeUnit(quote),
      volumeBasis: twse?.volumeBasis ?? "",
      volumeAsOf: twse?.volumeAsOf ?? "",
      // The currency the service gives, an equity index's too (^MERV's ARS, ^N225's JPY); volatility indices are points, not a currency.
      currency: volatilityPoints ? "" : quote?.currency ?? "",
      volatilityPoints,
      priceUnit: result.priceUnit,
      providerId: quote?.providerId ?? "",
      source: quote?.dataSource ?? quote?.providerId ?? "",
      feed: quoteFeedState(quote, now),
      ...quote?.priceVenue ? { priceVenue: quote.priceVenue } : {},
      // When the price Last shows was observed: in a pre-market nothing has traded in, the close it stands at; beside an
      // extended print, the close it is, the print keeping its own time in its session's Updated column.
      updatedAt: closedAt != null ? new Date(closedAt).toISOString() : quote?.lastUpdated ? new Date(quoteHeadlineTime(quote)).toISOString() : "",
      input: result.input ?? "",
      duplicateOf: result.duplicateOf ?? "",
      error: result.error ?? "",
      // Last, so a row read by position keeps every field where it was.
      changeBasis: predates ? "" : basisLabel(result, now),
      changeBasisNote: changeBasisNote(rowChangeBasis(result), now, "en") ?? "",
      // When the extended print was observed, which Updated (Last's time) is not beside a close.
      extendedUpdatedAt: extendedAt != null ? new Date(extendedAt).toISOString() : "",
      // A price nothing traded at names the venue session it is the nominal close of; the quote keeps its last trade.
      ...quote?.nominalPrice ? { nominalLabel: nominalSessionLabel(quote) ?? undefined } : {},
      // A price with no live quote behind it, the close of the latest daily bar, names that session.
      ...quote?.dailyClose ? { nominalLabel: dailyCloseSessionLabel(quote) ?? undefined } : {},
      // Last as a completed session's close: Updated names the close's day (Fri 4 Dec close), whether or not an
      // extended print sits beside it, so closed US names share one Updated basis. JSON keeps updatedAt as it was.
      ...closeDate ? { nominalLabel: closeDayLabel(closeDate, now, "en") } : {},
      ...closeBesidePrint ? { extendedAt: formatDatedReaderClock(Math.min(closeBesidePrint.printedAt, now)) } : {},
    };
  });
}

export async function runQuote(rawArgs: string[], ctx: Parameters<CliCommandDef["execute"]>[1], commandName: "quote" | "compare") {
  const args = [...rawArgs];
  const usage = `Usage: gloom ${commandName} <symbol...> [--file <path>]`;
  const exchange = takeOption(args, "--exchange") ?? "";
  // A list from a file or standard input (`-`), read as `watchlist add` reads one.
  const fileOpt = takeFlagOption(args, "--file");
  const file = fileOpt.given ? fileOpt.value ?? "" : undefined;
  const listed = file != null || args.includes("-");
  const entries = normalizeSymbols(args);
  if (entries.length === 0 && !listed) ctx.fail(usage);
  // A currency's name in words (`quote japanese yen`) is its pair, not a symbol a word.
  const currency = exchange || listed ? null : currencyNameStop(args, commandName);
  if (currency) ctx.fail(currency.message, currency.details);
  // One quoted argument with spaces is a company's name, a pasted line of tickers, or a phrase to search for.
  const phrase = exchange || listed ? null : quotedPhrase(args);

  await withMarketData(ctx, async (market) => {
    const read = phrase ? await readPhraseArgument(phrase, market.dataProvider) : null;
    if (read?.kind === "phrase") return answerPhrase(read.phrase, market, ctx);
    // Typed or from a file, one reader names what it left out: a stray separator, the prices beside the symbols.
    const list = read ? null : await readListedSymbols(args, file, market, ctx, usage);
    const symbols = read?.kind === "name" ? [read.name]
      : read?.kind === "symbols" ? uniqueEntries(read.symbols)
      : list!.symbols;
    // A long paste says how far it has got on stderr ("Quoted 120/307 symbols."), so it never looks stuck.
    const progress = symbols.length > QUOTE_PROGRESS_MIN_SYMBOLS
      ? listProgressNotice(ctx, (settled, total, told) => told || settled > 0 ? `Quoted ${settled}/${total} symbols.` : `Quoting ${total} symbols.`)
      : null;
    progress?.(0, symbols.length);
    // What cannot be a symbol (N/A, $$$, a price alone) is never looked up; one line names it.
    const refused = symbols.flatMap((symbol) => notASymbolError(symbol) ?? []);
    if (refused.length === symbols.length) {
      ctx.fail(refused.length === 1 ? refused[0]!.message : `Nothing to quote: ${refusedList(refused)} are not symbols.`, usage);
    }
    // With several symbols, --exchange is for the ones that name no exchange of their own, and one that names no
    // listing (EQT:NYSE:US) is named in a line while the others are quoted.
    // A word that names a company, and a code no source quotes, are read once its quote says no listing trades as it (answerQuote).
    const resolvedListings = await Promise.all(symbols.filter((symbol) => !notASymbolError(symbol)).map(async (symbol) => {
      if (symbols.length === 1) return { symbol, listing: await requireCliListing(symbol, exchange, market, ctx, { companyWord: false, listingAbroad: false }) };
      try {
        return { symbol, listing: await resolveCliListing(symbol, exchange, market, { ownExchangeWins: true, companyWord: false, listingAbroad: false }) };
      } catch (error) {
        if (error instanceof ListingArgError) return { symbol, error };
        throw error;
      }
    }));
    const unread = resolvedListings.flatMap((entry) => "error" in entry && entry.error ? [{ symbol: entry.symbol, error: entry.error }] : []);
    // One listing typed in two notations (D05.SI and D05:SGX) is asked once; the later entry repeats the first.
    const repeatedListings = listingRepeats(resolvedListings);
    const listings = resolvedListings.flatMap((entry) => "listing" in entry && entry.listing && !repeatedListings.has(entry) ? [entry.listing] : []);
    if (listings.length === 0) {
      const [first] = unread;
      ctx.fail(first!.error.message, [...unread.slice(1).map(unreadLine), ...refused.length > 0 ? [refusedLine(refused)] : []].join("\n") || first!.error.details);
    }
    const targets: QuoteSubscriptionTarget[] = listings.map((listing) => ({ symbol: listing.request.symbol, exchange: listing.request.exchange }));
    // A bare symbol's venues load beside its quote, to name the company it was read as when several list it.
    // Each costs a search, so a long list (a portfolio check, not a lookup) names none.
    const venues = new Map(listings.length > MAX_CHOICE_LOOKUPS ? []
      : listings.map((listing) => [listing, loadBareVenues(listing, market)] as const));
    // So is whether a symbol changed (FB is now META), for the same lists.
    const changes = new Map(listings.length > MAX_CHOICE_LOOKUPS ? []
      : listings.map((listing) => [listing, startTickerChangeLookup(market.dataProvider, listing.symbol, listing.exchange)] as const));
    // And the index form of a symbol no venue lists (GSPC, ^GSPC): its answer, when the symbol is no ticker, is waiting on it.
    const indexForms = new Map(listings.length > MAX_CHOICE_LOOKUPS ? []
      : listings.map((listing) => [listing, indexFormRead(listing, market, venues.get(listing) ?? null)] as const));
    // The service's quote of the moment, not each form's local copy from whenever it was last asked for:
    // BRK.B saved on NYSE, BRK-B and BRK.B:NYSE print one quote. A local copy answers only offline.
    // Each row prints what its move is from (Chg Basis).
    // A row of a list that failed for a reason that says nothing of its symbol (a busy moment, the request limit) is
    // asked for again before it is given a status.
    const ask = (asked: QuoteSubscriptionTarget[]) => market.dataProvider.getQuotesBatch(asked, { forceRefresh: ctx.cliOptions.refresh, revalidate: true, datesChangeBasis: true });
    const listingOf = (result: QuoteBatchResult, index: number) => listings[targets.indexOf(result.target)] ?? listings[index]!;
    const request = { command: commandName, noun: "quote" };
    // Entries no listing was read for are settled already; each row is read as soon as its ask comes back final, and
    // counts once it has been, so a long list's progress moves as each batch is answered.
    let settled = symbols.length - targets.length;
    const answering = new Map<QuoteBatchResult, Promise<QuoteAnswer>>();
    const answer = (result: QuoteBatchResult, index: number) => {
      const listing = listingOf(result, index);
      const answered = answerQuote(result, listing, market, request, ctx.cliOptions.refresh, venues.get(listing) ?? null, { datesChangeBasis: true, indexForm: indexForms.get(listing) ?? null })
        .then((done) => { progress?.(++settled, symbols.length); return done; });
      answered.catch(() => {
        // Intentional ignore: awaited with the others below, where its failure fails the command.
      });
      return answered;
    };
    const results = targets.length > 1
      ? await quotesWithRetries(targets, ask, {
        onRetry: quoteRetryNotice(ctx),
        onSettled: (final) => { for (const { result, index } of final) answering.set(result, answer(result, index)); },
      })
      : await ask(targets);
    const quoted = await Promise.all(results.map((result, index) => answering.get(result) ?? answer(result, index)));
    progress?.(symbols.length, symbols.length);
    // "MTN Group" typed apart is MTN Group, one row, where "Group" alone would read as UnitedHealth Group.
    const quotedListings = results.map(listingOf);
    const joined = listed ? { answers: quoted, asked: quotedListings }
      : await withJoinedCompanyNames(quoted, quotedListings, market, request, ctx.cliOptions.refresh, true);
    // A repeat of an entry the words beside it then made a company's name (MTN in `MTN Group`) repeats no row: it
    // keeps a row of its own, with the quote its listing was asked for under that entry. No repeat is ever dropped.
    const ownRows = [...repeatedListings].filter(([, first]) => !joined.asked.includes(first.listing));
    for (const [entry] of ownRows) repeatedListings.delete(entry);
    const merged = ownRows.length === 0 ? joined : {
      answers: [...joined.answers, ...ownRows.map(([entry, first]) => ({ ...quoted[quotedListings.indexOf(first.listing)]!, listing: entry.listing! }))],
      asked: [...joined.asked, ...ownRows.map(([entry]) => entry.listing!)],
    };
    // Deduplicate rows that resolved to the same canonical listing after quote lookup (e.g. bare YPFD vs YPFD.BA / YPFD:BYMA).
    const seenResolved = new Map<string, { symbol: string; listing: CliListing }>();
    const postRepeats: Array<{ input: string; of: string }> = [];
    const answers: QuoteAnswer[] = [];
    const asked: CliListing[] = [];
    for (let index = 0; index < merged.answers.length; index += 1) {
      const answer = merged.answers[index]!;
      const listing = merged.asked[index]!;
      const q = answer.result.quote;
      const rawSymbol = (q?.symbol || answer.listing.symbol || listing.symbol).trim().toUpperCase();
      const resolvedExchange = canonicalExchange(q?.listingExchangeName || q?.exchangeName || answer.listing.exchange || listing.exchange);
      const resolvedSymbol = listingSuffixVenue(rawSymbol, resolvedExchange || undefined)?.symbol ?? parsePublicTickerKey(rawSymbol).symbol;
      const canonicalKey = q && resolvedSymbol && resolvedExchange ? `${resolvedSymbol}:${resolvedExchange}` : null;
      const prior = canonicalKey ? seenResolved.get(canonicalKey) : undefined;
      if (prior) {
        const entry = resolvedListings.find((candidate) => "listing" in candidate && candidate.listing === listing);
        if (entry) repeatedListings.set(entry, prior);
        else postRepeats.push({ input: listing.typed ?? listing.symbol, of: prior.symbol });
        for (const [repeatEntry, first] of repeatedListings) {
          if (first.listing === listing) repeatedListings.set(repeatEntry, prior);
        }
        continue;
      }
      if (canonicalKey) seenResolved.set(canonicalKey, { symbol: listing.typed ?? listing.symbol, listing });
      answers.push(answer);
      asked.push(listing);
    }
    const now = Date.now();
    const symbolChanges = await Promise.all(answers.map(async ({ result }, index) => {
      const listing = asked[index]!;
      // A bare symbol read on a listing abroad (SXR8 -> XETRA) is not the US symbol the changes are of.
      if (result.quote && bareListingNote(listing, result.quote)) return { change: null, formerIssuer: null };
      const payload = await changes.get(listing)?.settle(SUCCESSOR_CHANGE_WAIT_MS) ?? null;
      const current = tradingListing(result.quote, now);
      return { change: describeTickerChange(listing.symbol, payload, current), formerIssuer: describeFormerIssuer(listing.symbol, payload, current) };
    }));
    const tickerChanges = symbolChanges.map(({ change }) => change);
    // Every entry that repeats an earlier one: the same spelling again (AAPL, aapl), a share class written another
    // way (BRK-B for BRK.B), the same listing in another notation (D05.SI for D05:SGX). Each is quoted once; a line
    // names the repeats, and an export has a row for each with duplicate_of.
    const typedEntries = listed ? (list?.typedForms ?? []).map((form) => form.typed).filter(Boolean) : splitSymbolArgs(args);
    const repeats = [
      ...typedRepeats(typedEntries, symbols),
      ...[...repeatedListings].map(([entry, first]) => ({ input: entry.symbol, of: first.symbol })),
      ...postRepeats,
    ];
    // A list's rows name the entry each is for, and mark one that is the same listing as an earlier row.
    const listInputs = (listed && (symbols.length > 1 || !!list?.byLine)) || repeats.length > 0
      ? quoteListInputs(asked, resolvedListings.filter((entry) => !repeatedListings.has(entry))) : null;
    const formerIssuers = symbolChanges.map(({ formerIssuer }) => formerIssuer);
    // A symbol with no quote whose bars stopped over a month ago says when it last traded, in place of why no quote
    // came: no longer listed on the service's record (FLAT, a retired ETN), else no trades since. Each costs a history
    // read, so a long list says only why. A quote the service did not answer is asked after too: a dead listing's
    // quote can fail where its history still says when it stopped (FRC), and an unreachable service fails it at once.
    // The service's "not a ticker" for a bare symbol says no listing anywhere carries it, so no bars or search row
    // would say it stopped: a symbol it knows from before answers its last quote or no data, never that.
    // A symbol several companies list asks which, whatever line of it once stopped (MBG: Mercedes-Benz on Xetra, MB Gold on ASX).
    const lastTraded = await Promise.all(answers.map(async ({ result, listing, failure }) => !result.quote && !failure?.choose
      && answers.length <= MAX_CHOICE_LOOKUPS
      && (listing.exchange || !isNotATickerMessage(errorMessage(result.error)))
      ? await loadNoQuoteLastTraded(listing.request, market.dataProvider, now) ?? await searchedDelisting(listing, market)
      : null));
    const recordedEnds = await Promise.all(answers.map(({ result, listing }) => !result.quote && listing.exchange === "HKEX"
      && answers.length <= MAX_CHOICE_LOOKUPS ? searchRecordedListingEnd(listing, market.dataProvider) : null));
    const endedNotes = answers.map(({ listing }, index) => recordedEnds[index] ? `${listing.key}: ${recordedEnds[index]!.notice}.`
      : lastTraded[index] ? `${noQuoteLastTradeNote(listing.symbol, lastTraded[index]!)}.` : null);
    // A bare symbol whose listing stopped asks after the company by that name that still trades (DBS: D05 on SGX).
    const liveCompanies = await Promise.all(answers.map(({ result, listing }) => result.quote && !listing.exchange
      && answers.length <= MAX_CHOICE_LOOKUPS && noLongerTradingNote(listing.symbol, result.quote, now)
      ? liveCompanyQuestion(listing.typed ?? listing.symbol, market, now) : null));
    if (symbols.length === 1 && endedNotes[0] && !recordedEnds[0]) ctx.fail(endedNotes[0], quoteChangeLine(tickerChanges[0], formerIssuers[0]) || undefined);
    const failed = answers[0]?.failure;
    if (symbols.length === 1 && failed && !recordedEnds[0]) {
      ctx.fail(failed.message, [quoteChangeLine(tickerChanges[0], formerIssuers[0]), failed.details].filter(Boolean).join("\n") || undefined);
    }
    // A futures quote adds its dated settlement and contract terms, as `ticker` prints them; `compare` stays a table, whose
    // future still prints to its tick and measures its move from the settle, as `quote` does.
    const contracts = await Promise.all(answers.map(({ result }) => result.quote
      ? cliFuturesContract(result.quote.symbol || result.target.symbol, result.quote.instrumentType)
      : null));
    // A future's move the source measured from something other than the session before's settlement of the same contract is measured from it, in the row and in every line.
    const sourceMoves = answers.map((answer, index) => {
      const sent = answer.result.quote;
      const quote = futuresQuoteFromSettle(sent, contracts[index]);
      if (!sent || quote === sent) return null;
      answers[index] = { ...answer, result: { ...answer.result, quote } };
      return { change: sent.change, changePercent: sent.changePercent, previousClose: sent.previousClose };
    });
    // A contract that is not its root's front (NGF27, NG2) prints the front's own price beside it, read in one batch.
    // Both go in the contract block, which `compare` does not print.
    const fronts = commandName === "quote" ? await loadFuturesFrontQuotes(contracts, market.dataProvider) : contracts.map(() => null);
    // A per-MWh gas price (TTF) adds its dollars per MMBtu at the day's rate, to read beside Henry Hub.
    const gasInUsd = await Promise.all(answers.map(({ result }, index) => commandName === "quote" ? loadUsdPerMmbtu(
      getRegularSessionDisplay(result.quote)?.price, contracts[index], result.quote?.currency, (currency) => market.dataProvider.getExchangeRate(currency)) : null));
    // A perpetual adds its funding per eight hours and open interest, the figures PERP lists beside its mark.
    const perpetualContracts = await Promise.all(answers.map(({ result }) => commandName === "quote" && result.quote
      ? cliPerpetualContract(result.quote)
      : null));
    // A bare symbol quoted on a listing abroad (APPL, Aptus Pharma on BSE) that is one slip from a US ticker (AAPL) says so.
    const usSuggestions = await Promise.all(answers.map(({ result, listing, notes }) => {
      const venue = result.quote && !listing.saved ? bareListingNote(listing, result.quote) : null;
      return venue && notes.includes(venue) ? suggestUsTicker(listing.symbol, market) : null;
    }));
    // JSON's market cap is the one valuation and RV show, on the share count they show (viewMarketCapitalization).
    const viewCaps = ctx.cliOptions.format === "json" ? await quoteViewMarketCaps(answers.map(({ result }) => result), market) : null;
    // Each row names its listing by key (SAN:EPA) and company, so the table needs no line above it.
    const priceUnits = answers.map(({ result }, index) => {
      if (!isFuturesInstrument(result.target.symbol, result.quote?.instrumentType)) return null;
      const terms = contracts[index];
      const contract = futuresContractByCode(terms?.root ?? futuresListingVenue(result.target.symbol, result.target.exchange)?.root)
        ?? futuresBoardContract(result.target.symbol);
      return contract?.sector === "currencies" ? futuresPriceUnitLabel(contract, terms) : null;
    });
    const displayContracts = contracts.map((terms, index) => {
      const unit = priceUnits[index];
      return terms?.spec && unit ? { ...terms, spec: { ...terms.spec, unit } } : terms;
    });
    const exDividendDates = commandName === "compare" && answers.length <= MAX_CHOICE_LOOKUPS
      ? await Promise.all(answers.map(({ result }) => compareExDividendDate(result.quote, market.dataProvider))) : [];
    const data = answers.map(({ result, listing, failure }, index) => ({
      target: result.target,
      listing: listingMetadata((() => {
        const identity = listingIdentity(listing, result.quote);
        return { ...identity, name: identity.name || recordedEnds[index]?.name || tickerChanges[index]?.issuer || null };
      })()),
      ...recordedEnds[index] ? { listingEnd: recordedEnds[index]!.state } : {},
      // The figures the table shows, beside the quote they come from: a future's move as the table measures it, and the source's own beside it when that differs.
      ...quoteSessionFields(result.quote),
      ...(() => {
        const control = result.quote
          ? fxSymbolSpotRate(result.quote.symbol || result.target.symbol, result.target.exchange || result.quote.listingExchangeName || result.quote.exchangeName)
          : null;
        return control ? { rateKind: control.kind } : {};
      })(),
      // What `change` is measured from, with the label and holiday note the table shows.
      changeBasis: changeBasisJson(quoteChangeBasis(result.quote, { terms: contracts[index], exDividendDate: exDividendDates[index] }), now),
      twseExDividendDate: exDividendDates[index],
      quote: withPreviousCloseDate(withViewMarketCap(result.quote, viewCaps?.[index])),
      ...sourceMoves[index] ? { sourceMove: sourceMoves[index] } : {},
      ...displayContracts[index] ? { futuresContract: displayContracts[index] } : {},
      ...priceUnits[index] ? { priceUnit: priceUnits[index]! } : {},
      ...fronts[index] ? { futuresFront: fronts[index] } : {},
      ...gasInUsd[index] ? { usdPerMmbtu: gasInUsd[index] } : {},
      ...perpetualContracts[index] ? { perpetualContract: perpetualContracts[index] } : {},
      ...usSuggestions[index] ? { usSuggestion: usSuggestions[index] } : {},
      error: failure?.oneLine ?? errorMessage(result.error),
      ...yieldIndexFields(result),
      ...tickerChanges[index] ? { tickerChange: tickerChanges[index] } : {},
      ...formerIssuers[index] ? { formerIssuer: formerIssuers[index] } : {},
      // The day it last traded, and whether the service's record says it no longer trades (else only old bars say it).
      ...lastTraded[index] ? { lastTraded: lastTraded[index]!.date, noLongerListed: lastTraded[index]!.recorded } : {},
      ...listInputs ? listInputs[index]! : {},
    }));
    const notes = [
      ...list?.notes ?? [],
      ...repeats.length > 0 ? [repeatsLine(repeats)] : [],
      ...refused.length > 0 ? [refusedLine(refused)] : [],
      ...unread.map(unreadLine),
      // FB now lists another security; the company that was FB trades as META. A symbol a
      // company renamed into (META) is what was typed: its change is in the row, not here.
      // GOGL was Golden Ocean, which merged into CMB.Tech; a fund lists there now.
      ...tickerChanges.flatMap((change, index) => quoteChangeLine(change, formerIssuers[index]) ?? []),
      // Which listing a bare symbol was read as, and the index a bare root is not, are in no row.
      ...answers.flatMap((answer) => answer.notes),
      // A row that stopped trading long ago reads as a quote that is merely stale, and one with
      // nothing printed in a session the calendar has open (a feed that stalled, a typhoon day) says since when.
      ...data.flatMap((row, index) => {
        if (!row.quote) return [];
        const label = `${row.target.symbol}${row.listing.name ? ` (${row.listing.name})` : ""}`;
        const stopped = noLongerTradingNote(label, row.quote, now);
        const ended = stopped && liveCompanies[index] ? `${stopped}. ${liveCompanies[index]}` : stopped;
        // Open by its venue's calendar, before the delayed feed's first print: Last is the previous close until then.
        const awaiting = ended ? null : awaitingFirstDelayedPrint(row.quote, now);
        const quiet = ended || awaiting ? null : nominalPriceText(row.quote) ?? dailyCloseText(row.quote) ?? noPrintsTodayText(row.quote, now);
        const waiting = awaiting && row.quote
          ? awaiting.afterBreak
            ? `${label}: afternoon session open since ${formatReaderClockLabel(awaiting.open)}; Last is the morning print until the first delayed afternoon print, about ${formatReaderClockLabel(awaiting.expected)}`
            : `${label}: open since ${formatReaderClockLabel(awaiting.open)}; Last is the previous close until the first delayed print, about ${formatReaderClockLabel(awaiting.expected)}`
          : null;
        return [ended ?? (quiet ? `${label}: ${quiet}` : waiting ?? []), quoteBarNotes(label, row.quote, now)].flat();
      }),
      // A receipt says the ratio, as `ticker` does, and its home line too when the receipt is in the table; a CEDEAR names itself
      // in its own. A plain RHM.DE or BA.L quote involves no ADR, so it says nothing of one.
      ...data.flatMap((row) => {
        const cedear = listingCedearRatio({ quote: row.quote });
        if (cedear) return [`${cedearRatioText(cedear)}.`];
        const pair = listingDepositaryPair({ quote: row.quote });
        if (!pair) return [];
        const receiptSide = isReceiptSide({ quote: row.quote });
        const receipt = receiptSide ? null : data.find((other) => other !== row && isReceiptSide({ quote: other.quote })
          && listingDepositaryPair({ quote: other.quote })?.receipt === pair.receipt);
        // Each line by its venue, as the table names it (SHEL:LSE, SHEL:NYSE).
        const receiptVenue = receipt ? receipt.target.exchange || receipt.quote?.listingExchangeName || receipt.quote?.exchangeName : null;
        return receiptSide || receipt ? [`${row.target.symbol}: ${depositaryPairText(pair, receiptSide, receiptVenue)}.`] : [];
      }),
      ...endedNotes.flatMap((note) => note ?? []),
      // A commodity's word read as a security's ticker (WTI is W&T Offshore, GOLD is Gold.com) names the future it may have meant.
      ...data.flatMap((row, index) => {
        const listing = asked[index]!;
        const line = listing.exchange || !row.quote || isFuturesInstrument(row.target.symbol, row.quote.instrumentType)
          ? null : futureByWordLine(row.target.symbol, row.listing.name, commandName);
        return line ? [line] : [];
      }),
      // Controlled-rate FX pairs (e.g. USDARS=X, SGDARS=X) state that the served rate is the official wholesale rate.
      ...[...new Set(data.flatMap((row) => {
        if (!row.quote) return [];
        const control = fxSymbolSpotRate(row.quote.symbol || row.target.symbol, row.target.exchange || row.quote.listingExchangeName || row.quote.exchangeName);
        const note = control ? controlledSpotRateNote([control.currency]) : null;
        return note ? [note] : [];
      }))],
      // A cell shows only "unavailable", and an exported row only its status, so stderr names each failure; the JSON rows carry each reason.
      ...ctx.cliOptions.format !== "json" ? quoteNotes(data.filter((_row, index) => !endedNotes[index])) : [],
    ];
    const holdsYield = data.some((row) => isYieldIndexSymbol(row.target.symbol));
    const hasTwse = data.some(row => twseQuoteSnapshotFields(row.quote) !== null);
    const columns = [...commandName === "compare" ? compareColumns() : quoteColumns(), ...holdsYield ? [CHANGE_BP_EXPORT_COLUMN] : [],
      ...listInputs ? LIST_INPUT_EXPORT_COLUMNS : [], ...EXTENDED_TIME_EXPORT_COLUMNS,
      ...commandName === "compare" ? [VOLUME_UNIT_EXPORT_COLUMN, ...hasTwse ? [REFERENCE_PRICE_COLUMN, ...VOLUME_BASIS_EXPORT_COLUMNS] : []] : []];
    // An export of a list read from a file or standard input has a row for every line, in its order: one no listing was
    // read for says why in its status, as its line on stderr does. The table keeps a row per listing.
    // A listing typed in a second notation has its row too, the first one's figures under its own input: every
    // repeat left names a listing a row was asked for (a repeat of none has its own row above).
    const repeatRows = [...repeatedListings].map(([entry, first]) => ({ ...data[asked.indexOf(first.listing)]!, input: entry.symbol }));
    const rows = listInputs && ctx.cliOptions.format !== "text"
      ? listRows([...data, ...repeatRows, ...unread.map(unreadRow), ...list?.byLine ? refused.map((error) => unlistedQuoteRow(error.input)) : []],
        symbols, listed ? list?.typedForms ?? [] : typedEntries.map((typed): TypedForm => ({ typed, key: symbolInputKey(typed) })), unlistedQuoteRow)
      : data;
    const basisNotes = changeBasisNotes(data, now);
    const midNotes = extendedMidNotes(data);
    // Another listing a row's code names (00700 on TWSE is 700.HK on HKEX) is said under the table, not as a warning on the row.
    const listingNotes = answers.flatMap((answer) => answer.footnotes ?? []);
    const exportNotes = [...midNotes, ...listingNotes];
    const footnotes = [...basisNotes, ...(commandName === "compare" && hasTwse ? ["TWSE volume is a regular-session snapshot, not the full-day total. Updated dates the snapshot."] : []), ...listingNotes];
    // JSON has no table to put them under: they stay with its warnings.
    const warnings = [...notes, ...ctx.cliOptions.format === "json" ? listingNotes : []];
    // The hint for a word that is a coin's name comes from the coins this build knows: the board is a read after the rest.
    if (ctx.cliOptions.format !== "json") useKnownCoins();
    // Only yield indices: their change is in bp, so the text header drops the percent sign (CSV keeps the percent it holds).
    const yieldsOnly = data.length > 0 && data.every((row) => isYieldIndexSymbol(row.target.symbol));
    const sourceNameOf = market.dataProvider.sourceNameOf;
    // Each quoted row cites its own source, blank when it has no name to give, so a row never takes another's.
    const rowSources = new Map(data.flatMap((row) => row.quote ? [[quoteRowSymbol(row), quoteSourceName(row.quote, sourceNameOf)] as const] : []));
    const allUnavailable = data.every((row) => !row.quote);
    ctx.printResult({
      data: rows.map(row => ({ ...row, quote: quoteForExport(row.quote) })),
      ...(allUnavailable ? { failure: { code: "quotes_unavailable", message: "No quotes were available." } } : {}),
      warnings: warnings.length > 0 ? warnings : undefined,
      // A Cboe yield index stops at its 15:00 ET close, before the Treasury's curve is taken: the line says so, so its
      // close does not read as a contradiction of DGS10 or GC for the same day.
      // Dated by the quotes as served, which say whether one is the saved copy.
      freshness: withSavedCopy(
        // A table across markets (US and London lines) dates each market's session and says when each opens.
        quotesFreshness(data.map((row) => row.quote), { datesEachVenue: true, ...yieldsOnly ? { schedule: `Cboe close ${CBOE_YIELD_INDEX_CLOSE}` } : {} }, undefined, sourceNameOf),
        answers.map(({ result }) => result.quote),
      ),
    }, {
      rows: quoteRows,
      // An index row's Cur is the index's currency, but its level is in points (or a yield in percent): the export names that.
      exportIdentity: (row) => ({
        symbolOrSeries: row.symbol,
        // A pair's rate is its quote currency per base: JPY per USD, as `history` and `fx` export it.
        currencyOrUnit: isIndexLevel(row.instrumentType) ? row.yieldIndex ? YIELD_INDEX_EXPORT_UNIT : INDEX_POINTS_EXPORT_UNIT
          : row.priceUnit || (row.currency && pairExportUnit(row.symbol, row.currency)) || row.currency || (row.yieldIndex ? YIELD_INDEX_EXPORT_UNIT : null),
        // Each row as of its own price (^TNX's 19:59 beside ^VIX's 21:15), as Updated says; a row with none is blank.
        asOf: row.updatedAt || null,
        source: rowSources.get(row.symbol),
      }),
      // A row with no price or move says why in its status column, as the warnings do.
      exportStatus: quoteExportStatus,
      ...(exportNotes.length > 0 ? { exportNotes } : {}),
      // `compare` is the table alone: no contract block under it.
      details: commandName === "quote" ? quoteDetailsText : compareDetailsText,
      ...(footnotes.length ? { footnote: footnotes.join("\n") } : {}),
      columns,
      textColumns: quoteTextColumns(yieldsOnly
        ? columns.map((column) => column.key === "changePercent" ? { ...column, header: "Chg" } : column)
        : columns),
    });
    // The table and the warnings name each symbol it found nothing for; with none found, the exit status says so too.
    if (allUnavailable) process.exitCode = CLI_EXIT_CODES.error;
  });
}

/** Each row's entry of the list, as the list was read. */
function quoteListInputs(
  asked: readonly CliListing[],
  resolved: ReadonlyArray<{ symbol: string; listing?: CliListing }>,
): Array<{ input: string }> {
  const entryOf = new Map(resolved.flatMap((entry) => entry.listing ? [[entry.listing, entry.symbol] as const] : []));
  return asked.map((listing) => ({ input: entryOf.get(listing) ?? listing.typed ?? listing.symbol }));
}

/** The row of a list's entry no listing was read for (`GTJPY10Y Govt`), its reason in the status column. */
function unreadRow({ symbol, error }: { symbol: string; error: ListingArgError }): QuoteCliRecord & { listing: ReturnType<typeof listingMetadata> } {
  return { target: { symbol }, listing: { symbol, exchange: null, name: null }, quote: null, error: error.message, input: symbol };
}

/** The row of a list's line that names no listing (a blank line, `N/A`), its reason in the status column. */
function unlistedQuoteRow(typed: string): QuoteCliRecord & { listing: ReturnType<typeof listingMetadata> } {
  return { target: { symbol: typed }, listing: { symbol: typed, exchange: null, name: null }, quote: null, error: unlistedLineStatus(typed), input: typed };
}

/** The line a list's quote prints before asking again for the rows that failed for the moment. */
function quoteRetryNotice(ctx: Parameters<CliCommandDef["execute"]>[1]): (count: number, waitMs: number) => void {
  return (count, waitMs) => {
    if (ctx.cliOptions.quiet) return;
    console.error(cliStyles.muted(`Gloom Cloud did not answer for ${count} symbol${count === 1 ? "" : "s"}; asking again in ${Math.round(waitMs / 1000)} s.`));
  };
}

/**
 * `quote "10 year yield"`: a phrase that is no ticker and no company's name
 * is answered with what search finds for it and the catalog, never quoted
 * word by word (10, YEAR, YIELD). A script asked for a quote, so structured
 * output fails with where to look instead.
 */
async function answerPhrase(phrase: string, market: MarketContext, ctx: Parameters<CliCommandDef["execute"]>[1]): Promise<void> {
  const said = `"${phrase}" is not a ticker or a company's name.`;
  if (ctx.cliOptions.format !== "text") {
    ctx.fail(said, [knownGapMessage(phrase), `Search for it: gloom search "${phrase}"`, `Functions and data: gloom catalog "${phrase}"`]
      .filter(Boolean).join("\n"));
  }
  process.exitCode = CLI_EXIT_CODES.error;
  if (ctx.cliOptions.quiet) return;
  // Searched first: a busy search fails on its own, without the line saying the phrase names nothing.
  const report = await phraseSearchReport(phrase, market, ctx.plugins);
  console.error(`${cliStyles.warning("warning:")} ${said} What search finds for it:`);
  console.log(report);
}

/**
 * Under the table: each futures row's Settle line and Contract block, then the
 * line for a symbol that is not a US ticker though it is one slip from one.
 */
function quoteDetailsText(data: QuoteCliRecord[]): string {
  return [quoteFuturesContractText(data), compareDetailsText(data)].filter(Boolean).join("\n\n");
}

function compareDetailsText(data: QuoteCliRecord[]): string {
  return data.flatMap((row) => notUsTickerLine(row) ?? []).join("\n\n");
}

/** Each futures row's front contract quote, when its terms name a front other than its own contract; null otherwise. */
async function loadFuturesFrontQuotes(
  contracts: ReadonlyArray<FuturesContractTermsPayload | null>,
  provider: Pick<MarketContext["dataProvider"], "getQuotesBatch">,
): Promise<Array<Quote | null>> {
  const symbols = [...new Set(contracts.flatMap((terms) => terms?.front?.contractSymbol ?? []))];
  if (symbols.length === 0) return contracts.map(() => null);
  const results = await provider.getQuotesBatch(symbols.map((symbol) => ({ symbol, exchange: "" })))
    .catch(logFailure("cli.commands-market", "Read futures front quotes failed", []));
  const quotes = new Map(results.flatMap((result) => result.quote ? [[result.target.symbol, result.quote] as const] : []));
  return contracts.map((terms) => terms?.front ? quotes.get(terms.front.contractSymbol) ?? null : null);
}

/**
 * Each futures row's Settle line and Contract block, worded as `ticker`
 * words them, with how a continuous symbol or a generic rolls, the front it
 * is not and the day's most active contract after the contract it prices.
 * Several symbols name theirs in the block's title.
 */
function quoteFuturesContractText(data: QuoteCliRecord[]): string {
  return data.flatMap((row) => {
    if (row.perpetualContract) {
      const stats = perpetualContractStats(row.perpetualContract);
      return [data.length > 1 ? `${renderSection(`${row.target.symbol} Contract`)}\n${renderStats(stats)}` : `${renderSection("Contract")}\n${renderStats(stats)}`];
    }
    const terms = row.futuresContract;
    if (!terms || !row.quote) return [];
    const settle: [string, string] = ["Settle", quoteSettleText(row.quote, terms)];
    // The move Chg% gives, in the quote's money and with what it is measured from: "vs Fri settle".
    const session = getRegularSessionDisplay(row.quote);
    const change: Array<[string, string]> = session?.change != null && Number.isFinite(session.change)
      ? [["Change", quoteChangeText(row.quote, session, { ...withCurrencyMinorDigits(quoteFormatOptions(row.quote, "FUTURE"), row.quote.currency),
        ...futuresTickOption(terms) }, terms)]]
      : [];
    // European gas beside Henry Hub: "≈ $30.832/MMBtu at EUR/USD 1.1650", a conversion that says so.
    const inUsd = row.usdPerMmbtu;
    if (inUsd) change.push(["In USD", usdPerMmbtuText(inUsd)]);
    const metrics = futuresContractMetrics(terms, row.quote.symbol || row.target.symbol);
    const rolls = futuresRollLines(terms, row.futuresFront).map((line): [string, string] => [line.label, line.value]);
    const at = futuresContractLines(terms, row.quote.symbol || row.target.symbol)[0]?.key === "contract" ? 1 : 0;
    const contract = [...metrics.slice(0, at), ...rolls, ...metrics.slice(at)];
    if (data.length > 1) return [`${renderSection(`${row.target.symbol} Contract`)}\n${renderStats([settle, ...change, ...contract])}`];
    return [[renderStats([settle, ...change]), ...contract.length ? ["", renderSection("Contract"), renderStats(contract)] : []].join("\n")];
  }).join("\n\n");
}

/**
 * What a Cboe yield index adds to its JSON row: the level is a yield in percent
 * and its change since the previous close is in basis points (the quote's own
 * `change` is the same move in percentage points).
 */
function yieldIndexFields(result: QuoteBatchResult): { unit?: "percent"; changeBasisPoints?: number } {
  if (!isYieldIndexSymbol(result.target.symbol)) return {};
  const change = getRegularSessionDisplay(result.quote)?.change;
  return { unit: "percent", ...(change == null ? {} : { changeBasisPoints: toBasisPoints(change, 1) }) };
}
