import { blendHex, colors } from "../../../theme/colors";
import { formatBasisPoints } from "../../../utils/basis-points";
import type { StatTransform } from "../shared/stat-transform";

export type StatCategoryId =
  | "inflation"
  | "labor"
  | "growth"
  | "nowcasts"
  | "consumer"
  | "housing"
  | "rates"
  | "trade";

export const STAT_CATEGORIES: ReadonlyArray<{ id: StatCategoryId; label: string }> = [
  { id: "inflation", label: "Inflation" },
  { id: "labor", label: "Labor" },
  { id: "growth", label: "Growth" },
  { id: "nowcasts", label: "Nowcasts & conditions" },
  { id: "consumer", label: "Consumer" },
  { id: "housing", label: "Housing" },
  { id: "rates", label: "Rates & Money" },
  { id: "trade", label: "Trade & Costs" },
];

/**
 * Whether a rising number is welcome. Unemployment climbing is bad, payrolls
 * climbing is good, and an index level like CPI is neither on its own, so the
 * table colours the change accordingly instead of pretending every rise is green.
 */
export type StatDirection = "higher-is-good" | "higher-is-bad" | "neutral";

export interface StatDef {
  id: string;
  label: string;
  /** Fits the table's INDICATOR column. */
  shortLabel: string;
  category: StatCategoryId;
  seriesId: string;
  transform: StatTransform;
  /**
   * Multiplier applied to raw observations before the transform, to bring a series
   * into the unit it is quoted in. Percent changes are ratios, so scaling cannot
   * affect them; it only matters for levels.
   */
  scale?: number;
  direction: StatDirection;
  /** Drives the chart axis and the cursor readout. */
  axisUnit: "%" | "";
  formatValue: (value: number) => string;
  /**
   * A spread, kept in percentage points like every level here and read in
   * basis points (`+19bp`) like GC does: the pane, its chart and the report
   * alike (`statValueText`).
   */
  basisPoints?: boolean;
  /**
   * A level that means something: the Fed's target, zero for a spread. The
   * legend writes the level after the label, so the label names it in words
   * ("Fed target 2.0%"), never as the figure again ("2% 2.0%").
   */
  reference: { value: number; label: string } | null;
  /** How old the newest print may get before the pane flags it stale. */
  staleAfterMs: number;
  /** Searchable description; the long-form reference lives in docs/economics-reference.md. */
  note: string;
  /** Other words the catalog and the pane's filter find it by: `PMMS` for the mortgage rate. */
  keywords?: readonly string[];
  /**
   * The names a reader gives the indicator, read as an argument ahead of any
   * FRED series id: `PCE` is the price index release, not the series FRED files
   * under that id (personal spending), and `gdp` is real GDP, not its nowcast.
   */
  aliases?: readonly string[];
  /** Concise measurement identity that must remain beside the values. */
  measurementBasis?: string;
  /**
   * A daily market rate: its detail ranks the 1D and 1W move, in basis
   * points, against every move since the series began (shared/move-rank.ts).
   */
  rankMoves?: boolean;
  /** When in the day a reading is taken, named beside its date: "15:30 ET" for Treasury yields. */
  cutoff?: string;
  /**
   * Stats this one is computed from. Its newest print is held to their common
   * date, so a published spread never runs ahead of the legs shown beside it.
   */
  derivedFrom?: readonly string[];
  /**
   * Newest observations to request. Omitted for daily and weekly series, whose
   * 20Y and full-history windows need every observation since the series began.
   */
  limit?: number;
}

/** How a statistic's figures read in the pane, its chart and its report: a spread in basis points, else its own format. */
export function statValueText(stat: Pick<StatDef, "basisPoints" | "formatValue">): (value: number) => string {
  return stat.basisPoints ? basisPointsText : stat.formatValue;
}

const basisPointsText = (value: number) => formatBasisPoints(value);

export function categoryLabel(id: StatCategoryId): string {
  return STAT_CATEGORIES.find((entry) => entry.id === id)?.label ?? id;
}

/** Green when the move is welcome, red when it is not, plain when it is neither. */
export function changeColor(direction: StatDirection, change: number | null): string {
  if (change == null || !Number.isFinite(change) || change === 0) return colors.textMuted;
  if (direction === "neutral") return colors.text;
  const good = direction === "higher-is-good" ? change > 0 : change < 0;
  return good ? colors.positive : blendHex(colors.negative, "#000000", 0.1);
}
