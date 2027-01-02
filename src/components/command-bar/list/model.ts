import type { CommandBarResultLine } from "../../../types/plugin";
import type { TickerRecord } from "../../../types/ticker";
import type { BrokerContractRef, TickerListingRef } from "../../../types/instrument";
import type { InstrumentRef } from "../../../market-data/request-types";
import { ASSIST_CATEGORY } from "../assist/model";
import { getLanguage, t } from "../../../i18n";
import { zhOnlyTemplate } from "../../../i18n/scoped-display";
import { parseExplicitVenueQuery } from "../../../tickers/search";
import { OTHER_VENUES_CATEGORY } from "../../../tickers/search/types";
import {
  buildSections,
  type CommandBarCategoryPriorities,
  type CommandBarSectionOptions,
  type CommandBarSectionOrder,
} from "../view-model";

/**
 * A row stays scannable next to its neighbours, so a snippet gets two rows at
 * most however many lines a provider hands over.
 */
const MAX_RESULT_ITEM_LINES = 2;

export interface ResultItem {
  /** The label is a literal name or has already been localized. */
  translate?: boolean;
  /** A complete plain-language lookup, with its equivalent shortcut. */
  lookup?: "chart" | "overview" | "function";
  id: string;
  label: string;
  detail: string;
  category: string;
  kind: "command" | "ticker" | "search" | "plugin" | "action" | "info";
  /** Extra rows under the label, e.g. a matched snippet from a search provider. */
  lines?: CommandBarResultLine[];
  /** The lines are the bar's own words, kept in English and translated as they are drawn. */
  translateLines?: true;
  /** Short tag drawn left of the label: a shortcut, an asset class, a document type. */
  badge?: string;
  /** An instrument's name, drawn muted after the symbol. */
  name?: string;
  right?: string;
  /** Eligible for directory display only. The ranked result still owns the action. */
  stockNameSource?: "directory" | "provider";
  /** Display evidence only. The stored key and selection stay on the row. */
  savedStock?: TickerListingRef & { symbol: string };
  /** Public spelling for display only. Keep the storage key for twins, ranking and selection. */
  savedDisplayKey?: string;
  /** Provider type retained for symbol/alias identity checks. */
  instrumentType?: string;
  nameCollisionHint?: string;
  /** The other spellings the row answers to (IBOV for ^BVSP), for the same checks. */
  searchAliases?: string[];
  contractKey?: string;
  /** A listing that no longer trades (delisted, or withdrawn by its exchange): never the exact match a word leads with. */
  stoppedTrading?: boolean;
  /** Set when the query explicitly named a venue and this listing trades on another venue. */
  otherVenue?: true;
  instrument?: BrokerContractRef | null;
  listing?: TickerListingRef;
  /** Materialize this exact listing when another command consumes the row. */
  resolveTicker?: () => Promise<TickerRecord>;
  /**
   * A ticker row's three choices: `des` opens it as DES does (the row's `action`), `new` in a new
   * research pane (its `secondaryAction`), and `pane` changes the focused pane's ticker, as ticker search's Enter does.
   */
  pickTicker?: (how: TickerPick) => void;
  /** What the pane this row opens will load, so the bar can warm it while the row is the pick. */
  prefetchInstrument?: InstrumentRef;
  shortcutQuery?: string;
  searchText?: string;
  /** The query names this pane's view exactly, rather than matching its search text. */
  exactViewMatch?: boolean;
  /**
   * The words that name one of the bar's own actions outright, as other apps call it (Fullscreen Pane:
   * maximize, zoom, full screen).
   */
  commandWords?: readonly string[];
  /** Tints the trailing marker and the section heading with the AI accent. */
  accent?: boolean;
  /**
   * How the command-search report names running this row, for rows its kind
   * does not describe: an AI candidate with the text it runs, or Ask Gloom.
   */
  searchChoice?: { kind: "assist"; input: string } | { kind: "ask-gloom" };
  /**
   * Runs only from a press made for this row: not from a held Enter, the second press of a double click, or a press
   * made before the row was on screen. For a step that follows another and would take the rest of its press.
   */
  freshPress?: boolean;
  /** Nothing is drawn at the row's right edge, so the label runs on across that column. */
  fullWidthLabel?: boolean;
  /** Set false for rows that answer nothing on their own — a placeholder, or an offer the user never asked for. */
  defaultSelectable?: boolean;
  secondaryAction?: () => void | Promise<void>;
  checked?: boolean;
  current?: boolean;
  disabled?: boolean;
  action: () => void | Promise<void>;
}

/** What choosing a ticker row does; see `ResultItem.pickTicker`. */
export type TickerPick = "des" | "pane" | "new";

/** A row plain Enter can run, so the untouched selection may rest on it. */
export function isDefaultSelectable(item: ResultItem): boolean {
  return item.disabled !== true && item.defaultSelectable !== false;
}

type ListScreenKind = "root" | "mode" | "picker";

export interface ListScreenState {
  kind: ListScreenKind;
  title: string;
  subtitle?: string;
  query: string;
  selectedIdx: number;
  hoveredIdx: number | null;
  results: ResultItem[];
  searching: boolean;
  emptyLabel: string;
  emptyDetail: string;
  footerLeft: string;
  footerRight: string;
  sectionOrder?: CommandBarSectionOrder;
  categoryPriorities?: CommandBarCategoryPriorities;
  /** A ticker search, whatever its title names: its prompt asks for a ticker. */
  searchesTickers?: boolean;
  showStockNames?: boolean;
  targetNotice?: { label: string; retry?: () => void };
}

export type CommandBarListRow =
  | { kind: "spacer"; id: string }
  | { kind: "heading"; id: string; label: string; accent?: boolean }
  | { kind: "item"; item: ResultItem; globalIdx: number }
  | { kind: "message"; id: string; label: string; dim?: boolean }
  | { kind: "spinner"; id: string; label: string }
  | { kind: "filler"; id: string };

export function orderListResults(
  results: ResultItem[],
  options?: CommandBarSectionOptions,
): ResultItem[] {
  return buildSections(results, options).flatMap((section) => section.items);
}

/** A section's heading: `AI Panes`, a plugin's own section, keeps the plugin's name whatever the language. */
function sectionLabel(category: string): string {
  const [, plugin] = /^(.+) Panes$/.exec(category) ?? [];
  return plugin && t(category) === category ? zhOnlyTemplate("{name} Panes", { name: plugin }) : category;
}

function unavailableListing(item: ResultItem): boolean {
  return item.disabled === true && (item.kind === "ticker" || item.kind === "search");
}

export function buildListRows(listState: ListScreenState): CommandBarListRow[] {
  const rows: CommandBarListRow[] = [];
  const sections = buildSections(listState.results, {
    sectionOrder: listState.sectionOrder,
    categoryPriorities: listState.categoryPriorities,
  });
  let globalIdx = 0;
  sections.forEach((section, sectionIndex) => {
    if (sectionIndex > 0) {
      rows.push({ kind: "spacer", id: `spacer:${sectionIndex}:${section.category}` });
    }
    const lookup = section.items.every((item) => item.lookup);
    if (!lookup) rows.push({
      kind: "heading",
      id: `heading:${sectionIndex}:${section.category}`,
      label: getLanguage() === "zh-CN" && section.category === "Exact Match" && section.items.every(unavailableListing)
        ? "Unavailable" : sectionLabel(section.category),
      accent: section.items.some((item) => item.accent),
    });
    for (const item of section.items) {
      rows.push({ kind: "item", item, globalIdx });
      globalIdx += 1;
    }
    if (lookup) {
      const choose = section.items.length > 1 ? "↑↓ Choose   ·   " : "";
      const open = section.items.every((item) => item.secondaryAction) ? "⇧↵ New pane" : "↵ Open";
      rows.push({ kind: "message", id: "lookup-keys", label: choose + open, dim: true });
    }
  });
  return rows;
}

export function getResultItemLines(item: ResultItem): CommandBarResultLine[] {
  const lines = item.translateLines
    ? item.lines?.map(({ segments }) => ({ segments: segments.map((segment) => ({ ...segment, text: t(segment.text) })) }))
    : item.lines;
  if (getLanguage() === "zh-CN" && unavailableListing(item)) {
    const reason: CommandBarResultLine = {
      segments: [{ text: t("Listing unverified. Check the symbol, exchange and currency."), emphasis: "muted" }],
    };
    return [reason, ...(lines ?? [])].slice(0, MAX_RESULT_ITEM_LINES);
  }
  if (!lines || lines.length === 0) return [];
  return lines.length > MAX_RESULT_ITEM_LINES ? lines.slice(0, MAX_RESULT_ITEM_LINES) : lines;
}

/** Terminal rows the list spends on one entry; every row but an item is one line. */
function getListRowHeight(row: CommandBarListRow): number {
  return row.kind === "item" ? 1 + getResultItemLines(row.item).length : 1;
}

export function getListRowsHeight(rows: readonly CommandBarListRow[]): number {
  return rows.reduce((total, row) => total + getListRowHeight(row), 0);
}

/**
 * Line the list has to scroll to for the selected row to be fully visible.
 *
 * The scroll box works in lines and takes a single target, which is enough to
 * pull one line into view from either edge but not a whole multi-line row. So
 * the target follows the direction of travel: moving down aims at the row's last
 * line, which lands its snippet just inside the bottom edge, and anything else
 * aims at its first line. Returns -1 when nothing is selected.
 */
export function resolveSelectedScrollLine(
  rows: readonly CommandBarListRow[],
  selectedRowIndex: number,
  movedDown: boolean,
): number {
  const selectedRow = rows[selectedRowIndex];
  if (!selectedRow) return -1;
  let line = 0;
  for (let index = 0; index < selectedRowIndex; index += 1) {
    line += getListRowHeight(rows[index]!);
  }
  return movedDown ? line + getListRowHeight(selectedRow) - 1 : line;
}

/** Where a page or edge key sends the selection in a list. */
export type ListJump = "first" | "last" | "page-up" | "page-down";

/**
 * The result a page key lands on: the farthest one within a viewport of lines
 * from the selection, less one line so the row being left stays in view.
 * Headings and multi-line snippets spend lines too, so a page is counted in
 * lines rather than results. Always moves at least one result when there is one.
 */
export function resolveListPageTarget(
  rows: readonly CommandBarListRow[],
  selectedIdx: number,
  viewportLines: number,
  direction: 1 | -1,
): number {
  const budget = Math.max(1, viewportLines - 1);
  const start = rows.findIndex((row) => row.kind === "item" && row.globalIdx === selectedIdx);
  if (start < 0) return selectedIdx + budget * direction;
  let target = selectedIdx;
  let lines = 0;
  for (let index = start + direction; index >= 0 && index < rows.length; index += direction) {
    const row = rows[index]!;
    lines += getListRowHeight(row);
    if (lines > budget && target !== selectedIdx) break;
    if (row.kind === "item") target = row.globalIdx;
  }
  return target;
}

/**
 * Whether every row is a non-default offer or other-venue alternative that plain
 * Enter never runs: nothing in the list answers what was typed.
 */
function onlyNonDefaultOffers(results: readonly ResultItem[]): boolean {
  return results.length > 0 && results.every((item) =>
    !isDefaultSelectable(item) && (item.category === ASSIST_CATEGORY || item.category === OTHER_VENUES_CATEGORY));
}

export function buildNativeListRows(listState: ListScreenState, rows: CommandBarListRow[]): CommandBarListRow[] {
  if (listState.searching && rows.length === 0) {
    return [{ kind: "spinner", id: "searching", label: "Searching…" }];
  }
  if (rows.length === 0) {
    const empty: CommandBarListRow[] = [{ kind: "message", id: "empty", label: listState.emptyLabel }];
    if (getLanguage() === "zh-CN" && listState.emptyDetail && parseExplicitVenueQuery(listState.query)) {
      empty.push({ kind: "message", id: "empty-detail", label: listState.emptyDetail, dim: true });
    }
    return empty;
  }
  if (listState.searching) {
    return [...rows, { kind: "spinner", id: "searching", label: "Searching…" }];
  }
  // A query nothing matches says so above the offer, rather than leave the offer looking like the answer.
  if (listState.query.trim() && onlyNonDefaultOffers(listState.results)) {
    return [{ kind: "message", id: "empty", label: listState.emptyLabel }, { kind: "spacer", id: "spacer:empty" }, ...rows];
  }
  return rows;
}
