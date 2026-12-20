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

/**
 * Deduplicates identical IBKR scopes without losing any conflict semantics:
 * identical LOT or blank-level scopes never conflict with one another (1 copy suffices),
 * while identical SUMMARY scopes self-conflict as duplicate summaries (up to 2 copies suffice).
 */
export function dedupeIbkrScopes(scopes: readonly IbkrRowScope[]): IbkrRowScope[] {
  if (scopes.length <= 1) return [...scopes];
  const counts = new Map<string, number>();
  const out: IbkrRowScope[] = [];
  for (const scope of scopes) {
    const key = ibkrScopeKey(scope);
    const seen = counts.get(key) ?? 0;
    const limit = scope.level === "summary" ? 2 : 1;
    if (seen >= limit) continue;
    counts.set(key, seen + 1);
    out.push(scope);
  }
  return out;
}

export function conflictingIbkrScopes(scopes: readonly IbkrRowScope[]): boolean {
  const compact = dedupeIbkrScopes(scopes);
  for (let i = 0; i < compact.length; i += 1) {
    for (let j = i + 1; j < compact.length; j += 1) {
      if (conflictingIbkrScopePair(compact[i]!, compact[j]!)) return true;
    }
  }
  return false;
}
