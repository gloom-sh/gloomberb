import { TextAttributes } from "../../../../ui";
import type { DataTableCell } from "../../../../components";
import type { OptionContract, OptionsChain } from "../../../../types/financials";
import { blendHex, colors } from "../../../../theme/colors";
import { blendForContrast, blendForSeparation, contrastRatio } from "../../../../theme/color-utils";
import { getTableWidth, TABLE_COLUMN_GAP } from "../../../../components/ui/table-layout";
import { formatFixed, MISSING_VALUE, formatCompact } from "../../../../utils/format";
import { formatStrikeLabel } from "../../../../utils/options";
import { formatOptionPrice, isStaleOptionLast, optionQuoteSide, optionSpread } from "./market-reference";
import { formatCarryPercent, formatCostOfSpot } from "./carry";
import { OPTION_IV_UNIT, optionIvFields } from "../../shared/volatility/option-export";
import type {
  OptionColumn,
  OptionFieldId,
  OptionTableRow,
} from "./types";
import type { OptionSide, OptionValuation } from "../../shared/volatility";

type OptionColorRole = "call" | "put" | "last" | "figure" | "strike";

type OptionFieldDef = {
  id: OptionFieldId;
  label: string;
  header: string;
  width: number;
  description: string;
  /** Drawn on the put side of the strike only; the call side leaves it out. */
  putOnly?: true;
};

const OPTION_TEXT_MIN_CONTRAST = 4.5;
// How far the in-the-money band stands off the out-of-the-money one.
const MONEYNESS_MIN_SEPARATION = 1.25;
const MONEYNESS_MAX_TINT = 0.42;

export const OPTION_FIELD_DEFS: OptionFieldDef[] = [
  { id: "bid", label: "Bid", header: "BID", width: 7, description: "Best bid price." },
  { id: "ask", label: "Ask", header: "ASK", width: 7, description: "Best ask price." },
  { id: "spread", label: "Spread %", header: "SPRD%", width: 6, description: "Bid/ask width as a percent of the midpoint, the comparable liquidity read across strikes." },
  { id: "last", label: "Last", header: "LAST", width: 7, description: "Last traded price." },
  { id: "delta", label: "Delta", header: "Δ", width: 6, description: "Price sensitivity to a $1 move in the underlying." },
  { id: "gamma", label: "Gamma", header: "Γ", width: 7, description: "Delta sensitivity to a $1 move in the underlying." },
  { id: "theta", label: "Theta", header: "Θ", width: 7, description: "Estimated value decay per calendar day." },
  { id: "vega", label: "Vega", header: "VEGA", width: 7, description: "Price sensitivity to one volatility point." },
  { id: "rho", label: "Rho", header: "RHO", width: 7, description: "Price sensitivity to one interest-rate point." },
  { id: "iv", label: "Implied volatility", header: "IV", width: 6, description: "Volatility implied by the contract price." },
  { id: "volume", label: "Volume", header: "VOL", width: 6, description: "Contracts traded in the current session." },
  { id: "openInterest", label: "Open interest", header: "OI", width: 6, description: "Outstanding open contracts." },
  {
    id: "extrinsicPerYear",
    label: "Extrinsic per year",
    header: "EXT/Y",
    width: 7,
    description: "Time value (midpoint less intrinsic) as a percent of spot, divided by years to expiry: the yearly cost of holding the contract instead of the stock.",
  },
  {
    id: "costOfSpot",
    label: "Cost % of spot",
    header: "COST%",
    width: 8,
    description: "Put side only. The put's midpoint as a percent of the underlying's price: what a protective put costs per share it covers.",
    putOnly: true,
  },
];

export const DEFAULT_OPTION_FIELD_IDS: OptionFieldId[] = ["bid", "ask", "last", "iv", "delta", "volume", "openInterest"];

const OPTION_FIELDS_BY_ID = new Map(OPTION_FIELD_DEFS.map((field) => [field.id, field]));

function optionFieldToken(value: string): string {
  return value.trim().toLowerCase().replace(/[\s_%/-]+/g, "");
}

/** Each field by its id, label and header as typed, any case: `openInterest`, `oi`, `sprd%`, `ext/y`. */
const OPTION_FIELDS_BY_TOKEN = new Map(OPTION_FIELD_DEFS.flatMap((field) => [
  [optionFieldToken(field.id), field.id],
  [optionFieldToken(field.label), field.id],
  [optionFieldToken(field.header), field.id],
] as const));

/**
 * `fn OMON --columns bid,ask,spread,extrinsicPerYear`: the fields mirrored around the strike, in
 * order, as the pane setting stores them (a put-only field such as costOfSpot sits on the put side alone).
 */
export function normalizeOptionColumnsOption(raw: string): string {
  const tokens = raw.split(/[\s,]+/).filter(Boolean);
  const unknown = tokens.filter((token) => !OPTION_FIELDS_BY_TOKEN.has(optionFieldToken(token)));
  if (tokens.length === 0 || unknown.length > 0) {
    throw new Error(`${unknown.length > 0 ? `Unknown option column ${unknown.join(", ")}` : "No option columns given"}. `
      + `Use: ${OPTION_FIELD_DEFS.map((field) => field.id).join(", ")}.`);
  }
  return resolveOptionFieldIds(tokens.map((token) => OPTION_FIELDS_BY_TOKEN.get(optionFieldToken(token))!)).join(",");
}

export function resolveOptionFieldIds(value: unknown): OptionFieldId[] {
  // A report's --columns arrives as the comma-separated text it was typed as.
  if (typeof value === "string") value = value.split(",");
  if (!Array.isArray(value)) return [...DEFAULT_OPTION_FIELD_IDS];
  const seen = new Set<OptionFieldId>();
  const fields = value.filter((id): id is OptionFieldId => {
    if (typeof id !== "string" || !OPTION_FIELDS_BY_ID.has(id as OptionFieldId) || seen.has(id as OptionFieldId)) {
      return false;
    }
    seen.add(id as OptionFieldId);
    return true;
  });
  return fields.length > 0 ? fields : [...DEFAULT_OPTION_FIELD_IDS];
}

/** The strike column between the two sides. */
const STRIKE_COLUMN_WIDTH = 9;

/**
 * The order fields give way in when calls and puts do not both fit: the
 * Greeks past delta and the derived figures first, then the last trade and the
 * flow, so the quotes and their volatility are what stays. The bid never goes.
 */
const OPTION_FIELD_DROP_ORDER: readonly OptionFieldId[] = [
  "rho", "vega", "theta", "gamma", "extrinsicPerYear", "costOfSpot", "spread",
  "last", "volume", "delta", "openInterest", "iv", "ask",
];

/**
 * Cells the terminal chain draws with these fields: each column as the table
 * draws it, widened to its header and sort mark ("C LAST" takes 8 cells, not
 * its field's 7), and the table's gap after each, with no padding.
 */
function optionChainWidth(fields: readonly OptionFieldId[], labelFor?: (label: string) => string): number {
  const columns = createOptionColumns(fields);
  return getTableWidth(labelFor
    ? columns.map((column) => ({ ...column, label: labelFor(column.label) }))
    : columns, TABLE_COLUMN_GAP, 0);
}

/**
 * The fields a terminal chain `width` cells wide draws, so the puts are on
 * screen beside the calls rather than past a sideways scroll (review, 12 Nov
 * 2026: a floating OMON showed the calls and two put columns). Fields give
 * way on both sides together, in OPTION_FIELD_DROP_ORDER, keeping the order
 * Settings gave the rest.
 */
export function fitOptionFieldIds(
  fieldIds: readonly OptionFieldId[],
  width: number,
  labelFor?: (label: string) => string,
): OptionFieldId[] {
  let fields = resolveOptionFieldIds(fieldIds);
  for (const drop of OPTION_FIELD_DROP_ORDER) {
    if (optionChainWidth(fields, labelFor) <= width) break;
    if (fields.length > 1) fields = fields.filter((field) => field !== drop);
  }
  return fields;
}

const sideColumnId = (side: OptionSide, field: OptionFieldId) => `${side}${field[0]!.toUpperCase()}${field.slice(1)}` as OptionColumn["id"];

/**
 * The same order for the desktop's chain, whose table fits whole columns to
 * its width (`DataTableProps.columnDropOrder`): a field is a set of its call
 * and its put, which leave together or stay together, so the puts that stay
 * mirror the calls wherever Settings put the field. The bid is listed last
 * so it is such a set too; the table never gives up a row's last figure, so
 * it stays, as does the strike that names the row (`createOptionColumns`).
 */
export const OPTION_COLUMN_DROP_ORDER: readonly (readonly string[])[] = [...OPTION_FIELD_DROP_ORDER, "bid" as const]
  .map((field) => [sideColumnId("call", field), sideColumnId("put", field)]);

function sideColumn(side: OptionSide, field: OptionFieldId): Omit<OptionColumn, "headerColor"> {
  const definition = OPTION_FIELDS_BY_ID.get(field)!;
  return {
    id: sideColumnId(side, field),
    field,
    side,
    label: `${side === "call" ? "C" : "P"} ${definition.header}`,
    width: definition.width,
    align: "right",
  };
}

export function createOptionColumns(fieldIds: readonly OptionFieldId[]): Array<Omit<OptionColumn, "headerColor">> {
  const fields = resolveOptionFieldIds(fieldIds);
  return [
    ...fields.filter((field) => !OPTION_FIELDS_BY_ID.get(field)!.putOnly).map((field) => sideColumn("call", field)),
    // The strike is what each row is, between its calls and its puts: no fit leaves it out.
    { id: "strike", field: "strike", side: null, label: "STRIKE", width: STRIKE_COLUMN_WIDTH, align: "right", identifiesRow: true },
    ...[...fields].reverse().map((field) => sideColumn("put", field)),
  ];
}

export function buildStrikeList(chain: OptionsChain): number[] {
  const set = new Set<number>();
  for (const c of chain.calls) set.add(c.strike);
  for (const p of chain.puts) set.add(p.strike);
  return Array.from(set).sort((a, b) => a - b);
}

export function resolveDefaultStrikeTarget(
  optionStrike: number | undefined,
  quotePrice: number | undefined,
): number | null {
  if (optionStrike != null && Number.isFinite(optionStrike)) return optionStrike;
  if (quotePrice != null && Number.isFinite(quotePrice)) return quotePrice;
  return null;
}

export function findNearestStrikeIndex(strikes: number[], targetStrike: number): number {
  let bestIndex = 0;
  let bestDistance = Number.POSITIVE_INFINITY;
  for (let index = 0; index < strikes.length; index += 1) {
    const distance = Math.abs(strikes[index]! - targetStrike);
    if (distance < bestDistance) {
      bestIndex = index;
      bestDistance = distance;
    }
  }
  return bestIndex;
}

export function formatIv(value: number | undefined, filled = false): string {
  // Providers send 0 for contracts with no implied volatility; "0.0%" would read
  // as a real quote of zero vol.
  if (value == null || !Number.isFinite(value) || value <= 0) return MISSING_VALUE;
  // A filled figure leads with "~": it was read off the neighbouring strikes, not solved from a quote.
  // Without the decimal it still fits the column at 100% and over.
  if (filled) return value >= 0.9995 ? `~${Math.round(value * 100)}%` : `~${formatFixed(value * 100, 1)}%`;
  return `${formatFixed(value * 100, 1)}%`;
}

/**
 * The width between the two quotes, as a share of their midpoint: the absolute
 * spread is a subtraction away from the neighbouring columns, while the share
 * is what makes one strike comparable to another. Bounded above by 200%, since
 * a zero bid leaves no midpoint at all. Why a quote has none is the status
 * bar's to say; the column has room only for the number.
 */
function formatSpreadPercent(contract: OptionContract): string {
  const spread = optionSpread(contract);
  return spread.kind === "two-sided" ? `${spread.percentOfMid.toFixed(1)}%` : MISSING_VALUE;
}

function formatGreek(value: number | undefined): string {
  if (value == null || !Number.isFinite(value)) return MISSING_VALUE;
  return formatFixed(value, 3).replace(/^(-?)0\./, "$1.");
}

/** A column's header: the up colour over the calls and the down colour over the puts, the one place the chain colours a side. */
export function optionColumnColor(
  column: Pick<OptionColumn, "field" | "side">,
  surface = colors.bg,
): string {
  return optionRoleColor(column.side ?? "strike", surface);
}

function optionContractForColumn(row: OptionTableRow, column: OptionColumn): OptionContract | undefined {
  return column.side === "call" ? row.call : row.put;
}

function optionGreeksForColumn(row: OptionTableRow, column: OptionColumn): OptionValuation | undefined {
  return column.side === "call" ? row.callGreeks : row.putGreeks;
}

/** A cell is a figure: neither yellow, which asks for attention, nor a gain's or a loss's colour. The last trade leads its half. */
function optionCellRole(column: Pick<OptionColumn, "field">): OptionColorRole {
  if (column.field === "strike") return "strike";
  return column.field === "last" ? "last" : "figure";
}

function optionRoleThemeColor(role: OptionColorRole): string {
  switch (role) {
    case "call":
      return colors.marketUp;
    case "put":
      return colors.marketDown;
    case "last":
      return colors.textBright;
    case "figure":
      return colors.text;
    case "strike":
      return colors.borderFocused;
  }
}

function mostReadableColor(surface: string, candidates: readonly string[]): string {
  return candidates.reduce((best, candidate) =>
    contrastRatio(candidate, surface) > contrastRatio(best, surface) ? candidate : best,
  );
}

function optionRoleColor(role: OptionColorRole, surface: string): string {
  const preferred = optionRoleThemeColor(role);
  const fallback = mostReadableColor(surface, [
    preferred,
    colors.text,
    colors.textBright,
    colors.selectedText,
    colors.neutral,
  ]);
  return blendForContrast(preferred, surface, fallback, OPTION_TEXT_MIN_CONTRAST);
}

function optionMutedColor(surface: string): string {
  const fallback = mostReadableColor(surface, [
    colors.textDim,
    colors.text,
    colors.textBright,
    colors.selectedText,
    colors.neutral,
  ]);
  return blendForContrast(colors.textDim, surface, fallback, OPTION_TEXT_MIN_CONTRAST);
}

function optionMoneynessBackground(
  row: OptionTableRow,
  contract: OptionContract | undefined,
  column: OptionColumn,
  rowState: { selected: boolean },
): string | undefined {
  if (rowState.selected || !column.side) return undefined;
  const outOfTheMoney = blendHex(colors.bg, colors.neutral, 0.055);
  if (!inferColumnMoneyness(row, contract, column.side)) return outOfTheMoney;
  return blendForSeparation(
    colors.bg,
    colors.neutral,
    outOfTheMoney,
    MONEYNESS_MIN_SEPARATION,
    MONEYNESS_MAX_TINT,
  );
}

function inferColumnMoneyness(
  row: OptionTableRow,
  contract: OptionContract | undefined,
  side: OptionSide,
): boolean {
  if (contract) return contract.inTheMoney;
  const oppositeContract = side === "call" ? row.put : row.call;
  return oppositeContract ? !oppositeContract.inTheMoney : false;
}

function formatOptionContractCell(
  row: OptionTableRow,
  contract: OptionContract | undefined,
  column: OptionColumn,
): string {
  if (!contract) return MISSING_VALUE;
  const greeks = optionGreeksForColumn(row, column);
  switch (column.field) {
    case "last":
      return isStaleOptionLast(contract) ? "stale" : contract.lastPrice > 0 ? formatOptionPrice(contract.lastPrice, column.width) : MISSING_VALUE;
    case "bid":
    case "ask": {
      const quote = optionQuoteSide(contract, column.field);
      return quote == null ? MISSING_VALUE : formatOptionPrice(quote, column.width);
    }
    case "spread":
      return formatSpreadPercent(contract);
    case "volume":
      return formatCompact(contract.volume, { fixedDecimals: true });
    case "openInterest":
      return formatCompact(contract.openInterest, { fixedDecimals: true });
    case "delta":
      return formatGreek(greeks?.delta);
    case "gamma":
      return formatGreek(greeks?.gamma);
    case "theta":
      return formatGreek(greeks?.thetaPerDay);
    case "vega":
      return formatGreek(greeks?.vegaPerPoint);
    case "rho":
      return formatGreek(greeks?.rhoPerPoint);
    case "extrinsicPerYear":
      return formatCarryPercent(column.side === "call" ? row.callExtrinsicPerYear : row.putExtrinsicPerYear);
    case "costOfSpot":
      return column.side === "put" ? formatCostOfSpot(row.putCostOfSpot) : MISSING_VALUE;
    case "strike":
      return formatStrikeLabel(contract.strike);
    default:
      return MISSING_VALUE;
  }
}

/** The text drawn in one option-chain cell, without computing display colors (used by headless reports too). */
export function formatOptionCellText(
  row: OptionTableRow,
  column: Pick<OptionColumn, "field" | "side" | "width">,
): string {
  if (column.field === "strike") return formatStrikeLabel(row.strike);
  const contract = column.side === "call" ? row.call : row.put;
  if (column.field === "iv") {
    const iv = optionIvFields(contract, row.impliedVolatility, row.impliedVolatilityFilled);
    return iv.ivSource === "stale quote" ? "stale" : formatIv(iv.iv ?? undefined, iv.ivSource === "filled");
  }
  return formatOptionContractCell(row, contract, column as OptionColumn);
}

export function renderOptionCell(
  row: OptionTableRow,
  column: OptionColumn,
  _index: number,
  cursorState: { selected: boolean },
  /** The contract the cursor row has picked: only its half and the strike take the highlight. */
  activeSide?: OptionSide | null,
): DataTableCell {
  const otherHalf = cursorState.selected && !!column.side && !!activeSide && column.side !== activeSide;
  const rowState = otherHalf ? { selected: false } : cursorState;
  const rowSurface = rowState.selected ? colors.selected : colors.bg;

  if (column.field === "strike") {
    const backgroundColor = rowState.selected
      ? undefined
      : blendHex(colors.bg, row.isPositionStrike ? colors.borderFocused : colors.header, row.isPositionStrike ? 0.18 : 0.1);
    const surface = backgroundColor ?? rowSurface;
    return {
      text: formatStrikeLabel(row.strike),
      color: optionRoleColor("strike", surface),
      backgroundColor,
      attributes: rowState.selected || row.isPositionStrike ? TextAttributes.BOLD : TextAttributes.NONE,
    };
  }

  const contract = optionContractForColumn(row, column);
  const backgroundColor = optionMoneynessBackground(row, contract, column, rowState);
  const surface = backgroundColor ?? rowSurface;
  const iv = column.field === "iv" ? optionIvFields(contract, row.impliedVolatility, row.impliedVolatilityFilled) : null;
  return {
    text: iv ? iv.ivSource === "stale quote" ? "stale" : formatIv(iv.iv ?? undefined, iv.ivSource === "filled") : formatOptionContractCell(row, contract, column),
    ...(iv ? { value: iv.iv === null ? null : iv.iv * 100, reportValueUnit: OPTION_IV_UNIT } : {}),
    ...(!contract ? { mayBeBlank: true } : {}),
    color: contract && !contract.quoteStale && !(column.field === "last" && isStaleOptionLast(contract))
      ? optionRoleColor(optionCellRole(column), surface) : optionMutedColor(surface),
    keepColorWhenSelected: otherHalf,
    backgroundColor,
  };
}
