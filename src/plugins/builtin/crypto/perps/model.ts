import { formatDay, formatDayTime } from "../../../../utils/day-format";
import type { PerpBoardRow, PerpHistoryPayload, PerpLongShortRatio, PerpRankingsPayload } from "../../../../api-client/perps";
import type { DataTableCell, DataTableColumn } from "../../../../components";
import { scalarPoint, staticSeries } from "../../../../components/chart/static/series";
import { getTableWidth, markHiddenTableColumns } from "../../../../components/ui/table-layout";
import { openInterestSourceOf, rowReadAt, type PerpOpenInterest } from "../../../../market-data/perpetual-open-interest";
import { MISSING_VALUE, formatCompact, signedFixed } from "../../../../utils/format";
import { isUsListingExchange, publicTickerKey } from "../../../../utils/exchanges";
import { isRecord } from "../../../../utils/guards";
import type { ThemeColors } from "../../../../theme/colors";
import { formatReaderAt, formatReaderClock, parseInstant, readerDate, readerZoneLabel } from "../../../../utils/utc-time";
import { tf } from "../../../../i18n";
export const PERP_TABS = ["board", "rankings", "compare", "liquidations", "depth", "history", "evidence"] as const;
export type PerpTab = typeof PERP_TABS[number];
/** One market's tabs; the others list many markets. */
export const isMarketTab = (tab: string) => tab === "history" || tab === "evidence";
/** One base asset's tabs, across its contracts on every venue; they share the asset. */
export const isAssetTab = (tab: string) => tab === "compare" || tab === "liquidations" || tab === "depth";
/**
 * A named market opens its history, or its latest values (Evidence) where history is Pro's, so a free account
 * lands on the figures it has and not on a lock; nothing named opens the board.
 */
export const openingTab = (market: string | null | undefined, pro = true): PerpTab => market?.trim() ? pro ? "history" : "evidence" : "board";
export const ASSET_FILTERS = ["all", "stocks", "indices", "energy", "metals", "fx", "crypto"] as const;
/** The venues Gloom collects perpetuals from: what the venue filter and `--venue` take. */
export const VENUES = ["hyperliquid", "binance", "bybit", "okx"] as const;
/** Every venue a market identity can name (`kraken:PF_XBTUSD`), collected or not. */
export const IDENTITY_VENUES = [...VENUES, "deribit", "coinbase", "kraken", "dydx"] as const;
/** What `--venue` says of a venue Gloom does not collect yet; null for a covered venue and for any other word. */
export function uncoveredVenueNote(venue: string): string | null {
  const id = venue.trim().toLowerCase();
  return (IDENTITY_VENUES as readonly string[]).includes(id) && !(VENUES as readonly string[]).includes(id)
    ? `Gloom doesn't cover ${venueName(id)} perps yet.` : null;
}
export const BOARD_SORTS = ["oi", "funding", "oi-change", "premium", "long-short"] as const;
export const sortLabel = (sort: string) => ({ oi: "OI", funding: "Funding", "oi-change": "OI change", premium: "Premium", "long-short": "Long %" })[sort] ?? sort;
export const label = (s: string) => s === "fx" ? "FX" : s.charAt(0).toUpperCase() + s.slice(1);
export const percent = (n: number | null | undefined, digits = 3) => n == null ? MISSING_VALUE : `${signedFixed(n * 100, digits)}%`;
export const price = (n: number | null | undefined) => n == null ? MISSING_VALUE : n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: n < 1 ? 6 : 2 });
export const compact = (n: number | null | undefined) => n == null ? MISSING_VALUE : formatCompact(n, { fixedDecimals: true });
/** An instant on the reader's clock, day first, its zone named: `09 Oct 2026 21:21 SGT`. */
export const time = (s: string | null | undefined) => s ? `${formatDayTime(s)} ${readerZoneLabel(parseInstant(s))}` : MISSING_VALUE;
/** `time` in UTC, as an export has always written it: `09 Oct 2026 13:21 UTC`. */
export const exportTime = (s: string | null | undefined): string => {
  const at = s ? parseInstant(s) : Number.NaN;
  return Number.isFinite(at) ? `${formatDayTime(at, "UTC")} UTC` : MISSING_VALUE;
};
/** An instant month to minute (or second) on the reader's clock, for a cell whose header names the zone: `26 Oct 14:52`. */
export const readerStamp = (s: string | null | undefined, seconds = false) => {
  const at = s ? parseInstant(s) : Number.NaN;
  return Number.isFinite(at) ? `${formatDay(readerDate(at), "no-year")} ${formatReaderClock(at, seconds)}` : MISSING_VALUE;
};
/** A list row's observation, month to minute: the header names the reader's zone and the footer the full as-of. */
export const observed = (s: string | null | undefined) => readerStamp(s);
/**
 * The listed security a market tracks, as DES, FA and G take it: a US listing by its symbol, the key a stock is
 * saved and opened under, and a listing abroad with its venue (`NET:XLON`), so they open the security the premium
 * is measured against. Null for crypto, indices, commodities and any market without one.
 */
export function underlyingTicker(row: Pick<PerpBoardRow, "underlyingSymbol" | "underlying" | "equityMatch">): string | null {
  const symbol = row.underlyingSymbol?.trim().toUpperCase();
  if (!symbol) return null;
  const listing = row.equityMatch?.underlying.symbol.toUpperCase() === symbol ? row.equityMatch.underlying.exchange
    : row.underlying?.symbol.toUpperCase() === symbol ? row.underlying.listingExchange : undefined;
  return !listing || isUsListingExchange(listing) ? symbol : publicTickerKey(symbol, listing);
}
/**
 * A market as the Market column, the pane title and the CLI name it: its base asset, or for a market on a Hyperliquid
 * builder dex Hyperliquid's own name for it, the dex before a colon (`xyz:NVDA`), which is also its contract symbol.
 */
export const marketLabel = (row: Pick<PerpBoardRow, "dex" | "baseAsset">) => row.dex && row.dex !== "default" ? `${row.dex.toLowerCase()}:${row.baseAsset}` : row.baseAsset;

/**
 * Plain names for markets, as the Market column writes the contracts to try, nearest first. A name the board does
 * not spell: bitcoin is BTC, and Brent is BZ on the Binance board and BRENTOIL on Hyperliquid's xyz dex. Keys are
 * lower case letters and digits only, so "Brent Crude" and "brent-crude" are one.
 */
const PLAIN_NAMES: Readonly<Record<string, readonly string[]>> = {
  bitcoin: ["BTC"], ethereum: ["ETH"], ether: ["ETH"], solana: ["SOL"], dogecoin: ["DOGE"], ripple: ["XRP"],
  brent: ["BZ", "xyz:BRENTOIL"], brentcrude: ["BZ", "xyz:BRENTOIL"], wti: ["CL"], wticrude: ["CL"], naturalgas: ["xyz:NATGAS"],
};
/** A pair as exchanges and charts write it: BTC-USD, BTC/USD, BTCUSD, BTCUSDT, BTC-PERP, BTC/USDT:USDT. */
const QUOTED_PAIR = /^([A-Z0-9]{1,15}?)([-/_ ]?)(?:USDT|USDC|USD|PERP)(?::[A-Z]{3,4})?$/;

/**
 * The names to try for an input that names no market as typed: a plain name's contracts, or the base asset of a pair.
 * Empty for an input that is neither; the caller has already tried it as typed.
 */
export function perpBaseCandidates(input: string): string[] {
  const plain = PLAIN_NAMES[input.toLowerCase().replace(/[^a-z0-9]/g, "")];
  if (plain) return [...plain];
  const pair = QUOTED_PAIR.exec(input.trim().toUpperCase());
  return pair ? [pair[1]!] : [];
}
/** The base asset a Market column label names: `xyz:BRENTOIL` is BRENTOIL. */
export const baseOfLabel = (label: string) => label.replace(/^[a-z][a-z0-9]*:/, "");
/** The base asset of a pair written with a separator (BTC-USD, BTC/USD), which no board symbol spells; null for anything else. */
export function separatedPairBase(input: string): string | null {
  const pair = QUOTED_PAIR.exec(input.trim().toUpperCase());
  return pair?.[2] ? pair[1]! : null;
}
/** What the contract is, in plain words: perpetual futures never expire and trade around the clock. */
export const perpDescription = (row: Pick<PerpBoardRow, "venue">) =>
  `Perpetual futures (24/7 ${row.venue === "hyperliquid" || row.venue === "dydx" ? "on-chain" : venueName(row.venue)} market)`;
/** When the venue's figures were read, on the reader's clock: the time alone for today, with the date for an older reading. */
export function readingTime(observedAt: string | null | undefined, now = Date.now()): string | null {
  const read = observedAt ? parseInstant(observedAt) : Number.NaN;
  return Number.isFinite(read) ? formatReaderAt(read, now) : null;
}
/** Payments a day at a funding interval: 24 at 1h, 3 at 8h. */
const paymentsPerDay = (hours: number) => {
  const count = 24 / hours;
  return Number.isInteger(count) ? String(count) : String(Number(count.toFixed(2)));
};
/** How a market's APR % annualises its rate at its own funding interval: `1h rate × 24 × 365`, `8h rate × 3 × 365`. */
export const aprFormula = (hours: number) => `${hours}h rate × ${paymentsPerDay(hours)} × 365`;
/**
 * What the APR % column is for the markets shown: each one's current rate carried forward a year at its own
 * funding interval, never funding that was paid. One interval names its formula; several name each, so an hourly
 * market's APR is never read as 8h × 3 × 365. Null when no market states an interval (its APR is blank).
 */
export function aprFootnote(rows: readonly Pick<PerpBoardRow, "fundingIntervalHours">[]): string | null {
  const hours = [...new Set(rows.flatMap((row) => row.fundingIntervalHours ? [row.fundingIntervalHours] : []))].sort((a, b) => a - b);
  if (!hours.length) return null;
  return hours.length === 1
    ? `APR = current ${aprFormula(hours[0]!)}: a simple annualisation of the current funding rate, not funding actually paid.`
    : `APR annualises each market's current rate at its own interval (${hours.map(aprFormula).join(", ")}), not funding actually paid.`;
}
/**
 * What Gloom Pro adds to a market's history for a free account: `Binance BTC history and every market
 * on 4 venues`, the venues counted from what Gloom Cloud reports collecting and left out when it reports none.
 */
export function perpHistoryProText(row: Pick<PerpBoardRow, "venue" | "baseAsset" | "dex">, venues: number | null): string {
  return `${venueName(row.venue)} ${marketLabel(row)} history`
    + (venues ? ` and every market on ${venues} ${venues === 1 ? "venue" : "venues"}` : "");
}
/**
 * The venues Gloom Cloud collects, counted from the sources a board or market payload reports (`binance`,
 * `hyperliquid:xyz`). A source that states its last successful collection counts only once it has one
 * (`lastOkAt`); one from a server that does not say counts. Null when none counts.
 */
export function collectedVenueCount(sources: unknown): number | null {
  if (!Array.isArray(sources)) return null;
  const venues = new Set(sources.flatMap((entry: unknown) => {
    if (!isRecord(entry) || typeof entry.source !== "string") return [];
    if ("lastOkAt" in entry && typeof entry.lastOkAt !== "string") return [];
    const venue = entry.source.split(":")[0]!;
    return (VENUES as readonly string[]).includes(venue) ? [venue] : [];
  }));
  return venues.size || null;
}
export const fundingInterval = (row: Pick<PerpBoardRow, "fundingIntervalHours" | "fundingKind">) => row.fundingIntervalHours ? `${row.fundingIntervalHours}h${row.fundingKind === "last-paid" ? " paid" : row.fundingKind === "continuous" ? " continuous" : ""}` : MISSING_VALUE;
export const HISTORY_METRICS = ["funding", "oi", "premium", "price", "long-short"] as const;
export type HistoryMetric = typeof HISTORY_METRICS[number];
export const metricLabel = (metric: HistoryMetric) => metric === "oi" ? "OI" : metric === "long-short" ? "L/S" : label(metric);
/** One point of a history series; a long/short point also carries the short share and the ratio. */
export interface HistoryRow { time: string; value: number | null; basis: string; change: number | null; shortShare?: number; ratio?: number | null }
export function historyRows(data: PerpHistoryPayload | null | undefined, metric: HistoryMetric): HistoryRow[] {
  if (!data) return [];
  const points: Array<Omit<HistoryRow, "change">> = metric === "long-short" ? (data.longShortRatio ?? []).map((row) => ({ time: row.time, value: row.longShare,
    shortShare: row.shortShare, ratio: row.ratio, basis: row.derived ? "1h bucket · shares from ratio" : "1h bucket" }))
    : metric === "funding" && data.funding.length ? data.funding.map((row) => ({ time: row.time, value: row.rate * 8 / row.intervalHours, basis: `Paid · ${row.intervalHours}h → 8h` }))
    : metric === "price" && data.candles.length ? data.candles.map((row) => ({ time: row.time, value: row.close, basis: "1h close" }))
      : data.rows.map((row) => ({ time: row.time,
        value: metric === "oi" ? row.openInterestUsd : metric === "premium" ? row.premium : metric === "price" ? row.markPrice
          : row.fundingRate !== null && row.fundingIntervalHours ? row.fundingRate * 8 / row.fundingIntervalHours : null,
        basis: `${row.resolution} snapshot${metric === "funding" && row.fundingIntervalHours ? ` · ${row.fundingIntervalHours}h → 8h` : ""}` }));
  return points.sort((a, b) => a.time.localeCompare(b.time)).map((row, i, all) => ({ ...row,
    change: i && row.value !== null && all[i - 1]!.value !== null ? row.value - all[i - 1]!.value! : null }));
}
/** The move since the newest point a day or more before the latest; null until history reaches back that far. */
export function dayChange(rows: readonly HistoryRow[]) {
  const last = rows.at(-1);
  if (last?.value == null) return null;
  const before = rows.findLast((row) => row.value != null && Date.parse(row.time) <= Date.parse(last.time) - 86_400_000);
  return before ? last.value - before.value! : null;
}
export const historyValue = (n: number | null | undefined, metric: HistoryMetric) => metric === "oi" ? compact(n) : metric === "price" ? price(n) : metric === "long-short" ? share(n, 2) : percent(n, metric === "funding" ? 4 : 3);
export function historySeries(data: PerpHistoryPayload | null | undefined, metric: HistoryMetric, name: string, color: string) {
  const rows = historyRows(data, metric);
  return [staticSeries(rows.map((row) => scalarPoint(new Date(row.time), row.value)), { id: `perp-${metric}`, label: `${name} · ${historyCaption(data, metric)}`, color, calendarSpaced: true })];
}

export const venueName = (venue: string) => ({ hyperliquid: "Hyperliquid", binance: "Binance", bybit: "Bybit", okx: "OKX", deribit: "Deribit", coinbase: "Coinbase International", kraken: "Kraken", dydx: "dYdX" } as Record<string, string>)[venue] ?? venue;
export const venueLabel = (row: Pick<PerpBoardRow, "venue">) => venueName(row.venue);
/** The venues behind some rows, in a stable order: the citation for a report over many markets. */
export const venuesOf = (rows: readonly Pick<PerpBoardRow, "venue">[]): string[] => [...new Set<string>(rows.map((row) => row.venue))].sort((a, b) => venueName(a).localeCompare(venueName(b)));

/** A share of accounts, unsigned: 0.6183 reads 61.8%. */
export const share = (n: number | null | undefined, digits = 1) => n == null ? MISSING_VALUE : `${(n * 100).toFixed(digits)}%`;
/** Long accounts per short account, as the venue publishes it. */
export const ratioText = (n: number | null | undefined, digits = 2) => n == null ? MISSING_VALUE : n.toFixed(digits);
/** What a long/short reading counts, short enough for a legend; `definitionText` says it in full. */
const longShortDefinition = (definition: string | null | undefined) => definition === "accounts_all" || !definition ? "All accounts" : label(definition.replaceAll("_", " "));
const LONG_SHORT_REASONS: Record<string, string> = { unsupported: "This venue publishes no per-contract account ratio", off: "Not collected yet", collecting: "Collecting" };
/** Why a row has no long/short reading, in words; null when it has one, or the server predates the series. */
export function longShortReason(row: Pick<PerpBoardRow, "longShortRatio" | "longShortRatioReason">) {
  if (row.longShortRatio || !row.longShortRatioReason) return null;
  return LONG_SHORT_REASONS[row.longShortRatioReason] ?? "Not available";
}
/**
 * The long/short reading as Evidence lists it, shared by the pane and the text report. The Market group already
 * names the venue, so the bucket row carries the venue's period instead of a second Venue row.
 */
export interface PositioningField { key: string; label: string; /** The raw value JSON keeps. */ value: unknown; text: string; detail?: string }
export function positioningFields(row: Pick<PerpBoardRow, "longShortRatio" | "longShortRatioReason">): PositioningField[] | null {
  const reading: PerpLongShortRatio | null = row.longShortRatio ?? null;
  const reason = longShortReason(row);
  if (!reading) return reason ? [{ key: "longShortRatioReason", label: "Long accounts", value: row.longShortRatioReason, text: reason }] : null;
  return [
    { key: "longShare", label: "Long accounts", value: reading.longShare, text: share(reading.longShare, 2) },
    { key: "shortShare", label: "Short accounts", value: reading.shortShare, text: share(reading.shortShare, 2) },
    { key: "ratio", label: "Long / short ratio", value: reading.ratio, text: ratioText(reading.ratio, 4) },
    ...(reading.derived ? [{ key: "derived", label: "Shares", value: true, text: "Derived from the published ratio" }] : []),
    { key: "definition", label: "Definition", value: reading.definition, text: reading.definitionText || longShortDefinition(reading.definition) },
    { key: "bucketAt", label: "Bucket", value: reading.bucketAt, text: time(reading.bucketAt), detail: `${venueName(reading.venue)} ${reading.period}${reading.stale ? " · stale" : ""}` },
    { key: "observedAt", label: "Observed", value: reading.observedAt, text: time(reading.observedAt) },
  ];
}

const USD_BASES: Record<"mark" | "oracle" | "face-value", string> = { mark: "mark × contracts", oracle: "oracle × contracts", "face-value": "contracts × face value" };
/**
 * How a market's OI USD was made: `mark × contracts, USDT valued at 1 USD`, or the venue's own figure
 * (`Bybit's own USDT value, USDT valued at 1 USD`). Null without a USD figure or when the server does not say.
 */
function openInterestUsdBasis(row: PerpOpenInterest & Pick<PerpBoardRow, "venue">): string | null {
  const source = openInterestSourceOf(row);
  if (row.openInterestUsd == null || !source?.usdBasis) return null;
  const made = source.usdBasis === "venue" ? `${venueName(row.venue)}'s own ${source.usdParity ?? "USD"} value` : USD_BASES[source.usdBasis];
  return made ? `${made}${source.usdParity ? `, ${source.usdParity} valued at 1 USD` : ""}` : null;
}
/**
 * The open interest as Evidence lists it, shared by the pane and the text report: the figure with how
 * its USD was made, then its own read, the venue's time for it and the endpoint, never the market's.
 */
export function openInterestFields(row: Pick<PerpBoardRow, "venue" | "baseAsset" | "openInterestBase" | "openInterestUsd" | "openInterestSource">): PositioningField[] {
  const basis = openInterestUsdBasis(row);
  const amount: PositioningField = { key: "openInterest", label: "Open interest", value: row.openInterestUsd,
    text: `${compact(row.openInterestBase)} ${row.baseAsset} · ${compact(row.openInterestUsd)} USD`, ...(basis ? { detail: `USD = ${basis}` } : {}) };
  if (row.openInterestBase == null && row.openInterestUsd == null) return [amount];
  const source = openInterestSourceOf(row);
  if (!source) return [amount, { key: "openInterestObservedAt", label: "OI observed", value: null, text: "Not stated" }];
  return [amount,
    { key: "openInterestObservedAt", label: "OI observed", value: source.observedAt, text: time(source.observedAt) },
    { key: "openInterestAsOf", label: "OI source as of", value: source.asOf, text: time(source.asOf) },
    { key: "openInterestSourceUrl", label: "OI source", value: source.url, text: source.url }];
}

// One text per figure, shared by the pane cells and the text report so the two always agree.
export function perpMarkText(value: number | null, currency: string): string {
  return value == null || !currency ? price(value) : `${price(value)} ${currency}`;
}

/**
 * A stock perpetual's premium and what it is against: `-1.56% vs SNDK 87.84 USD 14:53 UTC`, the price Gloom Cloud
 * stated with the row and its time (`vs SNDK 93.87 USD close` outside the session), or `+0.20% vs SNDK USD` against
 * the live quote the view shows (`quote`).
 */
export function stockPerpPremiumText(
  row: Pick<PerpBoardRow, "underlying">,
  premium: number | null,
  against: "quote" | "stated" = "stated",
  now = Date.now(),
): string | null {
  const reference = row.underlying;
  if (premium == null || !reference?.symbol || !reference.currency) return null;
  // Outside the regular session the stated price is the regular close, read later: its read time is not when it traded.
  const shut = reference.marketState != null && reference.marketState !== "REGULAR";
  const at = against === "stated" && Number.isFinite(reference.price) ? shut ? "close" : readingTime(reference.asOf, now) : null;
  return at
    ? `${percent(premium, 2)} vs ${reference.symbol} ${price(reference.price)} ${reference.currency} ${at}`
    : `${percent(premium, 2)} vs ${reference.symbol} ${reference.currency}`;
}
const fundingPerInterval = (row: Pick<PerpBoardRow, "fundingRate" | "fundingIntervalHours" | "fundingKind">) => row.fundingRate == null ? MISSING_VALUE : `${percent(row.fundingRate, 5)} /${fundingInterval(row)}`;
/**
 * The contract a bare name opens: the one with the largest open interest across venues, among the venues read
 * recently (a stale one only when every one is). When that contract is Hyperliquid's, Hyperliquid's own pick is
 * opened instead: its main-dex contract, else its xyz one, whatever its size beside another venue's.
 */
export function largestPerpMarket<Row extends Pick<PerpBoardRow, "venue" | "dex" | "openInterestUsd" | "stale">>(rows: readonly Row[]): Row | undefined {
  const fresh = rows.filter((row) => !row.stale);
  const ranked = [...fresh.length ? fresh : rows].sort((a, b) => (b.openInterestUsd ?? -Infinity) - (a.openInterestUsd ?? -Infinity));
  const top = ranked[0];
  if (top?.venue !== "hyperliquid") return top;
  const own = ranked.filter((row) => row.venue === "hyperliquid");
  return own.find((row) => row.dex === "default") ?? own.find((row) => row.dex === "xyz") ?? top;
}
/** The rate a venue charges when its premium sits inside the clamp: its interest component, 0.01% per 8 hours. */
const BASELINE_RATE_8H = 0.0001;
const atBaseline = (row: Pick<PerpBoardRow, "fundingRate8h">) => row.fundingRate8h != null && Math.abs(row.fundingRate8h - BASELINE_RATE_8H) < 1e-9;
const listed = (names: readonly string[]) => names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names.at(-1)}` : names[0] ?? "";
/**
 * One asset's funding across the venues that list it, for a single market's view: the APR range, the APR weighted by
 * open interest, and the venues whose rate is only the 0.01%/8h baseline. A delisted contract is left out, and so is
 * one whose venue has not been read recently (stale), which the line counts. Null with fewer than two current rated
 * contracts and none at the baseline.
 */
export function venueAprSummary(rows: readonly PerpBoardRow[]) {
  const current = rows.filter((row) => row.fundingApr != null && !row.delisted);
  const rated = current.filter((row) => !row.stale);
  const stale = current.length - rated.length;
  const baseline = [...new Set(rated.filter(atBaseline).map(venueLabel))];
  if (rated.length < 2 && !baseline.length) return null;
  const aprs = rated.map((row) => row.fundingApr!);
  const weighted = rated.filter((row) => row.openInterestUsd != null && row.openInterestUsd > 0);
  const oi = weighted.reduce((sum, row) => sum + row.openInterestUsd!, 0);
  const oiWeighted = oi > 0 ? weighted.reduce((sum, row) => sum + row.fundingApr! * row.openInterestUsd!, 0) / oi : null;
  const venues = new Set(rated.map((row) => row.venue)).size;
  const low = Math.min(...aprs), high = Math.max(...aprs);
  const count = rated.length === venues ? `${venues} venues` : `${rated.length} contracts on ${venues} venues`;
  const range = rated.length >= 2 ? `${count}: ${percent(low, 1)} to ${percent(high, 1)}${oiWeighted == null ? "" : `, OI-weighted ${percent(oiWeighted, 1)}`}` : null;
  const rest = baseline.length ? `${listed(baseline)} ${baseline.length === 1 ? "sits" : "sit"} at the 0.01%/8h baseline` : null;
  const left = stale ? `${stale} stale ${stale === 1 ? "contract" : "contracts"} left out` : null;
  return { text: [range, rest, left].filter(Boolean).join("; "), contracts: rated.length, venues, low: rated.length >= 2 ? low : null, high: rated.length >= 2 ? high : null,
    oiWeighted: rated.length >= 2 ? oiWeighted : null, baseline, stale };
}
/** Percentage points between two fractions: 0.00003 reads 0.0030pp. */
const points = (n: number | null | undefined, digits = 4) => n == null ? MISSING_VALUE : `${(n * 100).toFixed(digits)}pp`;

export type PerpColumnId = "market" | "venue" | "symbol" | "markPrice" | "fundingRate" | "fundingRate8h" | "fundingApr" | "premium"
  | "openInterestUsd" | "oiChange24h" | "longShare" | "priceChange24h" | "observedAt" | "value";
const PERP_COLUMNS: Record<PerpColumnId, DataTableColumn> = {
  market: { id: "market", label: "Market", width: 14, align: "left" },
  venue: { id: "venue", label: "Venue", width: 11, align: "left" },
  symbol: { id: "symbol", label: "Contract", width: 14, align: "left" },
  markPrice: { id: "markPrice", label: "Mark", width: 16, align: "right" },
  fundingRate: { id: "fundingRate", label: "Funding %/int", width: 14, align: "right" },
  fundingRate8h: { id: "fundingRate8h", label: "Funding 8h %", width: 12, align: "right" },
  fundingApr: { id: "fundingApr", label: "APR %", width: 9, align: "right" },
  premium: { id: "premium", label: "Premium %", width: 9, align: "right" },
  openInterestUsd: { id: "openInterestUsd", label: "OI USD", width: 8, align: "right" },
  oiChange24h: { id: "oiChange24h", label: "OI 24h %", width: 8, align: "right" },
  longShare: { id: "longShare", label: "Long %", width: 6, align: "right" },
  priceChange24h: { id: "priceChange24h", label: "24h %", width: 7, align: "right" },
  observedAt: { id: "observedAt", label: "Observed UTC", clockLabel: "Observed", width: 12, align: "left" },
  value: { id: "value", label: "Value %", width: 10, align: "right" },
};
// Columns in reading order, then the order a narrow pane gives them up in.
export const BOARD_COLUMNS: PerpColumnId[] = ["market", "venue", "markPrice", "fundingRate", "premium", "openInterestUsd", "oiChange24h", "longShare", "fundingApr", "priceChange24h", "observedAt"];
// The venue goes last: the same market trades on several, and only the venue tells those rows apart. Venues are polled
// apart, so when each row was observed stays until only the venue is left to give up. The long share is what the board
// and the comparison are read for, so a 100-column pane keeps it beside the observation time: the annualised funding,
// which only restates the funding rate, goes first (the 24h OI change next on the board, the per-interval rate on
// Compare), and the premium before the long share.
const BOARD_DROPS: PerpColumnId[] = ["fundingApr", "priceChange24h", "oiChange24h", "premium", "longShare", "markPrice", "openInterestUsd", "observedAt", "venue"];
export const COMPARE_COLUMNS: PerpColumnId[] = ["venue", "symbol", "markPrice", "fundingRate", "fundingRate8h", "premium", "openInterestUsd", "oiChange24h", "longShare", "fundingApr", "observedAt"];
const COMPARE_DROPS: PerpColumnId[] = ["fundingApr", "oiChange24h", "fundingRate", "premium", "longShare", "markPrice", "openInterestUsd", "observedAt", "symbol"];
export const RANKING_COLUMNS: PerpColumnId[] = ["market", "venue", "value", "openInterestUsd"];

/** The columns that fit the pane, the least read going first; before the last of them goes, a long market name gives up its tail. */
function fitPerpColumns(ids: readonly PerpColumnId[], drops: readonly PerpColumnId[], width: number): DataTableColumn[] {
  const columns = ids.map((id) => PERP_COLUMNS[id]);
  let kept = columns;
  const fits = () => getTableWidth(kept) <= width;
  for (const [index, drop] of drops.entries()) {
    if (fits()) break;
    if (index === drops.length - 1) {
      kept = kept.map((column) => column.id === "market" ? { ...column, width: 10 } : column);
      if (fits()) break;
    }
    kept = kept.filter((column) => column.id !== drop);
  }
  return markHiddenTableColumns(columns, kept);
}
export const boardColumns = (width: number) => fitPerpColumns(BOARD_COLUMNS, BOARD_DROPS, width);
export const compareColumns = (width: number) => fitPerpColumns(COMPARE_COLUMNS, COMPARE_DROPS, width);
export const rankingColumns = (width: number) => fitPerpColumns(RANKING_COLUMNS, ["openInterestUsd", "venue"], width);
export const perpColumnLabel = (id: PerpColumnId) => PERP_COLUMNS[id].label;
/** A time column's name on the reader's clock (`Observed`, headed `Observed SGT`); undefined for any other column. */
export const perpColumnClock = (id: PerpColumnId) => PERP_COLUMNS[id].clockLabel;

const SIGNED: Partial<Record<PerpColumnId, number>> = { fundingRate8h: 4, fundingApr: 2, premium: 3, oiChange24h: 2, priceChange24h: 2 };
/** A board or comparison cell: the text the report prints, the number CSV exports, and the sign's tone. */
export function perpCellText(row: PerpBoardRow, id: PerpColumnId): string {
  if (id === "market") return marketLabel(row);
  if (id === "venue") return venueLabel(row);
  if (id === "symbol") return row.symbol;
  if (id === "markPrice") return perpMarkText(row.markPrice, row.quoteCurrency);
  if (id === "fundingRate") return fundingPerInterval(row);
  if (id === "openInterestUsd") return compact(row.openInterestUsd);
  // A row is dated by its oldest figure: a streamed mark can sit beside the open interest the last poll read.
  if (id === "observedAt") return observed(rowReadAt(row));
  if (id === "longShare") return share(row.longShortRatio?.longShare);
  const digits = SIGNED[id];
  return digits === undefined ? MISSING_VALUE : percent(row[id as keyof PerpBoardRow] as number | null, digits);
}
export function perpCell(row: PerpBoardRow, id: PerpColumnId, colors: Pick<ThemeColors, "marketUp" | "marketDown" | "text" | "textBright" | "textMuted" | "textDim">): DataTableCell {
  const text = perpCellText(row, id);
  if (id === "market") return { text, color: row.stale ? colors.textDim : colors.textBright };
  if (id === "venue" || id === "symbol") return { text, color: colors.textMuted };
  if (id === "observedAt") return { text, value: rowReadAt(row), color: row.stale ? colors.textMuted : colors.textDim };
  if (id === "markPrice") return { text, value: row.markPrice };
  if (id === "openInterestUsd") return { text, value: row.openInterestUsd };
  // A share, not a signed move: no tone, dimmed like a stale market when its bucket is old.
  if (id === "longShare") {
    const reading = row.longShortRatio;
    return { text, value: reading ? reading.longShare * 100 : null, color: !reading ? colors.textMuted : reading.stale ? colors.textDim : colors.text };
  }
  const value = id === "fundingRate" ? row.fundingRate : row[id as keyof PerpBoardRow] as number | null;
  return { text, value: value == null ? null : value * 100, color: value == null || value === 0 ? colors.textMuted : value > 0 ? colors.marketUp : colors.marketDown };
}

/** The five ranked lists, each with the figure it ranks by. */
export type RankingKey = Exclude<keyof PerpRankingsPayload, "status" | "asOf" | "access" | "locked" | "assetClass">;
export const RANKINGS: Array<{ key: RankingKey; label: string; header: string; field: "fundingRate8h" | "oiChange24h" | "premium" | "closedMarketPremium"; digits: number }> = [
  { key: "fundingPositive", label: "Highest Funding 8h", header: "Funding 8h %", field: "fundingRate8h", digits: 4 },
  { key: "fundingNegative", label: "Lowest Funding 8h", header: "Funding 8h %", field: "fundingRate8h", digits: 4 },
  { key: "oiSurges", label: "OI Surges 24h", header: "OI 24h %", field: "oiChange24h", digits: 2 },
  { key: "premiumDislocations", label: "Premium Dislocations", header: "Premium %", field: "premium", digits: 3 },
  { key: "closedMarketDislocations", label: "Closed-Market Dislocations", header: "Closed-market premium %", field: "closedMarketPremium", digits: 3 },
];
/** Rows per list: the preview's three, or the first ten of the full ranking. */
const RANKING_ROWS = 10;
export const rankingRows = (data: PerpRankingsPayload | null | undefined, key: RankingKey) => (data?.[key] ?? []).slice(0, RANKING_ROWS);

/**
 * Highest minus lowest 8h funding across the shown contracts, in percentage points. Each end is named by its
 * venue, with the contract symbol when that venue lists more than one.
 */
export function fundingSpread(rows: readonly PerpBoardRow[]) {
  const rated = rows.filter((row) => row.fundingRate8h != null);
  if (rated.length < 2) return null;
  const high = rated.reduce((best, row) => row.fundingRate8h! > best.fundingRate8h! ? row : best);
  const low = rated.reduce((best, row) => row.fundingRate8h! < best.fundingRate8h! ? row : best);
  const name = (row: PerpBoardRow) => rated.filter((other) => other.venue === row.venue).length > 1 ? `${venueLabel(row)} ${row.symbol}` : venueLabel(row);
  return { value: high.fundingRate8h! - low.fundingRate8h!, high, low, text: points(high.fundingRate8h! - low.fundingRate8h!), detail: `${name(high)} over ${name(low)}` };
}


/** The quality flag that says how open interest is counted, rather than what is wrong with it. */
export const PARITY_FLAG = "stablecoin-usd-parity-assumed";

/** A market's quality flag in plain words. */
export function qualityNotice(flag: string, coin: string): string {
  return flag === PARITY_FLAG
    ? tf("Open interest in USD counts {coin} at 1 USD.", { coin })
    : flag.replace(/[-_]/g, " ");
}

/** Series read in percent, whose changes are percentage points. */
export const inPoints = (metric: HistoryMetric) => metric === "funding" || metric === "premium" || metric === "long-short";
export function historyColumns(metric: HistoryMetric, currency: string, hasCandles = true): DataTableColumn[] {
  return [
    { id: "time", label: "Time (UTC)", clockLabel: "Time", width: 19, flexGrow: 1, align: "left" },
    { id: "value", label: metric === "funding" ? "Funding 8h %" : metric === "premium" ? "Oracle premium %" : metric === "oi" ? "OI USD" : metric === "long-short" ? "Long %" : `${hasCandles ? "Close" : "Mark"} ${currency}`, width: 17, align: "right" },
    { id: "change", label: inPoints(metric) ? "Change pp" : `Change ${metric === "oi" ? "USD" : currency}`, width: 17, align: "right" },
    ...(metric === "long-short" ? [{ id: "short", label: "Short %", width: 9, align: "right" as const }, { id: "ratio", label: "Ratio", width: 7, align: "right" as const }] : []),
    { id: "basis", label: "Observation basis", width: 25, align: "left" },
  ];
}
export const historyChange = (value: number | null | undefined, metric: HistoryMetric) => value == null ? MISSING_VALUE
  : inPoints(metric) ? `${signedFixed(value * 100, metric === "funding" ? 4 : metric === "long-short" ? 2 : 3)}pp` : historyValue(value, metric);
export function historyCaption(data: PerpHistoryPayload | null | undefined, metric: HistoryMetric) {
  if (metric === "long-short") {
    const points = data?.longShortRatio ?? [];
    return `${longShortDefinition(points.at(-1)?.definition)} net long${points.length && points.every((point) => point.derived) ? ", from ratio" : ""}`;
  }
  return metric === "funding" ? data?.funding.length ? "Paid funding / 8h" : "Observed funding / 8h"
    : metric === "price" && data?.candles.length ? "Hourly trade closes" : metric === "oi" ? "Collected open interest" : metric === "premium" ? "Collected oracle premium" : "Collected mark";
}

export function historyCell(row: HistoryRow, column: string, metric: HistoryMetric, colors?: Pick<ThemeColors, "marketUp" | "marketDown" | "text" | "textMuted" | "textDim" | "textBright">): DataTableCell {
  // The header names the reader's zone; each row only needs the day and the hour.
  if (column === "time") return { text: formatDayTime(row.time), value: row.time };
  if (column === "basis") return { text: row.basis, color: colors?.textDim };
  if (column === "short") return { text: share(row.shortShare, 2), value: row.shortShare == null ? null : row.shortShare * 100, color: colors?.text };
  if (column === "ratio") return { text: ratioText(row.ratio), value: row.ratio ?? null, color: colors?.text };
  const value = column === "change" ? row.change : row.value;
  return { text: column === "change" ? historyChange(value, metric) : historyValue(value, metric),
    value: value === null ? null : value * (inPoints(metric) ? 100 : 1),
    color: !colors ? undefined : column === "change" ? value == null || value === 0 ? colors.textMuted : value > 0 ? colors.marketUp : colors.marketDown : colors.textBright };
}
