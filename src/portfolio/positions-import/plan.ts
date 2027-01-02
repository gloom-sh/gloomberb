/**
 * What importing a broker's positions export into a manual portfolio does, worked out before anything
 * is saved, so the CLI and the app can show it first: each position the file holds with the listing its symbol resolved to, what is skipped and why, and in replace mode the holdings that go.
 */
import type { AppConfig } from "../../types/config";
import type { Portfolio, PositionCostFx, TickerRecord, Watchlist } from "../../types/ticker";
import { resolveCurrencyUnit } from "../../utils/currency-units";
import { hongKongWorkingCode, listingSuffixVenue } from "../../sources/listing-symbols";
import { compatibleVenues, portfolioVenue } from "../../utils/portfolio-venue";
import {
  canonicalExchange,
  exchangeCodeVenues,
  isKnownExchangeCode,
  isUsEquityExchange,
  parsePublicTickerKey,
  publicTickerKey,
  typedExchangeCode,
} from "../../utils/exchanges";
import { signedPositionDirection } from "../position-metrics";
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
import { brokerVenueCodes, conflictingIbkrVenues, IBKR_VENUE_CONFLICT, importListingIdentity, listingChoiceDetail, listingMismatch, recognizedVenue, specificIbkrVenue } from "./listing";
import { isUsBrokerLayout, positionTotals, type PositionsFile } from "./parse";
import {
  codeListingsKey, couldBeOneOf, fileCusips, knownListing, listingGroupKey, matchLeftOutRows, resolvedListingIdentity,
  sameSecurityLine, savedCusip, squash, symbolKeys, type KnownListing, type LeftOutRow,
} from "./row-match";
import { SKIP_REASONS, skippedFileRow, type FilePosition, type SkipKind, type HoldingComparison, type SkippedFileRow } from "./rows";
import type { PositionsLayoutId } from "./columns";
import { normalizedIbkrFileSymbols, type IbkrZeroSummary } from "./ibkr-rows";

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

/**
 * A file symbol's listing, the listings to choose from (an ISIN that trades in several places), or why it has none.
 * `isinFallback` marks a listing found by its symbol that search did not tie to the row's ISIN, `isinElsewhere` one
 * whose ISIN search has on other venues only.
 */
export type ImportSymbolResolution =
  | { ticker: TickerRecord; notes?: readonly string[]; isinFallback?: "symbol" | "confirmed"; isinElsewhere?: boolean }
  | { error: string; evidence?: TickerRecord; unavailable?: readonly string[] }
  | { choices: readonly ListingOption[]; reason: string; unavailable?: readonly string[] };

/** A position whose listing is the importer's to choose, as it stands. */
export interface PositionsImportChoice {
  setId: number;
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
  /** Replace: holdings left untouched because the file names them on a skipped row or their saved exchange cannot be read. */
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
  /** Saved and proposed listing identities by destination key, including previously free keys. */
  reviewedListings: ReadonlyMap<string, { saved: string | null; proposed: string }>;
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
 * Only remove holdings the file rules out. The reason a row was skipped decides
 * whether the import can proceed, never which security the row can name.
 */
function replacementHoldings(
  holdings: readonly TickerRecord[],
  rows: readonly PositionsImportRow[],
  skipped: readonly SkippedFileRow[],
  file: PositionsFile,
  resolutions: ReadonlyMap<string, ImportSymbolResolution>,
  validation: ReadonlyMap<string, readonly TickerRecord[]> | undefined,
  known: readonly KnownListing[],
): Pick<PositionsImportPlan, "kept" | "removed" | "replaceBlockers"> {
  const replaceBlockers = skipped.filter((row) => !REPLACE_SAFE_SKIPS.has(row.kind));
  const kept: TickerRecord[] = [];
  const removed: TickerRecord[] = [];
  if (!holdings.length) return { kept, removed, replaceBlockers };
  const imported = new Set(rows.map((row) => row.ticker.metadata.ticker));
  const writtenLines = new Set(rows.flatMap((row) => row.lines));
  // The spellings the skipped rows name, whatever class or venue they leave off.
  const symbols = new Set<string>();
  // Joining a symbol-only lookup to an ISIN can make a closed group part of
  // a nonzero total. Its identifiers still protect the other saved listings.
  const closed: SkippedFileRow[] = [];
  const byLine = new Map(file.positions.map((position) => [position.lines[0]!, position]));
  for (const row of rows) {
    const parts = row.lines.flatMap((line) => byLine.get(line) ?? []);
    const original = Map.groupBy(parts, (part) => part.setId);
    if (original.size < 2) continue;
    for (const group of original.values()) {
      const total = combine(group);
      if (!("kind" in total) || total.kind !== "netZero") continue;
      for (const part of group) closed.push(skippedFileRow(part, part.lines[0]!, part.symbol, "netZero", SKIP_REASONS.netZero));
    }
  }

  // Include all candidates of an unwritten position, even when it never
  // reached grouping or the group was rejected after resolving successfully.
  const lookups = new Map<number, Pick<LeftOutRow, "found" | "verified" | "keys">>();
  for (const position of file.positions) {
    if (writtenLines.has(position.lines[0]!)) continue;
    const result = resolutions.get(position.lookupSymbol);
    if (!result) continue;
    const found = "ticker" in result ? [result.ticker] : "choices" in result ? result.choices.map((option) => option.ticker) : result.evidence ? [result.evidence] : [];
    const lookup = {
      found, keys: "unavailable" in result ? result.unavailable : undefined,
      verified: "ticker" in result && !!resolvedListingIdentity(result.ticker).exchange && !positionMismatch(position, result.ticker),
    };
    for (const line of position.lines) lookups.set(line, lookup);
  }
  for (const item of [...file.ibkrZeroSummaries ?? [], ...file.ibkrSkippedGroups ?? []]) {
    const found = validation?.get(item.lookupSymbol) ?? [];
    const exchange = recognizedVenue(item.exchange);
    lookups.set(item.line, {
      found, verified: found.length === 1 && !!resolvedListingIdentity(found[0]!).exchange && !positionMismatch({ ...item, exchange }, found[0]!),
    });
  }
  const leftOut = [...skipped, ...closed].map((row): LeftOutRow => {
    for (const value of [row.symbol, row.ticker]) if (value) for (const key of symbolKeys(value)) symbols.add(key);
    return { row, couldBeAny: true, ...lookups.get(row.line) };
  });
  const matchOf = matchLeftOutRows(leftOut, known, file.positions, validation);
  const byTicker = new Map(known.filter((listing) => listing.held).map((listing) => [listing.ticker.metadata.ticker, listing]));
  const blocked = new Set(replaceBlockers.map((row) => row.line));
  for (const holding of holdings) {
    const { ticker } = holding.metadata;
    if (imported.has(ticker)) continue;
    if (hasMalformedExchange(holding)) {
      kept.push(holding);
      continue;
    }
    const match = matchOf(byTicker.get(ticker)!);
    if (!match && !symbolKeys(ticker).some((key) => symbols.has(key))) {
      removed.push(holding);
      continue;
    }
    kept.push(holding);
    if (match && !match.sure && !blocked.has(match.row.line)) {
      blocked.add(match.row.line);
      replaceBlockers.push({ ...match.row, reason: `this row could refer to ${ticker}. Check the saved identifiers before replacing holdings` });
    }
  }
  return { kept, removed, replaceBlockers };
}

/** A cost the holding had, read again from a file: the same unless it moved past rounding. */
export function sameCost(left: number, right: number): boolean {
  return Math.abs(left - right) <= 1e-9 * Math.max(1, Math.abs(left), Math.abs(right));
}

function withholdIncompleteSets(proposed: Map<PositionsImportRow, FilePosition[]>, skipped: SkippedFileRow[]) {
  // One failure blocks the entire parsed set, even if a different subgroup
  // has an unambiguous listing. An aggregate can span several sets, so carry
  // the block across shared totals before emitting any row.
  const blocked = new Map(skipped.filter((row) => !REPLACE_SAFE_SKIPS.has(row.kind)).map((row) => [row.setId, row]));
  if (!blocked.size) return;
  const bySet = new Map<number, PositionsImportRow[]>();
  for (const [row, parts] of proposed) {
    for (const part of parts) {
      const entries = bySet.get(part.setId) ?? [];
      entries.push(row);
      bySet.set(part.setId, entries);
    }
  }
  for (const [id, cause] of blocked) {
    for (const row of bySet.get(id) ?? []) {
      const parts = proposed.get(row);
      if (!parts) continue;
      proposed.delete(row);
      for (const part of parts) {
        if (!blocked.has(part.setId)) blocked.set(part.setId, cause);
        for (const line of part.lines) {
          skipped.push(skippedFileRow(part, line, part.symbol, "lookup",
            `skipped ${row.ticker.metadata.ticker} because line ${cause.line} could affect its total`));
        }
      }
    }
  }
}

/**
 * A whole, independently closed set with no cost basis cannot contribute
 * weights. Keep it from erasing a known cost on another set. Never discard
 * an offsetting subset, or a set split across listings or failed lookups.
 */
function contributingPositions(
  positions: FilePosition[], sets: ReadonlyMap<number, FilePosition[]>, skipped: SkippedFileRow[],
): FilePosition[] {
  const parts = Map.groupBy(positions, (part) => part.setId);
  if (parts.size === 1) return positions;
  const closed = new Set<number>();
  for (const [id, group] of parts) {
    if (group.length !== sets.get(id)!.length || group.every((part) => part.avgCost !== null)) continue;
    const total = combine(group);
    if ("kind" in total && total.kind === "netZero") closed.add(id);
  }
  if (!closed.size || closed.size === parts.size) return positions;
  return positions.filter((part) => {
    if (!closed.has(part.setId)) return true;
    for (const line of part.lines) {
      skipped.push(skippedFileRow(part, line, part.symbol, "netZero", SKIP_REASONS.netZero));
    }
    return false;
  });
}

/** Listing constraints, names and broker scopes belong to each lookup. Only combine the amounts. */
function combine(
  positions: readonly FilePosition[], setOrder?: ReadonlyMap<number, number>,
): ReturnType<typeof positionTotals> | { kind: SkipKind; reason: string } {
  if (positions.length === 1 && positions[0]!.shares !== 0) return positions[0]!;
  const currencies = new Set(positions.map((position) => position.currency ?? ""));
  if (currencies.size > 1) {
    return { kind: "currencies", reason: `the same listing in different currencies (${[...currencies].map((code) => code || "none").join(", ")})` };
  }
  const rows = positions.flatMap((position) => position.sourceRows);
  const totals = positionTotals(rows.sort((a, b) => a.line - b.line), setOrder);
  return totals.shares === 0 ? { kind: "netZero", reason: SKIP_REASONS.netZero } : totals;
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

function safeMalformedSnapshot(value: unknown): unknown {
  if (value === null || typeof value === "number" || typeof value === "boolean" || typeof value === "string") return value;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

/**
 * Capture by value so even an in-place metadata edit invalidates the preview.
 * A qualified key can mask a change to the exchange field, so check both.
 */
function listingState({ metadata }: TickerRecord): string {
  const savedExchange = portfolioExchange(metadata);
  return JSON.stringify([
    metadata.ticker,
    savedExchange === null ? { malformedExchange: safeMalformedSnapshot(metadata.exchange) } : canonicalExchange(savedExchange),
    metadata.currency,
    metadata.isin?.toUpperCase(),
    metadata.cusip?.toUpperCase(),
  ]);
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

const BROKER_VENUES: Record<string, string> = { HK: "HKEX", SG: "SGX", US: "US" };
const BROKER_VENUE_PREFIX = /^(HK|SG|US)\.(.+)$/;
const BROKER_VENUE_SUFFIX = /^(.+?)[. ](HK|SG|US)$/;

function stripVenueAlias(symbol: string, venue: string): { symbol: string; venue: string } {
  const suffixed = listingSuffixVenue(symbol, venue || undefined);
  if (suffixed) {
    const aliasVenue = portfolioVenue(suffixed.exchange) || suffixed.exchange;
    if (!venue || compatibleVenues(aliasVenue, venue)) return { symbol: suffixed.symbol.trim(), venue: aliasVenue };
  }
  const prefix = BROKER_VENUE_PREFIX.exec(symbol);
  if (prefix && (!venue || compatibleVenues(BROKER_VENUES[prefix[1]!]!, venue))) {
    return { symbol: prefix[2]!.trim(), venue: BROKER_VENUES[prefix[1]!]! };
  }
  const suffix = BROKER_VENUE_SUFFIX.exec(symbol);
  if (suffix && (!venue || compatibleVenues(BROKER_VENUES[suffix[2]!]!, venue))) {
    return { symbol: suffix[1]!.trim(), venue: BROKER_VENUES[suffix[2]!]! };
  }
  return { symbol, venue };
}

function malformedMatchKey(symbol: string, venue: string): string {
  const stripped = stripVenueAlias(symbol, venue);
  const effectiveVenue = venue || stripped.venue;
  const hk = !effectiveVenue || effectiveVenue === "HKEX"
    ? hongKongWorkingCode(stripped.symbol, "HKEX")
    : null;
  if (hk) return hk;
  return stripped.symbol
    .replace(/[.\-/\s]+PR(?=[.\-/\s]*[A-Z]{1,2}$)/, "P")
    .replace(/[.\-/\s]+WS(?=[.\-/\s]*[A-Z]?$)/, "WT")
    .replace(/[^A-Z0-9]/g, "");
}

/**
 * Whether a saved row with a malformed exchange could be the same security/venue
 * as an imported `(symbol, exchange)` listing. Only a stored key that unambiguously
 * names a different single known venue rules it out.
 */
function malformedSavedMayMatchVenue(saved: TickerRecord, symbol: string, exchange: string): boolean {
  if (!hasMalformedExchange(saved)) return false;
  const savedSymbol = parsePublicTickerKey(saved.metadata.ticker).symbol.trim().toUpperCase();
  const parsedWanted = parsePublicTickerKey(symbol);
  const wantedSymbol = parsedWanted.symbol.trim().toUpperCase();
  const venue = portfolioVenue(exchange) || portfolioVenue(parsedWanted.exchange);
  if (!savedSymbol || !wantedSymbol || keyRulesOutVenue(saved.metadata.ticker, venue)) return false;
  const left = malformedMatchKey(savedSymbol, venue);
  return !!left && left === malformedMatchKey(wantedSymbol, venue);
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
  const posSymbol = rawSymbol ? parsePublicTickerKey(rawSymbol).symbol.toUpperCase() : "";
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

/** Whether a ticker is saved without its listing venue: none, a broker's route (SMART), or only its market (US). */
function hasOpenVenue(ticker: TickerRecord): boolean {
  const saved = portfolioExchange(ticker.metadata);
  if (saved === null) return false;
  return !resolvedListingIdentity(ticker).exchange || ["US", "CN"].includes(portfolioVenue(saved));
}

/**
 * Match the same venue across provisional keys (e.g. `SAP` and `SAP:XETR` on `XETRA`),
 * while keeping different venues on the same bare key separate.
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

function positionMismatch(
  position: Pick<FilePosition, "ticker" | "isin" | "exchange" | "listingCurrency" | "sharedCurrency">,
  candidate: TickerRecord,
  resolvedCurrency?: string,
): string | null {
  const { ticker, currency, isin } = candidate.metadata;
  const exchange = portfolioExchange(candidate.metadata);
  if (exchange === null) return malformedExchangeError(ticker);
  if (position.isin && isin && position.isin !== isin.toUpperCase()) return `expected ISIN ${position.isin}, found ${isin}`;
  return listingMismatch(position, ticker, exchange, currency || resolvedCurrency);
}

/** Whether two listings are, or could be, on one venue in one currency. */
function sameVenueAndCurrency(left: TickerRecord, right: TickerRecord): boolean {
  const currency = ({ metadata }: TickerRecord) => resolveCurrencyUnit(metadata.currency ?? "").currency;
  return compatibleVenues(resolvedListingIdentity(left).exchange, resolvedListingIdentity(right).exchange)
    && (!currency(left) || !currency(right) || currency(left) === currency(right));
}

/**
 * Why a row's CUSIP cannot be the listing its symbol went to: it is checked against the listing's own, else
 * against the listings search has for a CUSIP saved under another symbol, else against that saved listing.
 */
function cusipMismatch(
  position: FilePosition, ticker: TickerRecord, saved: TickerRecord | null, savedByCusip: ReadonlyMap<string, readonly TickerRecord[]>,
  codeListings: ReadonlyMap<string, readonly TickerRecord[]> | undefined,
): string | null {
  for (const cusip of fileCusips(position)) {
    const known = savedCusip(ticker.metadata) ?? (saved && savedCusip(saved.metadata)) ?? savedCusip({ isin: position.isin ?? undefined });
    if (known === cusip) continue;
    if (known) return `expected CUSIP ${cusip}, found ${known}`;
    const owners = savedByCusip.get(cusip);
    if (!owners) continue;
    const listings = codeListings?.get(codeListingsKey(cusip));
    if (listings ? !couldBeOneOf(listings, ticker) : !owners.some((owner) => sameSecurityLine(owner, ticker))) {
      return `CUSIP ${cusip} is saved for ${owners[0]!.metadata.ticker}`;
    }
  }
  return null;
}

/** Rows that are a holding the import cannot count or place. The rest are other instruments, or add nothing. */
const UNCOUNTED_SKIPS: ReadonlySet<SkipKind> = new Set(["noShares", "noTicker", "wknOnly", "notSymbol", "badIsin", "bond"]);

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
function preserveSavedStateOnMatch(ticker: TickerRecord, saved: TickerRecord): TickerRecord {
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

function compareHoldings(
  holdings: readonly TickerRecord[], portfolioId: string, watchlists: ReadonlyMap<string, string>,
): HoldingComparison {
  const records = holdings.map(({ metadata }) => {
    const lots = metadata.positions.filter(lot => lot.portfolio === portfolioId);
    const shares = lots.reduce((total, lot) => total + signedPositionDirection(lot) * Math.abs(lot.shares), 0);
    const units = new Set(lots.map(lot => lotCostCurrency(lot, metadata.currency)));
    const listingCurrency = metadata.currency ?? "";
    // Never average across currencies, long and short lots, or missing costs.
    const costed = shares !== 0 && units.size === 1 && new Set(lots.map(lot => lot.multiplier)).size === 1 && lots.every(lot =>
      Number.isFinite(lot.avgCost) && signedPositionDirection(lot) === Math.sign(shares));
    const avgCost = costed ? lots.reduce((sum, lot) => sum + Math.abs(lot.shares) * lot.avgCost!, 0) / Math.abs(shares) : null;
    return {
      key: metadata.ticker, shares, lots: lots.length, avgCost, listingCurrency,
      currency: [...units].join("/") || listingCurrency, securityType: metadata.assetCategory ?? "",
      sources: lots.length ? [...new Set(lots.map(lot => lot.broker))] : ["manual"],
      watchlists: metadata.watchlists.map(id => watchlists.get(id) ?? id),
    };
  });
  const differs = (values: string[]) => new Set(values.filter(Boolean)).size > 1;
  return {
    records,
    differentCurrency: differs(records.map(row => row.listingCurrency)) || differs(records.map(row => row.currency)),
    differentSecurityType: differs(records.map(row => row.securityType)),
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
  watchlists = [],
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
  watchlists?: readonly Pick<Watchlist, "id" | "name">[];
  mode: PositionsImportMode;
  baseCurrency?: string;
  /** The listings chosen for positions with a choice, by their lookup key; null skips one. */
  picks?: ReadonlyMap<string, TickerRecord | null>;
}): PositionsImportPlan {
  const skipped: SkippedFileRow[] = [...file.skipped];
  const choices: PositionsImportChoice[] = [];
  const reviewed = new Map<string, string>();
  const reviewedListings = new Map<string, { saved: string | null; proposed: string }>();
  for (const ticker of holdings) {
    const state = holdingState(ticker, portfolio.id);
    if (state) reviewed.set(ticker.metadata.ticker, state);
  }
  holdings = holdings.filter((ticker) => ticker.metadata.portfolios.includes(portfolio.id));
  const blankHoldings = new Map<string, TickerRecord>();
  const heldSymbols = new Set<string>();
  const heldByKey = new Map(holdings.map((ticker) => [ticker.metadata.ticker, ticker] as const));
  const heldByListing = new Map<string, TickerRecord[]>();
  const watchlistNames = new Map(watchlists.map(list => [list.id, list.name]));
  const missingExchange = new Map<string, string>();
  for (const ticker of holdings) {
    if (hasMalformedExchange(ticker)) continue;
    const key = listingGroupKey(ticker);
    const { symbol } = resolvedListingIdentity(ticker);
    for (const key of symbolKeys(symbol)) heldSymbols.add(key);
    if (hasOpenVenue(ticker)) {
      blankHoldings.set(symbol, ticker);
      const hkCode = hongKongWorkingCode(symbol);
      if (hkCode) blankHoldings.set(hkCode, ticker);
      // Only a venue settles a class spelling, so BRK-B is kept apart from BRK.B until one is known.
      const spelling = `spelling:${squash(symbol)}`;
      if (!blankHoldings.has(spelling)) blankHoldings.set(spelling, ticker);
    }
    const held = heldByListing.get(key);
    if (held) held.push(ticker);
    else heldByListing.set(key, [ticker]);
  }
  // A mismatch can reject a row before it joins an import group. Share the same
  // comparison across all skipped lines for the listing, including those early exits.
  const duplicates = new Map<string, { reason: string; comparison?: HoldingComparison }>();
  const duplicateFor = (key: string, ticker: TickerRecord) => {
    const held = heldByListing.get(key);
    if (!held || held.length < 2) return;
    const { symbol, exchange } = resolvedListingIdentity(ticker);
    const hk = exchange === "HKEX";
    const id = hk ? `${key}:${resolveCurrencyUnit(ticker.metadata.currency ?? "").currency}` : key;
    const existing = duplicates.get(id);
    if (existing) return existing;
    // Hong Kong counters can share an issuer and ISIN across trading currencies.
    const matches = hk ? held.filter(row => sameVenueAndCurrency(row, ticker)) : held;
    if (hk) {
      const currencies = new Set(matches.map(row => resolveCurrencyUnit(row.metadata.currency ?? "").currency));
      if (matches.length < 2 || (currencies.has("HKD") && currencies.has("CNY"))) {
        return { reason: `Check the trading currency of ${symbol} on HKEX before importing.` };
      }
    }
    const issue = {
      reason: `Multiple holdings match ${symbol} on ${exchange}.`,
      comparison: compareHoldings(matches, portfolio.id, watchlistNames),
    };
    duplicates.set(id, issue);
    return issue;
  };
  // Combine pre-lookup saved rows across all portfolios/watchlists with target holdings.
  const savedByKey = new Map<string, TickerRecord>();
  for (const ticker of savedTickers ?? savedTickersByMap.get(resolutions) ?? []) {
    savedByKey.set(ticker.metadata.ticker, ticker);
  }
  for (const ticker of holdings) {
    if (!savedByKey.has(ticker.metadata.ticker)) savedByKey.set(ticker.metadata.ticker, ticker);
  }
  // An ISIN can trade on several venues. Without a live ISIN answer, only a
  // saved listing of that security can verify a symbol lookup automatically.
  const savedListingsByIsin = new Map<string, Map<string, TickerRecord>>();
  const savedByCusip = new Map<string, TickerRecord[]>();
  const malformedSaved: TickerRecord[] = [];
  for (const ticker of savedByKey.values()) {
    if (hasMalformedExchange(ticker)) {
      malformedSaved.push(ticker);
      continue;
    }
    const cusip = savedCusip(ticker.metadata);
    if (cusip) savedByCusip.set(cusip, [...savedByCusip.get(cusip) ?? [], ticker]);
    const isin = ticker.metadata.isin?.toUpperCase();
    if (!isin) continue;
    const listings = savedListingsByIsin.get(isin) ?? new Map<string, TickerRecord>();
    listings.set(listingGroupKey(ticker), ticker);
    savedListingsByIsin.set(isin, listings);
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
  const lookupFailures: { position: FilePosition; candidate?: TickerRecord }[] = [];
  // Keep rejected candidates in the Flex venue and scope checks without importing them.
  const ibkrVenues = new Map<string, (string | null)[]>();
  const recordVenues = (position: FilePosition, ticker: TickerRecord) => {
    if (file.layout !== "ibkr" && !position.ibkrEvidence?.length && !position.ibkrLotVenues?.length && !position.ibkrSymbolVenues?.length) return;
    const key = listingGroupKey(ticker);
    const venues = ibkrVenues.get(key) ?? [];
    venues.push(position.exchange, ...(position.ibkrLotVenues ?? []), ...(position.ibkrSymbolVenues ?? []));
    ibkrVenues.set(key, venues);
  };
  const unresolvedIbkrPositions: { position: FilePosition; resolvedTickers: readonly TickerRecord[] }[] = [];
  const rejectedListings = new Map<string, SkippedFileRow>();
  const unresolved: { position: FilePosition; rows: SkippedFileRow[]; choices?: readonly TickerRecord[]; keys?: readonly string[] }[] = [];
  const reject = (
    position: FilePosition, row: SkippedFileRow, resolvedTickers: readonly TickerRecord[], keys?: readonly string[], twoSecurities?: boolean,
  ) => {
    if (row.kind === "lookup" && resolvedTickers.length === 1) {
      const ticker = resolvedTickers[0]!;
      const comparison = duplicateFor(listingGroupKey(ticker), ticker)?.comparison;
      if (comparison) row.comparison = comparison;
    }
    let rows = position.sourceRows.map(({ line, cusip }) => ({ ...row, line, ...(cusip ? { cusip } : {}) }));
    skipped.push(...(position.conflict ?? rows));
    if (position.ibkrEvidence?.length) unresolvedIbkrPositions.push({ position, resolvedTickers });
    // A row that names one security by symbol and another by CUSIP could belong to the total of either.
    if (twoSecurities) rows = rows.flatMap((named) => [named, { ...named, symbol: null, ticker: undefined, isin: undefined, description: undefined }]);
    // Offered choices narrow the possible listings. A contradictory hit is
    // only Flex evidence, so match the file's own constraints in that case.
    unresolved.push({ position, rows, keys, choices: row.kind === "lookup" || !resolvedTickers.length ? undefined : resolvedTickers });
  };
  // Offsetting rows can contribute to an open listing, but never claim their own storage key.
  const sets = Map.groupBy(file.positions, (position) => position.setId);
  const resolvedZeros = zeroSummaryResolutions ?? zeroSummaryResolutionsByMap.get(resolutions);
  // Capture parser order (identifier, then first compatible set) before
  // processing open positions first. Only the final multi-set sum needs it.
  const setOrder = new Map([...sets.keys()].map((id, index) => [id, index]));
  const openFirst = file.positions.toSorted((a, b) => Number(a.shares === 0) - Number(b.shares === 0));
  for (const position of openFirst) {
    let resolution = resolutions.get(position.lookupSymbol);
    if (position.isin && resolution && "ticker" in resolution && resolution.isinFallback) {
      const { ticker, isinFallback, isinElsewhere } = resolution;
      const saved = savedListingsByIsin.get(position.isin);
      const known = saved?.has(listingGroupKey(ticker));
      // One ISIN can have a listing on each venue, and on one venue a counter in each currency (0700 and 80700), so
      // only another line of the venue and currency contradicts a listing that search leaves out.
      const contradicts = (other: TickerRecord) => !isinElsewhere || sameVenueAndCurrency(other, ticker);
      const mismatch = positionMismatch(position, ticker)
        ?? (!known && saved && [...saved.values()].some(contradicts) ? `ISIN ${position.isin} is saved for a different listing` : null);
      if (mismatch) {
        resolution = { error: `${ticker.metadata.ticker}: ${mismatch}`, evidence: ticker };
      } else if (!known && isinFallback === "symbol") {
        recordVenues(position, ticker);
        resolution = {
          choices: [{ ticker, detail: listingChoiceDetail(ticker.metadata) }],
          reason: `Could not verify ISIN ${position.isin} for ${ticker.metadata.ticker}. Confirm the listing before importing.`,
        };
      }
    }
    // Only a whole closed set can be skipped before validation. An offsetting
    // subset still supplies absolute cost weights and can fail its own lookup.
    if (!position.conflict && position.shares === 0 && sets.get(position.setId)!.length === 1) {
      const candidates = !resolution ? [] : "ticker" in resolution ? [resolution.ticker]
        : "choices" in resolution ? resolution.choices.map((option) => option.ticker)
        : resolution.evidence ? [resolution.evidence] : [];
      const pick = picks?.get(position.lookupSymbol);
      const selected = pick && candidates.includes(pick) ? [pick] : candidates;
      if (!selected.some((ticker) => groups.has(listingGroupKey(ticker)))) {
        for (const line of position.lines) {
          skipped.push(skippedFileRow(position, line, position.symbol, "netZero", SKIP_REASONS.netZero));
        }
        if (position.ibkrEvidence?.length) unresolvedIbkrPositions.push({ position, resolvedTickers: candidates });
        continue;
      }
    }
    const line = position.lines[0]!;
    // Two positions of one ISIN on different listings go by their own keys, so the two never read alike.
    const label = position.lookupSymbol.includes("@") ? position.lookupSymbol : position.symbol;
    if (!resolution || "error" in resolution) {
      const evidence = resolution?.evidence;
      if (evidence) recordVenues(position, evidence);
      lookupFailures.push({ position, candidate: evidence });
      reject(position, skippedFileRow(position, line, label, "lookup", resolution?.error ?? "not looked up"),
        evidence ? [evidence] : [], resolution?.unavailable);
      continue;
    }
    let ticker: TickerRecord;
    let notes: readonly string[] = [];
    let fromChoice = false;
    if ("choices" in resolution) {
      const pick = picks?.get(position.lookupSymbol);
      const picked = pick && !resolution.choices.some((option) => option.ticker === pick) ? undefined : pick;
      choices.push({
        setId: position.setId, key: position.lookupSymbol, label, description: position.description, shares: position.shares, line,
        reason: resolution.reason, options: resolution.choices, picked,
      });
      if (!picked) {
        // Skipped until a listing is chosen, and when one is skipped: either way the portfolio would not hold what the file does.
        reject(position, skippedFileRow(position, line, label,
          picked === null ? "skipChoice" : "choose", picked === null ? "no listing chosen" : resolution.reason),
          resolution.choices.map((option) => option.ticker), resolution.unavailable);
        continue;
      }
      ticker = picked;
      fromChoice = true;
    } else {
      ticker = resolution.ticker;
      notes = resolution.notes ?? [];
    }
    // Independent lookups can claim the same bare key for different venues.
    // Group by resolved listing (symbol + venue) before assigning storage keys.
    const groupKey = listingGroupKey(ticker);
    const held = heldByListing.get(groupKey);
    // Only a unique alias can stand in for a missing key. With several, validate the
    // resolved listing itself and let the comparison below explain the refusal.
    const matchedHolding = held?.length === 1 ? held[0]! : held?.find(row => row.metadata.ticker === ticker.metadata.ticker) ?? null;
    // Other portfolios reserve their exact storage key, never a spelling alias in the target.
    const saved = savedByKey.get(ticker.metadata.ticker);
    const matchedSaved = matchedHolding ?? (saved && listingGroupKey(saved) === groupKey ? saved : null);
    recordVenues(position, ticker);
    const identity = resolvedListingIdentity(ticker);
    const unknownVenue = !identity.exchange && !matchedHolding
      && (saved || symbolKeys(identity.symbol).some((key) => heldSymbols.has(key)));
    const conflict = positionMismatch(position, ticker)
      ?? (unknownVenue ? "cannot identify the saved listing without an exchange" : null)
      ?? (matchedSaved && positionMismatch(position, matchedSaved, ticker.metadata.currency));
    if (conflict) {
      lookupFailures.push({ position, candidate: ticker });
      reject(position, skippedFileRow(position, line, label, "lookup", `${ticker.metadata.ticker}: ${conflict}`), [ticker]);
      continue;
    }
    const cusipConflict = cusipMismatch(position, ticker, matchedSaved, savedByCusip, resolvedZeros);
    if (cusipConflict) {
      reject(position, skippedFileRow(position, line, label, "lookup", `${ticker.metadata.ticker}: ${cusipConflict}`),
        [ticker], undefined, true);
      continue;
    }
    if (position.conflict) {
      // Keep the resolved venue, but do not reserve a storage key for rejected rows.
      rejectedListings.set(groupKey, position.conflict[0]!);
      skipped.push(...position.conflict);
      if (position.ibkrEvidence?.length) unresolvedIbkrPositions.push({ position, resolvedTickers: [ticker] });
      continue;
    }
    let group = groups.get(groupKey);
    if (!group) {
      group = { ticker, positions: [], notes: [], choiceOnly: fromChoice, matchedHolding, matchedSaved };
      groups.set(groupKey, group);
    } else {
      if (group.choiceOnly && !fromChoice) {
        // Prefer the directly resolved ticker over a choice candidate for the same listing.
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
    layout: file.layout, mode, error, rows: [], skipped, removed: [], kept: [], replaceBlockers: [], choices, reviewed, reviewedListings,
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
  for (const { position, candidate } of lookupFailures) {
    if (candidate && hasMalformedExchange(candidate)) {
      return failPlan(malformedExchangeError(candidate.metadata.ticker));
    }
    if (malformedSaved.length > 0) {
      const blocker = malformedSavedBlockerForPosition(position, malformedSaved);
      if (blocker) {
        return failPlan(malformedExchangeError(blocker.metadata.ticker));
      }
    }
  }
  // Validate ownership against target holdings across all import groups:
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
  for (const [base, allGroups] of groupsBySymbol) {
    const namesBase = (saved: TickerRecord, exchange: string) => !!exchange && importListingIdentity(saved.metadata.ticker, exchange).symbol === base;
    const spelled = blankHoldings.get(`spelling:${squash(base)}`);
    const blankSaved = blankHoldings.get(base)
      ?? (spelled && allGroups.some((group) => namesBase(spelled, resolvedListingIdentity(group.ticker).exchange)) ? spelled : undefined);
    if (!blankSaved) continue;
    // A saved market (US) rules out a listing elsewhere, and names its own row when that is what was resolved.
    const market = portfolioVenue(blankSaved.metadata.exchange);
    const symbolGroups = !market ? allGroups : allGroups.filter((group) => group.matchedHolding !== blankSaved
      && compatibleVenues(market, resolvedListingIdentity(group.ticker).exchange));
    if (!symbolGroups.length) continue;
    if (symbolGroups.length === 1) {
      const group = symbolGroups[0]!;
      const { exchange } = resolvedListingIdentity(group.ticker);
      // Treat different padding as a possible match only for a Hong Kong code.
      if (namesBase(blankSaved, exchange)) {
        missingExchange.set(listingGroupKey(group.ticker),
          `Saved ticker ${blankSaved.metadata.ticker} has no listing exchange. Confirm its exchange before importing.`);
      }
      continue;
    }
    const hasBlankGroup = symbolGroups.some((g) => !resolvedListingIdentity(g.ticker).exchange);
    const venues = [...new Set(symbolGroups.map((g) => resolvedListingIdentity(g.ticker).exchange).filter(Boolean))].sort();
    if (venues.length < 2 && !(venues.length >= 1 && hasBlankGroup)) continue;
    const venueList = hasBlankGroup ? [...venues, "unspecified exchange"] : venues;
    return failPlan(
      `Saved ticker ${blankSaved.metadata.ticker} has no listing exchange, so the import cannot tell which ${base} listing (${venueList.join(", ")}) owns it. Set the exchange on ${blankSaved.metadata.ticker} and import again.`,
    );
  }
  // Resolve provisional storage-key collisions across distinct venues against ALL saved rows
  // (not only target holdings) without cloning lots, memberships, watchlists, or other saved state.
  const claimedKeys = new Set<string>(savedByKey.keys());
  const assignQualifiedKey = (group: PlanGroup): string | null => {
    const { symbol, exchange } = resolvedListingIdentity(group.ticker);
    if (!symbol || !exchange) return `Cannot assign an occupied key to ${symbol} without a listing exchange.`;
    const qualified = publicTickerKey(symbol, exchange);
    const existingQualified = savedByKey.get(qualified);
    if (existingQualified) {
      if (hasMalformedExchange(existingQualified)) return malformedExchangeError(existingQualified.metadata.ticker);
      const existingExchange = resolvedListingIdentity(existingQualified).exchange;
      if (!existingExchange || existingExchange !== exchange) {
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
      if (hasMalformedExchange(saved)) return failPlan(malformedExchangeError(finalKey));
      const savedExchange = resolvedListingIdentity(saved).exchange;
      const groupExchange = resolvedListingIdentity(group.ticker).exchange;
      if (savedExchange && groupExchange && savedExchange !== groupExchange) {
        return failPlan(
          `Saved ticker ${finalKey} belongs to ${savedExchange}, not ${groupExchange}, so the import cannot safely write both under ${finalKey}.`,
        );
      }
    }
    finalOwners.set(finalKey, group);
  }
  // Check IBKR venue and scope guards for every resolved group carrying IBKR evidence,
  // regardless of whether another header section preceded the IBKR section in the file.
  const ibkrGroups = [...groups.values()].filter((group) => file.layout === "ibkr"
    || group.positions.some((p) => !!(p.ibkrEvidence?.length || p.ibkrLotVenues?.length || p.ibkrSymbolVenues?.length)));
  for (const venues of ibkrVenues.values()) {
    if (conflictingIbkrVenues(venues)) {
      return failPlan(IBKR_VENUE_CONFLICT);
    }
  }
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
  const known = new Map<PlanGroup | TickerRecord, KnownListing>();
  const written = new Set<TickerRecord>();
  for (const group of groups.values()) {
    const saved = group.matchedHolding ?? group.matchedSaved;
    if (saved) written.add(saved);
    known.set(group, knownListing(group.ticker, !!group.matchedHolding, saved, group.positions));
  }
  const held = new Set(holdings);
  for (const ticker of new Set([...holdings, ...savedByKey.values()])) {
    if (!written.has(ticker) && !hasMalformedExchange(ticker)) known.set(ticker, knownListing(ticker, held.has(ticker)));
  }
  // A listing still to be chosen already says whose the codes beside it are.
  for (const { position, choices } of unresolved) for (const ticker of choices ?? []) known.set(ticker, knownListing(ticker, false, null, [position]));
  // A row left out can be more of a listing about to be written, which would then get a partial total. Replace
  // already stops for all but the kinds it can leave behind.
  const groupOf = new Map([...groups.values()].map((group) => [known.get(group)!, group]));
  const leftOut: LeftOutRow[] = file.skipped.filter((row) => UNCOUNTED_SKIPS.has(row.kind) && (mode === "merge" || REPLACE_SAFE_SKIPS.has(row.kind)))
    .map((row) => ({ row, couldBeAny: row.kind === "noShares" }));
  if (mode === "merge") {
    for (const { position, rows, choices, keys } of unresolved) {
      if (!position.conflict && position.shares === 0 && sets.get(position.setId)!.length === 1) continue;
      // Flex can identify distinct contracts even when a choice includes the same quote.
      const evidence = position.ibkrEvidence;
      const contracts = evidence?.length && evidence.every((row) => row.conid) ? new Set(evidence.map((row) => row.conid)) : null;
      const except = (listing: KnownListing) => {
        const parts = groupOf.get(listing)?.positions;
        // Different subgroups of one set are handled with the set.
        return !!parts && (parts.some((part) => part.setId === position.setId) || (!!contracts && parts.every((part) => !!part.ibkrEvidence?.length
          && part.ibkrEvidence.every((row) => row.conid && !contracts.has(row.conid)))));
      };
      for (const row of rows) leftOut.push({ row, couldBeAny: true, choices, keys, except });
    }
  }
  const moreOf = matchLeftOutRows(leftOut, [...known.values()], file.positions, resolvedZeros);
  const proposed = new Map<PositionsImportRow, FilePosition[]>();
  for (const [key, group] of groups) {
    // A qualified key can have a different saved owner from the provisional bare key.
    const isins = new Set(group.positions.flatMap((position) => position.isin ?? []));
    const duplicate = duplicateFor(key, group.ticker);
    const ambiguity = duplicate?.reason ?? missingExchange.get(key)
      ?? (isins.size > 1 ? `Conflicting ISINs for ${group.ticker.metadata.ticker}.` : null)
      ?? group.positions.map((position) => positionMismatch(position, group.ticker)
        ?? cusipMismatch(position, group.ticker, group.matchedSaved, savedByCusip, resolvedZeros)).find(Boolean);
    if (ambiguity) {
      for (const position of group.positions) {
        const skippedRow = skippedFileRow(position, position.lines[0]!, position.symbol, "lookup", ambiguity);
        if (duplicate?.comparison) skippedRow.comparison = duplicate.comparison;
        skipped.push(skippedRow);
      }
      continue;
    }
    const partialLine = moreOf(known.get(group)!)?.row.line;
    const contributing = contributingPositions(group.positions, sets, skipped);
    const combined = rejectedListings.get(key) ?? (partialLine
      ? { kind: "lookup" as const, reason: `skipped ${group.ticker.metadata.ticker} because line ${partialLine} could affect its total` }
      : combine(contributing, setOrder));
    if ("reason" in combined) {
      for (const position of contributing) {
        for (const line of position.lines) {
          skipped.push(skippedFileRow(position, line, position.symbol, combined.kind, combined.reason));
        }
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
      for (const position of contributing) {
        skipped.push(skippedFileRow(position, position.lines[0]!, position.symbol, "lookup",
          "the file gives no cost and the existing lots cannot share one cost"));
      }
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
    proposed.set({
      symbols: [...new Set(contributing.map((position) => position.symbol))],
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
    }, contributing);
  }
  if (mode === "merge") withholdIncompleteSets(proposed, skipped);
  const rows = [...proposed.keys()];
  skipped.sort((left, right) => left.line - right.line);
  const { kept, removed, replaceBlockers } = replacementHoldings(
    mode === "replace" ? holdings : [], rows, skipped, file, resolutions, resolvedZeros, [...known.values()],
  );
  for (const ticker of [...rows.map((row) => row.ticker), ...removed]) {
    const key = ticker.metadata.ticker;
    const saved = heldByKey.get(key) ?? savedByKey.get(key);
    reviewedListings.set(key, { saved: saved ? listingState(saved) : null, proposed: listingState(ticker) });
  }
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
    removed,
    kept,
    replaceBlockers,
    choices,
    reviewed,
    reviewedListings,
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
  const changedListing = (proposed: TickerRecord, ticker: TickerRecord | undefined) => {
    const reviewed = plan.reviewedListings.get(proposed.metadata.ticker);
    if (!reviewed || listingState(proposed) !== reviewed.proposed) return true;
    const identity = ticker ? listingState(ticker) : null;
    // Accept a retry after the import itself filled in missing listing metadata.
    return identity !== reviewed.saved && identity !== reviewed.proposed;
  };
  for (const row of plan.rows) {
    const key = row.ticker.metadata.ticker;
    const ticker = now(key);
    if (changedListing(row.ticker, ticker)) {
      stale.add(key);
      continue;
    }
    const state = holdingState(ticker, portfolioId);
    if (state === read(key)) continue;
    if (!row.unchanged && ticker && state === holdingState(setManualPortfolioPosition(ticker, portfolioId, rowPosition(row)).ticker, portfolioId)) continue;
    stale.add(key);
  }
  for (const holding of plan.removed) {
    const key = holding.metadata.ticker;
    const ticker = now(key);
    const state = holdingState(ticker, portfolioId);
    if (state !== null && (changedListing(holding, ticker) || state !== read(key))) stale.add(key);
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
  { portfolioId, config, holdings, current, persisted }: {
    portfolioId: string;
    config: AppConfig;
    /** The portfolio's holdings as they are now. */
    holdings: readonly TickerRecord[];
    /** A saved listing as it is now, by its key. */
    current: (key: string) => TickerRecord | null | undefined;
    /** Fresh repository contents when the app also has an in-memory view. */
    persisted?: ReadonlyMap<string, TickerRecord>;
  },
): { tickers: TickerRecord[]; config: AppConfig | null } {
  if (plan.error) throw new Error(plan.error);
  if (plan.mode === "replace") {
    const refusal = replaceRefusal(plan);
    if (refusal) throw new Error(refusal);
  }
  const held = new Map(holdings.map((ticker) => [ticker.metadata.ticker, ticker] as const));
  // Apply to the same records we checked, including the absence of a free key.
  const destinations = new Map([...plan.reviewedListings.keys()].map((key) => [key, current(key) ?? held.get(key)]));
  const inMemory = (key: string) => destinations.get(key);
  const stale = stalePositionsImportHoldings(plan, portfolioId, held, inMemory);
  if (stale.length > 0) throw new StalePositionsImportError(stale);
  const now = persisted ? (key: string) => persisted.get(key) : inMemory;
  if (persisted) {
    const savedHoldings = new Map([...persisted].filter(([, ticker]) => ticker.metadata.portfolios.includes(portfolioId)));
    const changed = stalePositionsImportHoldings(plan, portfolioId, savedHoldings, now);
    if (changed.length > 0) throw new StalePositionsImportError(changed);
  }
  for (const row of plan.rows) {
    const live = now(row.ticker.metadata.ticker);
    if (live && hasMalformedExchange(live)) throw new Error(malformedExchangeError(live.metadata.ticker));
  }
  const empty = !hasOpenPortfolioPositions(portfolioId, holdings);
  const tickers: TickerRecord[] = [];
  for (const row of plan.rows) {
    if (row.unchanged) continue;
    const saved = now(row.ticker.metadata.ticker);
    const ticker = saved ? preserveSavedStateOnMatch(row.ticker, saved) : row.ticker;
    tickers.push(setManualPortfolioPosition(ticker, portfolioId, rowPosition(row)).ticker);
  }
  let next = config;
  for (const holding of plan.removed) {
    const saved = now(holding.metadata.ticker);
    if (saved) {
      const result = removeTickerFromPortfolio(saved, portfolioId);
      if (result.changed) tickers.push(result.ticker);
    }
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
