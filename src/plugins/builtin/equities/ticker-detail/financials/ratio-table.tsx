import { useAppLanguage } from "../../../../../i18n/react";
import { displayedPeriodEnd, financialDay, financialText } from "./display";
import { Box, Text, useUiCapabilities, type ScrollBoxRenderable } from "../../../../../ui";
import { useCallback, useEffect, useMemo, useState, type ReactNode, type RefObject } from "react";
import {
  DataTableView,
  DisclosureMarker,
  ExternalLinkText,
  type DataTableCell,
  type DataTableColumn,
} from "../../../../../components";
import { useAssetData } from "../../../../runtime";
import { colors, priceColor } from "../../../../../theme/colors";
import { notMeaningfulColor } from "../../../../../components/ui/not-meaningful";
import type { PricePoint } from "../../../../../types/financials";
import type { FxCloses } from "../../../../../market-data/fx-closes";
import { apiClient } from "../../../../../api-client";
import { loadValuationFx } from "../../../../../time-series/valuation-currency";
import { PERIOD_END_ROW_ID } from "../../../../../utils/financial-statements";
import { displayWidth } from "../../../../../utils/format";
import { useBoundTicker, useTickerRequest } from "../../../shared/ticker-request";
import type { FinancialTableStatement } from "./aggregation";
import { FINANCIAL_COL_W, financialLabelWidth, financialPeriodHeaderLabel, type FinancialGrowthBasis } from "./model";
import { loadPeriodEndHistory } from "./period-end-history";
import {
  ratioPeriodEnd,
  type RatioAmount,
  type RatioTableModel,
  type RatioTableRow,
} from "./ratios";
import { ratioInputText, ratioText, ratioValueCell } from "./ratio-display";

export type RatioTableColumn = DataTableColumn & (
  | { id: "metric"; kind: "metric" }
  | { id: string; kind: "statement"; statement: FinancialTableStatement; index: number }
);

/**
 * The first row of a statement or ratio table: the day each column's period ends, under the fiscal
 * period that heads it (`FY2026` over `2026-01-25`).
 */
export interface PeriodEndRow {
  kind: "period-end";
  id: typeof PERIOD_END_ROW_ID;
}
export const PERIOD_END_ROW: PeriodEndRow = { kind: "period-end", id: PERIOD_END_ROW_ID };

/**
 * The period-end row's name, in the metric column: under the column's own header, as its second line, with what
 * the growth in every column is against (`Period end · YoY`).
 */
export function periodEndNameCell(growthBasis?: FinancialGrowthBasis | null): DataTableCell {
  const name = financialText("Period end");
  return { text: growthBasis ? `${name} · ${financialText(growthBasis)}` : name, value: "Period end", reportText: "Period end", color: colors.textMuted };
}

/** A statement's period-end cell: the day, centred in the cells the header over it is centred in. */
export function periodEndCell(end: string | undefined, width: number, flush: boolean, filingUrl?: string, growthBasis?: FinancialGrowthBasis | null): DataTableCell {
  if (!end) return { text: "" };
  const shown = financialDay(end);
  const day = financialPeriodHeaderLabel(displayedPeriodEnd(end, growthBasis), width);
  const padded = flush ? day : `${day} `;
  const start = day.indexOf(shown);
  return {
    // A day, not a figure: written day first, exported as its ISO date.
    text: shown,
    value: end,
    color: colors.textMuted,
    content: (
      <Box flexDirection="row" width={width} justifyContent="flex-end">
        {filingUrl ? <>
          <Text>{padded.slice(0, start)}</Text>
          <ExternalLinkText url={filingUrl} label={shown} />
          <Text>{padded.slice(start + shown.length)}</Text>
        </> : <Text fg={colors.textMuted}>{padded}</Text>}
      </Box>
    ),
  };
}

type RatioTableViewRow = RatioTableRow | PeriodEndRow;

const ratioRowKey = (row: RatioTableViewRow) => row.id;
const isRatioLine = (row: RatioTableViewRow) => row.kind !== "period-end";

/**
 * A ratio's name in the metric column, after its disclosure, a cell apart: as wide as it says
 * (`contentWidth`), so the table fits the column to it whole. The desktop draws the disclosure as a
 * path, not a glyph.
 */
function ratioNameCell(
  row: Extract<RatioTableRow, { kind: "ratio" }>,
  color: string,
): Pick<DataTableCell, "text" | "value" | "reportText" | "contentWidth" | "content"> {
  const marker = row.expanded ? "▾ " : "▸ ";
  const label = ratioText(row.label);
  const text = marker + label;
  const raw = marker + row.label;
  return {
    text,
    reportText: raw,
    value: raw,
    contentWidth: displayWidth(text),
    content: (
      <Box flexDirection="row" alignItems="center" gap={1}>
        <DisclosureMarker expanded={row.expanded} color={color} />
        <Text fg={color}>{label}</Text>
      </Box>
    ),
  };
}

export interface PeriodEndHistoryState {
  data: PricePoint[] | undefined;
  fx?: ReadonlyMap<string, FxCloses>;
  loading: boolean;
  error: string | null;
}

/**
 * Loads the daily closes behind period-end valuation and reports them up. It
 * mounts only while the Valuation tab is open, so the other tabs never ask for
 * history and the table itself needs no plugin runtime.
 */
export function PeriodEndHistoryLoader({ oldestPeriodEnd, fxCurrencies, onChange }: {
  oldestPeriodEnd: string;
  fxCurrencies: string;
  onChange: (state: PeriodEndHistoryState | null) => void;
}) {
  const provider = useAssetData();
  const { symbol, exchange } = useBoundTicker();
  const loader = useCallback(async (nextSymbol: string, nextExchange: string, forceRefresh: boolean) => {
    if (!provider) throw new Error("Market data unavailable");
    const [prices, fx] = await Promise.all([
      loadPeriodEndHistory(provider, nextSymbol, nextExchange, oldestPeriodEnd, forceRefresh ? { cacheMode: "refresh" } : undefined),
      loadValuationFx(fxCurrencies ? fxCurrencies.split(",") : [], oldestPeriodEnd, apiClient),
    ]);
    return { prices, fx };
  }, [oldestPeriodEnd, provider, fxCurrencies]);
  const { data, loading, error } = useTickerRequest(loader, symbol, exchange, ["period-end-history", oldestPeriodEnd, fxCurrencies]);
  useEffect(() => onChange({ data: data?.prices, fx: data?.fx, loading, error: error ? String(error) : null }), [data, error, loading, onChange]);
  useEffect(() => () => onChange(null), [onChange]);
  return null;
}

/** A figure in its colour; N/M as every pane draws it; any other gap muted. */
function amountColor(amount: RatioAmount, color: string): string {
  return typeof amount === "number" ? color : amount === "not-meaningful" ? notMeaningfulColor() : colors.textMuted;
}

export function RatioTable({
  focused,
  model,
  columns,
  headerScrollRef,
  bodyScrollRef,
  syncHeaderScroll,
  headerScrollId,
  bodyScrollId,
  onToggle,
  exportMetadata,
  resetScrollKey,
  openAtEnd = false,
  rootBefore,
}: {
  focused: boolean;
  model: RatioTableModel;
  columns: RatioTableColumn[];
  headerScrollRef: RefObject<ScrollBoxRenderable | null>;
  bodyScrollRef: RefObject<ScrollBoxRenderable | null>;
  syncHeaderScroll: () => void;
  headerScrollId?: string;
  bodyScrollId?: string;
  onToggle: (ratioId: string) => void;
  exportMetadata: () => string[][];
  resetScrollKey: string;
  /** The periods run oldest first, the newest on the right: the table opens on them (`DataTableProps.openAtEnd`). */
  openAtEnd?: boolean;
  rootBefore: ReactNode;
}) {
  const { rows, cells } = model;
  const language = useAppLanguage();
  const { nativePaneChrome } = useUiCapabilities();
  const [selectedRowId, setSelectedRowId] = useState<string | null>(null);
  useEffect(() => {
    if (rows.length === 0 || (selectedRowId && rows.some((row) => row.id === selectedRowId))) return;
    // A collapsed ratio keeps the cursor when it was on one of its inputs.
    const owner = selectedRowId ? rows.find((row) => row.kind === "ratio" && selectedRowId.startsWith(`${row.id}:`)) : undefined;
    setSelectedRowId((owner ?? rows[0]!).id);
  }, [rows, selectedRowId]);

  const renderCell = useCallback((row: RatioTableViewRow, column: RatioTableColumn): DataTableCell => {
    if (row.kind === "period-end") {
      if (column.kind === "metric") return periodEndNameCell();
      return periodEndCell(ratioPeriodEnd(column.statement), column.width, nativePaneChrome || column === columns[columns.length - 1]);
    }
    if (column.kind === "metric") {
      if (row.kind === "input") {
        const raw = "    " + row.unitLabel;
        return { text: "    " + ratioInputText(row), value: raw, reportText: raw, color: colors.textDim };
      }
      return {
        ...ratioNameCell(row, colors.text),
        color: colors.text,
        onMouseDown: (event) => {
          event.preventDefault?.();
          event.stopPropagation?.();
          onToggle(row.id);
        },
      };
    }
    const cell = cells.get(row.def.id)?.[column.index];
    if (!cell) return { text: "" };
    const value = ratioValueCell(row, cell, FINANCIAL_COL_W, language);
    if (row.kind === "input") {
      return { ...value, color: amountColor(cell.inputs[row.index]!, colors.textDim) };
    }
    const tone = row.def.signed && typeof cell.value === "number" && cell.value !== 0 ? priceColor(cell.value) : colors.text;
    return {
      ...value,
      color: amountColor(cell.value, tone),
    };
  }, [language, cells, columns, nativePaneChrome, onToggle]);

  const selectedIndex = useMemo(() => rows.findIndex((row) => row.id === selectedRowId), [rows, selectedRowId]);
  const tableRows = useMemo<RatioTableViewRow[]>(() => rows.length ? [PERIOD_END_ROW, ...rows] : rows, [rows]);

  return (
    <DataTableView<RatioTableViewRow, RatioTableColumn>
      focused={focused}
      headerScrollRef={headerScrollRef}
      scrollRef={bodyScrollRef}
      syncHeaderScroll={syncHeaderScroll}
      headerScrollId={headerScrollId}
      bodyScrollId={bodyScrollId}
      columns={columns}
      // The statements' fiscal periods, in their order: an axis, not columns to arrange.
      columnReorder={false}
      items={tableRows}
      // The cursor walks the ratios; the period ends are part of the heading.
      isNavigable={isRatioLine}
      selection={{
        kind: "id",
        selectedId: selectedIndex >= 0 ? selectedRowId : null,
        getId: (row) => row.id,
        onChange: (_id, row, _index, reason) => {
          if (row.kind === "period-end") return;
          setSelectedRowId(row.id);
          if (reason === "pointer" && row.kind === "ratio") onToggle(row.id);
        },
      }}
      sortColumnId={null}
      sortDirection="desc"
      getItemKey={ratioRowKey}
      onActivate={(row) => {
        if (row.kind !== "period-end") onToggle(row.kind === "ratio" ? row.id : row.def.id);
      }}
      renderCell={renderCell}
      emptyStateTitle={financialText("No financial data")}
      getExportMetadata={exportMetadata}
      showHorizontalScrollbar
      resetScrollKey={resetScrollKey}
      openAtEnd={openAtEnd}
      rootBefore={rootBefore}
    />
  );
}

export function ratioMetricColumn(width: number): RatioTableColumn {
  return { id: "metric", kind: "metric", label: "Ratio", displayLabel: financialText("Ratio"), width: financialLabelWidth(width), align: "left" };
}
