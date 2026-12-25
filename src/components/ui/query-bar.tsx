import { useCallback, useImperativeHandle, useMemo, useRef, useState, type ComponentType, type ReactNode, type Ref, type RefObject } from "react";
import { Box, Text, useUiHost, type InputRenderable } from "../../ui";
import type { HostQueryBarItem, HostQueryBarProps } from "../../ui/host";
import { assignRef } from "../../react/assign-ref";
import { t, tf } from "../../i18n";
import { useAppLanguage } from "../../i18n/react";
import { zhOnlyText } from "../../i18n/scoped-display";
import { useRemoteUiNode } from "../../remote/semantic-tree";
import { useThemeColors } from "../../theme/theme-context";
import { InputSearchBar } from "../input-search-bar";
import { Checkbox } from "./checkbox";
import { MultiSelectDialogButton } from "./multi-select/dialog";
import {
  multiSelectOptionDescription,
  multiSelectOptionLabel,
  summarizeMultiSelectValues,
  toggleMultiSelectValue,
  type MultiSelectOption,
} from "./multi-select";
import { SelectButton, type SelectButtonOption, type SelectControl } from "./select-button";
import { SegmentedControl } from "./toggle";
import { Tabs } from "./tabs";
import { queryBarFilterSummary, useQueryBarKeys } from "./query-bar-keys";
import { useCaptureDatesData } from "../layout/pane/capture-status";
import { usePaneViewNavigation, useStripMarker, type StripMarker } from "../layout/pane/view-keys";
import { useChartViewReset } from "../chart/core/view-reset";
import { displayWidth } from "../../utils/format";
import { formatDaysInText, withoutPlainYears } from "../../utils/day-format";
import { sentenceStart } from "./header-case";

export interface QueryBarSearch {
  value: string;
  onChange: (query: string) => void;
  /** Longest first: a narrow field shows the first that fits (`["filter loaded stories", "filter stories"]`). */
  placeholder: string | readonly string[];
  /** The pane is focused. */
  focused: boolean;
  /** The field owns the keyboard. */
  active: boolean;
  onActiveChange: (active: boolean) => void;
  /** Change to focus the field again, e.g. from a `/` shortcut. */
  focusToken?: number;
  inputRef?: RefObject<InputRenderable | null>;
  debounceMs?: number;
  onNavigateDown?: () => void;
  /** Compares drafts before committing, e.g. trim so a trailing space does not re-query. */
  normalizeValue?: (value: string) => string;
  /** A find in a document: Enter and Shift+Enter step to the next and the previous match, and the field keeps the keyboard. */
  onStep?: (direction: 1 | -1) => void;
}

interface QueryBarFilterBase {
  id: string;
  /** Names the dimension on the control, e.g. "Side". */
  label: string;
}

export interface QueryBarSelectFilter<T extends string = string> extends QueryBarFilterBase {
  kind?: "select";
  /** See `QueryBarView.navigation`. */
  navigation?: false | "view" | "subview";
  value: T;
  /**
   * The value the pane starts with. Any other value marks the filter as changed
   * and gives it a reset. Omit for a choice that picks what is shown rather
   * than narrowing it (a trader class, a model).
   */
  defaultValue?: T;
  options: readonly SelectButtonOption<T>[];
  onChange: (value: T) => void;
  /** Lets a pane shortcut open this filter's menu. */
  controlRef?: Ref<SelectControl>;
  title?: string;
  /** Draw the options inline (one click) instead of a menu. For four or fewer short values. */
  inline?: boolean;
  /** Inline filters: a long list that runs past the bar's edge (expiries). */
  scrolls?: boolean;
  /** The options are the range a chart in this pane shows (1D, 1Y, MAX). */
  chartRange?: boolean;
  /**
   * The choice says what the view shows (FA's statement), not how it is narrowed: a rendered-view report
   * names it in its heading, as it names the open tab.
   */
  heading?: boolean;
}

export interface QueryBarMultiFilter extends QueryBarFilterBase {
  kind: "multi";
  values: string[];
  options: readonly MultiSelectOption[];
  onChange: (values: string[]) => void;
  /** Shown when nothing is selected, which also means nothing is filtered. */
  emptyLabel?: string;
  title?: string;
  onOpenChange?: (open: boolean) => void;
}

export interface QueryBarToggleFilter extends QueryBarFilterBase {
  kind: "toggle";
  value: boolean;
  /** A shorter label for the terminal's single row, and for a desktop bar short of room. */
  short?: string;
  onChange: (value: boolean) => void;
  /** The state the pane starts in; the other one narrows and gets a reset. */
  defaultValue?: boolean;
}

/** A second free-text field beside the search, e.g. a tickers filter. */
export interface QueryBarTextFilter extends QueryBarFilterBase {
  kind: "text";
  value: string;
  onChange: (value: string) => void;
  placeholder: string;
  focused: boolean;
  active: boolean;
  onActiveChange: (active: boolean) => void;
  focusToken?: number;
  inputRef?: RefObject<InputRenderable | null>;
  debounceMs?: number;
  /** Input width in cells; the label is drawn beside it. */
  width?: number;
  /** Enter in the field. */
  onSubmit?: (value: string) => void;
  /** Clickable submit button label drawn beside the text field when `onSubmit` is provided (e.g. "Apply"). */
  submitLabel?: string;
}

export type QueryBarFilter = QueryBarSelectFilter<any> | QueryBarMultiFilter | QueryBarToggleFilter | QueryBarTextFilter;

export interface QueryBarView<T extends string = string> {
  value: T;
  options: readonly { value: T; label: string; displayLabel?: string; translate?: boolean; short?: string; displayShort?: string; hint?: string; disabled?: boolean }[];
  onChange: (value: T) => void;
  /**
   * Who steps the choice with the view keys, when the bar does not: false when another strip registers this
   * same choice, or the pair (`view` for `{` `}`, `subview` for `(` `)`) that the pane binds to it itself, as a
   * chart does for its bars and range. The bar then only marks the choice with that pair in the terminal.
   */
  navigation?: false | "view" | "subview";
  /**
   * What the choice is ("Interval", "Sort"): its name for a screen reader, and its menu's on the desktop
   * when a bar short of room folds it.
   */
  label?: string;
  /** Terminal: left/right cycle the view while this is true. */
  focused?: boolean;
  shortcutScope?: string;
  /** The options are a chart's range; see `QueryBarSelectFilter.chartRange`. */
  chartRange?: boolean;
  /**
   * The choice is which view the body shows, a nested tab strip
   * (`usePaneTabs`): drawn first, where a tab row starts, not at the right.
   */
  start?: boolean;
}

export interface QueryBarProps {
  width: number;
  search?: QueryBarSearch;
  filters?: QueryBarFilter[];
  /** Presentation that does not narrow the list: sort, range, interval. Right aligned unless `start`. */
  view?: QueryBarView<any>;
  /** Muted context at the right edge (the selected row's date, a growth basis). Not for status. Gives way first when the row runs short. */
  meta?: string;
  /**
   * What the whole list is about, drawn before the search and filters: a
   * pane over one security puts its ticker badge here so the list opens it.
   */
  leading?: ReactNode;
  /** The date the data is as of (`as of 2026-10-09`): its own segment before `meta`, which never gives way. */
  asOf?: string;
}

/** Cells a text filter's field takes when it names none. */
const DEFAULT_TEXT_FIELD_CELLS = 20;

/** Cells a text filter's field takes: the width it names, or where that is narrower its value, so a value is never cut. */
function textFieldCells(filter: Pick<QueryBarTextFilter, "width" | "value">, terminal = true): number {
  return Math.max(filter.width ?? DEFAULT_TEXT_FIELD_CELLS, displayWidth(filter.value) + (terminal ? 2 : 0));
}

/** An inline filter of a few short options, drawn as segments: what collapses to its menu when the row runs short. */
function collapsibleInline(filter: QueryBarFilter): filter is QueryBarSelectFilter {
  return (filter.kind === undefined || filter.kind === "select") && filter.inline === true;
}

function optionDisplayLabel(option: { label: string; displayLabel?: string; translate?: boolean }): string {
  return option.displayLabel ?? option.label;
}

function optionDisplayShort(option: { label: string; short?: string; displayLabel?: string; displayShort?: string; translate?: boolean }): string {
  return option.displayShort ?? option.short ?? optionDisplayLabel(option);
}

function localizeSelectOption<T extends SelectButtonOption>(option: T, language: ReturnType<typeof useAppLanguage>): T {
  const localize = language === "zh-CN" && option.translate === true;
  const displayLabel = option.displayLabel ?? (localize ? zhOnlyText(option.label, language) : undefined);
  const displayShort = option.displayShort ?? (option.short && localize ? zhOnlyText(option.short, language) : undefined);
  const displayDescription = option.displayDescription
    ?? (option.description && localize ? zhOnlyText(option.description, language) : undefined);
  return {
    ...option,
    ...(displayLabel !== undefined ? { displayLabel } : {}),
    ...(displayShort !== undefined ? { displayShort } : {}),
    ...(displayDescription !== undefined ? { displayDescription } : {}),
  };
}

function localizeMultiSelectOption(option: MultiSelectOption, language: ReturnType<typeof useAppLanguage>): MultiSelectOption {
  const localize = language === "zh-CN" && option.translate === true;
  const displayLabel = option.displayLabel ?? (localize ? zhOnlyText(option.label, language) : undefined);
  const displayDescription = option.displayDescription
    ?? (option.description && localize ? zhOnlyText(option.description, language) : undefined);
  return {
    ...option,
    ...(displayLabel !== undefined ? { displayLabel } : {}),
    ...(displayDescription !== undefined ? { displayDescription } : {}),
  };
}

const segmentCells = (options: readonly { label: string; short?: string; displayLabel?: string; displayShort?: string; translate?: boolean; hint?: string }[]) =>
  options.reduce((sum, option) => sum + (keyedStrip(options) && option.hint ? displayWidth(option.hint) + 1 : 0) + displayWidth(optionDisplayShort(option)) + 2, 0);

/** Cells one filter takes in a terminal row, drawn in full (`menu`: an inline filter collapsed to its menu). */
function terminalFilterCells(filter: QueryBarFilter, menu: boolean): number {
  if (filter.kind === "text") {
    const submitCells = filter.submitLabel && filter.onSubmit ? displayWidth(filter.submitLabel) + 3 : 0;
    return textFieldCells(filter) + displayWidth(filter.label) + 1 + submitCells;
  }
  // `  [✓] Label`, and a multi's ` Label: summary ` button.
  if (filter.kind === "toggle") return displayWidth(filter.short ?? filter.label) + 6;
  if (filter.kind === "multi") {
    const summary = summarizeMultiSelectValues({
      options: filter.options,
      selectedValues: filter.values,
      emptyLabel: t(filter.emptyLabel ?? "All"),
    });
    return displayWidth(` ${filter.label}: ${summary} `);
  }
  if (filter.inline && !menu) return displayWidth(filter.label) + 1 + segmentCells(filter.options);
  const current = filter.options.find((option) => option.value === filter.value);
  return displayWidth(filter.label) + displayWidth(current ? optionDisplayShort(current) : "") + 1;
}

const MAX_TERMINAL_SEARCH_CELLS = 48;

/** Base width of the terminal search input before claiming unused row space. */
function baseTerminalSearchCells(width: number): number {
  return Math.max(16, Math.min(36, Math.floor(width * 0.3)));
}

/**
 * Desired terminal search width to display the full placeholder (or typed value)
 * without truncation: 2 cells for "/ " plus 1 cell for the input cursor.
 */
function wantedTerminalSearchCells(width: number, search: Pick<QueryBarSearch, "placeholder" | "value">): number {
  const primary = typeof search.placeholder === "string" ? search.placeholder : search.placeholder[0] ?? "";
  const needed = Math.max(displayWidth(primary), displayWidth(search.value)) + 3;
  return Math.max(baseTerminalSearchCells(width), Math.min(MAX_TERMINAL_SEARCH_CELLS, needed));
}

/**
 * The cells a terminal query bar takes with every control drawn in full: what decides whether its inline filters
 * collapse to menus so the controls and as-of can keep their places. `meta` gives way by itself.
 */
function terminalRowCells(width: number, { search, filters = [], view, asOf }: Pick<QueryBarProps, "search" | "filters" | "view" | "asOf">, filterMenus = false, viewMenu = false): number {
  const parts = [
    ...search ? [baseTerminalSearchCells(width)] : [],
    ...filters.map((filter) => terminalFilterCells(filter, filterMenus)),
    ...view ? [viewMenu
      ? displayWidth(view.options.find((option) => option.value === view.value)?.label ?? "")
      : segmentCells(view.options)] : [],
    ...asOf ? [displayWidth(asOf)] : [],
  ];
  return 2 + parts.reduce((sum, part) => sum + part, 0) + 2 * Math.max(0, parts.length - 1);
}

/** Cells a strip that scrolls (expiries) keeps when the row runs short: its label and a few of its options. */
const SCROLLING_STRIP_MIN_CELLS = 10;

/**
 * The filters a terminal row too narrow for every control leaves out, the
 * last first, after inline filters and the view have collapsed to menus: a
 * control is drawn whole or not at all (`Delta 0.30`, never `Delta 0`), and the
 * bar's `+N` opens the ones it leaves out, as the pane menu does. The search,
 * text fields, the view and the as-of keep their places, and a strip that
 * scrolls gives up cells instead. None with a leading node, whose width the
 * bar does not know.
 */
function omittedTerminalFilters(
  width: number,
  { search, filters = [], view, asOf, meta, leading }: Pick<QueryBarProps, "search" | "filters" | "view" | "asOf" | "meta" | "leading">,
  filterMenus: boolean,
  viewMenu: boolean,
  clear: boolean,
): QueryBarFilter[] {
  if (leading) return [];
  const scrolls = (options: readonly unknown[]) => options.length > TERMINAL_SEGMENT_LIMIT;
  const scrollingStrip = (filter: QueryBarFilter) => !filterMenus && collapsibleInline(filter) && scrolls(filter.options);
  const filterCells = (filter: QueryBarFilter) => scrollingStrip(filter)
    ? displayWidth(filter.label) + 1 + SCROLLING_STRIP_MIN_CELLS
    : terminalFilterCells(filter, filterMenus);
  const viewAtEnd = !!view && !view.start;
  const fixed = [
    ...search ? [baseTerminalSearchCells(width)] : [],
    ...clear ? [displayWidth(t("clear"))] : [],
    ...view ? [viewMenu ? displayWidth(view.options.find((option) => option.value === view.value)?.label ?? "")
      : scrolls(view.options) ? SCROLLING_STRIP_MIN_CELLS : segmentCells(view.options)] : [],
    // The spacer before the as-of, and the context that gives way to nothing: each still costs its gap.
    ...viewAtEnd || meta || asOf ? [0] : [],
    ...asOf ? [displayWidth(asOf)] : [],
    ...meta ? [0] : [],
  ];
  const cells = (parts: readonly number[]) => 2 + parts.reduce((sum, part) => sum + part, 0) + 2 * Math.max(0, parts.length - 1);
  const omittable = (filter: QueryBarFilter) => filter.kind !== "text" && !scrollingStrip(filter);
  const kept = [...filters];
  const omitted: QueryBarFilter[] = [];
  const marker = () => omitted.length ? [displayWidth(`+${omitted.length}`)] : [];
  while (cells([...fixed, ...kept.map(filterCells), ...marker()]) > width) {
    const index = kept.findLastIndex(omittable);
    if (index < 0) break;
    omitted.unshift(kept[index]!);
    kept.splice(index, 1);
  }
  return omitted;
}

/**
 * Whether a terminal strip draws its keys: a strip with one for every option, or
 * with digits that stay on their options (a chart's 1 to 8 for 1D to ALL, beside
 * the 1H and 4H that have none). Keys on a few options step from the active one
 * (OMON's `[` and `]` either side of its expiry); they move with it, and as
 * `]:Nov 16` read as part of the date (review, 12 Nov 2026), so they stay in the
 * pane menu and the desktop's tooltip.
 */
function keyedStrip(options: readonly { hint?: string }[]): boolean {
  const keyed = options.filter((option) => option.hint);
  return keyed.length > 0
    && (keyed.length === options.length || keyed.every((option) => /^\d$/.test(option.hint!)));
}

/** Beyond this many options a terminal strip scrolls instead of segmenting. */
const TERMINAL_SEGMENT_LIMIT = 6;

/**
 * Terminal rendering of an inline filter or view: segments for a few short
 * options, a scrolling tab strip for many (expiries, chart ranges). Keys
 * prefix the labels ("1:1D") of a keyed strip (keyedStrip).
 */
function TerminalChoiceStrip({
  options,
  value,
  onChange,
  marker,
  focused,
  shortcutScope,
}: {
  options: { value: string; label: string; hint?: string; disabled?: boolean }[];
  value: string;
  onChange: (value: string) => void;
  marker: StripMarker;
  focused?: boolean;
  shortcutScope?: string;
}) {
  const keyed = keyedStrip(options);
  const labelled = options.map((option) => ({
    value: option.value,
    label: keyed && option.hint ? `${option.hint}:${option.label}` : option.label,
    disabled: option.disabled,
  }));
  if (options.length > TERMINAL_SEGMENT_LIMIT) {
    return (
      <Box flexGrow={1} flexShrink={1} minWidth={0} height={1} overflow="hidden">
        <Tabs
          tabs={labelled}
          activeValue={value || null}
          onSelect={onChange}
          compact
          dense
          variant="bare"
          marker={marker}
          focused={focused}
          keyboardNavigation={false}
        />
      </Box>
    );
  }
  return (
    <SegmentedControl
      options={labelled}
      value={value}
      onChange={onChange}
      marker={marker}
      focused={focused}
      shortcutScope={shortcutScope}
    />
  );
}

function isNarrowing(filter: QueryBarFilter): boolean {
  if (filter.kind === "text") return filter.value.trim().length > 0;
  if (filter.kind === "toggle") return filter.value !== (filter.defaultValue ?? false);
  if (filter.kind === "multi") return filter.values.length > 0;
  return filter.defaultValue !== undefined && filter.value !== filter.defaultValue;
}

/**
 * A select filter the narrow terminal bar leaves out behind `+N`. Its menu is
 * not drawn, so this keeps what its SelectButton gives when it is: the handle a
 * pane shortcut opens it by (`controlRef`), and the remote `select` node that
 * sets it. Through React's own ref, so the drawn button's unmount, clearing the
 * ref, lands before this sets it, and the other way when the bar widens again.
 */
function OmittedSelectFilter({ filter, open }: { filter: QueryBarSelectFilter; open: () => void }) {
  const { label, value, options, onChange } = filter;
  useRemoteUiNode({
    role: "select",
    label,
    actions: {
      select: (next: unknown) => {
        const candidate = typeof next === "string" ? next : (next as { value?: string } | null | undefined)?.value;
        const match = options.find((option) => option.value === candidate);
        if (match && !match.disabled && match.value !== value) onChange(match.value);
      },
    },
    metadata: { value, options: options.map((option) => ({ value: option.value, label: optionDisplayLabel(option) })), omitted: true },
  });
  useImperativeHandle(filter.controlRef, () => ({ open }), [open]);
  return null;
}

/** The `+N` standing for the filters a narrow bar leaves out: a click, or its remote `press`, offers them. */
function OmittedFiltersMarker({ count, label, onOpen }: { count: number; label: string; onOpen: () => void }) {
  const colors = useThemeColors();
  useRemoteUiNode({ role: "button", label, actions: { press: onOpen }, metadata: { omittedFilters: count } });
  return (
    <Box flexShrink={0} height={1} onMouseDown={onOpen} cursor="pointer" data-gloom-interactive="true" data-gloom-label={label}>
      <Text fg={colors.textDim}>{`+${count}`}</Text>
    </Box>
  );
}

export interface QueryBarSearchFocus {
  /** The search field owns the keyboard; the pane's own keys wait. */
  active: boolean;
  /** Hands the keyboard to the field, again if it already has it. */
  focus: () => void;
  /** Gives the keyboard back to the pane. */
  blur: () => void;
  /** Spread into `QueryBar`'s `search` beside `value`, `onChange`, `placeholder` and `focused`. */
  searchProps: Pick<QueryBarSearch, "active" | "onActiveChange" | "focusToken" | "inputRef">;
}

/**
 * Whether a pane's `QueryBar` search owns the keyboard. `/` already focuses
 * it through the bar, so a pane binds `/` itself only to add a condition.
 */
export function useQueryBarSearch(): QueryBarSearchFocus {
  const [active, setActive] = useState(false);
  const [focusToken, setFocusToken] = useState(0);
  const inputRef = useRef<InputRenderable | null>(null);
  const focus = useCallback(() => {
    setActive(true);
    setFocusToken((token) => token + 1);
  }, []);
  const blur = useCallback(() => setActive(false), []);
  const onActiveChange = useCallback((next: boolean) => (next ? focus() : blur()), [blur, focus]);
  return { active, focus, blur, searchProps: { active, onActiveChange, focusToken, inputRef } };
}

/** The bar's context, as a footer reads its status: a capital first, and no year a reader knows. */
const contextLine = (text: string) => sentenceStart(withoutPlainYears(formatDaysInText(text)));

/**
 * The one row above a list that narrows or reorders it: search, filters, a view
 * switch. Every pane with query controls uses it, so they read and behave the
 * same everywhere. The desktop draws soft chips with menus; the terminal keeps
 * text controls and the choice dialogs.
 */
export function QueryBar({ width, search: rawSearch, filters: rawFilters = [], view: rawView, meta: givenMeta, asOf: givenAsOf, leading }: QueryBarProps) {
  const language = useAppLanguage();
  const search = useMemo(() => rawSearch ? {
    ...rawSearch,
    placeholder: typeof rawSearch.placeholder === "string"
      ? zhOnlyText(rawSearch.placeholder, language)
      : rawSearch.placeholder.map((text) => zhOnlyText(text, language)),
  } : undefined, [language, rawSearch]);
  // Measure and render the same captions. Option labels can be symbols or user names.
  const filters = useMemo(() => rawFilters.map((filter) => ({
    ...filter,
    label: t(filter.label),
    ...(filter.kind === "multi"
      ? { options: filter.options.map((option) => localizeMultiSelectOption(option, language)) }
      : filter.kind === "text"
        ? { placeholder: zhOnlyText(filter.placeholder, language), ...(filter.submitLabel ? { submitLabel: zhOnlyText(filter.submitLabel, language) } : {}) }
        : filter.kind === "toggle"
          ? { ...(filter.short ? { short: zhOnlyText(filter.short, language) } : {}) }
          : { options: filter.options.map((option) => localizeSelectOption(option, language)) }),
  })), [rawFilters, language]);
  const view = rawView && {
    ...rawView,
    label: t(rawView.label ?? (rawView.chartRange ? "Range" : "View")),
    options: rawView.options.map((option) => localizeSelectOption(option, language)),
  };
  const viewClaim = usePaneViewNavigation(view && rawView?.navigation === undefined ? view : null, "view");
  const viewMarker = useStripMarker(rawView?.navigation || viewClaim);
  const selector = filters.find((filter): filter is QueryBarSelectFilter => (
    (filter.kind === undefined || filter.kind === "select")
    && filter.navigation === undefined
    && (filter.heading === true || filter.chartRange === true || (!!filter.inline && filter.defaultValue === undefined))
    && filter.options.filter((option) => !option.disabled).length > 1
  ));
  const selectorMarker = useStripMarker(usePaneViewNavigation(selector ?? null, "selector"));
  // One the pane steps itself.
  const stepped = filters.find((filter): filter is QueryBarSelectFilter => "navigation" in filter && !!filter.navigation);
  const steppedMarker = useStripMarker(stepped?.navigation || null);
  const ui = useUiHost();
  const captureDatesData = useCaptureDatesData();
  const asOf = captureDatesData || !givenAsOf ? undefined : contextLine(givenAsOf);
  const meta = givenMeta && contextLine(givenMeta);
  const colors = useThemeColors();
  const HostQueryBar = ui.QueryBar as ComponentType<HostQueryBarProps> | undefined;
  const localInputRef = useRef<InputRenderable | null>(null);
  const fallbackTextRef = useRef<InputRenderable | null>(null);
  const inputRef = search?.inputRef ?? localInputRef;
  const [openRequest, setOpenRequest] = useState<{ id: string; token: number } | null>(null);
  const narrowingCount = filters.filter(isNarrowing).length;
  const resetChartView = useChartViewReset();
  /** A choice on a control; one that picks a chart's range, made again, resets the charts' view instead. */
  const choose = <T extends string>(
    control: { value: T; onChange: (value: T) => void; chartRange?: boolean },
    next: T,
  ) => {
    if (control.chartRange && next === control.value) resetChartView();
    else control.onChange(next);
  };

  const resetAll = useCallback(() => {
    for (const filter of filters) {
      if (!isNarrowing(filter)) continue;
      if (filter.kind === "toggle") filter.onChange(filter.defaultValue ?? false);
      else if (filter.kind === "text") filter.onChange("");
      else if (filter.kind === "multi") filter.onChange([]);
      else if (filter.defaultValue !== undefined) filter.onChange(filter.defaultValue);
    }
  }, [filters]);

  // The active choice of each select filter and the view, like tabs expose
  // their active value, so automation can confirm what the pane shows.
  const selections = [
    ...filters.flatMap((filter) => {
      if (filter.kind === "text" || filter.kind === "toggle" || filter.kind === "multi") return [];
      const current = filter.options.find((option) => option.value === filter.value);
      return [{ id: filter.id, value: String(filter.value), label: current ? optionDisplayLabel(current) : null, ...filter.heading ? { heading: true } : {} }];
    }),
    ...(view ? [{
      id: "view",
      value: String(view.value),
      label: (() => {
        const option = view.options.find((entry) => entry.value === view.value);
        return option ? optionDisplayLabel(option) : null;
      })(),
      // A nested tab strip's choice is the open tab.
      ...view.start ? { heading: true } : {},
    }] : []),
  ];

  const { openFilters } = useQueryBarKeys({
    search,
    filters,
    view,
    narrowingCount,
    resetAll,
    // The search bar focuses its input once it is active. Focusing it here,
    // mid-keypress, would let the terminal type the "/" into it.
    focusSearch: () => search?.onActiveChange(true),
  });

  useRemoteUiNode({
    role: "query-bar",
    label: t("Query bar"),
    actions: { clear: resetAll },
    metadata: { narrowing: narrowingCount, search: search?.value ?? null, view: view?.value ?? null, selections },
  });

  const collapseInline = (!!asOf || !!view && !view.start) && filters.some(collapsibleInline)
    && terminalRowCells(width, { search, filters, view, asOf }) > width;
  const collapseView = collapseInline && !!view && !view.start
    && terminalRowCells(width, { search, filters, view, asOf }, true) > width;
  const showAsOf = asOf && (!collapseInline || terminalRowCells(width, { search, filters, view, asOf }, true, collapseView) <= width);
  const omitted = omittedTerminalFilters(width, { search, filters, view, asOf: showAsOf ? asOf : undefined, meta, leading },
    collapseInline, collapseView, narrowingCount >= 2);
  const terminalSearchWidth = (() => {
    if (!search) return 0;
    const base = baseTerminalSearchCells(width);
    if (leading || omitted.length > 0) return base;
    const wanted = wantedTerminalSearchCells(width, search);
    if (wanted <= base) return base;
    const viewAtEnd = !!view && !view.start;
    const usedParts = [
      base,
      ...filters.map((filter) => terminalFilterCells(filter, collapseInline)),
      ...(narrowingCount >= 2 ? [displayWidth(t("clear"))] : []),
      ...(view ? [collapseView
        ? displayWidth(view.options.find((option) => option.value === view.value)?.label ?? "")
        : segmentCells(view.options)] : []),
      ...(viewAtEnd || meta || showAsOf ? [0] : []),
      ...(typeof showAsOf === "string" ? [displayWidth(showAsOf)] : []),
      ...(meta ? [displayWidth(meta)] : []),
    ];
    const used = 2 + usedParts.reduce((sum, part) => sum + part, 0) + 2 * Math.max(0, usedParts.length - 1);
    return Math.min(wanted, base + Math.max(0, width - used));
  })();

  const searchNode = search ? (
    <InputSearchBar
      value={search.value}
      focused={search.focused}
      active={search.active}
      width={HostQueryBar ? "100%" : terminalSearchWidth}
      focusToken={search.focusToken ?? 0}
      inputRef={inputRef}
      placeholder={search.placeholder}
      debounceMs={search.debounceMs ?? 80}
      normalizeValue={search.normalizeValue}
      appearance={HostQueryBar ? "plain" : "strip"}
      onNavigateDown={search.onNavigateDown ?? (() => search.onActiveChange(false))}
      onFocus={() => search.onActiveChange(true)}
      onBlur={() => search.onActiveChange(false)}
      onQueryChange={search.onChange}
      onStep={search.onStep}
    />
  ) : null;

  const textNodes = new Map<string, ReactNode>();
  for (const filter of filters) {
    if (filter.kind !== "text") continue;
    textNodes.set(filter.id, (
      <InputSearchBar
        value={filter.value}
        focused={filter.focused}
        active={filter.active}
        width={HostQueryBar ? "100%" : textFieldCells(filter) + displayWidth(filter.label) + 1}
        focusToken={filter.focusToken ?? 0}
        inputRef={filter.inputRef ?? fallbackTextRef}
        placeholder={filter.placeholder}
        debounceMs={filter.debounceMs ?? 80}
        glyph={filter.label}
        appearance={HostQueryBar ? "plain" : "strip"}
        onNavigateDown={() => filter.onActiveChange(false)}
        onFocus={() => filter.onActiveChange(true)}
        onBlur={() => filter.onActiveChange(false)}
        onQueryChange={filter.onChange}
        onSubmit={filter.onSubmit}
      />
    ));
  }

  const items = useMemo<HostQueryBarItem[]>(() => filters.map((filter) => {
    if (filter.kind === "text") {
      return {
        id: filter.id,
        kind: "text",
        label: filter.label,
        valueLabel: filter.value,
        narrowing: isNarrowing(filter),
        options: [],
        node: textNodes.get(filter.id),
        active: filter.active,
        width: textFieldCells(filter, false),
        submitLabel: filter.submitLabel,
        onSubmit: filter.onSubmit ? () => filter.onSubmit!(filter.value) : undefined,
        onActivate: () => {
          filter.onActiveChange(true);
          filter.inputRef?.current?.focus?.();
        },
        onSelect: () => {},
        onToggle: () => {},
        onReset: () => filter.onChange(""),
      };
    }
    if (filter.kind === "toggle") {
      return {
        id: filter.id,
        kind: "toggle",
        label: filter.label,
        short: filter.short,
        valueLabel: filter.label,
        narrowing: isNarrowing(filter),
        checked: filter.value,
        options: [],
        onSelect: () => {},
        onToggle: () => filter.onChange(!filter.value),
        onReset: () => filter.onChange(filter.defaultValue ?? false),
      };
    }
    if (filter.kind === "multi") {
      return {
        id: filter.id,
        kind: "multi",
        label: filter.label,
        valueLabel: summarizeMultiSelectValues({
          options: filter.options,
          selectedValues: filter.values,
          emptyLabel: t(filter.emptyLabel ?? "All"),
          language,
        }),
        narrowing: filter.values.length > 0,
        options: filter.options.map((option) => ({
          value: option.value,
          label: multiSelectOptionLabel(option, language),
          group: option.group,
          description: multiSelectOptionDescription(option, language),
          disabled: option.disabled,
          selected: filter.values.includes(option.value),
        })),
        onSelect: (value: string) => filter.onChange(toggleMultiSelectValue(filter.options, filter.values, value)),
        onToggle: () => {},
        onReset: () => filter.onChange([]),
      };
    }
    const selectFilter = filter as QueryBarSelectFilter;
    const current = selectFilter.options.find((option) => option.value === selectFilter.value);
    return {
      id: selectFilter.id,
      kind: "select",
      label: selectFilter.label,
      valueLabel: current ? optionDisplayShort(current) : String(filter.value),
      narrowing: isNarrowing(selectFilter),
      inline: selectFilter.inline === true,
      scrolls: selectFilter.scrolls,
      options: selectFilter.options.map((option) => ({
        value: option.value,
        label: optionDisplayLabel(option),
        group: option.group,
        description: option.displayDescription ?? option.description,
        disabled: option.disabled,
        selected: option.value === selectFilter.value,
        hint: option.hint,
        color: option.color,
      })),
      onSelect: (value: string) => {
        if (value !== selectFilter.value) selectFilter.onChange(value);
        else if (selectFilter.chartRange) resetChartView();
      },
      onToggle: () => {},
      onReset: () => { if (selectFilter.defaultValue !== undefined) selectFilter.onChange(selectFilter.defaultValue); },
    };
    // textNodes is rebuilt from `filters` each render.
  }), [filters, language]);

  // Pane shortcuts open a filter through its SelectControl ref on every host.
  const tokenRef = useRef(0);
  const hostControls = useMemo(() => new Map(filters.map((filter) => [filter.id, {
    open: () => setOpenRequest({ id: filter.id, token: ++tokenRef.current }),
  }])), [filters]);
  if (HostQueryBar) {
    for (const filter of filters) {
      if (filter.kind !== "toggle" && filter.kind !== "multi" && filter.kind !== "text") assignRef(filter.controlRef, hostControls.get(filter.id) ?? null);
    }
    return (
      <HostQueryBar
        search={search ? {
          node: searchNode,
          filled: search.value.length > 0,
          active: search.active,
          onActivate: () => {
            search.onActiveChange(true);
            inputRef.current?.focus?.();
          },
          onClear: () => search.onChange(""),
        } : undefined}
        items={items}
        view={view ? {
          value: view.value,
          options: view.options.map((option) => ({ value: option.value, label: optionDisplayLabel(option), hint: option.hint, disabled: option.disabled })),
          onChange: (value: string) => {
            if (value !== view.value) view.onChange(value);
            else if (view.chartRange) resetChartView();
          },
          start: view.start,
          label: view.label,
        } : undefined}
        onClearAll={narrowingCount >= 2 ? resetAll : undefined}
        meta={meta}
        asOf={asOf}
        leading={leading}
        openRequest={openRequest}
      />
    );
  }

  const viewStrip = view ? collapseView ? (
    <SelectButton label={view.label} showLabel={false} value={view.value} options={view.options} onChange={(value) => choose(view, value)} />
  ) : (
    <Box flexShrink={view.options.length > TERMINAL_SEGMENT_LIMIT ? 1 : 0} minWidth={0}>
      <TerminalChoiceStrip
        options={view.options.map((option) => ({ value: option.value, label: optionDisplayLabel(option), hint: option.hint, disabled: option.disabled }))}
        value={view.value}
        onChange={(value) => choose(view, value)}
        marker={viewMarker}
        focused={view.focused}
        shortcutScope={view.shortcutScope}
      />
    </Box>
  ) : null;
  const viewAtEnd = !!view && !view.start;
  const omittedIds = new Set(omitted.map((filter) => filter.id));
  const omittedLabel = tf(omitted.length === 1 ? "{count} more filter: {filters}" : "{count} more filters: {filters}", {
    count: omitted.length,
    filters: omitted.map(queryBarFilterSummary).join(", "),
  });
  return (
    <Box height={1} width={width} flexDirection="row" gap={2} paddingX={1} overflow="hidden" flexShrink={0}>
      {view?.start ? viewStrip : null}
      {leading ? <Box flexShrink={0} height={1}>{leading}</Box> : null}
      {searchNode}
      {filters.map((filter) => {
        if (omittedIds.has(filter.id)) return null;
        if (filter.kind === "text") {
          const canSubmit = Boolean(filter.submitLabel && filter.onSubmit);
          return (
            <Box key={filter.id} flexDirection="row" gap={1} flexShrink={0}>
              {textNodes.get(filter.id)}
              {canSubmit ? (
                <Box
                  flexShrink={0}
                  height={1}
                  onMouseDown={() => filter.onSubmit!(filter.value)}
                  cursor="pointer"
                  data-gloom-interactive="true"
                  data-gloom-label={filter.submitLabel}
                >
                  <Text fg={filter.active || filter.value.trim().length > 0 ? colors.textBright : colors.textDim}>{`[${filter.submitLabel}]`}</Text>
                </Box>
              ) : null}
            </Box>
          );
        }
        if (filter.kind === "toggle") {
          // A squeezed checkbox wraps its label out of the one-row bar.
          return (
            <Box key={filter.id} flexShrink={0}>
              <Checkbox label={filter.label} displayLabel={filter.short} checked={filter.value} onChange={filter.onChange} />
            </Box>
          );
        }
        if (filter.kind === "multi") {
          return (
            <MultiSelectDialogButton
              key={filter.id}
              label={filter.label}
              title={filter.title ?? filter.label}
              options={[...filter.options]}
              selectedValues={filter.values}
              emptyLabel={t(filter.emptyLabel ?? "All")}
              onOpenChange={filter.onOpenChange}
              onChange={(values: string[]) => filter.onChange(values)}
            />
          );
        }
        const selectFilter = filter as QueryBarSelectFilter;
        if (selectFilter.inline && !(collapseInline && collapsibleInline(selectFilter))) {
          return (
            <Box key={selectFilter.id} flexDirection="row" gap={1} flexShrink={selectFilter.options.length > TERMINAL_SEGMENT_LIMIT ? 1 : 0} minWidth={0}>
              <Box flexShrink={0}><Text fg={colors.textMuted}>{selectFilter.label}</Text></Box>
              <TerminalChoiceStrip
                options={selectFilter.options.map((option) => ({ value: option.value, label: optionDisplayShort(option), hint: option.hint, disabled: option.disabled }))}
                value={selectFilter.value}
                onChange={(value) => choose(selectFilter, value)}
                marker={selectFilter === selector ? selectorMarker : selectFilter === stepped ? steppedMarker : "[]"}
              />
            </Box>
          );
        }
        return (
          <SelectButton
            key={filter.id}
            label={filter.label}
            title={filter.title}
            value={filter.value}
            options={filter.options}
            onChange={filter.onChange}
            controlRef={filter.controlRef}
            emphasized={isNarrowing(filter)}
          />
        );
      })}
      {omitted.map((filter) => filter.kind === "text" || filter.kind === "toggle" || filter.kind === "multi" ? null : (
        <OmittedSelectFilter key={filter.id} filter={filter} open={() => openFilters([filter.id])} />
      ))}
      {omitted.length > 0 && (
        <OmittedFiltersMarker count={omitted.length} label={omittedLabel} onOpen={() => openFilters(omitted.map((filter) => filter.id))} />
      )}
      {narrowingCount >= 2 && (
        // Whole or not at all, as every control is: the context after it gives way first (`cle` read as nothing).
        <Box flexShrink={0} onMouseDown={resetAll} cursor="pointer"><Text fg={colors.textDim}>{t("clear")}</Text></Box>
      )}
      {(viewAtEnd || meta || showAsOf) && <Box flexGrow={1} />}
      {/* The as-of keeps its width; the context after it gives way before the controls when the row runs short. */}
      {showAsOf ? <Box flexShrink={0}><Text fg={colors.textMuted} wrapMode="none">{asOf}</Text></Box> : null}
      {meta && (
        <Box flexShrink={1} minWidth={0} height={1} overflow="hidden">
          <Text fg={colors.textMuted} wrapMode="none" truncate flexShrink={1} minWidth={0}>{meta}</Text>
        </Box>
      )}
      {viewAtEnd ? viewStrip : null}
    </Box>
  );
}
