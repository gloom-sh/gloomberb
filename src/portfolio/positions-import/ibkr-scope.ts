/**
 * Account and model scope semantics for Interactive Brokers Open Positions exports
 * (Activity Flex Queries and Activity Statements).
 *
 * In IBKR exports, `ClientAccountID` uniquely identifies an account, while `AccountAlias` / `AcctAlias`
 * is an optional user-defined label (blank when unset). The `Model` column names a TWS portfolio model
 * when populated, but a blank or omitted `Model` is overloaded: it can denote either a consolidated
 * account-wide view covering named models or an Independent (non-model) holding. Therefore only proven
 * same-scope rollups reconcile `SUMMARY` and `LOT` rows, proven distinct accounts or named models are
 * retained, and ambiguous overlaps are refused atomically rather than inferred from quantities.
 */

export type IbkrDetailLevel = "summary" | "lot" | null;

export interface IbkrRowScope {
  level: IbkrDetailLevel;
  accountId: string | null;
  accountAlias: string | null;
  model: string | null;
  modelPresent: boolean;
  fieldConflict: boolean;
  section: number;
}

type IbkrScopeRelation = "same" | "distinct" | "ambiguous";

export const IBKR_SCOPE_CONFLICT =
  "Ambiguous summary and lot overlap across IBKR account or model scopes. Export one level of detail, or use one section with consistent ClientAccountID and Model columns (or split by account or model).";

/** Compare account scope between two IBKR rows without guessing across mixed identifier schemes. */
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
    return a.accountAlias === b.accountAlias ? "same" : "distinct";
  }
  // An unaliased IBKR account exports a blank alias, so blank/omitted vs named alias is ambiguous.
  if (a.accountAlias || b.accountAlias) return "ambiguous";
  // Neither row carries an account identifier: same implicit account only within one header section.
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
 * Whether two surviving IBKR rows on the same instrument or resolved listing have an unsafe
 * summary/lot (or duplicate summary) overlap that cannot be reconciled or summed safely.
 */
export function conflictingIbkrScopePair(a: IbkrRowScope, b: IbkrRowScope): boolean {
  const hasSummary = a.level === "summary" || b.level === "summary";
  const hasLot = a.level === "lot" || b.level === "lot";
  const hasBlankLevel = a.level === null || b.level === null;
  if (!hasSummary && !hasLot) return false;
  // Individual tax lots in a LOT-only export never roll up into one another.
  if (!hasSummary && !hasBlankLevel) return false;
  const relation = compareIbkrScope(a, b);
  if (relation === "distinct") return false;
  // Any non-distinct SUMMARY+LOT pair that was not reconciled in one section, or any mix with blank LevelOfDetail, is unsafe.
  if ((hasSummary && hasLot) || hasBlankLevel) return true;
  // Both rows are SUMMARY: duplicate same-scope summaries, ambiguous accounts, or cross-section blank-vs-named summaries overlap.
  // Within one SUMMARY-only section of the same account, blank Model (Independent) and named Model are valid Models=All output.
  if (relation === "same") return true;
  if (compareIbkrAccount(a, b) === "ambiguous") return true;
  return a.section !== b.section;
}

export function conflictingIbkrScopes(scopes: readonly IbkrRowScope[]): boolean {
  for (let i = 0; i < scopes.length; i += 1) {
    for (let j = i + 1; j < scopes.length; j += 1) {
      if (conflictingIbkrScopePair(scopes[i]!, scopes[j]!)) return true;
    }
  }
  return false;
}
