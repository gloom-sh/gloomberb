/**
 * What importing a broker's positions export into a manual portfolio does, worked out before anything
 * is saved, so the CLI and the app can show it first: each position the file holds with the listing its symbol resolved to, what is skipped and why, and in replace mode the holdings that go.
 */
import type { AppConfig } from "../../types/config";
import type { Portfolio, PositionCostFx, TickerRecord } from "../../types/ticker";
import { resolveCurrencyUnit } from "../../utils/currency-units";
import {
  canonicalExchange,
  exchangeCodeVenues,
  isKnownExchangeCode,
  isUsEquityExchange,
  parsePublicTickerKey,
  publicTickerKey,
  typedExchangeCode,
  usShareClassSpellings,
} from "../../utils/exchanges";
import { getListingSymbol, hongKongWorkingCode, listingSuffixCandidate, listingSuffixVenue } from "../../sources/listing-symbols";
import { compatibleVenues, portfolioVenue } from "../../utils/portfolio-venue";
import { portfolioExchange } from "../display-ticker";
import { getManualPortfolioPositionPrefill, lotCostCurrency, lotCostFx, manualPortfolioLots } from "../manual-lots";
import {
  adoptFirstPositionCurrency,
  clearPortfolioTargetWeights,
  hasOpenPortfolioPositions,
  removeTickerFromPortfolio,
  resolveManualPositionCurrency,
  setManualPortfolioPosition,
  type SetManualPortfolioPositionInput,
} from "../mutations";
import {
  conflictingIbkrScopePair,
  IBKR_SCOPE_CONFLICT,
  IbkrScopeIndex,
  IbkrScopeWorkBudget,
  IbkrScopeWorkLimitError,
  type IbkrRowScope,
  type IbkrScopeEvidence,
} from "./ibkr-scope";
import { brokerVenueCodes, conflictingIbkrVenues, IBKR_VENUE_CONFLICT, specificIbkrVenue } from "./listing";
import {
  isUsBrokerLayout,
  normalizedIbkrFileSymbols,
  readIsin,
  type FilePosition,
  type IbkrZeroSummary,
  type PositionsFile,
  type PositionsLayoutId,
  type SkipKind,
  type SkippedFileRow,
} from "./parse";

/**
 * What a position answers to when a listing is named for it (`--listing <key>=<listing>`), upper case,
 * most specific first: its own key, its ISIN, its symbol, its ticker.
 */
function positionListingKeys(position: FilePosition): string[] {
  return [position.lookupSymbol, position.isin, position.symbol, position.ticker]
    .filter((key): key is string => !!key).map((key) => key.toUpperCase());
}

/** The keys of `listings` that name none of the file's positions, as given: a typo there would otherwise do nothing. */
export function unmatchedListingKeys(positions: readonly FilePosition[], keys: Iterable<string>): string[] {
  const known = new Set(positions.flatMap(positionListingKeys));
  return [...keys].filter((key) => !known.has(key.toUpperCase()));
}

/** Where each --listing goes, before anything is looked up. */
export interface ListingTargets {
  /** The listing for each position a key names alone, by the position's own key. */
  picked: Map<string, string>;
  /**
   * Keys several positions answer to (a bare ISIN the file holds on two listings), by key: each is for
   * the one of them still waiting for a choice once the ISINs are searched, never for one that resolved on its own.
   */
  shared: Map<string, { listing: string; positions: FilePosition[] }>;
}

export function listingTargets(positions: readonly FilePosition[], listings: ReadonlyMap<string, string>): ListingTargets {
  const wanted = new Map([...listings].map(([key, listing]) => [key.toUpperCase(), listing]));
  const holders = new Map<string, FilePosition[]>();
  for (const position of positions) {
    for (const key of new Set(positionListingKeys(position))) {
      const list = holders.get(key);
      if (list) list.push(position);
      else holders.set(key, [position]);
    }
  }
  const picked = new Map<string, string>();
  for (const position of positions) {
    const key = positionListingKeys(position).find((candidate) => wanted.has(candidate) && holders.get(candidate)!.length === 1);
    if (key) picked.set(position.lookupSymbol, wanted.get(key)!);
  }
  const shared = new Map<string, { listing: string; positions: FilePosition[] }>();
  for (const [key, listing] of wanted) {
    const named = holders.get(key) ?? [];
    if (named.length > 1) shared.set(key, { listing, positions: named });
  }
  return { picked, shared };
}

/** A --listing several positions answer to with no one of them waiting for it: refused, naming each one's own key. */
export interface ListingConflict {
  key: string;
  listing: string;
  /** The own keys of the positions it could mean: those waiting for a choice when several are, else all it names. */
  keys: string[];
  /** Whether several of them are waiting for a choice (else none is). */
  waiting: boolean;
}

/** Merge keeps the holdings the file does not list; replace removes them. */
export type PositionsImportMode = "merge" | "replace";

/** A listing a position could be, as a choice offers it: Euronext Amsterdam · EUR. */
export interface ListingOption {
  ticker: TickerRecord;
  detail: string;
}

/** A file symbol's listing, the listings to choose from (an ISIN that trades in several places), or why it has none. */
export type ImportSymbolResolution =
  | { ticker: TickerRecord; notes?: readonly string[] }
  | { error: string }
  | { choices: readonly ListingOption[]; reason: string };

/** A position whose listing is the importer's to choose, as it stands. */
export interface PositionsImportChoice {
  /** The position's lookup key (`FilePosition.lookupSymbol`), which its pick is kept under. */
  key: string;
  /** How the file names it: its ISIN or symbol, or its own key where the file holds it on several listings (IE00B4L5Y983@EUR). */
  label: string;
  description: string | null;
  shares: number;
  line: number;
  reason: string;
  options: readonly ListingOption[];
  /** The listing chosen; null when it is skipped; undefined while none is chosen. */
  picked: TickerRecord | null | undefined;
}

export interface PositionsImportRow {
  /** The file's symbols that became this listing (BRK.B and BRK-B are one). */
  symbols: string[];
  /** The listing as resolved, before the import changes it. */
  ticker: TickerRecord;
  /** Signed: a negative count is a short. */
  shares: number;
  /** Per share in `currency`; null when neither the file nor the holding gives one. */
  avgCost: number | null;
  currency: string;
  dateAcquired: string | null;
  /** What the portfolio held of the listing before: its shares, 0 for a listing without a position, null when not held. */
  heldShares: number | null;
  /** The holding's lots before, which the import makes one position; 0 when not held. */
  heldLots: number;
  /** The holding's cost per share before, when it had one. */
  heldAvgCost: number | null;
  heldDate: string | null;
  /** An unchanged snapshot needs no write, even when it represents several lots. */
  unchanged: boolean;
  /** Purchase FX for the resulting position. Untouched lots retain their individual terms. */
  costFx: PositionCostFx | null;
  costFxAction: "keep" | "blend" | "reset" | null;
  /** The file gives no cost, so the holding's own is kept. */
  keptCost: boolean;
  /** What resolving the symbol said, such as the venue a bare symbol went to. */
  notes: string[];
  lines: number[];
}

export interface PositionsImportPlan {
  /** A file-wide error discovered during lookup prevents any import. */
  error?: string;
  layout: PositionsLayoutId;
  mode: PositionsImportMode;
  rows: PositionsImportRow[];
  skipped: SkippedFileRow[];
  /** Replace: the holdings the file does not list, removed with their targets. */
  removed: TickerRecord[];
  /** Replace: holdings the file names on a row it skipped, which stay as they are. */
  kept: TickerRecord[];
  /** Rows of stocks and funds that could not be imported: while there are any, a replace is refused. */
  replaceBlockers: SkippedFileRow[];
  /** Positions whose listing is the importer's to choose, chosen or not: one not chosen is skipped. */
  choices: PositionsImportChoice[];
  /**
   * What each holding and listing the plan was built on held in the portfolio, by ticker key (see
   * `holdingState`): applying refuses a plan whose holdings moved since (`stalePositionsImportHoldings`).
   */
  reviewed: ReadonlyMap<string, string>;
}

/** Thrown before anything is written when holdings the plan touches changed after it was built. */
export class StalePositionsImportError extends Error {
  /** The tickers that changed, as a short list: AAPL, MSFT and 3 more. */
  readonly named: string;

  constructor(readonly tickers: readonly string[]) {
    const named = namedList(tickers);
    super(`Holdings changed since the preview (${named}). Nothing was imported: run the import again.`);
    this.name = "StalePositionsImportError";
    this.named = named;
  }
}

/** A few names and how many more: AAPL, MSFT and 3 more. */
function namedList(names: readonly string[]): string {
  return names.length > 6 ? `${names.slice(0, 5).join(", ")} and ${names.length - 5} more` : names.join(", ");
}

/**
 * Rows a replace can leave behind: what the file holds that a portfolio does not (cash, options,
 * bonds, pending activity, a plan fund with no ticker) and positions it holds none of.
 */
const REPLACE_SAFE_SKIPS: ReadonlySet<SkipKind> = new Set(["cash", "pending", "option", "bond", "noTicker", "zero", "netZero"]);

/**
 * The spellings a symbol could match a holding by: BRK.B, BRK/B, BRK B and BRK-B are one, and a
 * listing suffix (ASML.AS) or venue (ASML:AMS) may be left off.
 */
function symbolKeys(symbol: string): string[] {
  const bare = symbol.trim().toUpperCase().split(":")[0] ?? "";
  const squash = (text: string) => text.replace(/[^A-Z0-9]/g, "");
  const keys = new Set([squash(bare)]);
  const root = bare.search(/[.\s/-]/);
  if (root > 0) keys.add(squash(bare.slice(0, root)));
  keys.delete("");
  return [...keys];
}

/** A cost the holding had, read again from a file: the same unless it moved past rounding. */
export function sameCost(left: number, right: number): boolean {
  return Math.abs(left - right) <= 1e-9 * Math.max(1, Math.abs(left), Math.abs(right));
}

/** One listing from several of the file's symbols: as the file's own rows of one symbol are added up. */
function combine(positions: readonly FilePosition[]): FilePosition | { kind: SkipKind; reason: string } {
  if (positions.length === 1) return positions[0]!;
  const currencies = new Set(positions.map((position) => position.currency ?? ""));
  if (currencies.size > 1) {
    return { kind: "currencies", reason: `the same listing in different currencies (${[...currencies].map((code) => code || "none").join(", ")})` };
  }
  const shares = Number(positions.reduce((sum, position) => sum + position.shares, 0).toPrecision(15));
  if (shares === 0) return { kind: "netZero", reason: "rows net to zero shares" };
  const held = positions.reduce((sum, position) => sum + Math.abs(position.shares), 0);
  const avgCost = positions.every((position) => position.avgCost !== null)
    ? Number((positions.reduce((sum, position) => sum + position.avgCost! * Math.abs(position.shares), 0) / held).toPrecision(15))
    : null;
  const dates = positions.map((position) => position.dateAcquired).filter((date): date is string => !!date).sort();
  return {
    ...positions[0]!,
    description: positions.find((position) => position.description)?.description ?? null,
    shares,
    avgCost,
    currency: positions[0]!.currency,
    dateAcquired: dates[0] ?? null,
    lines: positions.flatMap((position) => position.lines).sort((left, right) => left - right),
  };
}

/**
 * What a listing holds in one portfolio, comparable by value: its membership and its lots there, or null
 * when it has neither. Anything else on the ticker (other portfolios, watchlists) is not the import's.
 */
function holdingState(ticker: TickerRecord | null | undefined, portfolioId: string): string | null {
  if (!ticker) return null;
  const member = ticker.metadata.portfolios.includes(portfolioId);
  const lots = ticker.metadata.positions.filter((position) => position.portfolio === portfolioId);
  if (!member && lots.length === 0) return null;
  // Lot fields are plain values; sorted so two copies of one lot read alike whatever their key order.
  return JSON.stringify({
    member,
    lots: lots.map((position) => Object.entries(position).filter(([, value]) => value !== undefined)
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))),
  });
}

function heldShares(ticker: TickerRecord | undefined, portfolioId: string): number | null {
  if (!ticker?.metadata.portfolios.includes(portfolioId)) return null;
  return ticker.metadata.positions
    .filter((position) => position.portfolio === portfolioId)
    .reduce((sum, position) => sum + (position.side === "short" && position.shares > 0 ? -position.shares : position.shares), 0);
}

const zeroSummaryResolutionsByMap = new WeakMap<
  ReadonlyMap<string, ImportSymbolResolution>,
  ReadonlyMap<string, readonly TickerRecord[]>
>();
const savedTickersByMap = new WeakMap<
  ReadonlyMap<string, ImportSymbolResolution>,
  readonly TickerRecord[]
>();

/** Associates read-only zero-summary listing resolutions with a lookup's `resolutions` map without polluting its keys. */
export function attachZeroSummaryResolutions(
  resolutions: ReadonlyMap<string, ImportSymbolResolution>,
  zeroResolutions: ReadonlyMap<string, readonly TickerRecord[]>,
): void {
  zeroSummaryResolutionsByMap.set(resolutions, zeroResolutions);
}

/** Associates a pre-lookup snapshot of saved tickers across all portfolios with a lookup's `resolutions` map. */
export function attachSavedTickers(
  resolutions: ReadonlyMap<string, ImportSymbolResolution>,
  savedTickers: readonly TickerRecord[],
): void {
  savedTickersByMap.set(resolutions, savedTickers);
}

interface IbkrPlanEvidence {
  groupKey: string | null;
  scope: IbkrRowScope;
  isZero: boolean;
  fileVenues: readonly string[];
  specificVenue: string | null;
  fileIsin: string | null;
  fileConid: string | null;
  fileCurrency: string | null;
  fileSymbols: ReadonlySet<string>;
  /** Saved/resolved ticker ISIN used only for positive fallback matching, never as a file-level veto. */
  resolvedIsin: string | null;
  resolvedTickers: readonly TickerRecord[];
}

function setsIntersect(left: ReadonlySet<string>, right: ReadonlySet<string>): boolean {
  for (const value of left) if (right.has(value)) return true;
  return false;
}

function sharedQuoteFallbackVenues(aVenues: readonly string[], bVenues: readonly string[]): Set<string> | null {
  const aCodes = new Set(aVenues.flatMap((v) => brokerVenueCodes(v)));
  const bCodes = new Set(bVenues.flatMap((v) => brokerVenueCodes(v)));
  if (aCodes.size === 0 || bCodes.size === 0) return null;
  const shared = new Set([...aCodes].filter((code) => bCodes.has(code)));
  return shared.size > 1 ? shared : null;
}

function hasMalformedExchange(ticker: TickerRecord): boolean {
  return portfolioExchange(ticker.metadata) === null;
}

function malformedExchangeError(key: string): string {
  return `Saved ticker ${key} has a malformed listing exchange, so the import cannot safely match or update it. Fix the saved exchange on ${key} before importing it.`;
}

function keyRulesOutVenue(key: string, exchange: string): boolean {
  const venue = portfolioVenue(exchange);
  if (!venue) return false;
  const code = typedExchangeCode(key);
  if (!code || !isKnownExchangeCode(code)) return false;
  const venues = exchangeCodeVenues(code);
  return venues.length === 1 && !compatibleVenues(venues[0]!, venue);
}

function suffixAliasForVenue(symbol: string, venue: string): { symbol: string; exchange: string } | null {
  if (venue && venue !== "US" && venue !== "CN") {
    const resolved = listingSuffixVenue(symbol, venue);
    if (!resolved) return null;
    return { symbol: resolved.symbol.toUpperCase(), exchange: portfolioVenue(resolved.exchange) || resolved.exchange };
  }
  const candidate = listingSuffixCandidate(symbol);
  if (!candidate) return null;
  const candidateVenue = portfolioVenue(candidate.exchange) || candidate.exchange;
  return !venue || compatibleVenues(candidateVenue, venue)
    ? { symbol: candidate.symbol.toUpperCase(), exchange: candidateVenue }
    : null;
}

function sameListingSymbol(left: string, right: string, venue: string): boolean {
  if (!left || !right) return false;
  if (left === right) return true;
  if (venue === "LSE") {
    const normalizeLse = (value: string) => value.replace(/^([A-Z0-9]{1,5})[.-]([A-Z])$/, "$1.$2");
    if (normalizeLse(left) === normalizeLse(right)) return true;
  }
  const usVenue = venue === "US" ? undefined : venue || undefined;
  if (usShareClassSpellings(right, usVenue)?.includes(left)) return true;
  if (!venue || venue === "HKEX") {
    const hkLeft = hongKongWorkingCode(left, "HKEX");
    const hkRight = hongKongWorkingCode(right, "HKEX");
    if (hkLeft && hkRight && hkLeft === hkRight) return true;
  }
  return false;
}

/**
 * Whether a saved row with a malformed exchange could be the same security/venue
 * as an imported `(symbol, exchange)` listing. Only a stored key that unambiguously
 * names a different single known venue rules it out.
 */
function malformedSavedMayMatchVenue(saved: TickerRecord, symbol: string, exchange: string): boolean {
  if (!hasMalformedExchange(saved)) return false;
  const parsedSaved = parsePublicTickerKey(saved.metadata.ticker);
  const savedSymbol = parsedSaved.symbol.toUpperCase();
  const wantedSymbol = symbol.toUpperCase();
  if (!savedSymbol || !wantedSymbol) return false;
  const venue = portfolioVenue(exchange);
  if (keyRulesOutVenue(saved.metadata.ticker, venue)) return false;

  const savedKeyVenue = portfolioVenue(parsedSaved.exchange);
  const effectiveVenue = venue || savedKeyVenue;
  if (sameListingSymbol(savedSymbol, wantedSymbol, effectiveVenue)) return true;

  if (venue && venue !== "US" && venue !== "CN" && getListingSymbol(wantedSymbol, venue).toUpperCase() === savedSymbol) {
    return true;
  }

  const savedSuffix = suffixAliasForVenue(savedSymbol, venue);
  const wantedSuffix = suffixAliasForVenue(wantedSymbol, venue);
  if (savedSuffix && sameListingSymbol(savedSuffix.symbol, wantedSymbol, venue || savedSuffix.exchange)) {
    return true;
  }
  if (wantedSuffix && sameListingSymbol(savedSymbol, wantedSuffix.symbol, venue || wantedSuffix.exchange)) {
    return true;
  }
  if (savedSuffix && wantedSuffix
    && compatibleVenues(savedSuffix.exchange, wantedSuffix.exchange)
    && sameListingSymbol(savedSuffix.symbol, wantedSuffix.symbol, venue || savedSuffix.exchange)) {
    return true;
  }
  return false;
}

function positionVenueHint(position: FilePosition): string {
  const parsed = parsePublicTickerKey(position.ticker ?? position.symbol);
  if (parsed.exchange) return parsed.exchange;
  if (!position.exchange) return "";
  const codes = brokerVenueCodes(position.exchange);
  return codes.length === 1 ? codes[0]! : "";
}

function malformedSavedBlockerForPosition(
  position: FilePosition,
  malformedSaved: readonly TickerRecord[],
): TickerRecord | null {
  const rawSymbol = (position.ticker ?? position.symbol).trim();
  const parsed = rawSymbol ? parsePublicTickerKey(rawSymbol) : null;
  const posSymbol = parsed?.symbol.toUpperCase() ?? "";
  const posExchange = positionVenueHint(position);
  const posIsin = position.isin?.trim().toUpperCase() ?? "";
  for (const saved of malformedSaved) {
    if (posSymbol && malformedSavedMayMatchVenue(saved, posSymbol, posExchange)) return saved;
    if (posIsin && typeof saved.metadata.isin === "string" && saved.metadata.isin.trim().toUpperCase() === posIsin) {
      if (!posExchange || !keyRulesOutVenue(saved.metadata.ticker, posExchange)) return saved;
    }
  }
  return null;
}

function resolvedListingIdentity(ticker: TickerRecord): { symbol: string; exchange: string; malformedExchange: boolean } {
  const parsed = parsePublicTickerKey(ticker.metadata.ticker);
  const saved = portfolioExchange(ticker.metadata);
  if (saved === null) {
    return { symbol: parsed.symbol.toUpperCase(), exchange: "", malformedExchange: true };
  }
  const savedVenue = portfolioVenue(saved);
  const contractVenues = saved && !savedVenue && !parsed.exchange && ticker.metadata.broker_contracts?.length
    ? [...new Set(ticker.metadata.broker_contracts
      .map((contract) => portfolioVenue(contract.primaryExchange) || portfolioVenue(contract.exchange))
      .filter(Boolean))]
    : [];
  return {
    symbol: parsed.symbol.toUpperCase(),
    exchange: savedVenue || portfolioVenue(parsed.exchange) || (contractVenues.length === 1 ? contractVenues[0]! : ""),
    malformedExchange: false,
  };
}

function listingGroupKey(ticker: TickerRecord): string {
  const { symbol, exchange, malformedExchange } = resolvedListingIdentity(ticker);
  if (malformedExchange) return `malformed:${ticker.metadata.ticker}`;
  return symbol && exchange ? `${symbol}\0${exchange}` : `raw:${ticker.metadata.ticker}`;
}

/**
 * Whether two resolved `TickerRecord`s represent the same listing venue regardless of whether
 * isolated choice staging vs shared symbol staging gave them different provisional keys (e.g.
 * `SAP` vs `SAP:XETR` both on `XETRA`), while keeping different venues on the same bare key separate.
 */
function sameResolvedListing(ca: TickerRecord, cb: TickerRecord): boolean {
  const aEx = portfolioExchange(ca.metadata);
  const bEx = portfolioExchange(cb.metadata);
  if (aEx === null || bEx === null) return false;
  if (ca.metadata.ticker === cb.metadata.ticker) {
    return !conflictingIbkrVenues([aEx, bEx]);
  }
  const a = resolvedListingIdentity(ca);
  const b = resolvedListingIdentity(cb);
  return !!a.symbol && a.symbol === b.symbol && !!a.exchange && a.exchange === b.exchange;
}

function matchSavedTicker(
  ticker: TickerRecord,
  savedByKey: ReadonlyMap<string, TickerRecord>,
  savedByListing: ReadonlyMap<string, TickerRecord>,
): TickerRecord | null {
  const tickerIdentity = resolvedListingIdentity(ticker);
  if (tickerIdentity.malformedExchange) return null;
  const byKey = savedByKey.get(ticker.metadata.ticker);
  const byKeyIdentity = byKey ? resolvedListingIdentity(byKey) : null;
  if (byKey && byKeyIdentity && !byKeyIdentity.malformedExchange && byKeyIdentity.exchange && byKeyIdentity.exchange === tickerIdentity.exchange) {
    return byKey;
  }
  const byListing = savedByListing.get(listingGroupKey(ticker));
  if (byListing) return byListing;
  if (byKey && sameResolvedListing(ticker, byKey)) return byKey;
  return null;
}

/**
 * Creates a brand-new clean TickerRecord when assigning a new venue-qualified key so no lots,
 * portfolio memberships, watchlists, tags, custom fields, or broker contracts are ever cloned
 * from an existing saved ticker row.
 */
function freshTickerForQualifiedKey(ticker: TickerRecord, qualified: string): TickerRecord {
  return {
    metadata: {
      ticker: qualified,
      exchange: ticker.metadata.exchange,
      currency: ticker.metadata.currency,
      name: ticker.metadata.name,
      ...(ticker.metadata.sector ? { sector: ticker.metadata.sector } : {}),
      ...(ticker.metadata.industry ? { industry: ticker.metadata.industry } : {}),
      ...(ticker.metadata.isin ? { isin: ticker.metadata.isin } : {}),
      ...(ticker.metadata.cusip ? { cusip: ticker.metadata.cusip } : {}),
      ...(ticker.metadata.assetCategory ? { assetCategory: ticker.metadata.assetCategory } : {}),
      broker_contracts: [],
      portfolios: [],
      watchlists: [],
      positions: [],
      custom: {},
      tags: [],
    },
  };
}

/** Preserves another portfolio's or watchlist's saved state when updating a proven owned saved row. */
export function preserveSavedStateOnMatch(ticker: TickerRecord, saved: TickerRecord): TickerRecord {
  if (ticker === saved) return ticker;
  const cloned = structuredClone(saved);
  const tickerExchange = portfolioExchange(ticker.metadata);
  const savedExchange = portfolioExchange(cloned.metadata);
  if (tickerExchange && savedExchange === "") cloned.metadata.exchange = tickerExchange;
  if (ticker.metadata.currency && !cloned.metadata.currency) cloned.metadata.currency = ticker.metadata.currency;
  if (ticker.metadata.name && !cloned.metadata.name) cloned.metadata.name = ticker.metadata.name;
  if (ticker.metadata.sector && !cloned.metadata.sector) cloned.metadata.sector = ticker.metadata.sector;
  if (ticker.metadata.industry && !cloned.metadata.industry) cloned.metadata.industry = ticker.metadata.industry;
  if (ticker.metadata.isin && !cloned.metadata.isin) cloned.metadata.isin = ticker.metadata.isin;
  if (ticker.metadata.cusip && !cloned.metadata.cusip) cloned.metadata.cusip = ticker.metadata.cusip;
  if (ticker.metadata.assetCategory && !cloned.metadata.assetCategory) cloned.metadata.assetCategory = ticker.metadata.assetCategory;
  return cloned;
}

/**
 * Unified per-scope IBKR identity match used across resolved destinations for both zero and nonzero summaries:
 * 1. Genuine CSV file-level venue, issuer (ISIN/Conid), or currency distinctions keep rows separate
 *    (missing fields on a row NEVER veto, and saved/resolved ticker metadata is NEVER a file-level veto).
 * 2. Affirmative matching CSV file evidence (Conid, ISIN, or symbol) takes precedence over quote-fallback differences.
 * 3. Otherwise, resolved listing identity (or shared broker quote-fallback equivalence / saved ISIN fallback)
 *    links rows such as ISIN-only against symbol-only.
 */
function ibkrEvidenceMatches(a: IbkrPlanEvidence, b: IbkrPlanEvidence): boolean {
  if (conflictingIbkrVenues([...a.fileVenues, ...b.fileVenues])) return false;
  if (a.fileIsin && b.fileIsin && a.fileIsin !== b.fileIsin) return false;
  if (a.fileConid && b.fileConid && a.fileConid !== b.fileConid) return false;
  if (a.fileCurrency && b.fileCurrency && a.fileCurrency !== b.fileCurrency) return false;

  if (a.fileConid && b.fileConid && a.fileConid === b.fileConid) return true;
  if (a.fileIsin && b.fileIsin && a.fileIsin === b.fileIsin) return true;
  if (setsIntersect(a.fileSymbols, b.fileSymbols)) return true;

  if (a.resolvedTickers.length > 0 && b.resolvedTickers.length > 0) {
    const sharedFallbacks = sharedQuoteFallbackVenues(a.fileVenues, b.fileVenues);
    for (const ca of a.resolvedTickers) {
      for (const cb of b.resolvedTickers) {
        if (sameResolvedListing(ca, cb)) return true;
        const caExchange = portfolioExchange(ca.metadata);
        const cbExchange = portfolioExchange(cb.metadata);
        if (sharedFallbacks
          && caExchange !== null
          && cbExchange !== null
          && parsePublicTickerKey(ca.metadata.ticker).symbol.toUpperCase() === parsePublicTickerKey(cb.metadata.ticker).symbol.toUpperCase()
          && sharedFallbacks.has(canonicalExchange(caExchange))
          && sharedFallbacks.has(canonicalExchange(cbExchange))) {
          return true;
        }
      }
    }
  }
  if (a.resolvedTickers.length === 0 && a.fileIsin && b.resolvedIsin === a.fileIsin) return true;
  if (b.resolvedTickers.length === 0 && b.fileIsin && a.resolvedIsin === b.fileIsin) return true;
  return false;
}

function ibkrEvidenceIndexKeys(item: IbkrPlanEvidence): string[] {
  const keys = new Set<string>();
  if (item.groupKey) keys.add(`g:${item.groupKey}`);
  if (item.fileConid) keys.add(`c:${item.fileConid}`);
  if (item.fileIsin) keys.add(`i:${item.fileIsin}`);
  if (item.resolvedIsin) keys.add(`i:${item.resolvedIsin}`);
  for (const sym of item.fileSymbols) keys.add(`s:${sym}`);
  for (const ticker of item.resolvedTickers) {
    keys.add(`t:${ticker.metadata.ticker}`);
    const base = parsePublicTickerKey(ticker.metadata.ticker).symbol.toUpperCase();
    if (base) keys.add(`b:${base}`);
  }
  return [...keys];
}

function scopeEvidenceToPlan(ev: IbkrScopeEvidence, ticker: TickerRecord): IbkrPlanEvidence {
  return {
    groupKey: ticker.metadata.ticker,
    scope: ev.scope,
    isZero: false,
    fileVenues: ev.venues,
    specificVenue: specificIbkrVenue(ev.venues),
    fileIsin: ev.isin,
    fileConid: ev.conid,
    fileCurrency: ev.currency,
    fileSymbols: new Set(ev.symbols),
    resolvedIsin: ticker.metadata.isin ? ticker.metadata.isin.toUpperCase() : null,
    resolvedTickers: [ticker],
  };
}

function skippedScopeEvidenceToPlan(
  ev: IbkrScopeEvidence,
  resolvedTickers: readonly TickerRecord[],
): IbkrPlanEvidence {
  const resolvedIsin = resolvedTickers.length === 1 && resolvedTickers[0]!.metadata.isin
    ? resolvedTickers[0]!.metadata.isin.toUpperCase()
    : null;
  return {
    groupKey: null,
    scope: ev.scope,
    isZero: false,
    fileVenues: ev.venues,
    specificVenue: specificIbkrVenue(ev.venues),
    fileIsin: ev.isin,
    fileConid: ev.conid,
    fileCurrency: ev.currency,
    fileSymbols: new Set(ev.symbols),
    resolvedIsin,
    resolvedTickers,
  };
}

function zeroIbkrEvidence(
  zero: IbkrZeroSummary,
  resolvedZeros?: ReadonlyMap<string, readonly TickerRecord[]>,
): IbkrPlanEvidence {
  const fileCurrencyRaw = zero.listingCurrency ?? zero.currency;
  const fileCurrency = fileCurrencyRaw ? resolveCurrencyUnit(fileCurrencyRaw).currency : null;
  return {
    groupKey: null,
    scope: zero.scope,
    isZero: true,
    fileVenues: zero.venues,
    specificVenue: specificIbkrVenue(zero.venues),
    fileIsin: zero.isin ? zero.isin.toUpperCase() : null,
    fileConid: zero.conid,
    fileCurrency: fileCurrency || null,
    fileSymbols: new Set(normalizedIbkrFileSymbols(zero.normSymbol, zero.ticker, zero.symbol, zero.isin)),
    resolvedIsin: null,
    resolvedTickers: resolvedZeros?.get(zero.lookupSymbol) ?? [],
  };
}

/**
 * The import, worked out: `resolutions` maps each of the file's symbols to
 * its listing, `holdings` are the portfolio's tickers as they are now.
 */
export function buildPositionsImportPlan({
  file,
  resolutions,
  zeroSummaryResolutions,
  savedTickers,
  portfolio,
  holdings,
  mode,
  baseCurrency,
  picks,
}: {
  file: PositionsFile;
  resolutions: ReadonlyMap<string, ImportSymbolResolution>;
  /** Read-only resolved listings for skipped zero-share IBKR summaries (validation only). */
  zeroSummaryResolutions?: ReadonlyMap<string, readonly TickerRecord[]>;
  /** Pre-lookup saved tickers across all portfolios/watchlists for proving final key ownership. */
  savedTickers?: readonly TickerRecord[];
  portfolio: Portfolio;
  holdings: readonly TickerRecord[];
  mode: PositionsImportMode;
  baseCurrency?: string;
  /** The listings chosen for positions with a choice, by their lookup key; null skips one. */
  picks?: ReadonlyMap<string, TickerRecord | null>;
}): PositionsImportPlan {
  const skipped: SkippedFileRow[] = [...file.skipped];
  const choices: PositionsImportChoice[] = [];
  const reviewed = new Map<string, string>();
  for (const ticker of holdings) {
    const state = holdingState(ticker, portfolio.id);
    if (state) reviewed.set(ticker.metadata.ticker, state);
  }
  const heldByKey = new Map(holdings.map((ticker) => [ticker.metadata.ticker, ticker] as const));
  const heldByListing = new Map<string, TickerRecord>();
  for (const ticker of holdings) {
    if (hasMalformedExchange(ticker)) continue;
    const key = listingGroupKey(ticker);
    if (!heldByListing.has(key)) heldByListing.set(key, ticker);
  }
  // Combine pre-lookup saved rows across all portfolios/watchlists with target holdings.
  const savedByKey = new Map<string, TickerRecord>();
  for (const ticker of savedTickers ?? savedTickersByMap.get(resolutions) ?? []) {
    savedByKey.set(ticker.metadata.ticker, ticker);
  }
  for (const ticker of holdings) {
    if (!savedByKey.has(ticker.metadata.ticker)) savedByKey.set(ticker.metadata.ticker, ticker);
  }
  const savedByListing = new Map<string, TickerRecord>();
  const savedBySymbol = new Map<string, TickerRecord[]>();
  const malformedSaved: TickerRecord[] = [];
  for (const ticker of savedByKey.values()) {
    const identity = resolvedListingIdentity(ticker);
    if (identity.malformedExchange) {
      malformedSaved.push(ticker);
    } else {
      const listKey = listingGroupKey(ticker);
      if (!savedByListing.has(listKey)) savedByListing.set(listKey, ticker);
    }
    const base = identity.symbol;
    if (base) {
      const list = savedBySymbol.get(base);
      if (list) list.push(ticker);
      else savedBySymbol.set(base, [ticker]);
    }
  }
  for (const ticker of holdings) {
    if (hasMalformedExchange(ticker) && !malformedSaved.includes(ticker)) malformedSaved.push(ticker);
  }
  interface PlanGroup {
    ticker: TickerRecord;
    positions: FilePosition[];
    notes: string[];
    choiceOnly: boolean;
    matchedHolding: TickerRecord | null;
    matchedSaved: TickerRecord | null;
  }
  const groups = new Map<string, PlanGroup>();
  const unresolvedPositions: FilePosition[] = [];
  const unresolvedIbkrPositions: { position: FilePosition; resolvedTickers: readonly TickerRecord[] }[] = [];
  for (const position of file.positions) {
    const resolution = resolutions.get(position.lookupSymbol);
    const line = position.lines[0]!;
    // Two positions of one ISIN on different listings go by their own keys, so the two never read alike.
    const label = position.lookupSymbol.includes("@") ? position.lookupSymbol : position.symbol;
    if (!resolution || "error" in resolution) {
      skipped.push({ line, label, reason: resolution?.error ?? "not looked up", kind: "lookup", symbol: position.symbol });
      unresolvedPositions.push(position);
      if (position.ibkrEvidence?.length) unresolvedIbkrPositions.push({ position, resolvedTickers: [] });
      continue;
    }
    let ticker: TickerRecord;
    let notes: readonly string[] = [];
    let fromChoice = false;
    if ("choices" in resolution) {
      const picked = picks?.get(position.lookupSymbol);
      choices.push({
        key: position.lookupSymbol, label, description: position.description, shares: position.shares, line,
        reason: resolution.reason, options: resolution.choices, picked,
      });
      if (!picked) {
        // Skipped until a listing is chosen, and when one is skipped: either way the portfolio would not hold what the file does.
        skipped.push(picked === null
          ? { line, label, reason: "no listing chosen", kind: "skipChoice", symbol: position.symbol }
          : { line, label, reason: resolution.reason, kind: "choose", symbol: position.symbol });
        if (position.ibkrEvidence?.length) {
          unresolvedIbkrPositions.push({ position, resolvedTickers: resolution.choices.map((option) => option.ticker) });
        }
        continue;
      }
      ticker = picked;
      fromChoice = true;
    } else {
      ticker = resolution.ticker;
      notes = resolution.notes ?? [];
    }
    // Group by canonical resolved listing (symbol + venue) so different venues never combine
    // just because they provisionally claimed the same bare key, and identical venues combine even
    // when isolated choice staging vs shared symbol staging assigned different provisional keys.
    const groupKey = listingGroupKey(ticker);
    const matchedHolding = matchSavedTicker(ticker, heldByKey, heldByListing);
    const matchedSaved = matchedHolding ?? matchSavedTicker(ticker, savedByKey, savedByListing);
    let group = groups.get(groupKey);
    if (!group) {
      group = { ticker, positions: [], notes: [], choiceOnly: fromChoice, matchedHolding, matchedSaved };
      groups.set(groupKey, group);
    } else {
      if (group.choiceOnly && !fromChoice) {
        // Prefer the shared-staging ticker key over an isolated choice candidate's provisional key.
        group.ticker = ticker;
        group.choiceOnly = false;
      }
      if (!group.matchedHolding && matchedHolding) group.matchedHolding = matchedHolding;
      if (!group.matchedSaved && matchedSaved) group.matchedSaved = matchedSaved;
    }
    group.positions.push(position);
    for (const note of notes) if (!group.notes.includes(note)) group.notes.push(note);
  }
  const failPlan = (error: string): PositionsImportPlan => ({
    layout: file.layout, mode, error, rows: [], skipped, removed: [], kept: [], replaceBlockers: [], choices, reviewed,
  });
  // Refuse atomically when an imported row targets a saved ticker whose exchange is malformed:
  // never treat a malformed venue as a positive identity match or duplicate/repair it silently.
  for (const group of groups.values()) {
    if (hasMalformedExchange(group.ticker)) {
      return failPlan(malformedExchangeError(group.ticker.metadata.ticker));
    }
    if (malformedSaved.length > 0) {
      const { symbol, exchange } = resolvedListingIdentity(group.ticker);
      const blocker = malformedSaved.find((saved) =>
        saved.metadata.ticker === group.ticker.metadata.ticker
        || malformedSavedMayMatchVenue(saved, symbol, exchange));
      if (blocker) {
        return failPlan(malformedExchangeError(blocker.metadata.ticker));
      }
    }
  }
  if (malformedSaved.length > 0) {
    for (const position of unresolvedPositions) {
      const blocker = malformedSavedBlockerForPosition(position, malformedSaved);
      if (blocker) {
        return failPlan(malformedExchangeError(blocker.metadata.ticker));
      }
    }
  }
  // Validate ownership against saved rows beyond target holdings and across all import groups:
  // if a saved row for a symbol has a blank exchange while multiple distinct-venue groups import
  // that symbol, ownership of the legacy saved key cannot be proven and must be refused atomically.
  const groupsBySymbol = new Map<string, PlanGroup[]>();
  for (const group of groups.values()) {
    const base = resolvedListingIdentity(group.ticker).symbol;
    if (!base) continue;
    const list = groupsBySymbol.get(base);
    if (list) list.push(group);
    else groupsBySymbol.set(base, [group]);
  }
  for (const [base, symbolGroups] of groupsBySymbol) {
    if (symbolGroups.length < 2) continue;
    const hasBlankGroup = symbolGroups.some((g) => !resolvedListingIdentity(g.ticker).exchange);
    const venues = [...new Set(symbolGroups.map((g) => resolvedListingIdentity(g.ticker).exchange).filter(Boolean))].sort();
    if (venues.length < 2 && !(venues.length >= 1 && hasBlankGroup)) continue;
    const blankSaved = (savedBySymbol.get(base) ?? []).find((saved) => {
      const id = resolvedListingIdentity(saved);
      return !id.malformedExchange && !id.exchange;
    });
    if (blankSaved) {
      const venueList = hasBlankGroup ? [...venues, "unspecified exchange"] : venues;
      return failPlan(
        `Saved ticker ${blankSaved.metadata.ticker} has no listing exchange, so the import cannot tell which ${base} listing (${venueList.join(", ")}) owns it. Set the exchange on ${blankSaved.metadata.ticker} or import one listing at a time.`,
      );
    }
  }
  // Resolve provisional storage-key collisions across distinct venues against ALL saved rows
  // (not only target holdings) without cloning lots, memberships, watchlists, or other saved state.
  const claimedKeys = new Set<string>(savedByKey.keys());
  const assignQualifiedKey = (group: PlanGroup): string | null => {
    const { symbol, exchange } = resolvedListingIdentity(group.ticker);
    if (!symbol || !exchange) return null;
    const qualified = publicTickerKey(symbol, exchange);
    const existingQualified = savedByKey.get(qualified);
    if (existingQualified) {
      const existingIdentity = resolvedListingIdentity(existingQualified);
      if (existingIdentity.malformedExchange) return malformedExchangeError(existingQualified.metadata.ticker);
      if (!existingIdentity.exchange || existingIdentity.exchange !== exchange) {
        return `Saved ticker ${qualified} does not match ${symbol} on ${exchange}, so the import cannot safely assign ${qualified}.`;
      }
      group.matchedSaved = existingQualified;
      group.matchedHolding = heldByKey.get(qualified) ?? group.matchedHolding;
      group.ticker = preserveSavedStateOnMatch(group.ticker, existingQualified);
      return null;
    }
    group.matchedSaved = null;
    group.matchedHolding = null;
    group.ticker = freshTickerForQualifiedKey(group.ticker, qualified);
    return null;
  };
  for (const group of groups.values()) {
    if (group.matchedSaved) {
      group.ticker = preserveSavedStateOnMatch(group.ticker, group.matchedSaved);
    }
  }
  for (const choiceOnlyPass of [false, true]) {
    for (const group of groups.values()) {
      if (group.matchedSaved || group.choiceOnly !== choiceOnlyPass) continue;
      if (claimedKeys.has(group.ticker.metadata.ticker)) {
        const keyError = assignQualifiedKey(group);
        if (keyError) return failPlan(keyError);
      }
      claimedKeys.add(group.ticker.metadata.ticker);
    }
  }
  // Final ownership check across all import groups and all saved rows before any row is emitted.
  const finalOwners = new Map<string, PlanGroup>();
  for (const group of groups.values()) {
    const finalKey = group.ticker.metadata.ticker;
    const prior = finalOwners.get(finalKey);
    if (prior) {
      const venues = [
        resolvedListingIdentity(prior.ticker).exchange,
        resolvedListingIdentity(group.ticker).exchange,
      ].filter(Boolean).sort();
      return failPlan(
        `Multiple imported listings${venues.length ? ` (${venues.join(", ")})` : ""} resolved to the same saved key ${finalKey}. Disambiguate the listing venues and import again.`,
      );
    }
    const saved = savedByKey.get(finalKey);
    if (saved) {
      const savedIdentity = resolvedListingIdentity(saved);
      if (savedIdentity.malformedExchange) return failPlan(malformedExchangeError(finalKey));
      const groupExchange = resolvedListingIdentity(group.ticker).exchange;
      if (savedIdentity.exchange && groupExchange && savedIdentity.exchange !== groupExchange) {
        return failPlan(
          `Saved ticker ${finalKey} belongs to ${savedIdentity.exchange}, not ${groupExchange}, so the import cannot safely write both under ${finalKey}.`,
        );
      }
    }
    finalOwners.set(finalKey, group);
  }
  // Check IBKR venue and scope guards for every resolved group carrying IBKR evidence,
  // regardless of whether another header section preceded the IBKR section in the file.
  const ibkrGroups = [...groups.values()].filter((group) => file.layout === "ibkr"
    || group.positions.some((p) => !!(p.ibkrEvidence?.length || p.ibkrLotVenues?.length || p.ibkrSymbolVenues?.length)));
  for (const group of ibkrGroups) {
    if (conflictingIbkrVenues(group.positions.flatMap((p) => [p.exchange, ...(p.ibkrLotVenues ?? []), ...(p.ibkrSymbolVenues ?? [])]))) {
      return failPlan(IBKR_VENUE_CONFLICT);
    }
  }
  const resolvedZeros = zeroSummaryResolutions ?? zeroSummaryResolutionsByMap.get(resolutions);
  const nonzeroEvidence: IbkrPlanEvidence[] = [];
  for (const group of ibkrGroups) {
    for (const position of group.positions) {
      for (const ev of position.ibkrEvidence ?? []) {
        nonzeroEvidence.push(scopeEvidenceToPlan(ev, group.ticker));
      }
    }
  }
  for (const { position, resolvedTickers } of unresolvedIbkrPositions) {
    for (const ev of position.ibkrEvidence ?? []) {
      nonzeroEvidence.push(skippedScopeEvidenceToPlan(ev, resolvedTickers));
    }
  }
  for (const skippedGroup of file.ibkrSkippedGroups ?? []) {
    const resolvedTickers = resolvedZeros?.get(skippedGroup.lookupSymbol) ?? [];
    for (const ev of skippedGroup.evidence) {
      nonzeroEvidence.push(skippedScopeEvidenceToPlan(ev, resolvedTickers));
    }
  }
  const nonzeroIndex = new Map<string, IbkrScopeIndex<number>>();
  const nonzeroKeys: string[][] = [];
  const nonzeroSpecs = nonzeroEvidence.map((item) => ({
    scope: item.scope,
    isZero: false,
    conid: item.fileConid,
    specificVenue: item.specificVenue,
  }));
  for (let i = 0; i < nonzeroEvidence.length; i += 1) {
    const keys = ibkrEvidenceIndexKeys(nonzeroEvidence[i]!);
    nonzeroKeys.push(keys);
    const spec = nonzeroSpecs[i]!;
    for (const key of keys) {
      let bucket = nonzeroIndex.get(key);
      if (!bucket) {
        bucket = new IbkrScopeIndex<number>();
        nonzeroIndex.set(key, bucket);
      }
      bucket.add(spec, i);
    }
  }
  const scopeBudget = new IbkrScopeWorkBudget();
  try {
    // 1. Nonzero vs nonzero: check each unordered scope pair {i, j} (j > i) at most once via indexed lookup.
    for (let i = 0; i < nonzeroEvidence.length; i += 1) {
      const a = nonzeroEvidence[i]!;
      const spec = nonzeroSpecs[i]!;
      const tested = new Set<number>();
      for (const key of nonzeroKeys[i]!) {
        const bucket = nonzeroIndex.get(key);
        if (!bucket) continue;
        const conflict = bucket.someCandidate(spec, scopeBudget, (j) => {
          if (j <= i || tested.has(j)) return false;
          tested.add(j);
          const b = nonzeroEvidence[j]!;
          return conflictingIbkrScopePair(a.scope, b.scope) && ibkrEvidenceMatches(a, b);
        });
        if (conflict) {
          return failPlan(IBKR_SCOPE_CONFLICT);
        }
      }
    }
    // 2. External zero summaries vs nonzero: match directly by identity + scope index without ever
    //    rescanning internal nonzero scope pairs or comparing zeros against zeros.
    if (nonzeroEvidence.length > 0 && file.ibkrZeroSummaries?.length) {
      for (const zero of file.ibkrZeroSummaries) {
        const b = zeroIbkrEvidence(zero, resolvedZeros);
        const spec = { scope: b.scope, isZero: true, conid: b.fileConid, specificVenue: b.specificVenue };
        const tested = new Set<number>();
        for (const key of ibkrEvidenceIndexKeys(b)) {
          const bucket = nonzeroIndex.get(key);
          if (!bucket) continue;
          const conflict = bucket.someCandidate(spec, scopeBudget, (i) => {
            if (tested.has(i)) return false;
            tested.add(i);
            const a = nonzeroEvidence[i]!;
            return conflictingIbkrScopePair(a.scope, b.scope) && ibkrEvidenceMatches(a, b);
          });
          if (conflict) {
            return failPlan(IBKR_SCOPE_CONFLICT);
          }
        }
      }
    }
  } catch (error) {
    if (error instanceof IbkrScopeWorkLimitError) {
      return failPlan(error.message);
    }
    throw error;
  }
  const rows: PositionsImportRow[] = [];
  for (const group of groups.values()) {
    const combined = combine(group.positions);
    if ("reason" in combined) {
      for (const position of group.positions) {
        skipped.push({ line: position.lines[0]!, label: position.symbol, reason: combined.reason, kind: combined.kind, symbol: position.symbol });
      }
      continue;
    }
    const holding = group.matchedHolding ?? undefined;
    const prefill = holding ? getManualPortfolioPositionPrefill(holding, portfolio.id) : null;
    const before = prefill?.position ?? null;
    const heldCost = before && typeof before.avgCost === "number" && Number.isFinite(before.avgCost) ? before.avgCost : null;
    const lots = holding ? manualPortfolioLots(holding, portfolio.id) : [];
    const newDate = !!combined.dateAcquired && combined.dateAcquired !== before?.dateAcquired;
    const partialCost = heldCost === null && lots.some((lot) => Number.isFinite(lot.avgCost));
    if (lots.length > 1 && combined.avgCost === null
      && (!before || (partialCost && (combined.shares !== before.shares || newDate)))) {
      skipped.push({ line: combined.lines[0]!, label: combined.symbol, kind: "lookup", symbol: combined.symbol,
        reason: "the file gives no cost and the existing lots cannot share one cost" });
      continue;
    }
    // A trading currency cannot replace the unit of a cost the file omitted.
    // Even when only some lots have a cost, the unchanged holding keeps them all.
    const keptCost = combined.avgCost === null && (heldCost !== null || partialCost) ? before : null;
    const avgCost = keptCost ? heldCost : combined.avgCost;
    const heldCurrency = before ? lotCostCurrency(before, holding?.metadata.currency) : "";
    const currency = keptCost && heldCurrency
      ? heldCurrency
      : resolveManualPositionCurrency(combined.currency ?? undefined, group.ticker, portfolio, baseCurrency);
    const sameUnit = heldCurrency === currency;
    const unchanged = !!before && (sameUnit || !!keptCost) && !newDate && combined.shares === before.shares
      && (avgCost === heldCost || (avgCost !== null && heldCost !== null && sameCost(avgCost, heldCost)));
    const costFx = !unchanged && before && sameUnit && !newDate && !prefill?.costFxConflict
      ? lotCostFx(before) : null;
    let costFxAction: PositionsImportRow["costFxAction"] = null;
    if (lots.some((lot) => lot.costFxRate && lot.costFxCurrency)) {
      if (unchanged) costFxAction = "keep";
      else if (!costFx) costFxAction = "reset";
      else costFxAction = lots.length > 1 && costFx.source === "blended" ? "blend" : "keep";
    }
    const notes = [...group.notes];
    const groupRawExchange = portfolioExchange(group.ticker.metadata);
    const exchange = groupRawExchange ? canonicalExchange(groupRawExchange) : "";
    // A US account's symbol on another market is a different line of the company, or another company.
    if (isUsBrokerLayout(file.layout) && exchange && !isUsEquityExchange(exchange)) {
      notes.push(`listed on ${exchange}, not in the US; check it is the one the account holds`);
    }
    rows.push({
      symbols: [...new Set(group.positions.map((position) => position.symbol))],
      ticker: holding ?? group.ticker,
      shares: combined.shares,
      avgCost,
      currency,
      unchanged,
      costFx,
      costFxAction,
      dateAcquired: combined.dateAcquired,
      heldShares: heldShares(holding, portfolio.id),
      heldLots: prefill?.lotCount ?? 0,
      heldAvgCost: heldCost,
      heldDate: before?.dateAcquired ?? null,
      keptCost: !!keptCost,
      notes,
      lines: combined.lines,
    });
  }
  skipped.sort((left, right) => left.line - right.line);
  const imported = new Set(rows.map((row) => row.ticker.metadata.ticker));
  const named = new Set(skipped.flatMap((row) => row.symbol ? symbolKeys(row.symbol) : []));
  const namedIsins = new Set(skipped.flatMap((row) => row.symbol && readIsin(row.symbol) ? [readIsin(row.symbol)!] : []));
  const unlisted = mode === "replace" ? holdings.filter((ticker) => !imported.has(ticker.metadata.ticker)) : [];
  // A holding the file names on a skipped row, by its ticker or by its ISIN.
  const kept = unlisted.filter((ticker) => symbolKeys(ticker.metadata.ticker).some((key) => named.has(key))
    || (!!ticker.metadata.isin && namedIsins.has(ticker.metadata.isin.toUpperCase())));
  // A saved listing the portfolio holds lots of without listing it among its holdings.
  for (const row of rows) {
    const state = holdingState(row.ticker, portfolio.id);
    if (state && !reviewed.has(row.ticker.metadata.ticker)) reviewed.set(row.ticker.metadata.ticker, state);
  }
  return {
    layout: file.layout,
    mode,
    rows,
    skipped,
    removed: unlisted.filter((ticker) => !kept.includes(ticker)),
    kept,
    replaceBlockers: skipped.filter((row) => !REPLACE_SAFE_SKIPS.has(row.kind)),
    choices,
    reviewed,
  };
}

/**
 * Why a replace is refused, or null when it can go ahead: the rows that would
 * leave the portfolio short of the file. `merge` says how to merge instead.
 */
export function replaceRefusal(plan: PositionsImportPlan, merge = "Merge instead"): string | null {
  const rows = plan.replaceBlockers;
  if (rows.length === 0) return null;
  const named = namedList([...new Set(rows.map((row) => row.label))]);
  const count = rows.length === 1 ? "1 of the file's positions" : `${rows.length} of the file's positions`;
  // Positions waiting on a listing choice are fixed by choosing, not by editing the file; one skipped, by not skipping it.
  const choosing = rows.every((row) => row.kind === "choose" || row.kind === "skipChoice");
  const skippedChoice = rows.some((row) => row.kind === "skipChoice");
  const fix = !choosing ? `fix ${rows.length === 1 ? "that row" : "those rows"} and import again`
    : skippedChoice ? rows.length === 1 ? "choose a listing for it rather than skip it" : "choose a listing for each, skipping none"
      : rows.length === 1 ? "choose its listing" : "choose their listings";
  return `Replace needs every position in the file, and ${count} could not be imported (${named}). ${merge}, or ${fix}.`;
}

/** The position a row writes. */
function rowPosition(row: PositionsImportRow): SetManualPortfolioPositionInput {
  return {
    shares: row.shares,
    avgCost: row.avgCost,
    currency: row.currency,
    ...(row.dateAcquired ? { dateAcquired: row.dateAcquired } : {}),
    costFx: row.costFx,
  };
}

/**
 * The holdings the plan touches that changed since it was built, by key; empty while it still fits. A row's
 * holding or a removed one counts when it is neither as the plan read it nor already as the import leaves it
 * (an import that saved part way, run again); a replace also counts a holding added since, which it would keep
 * unseen. Holdings the plan leaves alone can change freely. `now` is a saved listing as it is now.
 */
function stalePositionsImportHoldings(
  plan: PositionsImportPlan,
  portfolioId: string,
  held: ReadonlyMap<string, TickerRecord>,
  now: (key: string) => TickerRecord | undefined,
): string[] {
  const read = (key: string) => plan.reviewed.get(key) ?? null;
  const stale = new Set<string>();
  for (const row of plan.rows) {
    const key = row.ticker.metadata.ticker;
    const ticker = now(key);
    const state = holdingState(ticker, portfolioId);
    if (state === read(key)) continue;
    if (!row.unchanged && ticker && state === holdingState(setManualPortfolioPosition(ticker, portfolioId, rowPosition(row)).ticker, portfolioId)) continue;
    stale.add(key);
  }
  for (const holding of plan.removed) {
    const key = holding.metadata.ticker;
    const state = holdingState(now(key), portfolioId);
    if (state !== null && state !== read(key)) stale.add(key);
  }
  if (plan.mode === "replace") {
    const planned = new Set(plan.rows.map((row) => row.ticker.metadata.ticker));
    for (const key of held.keys()) {
      if (!plan.reviewed.has(key) && !planned.has(key)) stale.add(key);
    }
  }
  return [...stale];
}

/**
 * Apply exactly the reviewed changes. Equal snapshots leave each original lot intact. Throws a
 * `StalePositionsImportError`, having changed nothing, when the holdings it touches moved since the plan was built.
 */
export function applyPositionsImportPlan(
  plan: PositionsImportPlan,
  { portfolioId, config, holdings, current }: {
    portfolioId: string;
    config: AppConfig;
    /** The portfolio's holdings as they are now. */
    holdings: readonly TickerRecord[];
    /** A saved listing as it is now, by its key. */
    current: (key: string) => TickerRecord | null | undefined;
  },
): { tickers: TickerRecord[]; config: AppConfig | null } {
  if (plan.error) throw new Error(plan.error);
  if (plan.mode === "replace") {
    const refusal = replaceRefusal(plan);
    if (refusal) throw new Error(refusal);
  }
  const held = new Map(holdings.map((ticker) => [ticker.metadata.ticker, ticker] as const));
  const now = (key: string) => current(key) ?? held.get(key);
  const stale = stalePositionsImportHoldings(plan, portfolioId, held, now);
  if (stale.length > 0) throw new StalePositionsImportError(stale);
  for (const row of plan.rows) {
    const live = now(row.ticker.metadata.ticker);
    if (live && hasMalformedExchange(live)) throw new Error(malformedExchangeError(live.metadata.ticker));
  }
  const empty = !hasOpenPortfolioPositions(portfolioId, holdings);
  const tickers: TickerRecord[] = [];
  for (const row of plan.rows) {
    const ticker = now(row.ticker.metadata.ticker) ?? row.ticker;
    if (row.unchanged) continue;
    tickers.push(setManualPortfolioPosition(ticker, portfolioId, rowPosition(row)).ticker);
  }
  let next = config;
  for (const holding of plan.removed) {
    const result = removeTickerFromPortfolio(now(holding.metadata.ticker) ?? holding, portfolioId);
    if (result.changed) tickers.push(result.ticker);
    next = clearPortfolioTargetWeights(next, portfolioId, holding.metadata.ticker).config;
  }
  const first = plan.rows[0];
  if (empty && first) next = adoptFirstPositionCurrency(next, portfolioId, first.currency) ?? next;
  return { tickers, config: next === config ? null : next };
}

/** How many rows the plan imports, updates and removes, for the line that sums it up. */
export function summarizePositionsImport(plan: PositionsImportPlan): { added: number; updated: number; removed: number; skipped: number; withoutCost: number } {
  return {
    added: plan.rows.filter((row) => row.heldShares === null).length,
    updated: plan.rows.filter((row) => row.heldShares !== null && !row.unchanged).length,
    removed: plan.removed.length,
    skipped: plan.skipped.length,
    withoutCost: plan.rows.filter((row) => row.avgCost === null).length,
  };
}
