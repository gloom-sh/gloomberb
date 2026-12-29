import { useMemo, type ReactNode } from "react";
import type { CreditBoardPoint, CreditIndexQuote } from "../../../../api-client/credit-boards";
import { ChartTableHeader, CompositeChart, delayedFooterSegment, MarketBoardStack, PaneStatusBody, type ChartTableChart, type DataTableColumn, type MarketBoardRow, type PaneFooterSegment, type StatItem } from "../../../../components";
import { staticSeries } from "../../../../components/chart/static/series";
import { getLanguage, t } from "../../../../i18n";
import { colors } from "../../../../theme/colors";
import { formatMonthYear } from "../../../../utils/datetime-format";
import { lockedRowsOf } from "../../../../components/data-table/locked-rows";
import { useUiCapabilities } from "../../../../ui";
import { lockedTableOverlay } from "../../../cloud-ui";
import { fixedIncomeTemplate, fixedIncomeText } from "../fixed-income/display";
import { creditLockedCell, lockedHistoryChart } from "../preview";
import { formatContract, formatLevel, PRO_CDS_HISTORY } from "./model";

const PANELS = [{ id: "main" }];

export interface CreditHistoryTarget {
  id: string; label: string; points: readonly CreditBoardPoint[]; quote: CreditIndexQuote; formatAxisValue: ChartTableChart["formatAxisValue"]; remoteKind: string;
}

const historySeries = (t: Pick<CreditHistoryTarget, "id" | "label" | "points">) => [staticSeries(
  t.points.map((p) => ({ date: new Date(`${p.date}T00:00:00Z`), observedAt: new Date(`${p.date}T00:00:00Z`), value: p.level })),
  { id: t.id, label: `${t.label} 5Y`, color: colors.positive, calendarSpaced: true },
)];

function creditHistoryChart(target: CreditHistoryTarget): ChartTableChart {
  return {
    series: target.points.length >= 3 ? historySeries(target) : [],
    formatValue: (value: number) => formatLevel(target.quote, value),
    formatAxisValue: target.formatAxisValue,
    remoteKind: target.remoteKind,
    // A row without a history keeps the band, so the board does not jump under the cursor.
    empty: fixedIncomeTemplate("No history for {label}", { label: target.label }),
  };
}

export function CreditHistoryChart({ target, width, height, focused }: { target: CreditHistoryTarget; width: number; height: number; focused: boolean }) {
  const series = useMemo(() => historySeries(target), [target]);
  return <CompositeChart series={series} panels={PANELS} width={width} height={height} focused={focused} showLegend={false}
    navigable={false} showTimeAxis formatAxisValue={target.formatAxisValue} remoteKind={target.remoteKind} />;
}

/** A board on a plan without its history: how many rows it leaves out, what they are, and the way to Pro. */
export interface CreditBoardPreview {
  lockedRows: number;
  /** `Upgrade to see {count} more indexes`, to be read on its own. */
  moreText: string;
  onUpgrade: () => void;
}

/** The band an index's or a country's history stands in on Pro. */
export const lockedCreditHistory = (onUpgrade: () => void) =>
  lockedHistoryChart(fixedIncomeText("Upgrade for moves and daily history"), fixedIncomeText(PRO_CDS_HISTORY), onUpgrade);

/** The columns read from a history: the moves, the 1Y rank and the 1Y line. */
const HISTORY_COLUMNS: ReadonlySet<string> = new Set(["change", "week", "month", "percentile", "history"]);
const HISTORY_FIGURES: ReadonlySet<string> = new Set(["1d", "1w", "1m", "range"]);

/** An opened row's figures on a plan without its history. */
export const withoutHistory = (items: readonly StatItem[]): StatItem[] => items.filter(({ id }) => !id || !HISTORY_FIGURES.has(id));

/** The contract a level is quoted on: `Dec 2031`, `2031年12月`. */
export const contractMonth = (maturity: string | null): string =>
  getLanguage() === "zh-CN" ? formatMonthYear(maturity) : formatContract(maturity);

export function creditFooterInfo(source: readonly PaneFooterSegment[], hasPayload: boolean, stale: boolean | undefined, extra: readonly PaneFooterSegment[] = []): PaneFooterSegment[] {
  return [
    ...source,
    ...(hasPayload ? [delayedFooterSegment({ id: "delayed", detail: "Delayed market data" })] : []),
    ...(stale ? [{ id: "stale", notice: t("Credit spreads are out of date."), parts: [{ text: fixedIncomeText("STALE"), tone: "warning" as const }] }] : []),
    ...extra,
  ];
}

export function CreditBoardView<TRow extends MarketBoardRow>({
  rows,
  width,
  height,
  focused,
  loading,
  error,
  loadingLabel,
  subject,
  selectedId,
  namedId,
  onSelectedIdChange,
  openId,
  onOpenIdChange,
  labelHeader,
  labelWidth,
  valueLabel,
  valueWidth,
  changeLabel,
  extraColumns,
  historyTarget,
  renderDetail,
  preview = null,
}: {
  rows: readonly TRow[];
  width: number;
  height: number;
  focused: boolean;
  loading: boolean;
  error: string | null;
  loadingLabel: string;
  subject: string;
  selectedId: string | null;
  namedId?: string | null;
  onSelectedIdChange: (id: string | null) => void;
  openId: string | null;
  onOpenIdChange: (id: string | null) => void;
  labelHeader: string;
  labelWidth: number;
  valueLabel: string;
  valueWidth: number;
  changeLabel?: string;
  extraColumns: readonly {
    column: DataTableColumn;
    sortValue: (row: TRow) => number | string | null;
    renderCell: (row: TRow) => { text: string; color?: string };
  }[];
  historyTarget: (row: TRow) => CreditHistoryTarget;
  renderDetail: (row: TRow, detailHeight: number) => ReactNode;
  preview?: CreditBoardPreview | null;
}) {
  const desktop = !!useUiCapabilities().nativePaneChrome;
  if (rows.length === 0) {
    return (
      <PaneStatusBody loading={loading} error={error} empty={!loading && !error}
        loadingLabel={loadingLabel} subject={subject} align="center" width={width} height={height} />
    );
  }
  const selected = rows.find((row) => row.id === selectedId)
    ?? (namedId ? rows.find((row) => row.id === namedId) : undefined)
    ?? rows[0];
  return (
    <MarketBoardStack rows={[...rows]} width={width} height={height} focused={focused}
      rootBefore={({ columns }) => <ChartTableHeader width={width} height={height} tableRows={rows.length + lockedRowsOf(preview?.lockedRows ?? 0).length}
        tableColumns={columns} chart={preview ? lockedCreditHistory(preview.onUpgrade) : selected ? creditHistoryChart(historyTarget(selected)) : null} />}
      selectedId={selected?.id ?? null} onSelectedIdChange={onSelectedIdChange} openId={openId} onOpenIdChange={onOpenIdChange}
      labelHeader={labelHeader} labelWidth={labelWidth} valueLabel={valueLabel} valueWidth={valueWidth}
      changeLabel={changeLabel} displayText={fixedIncomeText} signedChange extraColumns={[...extraColumns]}
      renderDetail={(row) => renderDetail(row, Math.max(5, height - 2))}
      {...(preview ? { locked: {
        count: preview.lockedRows,
        withheld: HISTORY_COLUMNS,
        renderCell: (column, lockedIndex) => creditLockedCell({ desktop, label: lockedIndex === 0 && column.id === "label", text: preview.moreText,
          short: fixedIncomeTemplate("Pro: {count} more", { count: preview.lockedRows }), dimColor: colors.textDim, onUpgrade: preview.onUpgrade }),
        onActivate: preview.onUpgrade,
        after: lockedTableOverlay(lockedRowsOf(preview.lockedRows).length, desktop, preview.moreText, preview.onUpgrade, "credit-board-upgrade"),
      } } : {})} />
  );
}
