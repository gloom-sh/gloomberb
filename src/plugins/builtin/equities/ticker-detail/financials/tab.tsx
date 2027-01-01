import { tf } from "../../../../../i18n";
import { useAppLanguage } from "../../../../../i18n/react";
import { displayedPeriodEnd, financialDay, financialLineLabel, financialText, financialValueText } from "./display";
import { statementTradingBasisNote } from "../../../../../market-data/statement-split-basis";
import { regularSessionValuationStamp, valuationPriceFooter } from "../../../../../market-data/quotes/regular-session-valuation";
import { Box, Text, useRendererHost, useUiCapabilities, TextAttributes, type ScrollBoxRenderable } from "../../../../../ui";
import { useOptionalDialog } from "../../../../../ui/dialog";
import { choiceDialog } from "../../../../../components/ui";
import { useShortcut } from "../../../../../react/input";
import { useCallback, useEffect, useMemo, useRef, useState, type SetStateAction } from "react";
import { useAppSelector, usePaneStateValue, usePaneTicker } from "../../../../../state/app/context";
import {
  DataTableView,
  DisclosureMarker,
  Notice,
  PaneLinkMenu,
  PaneStatusBody,
  QueryBar,
  usePaneFooter,
  usePaneNoticeFooter,
  type DataTableCell,
  type DataTableColumn,
} from "../../../../../components";
import { colors, priceColor } from "../../../../../theme/colors";
import { notMeaningfulColor } from "../../../../../components/ui/not-meaningful";
import { isNotMeaningful } from "../../../../../utils/growth";
import { useRemoteUiNode } from "../../../../../remote/semantic-tree";
import { fiscalYearEndMonth } from "../../../../../utils/fiscal-period";
import { chineseFinancialLocale, displayWidth } from "../../../../../utils/format";
import { FILL_FIELDS, FINANCIAL_VINTAGE_NOTICE, filledPeriodPublications, filledPeriodsNote, financialStatementBasisNote, stalePeriodNote } from "../../../../../utils/financial-statements";
import { filedFigureSource } from "../../../../../utils/filed-figure-source";
import { logFailure } from "../../../../../utils/log-failure";
import { newestPeriodOnRight, periodSlots } from "../../../../../utils/period-columns";
import {
  FINANCIAL_COL_W,
  financialLabelWidth,
  financialPeriodWidth,
  FINANCIAL_SUB_TABS,
  collectDefaultCollapsedGroupIds,
  collectGroupIds,
  financialCellParts,
  financialColumnName,
  financialColumnMonths,
  financialColumnPeriod,
  financialGrowthBasis,
  financialGrowthHeading,
  financialTableRows,
  financialPeriodEnd,
  financialPeriodFiling,
  financialPeriodHeaderLabel,
  financialReportFigure,
  formatFinancialCell,
  formatFinancialCellValue,
  financialStatementCurrency,
  financialStatementLimitations,
  quarterlyCoverage,
  financialStatementPeriods,
  financialSubTabFields,
  latestFinancialPeriodEnd,
  notInYetNote,
  trailingNotInYetNote,
  resolveFinancialPeriod,
  resolveFinancialPeriodOption,
  semanticGrowthValue,
  selectFinancialStatements,
  type FinancialPeriod,
  type FinancialTableRow,
} from "./model";
import type { FinancialTableStatement } from "./aggregation";
import {
  FINANCIAL_SECTIONS,
  RATIO_TABS,
  blankRatioPeriodsNote,
  buildRatioTableModel,
  latestRunwayPeriodEnd,
  oldestRatioPeriodEnd,
  periodEndClose,
  ratioOpenings,
  ratioPeriodEnd,
  ratioPeriods,
  todaysRatioPricing,
  resolveFinancialSectionKey,
  visibleRatios,
  type RatioAmount,
} from "./ratios";
import {
  periodEndNameCell,
  PERIOD_END_ROW,
  PeriodEndHistoryLoader,
  RatioTable,
  periodEndCell,
  ratioMetricColumn,
  type PeriodEndHistoryState,
  type PeriodEndRow,
  type RatioTableColumn,
} from "./ratio-table";
import { getLanguage, t } from "../../../../../i18n";
import { useTranslationRevision } from "../../../../../i18n/react";
import { valuationEpsNote } from "../pe-basis";
import { ratioBlankNote, ratioCurrencyNotes, ratioPriceNote, ratioText } from "./ratio-display";
import { useExchangeResultsNotes } from "./exchange-results";
import { filedSourceChoices, type FiledFigureEntry } from "./filed-sources";
import { ExchangeStatementTable } from "./exchange-table";
import { latestBalanceSheetDate, useOfferingNote, useRunwayOfferings } from "./offerings";
import { burnsCash, cashRunway, runwayOfferingNote } from "../../../../../utils/cash-runway";
import { useBoundTicker } from "../../../shared/ticker-request";
import { createValuationCurrencyContext } from "../../../../../time-series/valuation-currency";
import { estimatedPerShareNote } from "../../../../../utils/estimated-per-share";

function financialHint(action: string, suffix: string): string {
  const label = financialText(action);
  return label === action ? suffix : ` ${label}`;
}

const RATIOS_SEGMENT = "ratios";
type FinancialView = FinancialPeriod | "exchange";

type FinancialTableColumn = DataTableColumn & (
  | { id: "metric"; kind: "metric" }
  | { id: string; kind: "statement"; statement: FinancialTableStatement; /** Its place among the periods. */ index: number; filingUrl?: string; /** The table's last column. */ last: boolean }
  /** A period's growth, which a rendered-view report's CSV and JSON carry in a column of its own; never drawn. */
  | { id: string; kind: "growth"; statement: FinancialTableStatement }
);

const NO_COLLAPSED_GROUPS: ReadonlySet<string> = new Set();

/** A group's name in the metric column. */
function financialGroupNameCell(
  row: Extract<FinancialTableRow, { kind: "group" }>,
  color: string,
  attributes: number,
): Pick<DataTableCell, "text" | "value" | "reportText" | "contentWidth" | "content"> {
  const indent = " ".repeat(row.depth * 2);
  const label = financialLineLabel(row);
  const marker = row.toggleable ? (row.expanded ? "\u25be" : "\u25b8") : " ";
  return {
    text: `${indent}${marker} ${label}`,
    value: `${indent}${marker} ${row.unitLabel}`,
    // A report reads the line's name; the marker is a control drawn beside it. A folded group says which line its
    // figures are (Per Share (Diluted EPS)), which the row drawn closed leaves to the eye.
    reportText: row.summaryLabel ? `${row.unitLabel} (${row.summaryLabel})` : row.unitLabel,
    contentWidth: displayWidth(indent) + displayWidth(marker) + 1 + displayWidth(label),
    content: (
      <Box flexDirection="row" alignItems="center" gap={1} paddingLeft={displayWidth(indent)}>
        {row.toggleable ? <DisclosureMarker expanded={!!row.expanded} color={color} /> : <Text> </Text>}
        <Text fg={color} attributes={attributes}>{label}</Text>
      </Box>
    ),
  };
}
/** The statement's lines under the day each period ends. */
type StatementTableRow = FinancialTableRow | PeriodEndRow;

const financialRowKey = (row: StatementTableRow) => row.id;
const financialRowBackground = (row: StatementTableRow) => (
  row.kind === "group" && row.depth === 0 ? colors.panel : undefined
);
const isStatementLine = (row: StatementTableRow) => row.kind !== "period-end";

/** The fiscal period, plus the column's currency when the table has no single one. The day it ends is the first row. */
function financialColumnHeader(
  statement: FinancialTableStatement,
  kind: FinancialPeriod,
  yearEndMonth: number | null,
  sharedCurrency: string | undefined,
): string {
  const header = financialColumnName(statement, kind, yearEndMonth);
  return !sharedCurrency && statement.currency ? `${header} ${statement.currency}` : header;
}

export function ResolvedFinancialsTab({
  width,
  focused,
  financials,
  headerScrollId,
  bodyScrollId,
  allowArrowSubTabNavigation = true,
}: {
  width: number;
  focused: boolean;
  financials: ReturnType<typeof usePaneTicker>["financials"];
  headerScrollId?: string;
  bodyScrollId?: string;
  allowArrowSubTabNavigation?: boolean;
}) {
  const language = useAppLanguage();
  // Keyed on the snapshot so the derived statement lists, columns, and rows
  // below keep their identity across renders that only move the selection;
  // the table memoizes rows on exactly those references.
  const annualStatements = useMemo(
    () => [...(financials?.annualStatements ?? [])].sort((a, b) => a.date.localeCompare(b.date)),
    [financials],
  );
  const quarterlyStatements = useMemo(
    () => [...(financials?.quarterlyStatements ?? [])].sort((a, b) => a.date.localeCompare(b.date)),
    [financials],
  );
  const comparisonCurrency = financialStatementCurrency(financials, [...annualStatements, ...quarterlyStatements]);
  const hasAnnualStatements = annualStatements.length > 0;
  const hasQuarterlyStatements = quarterlyStatements.length > 0;
  const fallbackPeriod: FinancialPeriod = hasAnnualStatements ? "annual" : "quarterly";
  const [storedPeriod, setStoredPeriod] = usePaneStateValue<FinancialView>("financialPeriod", fallbackPeriod);
  const period = resolveFinancialPeriodOption(storedPeriod) ?? fallbackPeriod;
  const [storedSubTab, setStoredSubTab] = usePaneStateValue<string>("financialSubTab", FINANCIAL_SUB_TABS[0]!.key);
  const resolvedSubTabKey = resolveFinancialSectionKey(storedSubTab);
  const subTabIdx = Math.max(0, FINANCIAL_SECTIONS.findIndex((tab) => tab.key === resolvedSubTabKey));
  // Ratios open collapsed: the inputs behind each one show on demand. A capture of a ratio tab opens them all
  // (`financialRatiosExpanded`), so the picture holds the inputs the report lists.
  const [ratiosExpanded] = usePaneStateValue<boolean>("financialRatiosExpanded", false);
  const [collapsedGroups, setCollapsedGroups] = useState<Set<string>>(() => new Set([
    ...collectDefaultCollapsedGroupIds(FINANCIAL_SUB_TABS.flatMap((tab) => tab.rows)),
    ...ratiosExpanded ? [] : RATIO_TABS.flatMap((tab) => tab.ratios.map((ratio) => ratio.id)),
  ]));
  const [selectedRowId, setSelectedRowId] = useState<string | null>(null);
  // `o` opens the sources of the line under the cursor (set below, once the lines are built).
  const openSelectedSourcesRef = useRef<(() => void) | null>(null);
  const bodyScrollRef = useRef<ScrollBoxRenderable>(null);
  const headerScrollRef = useRef<ScrollBoxRenderable>(null);
  // The periods newest first, or with the newest on the right (`newestPeriod`).
  const newestRight = useAppSelector((state) => newestPeriodOnRight(state.config));
  const { nativePaneChrome } = useUiCapabilities();
  const section = FINANCIAL_SECTIONS[subTabIdx]!;
  const ratioTab = section.kind === "ratio" ? section.tab : null;
  // A ratio tab builds its own rows; the statement rows below idle on Income.
  const subTab = section.kind === "statement" ? section.tab : FINANCIAL_SUB_TABS[0]!;
  const exchangeStatements = useMemo(() => ratioTab ? [] : (financials?.taiwanExchangeStatements ?? [])
    .filter((statement) => statement.kind === subTab.key)
    .sort((a, b) => b.periodEnd.localeCompare(a.periodEnd)), [financials?.taiwanExchangeStatements, ratioTab, subTab.key]);
  const [exchangePeriod, setExchangePeriod] = usePaneStateValue<string>("financialExchangePeriod", "");
  const exchangeStatement = exchangeStatements.find((statement) => statement.periodEnd === exchangePeriod)
    ?? exchangeStatements[0];
  const showExchange = !!exchangeStatement && (storedPeriod === "exchange" || (!hasAnnualStatements && !hasQuarterlyStatements));
  // A ratio read over one quarter is not on the annual view, so its state does not count there.
  const quarterlyView = resolveFinancialPeriod(period, hasAnnualStatements, hasQuarterlyStatements) === "quarterly";
  const currentGroupIds = useMemo(
    () => ratioTab ? visibleRatios(ratioTab, quarterlyView).map((ratio) => ratio.id) : collectGroupIds(subTab.rows),
    [quarterlyView, ratioTab, subTab],
  );
  const hasCollapsedCurrentGroup = !showExchange && currentGroupIds.some((id) => collapsedGroups.has(id));
  const hasExpandedCurrentGroup = !showExchange && currentGroupIds.some((id) => !collapsedGroups.has(id));
  const setSubTabIdx = useCallback((next: SetStateAction<number>) => {
    setStoredSubTab((currentKey) => {
      const currentSubTabKey = resolveFinancialSectionKey(currentKey);
      const currentIndex = Math.max(0, FINANCIAL_SECTIONS.findIndex((tab) => tab.key === currentSubTabKey));
      const rawIndex = typeof next === "function" ? next(currentIndex) : next;
      const boundedIndex = ((rawIndex % FINANCIAL_SECTIONS.length) + FINANCIAL_SECTIONS.length) % FINANCIAL_SECTIONS.length;
      return FINANCIAL_SECTIONS[boundedIndex]?.key ?? FINANCIAL_SECTIONS[0]!.key;
    });
  }, [setStoredSubTab]);
  const selectSection = useCallback((key: string) => {
    setSubTabIdx(Math.max(0, FINANCIAL_SECTIONS.findIndex((tab) => tab.key === key)));
  }, [setSubTabIdx]);
  // The Ratios segment reopens the ratio tab last read.
  const [lastRatioKey, setLastRatioKey] = usePaneStateValue<string>("financialRatioTab", RATIO_TABS[0]!.key);
  useEffect(() => {
    if (ratioTab && ratioTab.key !== lastRatioKey) setLastRatioKey(ratioTab.key);
  }, [lastRatioKey, ratioTab, setLastRatioKey]);
  const selectAdjacentSubTab = useCallback((direction: -1 | 1) => {
    setSubTabIdx((current) => current + direction);
  }, [setSubTabIdx]);
  const views = useMemo(() => [
    { label: financialText("Annual"), value: "annual" as const, disabled: !hasAnnualStatements },
    { label: financialText("Quarterly"), value: "quarterly" as const, disabled: !hasQuarterlyStatements },
    ...(exchangeStatement ? [{ label: financialText("Exchange"), value: "exchange" as const, disabled: false }] : []),
  ], [language, hasAnnualStatements, hasQuarterlyStatements, !!exchangeStatement]);
  const resolvedPeriod = resolveFinancialPeriod(period, hasAnnualStatements, hasQuarterlyStatements);
  const activeView = showExchange ? "exchange" : resolvedPeriod;
  const canTogglePeriod = views.filter((view) => !view.disabled).length > 1;
  const togglePeriod = useCallback(() => {
    const options = views.filter((view) => !view.disabled);
    const next = options[(options.findIndex(({ value }) => value === activeView) + 1) % options.length];
    if (next) setStoredPeriod(next.value);
  }, [activeView, setStoredPeriod, views]);
  const toggleGroup = useCallback((groupId: string) => {
    setCollapsedGroups((current) => {
      const next = new Set(current);
      if (next.has(groupId)) next.delete(groupId);
      else next.add(groupId);
      return next;
    });
  }, []);
  const expandCurrentGroups = useCallback(() => {
    setCollapsedGroups((current) => {
      const next = new Set(current);
      for (const groupId of currentGroupIds) next.delete(groupId);
      return next;
    });
  }, [currentGroupIds]);
  const collapseCurrentGroups = useCallback(() => {
    setCollapsedGroups((current) => {
      const next = new Set(current);
      for (const groupId of currentGroupIds) next.add(groupId);
      return next;
    });
  }, [currentGroupIds]);

  // The active section and period are already the visible tab selections, so the
  // footer only carries what the controls cannot show.
  usePaneFooter("financials", () => ({
    info: [],
    hints: [
      {
        id: "section",
        key: `1-${FINANCIAL_SECTIONS.length}`,
        label: financialHint("Section", "section"),
        disabled: !financials,
        onPress: () => setSubTabIdx((current) => (current + 1) % FINANCIAL_SECTIONS.length),
      },
      {
        id: "period",
        key: "p",
        label: financialHint("Period", "eriod"),
        disabled: !canTogglePeriod,
        onPress: togglePeriod,
      },
      {
        id: "expand-groups",
        key: "e",
        label: financialHint("Expand", "xpand"),
        disabled: !hasCollapsedCurrentGroup,
        onPress: expandCurrentGroups,
      },
      {
        id: "collapse-groups",
        key: "c",
        label: financialHint("Collapse", "ollapse"),
        disabled: !hasExpandedCurrentGroup,
        onPress: collapseCurrentGroups,
      },
    ],
  }), [
    language,
    canTogglePeriod,
    collapseCurrentGroups,
    expandCurrentGroups,
    financials,
    hasCollapsedCurrentGroup,
    hasExpandedCurrentGroup,
    setSubTabIdx,
    togglePeriod,
  ]);

  const syncHeaderScroll = useCallback(() => {
    const body = bodyScrollRef.current;
    const header = headerScrollRef.current;
    if (body && header && header.scrollLeft !== body.scrollLeft) {
      header.scrollLeft = body.scrollLeft;
    }
  }, []);

  useShortcut((event) => {
    if (!focused) return;
    if (event.ctrl || event.meta || event.alt || event.super || event.targetEditable) return;
    const keyName = event.name || event.key || event.sequence;
    if (keyName === "p") {
      event.preventDefault();
      event.stopPropagation();
      togglePeriod();
    } else if (keyName === "e" && hasCollapsedCurrentGroup) {
      event.preventDefault();
      event.stopPropagation();
      expandCurrentGroups();
    } else if (keyName === "c" && hasExpandedCurrentGroup) {
      event.preventDefault();
      event.stopPropagation();
      collapseCurrentGroups();
    } else if (keyName === "o" && !event.repeat && openSelectedSourcesRef.current) {
      event.preventDefault();
      event.stopPropagation();
      openSelectedSourcesRef.current();
    } else if (/^[1-9]$/.test(keyName ?? "") && Number(keyName) <= FINANCIAL_SECTIONS.length) {
      event.preventDefault();
      event.stopPropagation();
      setSubTabIdx(Number(keyName) - 1);
    // With the newest on the right, Shift with an arrow goes to the table first (`⇧← more`), below.
    } else if (allowArrowSubTabNavigation && !(newestRight && event.shift) && keyName === "left") {
      event.preventDefault();
      event.stopPropagation();
      selectAdjacentSubTab(-1);
    } else if (allowArrowSubTabNavigation && !(newestRight && event.shift) && keyName === "right") {
      event.preventDefault();
      event.stopPropagation();
      selectAdjacentSubTab(1);
    }
  }, { phase: "before" });
  // A table with the newest on the right opens on its newest periods, and Shift with an arrow steps it back to older
  // ones. With nothing that way to show (every column fits), the key steps the statements, as it always does with the
  // newest first.
  useShortcut((event) => {
    if (event.ctrl || event.meta || event.alt || event.super || event.targetEditable || !event.shift) return;
    const keyName = event.name || event.key || event.sequence;
    if (keyName !== "left" && keyName !== "right") return;
    event.preventDefault();
    event.stopPropagation();
    selectAdjacentSubTab(keyName === "left" ? -1 : 1);
  }, { phase: "after", enabled: focused && newestRight && allowArrowSubTabNavigation });

  useEffect(() => {
    if (storedPeriod === "exchange") return;
    if (period === "annual" && !hasAnnualStatements && hasQuarterlyStatements) {
      setStoredPeriod("quarterly");
    } else if (period === "quarterly" && !hasQuarterlyStatements && hasAnnualStatements) {
      setStoredPeriod("annual");
    }
  }, [hasAnnualStatements, hasQuarterlyStatements, period, setStoredPeriod, storedPeriod]);

  const selected = useMemo(
    () => selectFinancialStatements(resolvedPeriod, subTab.key, annualStatements, quarterlyStatements, undefined, financials?.trailingStatement),
    [annualStatements, quarterlyStatements, resolvedPeriod, subTab.key, financials?.trailingStatement],
  );
  // A newest period with only some figures (an EPS alone) is left out of the columns, and a line says so, as it
  // does of a newer quarter the TTM passed over.
  const { statements: displayStatements, notInYet, trailingNotInYet } = selected;
  const previousStatementMap = selected.previousStatementMap;
  const growthBases = useMemo(() => displayStatements.map((statement) => financialGrowthBasis(statement, previousStatementMap.get(statement.date))),
    [displayStatements, previousStatementMap]);
  const growthHeading = useMemo(() => financialGrowthHeading(growthBases), [growthBases]);
  const growthBasis = [...new Set(growthBases.filter(Boolean))].join(" / ");
  useRemoteUiNode(!showExchange && !ratioTab && growthBasis ? {
    role: "report-notice",
    label: "Growth",
    getMetadata: () => ({ text: `Growth: ${growthBasis}.`, key: "growthBasis", value: growthBasis }),
  } : null);
  const yearEndMonth = useMemo(() => fiscalYearEndMonth(annualStatements), [annualStatements]);
  const annualDates = useMemo(() => new Set(annualStatements.map(({ date }) => date)), [annualStatements]);
  const periodFilings = financials?.periodFilings;
  const { rows, unit } = useMemo(
    () => financialTableRows(subTab.rows, displayStatements, collapsedGroups, language),
    [collapsedGroups, displayStatements, language, subTab.rows],
  );
  // The money unit most rows share heads the line names, so it is never cut with the query bar's text; rows in
  // another unit say theirs ("Interest Exp (mn)"), which the header says it leaves to them.
  const chineseDisplay = chineseFinancialLocale(language) !== null;
  const hasMoneyRows = rows.some((row) => row.format === "compact" && row.moneyUnit !== null);
  const moneyUnit = hasMoneyRows ? [comparisonCurrency, unit].filter(Boolean).join(" ") : "";
  const unitMarked = !!unit && rows.some((row) => row.unitLabel !== row.label);
  const metricHeader = moneyUnit
    ? `${moneyUnit}${!chineseDisplay && unitMarked ? " unless marked" : ""}`
    : chineseDisplay ? financialText("Metric") : "Metric";
  // The annual balance sheet leads with a newer quarter-end position.
  const periodHeaders = useMemo(() => displayStatements.map((statement) => financialColumnHeader(
    statement,
    financialColumnPeriod(statement, resolvedPeriod, annualDates),
    yearEndMonth,
    comparisonCurrency,
  )), [annualDates, comparisonCurrency, displayStatements, resolvedPeriod, yearEndMonth]);
  // The day each period ends: the table's first row, under the fiscal period that heads the column.
  const periodEnds = useMemo(() => displayStatements.map((statement) => financialPeriodEnd(statement) ?? ""), [displayStatements]);
  const datedPeriods = periodEnds.some(Boolean);
  // A period is as wide as its widest value and growth, so each pair sits as far from the next as from its own
  // growth and more periods fit; its header and its end date fit too. The ratio tabs keep their fixed width. Every
  // line of the statement counts, a collapsed group's too, so opening or closing one leaves the periods where they
  // are.
  const periodWidth = useMemo(() => {
    if (ratioTab) return Math.max(FINANCIAL_COL_W, financialPeriodWidth([], periodHeaders, periodEnds.map((end) => end && financialDay(end))));
    const everyRow = financialTableRows(subTab.rows, displayStatements, NO_COLLAPSED_GROUPS, language).rows;
    const values = [...everyRow, ...rows].flatMap((row) => displayStatements.map((statement) => (
      financialValueText(formatFinancialCellValue(row, statement, language))
    )));
    return financialPeriodWidth(values, periodHeaders, periodEnds.map((end, index) => end && displayedPeriodEnd(end, growthHeading.columns[index])));
  }, [language, displayStatements, growthHeading, periodEnds, periodHeaders, ratioTab, rows, subTab.rows]);
  const tableRows = useMemo<StatementTableRow[]>(() => datedPeriods ? [PERIOD_END_ROW, ...rows] : rows, [datedPeriods, rows]);
  // Newest first, or oldest first with the newest on the right (`newestPeriod`): each column keeps its place among
  // the periods newest first (`index`), which its growth, period end and filing are read at.
  const slots = useMemo(() => periodSlots(displayStatements, newestRight), [displayStatements, newestRight]);
  const columns = useMemo<FinancialTableColumn[]>(() => [
    {
      id: "metric",
      kind: "metric",
      label: metricHeader,
      displayLabel: chineseDisplay
        ? metricHeader
        : unitMarked ? tf("{unit} unless marked", { unit: moneyUnit }) : moneyUnit || financialText("Metric"),
      width: financialLabelWidth(width, periodWidth, displayStatements.length, nativePaneChrome),
      align: "left",
    },
    ...slots.map(({ period: statement, index, last }): FinancialTableColumn => ({
      id: `statement:${statement.date}:${index}`,
      kind: "statement",
      statement,
      index,
      filingUrl: financialPeriodFiling(periodFilings, statement, financialColumnPeriod(statement, resolvedPeriod, annualDates))?.url,
      last,
      label: financialPeriodHeaderLabel(periodHeaders[index]!, periodWidth),
      width: periodWidth,
      align: "right",
      headerColor: statement.date === "TTM" ? colors.textBright : colors.textDim,
    })),
  ], [language, moneyUnit, unitMarked, annualDates, displayStatements.length, metricHeader, nativePaneChrome, periodFilings, periodHeaders, periodWidth, resolvedPeriod, slots, width]);
  const periodEnd = latestFinancialPeriodEnd(displayStatements);
  // A report's CSV reads each period's growth in a column of its own (`Q2 FY27 YoY (%)`), its figures as numbers,
  // in the order the periods are drawn.
  const growthColumns = useMemo<FinancialTableColumn[]>(() => slots.flatMap(({ period: statement, index }) => growthBases[index] ? [{
    id: `growth:${statement.date}:${index}`,
    kind: "growth",
    statement,
    label: `${periodHeaders[index]!.trim()} ${growthBases[index]}`,
    width: FINANCIAL_COL_W,
    align: "right",
  }] : []), [growthBases, periodHeaders, slots]);
  // A figure read from the company's own filings opens its source: the filing at its page, or a quarter's two years to date.
  const dialog = useOptionalDialog();
  const rendererHost = useRendererHost();
  const figureSource = useCallback((row: StatementTableRow, statement: FinancialTableStatement) => {
    const field = row.kind === "metric" ? row.key : row.kind === "group" ? row.summaryKey : undefined;
    if (!field) return null;
    return filedFigureSource(statement, field, financialColumnMonths(statement, financialColumnPeriod(statement, resolvedPeriod, annualDates)));
  }, [annualDates, resolvedPeriod]);
  const openFigureSources = useCallback((row: StatementTableRow, entries: readonly FiledFigureEntry[]) => {
    const { choices, urls } = filedSourceChoices(entries);
    const open = (url: string | undefined) => {
      if (url) void rendererHost.openExternal(url).catch(logFailure("ticker-detail.financials", "Open a figure's filing failed"));
    };
    if (!dialog) return open(urls.values().next().value);
    const field = row.kind === "metric" ? row.key : row.kind === "group" ? row.summaryKey : undefined;
    const words = field ? FILL_FIELDS[field as keyof typeof FILL_FIELDS] : undefined;
    const line = words ? `${words.charAt(0).toUpperCase()}${words.slice(1)}` : row.kind === "period-end" ? "" : row.label;
    const title = language === "zh-CN" && row.kind !== "period-end" ? financialLineLabel(row) : line;
    void choiceDialog(dialog, {
      title: comparisonCurrency ? `${title}, ${comparisonCurrency}` : title,
      choices,
      logSource: "ticker-detail.financials",
      logMessage: "Open a figure's source failed",
    }).then((id) => open(id ? urls.get(id) : undefined)).catch(logFailure("ticker-detail.financials", "Open a figure's source failed"));
  }, [language, comparisonCurrency, dialog, rendererHost]);
  const filedEntries = useCallback((row: StatementTableRow, columns: readonly { statement: FinancialTableStatement; index: number }[]): FiledFigureEntry[] => (
    columns.flatMap(({ statement, index }) => {
      const source = figureSource(row, statement);
      return source ? [{ column: index, period: financialColumnName(statement, financialColumnPeriod(statement, resolvedPeriod, annualDates), yearEndMonth), source }] : [];
    })
  ), [annualDates, figureSource, resolvedPeriod, yearEndMonth]);
  // The line under the cursor's filed figures, newest first, which `o` opens.
  const selectedLine = ratioTab || showExchange ? undefined : rows.find((row) => row.id === selectedRowId);
  const selectedSources = useMemo(
    () => (selectedLine ? filedEntries(selectedLine, displayStatements.map((statement, index) => ({ statement, index }))) : []),
    [displayStatements, filedEntries, selectedLine],
  );
  const openSelectedSources = useCallback(() => {
    if (selectedLine && selectedSources.length) openFigureSources(selectedLine, selectedSources);
  }, [openFigureSources, selectedLine, selectedSources]);
  openSelectedSourcesRef.current = selectedSources.length ? openSelectedSources : null;
  usePaneFooter("financials-source", () => selectedSources.length ? {
    info: [],
    hints: [{ id: "filing", key: "o", label: financialHint("Open Filing", "pen filing"), title: financialText("Open Filing…"), onPress: openSelectedSources }],
  } : null, [language, openSelectedSources, selectedSources.length]);

  const renderCell = useCallback((
    row: StatementTableRow,
    column: FinancialTableColumn,
  ): DataTableCell => {
    if (column.kind === "growth") {
      if (row.kind === "period-end" || (row.kind === "group" && !row.summaryKey)) return { text: "" };
      const { growth } = financialCellParts(row, column.statement, previousStatementMap.get(column.statement.date), comparisonCurrency, language);
      const text = formatFinancialCell("", growth).growthText.trim();
      return { text, value: typeof growth === "number" && Number.isFinite(growth) ? growth * 100 : null, reportValueUnit: "%" };
    }
    if (row.kind === "period-end") {
      if (column.kind === "metric") return periodEndNameCell(growthHeading.shared);
      return periodEndCell(financialPeriodEnd(column.statement), column.width, nativePaneChrome || column.last, column.filingUrl, growthHeading.columns[column.index]);
    }
    if (column.kind === "metric") {
      if (row.kind === "group") {
        const labelColor = row.depth === 0 ? colors.textBright : colors.textDim;
        const labelAttributes = row.depth === 0 ? TextAttributes.BOLD : TextAttributes.NONE;
        return {
          ...financialGroupNameCell(row, labelColor, labelAttributes),
          color: labelColor,
          attributes: labelAttributes,
          onMouseDown: row.toggleable
            ? (event) => {
              event.preventDefault?.();
              event.stopPropagation?.();
              toggleGroup(row.id);
            }
            : undefined,
        };
      }

      const indent = " ".repeat(row.depth * 2 + 2);
      return {
        text: indent + financialLineLabel(row),
        reportText: indent + row.unitLabel,
        value: indent + row.unitLabel,
        color: colors.textDim,
      };
    }

    if (row.kind === "group" && !row.summaryKey) return {
      text: "",
    };

    const { formattedValue, growth } = financialCellParts(row, column.statement, previousStatementMap.get(column.statement.date), comparisonCurrency, language);
    const cell = formatFinancialCell(financialValueText(formattedValue), growth, column.width);
    const growthColorValue = semanticGrowthValue(growth, row.growthDirection);
    // The CSV reads the figure alone, as a number in its unit; its growth is a column of its own (growthColumns).
    const figure = financialReportFigure(row, column.statement, comparisonCurrency ?? column.statement.currency, language);
    // Pressing a figure read from the company's filings opens its source, as `o` does the line's.
    const filed = filedEntries(row, [column]);

    return {
      text: `${cell.valueText}${cell.growthText}`,
      value: figure.value,
      ...(figure.unit ? { reportValueUnit: figure.unit } : {}),
      ...(filed.length ? {
        onMouseDown: (event: { button?: number; preventDefault?: () => void; stopPropagation?: () => void }) => {
          if ((event?.button ?? 0) !== 0) return;
          event.preventDefault?.();
          event.stopPropagation?.();
          setSelectedRowId(row.id);
          openFigureSources(row, filed);
        },
      } : {}),
      content: (
        <Box flexDirection="row" width={column.width} {...(filed.length ? { cursor: "pointer" as const } : {})}>
          <Text
            attributes={row.kind === "group" ? TextAttributes.BOLD : TextAttributes.NONE}
            fg={colors.text}
          >
            {cell.valueText}
          </Text>
          <Text
            attributes={row.kind === "group" ? TextAttributes.BOLD : TextAttributes.NONE}
            // N/M growth as every pane draws it.
            fg={growthColorValue != null ? priceColor(growthColorValue) : isNotMeaningful(growth) ? notMeaningfulColor() : colors.text}
          >
            {cell.growthText}
          </Text>
        </Box>
      ),
    };
  }, [language, comparisonCurrency, filedEntries, growthHeading, nativePaneChrome, openFigureSources, previousStatementMap, toggleGroup]);
  useEffect(() => {
    if (rows.length === 0) {
      if (selectedRowId !== null) setSelectedRowId(null);
      return;
    }
    if (selectedRowId && rows.some((row) => row.id === selectedRowId)) return;
    setSelectedRowId(rows[0]!.id);
  }, [rows, selectedRowId]);

  // Ratio tabs share the statement columns: Income's periods, with TTM.
  const isValuation = ratioTab?.key === "valuation";
  const oldestPeriodEnd = oldestRatioPeriodEnd(displayStatements);
  const [loadedHistory, setHistory] = useState<PeriodEndHistoryState | null>(null);
  const history: PeriodEndHistoryState = isValuation && loadedHistory ? loadedHistory : { data: undefined, loading: isValuation, error: null };
  const currencies = useMemo(() => financials ? createValuationCurrencyContext(financials, history.fx) : null, [financials, history.fx]);
  const valuationFxCurrencies = isValuation ? currencies?.fxCurrencies(displayStatements).sort().join(",") ?? "" : "";
  const { symbol: boundSymbol, exchange: boundExchange } = useBoundTicker();
  const latestRunway = financials && ratioTab?.key === "liquidity" ? cashRunway(financials) : null;
  const runwayPeriodEnd = burnsCash(latestRunway) ? latestRunway.periodEnd : null;
  const runwayFilings = useRunwayOfferings(boundSymbol, boundExchange, runwayPeriodEnd);
  const ratioModel = useMemo(() => {
    if (!ratioTab) return null;
    const openings = ratioOpenings(resolvedPeriod, annualStatements, quarterlyStatements, displayStatements.find((statement) => statement.date === "TTM"));
    const price = (statement: FinancialTableStatement): RatioAmount => {
      if (!isValuation) return "no-price";
      if (!history.data) return history.error && !history.loading ? "no-price" : "loading";
      const date = ratioPeriodEnd(statement);
      const close = periodEndClose(history.data, date);
      return (close === undefined ? null : currencies?.priceInStatementUnits(statement, close, date)) ?? "no-price";
    };
    const expanded = new Set(ratioTab.ratios.map((ratio) => ratio.id).filter((id) => !collapsedGroups.has(id)));
    const todays = (statement: FinancialTableStatement) =>
      isValuation && financials && currencies ? todaysRatioPricing(financials, currencies, statement) : undefined;
    return buildRatioTableModel(ratioTab, ratioPeriods(displayStatements, openings, resolvedPeriod, price, { annual: annualStatements, quarterly: quarterlyStatements }, todays), expanded, financials?.profile,
      runwayPeriodEnd ? { periodEnd: runwayPeriodEnd, filings: runwayFilings } : undefined, language, comparisonCurrency);
  }, [
    annualStatements, collapsedGroups, currencies, displayStatements, history.data, history.error, history.loading,
    language, comparisonCurrency, isValuation, quarterlyStatements, ratioTab, resolvedPeriod, financials, runwayPeriodEnd, runwayFilings,
  ]);
  const translationRevision = useTranslationRevision();
  // The model's periods, in the order the statement columns are drawn: a column the tab has nothing for is left out
  // of it (buildRatioTableModel), and each reads its cells at its place among the model's periods.
  const ratioColumns = useMemo<RatioTableColumn[]>(() => {
    const periods = ratioModel?.periods ?? [];
    return [
      { ...ratioMetricColumn(width), displayLabel: ratioText("Ratio") },
      ...columns.flatMap((column) => {
        const index = column.kind === "statement" ? periods.findIndex(({ statement }) => statement === column.statement) : -1;
        return column.kind === "statement" && index >= 0 ? [{ ...column, index }] : [];
      }),
    ];
  }, [columns, ratioModel, translationRevision, width]);

  // The Balance Sheet and Liquidity show cash, which an offering filed since the latest balance sheet is not in yet.
  // Years filled from the listing's exchange, with the lines this table shows.
  const filledFields = useMemo(() => ratioTab ? undefined : financialSubTabFields(subTab), [ratioTab, subTab]);
  const filledPeriods = useMemo(() => filledPeriodsNote(displayStatements, filledFields), [displayStatements, filledFields]);
  // What ≈ marks, where a figure shown is an EPS or share count estimated where none was reported; the valuation
  // tab's P/E divides by EPS.
  const estimatedNote = useMemo(() => !ratioTab ? estimatedPerShareNote(displayStatements, filledFields)
    : isValuation ? estimatedPerShareNote(displayStatements, ["eps"]) : null, [displayStatements, filledFields, isValuation, ratioTab]);
  const filledDates = useMemo(() => filledPeriodPublications(displayStatements, filledFields), [displayStatements, filledFields]);
  // An HKEX company's latest period dated by its results announcement, unless the filled periods already date it, and
  // what was announced after it.
  const exchangeResults = useExchangeResultsNotes(boundSymbol, boundExchange, latestBalanceSheetDate(financials), filledDates);
  const balanceOfferingNote = useOfferingNote(boundSymbol, boundExchange, latestBalanceSheetDate(financials), !!financials && section.key === "balance");
  const historicalOfferingNote = useOfferingNote(boundSymbol, boundExchange, latestRunwayPeriodEnd(ratioModel), !latestRunway && section.key === "liquidity");
  const offeringNote = runwayPeriodEnd ? runwayOfferingNote(runwayFilings, runwayPeriodEnd, latestRunway?.currency) : balanceOfferingNote ?? historicalOfferingNote;

  // A latest period over 15 months old says how old it is, beside the data's other limits.
  const stalePeriod = useMemo(
    () => stalePeriodNote(financialStatementPeriods(displayStatements, subTab)),
    [displayStatements, subTab],
  );
  const notInYetLine = useMemo(
    () => notInYetNote(notInYet, subTab, resolvedPeriod, yearEndMonth)
      ?? trailingNotInYetNote(displayStatements, trailingNotInYet, subTab, yearEndMonth),
    [displayStatements, notInYet, resolvedPeriod, subTab, trailingNotInYet, yearEndMonth],
  );
  const blankRatioLine = ratioModel ? blankRatioPeriodsNote(
    ratioModel, resolvedPeriod, yearEndMonth,
    getLanguage() === "zh-CN" ? ratioBlankNote : undefined,
  ) : null;
  // EPS and share counts moved across a split no filing reflects yet, and when the newest valuation column is priced.
  const tradingBasisLine = useMemo(() => statementTradingBasisNote(displayStatements), [displayStatements]);
  const epsNote = isValuation && ratioModel && financials ? valuationEpsNote(ratioModel, financials) : undefined;
  const priceStamp = isValuation && ratioModel?.periods[0]?.marketCap !== undefined ? regularSessionValuationStamp(financials?.quote) : null;
  const periodPricesMissing = isValuation && history.error && !history.data ? t("Period-end prices are unavailable, so valuation ratios are too.") : null;
  const priceLine = priceStamp ? ratioPriceNote(priceStamp, newestRight) : null;
  // `fn DES --tab financials` is dated by the newest period the table shows, as `fn FA` is, not by the quote; a
  // valuation tab names the price its first column is read at beside it, and says, as `fn FA` does, that the
  // periods are as restated.
  useRemoteUiNode(!showExchange && periodEnd ? {
    role: "report-freshness",
    label: "Statement periods",
    getMetadata: () => ({ asOf: periodEnd, status: "not-a-feed", basis: "financial statements", asOfLabel: "latest period",
      ...(priceStamp ? { note: valuationPriceFooter(priceStamp) } : {}) }),
  } : null);
  useRemoteUiNode(!showExchange && displayStatements.length ? {
    role: "report-notice",
    label: "Statement vintage",
    getMetadata: () => ({ text: FINANCIAL_VINTAGE_NOTICE }),
  } : null);
  const coverage = useMemo(() => quarterlyCoverage(financials, resolvedPeriod), [financials, resolvedPeriod, language]);
  const fxNotes = isValuation && !history.loading && currencies && ratioModel
    ? ratioCurrencyNotes(ratioModel.periods, currencies) : undefined;
  usePaneNoticeFooter({
    registrationId: "financials-notices",
    states: [stalePeriod, periodPricesMissing, coverage.warning, fxNotes?.warning],
    explains: [...(coverage.earlier ? [coverage.earlier] : []), ...(fxNotes?.explains ?? []), ...(epsNote ? [epsNote] : [])],
    notices: showExchange ? [] : [
      ...(tradingBasisLine ? [tradingBasisLine] : []),
      ...(priceLine ? [priceLine] : []),
      ...(notInYetLine ? [notInYetLine] : []),
      ...(blankRatioLine ? [blankRatioLine] : []),
      ...exchangeResults,
      ...(stalePeriod ? [stalePeriod] : []),
      ...(filledPeriods ? [filledPeriods] : []),
      ...(estimatedNote ? [estimatedNote] : []),
      ...(epsNote ? [epsNote] : []),
      ...financialStatementLimitations(financials),
      ...(coverage.warning ? [coverage.warning] : []),
      ...(coverage.earlier ? [coverage.earlier] : []),
      ...(offeringNote ? [offeringNote] : []),
      ...(periodPricesMissing ? [periodPricesMissing] : []),
      ...(fxNotes?.notices ?? []),
    ],
    focused,
  });

  // A null snapshot is still in flight; only a loaded one can say "no coverage".
  if (!financials || (!hasAnnualStatements && !hasQuarterlyStatements && !financials.taiwanExchangeStatements?.length)) {
    return (
      <PaneStatusBody
        loading={!financials}
        empty={!!financials}
        subject="financials"
        emptyTitle="No financial statements."
        emptyMessage="This ticker has no annual or quarterly statement coverage."
      />
    );
  }

  // A scoped series says what it is filed as, and a newer filing under review, under the bar at every width: the bar's
  // meta gives way first and would cut it. Statements with no scope keep their meta as it was.
  const basisNote = financialStatementBasisNote(financials);
  const pendingReview = !basisNote && financials.statementReview?.status === "pending" ? financialText("New filing under review") : undefined;
  const queryBar = (meta: string) => (<>
    <QueryBar
      width={Math.max(1, width - 2)}
      filters={[
        // The ratio tabs sit behind one Ratios segment, so the statement strip
        // keeps its width; the open ratio tab is picked beside it.
        { id: "statement", label: financialText("Statement"), inline: true, heading: !ratioTab,
          value: ratioTab ? RATIOS_SEGMENT : section.key,
          options: [
            ...FINANCIAL_SUB_TABS.map((tab) => ({ label: financialText(tab.name), value: tab.key })),
            { label: financialText("Ratios"), value: RATIOS_SEGMENT },
          ],
          onChange: (value: string) => selectSection(value === RATIOS_SEGMENT ? lastRatioKey : value) },
        ...(ratioTab ? [{ id: "ratio", label: financialText("Ratio"), heading: true,
          value: ratioTab.key,
          options: RATIO_TABS.map((tab) => ({ label: financialText(tab.name), value: tab.key })),
          onChange: selectSection }] : []),
        ...(showExchange && exchangeStatement && exchangeStatements.length > 1 ? [{
          id: "exchange-period", label: financialText("Period ending"), value: exchangeStatement.periodEnd,
          options: exchangeStatements.map(({ periodEnd }) => ({ label: financialDay(periodEnd), value: periodEnd })),
          onChange: setExchangePeriod,
        }] : []),
      ]}
      view={{
        value: activeView,
        options: views,
        onChange: (value: string) => setStoredPeriod(value as FinancialView),
      }}
      meta={[showExchange ? undefined : pendingReview, meta].filter(Boolean).join(" · ") || undefined}
    />
    {/* Lined up with the bar's text and the table's; on the desktop the notice takes the pane's inset itself. */}
    {basisNote && !showExchange ? <Box flexShrink={0} paddingX={nativePaneChrome ? 0 : 1}><Notice tone="muted">{basisNote}</Notice></Box> : null}
  </>);

  return (
    <Box
      flexDirection="column"
      flexGrow={1}
      flexBasis={0}
      // Desktop: the query bar and table run edge to edge like every other
      // pane; the table keeps its own inline padding.
      paddingX={nativePaneChrome ? 0 : 1}
      overflow="hidden"
    >
      {isValuation && oldestPeriodEnd ? <PeriodEndHistoryLoader oldestPeriodEnd={oldestPeriodEnd} fxCurrencies={valuationFxCurrencies} onChange={setHistory} /> : null}
      {showExchange && exchangeStatement ? (
        <ExchangeStatementTable focused={focused} statement={exchangeStatement} width={width} queryBar={queryBar("")} />
      ) : ratioModel ? (
        <RatioTable
          focused={focused}
          model={ratioModel}
          columns={ratioColumns}
          headerScrollRef={headerScrollRef}
          bodyScrollRef={bodyScrollRef}
          syncHeaderScroll={syncHeaderScroll}
          headerScrollId={headerScrollId}
          bodyScrollId={bodyScrollId}
          onToggle={toggleGroup}
          exportMetadata={() => [
            ...(financials.statementScope ? [["Statement basis", financials.statementScope.label]] : []),
            ["Currency", comparisonCurrency ?? "per column"],
            ...(periodEnd ? [["As of", periodEnd]] : []),
          ]}
          resetScrollKey={`${resolvedPeriod}:${section.key}:${displayStatements.length}:${newestRight ? "right" : "left"}`}
          openAtEnd={newestRight}
          rootBefore={queryBar(comparisonCurrency ?? "")}
        />
      ) : (<PaneLinkMenu>
        <DataTableView<StatementTableRow, FinancialTableColumn>
          focused={focused}
          headerScrollRef={headerScrollRef}
          scrollRef={bodyScrollRef}
          syncHeaderScroll={syncHeaderScroll}
          headerScrollId={headerScrollId}
          bodyScrollId={bodyScrollId}
          columns={columns}
          // Fiscal periods, newest first or, with the newest on the right, oldest first: an axis, not columns to arrange.
          columnReorder={false}
          items={tableRows}
          // The cursor walks the statement's lines; the period ends are part of the heading.
          isNavigable={isStatementLine}
          selection={{
            kind: "id",
            selectedId: selectedRowId,
            getId: (row) => row.id,
            onChange: (_id, row, _index, reason) => {
              if (row.kind === "period-end") return;
              setSelectedRowId(row.id);
              if (reason === "pointer" && row.kind === "group" && row.toggleable) {
                toggleGroup(row.id);
              }
            },
          }}
          sortColumnId={null}
          sortDirection="desc"
          getItemKey={financialRowKey}
          onActivate={(row) => {
            if (row.kind === "group" && row.toggleable) toggleGroup(row.id);
          }}
          getRowBackgroundColor={financialRowBackground}
          renderCell={renderCell}
          // A statement is a few dozen lines: a report reads every one, with each period's growth beside them.
          reportEveryRow
          reportColumns={growthColumns}
          emptyStateTitle={financialText("No financial data")}
          getExportMetadata={() => [
            ...(financials.statementScope ? [["Statement basis", financials.statementScope.label]] : []),
            // Each row's figures are in its own unit (CNY bn, CNY per share, %), which its currency_or_unit says.
            ["Currency", comparisonCurrency ?? "per column"],
            ...(growthBasis ? [["Growth", growthBasis]] : []),
            ...(periodEnd ? [["As of", periodEnd]] : []),
            ...columns.flatMap((column) => column.kind === "statement" && column.filingUrl
              ? [[`Issuer filing for ${financialPeriodEnd(column.statement)}`, column.filingUrl]] : []),
          ]}
          showHorizontalScrollbar
          resetScrollKey={`${resolvedPeriod}:${subTab.key}:${displayStatements.length}:${newestRight ? "right" : "left"}`}
          // With the newest on the right, it opens on the newest periods.
          openAtEnd={newestRight}
          rootBefore={queryBar("")}
        />
      </PaneLinkMenu>)}
    </Box>
  );
}
