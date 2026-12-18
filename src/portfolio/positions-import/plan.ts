/**
 * What importing a broker's positions export into a manual portfolio does, worked out before anything
 * is saved, so the CLI and the app can show it first: each position the file holds with the listing its symbol resolved to, what is skipped and why, and in replace mode the holdings that go.
 */
import { compatibleVenues, portfolioVenue } from "../../utils/portfolio-venue";
import { stableStringify } from "../../utils/hash";
import type { AppConfig } from "../../types/config";
import type { Portfolio, PositionCostFx, TickerRecord } from "../../types/ticker";
import { canonicalExchange, isUsEquityExchange } from "../../utils/exchanges";
import { getManualPortfolioPositionPrefill, lotCostCurrency, lotCostFx, manualPortfolioLots } from "../manual-lots";
import {
  adoptFirstPositionCurrency,
  clearPortfolioTargetWeights,
  hasOpenPortfolioPositions,
  removeTickerFromPortfolio,
  resolveManualPositionCurrency,
  setManualPortfolioPosition,
} from "../mutations";
import { brokerVenueCodes } from "./listing";
import { isUsBrokerLayout, readIsin, type FilePosition, type PositionsFile, type PositionsLayoutId, type SkipKind, type SkippedFileRow } from "./parse";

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
    for (const key of new Set(positionListingKeys(position))) holders.set(key, [...holders.get(key) ?? [], position]);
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

/** Missing is a wildcard for a valid venue; malformed metadata matches only itself, never crashes a replace. */
function sameVenueValue(left: unknown, right: unknown): boolean {
  const leftText = typeof left === "string";
  const rightText = typeof right === "string";
  if (leftText && rightText) return compatibleVenues(left, right);
  if (leftText) return right == null;
  if (rightText) return left == null;
  return Object.is(left ?? null, right ?? null);
}

function sameOptionalText(one: unknown, two: unknown): boolean {
  const oneText = typeof one === "string";
  const twoText = typeof two === "string";
  if (oneText && twoText) return !one.trim() || !two.trim() || one.trim().toUpperCase() === two.trim().toUpperCase();
  if (oneText) return !one.trim() || two == null;
  if (twoText) return !two.trim() || one == null;
  return Object.is(one ?? null, two ?? null);
}

function sameListing(left: TickerRecord, right: TickerRecord): boolean {
  const a = left.metadata;
  const b = right.metadata;
  return sameVenueValue(a.exchange, b.exchange) && sameOptionalText(a.currency, b.currency) && sameOptionalText(a.isin, b.isin);
}

/** Keep the live row and its lots. Only fill missing listing information
 * from the preview after verifying both versions still agree. */
function enrichedListing(saved: TickerRecord, resolved: TickerRecord): TickerRecord {
  const prior = saved.metadata;
  const found = resolved.metadata;
  if (Object.is(prior.exchange, found.exchange) && Object.is(prior.currency, found.currency) && Object.is(prior.isin, found.isin)) return saved;
  const venue = typeof prior.exchange === "string" || prior.exchange == null ? portfolioVenue(prior.exchange as string | null | undefined) : null;
  const specific = typeof found.exchange === "string" || found.exchange == null ? portfolioVenue(found.exchange as string | null | undefined) : null;
  const exchange = venue !== null && (!venue || venue === "US" || venue === "CN") && specific && specific !== "US" && specific !== "CN"
    ? found.exchange : prior.exchange;
  const currency = typeof prior.currency === "string" && prior.currency.trim() ? prior.currency : found.currency || prior.currency;
  const isin = typeof prior.isin === "string" && prior.isin.trim() ? prior.isin : found.isin || prior.isin;
  if (exchange === prior.exchange && currency === prior.currency && isin === prior.isin) return saved;
  return { ...saved, metadata: { ...prior, exchange, currency, isin } };
}

export interface PositionsImportPlan {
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
  // A fallback for a missing Tradegate listing cannot absorb a separate
  // position the file explicitly reports on that fallback venue.
  const venues = new Set(positions.map((position) => brokerVenueCodes(position.exchange)[0]));
  if (venues.has("TRADEGATE") && (venues.has("XETRA") || venues.has("FWB2"))) {
    return { kind: "lookup", reason: "distinct trading venues resolve to one listing" };
  }
  const isins = new Set(positions.map((position) => position.isin).filter(Boolean));
  if (isins.size > 1) return { kind: "lookup", reason: "conflicting ISINs resolve to one listing" };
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

function heldShares(ticker: TickerRecord | undefined, portfolioId: string): number | null {
  if (!ticker?.metadata.portfolios.includes(portfolioId)) return null;
  return ticker.metadata.positions
    .filter((position) => position.portfolio === portfolioId)
    .reduce((sum, position) => sum + (position.side === "short" && position.shares > 0 ? -position.shares : position.shares), 0);
}

/**
 * The import, worked out: `resolutions` maps each of the file's symbols to
 * its listing, `holdings` are the portfolio's tickers as they are now.
 */
export function buildPositionsImportPlan({
  file,
  resolutions,
  portfolio,
  holdings,
  mode,
  baseCurrency,
  picks,
}: {
  file: PositionsFile;
  resolutions: ReadonlyMap<string, ImportSymbolResolution>;
  portfolio: Portfolio;
  holdings: readonly TickerRecord[];
  mode: PositionsImportMode;
  baseCurrency?: string;
  /** The listings chosen for positions with a choice, by their lookup key; null skips one. */
  picks?: ReadonlyMap<string, TickerRecord | null>;
}): PositionsImportPlan {
  const skipped: SkippedFileRow[] = [...file.skipped];
  const choices: PositionsImportChoice[] = [];
  const conflicts = new Set<string>();
  const groups = new Map<string, { ticker: TickerRecord; positions: FilePosition[]; notes: string[] }>();
  for (const position of file.positions) {
    const resolution = resolutions.get(position.lookupSymbol);
    const line = position.lines[0]!;
    // Two positions of one ISIN on different listings go by their own keys, so the two never read alike.
    const label = position.lookupSymbol.includes("@") ? position.lookupSymbol : position.symbol;
    if (!resolution || "error" in resolution) {
      skipped.push({ line, label, reason: resolution?.error ?? "not looked up", kind: "lookup", symbol: position.symbol });
      continue;
    }
    let ticker: TickerRecord;
    let notes: readonly string[] = [];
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
        continue;
      }
      if (!resolution.choices.some((option) => option.ticker === picked)) {
        skipped.push({ line, label, reason: "listing choice is out of date", kind: "lookup", symbol: position.symbol });
        continue;
      }
      ticker = picked;
    } else {
      ticker = resolution.ticker;
      notes = resolution.notes ?? [];
    }
    const key = ticker.metadata.ticker;
    const group = groups.get(key) ?? { ticker, positions: [], notes: [] };
    if (!sameListing(group.ticker, ticker)) conflicts.add(key);
    else group.ticker = enrichedListing(group.ticker, ticker);
    group.positions.push(position);
    for (const note of notes) if (!group.notes.includes(note)) group.notes.push(note);
    groups.set(key, group);
  }
  const held = new Map(holdings.map((ticker) => [ticker.metadata.ticker, ticker] as const));
  const rows: PositionsImportRow[] = [];
  for (const [key, group] of groups) {
    const holding = held.get(key);
    if (conflicts.has(key) || (holding && !sameListing(holding, group.ticker))) {
      for (const position of group.positions) {
        skipped.push({ line: position.lines[0]!, label: position.symbol, reason: "conflicting listings share a ticker", kind: "lookup", symbol: position.symbol });
      }
      continue;
    }
    const combined = combine(group.positions);
    if ("reason" in combined) {
      for (const position of group.positions) {
        skipped.push({ line: position.lines[0]!, label: position.symbol, reason: combined.reason, kind: combined.kind, symbol: position.symbol });
      }
      continue;
    }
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
    const exchange = canonicalExchange(group.ticker.metadata.exchange);
    // A US account's symbol on another market is a different line of the company, or another company.
    if (isUsBrokerLayout(file.layout) && exchange && !isUsEquityExchange(exchange)) {
      notes.push(`listed on ${exchange}, not in the US; check it is the one the account holds`);
    }
    rows.push({
      symbols: [...new Set(group.positions.map((position) => position.symbol))],
      ticker: holding ? enrichedListing(holding, group.ticker) : group.ticker,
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
  return {
    layout: file.layout,
    mode,
    rows,
    skipped,
    removed: unlisted.filter((ticker) => !kept.includes(ticker)),
    kept,
    replaceBlockers: skipped.filter((row) => !REPLACE_SAFE_SKIPS.has(row.kind)),
    choices,
  };
}

/**
 * Why a replace is refused, or null when it can go ahead: the rows that would
 * leave the portfolio short of the file. `merge` says how to merge instead.
 */
export function replaceRefusal(plan: PositionsImportPlan, merge = "Merge instead"): string | null {
  const rows = plan.replaceBlockers;
  if (rows.length === 0) return null;
  const labels = [...new Set(rows.map((row) => row.label))];
  const named = labels.length > 6 ? `${labels.slice(0, 5).join(", ")} and ${labels.length - 5} more` : labels.join(", ");
  const count = rows.length === 1 ? "1 of the file's positions" : `${rows.length} of the file's positions`;
  // Positions waiting on a listing choice are fixed by choosing, not by editing the file; one skipped, by not skipping it.
  const choosing = rows.every((row) => row.kind === "choose" || row.kind === "skipChoice");
  const skippedChoice = rows.some((row) => row.kind === "skipChoice");
  const fix = !choosing ? `fix ${rows.length === 1 ? "that row" : "those rows"} and import again`
    : skippedChoice ? rows.length === 1 ? "choose a listing for it rather than skip it" : "choose a listing for each, skipping none"
      : rows.length === 1 ? "choose its listing" : "choose their listings";
  return `Replace needs every position in the file, and ${count} could not be imported (${named}). ${merge}, or ${fix}.`;
}

/** Apply exactly the reviewed changes. Equal snapshots leave each original lot intact. */
export function applyPositionsImportPlan(
  plan: PositionsImportPlan,
  { portfolioId, config, holdings, current }: {
    portfolioId: string;
    config: AppConfig;
    holdings: readonly TickerRecord[];
    current: (key: string) => TickerRecord | null | undefined;
  },
): { tickers: TickerRecord[]; config: AppConfig | null } {
  if (plan.mode === "replace") {
    const refusal = replaceRefusal(plan);
    if (refusal) throw new Error(refusal);
  }
  // Removals need the same stale-preview protection as updates.
  function checkedTicker(preview: TickerRecord, held: boolean): TickerRecord {
    const saved = current(preview.metadata.ticker);
    if (!saved) {
      if (held) throw new Error("The holding was removed. Preview the file again.");
      return preview;
    }
    if (!sameListing(saved, preview)
      || stableStringify(saved.metadata.positions) !== stableStringify(preview.metadata.positions)
      || saved.metadata.portfolios.includes(portfolioId) !== held) {
      throw new Error("The listing or its positions changed. Preview the file again.");
    }
    return enrichedListing(saved, preview);
  }
  const empty = !hasOpenPortfolioPositions(portfolioId, holdings);
  const tickers: TickerRecord[] = [];
  for (const row of plan.rows) {
    const ticker = checkedTicker(row.ticker, row.heldShares !== null);
    if (row.unchanged) continue;
    tickers.push(setManualPortfolioPosition(ticker, portfolioId, {
      shares: row.shares,
      avgCost: row.avgCost,
      currency: row.currency,
      ...(row.dateAcquired ? { dateAcquired: row.dateAcquired } : {}),
      costFx: row.costFx,
    }).ticker);
  }
  let next = config;
  for (const holding of plan.removed) {
    const result = removeTickerFromPortfolio(checkedTicker(holding, true), portfolioId);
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
