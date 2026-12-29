/**
 * Account and model scope semantics for Interactive Brokers Open Positions exports
 * (Activity Flex Queries and Activity Statements).
 *
 * In IBKR exports, `ClientAccountID` uniquely identifies an account, while `AccountAlias` / `AcctAlias`
 * is an optional user-defined label (blank when unset and not guaranteed unique across accounts).
 * The `Model` column names a TWS portfolio model when populated, but a blank or omitted `Model` is
 * overloaded: it can denote either a consolidated account-wide view covering named models or an
 * Independent (non-model) holding. Therefore only proven same-scope rollups reconcile `SUMMARY` and
 * `LOT` rows (and only when lot directions and totals are consistent with the summary), proven distinct
 * accounts or named models are retained, and ambiguous or contradictory overlaps are refused atomically.
 */

export type IbkrDetailLevel = "summary" | "lot" | null;

export interface IbkrRowScope {
  level: IbkrDetailLevel;
  accountId: string | null;
  accountAlias: string | null;
  accountColPresent: boolean;
  model: string | null;
  modelPresent: boolean;
  fieldConflict: boolean;
  section: number;
  /** Unique id linking one reconciled SUMMARY and its own suppressed LOT rows. */
  rollupId?: number;
}

type IbkrScopeRelation = "same" | "distinct" | "ambiguous";

export const IBKR_SCOPE_CONFLICT =
  "Ambiguous or contradictory summary and lot overlap across IBKR account or model scopes. Export one level of detail, or use one section with consistent ClientAccountID and Model columns (or split by account or model).";

/** Compare account scope between two IBKR rows without guessing across mixed or non-unique labels. */
function compareIbkrAccount(a: IbkrRowScope, b: IbkrRowScope): IbkrScopeRelation {
  if (a.fieldConflict || b.fieldConflict) return "ambiguous";
  if (a.accountId && b.accountId) {
    if (a.accountId !== b.accountId) return "distinct";
    // One account cannot carry two different non-empty aliases in one snapshot.
    if (a.accountAlias && b.accountAlias && a.accountAlias !== b.accountAlias) return "ambiguous";
    return "same";
  }
  // Mixing ClientAccountID with alias-only or unscoped rows cannot prove identity or distinctness.
  if (a.accountId || b.accountId) return "ambiguous";
  if (a.accountAlias && b.accountAlias) {
    // Equal alias-only labels do not prove one account because separate IBKR accounts can share an alias.
    // Distinct non-empty aliases in one snapshot identify distinct accounts.
    return a.accountAlias === b.accountAlias ? "ambiguous" : "distinct";
  }
  // An unaliased IBKR account exports a blank alias, so blank/omitted vs named alias is ambiguous.
  if (a.accountAlias || b.accountAlias) return "ambiguous";
  // If an account column was exported but left blank, blank rows do not prove one account.
  if (a.accountColPresent || b.accountColPresent) return "ambiguous";
  // Neither header has any account column: same implicit account only within one header section.
  return a.section === b.section ? "same" : "ambiguous";
}

/** Compare model scope between two IBKR rows; blank or omitted Model never proves coverage of a named model. */
function compareIbkrModel(a: IbkrRowScope, b: IbkrRowScope): IbkrScopeRelation {
  if (a.fieldConflict || b.fieldConflict) return "ambiguous";
  if (a.model && b.model) {
    return a.model === b.model ? "same" : "distinct";
  }
  if (a.model || b.model) return "ambiguous";
  // Omitting the Model column does not prove a blank Model cell (a query can filter a model without exporting the column).
  if (a.modelPresent !== b.modelPresent) return "ambiguous";
  return "same";
}

/** Combined account and model relation for two IBKR rows of the same instrument or listing. */
export function compareIbkrScope(a: IbkrRowScope, b: IbkrRowScope): IbkrScopeRelation {
  if (a.fieldConflict || b.fieldConflict) return "ambiguous";
  const account = compareIbkrAccount(a, b);
  if (account === "distinct") return "distinct";
  const model = compareIbkrModel(a, b);
  if (model === "distinct") return "distinct";
  if (account === "ambiguous" || model === "ambiguous") return "ambiguous";
  return "same";
}

/**
 * Whether a same-scope SUMMARY and its LOT rows contradict each other in direction or total size.
 * Valid single or multiple partial lots in the same direction with |sum(lots)| <= |summary| are allowed.
 */
export function contradictoryIbkrRollup(summaryShares: number, lotShares: readonly number[]): boolean {
  const dir = Math.sign(summaryShares);
  let lotSum = 0;
  for (const qty of lotShares) {
    if (Math.sign(qty) !== dir) return true;
    lotSum += qty;
  }
  const tolerance = 1e-9 * Math.max(1, Math.abs(summaryShares), Math.abs(lotSum));
  return Math.abs(lotSum) > Math.abs(summaryShares) + tolerance;
}

/**
 * Whether two IBKR row scopes on the same instrument or resolved listing have an unsafe
 * summary/lot (or duplicate summary) overlap that cannot be reconciled or summed safely.
 * Excludes only the proven summary/lot rollup pair itself (same rollupId).
 */
export function conflictingIbkrScopePair(a: IbkrRowScope, b: IbkrRowScope): boolean {
  const hasSummary = a.level === "summary" || b.level === "summary";
  const hasLot = a.level === "lot" || b.level === "lot";
  const hasBlankLevel = a.level === null || b.level === null;
  if (!hasSummary && !hasLot) return false;
  // Individual tax lots in a LOT-only export never roll up into one another.
  if (!hasSummary && !hasBlankLevel) return false;
  if (a.rollupId !== undefined && a.rollupId === b.rollupId
    && ((a.level === "summary" && b.level === "lot") || (a.level === "lot" && b.level === "summary"))) {
    return false;
  }
  const relation = compareIbkrScope(a, b);
  if (relation === "distinct") return false;
  // Any non-distinct SUMMARY+LOT pair outside its own proven rollup, or any mix with blank LevelOfDetail, is unsafe.
  if ((hasSummary && hasLot) || hasBlankLevel) return true;
  // Both rows are SUMMARY: duplicate same-scope summaries, ambiguous accounts, or cross-section blank-vs-named summaries overlap.
  // Within one SUMMARY-only section of the same account, blank Model (Independent) and named Model are valid Models=All output.
  if (relation === "same") return true;
  if (compareIbkrAccount(a, b) === "ambiguous") return true;
  return a.section !== b.section;
}

const MAX_IBKR_SCOPE_PAIR_CHECKS = 250_000;

const IBKR_SCOPE_WORK_LIMIT =
  "The IBKR file has too many overlapping account, model, or contract scopes to validate safely. Export one level of detail, filter out closed zero positions, or split the file by account.";

export class IbkrScopeWorkLimitError extends Error {
  constructor() {
    super(IBKR_SCOPE_WORK_LIMIT);
    this.name = "IbkrScopeWorkLimitError";
  }
}

export class IbkrScopeWorkBudget {
  private used = 0;

  constructor(readonly limit = MAX_IBKR_SCOPE_PAIR_CHECKS) {}

  step(): void {
    this.used += 1;
    if (this.used > this.limit) throw new IbkrScopeWorkLimitError();
  }
}

/** Per-row / per-scope CSV identity evidence preserved through merged positions and suppressed lots. */
export interface IbkrScopeEvidence {
  scope: IbkrRowScope;
  /** File-declared listing venue constraints for this row (canonicalized via ibkrVenueIdentity). */
  venues: string[];
  /** File-declared ISIN on this row, or null when missing. */
  isin: string | null;
  /** File-declared Conid on this row, or null when missing. */
  conid: string | null;
  /** File-declared listing/cost currency (major unit) on this row, or null when missing. */
  currency: string | null;
  /** Normalized file symbols for this row (empty for ISIN-only rows). */
  symbols: string[];
}

export interface IbkrIndexedScope {
  scope: IbkrRowScope;
  isZero: boolean;
  conid: string | null;
  /** Canonical non-market-wide venue (`portfolioVenue` excluding "", "US", "CN"), or null when open/wildcard. */
  specificVenue: string | null;
}

export function ibkrScopeKey(scope: IbkrRowScope): string {
  return JSON.stringify([
    scope.level,
    scope.accountId,
    scope.accountAlias,
    scope.accountColPresent,
    scope.model,
    scope.modelPresent,
    scope.fieldConflict,
    scope.section,
    scope.rollupId ?? null,
  ]);
}

export function ibkrScopeKeyWithoutSection(scope: IbkrRowScope): string {
  return JSON.stringify([
    scope.level,
    scope.accountId,
    scope.accountAlias,
    scope.accountColPresent,
    scope.model,
    scope.modelPresent,
    scope.fieldConflict,
    scope.rollupId ?? null,
  ]);
}

/**
 * Deduplicates identical per-scope identity evidence without losing any conflict semantics
 * or missing-field distinctions: within one section, identical LOT / blank-level evidence
 * keeps 1 copy and identical SUMMARY evidence keeps up to 2 copies (so duplicate summaries
 * still self-conflict); across repeated headers, at most 2 distinct sections per identical
 * non-section signature are retained (guaranteeing section !== other.section for any query).
 */
export function dedupeIbkrScopeEvidence(entries: readonly IbkrScopeEvidence[]): IbkrScopeEvidence[] {
  if (entries.length <= 1) return [...entries];
  const exactCounts = new Map<string, number>();
  const sectionsByBase = new Map<string, Set<number>>();
  const out: IbkrScopeEvidence[] = [];
  for (const entry of entries) {
    const venues = [...entry.venues].sort();
    const symbols = [...entry.symbols].sort();
    const identity = JSON.stringify([venues, entry.isin, entry.conid, entry.currency, symbols]);
    const baseKey = `${ibkrScopeKeyWithoutSection(entry.scope)}\0${identity}`;
    let sections = sectionsByBase.get(baseKey);
    if (!sections) {
      sections = new Set<number>();
      sectionsByBase.set(baseKey, sections);
    }
    if (!sections.has(entry.scope.section)) {
      if (sections.size >= 2) continue;
      sections.add(entry.scope.section);
    }
    const exactKey = `${ibkrScopeKey(entry.scope)}\0${identity}`;
    const seen = exactCounts.get(exactKey) ?? 0;
    const limit = entry.scope.level === "summary" ? 2 : 1;
    if (seen >= limit) continue;
    exactCounts.set(exactKey, seen + 1);
    out.push(entry);
  }
  return out;
}

type LevelKind = "nzSummary" | "zSummary" | "lot" | "blank";

function levelKindOf(scope: IbkrRowScope, isZero: boolean): LevelKind {
  if (scope.level === "summary") return isZero ? "zSummary" : "nzSummary";
  if (scope.level === "lot") return "lot";
  return "blank";
}

function compatibleLevelKinds(kind: LevelKind): readonly LevelKind[] {
  switch (kind) {
    case "nzSummary": return ["nzSummary", "zSummary", "lot", "blank"];
    case "zSummary": return ["nzSummary", "lot", "blank"];
    case "lot": return ["nzSummary", "zSummary", "blank"];
    case "blank": return ["nzSummary", "zSummary", "lot"];
  }
}

class VenueLeaf<T> {
  private readonly byVenue = new Map<string, T[]>();
  private readonly wildcard: T[] = [];

  add(specificVenue: string | null, item: T): void {
    if (specificVenue !== null) {
      const list = this.byVenue.get(specificVenue);
      if (list) list.push(item);
      else this.byVenue.set(specificVenue, [item]);
    } else {
      this.wildcard.push(item);
    }
  }

  copyInto(target: VenueLeaf<T>): void {
    for (const [venue, list] of this.byVenue) {
      for (const item of list) target.add(venue, item);
    }
    for (const item of this.wildcard) target.add(null, item);
  }

  some(specificVenue: string | null, budget: IbkrScopeWorkBudget, predicate: (item: T) => boolean): boolean {
    const scan = (list: readonly T[]): boolean => {
      for (const item of list) {
        budget.step();
        if (predicate(item)) return true;
      }
      return false;
    };
    if (specificVenue !== null) {
      const exact = this.byVenue.get(specificVenue);
      if (exact && scan(exact)) return true;
      return scan(this.wildcard);
    }
    for (const list of this.byVenue.values()) {
      if (scan(list)) return true;
    }
    return scan(this.wildcard);
  }
}

class ConidVenueIndex<T> {
  private readonly byConid = new Map<string, VenueLeaf<T>>();
  private readonly nullConid = new VenueLeaf<T>();
  private allConidsCache: VenueLeaf<T> | null = null;
  private size = 0;

  add(conid: string | null, specificVenue: string | null, item: T): void {
    this.size += 1;
    this.allConidsCache = null;
    if (conid !== null) {
      let leaf = this.byConid.get(conid);
      if (!leaf) {
        leaf = new VenueLeaf<T>();
        this.byConid.set(conid, leaf);
      }
      leaf.add(specificVenue, item);
    } else {
      this.nullConid.add(specificVenue, item);
    }
  }

  copyInto(target: ConidVenueIndex<T>): void {
    for (const [conid, leaf] of this.byConid) {
      let dest = target.byConid.get(conid);
      if (!dest) {
        dest = new VenueLeaf<T>();
        target.byConid.set(conid, dest);
      }
      leaf.copyInto(dest);
    }
    this.nullConid.copyInto(target.nullConid);
    target.size += this.size;
    target.allConidsCache = null;
  }

  private allConids(): VenueLeaf<T> {
    if (!this.allConidsCache) {
      const merged = new VenueLeaf<T>();
      for (const leaf of this.byConid.values()) leaf.copyInto(merged);
      this.nullConid.copyInto(merged);
      this.allConidsCache = merged;
    }
    return this.allConidsCache;
  }

  some(conid: string | null, specificVenue: string | null, budget: IbkrScopeWorkBudget, predicate: (item: T) => boolean): boolean {
    if (this.size === 0) return false;
    if (conid !== null) {
      const exact = this.byConid.get(conid);
      if (exact && exact.some(specificVenue, budget, predicate)) return true;
      return this.nullConid.some(specificVenue, budget, predicate);
    }
    return this.allConids().some(specificVenue, budget, predicate);
  }
}

class LevelConidIndex<T> {
  private readonly levels: Record<LevelKind, ConidVenueIndex<T>> = {
    nzSummary: new ConidVenueIndex<T>(),
    zSummary: new ConidVenueIndex<T>(),
    lot: new ConidVenueIndex<T>(),
    blank: new ConidVenueIndex<T>(),
  };

  add(entry: IbkrIndexedScope, item: T): void {
    this.levels[levelKindOf(entry.scope, entry.isZero)].add(entry.conid, entry.specificVenue, item);
  }

  copyInto(target: LevelConidIndex<T>): void {
    for (const kind of ["nzSummary", "zSummary", "lot", "blank"] as const) {
      this.levels[kind].copyInto(target.levels[kind]);
    }
  }

  some(entry: IbkrIndexedScope, budget: IbkrScopeWorkBudget, predicate: (item: T) => boolean): boolean {
    for (const kind of compatibleLevelKinds(levelKindOf(entry.scope, entry.isZero))) {
      if (this.levels[kind].some(entry.conid, entry.specificVenue, budget, predicate)) return true;
    }
    return false;
  }
}

class ModelScopeIndex<T> {
  private readonly byModel = new Map<string, LevelConidIndex<T>>();
  private readonly unindexed = new LevelConidIndex<T>();
  private allModelsCache: LevelConidIndex<T> | null = null;
  private size = 0;

  add(entry: IbkrIndexedScope, item: T): void {
    this.size += 1;
    this.allModelsCache = null;
    const model = entry.scope.model && !entry.scope.fieldConflict ? entry.scope.model : null;
    if (model !== null) {
      let bucket = this.byModel.get(model);
      if (!bucket) {
        bucket = new LevelConidIndex<T>();
        this.byModel.set(model, bucket);
      }
      bucket.add(entry, item);
    } else {
      this.unindexed.add(entry, item);
    }
  }

  copyInto(target: ModelScopeIndex<T>): void {
    for (const [model, bucket] of this.byModel) {
      let dest = target.byModel.get(model);
      if (!dest) {
        dest = new LevelConidIndex<T>();
        target.byModel.set(model, dest);
      }
      bucket.copyInto(dest);
    }
    this.unindexed.copyInto(target.unindexed);
    target.size += this.size;
    target.allModelsCache = null;
  }

  private allModels(): LevelConidIndex<T> {
    if (!this.allModelsCache) {
      const merged = new LevelConidIndex<T>();
      for (const bucket of this.byModel.values()) bucket.copyInto(merged);
      this.unindexed.copyInto(merged);
      this.allModelsCache = merged;
    }
    return this.allModelsCache;
  }

  some(entry: IbkrIndexedScope, budget: IbkrScopeWorkBudget, predicate: (item: T) => boolean): boolean {
    if (this.size === 0) return false;
    const model = entry.scope.model && !entry.scope.fieldConflict ? entry.scope.model : null;
    if (model !== null) {
      const exact = this.byModel.get(model);
      if (exact && exact.some(entry, budget, predicate)) return true;
      return this.unindexed.some(entry, budget, predicate);
    }
    return this.allModels().some(entry, budget, predicate);
  }
}

/**
 * Multi-level index (Account -> Model -> Detail Level -> Conid -> Venue) for checking
 * IBKR scope overlaps without O(N^2) scans across distinct accounts, models, contracts,
 * venues, or lot/zero self-pairs. Secondary wildcard unions are built lazily.
 */
export class IbkrScopeIndex<T> {
  private readonly byAccountId = new Map<string, ModelScopeIndex<T>>();
  private readonly byAccountAlias = new Map<string, ModelScopeIndex<T>>();
  private readonly unindexed = new ModelScopeIndex<T>();
  private allIdCache: ModelScopeIndex<T> | null = null;
  private allAliasCache: ModelScopeIndex<T> | null = null;

  add(entry: IbkrIndexedScope, item: T): void {
    this.allIdCache = null;
    this.allAliasCache = null;
    if (entry.scope.accountId && !entry.scope.fieldConflict) {
      let bucket = this.byAccountId.get(entry.scope.accountId);
      if (!bucket) {
        bucket = new ModelScopeIndex<T>();
        this.byAccountId.set(entry.scope.accountId, bucket);
      }
      bucket.add(entry, item);
    } else if (entry.scope.accountAlias && !entry.scope.fieldConflict) {
      let bucket = this.byAccountAlias.get(entry.scope.accountAlias);
      if (!bucket) {
        bucket = new ModelScopeIndex<T>();
        this.byAccountAlias.set(entry.scope.accountAlias, bucket);
      }
      bucket.add(entry, item);
    } else {
      this.unindexed.add(entry, item);
    }
  }

  private allId(): ModelScopeIndex<T> {
    if (!this.allIdCache) {
      const merged = new ModelScopeIndex<T>();
      for (const bucket of this.byAccountId.values()) bucket.copyInto(merged);
      this.allIdCache = merged;
    }
    return this.allIdCache;
  }

  private allAlias(): ModelScopeIndex<T> {
    if (!this.allAliasCache) {
      const merged = new ModelScopeIndex<T>();
      for (const bucket of this.byAccountAlias.values()) bucket.copyInto(merged);
      this.allAliasCache = merged;
    }
    return this.allAliasCache;
  }

  someCandidate(entry: IbkrIndexedScope, budget: IbkrScopeWorkBudget, predicate: (item: T) => boolean): boolean {
    if (entry.scope.accountId && !entry.scope.fieldConflict) {
      const exact = this.byAccountId.get(entry.scope.accountId);
      if (exact && exact.some(entry, budget, predicate)) return true;
      if (this.byAccountAlias.size > 0 && this.allAlias().some(entry, budget, predicate)) return true;
      return this.unindexed.some(entry, budget, predicate);
    }
    if (entry.scope.accountAlias && !entry.scope.fieldConflict) {
      const exact = this.byAccountAlias.get(entry.scope.accountAlias);
      if (exact && exact.some(entry, budget, predicate)) return true;
      if (this.byAccountId.size > 0 && this.allId().some(entry, budget, predicate)) return true;
      return this.unindexed.some(entry, budget, predicate);
    }
    if (this.byAccountId.size > 0 && this.allId().some(entry, budget, predicate)) return true;
    if (this.byAccountAlias.size > 0 && this.allAlias().some(entry, budget, predicate)) return true;
    return this.unindexed.some(entry, budget, predicate);
  }
}
