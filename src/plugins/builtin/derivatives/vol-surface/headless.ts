import { formatDay, formatDaysInText } from "../../../../utils/day-format";
import { formatFixed, MISSING_VALUE, formatLevelPercent, signedFixed } from "../../../../utils/format";
import type { Quote } from "../../../../types/financials";
import type { HeadlessBundleSection, HeadlessPaneDefinition, HeadlessPaneFreshness, HeadlessPaneLoadArgs, HeadlessPaneRow } from "../../../../types/plugin";
import {
  expirationOptionSeconds, expiredExpiryText, findListedExpiry, isLiveOptionExpiry, OPTION_EXPIRATION_FORMAT, OPTION_EXPIRATION_PLACEHOLDER,
  optionExpiryVenue, readOptionExpiration, unlistedExpiryText,
} from "../../../../utils/option-expiry";
import { DATE_OPTION_EXAMPLES } from "../../../../utils/calendar-date";
import { IMPLIED_VOL_WORDS, skewHeader } from "../iv-history/format";
import { formatStrikeLabel } from "../../../../utils/options";
import { formatModelSpotPrice } from "../options/model-spot";
import { createSurfaceDependencies, loadVolatilitySurface } from "./client";
import { approximatePercent, loadSurfaceEvents, surfaceEventHistory, surfaceEventReadings, surfaceReadingLabel, type SurfaceEventReading,
  type SurfaceEvents } from "./events";
import { buildSurfaceGrid, TERM_SLOPE_MIN_GAP_DAYS, type SurfaceGridOptions, type SurfaceSettings, type SurfaceSnapshot } from "./model";
import { atCapturePrecision, formatCaptureTime, loadDatedSurface, storedSurfaceDate, storedSurfaceFreshness, type DatedSurfaceSnapshot } from "./stored";
import { listingFateEmpty, loadListingFate } from "../../../../tickers/listing-fate";
import { coinOptionsAlias, coinWithoutOptionsRefusal, fxVolatilityRefusal, listedCoinOptions } from "../../../../market-data/options-alternatives";
import { formatReaderTime } from "../../../../utils/utc-time";
import { dvolCurrency, dvolGap, dvolSeriesId, loadDvol, type DvolPayload } from "../../macro/volatility/dvol";
import { servedFromSavedCopy } from "../../../../data/saved-copies";
import { optionsClosedText, usOptionsReopen, type OptionsSessionInstrument } from "../../shared/volatility/live-session";
import { surfaceQuoteCoverage, uncleanSurfaceDetail, uncleanSurfaceTitle } from "./quote-coverage";
import { loadIvHistory, loadSurfaceDates } from "../iv-history/client";
import { logFailure } from "../../../../utils/log-failure";
import { CLOUD_QUOTE_DELAY_MINUTES } from "../../../../api-client/plan-rules";
import { surfaceFeedFreshness } from "./live";
import {
  blankGridExpiryNotes, expiryFeedFields, expiryStamp, expiryStampText, formatIv, formatPrice, formatVolPoints, HIDDEN_SLOPE_TEXT, HIDDEN_YIELD_TEXT, selectSurfaceExpiry, surfaceForwardRow, surfaceSkewRow,
  surfaceExpiryGaps, surfaceSettlementTime, surfaceSmileRows, surfaceSpotBasisLabel, surfaceTermAtmLabel, surfaceTermReportRows, surfaceThirtyDayAtm, TERM_SLOPE_MIN_DAYS,
  type SurfaceForwardRow, type SurfaceSkewRow,
} from "./tables";

type SurfaceAxis = NonNullable<SurfaceGridOptions["axis"]>;
const SURFACE_TABS = ["surface", "table", "smile", "term", "skew", "forwards"] as const;
type SurfaceTab = typeof SURFACE_TABS[number];

/** Column label for a surface coordinate: strike/spot or strike/forward ratio, delta bucket, or listed strike. */
export function surfaceCoordinateLabel(axis: SurfaceAxis, coordinate: number, index: number): string {
  return axis === "delta" ? ["10dP", "25dP", "ATM", "25dC", "10dC"][index] ?? String(coordinate)
    : axis === "strike" ? formatStrikeLabel(coordinate) : `${Math.round(coordinate * 100)}%`;
}

/** The Skew view's sign conventions and units, one line each. */
const SKEW_NOTES = [
  "RR is 25D call IV minus 25D put IV, BF the average 25D wing IV minus the IV at the forward, 90/110 the IV at 90% of the forward minus the IV at 110%; all in vol points.",
  `Slope is the change per year in the IV at the forward to the first listed expiry at least ${TERM_SLOPE_MIN_GAP_DAYS} days later, in vol points; left out under ${TERM_SLOPE_MIN_DAYS} days to expiry, where it annualises a few hours of noise.`,
];

/**
 * When and at what spot a stored close was taken, worded as the pane's footer
 * words it, and the settings it cannot honour: it was fitted once, on mid
 * quotes with recomputed IV.
 */
function storedNotes(snapshot: DatedSurfaceSnapshot, options: HeadlessPaneLoadArgs["options"]): string[] {
  const ignored = [options.ivSource !== "recomputed" && "--ivSource", options.priceSide !== "mid" && "--priceSide"].filter(Boolean);
  return [`Stored close, spot ${formatModelSpotPrice(snapshot.spot)}, captured ${formatCaptureTime(snapshot.stored!.capturedAt)} New York.`,
    ...ignored.length ? [`A stored close is fitted on mid quotes with recomputed IV; ${ignored.join(" and ")} do${ignored.length === 1 ? "es" : ""} not apply.`] : []];
}

const number = (value: unknown) => typeof value === "number" && Number.isFinite(value) ? value : null;
const iv = (value: unknown) => formatIv(number(value));
const price = (value: unknown) => formatPrice(number(value));
// Spot and forwards are prices of the underlying, written as OMON writes spot.
const level = (value: unknown) => { const at = number(value); return at == null ? MISSING_VALUE : formatModelSpotPrice(at); };
const points = (value: unknown) => formatVolPoints(number(value));
const days = (value: unknown) => typeof value === "number" ? value.toFixed(value < 10 ? 1 : 0) : MISSING_VALUE;

function surfaceSections(snapshot: SurfaceSnapshot, axis: SurfaceAxis, tenors: "listed" | "fixed"): {
  sections: HeadlessBundleSection[];
  blankGridNotes: ReturnType<typeof blankGridExpiryNotes>;
} {
  const grid = buildSurfaceGrid(snapshot, { axis, tenors });
  const blankGridNotes = blankGridExpiryNotes(snapshot, grid, axis);
  const offGrid = new Set(blankGridNotes.map((entry) => entry.expiration));
  return {
    blankGridNotes,
    sections: [
      // One row per tenor, one IV column per coordinate, as the pane's Table tab lays it out.
      { title: "Surface", columns: [
        { key: "tenor", header: "Expiry / tenor" },
        ...(grid.rows[0]?.cells.map((cell, index) => ({ key: String(index), header: surfaceCoordinateLabel(axis, cell.coordinate, index),
          format: (value: unknown) => typeof value === "number" ? `${formatFixed(value * 100, 1)}%` : MISSING_VALUE })) ?? []),
      ], rows: grid.rows.map((row) => ({ tenor: `${row.label}${row.extrapolated ? " E" : row.interpolated ? " I" : ""}`,
        ...Object.fromEntries(row.cells.map((cell, index) => [String(index), cell.volatility])) })) },
      { title: "Expiries", columns: [
        { key: "expiry", header: "Expiry", textFormat: expiryText },
        { key: "state", header: "State", textFormat: (value, row) => value === "ready" && offGrid.has((row as { expiration?: number }).expiration ?? -1) ? "ready (off-grid)" : String(value ?? MISSING_VALUE) },
        { key: "forward", header: "Forward", format: level },
        { key: "rate", header: "Rate", format: (value) => typeof value === "number" ? `${formatFixed(value * 100, 2)}%` : MISSING_VALUE }, { key: "fit", header: "Fit" }, { key: "asOf", header: "As of" },
      ], rows: snapshot.expiries.map((expiry) => ({ ...expiry, expiry: expiryStamp(expiry.expiration), fit: expiry.fit?.method ?? null })) },
    ],
  };
}

/** The selected expiry's clean quotes against its fitted smile. */
function smileSections(snapshot: SurfaceSnapshot, requested: number | null, session?: OptionsSessionInstrument): {
  sections: HeadlessBundleSection[]; errors: string[]; freshness?: HeadlessPaneFreshness;
} {
  const expiry = selectSurfaceExpiry(snapshot, requested);
  // An unlisted request is already an error naming the listed dates.
  if (!expiry) return { sections: [], errors: requested == null ? ["No expiry loaded"] : [] };
  // The quotes are one chain's, so its observation dates the report, as the pane's smile is dated.
  const freshness = surfaceFeedFreshness({ expiries: [expiry] }, CLOUD_QUOTE_DELAY_MINUTES, session) ?? undefined;
  if (!expiry.fit || expiry.points.length < 2) {
    return { sections: [], freshness, errors: [`${expiryStamp(expiry.expiration)}: no clean quoted smile`] };
  }
  return { errors: [], freshness, sections: [
    // The title names the expiry as --expiration and --section take it.
    { title: `Smile ${expiryStamp(expiry.expiration)}`, entries: [
      { key: "days", label: "Days to expiry", value: expiry.years * 365, formatted: days(expiry.years * 365) },
      { key: "forward", label: "Forward", value: expiry.forward, formatted: level(expiry.forward) },
      { key: "atm", label: "ATM IV (at spot)", value: expiry.atmIV, formatted: iv(expiry.atmIV) },
      { key: "fit", label: "Fit", value: expiry.fit.method, formatted: `${expiry.fit.method}, RMSE ${points(expiry.fit.residual)} vol pts` },
    ] },
    { title: "Clean quotes", columns: [
      { key: "strike", header: "Strike", format: (value) => typeof value === "number" ? formatStrikeLabel(value) : MISSING_VALUE },
      { key: "side", header: "Side" },
      { key: "moneyness", header: "Spot %", format: (value) => typeof value === "number" ? `${formatFixed(value * 100, 1)}%` : MISSING_VALUE },
      { key: "volatility", header: "Quote IV", format: iv }, { key: "fitted", header: "Fitted IV", format: iv },
      { key: "residual", header: "Residual pts", format: points }, { key: "mid", header: "Mid", format: price },
      { key: "openInterest", header: "OI" },
    ], rows: surfaceSmileRows(expiry) },
  ] };
}

function termSection(snapshot: SurfaceSnapshot, axis: SurfaceAxis, readings: readonly SurfaceEventReading[]): {
  section: HeadlessBundleSection;
  hasData: boolean;
} {
  // The first expiry past a scheduled release names it: the step in its IV is the release's.
  const marks = new Map(readings.flatMap((reading) => reading.after == null ? [] : [[reading.after, surfaceReadingLabel(reading, true)] as const]));
  const rows = surfaceTermReportRows(snapshot, axis).map((row) => ({ ...row, expiry: expiryStamp(row.expiration),
    ...(marks.size ? { event: marks.get(row.expiration) ?? "" } : {}) }));
  return {
    hasData: rows.length > 0,
    section: { title: "Term structure", columns: [
      { key: "expiry", header: "Expiry", textFormat: expiryText }, { key: "days", header: "Days", format: days },
      { key: "atm", header: surfaceTermAtmLabel(axis), format: iv }, { key: "put25", header: "25D put IV", format: iv }, { key: "call25", header: "25D call IV", format: iv },
      { key: "straddle", header: "Straddle", format: price }, { key: "sigma", header: "1-sigma", format: price },
      { key: "sigmaPercent", header: "1-sigma %", format: (value) => typeof value === "number" ? `${formatFixed(value, 2)}%` : MISSING_VALUE },
      ...(marks.size ? [{ key: "event", header: "Event", textFormat: eventText(readings) }] : []),
    ], rows },
  };
}

/** A release's name as the text writes it, day first ("FOMC 09 Dec"); JSON and CSV keep "FOMC 12-09". */
function eventText(readings: readonly SurfaceEventReading[]): (value: unknown) => string {
  const shown = new Map(readings.map((reading) => [surfaceReadingLabel(reading, true), surfaceReadingLabel(reading)]));
  return (value) => typeof value === "string" ? shown.get(value) ?? value : MISSING_VALUE;
}

/**
 * The next FOMC and CPI read off the expiries either side of them: the
 * forward vol between those expiries and the release days' approximate
 * implied absolute move, beside MDAY's average absolute move of the
 * underlying on each release's days. Releases between the same two expiries
 * are one row.
 */
function scheduledReleasesSection(readings: readonly SurfaceEventReading[]): HeadlessBundleSection {
  return { title: "Scheduled releases", columns: [
    { key: "event", header: "Event", textFormat: eventText(readings) }, { key: "between", header: "Between expiries", textFormat: (value) => typeof value === "string" ? formatDaysInText(value) : MISSING_VALUE },
    { key: "forwardVol", header: "Forward vol", format: iv },
    { key: "impliedMove", header: "Implied |move|", format: (value) => approximatePercent(typeof value === "number" ? value : null) },
    { key: "mdayMove", header: "MDAY avg |move|" }, { key: "mdayDays", header: "MDAY days" },
  ], rows: readings.map((reading) => ({ event: surfaceReadingLabel(reading, true),
    between: reading.after == null ? "none listed after it" : `${reading.before == null ? "now" : expiryStamp(reading.before)} to ${expiryStamp(reading.after)}`,
    forwardVol: reading.forwardVol, impliedMove: reading.impliedMove, mdayMove: surfaceEventHistory(reading.events),
    mdayDays: reading.events.map((event) => event.history?.count ?? 0).join("/") })) };
}

/** What the releases section reads, one line each. */
const EVENT_NOTES = [
  "Forward vol is the ATM IV between the expiries either side of a release (from now when none settles before it), from their total variances.",
  "Implied |move| is approximate (≈): that variance less an ordinary day's on the stretch's other calendar days, as a mean absolute move (sqrt(2/pi) sigma). The ordinary day's vol is the earlier expiry's ATM IV; with no expiry before the release, the forward vol past the later one. Releases between the same two expiries share one row and one move.",
  "MDAY avg |move| is the underlying's average absolute close-to-close move on each release's days over five years (fn MDAY), one figure per release.",
];

function skewSection(snapshot: SurfaceSnapshot): { section: HeadlessBundleSection; hasData: boolean } {
  const gap = (value: unknown, row: HeadlessPaneRow) => typeof value === "number" ? points(value) : (row as unknown as SurfaceSkewRow).gap ?? MISSING_VALUE;
  const rows = snapshot.expiries.map((expiry) => ({ ...surfaceSkewRow(expiry), ...expiryFeedFields(expiry), expiry: expiryStamp(expiry.expiration) }));
  return {
    hasData: rows.some((row) => row.put25 != null || row.call25 != null || row.riskReversal != null
      || row.butterfly != null || row.moneynessSkew != null || row.termSlope != null),
    section: { title: "Skew", columns: [
      { key: "expiry", header: "Expiry", textFormat: expiryText }, { key: "days", header: "Days", format: days },
      { key: "put25", header: "25D put IV", format: iv }, { key: "call25", header: "25D call IV", format: iv },
      // Each difference names its sign: the risk reversal is call minus put here and in VCA and HIVG's rr25d.
      { key: "riskReversal", header: skewHeader("RR", "call-put"), format: gap }, { key: "butterfly", header: skewHeader("BF", "wings-ATM"), format: gap },
      { key: "moneynessSkew", header: skewHeader("90/110", "90%-110%"), format: (value, row) => typeof value === "number" ? points(value)
        : (row as unknown as SurfaceSkewRow).moneynessGap ?? MISSING_VALUE },
      { key: "termSlope", header: "Slope pts/yr", format: (value, row) => typeof value === "number" ? points(value)
        : (row as unknown as SurfaceSkewRow).termSlopeHidden ? HIDDEN_SLOPE_TEXT : MISSING_VALUE },
    ], rows },
  };
}

/**
 * Deribit's DVOL beside the surface of a coin's options: the latest print,
 * the change on the day before's close, the year's range and the surface's
 * own 30-day IV at the forward, which DVOL is read against.
 */
function dvolSection(dvol: DvolPayload, snapshot: SurfaceSnapshot | null): HeadlessBundleSection {
  const rows = dvol.observations;
  const latest = dvol.latest ?? (rows.at(-1) ? { value: rows.at(-1)!.value, at: `${rows.at(-1)!.date}T00:00:00.000Z` } : null);
  const today = latest?.at.slice(0, 10);
  const previous = rows.findLast((row) => row.date < (today ?? ""))?.value ?? null;
  const yearAgo = today ? new Date(Date.parse(`${today}T00:00:00Z`) - 365 * 86_400_000).toISOString().slice(0, 10) : "";
  const year = rows.filter((row) => row.date > yearAgo).map((row) => row.value);
  const atm = snapshot ? surfaceThirtyDayAtm(snapshot) : null;
  const atmPoints = atm == null ? null : Number((atm * 100).toFixed(2));
  const change = latest && previous != null ? Number((latest.value - previous).toFixed(2)) : null;
  const signed = (value: number | null) => value == null ? MISSING_VALUE : signedFixed(value, 2);
  return { title: `DVOL · ${dvol.currency} · ${dvol.venue}`, entries: [
    { key: "dvol", label: "DVOL", value: latest?.value ?? null, formatted: latest ? `${latest.value.toFixed(2)} at ${formatReaderTime(latest.at)}` : MISSING_VALUE },
    { key: "dvolChange", label: "Change on the day", value: change, formatted: previous == null ? MISSING_VALUE : `${signed(change)} vol pts from ${previous.toFixed(2)}` },
    ...(year.length ? [{ key: "dvolRange", label: "1Y range", value: { low: Math.min(...year), high: Math.max(...year) },
      formatted: `${Math.min(...year).toFixed(2)} to ${Math.max(...year).toFixed(2)}` }] : []),
    { key: "atm30", label: "30D IV at the forward", value: atm, formatted: atmPoints == null ? MISSING_VALUE
      : `${atmPoints.toFixed(2)}, ${signed(dvolGap(latest?.value, atmPoints))} vs DVOL` },
    { key: "series", label: "Chart", value: `CAP:${dvolSeriesId(dvol.currency)}`, formatted: `gloom fn G CAP:${dvolSeriesId(dvol.currency)}` },
  ] };
}

/** An expiry stamp in a text report, day first as the pane writes it; an export keeps the stamp. */
function expiryText(value: unknown): string {
  return typeof value === "string" ? expiryStampText(value) : MISSING_VALUE;
}
function forwardsSection(snapshot: SurfaceSnapshot): { section: HeadlessBundleSection; hasData: boolean } {
  const percent = (value: unknown) => typeof value === "number" ? formatLevelPercent(value) : MISSING_VALUE;
  const rows = snapshot.expiries.map((expiry) => ({ ...surfaceForwardRow(expiry, snapshot), ...expiryFeedFields(expiry), expiry: expiryStamp(expiry.expiration) }));
  return {
    hasData: rows.some((row) => row.forward != null || row.vxPrice != null || row.dividendYield != null),
    section: { title: "Forwards", columns: [
      { key: "expiry", header: "Expiry", textFormat: expiryText }, { key: "forward", header: "Forward", format: level },
      { key: "basis", header: "Basis", format: (value) => typeof value === "number" ? `${value > 0 ? "+" : ""}${formatPrice(value)}` : MISSING_VALUE },
      snapshot.symbol === "^VIX" ? { key: "vxPrice", header: "VX (pts)", format: (value) => typeof value === "number" ? formatFixed(value, 4) : MISSING_VALUE }
        : { key: "dividendYield", header: "Div yield", format: (value, row) => typeof value === "number" ? percent(value)
        : (row as unknown as SurfaceForwardRow).dividendYieldHidden ? HIDDEN_YIELD_TEXT : MISSING_VALUE }, { key: "rate", header: "Rate", format: percent },
      { key: "pairs", header: "Pairs" }, { key: "asOf", header: "As of", format: (value) => typeof value === "string" ? value.slice(0, 10) : MISSING_VALUE, textFormat: (value) => typeof value === "string" ? formatDay(value) : MISSING_VALUE },
    ], rows },
  };
}

export const volSurfaceHeadless: HeadlessPaneDefinition<"bundle"> = {
  shape: "bundle", argument: { kind: "ticker", description: "Underlying ticker" },
  usListingsOnly: "Options data",
  symbolAlias: coinOptionsAlias("OVDV"),
  refuseSymbol: (key) => coinWithoutOptionsRefusal("OVDV")(key) ?? fxVolatilityRefusal("OVDV")(key),
  discovery: { suggestFor: IMPLIED_VOL_WORDS },
  describe: (args) => `OVDV ${args.symbols[0] ?? ""}`,
  options: [
    { key: "tab", type: "enum", values: SURFACE_TABS.map((value) => value === "surface" ? { value, label: "3D surface" } : { value }),
      defaultValue: "surface", description: "Initial view; the report prints that view's figures", pluginState: { pluginId: "ticker-research", key: "activeTabId" } },
    { key: "ivSource", type: "enum", values: [{ value: "recomputed" }, { value: "provider" }], defaultValue: "recomputed", description: "Quote-derived IV or provider comparison" },
    { key: "priceSide", type: "enum", values: [{ value: "mid" }, { value: "bid" }, { value: "ask" }], defaultValue: "mid", description: "Quote side used by the IV solver" },
    { key: "axis", type: "enum", values: ["spot", "forward", "delta", "strike"].map((value) => ({ value })), defaultValue: "spot", description: "Surface coordinates" },
    { key: "tenors", type: "enum", values: [{ value: "listed" }, { value: "fixed" }], defaultValue: "listed", description: "Listed or interpolated tenors" },
    { key: "limit", type: "integer", minimum: 1, maximum: 100, defaultValue: 18, description: "Representative expiry request limit; selected expiry may add one", pluginState: { pluginId: "ticker-research", key: "expiryLimit" } },
    { key: "expiration", aliases: ["expiry"], type: "string", placeholder: OPTION_EXPIRATION_PLACEHOLDER, example: "--expiration 2027-01-15 --tab smile",
      description: `Selected expiry, as ${OPTION_EXPIRATION_FORMAT}; the first at least four weeks out when omitted`,
      settingKey: "expiration", normalize: (value) => expirationOptionSeconds(value) },
    { key: "date", type: "string", placeholder: "date", example: "--date 2026-10-09 --tab skew",
      description: `Stored close surface of that session, as ${DATE_OPTION_EXAMPLES}, instead of the live chain; a date with no capture lists the stored dates`,
      pluginState: { pluginId: "ticker-research", key: "historyDate" }, normalize: (value) => storedSurfaceDate(value) },
  ],
  async load(args, ctx) {
    const symbol = args.symbols[0]!;
    const requested = readOptionExpiration(args.options.expiration);
    // A coin's options (BTC-USD, ETH-USD) come with Deribit's volatility index, read beside the surface.
    const coin = dvolCurrency(symbol);
    const dvolLoad = coin && !args.options.date ? loadDvol(coin, { signal: ctx.signal }, ctx.apiClient).catch((error: unknown) =>
      error instanceof Error ? error : new Error(String(error))) : null;
    const date = typeof args.options.date === "string" && args.options.date ? storedSurfaceDate(args.options.date) : null;
    let snapshot: DatedSurfaceSnapshot;
    let quote: Quote | null = null;
    let instrument: { symbol: string; exchange?: string } = { symbol };
    const tab = (SURFACE_TABS as readonly string[]).includes(String(args.options.tab)) ? args.options.tab as SurfaceTab : "surface";
    // The term structure is read around the next FOMC and CPI: their dates decide which expiries load.
    let events: SurfaceEvents | null = null;
    // Close surfaces are captured for US listings only, so a coin's date has nothing to show yet.
    if (date && listedCoinOptions(symbol)) {
      throw new Error(`Stored surfaces are not kept for coins yet, so ${symbol} has none for ${date}. The live surface: gloom fn OVDV ${symbol}`);
    }
    if (date) {
      // A stored close needs no current price: it carries the spot it was fitted at.
      snapshot = await loadDatedSurface(symbol, date, { signal: ctx.signal, api: ctx.apiClient });
      // An expiry the capture does not have is named against the ones it has, as the live chain names its own.
      if (requested != null && findListedExpiry(requested, snapshot.catalogue) == null) {
        snapshot = { ...snapshot, failures: [...snapshot.failures, { expiration: requested, message: unlistedExpiryText(requested, snapshot.catalogue) }] };
      }
    } else {
      const resolved = await ctx.resolveInstrument?.(symbol) ?? { symbol };
      instrument = resolved;
      const eventsLoad = tab === "term" && !coin ? loadSurfaceEvents({ symbol: resolved.symbol, exchange: resolved.exchange ?? "" },
        { apiClient: ctx.apiClient, marketData: ctx.marketData, signal: ctx.signal })
        .catch(logFailure("vol-surface.headless", "Load the scheduled releases for the term structure failed", null)) : null;
      quote = await ctx.marketData.getQuote(symbol, resolved.exchange);
      events = await eventsLoad;
      if (!(quote.price > 0) || !Number.isFinite(quote.price) || quote.stale) {
        // A listing that stopped trading has no current price: what became of it is why (TWTR).
        const fate = await loadListingFate(resolved, ctx.marketData, { quote });
        return { sections: [], complete: false, unavailableSymbols: [symbol],
          ...listingFateEmpty(fate, ["A current underlying price is required"]) };
      }
      // At a stored close's precision, so the live report and a --date one export the same digits. A chain
      // from a closed session is priced at that session's close, as OMON prices it.
      snapshot = atCapturePrecision(await loadVolatilitySurface({ instrument, spot: quote.price, spotAsOf: quote.lastUpdated, quote,
        settings: { ivSource: args.options.ivSource as SurfaceSettings["ivSource"], priceSide: args.options.priceSide as SurfaceSettings["priceSide"] },
        limit: Number(args.options.limit), signal: ctx.signal,
        requiredExpiries: requested == null ? [] : [requested], eventDates: events?.events.map((event) => event.date) ?? [],
      }, createSurfaceDependencies(ctx.marketData, ctx.apiClient)));
      // An expired --expiration names the flag that asks for the nearest live one.
      const now = Date.now();
      const expiryVenue = optionExpiryVenue(instrument.symbol, instrument.exchange);
      if (requested != null && !isLiveOptionExpiry(requested, now, expiryVenue)) {
        const message = expiredExpiryText(requested, snapshot.catalogue, now, { exchange: expiryVenue, flag: "expiration" });
        snapshot = { ...snapshot, failures: snapshot.failures.map((failure) => failure.expiration === requested ? { ...failure, message } : failure) };
      }
    }
    let available = snapshot.expiries.some((expiry) => expiry.fit);
    const sessionInstrument = { ...instrument, instrumentType: quote?.instrumentType };
    const session = coin ? undefined : sessionInstrument;
    const coverage = !date && !coin && !available && snapshot.expiries.length > 0 ? surfaceQuoteCoverage(snapshot) : null;
    const unclean = coverage?.expiries ? `${uncleanSurfaceTitle(coverage)}. ${uncleanSurfaceDetail(coverage)}` : null;
    const reopen = !date && !coin && !available && snapshot.catalogue.length > 0 ? usOptionsReopen(Date.now(), sessionInstrument) : null;
    // When live or last-session quotes fail cleaning (e.g. outside regular US options hours), fall back to the
    // latest stored close surface, dated as such, matching the interactive pane.
    let fallbackNote: string | null = null;
    let lastIv30: { value: number; date: string } | null = null;
    let storedClose: string | null | undefined;
    if (!date && !coin && !available && snapshot.catalogue.length > 0) {
      storedClose = await Promise.resolve()
        .then(() => loadSurfaceDates(instrument.symbol, { signal: ctx.signal }, ctx.apiClient))
        .then((payload) => payload.dates?.[0] ?? null,
          logFailure("vol-surface.headless", "Read the stored close dates for surface fallback failed", undefined));
      ctx.signal.throwIfAborted();
      if (storedClose) {
        try {
          let storedSnapshot = await loadDatedSurface(symbol, storedClose, { signal: ctx.signal, api: ctx.apiClient });
          if (requested != null && findListedExpiry(requested, storedSnapshot.catalogue) == null) {
            storedSnapshot = { ...storedSnapshot, failures: [...storedSnapshot.failures, { expiration: requested, message: unlistedExpiryText(requested, storedSnapshot.catalogue) }] };
          }
          if (storedSnapshot.expiries.some((expiry) => expiry.fit)) {
            snapshot = storedSnapshot;
            available = true;
            fallbackNote = [
              unclean,
              reopen ? optionsClosedText(reopen) : null,
              `Showing the ${storedClose} stored close surface.`,
            ].filter(Boolean).join(" ");
          }
        } catch (error) {
          ctx.signal.throwIfAborted();
          logFailure("vol-surface.headless", "Load stored close fallback surface failed", null)(error);
        }
      }
      if (!available && reopen) {
        lastIv30 = await Promise.resolve()
          .then(() => loadIvHistory(instrument.symbol, { signal: ctx.signal, days: 30 }, ctx.apiClient))
          .then((payload) => payload.stats?.iv30 ?? null,
            logFailure("vol-surface.headless", "Read the last close's IV30 for a closed session failed", null));
        ctx.signal.throwIfAborted();
      }
    }
    const gaps = available ? surfaceExpiryGaps(snapshot.expiries, snapshot.requested) : null;
    // An expiry that failed as the whole surface did (no connection) is not listed again under its own date.
    const surfaceWide = new Set(snapshot.failures.filter((failure) => failure.expiration == null).map((failure) => failure.message));
    const loadErrors = snapshot.failures.filter((failure) => failure.expiration == null || !surfaceWide.has(failure.message))
      // An error names the expiry as --expiration takes it, as its message names the listed ones.
      .map((failure) => failure.expiration == null ? failure.message : `${expiryStamp(failure.expiration)}: ${failure.message}`);
    // A symbol with no option chain at all says what became of it when something did (FB is a fund now,
    // Meta trades as META) in place of the chain's own error; a chain without clean quotes is the symbol's own.
    const fate = !snapshot.stored && !available && snapshot.catalogue.length === 0
      ? listingFateEmpty(await loadListingFate(instrument, ctx.marketData, { quote }), loadErrors) : null;
    // The spot a chain from a closed session was priced at, and its session.
    const spotBasis = available ? surfaceSpotBasisLabel(snapshot) : null;
    const stored = snapshot.stored ?? null;
    const axis = args.options.axis as SurfaceAxis;
    const readings = events ? surfaceEventReadings(snapshot.expiries, snapshot.catalogue, events.events) : [];
    const expiryWarnings = snapshot.expiries.flatMap((expiry) => expiry.warnings.map((warning) =>
      ({ expiry: expiryStamp(expiry.expiration), warning })));
    const perExpiry = new Set(expiryWarnings.map((row) => row.warning));
    // Calendar arbitrage compares expiries, so it belongs to the whole surface.
    const warnings = [...expiryWarnings, ...snapshot.warnings.filter((warning) => !perExpiry.has(warning))
      .map((warning) => ({ expiry: "All", warning }))];
    const smile = tab === "smile" ? smileSections(snapshot, requested, session) : null;
    const termView = tab === "term" ? termSection(snapshot, axis, readings) : null;
    const skewView = tab === "skew" ? skewSection(snapshot) : null;
    const forwardsView = tab === "forwards" ? forwardsSection(snapshot) : null;
    const surfaceView = tab === "surface" || tab === "table" ? surfaceSections(snapshot, axis, args.options.tenors as "listed" | "fixed") : null;
    // The report prints the view it was asked for, as the pane opens on it.
    const view: HeadlessBundleSection[] = tab === "smile" ? smile!.sections
      : tab === "term" ? [termView!.section, ...readings.length ? [scheduledReleasesSection(readings)] : []]
      : tab === "skew" ? [skewView!.section] : tab === "forwards" ? [forwardsView!.section]
      : surfaceView!.sections;
    const allWarnings = [
      ...warnings,
      ...(surfaceView?.blankGridNotes.map(({ expiry, warning }) => ({ expiry, warning })) ?? []),
    ];
    const dvolRead = dvolLoad ? await dvolLoad : null;
    const dvol = dvolRead instanceof Error ? dvolRead : dvolRead?.payload ?? null;
    const hasDvol = Boolean(dvol && !(dvol instanceof Error));
    const viewUsable =
      tab === "smile" ? (smile?.sections.length ?? 0) > 0
      : tab === "term" ? (termView?.hasData ?? false) || hasDvol
      : tab === "skew" ? (skewView?.hasData ?? false) || available || hasDvol
      : tab === "forwards" ? (forwardsView?.hasData ?? false) || hasDvol
      : available || hasDvol;
    const failed = !viewUsable;
    // Chains and DVOL kept from an earlier load end the report with when the oldest was saved.
    const savedAts = [snapshot.stored ? undefined : snapshot.savedAt, dvolRead instanceof Error ? undefined : dvolRead?.savedAt]
      .filter((at): at is number => at != null);
    const savedCopy = <T>(value: T) => savedAts.length ? servedFromSavedCopy(value, Math.min(...savedAts)) : value;
    const settles = surfaceSettlementTime(snapshot);
    const liveFeed = snapshot.stored ? null : surfaceFeedFreshness(snapshot, CLOUD_QUOTE_DELAY_MINUTES, session);
    const closedNotice = !available && reopen ? [unclean, storedClose === null ? `No stored close for ${symbol}.` : null, optionsClosedText(reopen)]
      .filter(Boolean).join(" ") : !available ? unclean : null;
    return {
      sections: [
        ...(dvol && !(dvol instanceof Error) ? [dvolSection(dvol, available ? snapshot : null)] : []),
        ...view,
        // The pane lists these (arbitrage, SVI fallback) beside the surface; here each names its expiry.
        ...(allWarnings.length ? [{ title: "Warnings", columns: [{ key: "expiry", header: "Expiry", textFormat: expiryText }, { key: "warning", header: "Warning" }],
          rows: allWarnings }] : []),
      ],
      complete: viewUsable && available && snapshot.failures.length === 0 && snapshot.expiries.every((expiry) => expiry.state === "ready"),
      ...(failed ? { failed: true } : {}),
      unavailableSymbols: viewUsable ? [] : [symbol],
      // A surface with some expiries fitted is partial, and says which are not and why, as its capture does.
      ...(gaps ? { incompleteDetail: gaps } : {}),
      errors: [...fate?.errors ?? loadErrors, ...smile?.errors ?? [], ...dvol instanceof Error ? [`DVOL: ${dvol.message}`] : []],
      ...(fate?.empty ? { empty: fate.empty } : {}),
      ...(stored || spotBasis || tab === "skew" || settles || dvol || closedNotice || fallbackNote || events ? { notes: [
        ...fallbackNote ? [fallbackNote] : [],
        ...closedNotice ? [`${closedNotice}${lastIv30
          ? ` IV30 at the ${lastIv30.date} close: ${formatIv(lastIv30.value)}.` : ""}${storedClose
          ? ` The ${storedClose} close surface: gloom fn OVDV ${symbol} --date ${storedClose}.` : ""}`] : [],
        ...stored ? storedNotes(snapshot, args.options) : spotBasis ? [`Spot ${formatModelSpotPrice(snapshot.spot)}, ${spotBasis}.`] : [],
        ...settles ? [`Expiries settle at ${settles}; days and IV run to that time.`] : [],
        ...dvol && !(dvol instanceof Error) ? [`DVOL is ${dvol.venue}'s 30-day implied volatility index for ${dvol.currency}, in vol points; `
          + "it weights every strike, so it sits above the IV at the forward when the wings are bid."] : [],
        ...tab === "skew" ? SKEW_NOTES : [], ...readings.length ? EVENT_NOTES : [], ...events?.notes ?? []] } : {}),
      // A stored close is dated by its session, whichever view prints it.
      // A live surface is dated by its oldest loaded expiry, as the pane dates it on every view but the smile.
      ...(stored ? { freshness: storedSurfaceFreshness(stored.sessionDate) }
        : smile ? smile.freshness ? { freshness: smile.freshness } : {}
          : liveFeed ? { freshness: liveFeed } : {}),
      metadata: savedCopy({ ...snapshot, ...quote ? { underlyingQuote: quote } : {}, unit: "decimal annualized IV", methodology: "docs/research-data.md#shared-volatility-calculations",
        ...dvol && !(dvol instanceof Error) ? { dvol: { currency: dvol.currency, venue: dvol.venue, latest: dvol.latest, unit: "vol points",
          series: `CAP:${dvolSeriesId(dvol.currency)}` } } : {} }),
    };
  },
};
