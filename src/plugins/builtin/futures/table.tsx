import type { DataTableCell, DataTableColumn } from "../../../components";
import { colors, shownPriceColor } from "../../../theme/colors";
import type { Quote } from "../../../types/financials";
import { TextAttributes } from "../../../ui";
import { MISSING_VALUE, formatCompact, formatNumber, formatPercentRaw } from "../../../utils/format";
import { minorUnitSign } from "../../../utils/currency-units";
import { boardHeadlineQuote, isBoardRowLoading, renderQuoteBoardCell, type BoardQuoteMap } from "../shared/use-quote-board";
import { futuresBoardCode, tickDecimals, treasuryFuturesTick, type FuturesContract } from "../../../market-data/futures-board";
import { FUTURES_RETURN_BASE_COLUMNS, FUTURES_RETURN_COLUMNS, futuresContractHeadline, futuresSessionQuote, futuresUnitLabel, type FuturesColumnId, type FuturesTableRow } from "./model";
import type { FuturesTermsMap } from "./use-board-terms";
import type { FrontReturnsMap } from "./use-front-returns";

export type FuturesColumn = DataTableColumn & { id: FuturesColumnId };

/** The columns the board can draw; the 3M, 6M and 1Y returns are only the exports' (FUTURES_REPORT_COLUMNS). */
type DrawnColumnId = Exclude<FuturesColumnId, "priceKind" | "return3m" | "return6m" | "return1y" | keyof typeof FUTURES_RETURN_BASE_COLUMNS>;

export interface FuturesColumnDef {
  id: DrawnColumnId;
  label: string;
  description: string;
}

export const FUTURES_COLUMN_DEFS: readonly FuturesColumnDef[] = [
  { id: "status", label: "Session", description: "Live trading session indicator." },
  { id: "code", label: "Symbol", description: "Exchange contract code." },
  { id: "name", label: "Contract", description: "Contract name." },
  { id: "price", label: "Price", description: "Last trade or official settlement." },
  { id: "unit", label: "Unit", description: "What a price counts, as the exchange quotes it (USD / barrel)." },
  { id: "change", label: "Change", description: "Change on the session." },
  { id: "changePercent", label: "Change %", description: "Percent change on the session." },
  { id: "return1w", label: "1W", description: "Front contract's return over one week." },
  { id: "return1m", label: "1M", description: "Front contract's return over one month." },
  { id: "returnYtd", label: "YTD", description: "Front contract's return since the end of last year." },
  { id: "volume", label: "Volume", description: "Contracts traded on the session." },
  { id: "prevClose", label: "Prev close", description: "Previous session close." },
  { id: "time", label: "Time", description: "UTC time of the last quote." },
];

export const DEFAULT_FUTURES_COLUMN_IDS = FUTURES_COLUMN_DEFS.map((column) => column.id);

/**
 * Extra columns only earn their width once the board is wide enough to keep a
 * readable contract name: CONTRACT never gets fewer than 24 cells
 * once a board can hold that much. Each threshold is the width where the
 * column fits with CONTRACT still at 24, the session word (from 100 cells)
 * included. The change in percent always shows, and the week's and month's
 * returns come next: the unit a price counts goes after them, so a board
 * fullscreen on an 80-cell terminal (78 cells) reads SYM CONTRACT LAST CHG%
 * 1W, and a floating one never hides the move behind a scroll (a cent price
 * still says so on itself, 280.15¢). The unit outranks the session change in
 * points, which the change in percent still gives. The previous close (the
 * last price less the change) goes first, then each row's quote time (the
 * status line dates the newest), which leaves a 1280-pixel shot room for "WTI
 * Crude Oil Dec 2026, rolled (Nov expires 20 Oct)".
 */
const COLUMN_MIN_PANE_WIDTH: Partial<Record<FuturesColumnId, number>> = {
  return1w: 71,
  return1m: 80,
  unit: 106,
  change: 117,
  returnYtd: 126,
  volume: 136,
  time: 170,
  prevClose: 200,
};
/** From this width the unit column fits lumber's "USD / 1,000 board ft" whole. */
const WIDE_UNIT_MIN_WIDTH = 200;
const SESSION_TEXT_MIN_WIDTH = 100;

const COLUMN_WIDTHS: Record<Exclude<DrawnColumnId, "name">, number> = {
  status: 1,
  code: 5,
  price: 12,
  // "US cents / bushel"; lumber's longer unit fits from WIDE_UNIT_MIN_WIDTH.
  unit: 17,
  change: 10,
  changePercent: 9,
  return1w: 8,
  return1m: 8,
  returnYtd: 8,
  volume: 9,
  prevClose: 12,
  // An 8-char TIME UTC header over a 5-char time: the shared table's floating-pane
  // width accounting runs a few cells long, and the slack keeps the header intact.
  time: 11,
};

/** A colored dot needs a legend; the session word does not, so wide boards spell it out. */
export function usesSessionText(width: number): boolean {
  return width >= SESSION_TEXT_MIN_WIDTH;
}

function columnWidth(id: Exclude<DrawnColumnId, "name">, paneWidth: number): number {
  if (id === "status") return usesSessionText(paneWidth) ? 9 : 1;
  if (id === "unit" && paneWidth >= WIDE_UNIT_MIN_WIDTH) return 20;
  return COLUMN_WIDTHS[id];
}

export function createFuturesColumns(width: number, visibleIds?: readonly string[]): FuturesColumn[] {
  const ids = resolveFuturesColumnIds(visibleIds)
    .filter((id) => width >= (COLUMN_MIN_PANE_WIDTH[id] ?? 0));
  const fixed = ids
    .filter((id): id is Exclude<DrawnColumnId, "name"> => id !== "name")
    .reduce((total, id) => total + columnWidth(id, width), 0);
  // Leaves room for the pane border and scrollbar gutter; the name column grows
  // back into any slack because it is the flexible one.
  const nameWidth = Math.max(10, width - 6 - ids.length - fixed);

  return ids.map((id) => {
    const label = id === "status" && usesSessionText(width) ? "SESSION" : FUTURES_HEADER_LABELS[id];
    // The leftover width lands on the contract name rather than being spread
    // across the number columns, which is what left a dead zone after it.
    if (id === "name") return { id, label, width: nameWidth, align: "left", flexGrow: 1 };
    return {
      id,
      label,
      width: columnWidth(id, width),
      // TIME is left-aligned like the text columns: the shared table trims a few
      // cells off the right edge of a floating pane, and a right-aligned value
      // there would lose digits.
      align: id === "code" || id === "status" || id === "unit" || id === "time" ? "left" : "right",
    };
  });
}

const FUTURES_HEADER_LABELS: Record<DrawnColumnId, string> = {
  status: "",
  code: "SYM",
  name: "CONTRACT",
  price: "PRICE",
  unit: "UNIT",
  change: "CHG",
  changePercent: "CHG%",
  return1w: "1W",
  return1m: "1M",
  returnYtd: "YTD",
  volume: "VOL",
  prevClose: "PREV",
  time: "TIME UTC",
};

/**
 * Returns a script reads that the board has no room to draw: its JSON and CSV
 * carry them beside the drawn 1W, 1M and YTD (DataTable `reportColumns`), and
 * the day each return's base close is from, `1M from 2026-10-05`.
 */
export const FUTURES_PRICE_KIND_COLUMN: FuturesColumn = { id: "priceKind", label: "PRICE FLAG", width: 10, align: "left" };

export const FUTURES_REPORT_COLUMNS: readonly FuturesColumn[] = [
  FUTURES_PRICE_KIND_COLUMN,
  { id: "return3m", label: "3M", width: 8, align: "right" },
  { id: "return6m", label: "6M", width: 8, align: "right" },
  { id: "return1y", label: "1Y", width: 8, align: "right" },
  ...(Object.entries(FUTURES_RETURN_BASE_COLUMNS) as Array<[keyof typeof FUTURES_RETURN_BASE_COLUMNS, string]>)
    .map(([id, horizon]) => ({ id, label: `${horizon} from`, width: 10, align: "left" as const })),
];

/** Falls back to the full column set when the saved selection is empty or unknown. */
export function resolveFuturesColumnIds(visibleIds?: readonly string[]): DrawnColumnId[] {
  const resolved = (visibleIds ?? [])
    .filter((id): id is DrawnColumnId => DEFAULT_FUTURES_COLUMN_IDS.includes(id as DrawnColumnId));
  return resolved.length > 0 ? resolved : [...DEFAULT_FUTURES_COLUMN_IDS];
}

/**
 * Futures are not quoted in dollars the way equities are: grains come back in
 * US cents (`USX`), FX contracts run to six decimals, and Treasury contracts
 * trade in fractions of a 32nd. Scale precision to the contract instead of
 * rendering everything as a currency amount.
 *
 * The contract's own tick wins when the catalog knows it, so silver keeps its
 * $0.005 increments instead of being rounded into two decimals with gold. The
 * magnitude fallback only covers contracts without a declared tick, and reads
 * the previous close so a live price crossing 10 keeps its decimals.
 *
 * Rates render as decimals, not the 32nds tick notation traders
 * quote (108'17). Add a tick formatter if rates users ask for it.
 */
function priceDecimals(price: number, contract: FuturesContract): number {
  if (contract.tick) return tickDecimals(contract.tick);
  if (contract.sector === "rates") return 4;
  const magnitude = Math.abs(price);
  if (magnitude >= 10) return 2;
  if (magnitude >= 1) return 4;
  return 6;
}

const currencySymbols = new Map<string, string>();

/**
 * The board prints dollar prices bare. Anything else carries its unit on the
 * price and on the change, so Dutch TTF gas at 72.071 euros is not read as
 * dollars beside Henry Hub: a minor unit as its sign after the amount (US
 * cents 312.35¢, as every price in cents reads), other currencies as their
 * symbol.
 */
function currencyMarks(currency: string | undefined): { prefix: string; suffix: string } {
  const code = currency?.trim().toUpperCase() ?? "";
  if (!code || code === "USD") return { prefix: "", suffix: "" };
  const minor = minorUnitSign(currency);
  if (minor) return { prefix: "", suffix: minor };
  let symbol = currencySymbols.get(code);
  if (symbol === undefined) {
    try {
      symbol = new Intl.NumberFormat("en-US", { style: "currency", currency: code, currencyDisplay: "narrowSymbol" })
        .formatToParts(0).find((part) => part.type === "currency")?.value ?? code;
    } catch {
      symbol = code;
    }
    currencySymbols.set(code, symbol);
  }
  return symbol.length === 1 ? { prefix: symbol, suffix: "" } : { prefix: "", suffix: ` ${symbol}` };
}

/**
 * Trailing zeros are kept: a EUR contract at 1.1600 has to line up with the
 * 1.3544 pound contract beside it, and with its own "+0.0002" change.
 */
function formatContractPrice(quote: Quote, contract: FuturesContract): string {
  if (!Number.isFinite(quote.price)) return MISSING_VALUE;
  const text = formatNumber(quote.price, priceDecimals(quote.previousClose ?? quote.price, contract));
  const { prefix, suffix } = currencyMarks(quote.currency);
  return `${prefix}${text}${suffix}`;
}

/**
 * The session change is scaled to the contract's price, not to its own
 * magnitude, otherwise a four-tick move on an index future renders with six
 * decimals next to a price showing two.
 */
function changeDecimals(quote: Quote, contract: FuturesContract): number {
  return contract.tick || Number.isFinite(quote.price) ? priceDecimals(quote.previousClose ?? quote.price, contract) : 2;
}

function exportedFuturesFigure(value: number, quote: Quote, contract: FuturesContract): Pick<DataTableCell, "value" | "reportValueUnit"> {
  const tick = treasuryFuturesTick(contract.code);
  const decimals = tick == null ? changeDecimals(quote, contract) : tickDecimals(tick);
  return {
    value: Number(value.toFixed(decimals)),
    reportValueUnit: tick != null ? "% of par" : minorUnitSign(quote.currency) ? "c" : quote.currency,
  };
}

function formatContractChange(quote: Quote, contract: FuturesContract): string {
  if (!Number.isFinite(quote.change)) return MISSING_VALUE;
  const text = formatNumber(Math.abs(quote.change), changeDecimals(quote, contract));
  const { prefix, suffix } = currencyMarks(quote.currency);
  return `${quote.change >= 0 ? "+" : "-"}${prefix}${text}${suffix}`;
}

export function futuresClosePriceKind(contract: FuturesContract, quote: Quote | null | undefined, now?: number): "S" | "T" | null {
  if (quote?.futuresPriceKind === "settlement") return "S";
  if (quote?.futuresPriceKind === "last-trade" || futuresSessionQuote(contract, quote, now)?.marketState === "CLOSED") return "T";
  return null;
}

export function renderFuturesCell(
  row: FuturesTableRow,
  column: FuturesColumn,
  quotes: BoardQuoteMap,
  options?: { sessionText?: boolean; returns?: FrontReturnsMap; terms?: FuturesTermsMap; now?: number },
): DataTableCell {
  if (row.type === "header") return { text: "" };

  const { contract } = row;
  const state = quotes.get(contract.symbol);
  const quote = state?.quote;

  switch (column.id) {
    case "code":
      return {
        text: futuresBoardCode(contract),
        color: colors.textBright,
        attributes: TextAttributes.BOLD,
      };
    case "price": {
      const cell = renderQuoteBoardCell("price", state, { formatPrice: (quoted) => formatContractPrice(quoted, contract),
        formatChange: (quoted) => formatContractChange(quoted, contract) });
      if (!quote || typeof cell.value !== "number") return cell;
      const kind = futuresClosePriceKind(contract, quote, options?.now);
      return { ...cell, ...exportedFuturesFigure(cell.value, quote, contract), text: kind ? `${cell.text} ${kind}` : cell.text };
    }
    case "priceKind":
      return { text: quote && !isBoardRowLoading(state) && Number.isFinite(quote.price) ? futuresClosePriceKind(contract, quote, options?.now) ?? MISSING_VALUE : MISSING_VALUE };
    case "name":
      return futuresContractHeadline(contract, quote, options?.terms?.get(contract.symbol)?.terms, column.width);
    case "unit": {
      const terms = options?.terms?.get(contract.symbol);
      const unit = futuresUnitLabel(contract, terms?.terms);
      if (unit) return { text: unit, color: colors.textDim };
      return terms?.loading ? { text: "…", color: colors.textDim } : { text: MISSING_VALUE, color: colors.textDim };
    }
    case "volume":
      if (isBoardRowLoading(state)) return { text: "…", color: colors.textDim };
      if (!quote || quote.volume == null || !Number.isFinite(quote.volume)) {
        return { text: MISSING_VALUE, color: colors.textDim };
      }
      return { text: formatCompact(quote.volume, { fixedDecimals: true }), value: quote.volume, color: colors.textDim };
    case "return1w":
    case "return1m":
    case "returnYtd":
    case "return3m":
    case "return6m":
    case "return1y": {
      const returns = options?.returns?.get(contract.symbol);
      if (isBoardRowLoading(state) || returns?.loading) return { text: "…", color: colors.textDim };
      const value = returns?.values[FUTURES_RETURN_COLUMNS[column.id]!];
      if (value == null || !Number.isFinite(value)) return { text: MISSING_VALUE, color: colors.textDim };
      return { text: formatPercentRaw(value), value, color: shownPriceColor(value, 2) };
    }
    case "return1wFrom":
    case "return1mFrom":
    case "returnYtdFrom":
    case "return3mFrom":
    case "return6mFrom":
    case "return1yFrom": {
      const base = options?.returns?.get(contract.symbol)?.bases?.[FUTURES_RETURN_BASE_COLUMNS[column.id]];
      return { text: base ?? MISSING_VALUE, color: colors.textDim };
    }
    case "prevClose":
      if (isBoardRowLoading(state)) return { text: "…", color: colors.textDim };
      if (!quote || quote.previousClose == null || !Number.isFinite(quote.previousClose)) {
        return { text: MISSING_VALUE, color: colors.textDim };
      }
      return {
        text: formatContractPrice({ ...quote, price: quote.previousClose }, contract),
        value: quote.previousClose,
        color: colors.textDim,
      };
    case "change": {
      const cell = renderQuoteBoardCell("change", state, { formatPrice: (quoted) => formatContractPrice(quoted, contract),
        formatChange: (quoted) => formatContractChange(quoted, contract) });
      // The JSON and CSV carry the move at the precision the cell shows it, never a difference's float noise.
      const shown = state?.quote && !isBoardRowLoading(state) ? boardHeadlineQuote(state.quote) : null;
      return shown && Number.isFinite(shown.change) ? { ...cell, ...exportedFuturesFigure(shown.change, shown, contract) } : cell;
    }
    case "status":
      // A contract that trades Globex's whole day reads open from the reopen, not from the first print its feed shows.
      return renderQuoteBoardCell("status", state?.quote ? { ...state, quote: futuresSessionQuote(contract, state.quote, options?.now) ?? null } : state,
        { sessionText: options?.sessionText, now: options?.now, formatPrice: (quoted) => formatContractPrice(quoted, contract),
          formatChange: (quoted) => formatContractChange(quoted, contract) });
    default:
      return renderQuoteBoardCell(column.id, state, {
        sessionText: options?.sessionText,
        formatPrice: (quoted) => formatContractPrice(quoted, contract),
        formatChange: (quoted) => formatContractChange(quoted, contract),
      });
  }
}
