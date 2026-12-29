import { clipToDisplayWidth, displayWidth } from "../../../../utils/format";
import { DEFAULT_COLUMNS, DEFAULT_PORTFOLIO_COLUMN_IDS, type ColumnConfig } from "../../../../types/config";

export type PortfolioNameDisplay = "auto" | "always" | "hidden";
/**
 * How a list draws its automatic names: `column` in a Name column where one fits, as Chinese directory names are;
 * `beside` always with the code; `few` the same where under a quarter of the rows have one, such as a 0700 in a book of US
 * tickers, whose figures then all stay.
 */
export type AutomaticNames = "column" | "beside" | "few";
export type PortfolioNameColumn = ColumnConfig & {
  showOnlyWhenItFits?: boolean;
  displayOnly?: boolean;
  automatic?: AutomaticNames;
  /** The automatic Name column, on the listing column whose cells draw it (`DataTableColumn.foldedColumn`). */
  foldedColumn?: ColumnConfig;
  stacked?: boolean;
  /** Leaves a narrow table before its other columns: a name needs the room. */
  leavesFirst?: boolean;
};

const WATCHLIST_DEFAULT_COLUMN_IDS = DEFAULT_COLUMNS.map((column) => column.id);

export function isPortfolioNameDisplay(value: unknown): value is PortfolioNameDisplay {
  return value === "auto" || value === "always" || value === "hidden";
}

export function portfolioNameColumn(automatic?: AutomaticNames): PortfolioNameColumn {
  return {
    id: "name",
    label: "NAME",
    width: 16,
    align: "left",
    ...(automatic ? { showOnlyWhenItFits: true, displayOnly: true, automatic } : {}),
  };
}

function sameColumnOrder(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((id, index) => id === right[index]);
}

/** A saved column order that exactly matches one of the two pre-49B defaults, never a lookalike. */
function isLegacyDefaultPortfolioColumnOrder(columnIds: readonly string[] | null | undefined): boolean {
  return !!columnIds && (sameColumnOrder(columnIds, WATCHLIST_DEFAULT_COLUMN_IDS)
    || sameColumnOrder(columnIds, DEFAULT_PORTFOLIO_COLUMN_IDS));
}

function explicitColumnIds(settings: Record<string, unknown> | undefined): string[] | null {
  if (!Array.isArray(settings?.columnIds)) return null;
  const ids = settings.columnIds.filter((value): value is string => typeof value === "string");
  return ids.length > 0 ? ids : null;
}

/**
 * The effective tri-state for a pane. Explicit columns keep their order; a stored choice wins for a pane with no
 * explicit name column; only absent or exact legacy defaults get automatic names, so an old custom layout is not
 * rewritten behind its back.
 */
export function resolvePortfolioNameDisplay(
  settings: Record<string, unknown> | undefined,
  columnIds: readonly string[] = explicitColumnIds(settings) ?? DEFAULT_PORTFOLIO_COLUMN_IDS,
): PortfolioNameDisplay {
  const stored = settings?.nameDisplay;
  if (stored === "hidden") return "hidden";
  if (columnIds.includes("name")) return "always";
  if (isPortfolioNameDisplay(stored)) return stored;
  const explicit = explicitColumnIds(settings);
  return explicit === null || isLegacyDefaultPortfolioColumnOrder(explicit) ? "auto" : "hidden";
}

function withNameColumn(columnIds: readonly string[], include: boolean): string[] {
  const withoutName = columnIds.filter((id) => id !== "name");
  if (!include || columnIds.includes("name")) return [...columnIds];
  const at = withoutName.indexOf("ticker");
  const insertAt = at >= 0 ? at + 1 : Math.min(1, withoutName.length);
  withoutName.splice(insertAt, 0, "name");
  return withoutName;
}

/**
 * Apply one portfolio-list setting through the same state transition whether it comes from the settings dialog,
 * a column drag, or Reset Columns. Removing an explicit Name column records hidden intent; Auto never persists the
 * automatic column into the user's column order.
 */
export function applyPortfolioPaneSetting(
  settings: Record<string, unknown>,
  key: string,
  value: unknown,
): Record<string, unknown> {
  const next = { ...settings };
  const currentIds = explicitColumnIds(settings);
  const baseIds = currentIds ?? [...DEFAULT_PORTFOLIO_COLUMN_IDS];
  const currentMode = resolvePortfolioNameDisplay(settings, currentIds ?? DEFAULT_PORTFOLIO_COLUMN_IDS);
  if (key === "nameDisplay") {
    const mode = isPortfolioNameDisplay(value) ? value : "auto";
    next.nameDisplay = mode;
    const ids = mode === "always" ? withNameColumn(baseIds, true) : baseIds.filter((id) => id !== "name");
    // Only the portfolio default is also the pane's no-columnIds fallback. A watchlist's saved default must stay
    // explicit so removing Name does not replace its order with the portfolio one.
    const returnsToPaneFallback = mode !== "always" && !!currentIds?.includes("name")
      && sameColumnOrder(ids, DEFAULT_PORTFOLIO_COLUMN_IDS);
    if (returnsToPaneFallback) delete next.columnIds;
    else if (currentIds !== null || mode === "always") next.columnIds = ids;
    else delete next.columnIds;
    return next;
  }
  if (key === "columnIds") {
    const requested = Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];
    // A header move carries forward hidden IDs. Only a newly added Name is an explicit opt-in.
    const nextIds = currentMode === "hidden" && currentIds?.includes("name")
      ? requested.filter((id) => id !== "name") : requested;
    if (nextIds.includes("name")) {
      next.nameDisplay = "always";
    } else if (currentIds?.includes("name")) {
      next.nameDisplay = "hidden";
    } else if (!isPortfolioNameDisplay(settings.nameDisplay) && currentMode === "auto" && !isLegacyDefaultPortfolioColumnOrder(nextIds)) {
      next.nameDisplay = "auto";
    }
    next.columnIds = nextIds;
    return next;
  }
  return { ...settings, [key]: value };
}

/**
 * Keep the Name column in its saved position when it is explicit. An automatic column is inserted after TICKER
 * only in a personal table that has a name for one of its number-coded rows (`automatic`); Always Show is the
 * explicit opt-in for a table without one. Hidden filters even a stale saved name entry.
 */
export function withPortfolioNameColumn(
  columns: readonly ColumnConfig[],
  { mode, viewMode, personalTable, automatic }: {
    mode: PortfolioNameDisplay;
    viewMode: "table" | "grid";
    personalTable: boolean;
    automatic: AutomaticNames | null;
  },
): PortfolioNameColumn[] {
  if (mode === "hidden") return columns.filter((column) => column.id !== "name");
  if (columns.some((column) => column.id === "name")) return [...columns];
  if (viewMode !== "table") return [...columns];
  if (mode === "auto" && (!personalTable || !automatic)) return [...columns];
  const next: PortfolioNameColumn[] = [...columns];
  const ticker = next.findIndex((column) => column.id === "ticker");
  next.splice(ticker >= 0 ? ticker + 1 : Math.min(1, next.length), 0, portfolioNameColumn(mode === "auto" ? automatic! : undefined));
  return next;
}

/** A listing must keep its entire code. Clip only the name, retaining
 * counter and listing suffixes such as -R and -W. */
export function inlineListingName(name: string, code: string, width: number): string | null {
  return clipListingName(name, width - displayWidth(code) - 3); // status dot, two spaces
}

/** The fewest cells, from `least` up, in which a listing draws enough of its name to say whose it is. */
export function shortestListingWidth(name: string, code: string, least: number): number {
  const whole = displayWidth(name) + displayWidth(code) + 3;
  let width = Math.min(whole, least);
  while (width < whole && !inlineListingName(name, code, width)) width++;
  return width;
}

/** Words many companies' names open with: "China…" or "Bank of…" could be any of them. */
const SHARED_OPENING = new RegExp(`^(?:(?:${[
  "the", "and", "of", "first", "new", "bank", "central", "commercial", "national", "united", "general", "international", "global",
  "asia", "asian", "pacific", "east", "west", "north", "south", "eastern", "western", "northern", "southern",
  "china", "chinese", "hong", "kong", "taiwan", "japan", "nippon", "tokyo", "korea", "korean", "india", "indian",
  "saudi", "arabia", "arabian", "malaysia", "malaysian", "singapore", "beijing", "shanghai", "shenzhen", "guangzhou",
  "guangdong", "jiangsu", "zhejiang", "shandong", "sichuan", "hunan", "hubei", "henan", "hebei", "fujian", "anhui",
].join("|")})(?![\\p{L}\\p{N}])[^\\p{L}\\p{N}]*)+`, "iu");

const CHINESE_NAME = /^(?=.*\p{Script=Han})(?!.*[\p{Script=Hiragana}\p{Script=Katakana}])/u;

/** A name cut to `room` cells with its counter and listing suffixes kept, or null when what is left names nothing. */
export function clipListingName(name: string, room: number): string | null {
  if (displayWidth(name) <= room) return name;
  const chinese = CHINESE_NAME.test(name);
  // -R and -SW say which counter; the end of a hyphenated name (Coca-Cola) says nothing on its own.
  const suffix = name.match(chinese ? /(?:[-－][A-Za-zＡ-Ｚａ-ｚ]+)+$/u : /(?:-[A-Z]{1,3})+$/)?.[0] ?? "";
  const body = name.slice(0, name.length - suffix.length);
  const kept = clipToDisplayWidth(body, room - displayWidth(suffix)).replace(/…$/, "");
  // A risk prefix alone cannot identify a company.
  if (chinese) return /\p{Script=Han}/u.test(kept.replace(/^\*?ST/i, "")) ? `${kept}…${suffix}` : null;
  // Four cells of letters past an opening many names share still say whose it is.
  const own = kept.slice(SHARED_OPENING.exec(body)?.[0].length ?? 0).replace(/[^\p{L}\p{N}]/gu, "");
  return displayWidth(own) >= 4 ? `${kept.replace(/[^\p{L}\p{N})®]+$/u, "")}…${suffix}` : null;
}
