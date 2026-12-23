import { listingSuffixVenue } from "../../sources/listing-symbols";
import { resolveCurrencyUnit } from "../../utils/currency-units";
import { parsePublicTickerKey } from "../../utils/exchanges";
import { PositionsFileError } from "./cells";
import { compareIbkrScope, conflictingIbkrScopePair, contradictoryIbkrRollup, dedupeIbkrScopeEvidence, IbkrScopeIndex, ibkrScopeKey, ibkrScopeKeyWithoutSection, type IbkrRowScope, type IbkrScopeEvidence, type IbkrScopeWorkBudget } from "./ibkr-scope";
import { conflictingIbkrVenues, IBKR_VENUE_CONFLICT, ibkrVenue, ibkrVenueIdentity, specificIbkrVenue } from "./listing";
import { isMarketWideIbkrVenue, type FilePosition, type IbkrRowInfo, type ReadRow, type Section } from "./rows";

/** A skipped zero-share IBKR summary row retained only for read-only listing resolution and overlap validation. */
export interface IbkrZeroSummary {
  setId: number;
  lookupSymbol: string;
  symbol: string;
  ticker: string | null;
  normSymbol: string | null;
  isin: string | null;
  conid: string | null;
  exchange: string | null;
  currency: string | null;
  venues: string[];
  listingCurrency: string | null;
  sharedCurrency?: boolean;
  scope: IbkrRowScope;
  line: number;
}

/** A skipped nonzero IBKR merge group (e.g. netted to zero across accounts) retained only for overlap validation. */
export interface IbkrSkippedGroup {
  setId: number;
  lookupSymbol: string;
  symbol: string;
  ticker: string | null;
  isin: string | null;
  exchange: string | null;
  currency: string | null;
  listingCurrency: string | null;
  sharedCurrency?: boolean;
  evidence: IbkrScopeEvidence[];
  line: number;
}

export const zeroSummariesByPositions = new WeakMap<readonly FilePosition[], readonly IbkrZeroSummary[]>();
export const skippedGroupsByPositions = new WeakMap<readonly FilePosition[], readonly IbkrSkippedGroup[]>();

/** Validation-only zero-share IBKR summaries parsed alongside a `PositionsFile.positions` array. */
export function zeroSummariesForPositions(positions: readonly FilePosition[]): readonly IbkrZeroSummary[] | undefined {
  return zeroSummariesByPositions.get(positions);
}

/** Validation-only skipped nonzero IBKR groups (such as net-zero merges) parsed alongside `PositionsFile.positions`. */
export function skippedGroupsForPositions(positions: readonly FilePosition[]): readonly IbkrSkippedGroup[] | undefined {
  return skippedGroupsByPositions.get(positions);
}

/** Bound raw IBKR scope rows before reconciliation so pathological multi-lot exports fail fast with guidance. */
export const MAX_IBKR_SCOPE_ROWS = 25_000;

/** Bound distinct validation-only IBKR zero-summary lookups so closed-position tails never trigger uncapped lookups. */
export const MAX_IBKR_ZERO_SUMMARY_LOOKUPS = 1000;

/** Deduplication key for read-only listing resolution of a validation-only IBKR zero summary. */
export function ibkrZeroLookupKey(
  zero: Pick<IbkrZeroSummary, "isin" | "ticker" | "symbol" | "exchange" | "listingCurrency" | "sharedCurrency" | "currency">,
): string {
  return zero.isin
    ? JSON.stringify(["isin", zero.isin, zero.exchange, zero.listingCurrency, !!zero.sharedCurrency, zero.currency, zero.ticker])
    : JSON.stringify(["sym", zero.ticker ?? zero.symbol, zero.exchange]);
}

/** Normalized CSV file symbols for one IBKR row (empty for ISIN-only rows). */
export function normalizedIbkrFileSymbols(
  normSymbol: string | null,
  ticker: string | null,
  symbol: string,
  isin: string | null,
): string[] {
  const raw = [
    ...(normSymbol ? [normSymbol] : []),
    ...(ticker ? [ticker] : []),
    ...(symbol && symbol !== isin ? [symbol] : []),
  ];
  const out = new Set<string>();
  for (const value of raw) {
    const base = parsePublicTickerKey(value).symbol.toUpperCase();
    if (!base) continue;
    out.add(base);
    const suffixed = listingSuffixVenue(base)?.symbol.toUpperCase();
    if (suffixed) out.add(suffixed);
  }
  return [...out].sort();
}

export interface IbkrLotVenues {
  /** All listing constraints, including market-wide labels, for the destination check. */
  constraints: string[];
  /** Only a specific exchange can separate an unqualified summary from a conflicting listing. */
  splitVenue: string | undefined;
}

export type IbkrReadRow = ReadRow & { ibkr: IbkrRowInfo };

export function filterIbkrDetailRows(section: Section): Section {
  const { header, records } = section;
  if (header.layout !== "ibkr" || header.detailColumn < 0) return section;
  return { ...section, records: records.filter(({ cells }) => /^(?:summary|lot|-+|n\/a)?$/i.test(cells[header.detailColumn] ?? "")) };
}

export function ibkrInstrumentKey(row: IbkrReadRow): string {
  return JSON.stringify([row.isin, row.ibkr.normSymbol, row.ibkr.primaryCurrency, row.listingCurrency]);
}

export function sameIbkrInstrument(a: IbkrReadRow, b: IbkrReadRow): boolean {
  if (a.ibkr.conid && b.ibkr.conid && a.ibkr.conid !== b.ibkr.conid) return false;
  if (a.isin !== b.isin) return false;
  if (a.ibkr.normSymbol !== b.ibkr.normSymbol) return false;
  if (!a.isin && !a.ibkr.normSymbol) return false;
  if (a.ibkr.primaryCurrency !== b.ibkr.primaryCurrency) return false;
  if (a.listingCurrency !== b.listingCurrency) return false;
  return true;
}

export function ibkrRowVenueConstraints(row: IbkrReadRow): string[] {
  const venues: string[] = [];
  const raw = ibkrVenue(row.ibkr.rawExchange);
  if (raw) venues.push(raw);
  const sym = ibkrVenue(row.ibkr.symbolVenue);
  if (sym && !venues.includes(sym)) venues.push(sym);
  return venues;
}

export function ibkrVenueSignature(venues: readonly string[]): string {
  if (venues.length === 0) return "";
  return [...new Set(venues.map(ibkrVenueIdentity))].sort().join("\0");
}

export function pushToMapList<K, V>(map: Map<K, V[]>, key: K, value: V): void {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}

export function canRollupIbkrScope(scope: IbkrRowScope): boolean {
  return !scope.fieldConflict && (!!scope.accountId || !scope.accountColPresent);
}

export function sameScopeLotBucketKey(scope: IbkrRowScope): string {
  const implicitSingle = !scope.accountId && !scope.accountAlias && !scope.accountColPresent;
  return JSON.stringify([scope.accountId, implicitSingle, scope.model, scope.modelPresent]);
}

export function rowToIbkrScopeEvidence(
  row: IbkrReadRow,
  scope: IbkrRowScope,
  extraVenues?: readonly string[],
): IbkrScopeEvidence {
  const rawVenues = extraVenues?.length
    ? [...ibkrRowVenueConstraints(row), ...extraVenues]
    : ibkrRowVenueConstraints(row);
  const venues = [...new Set(rawVenues.map(ibkrVenueIdentity))].sort();
  const rawCurrency = row.listingCurrency ?? row.currency;
  const currency = rawCurrency ? resolveCurrencyUnit(rawCurrency).currency : null;
  return {
    scope,
    venues,
    isin: row.isin ? row.isin.toUpperCase() : null,
    conid: row.ibkr.conid,
    currency: currency || null,
    symbols: normalizedIbkrFileSymbols(row.ibkr.normSymbol, row.ticker, row.symbol, row.isin),
  };
}

/**
 * Reconciles proven same-scope SUMMARY/LOT rollups within one IBKR section using
 * linear exact-scope matching (checking venue conflicts and duplicate/zero summaries
 * BEFORE building summary-to-lot lists) and multi-level indexed overlap detection.
 * Conflicting venues on a same-scope rollup throw immediately (preserving #3506);
 * contradictory lot totals/directions (including zero summaries paired with non-zero lots) or
 * ambiguous account/model overlaps on compatible venues are reported for atomic refusal.
 * Per-scope identity evidence (including missing fields) for every suppressed lot is preserved.
 */
export function reconcileIbkrSection(
  rows: readonly IbkrReadRow[],
  lotVenues: Map<number, IbkrLotVenues>,
  coveredLotEvidence: Map<number, IbkrScopeEvidence[]>,
  rollupCounter: { next: number },
  budget: IbkrScopeWorkBudget,
): { suppressedLines: Set<number>; scopeConflict: boolean } {
  const suppressedLines = new Set<number>();
  let scopeConflict = false;
  for (const entries of Map.groupBy(rows, ibkrInstrumentKey).values()) {
    if (entries.length < 2) continue;
    const summaries: IbkrReadRow[] = [];
    const lots: IbkrReadRow[] = [];
    const blanks: IbkrReadRow[] = [];
    for (const row of entries) {
      if (row.ibkr.scope.level === "summary") summaries.push(row);
      else if (row.ibkr.scope.level === "lot") lots.push(row);
      else blanks.push(row);
    }
    // Pure LOT-only or pure zero-SUMMARY buckets never roll up or conflict within a section.
    if (summaries.length === 0 && blanks.length === 0) continue;
    if (lots.length === 0 && blanks.length === 0 && summaries.every((summary) => summary.shares === 0)) continue;

    // Phase 1: Match proven same-scope SUMMARY <-> LOT rollups in O(S + L) without S * L expansion.
    const coveredBySummary = new Map<IbkrReadRow, IbkrReadRow[]>();
    const lotOwner = new Map<IbkrReadRow, IbkrReadRow>();
    if (summaries.length > 0 && lots.length > 0) {
      const summariesByBucket = new Map<string, IbkrReadRow[]>();
      for (const summary of summaries) {
        if (!canRollupIbkrScope(summary.ibkr.scope)) continue;
        pushToMapList(summariesByBucket, sameScopeLotBucketKey(summary.ibkr.scope), summary);
      }
      const lotsByBucket = new Map<string, IbkrReadRow[]>();
      for (const lot of lots) {
        if (!canRollupIbkrScope(lot.ibkr.scope)) continue;
        pushToMapList(lotsByBucket, sameScopeLotBucketKey(lot.ibkr.scope), lot);
      }
      const checkSummaryLotGroup = (groupSummaries: readonly IbkrReadRow[], groupLots: readonly IbkrReadRow[]) => {
        if (groupSummaries.length === 0 || groupLots.length === 0) return;
        const lotVenueIds = new Set<string>();
        for (const lot of groupLots) {
          for (const venue of ibkrRowVenueConstraints(lot)) lotVenueIds.add(ibkrVenueIdentity(venue));
        }
        const lotVenuesArr = [...lotVenueIds];
        if (lotVenuesArr.length > 1 && conflictingIbkrVenues(lotVenuesArr)) {
          throw new PositionsFileError(IBKR_VENUE_CONFLICT, "venues");
        }
        const seenSummaryVenues = new Set<string>();
        for (const summary of groupSummaries) {
          const sVenues = ibkrRowVenueConstraints(summary);
          if (sVenues.length === 0) continue;
          const sig = ibkrVenueSignature(sVenues);
          if (seenSummaryVenues.has(sig)) continue;
          seenSummaryVenues.add(sig);
          if (conflictingIbkrVenues([...sVenues, ...lotVenuesArr])) {
            throw new PositionsFileError(IBKR_VENUE_CONFLICT, "venues");
          }
        }
        // Multiple summaries or a zero summary matching nonzero lots on compatible venues always conflicts;
        // detect before building any summary-to-lot list.
        if (scopeConflict) return;
        if (groupSummaries.length > 1) {
          scopeConflict = true;
          return;
        }
        const summary = groupSummaries[0]!;
        if (summary.shares === 0) {
          scopeConflict = true;
          return;
        }
        for (const lot of groupLots) {
          const existing = lotOwner.get(lot);
          if (existing) {
            if (existing !== summary) {
              scopeConflict = true;
              return;
            }
            continue;
          }
          lotOwner.set(lot, summary);
          pushToMapList(coveredBySummary, summary, lot);
        }
      };

      for (const [bucketKey, bucketSummaries] of summariesByBucket) {
        const bucketLots = lotsByBucket.get(bucketKey);
        if (!bucketLots?.length) continue;
        const sByAlias = new Map<string, IbkrReadRow[]>();
        const sNullAlias: IbkrReadRow[] = [];
        for (const s of bucketSummaries) {
          if (s.ibkr.scope.accountAlias) pushToMapList(sByAlias, s.ibkr.scope.accountAlias, s);
          else sNullAlias.push(s);
        }
        const lByAlias = new Map<string, IbkrReadRow[]>();
        const lNullAlias: IbkrReadRow[] = [];
        for (const l of bucketLots) {
          if (l.ibkr.scope.accountAlias) pushToMapList(lByAlias, l.ibkr.scope.accountAlias, l);
          else lNullAlias.push(l);
        }
        const aliasKeys = new Set([...sByAlias.keys(), ...lByAlias.keys()]);
        const aliasPairs: [readonly IbkrReadRow[], readonly IbkrReadRow[]][] = [];
        if (aliasKeys.size <= 1) {
          aliasPairs.push([bucketSummaries, bucketLots]);
        } else {
          for (const [alias, sAlias] of sByAlias) {
            const lAlias = lByAlias.get(alias);
            if (lAlias?.length) aliasPairs.push([sAlias, lAlias]);
          }
          if (sNullAlias.length > 0) aliasPairs.push([sNullAlias, bucketLots]);
          const sNonNullAlias = bucketSummaries.filter((s) => !!s.ibkr.scope.accountAlias);
          if (lNullAlias.length > 0 && sNonNullAlias.length > 0) aliasPairs.push([sNonNullAlias, lNullAlias]);
        }
        for (const [sList, lList] of aliasPairs) {
          const sByConid = new Map<string, IbkrReadRow[]>();
          const sNullConid: IbkrReadRow[] = [];
          for (const s of sList) {
            if (s.ibkr.conid) pushToMapList(sByConid, s.ibkr.conid, s);
            else sNullConid.push(s);
          }
          const lByConid = new Map<string, IbkrReadRow[]>();
          const lNullConid: IbkrReadRow[] = [];
          for (const l of lList) {
            if (l.ibkr.conid) pushToMapList(lByConid, l.ibkr.conid, l);
            else lNullConid.push(l);
          }
          if (sNullConid.length > 0) checkSummaryLotGroup(sNullConid, lList);
          if (lNullConid.length > 0) checkSummaryLotGroup(sList, lNullConid);
          for (const [conid, conidLots] of lByConid) {
            const exactSummaries = sByConid.get(conid);
            if (exactSummaries?.length) checkSummaryLotGroup(exactSummaries, conidLots);
          }
        }
      }
    }
    if (!scopeConflict) {
      for (const [summary, coveredLots] of coveredBySummary) {
        if (contradictoryIbkrRollup(summary.shares, coveredLots.map((lot) => lot.shares))) {
          scopeConflict = true;
          break;
        }
      }
    }
    if (scopeConflict) continue;

    // Phase 2: Indexed non-rollup scope overlap detection (Account -> Model -> Level -> Conid -> Venue).
    const effectiveVenuesCache = new Map<IbkrReadRow, string[]>();
    const effectiveVenues = (row: IbkrReadRow): string[] => {
      const cached = effectiveVenuesCache.get(row);
      if (cached) return cached;
      const covered = coveredBySummary.get(row);
      const venues = covered
        ? [...new Set([...ibkrRowVenueConstraints(row), ...covered.flatMap(ibkrRowVenueConstraints)].map(ibkrVenueIdentity))]
        : ibkrRowVenueConstraints(row).map(ibkrVenueIdentity);
      effectiveVenuesCache.set(row, venues);
      return venues;
    };

    const dedupeRows = (list: readonly IbkrReadRow[], maxPerKey = 1): IbkrReadRow[] => {
      const seen = new Map<string, number>();
      const out: IbkrReadRow[] = [];
      for (const row of list) {
        const key = `${ibkrScopeKey(row.ibkr.scope)}\0${row.ibkr.conid ?? ""}\0${ibkrVenueSignature(effectiveVenues(row))}`;
        const count = seen.get(key) ?? 0;
        if (count >= maxPerKey) continue;
        seen.set(key, count + 1);
        out.push(row);
      }
      return out;
    };
    const compactRows = [
      ...dedupeRows(summaries.filter((s) => s.shares !== 0), 2),
      ...dedupeRows(summaries.filter((s) => s.shares === 0), 1),
      ...dedupeRows(lots, 1),
      ...dedupeRows(blanks, 1),
    ];
    const index = new IbkrScopeIndex<number>();
    const indexedSpecs = compactRows.map((row) => ({
      scope: row.ibkr.scope,
      isZero: row.shares === 0,
      conid: row.ibkr.conid,
      specificVenue: specificIbkrVenue(effectiveVenues(row)),
    }));
    for (let i = 0; i < compactRows.length; i += 1) index.add(indexedSpecs[i]!, i);

    for (let i = 0; i < compactRows.length; i += 1) {
      const a = compactRows[i]!;
      const conflict = index.someCandidate(indexedSpecs[i]!, budget, (j) => {
        if (j <= i) return false;
        const b = compactRows[j]!;
        if (a.shares === 0 && b.shares === 0) return false;
        if (!sameIbkrInstrument(a, b)) return false;
        const aLevel = a.ibkr.scope.level;
        const bLevel = b.ibkr.scope.level;
        if (((aLevel === "summary" && bLevel === "lot") || (aLevel === "lot" && bLevel === "summary"))
          && compareIbkrScope(a.ibkr.scope, b.ibkr.scope) === "same") {
          return false;
        }
        return conflictingIbkrScopePair(a.ibkr.scope, b.ibkr.scope)
          && !conflictingIbkrVenues([...effectiveVenues(a), ...effectiveVenues(b)]);
      });
      if (conflict) {
        scopeConflict = true;
        break;
      }
    }
    if (scopeConflict) continue;

    // Phase 3: Commit proven rollups and preserve per-scope identity evidence for suppressed lots.
    for (const [summary, coveredLots] of coveredBySummary) {
      const rollupId = rollupCounter.next;
      rollupCounter.next += 1;
      summary.ibkr.scope = { ...summary.ibkr.scope, rollupId };
      const hints = coveredLots.flatMap(ibkrRowVenueConstraints);
      const rollupVenues = [...new Set([...ibkrRowVenueConstraints(summary), ...hints].map(ibkrVenueIdentity))];
      const lotEvidence: IbkrScopeEvidence[] = [];
      for (const lot of coveredLots) {
        suppressedLines.add(lot.line);
        lotEvidence.push(rowToIbkrScopeEvidence(lot, { ...lot.ibkr.scope, rollupId }, rollupVenues));
      }
      coveredLotEvidence.set(summary.line, dedupeIbkrScopeEvidence(lotEvidence));
      if (!hints.length) continue;
      const constraints = [...new Set(hints.map(ibkrVenueIdentity))];
      const specific = hints.find((venue) => !isMarketWideIbkrVenue(venue));
      const splitVenue = ibkrVenue(summary.ibkr.rawExchange) ? undefined : specific;
      lotVenues.set(summary.line, { constraints, splitVenue });
    }
  }
  return { suppressedLines, scopeConflict };
}

export function hasCrossSectionIbkrScopeConflict(
  rows: readonly IbkrReadRow[],
  lotVenues: ReadonlyMap<number, IbkrLotVenues>,
  coveredLotEvidence: ReadonlyMap<number, IbkrScopeEvidence[]>,
  budget: IbkrScopeWorkBudget,
): boolean {
  for (const entries of Map.groupBy(rows, ibkrInstrumentKey).values()) {
    if (entries.length < 2) continue;
    const firstSection = entries[0]!.ibkr.scope.section;
    if (entries.every((row) => row.ibkr.scope.section === firstSection)) continue;

    // Expand surviving rows + suppressed lots into per-scope evidence, capping identical
    // non-section signatures to at most 2 distinct sections without losing any cross-section conflict.
    const exactSeen = new Map<string, number>();
    const sectionsByBase = new Map<string, Set<number>>();
    const items: { evidence: IbkrScopeEvidence; isZero: boolean }[] = [];
    const pushItem = (evidence: IbkrScopeEvidence, isZero: boolean) => {
      const identity = JSON.stringify([evidence.venues, evidence.isin, evidence.conid, evidence.currency, evidence.symbols, isZero ? 0 : 1]);
      const baseKey = `${ibkrScopeKeyWithoutSection(evidence.scope)}\0${identity}`;
      let sections = sectionsByBase.get(baseKey);
      if (!sections) {
        sections = new Set<number>();
        sectionsByBase.set(baseKey, sections);
      }
      if (!sections.has(evidence.scope.section)) {
        if (sections.size >= 2) return;
        sections.add(evidence.scope.section);
      }
      const exactKey = `${ibkrScopeKey(evidence.scope)}\0${identity}`;
      const count = exactSeen.get(exactKey) ?? 0;
      const limit = evidence.scope.level === "summary" && !isZero ? 2 : 1;
      if (count >= limit) return;
      exactSeen.set(exactKey, count + 1);
      items.push({ evidence, isZero });
    };
    for (const row of entries) {
      pushItem(rowToIbkrScopeEvidence(row, row.ibkr.scope, lotVenues.get(row.line)?.constraints), row.shares === 0);
      for (const lotEv of coveredLotEvidence.get(row.line) ?? []) pushItem(lotEv, false);
    }

    const index = new IbkrScopeIndex<number>();
    const indexedSpecs = items.map(({ evidence, isZero }) => ({
      scope: evidence.scope,
      isZero,
      conid: evidence.conid,
      specificVenue: specificIbkrVenue(evidence.venues),
    }));
    for (let i = 0; i < items.length; i += 1) index.add(indexedSpecs[i]!, i);

    for (let i = 0; i < items.length; i += 1) {
      const a = items[i]!;
      const conflict = index.someCandidate(indexedSpecs[i]!, budget, (j) => {
        if (j <= i) return false;
        const b = items[j]!;
        if (a.isZero && b.isZero) return false;
        if (a.evidence.scope.section === b.evidence.scope.section) return false;
        if (a.evidence.conid && b.evidence.conid && a.evidence.conid !== b.evidence.conid) return false;
        if (conflictingIbkrVenues([...a.evidence.venues, ...b.evidence.venues])) return false;
        return conflictingIbkrScopePair(a.evidence.scope, b.evidence.scope);
      });
      if (conflict) return true;
    }
  }
  return false;
}
