import type { DataTableColumn } from "../../../../components";
import { MISSING_VALUE, formatCompact, formatCurrency, formatNumber } from "../../../../utils/format";
import { COLUMN_GAP, TABLE_PADDING, fitColumnWidth, sumColumnWidths } from "../../shared/column-fit";
import { formatFilingDate, formatShortDate } from "../../../../utils/datetime-format";
import { isAmendedInsiderFiling } from "./amendments";
import { insiderSecurityTag, insiderTypeLabel, insiderTypeTone, isOpenMarketTrade, type InsiderTypeTone } from "./display";
import {
  insiderDisplayName,
  insiderRole,
  insiderTransactionId,
  isInsiderDisclosureOnly,
  type ParsedInsiderFiling,
} from "./model";
import { insiderCurrency, isOrdinaryShareTitle, isReceiptTitle } from "./price-basis";
import { FORM4_CURRENCY } from "./price-currency";

export type InsiderColumnId = "date" | "insider" | "role" | "type" | "security" | "shares" | "price" | "value" | "ccy";

export interface InsiderColumn extends DataTableColumn {
  id: InsiderColumnId;
  /** A CCY column names each row's currency, so Price and Value are written without a sign, as PF writes LAST beside CCY. */
  bare?: boolean;
  /** The date column is at its narrowest and writes the year in two digits: `03 Nov 26`. */
  compact?: boolean;
}

/** One table row: a Form 4 line, or a filing without one (loading, unread, a disclosure). */
export interface InsiderTableRow {
  id: string;
  entry: ParsedInsiderFiling;
  date: Date | null;
  name: string;
  role: string;
  type: string;
  tone: InsiderTypeTone;
  /** An amended filing (Form 4/A), marked after the type at every width. */
  amended: boolean;
  /** An open-market trade on a form with the Rule 10b5-1 box checked. */
  plan: boolean;
  security: string | null;
  /** `security` says which shares were counted: a foreign company's ordinary ones, or its depositary receipts. */
  shareKind: boolean;
  shares: number | null;
  price: number | null;
  value: number | null;
  /** What the price and value are in; null when the filing does not settle it. */
  currency: string | null;
}

function validDate(value: Date | string | number | null | undefined): Date | null {
  if (value == null) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isFinite(date.getTime()) ? date : null;
}

/** Joint filers (a fund and its general partners) read as the first one and how many more. */
function tableName(entry: ParsedInsiderFiling): string | null {
  const name = insiderDisplayName(entry);
  const owners = name?.split("; ") ?? [];
  return owners.length > 1 ? `${owners[0]} +${owners.length - 1}` : name;
}

/**
 * The table's rows. A foreign private issuer's own shares are named where they
 * may stand beside its depositary receipt: when they are "ordinary" ones, or
 * when a line of the table is a receipt.
 */
export function buildInsiderTableRows(parsed: readonly ParsedInsiderFiling[], foreignPrivateIssuer = false): InsiderTableRow[] {
  const receipts = parsed.some(({ transaction }) => isReceiptTitle(transaction?.securityTitle ?? ""));
  return parsed.map((entry) => {
    const { filing, transaction } = entry;
    const amendment = isAmendedInsiderFiling(entry);
    const name = tableName(entry);
    if (!transaction) {
      const disclosure = !entry.isLoading && isInsiderDisclosureOnly(entry);
      return {
        id: insiderTransactionId(entry),
        entry,
        date: validDate(filing.filingDate),
        name: name ?? (entry.isLoading ? "Loading..." : "Unknown filer"),
        role: insiderRole(entry),
        type: entry.isLoading ? "" : disclosure ? "NOTICE" : MISSING_VALUE,
        tone: "neutral",
        amended: amendment,
        plan: false,
        security: null,
        shareKind: false,
        shares: null,
        price: null,
        value: null,
        currency: insiderCurrency(transaction),
      };
    }
    const title = transaction.securityTitle ?? "";
    const besideReceipt = foreignPrivateIssuer && (receipts || /\bordinary\b/i.test(title));
    return {
      id: insiderTransactionId(entry),
      entry,
      date: validDate(transaction.filingDate ?? filing.filingDate),
      name: name ?? "Unknown filer",
      role: insiderRole(entry),
      type: insiderTypeLabel(transaction.transactionType),
      tone: insiderTypeTone(transaction.transactionType),
      amended: amendment,
      // The box covers the whole form; it is about the trade, not the vesting or tax lines beside it.
      plan: transaction.rule10b51 === true && isOpenMarketTrade(transaction.transactionType),
      security: insiderSecurityTag(transaction, besideReceipt),
      shareKind: besideReceipt && !transaction.isDerivative && (isReceiptTitle(title) || isOrdinaryShareTitle(title)),
      shares: transaction.shares,
      price: transaction.pricePerShare,
      value: transaction.totalValue,
      currency: insiderCurrency(transaction),
    };
  });
}

/**
 * A row's day (its trade's, else its filing's) as a filing column writes a
 * day: `05 Nov 2026`, read in UTC because it names a calendar day. `compact`,
 * where nothing else can give way, writes the year in two digits: `05 Nov '26`.
 */
export function formatInsiderDate(date: Date | null, compact = false): string {
  if (!date) return MISSING_VALUE;
  return compact ? formatShortDate(date, { day: "2-digit", year: "2-digit", utc: true }) : formatFilingDate(date, MISSING_VALUE);
}

export function formatInsiderShares(value: number | null): string {
  return value == null ? MISSING_VALUE : formatCompact(value);
}

/** A Form 4 price: $412.50, or 412.50 (`bare`) when a CCY column names its currency. */
export function formatInsiderPrice(value: number | null, bare?: boolean): string {
  if (value == null) return MISSING_VALUE;
  return bare ? formatNumber(value, 2) : formatCurrency(value);
}

/** A Form 4 value: $1.2M, or 1.2M (`bare`) when a CCY column names its currency. */
export function formatInsiderValue(value: number | null, bare?: boolean): string {
  if (value == null) return MISSING_VALUE;
  return bare ? formatCompact(value) : `$${formatCompact(value)}`;
}

/** What a row's CCY cell says: the currency of its price and value, or a dash for a filing without either or one that does not settle it. */
export function insiderCurrencyText(row: Pick<InsiderTableRow, "price" | "value" | "currency">): string {
  return row.price == null && row.value == null ? MISSING_VALUE : row.currency ?? MISSING_VALUE;
}

/** The quieter word after the type: "4/A", an amended filing. */
export function insiderTypeMarkers(row: InsiderTableRow): string[] {
  return row.amended ? ["4/A"] : [];
}

/** The type as the cell reads it; `exported`, as CSV writes it, adds "10b5-1" to a plan trade. */
export function insiderTypeText(row: InsiderTableRow, exported = false): string {
  return [row.type, ...insiderTypeMarkers(row), ...(exported && row.plan ? ["10b5-1"] : [])].filter(Boolean).join(" ");
}

/**
 * The columns that fit `width` terminal cells (the desktop passes its width
 * in the same cells). Every column takes the width its widest value needs.
 * When the pane runs short, the role goes first, then the price, the
 * security and the share count, and only then does the name
 * column shrink below 16 cells (to 6, and 4 with a two-digit year), so a narrow pane still reads date, name,
 * type and value. Where the security tells ordinary shares from depositary
 * receipts, it outlasts the count: a number of either reads as the other. For someone whose base currency is not the dollar
 * (`namesCurrency`), or once a row is in another currency, CCY follows Value
 * and is kept with it, as PF shows CCY once a row is in another currency than
 * the totals.
 */
export function buildInsiderColumns(width: number, rows: readonly InsiderTableRow[], namesCurrency = false): InsiderColumn[] {
  const bare = namesCurrency || rows.some((row) => row.currency !== FORM4_CURRENCY);
  const anySecurity = rows.some((row) => row.security);
  const names = rows.map((row) => row.name);
  const widths = {
    date: fitColumnWidth(rows.map((row) => formatInsiderDate(row.date)), "Date", 11),
    insider: fitColumnWidth(names, "Insider", 28),
    role: fitColumnWidth(rows.map((row) => row.role), "Role", 12),
    type: fitColumnWidth(rows.map((row) => insiderTypeText(row)), "Type", 12),
    security: fitColumnWidth(rows.map((row) => row.security ?? ""), "Security", 12),
    shares: fitColumnWidth(rows.map((row) => formatInsiderShares(row.shares)), "Shares", 9),
    price: fitColumnWidth(rows.map((row) => formatInsiderPrice(row.price, bare)), "Price", 10),
    value: fitColumnWidth(rows.map((row) => formatInsiderValue(row.value, bare)), "Value", 9),
    ccy: bare ? fitColumnWidth(rows.map(insiderCurrencyText), "CCY", 4) : 0,
  };
  const show = { role: true, price: true, security: anySecurity, shares: true };
  let insider = widths.insider;
  const available = Math.max(0, Math.floor(width) - TABLE_PADDING);
  const total = () => sumColumnWidths([
    widths.date,
    insider,
    show.role ? widths.role : 0,
    widths.type,
    show.security ? widths.security : 0,
    show.shares ? widths.shares : 0,
    show.price ? widths.price : 0,
    widths.value,
    widths.ccy,
  ]);
  const shrinkInsider = (floor: number) => {
    insider = Math.max(Math.min(insider, floor), insider - Math.max(0, total() - available));
  };
  shrinkInsider(16);
  const last = rows.some((row) => row.shareKind) ? ["shares", "security"] as const : ["security", "shares"] as const;
  for (const drop of ["role", "price", ...last] as const) {
    if (total() <= available) break;
    show[drop] = false;
    shrinkInsider(16);
  }
  shrinkInsider(6);
  // Where even that runs over (a CCY column on a narrow pane), the date gives
  // its century and the name its last cells, before any column is cut.
  const compact = total() > available;
  if (compact) {
    widths.date = fitColumnWidth(rows.map((row) => formatInsiderDate(row.date, true)), "Date", 10);
    shrinkInsider(3);
  }
  // A dropped column can leave room for more of the names.
  insider = Math.min(widths.insider, insider + Math.max(0, available - total()));

  const columns: InsiderColumn[] = [
    { id: "date", label: "Date", width: widths.date, align: "left", ...(compact ? { compact } : {}) },
    { id: "insider", label: "Insider", width: insider, align: "left" },
    ...(show.role ? [{ id: "role" as const, label: "Role", width: widths.role, align: "left" as const }] : []),
    { id: "type", label: "Type", width: widths.type, align: "left" },
    ...(show.security ? [{ id: "security" as const, label: "Security", width: widths.security, align: "left" as const }] : []),
    ...(show.shares ? [{ id: "shares" as const, label: "Shares", width: widths.shares, align: "right" as const }] : []),
    ...(show.price ? [{ id: "price" as const, label: "Price", width: widths.price, align: "right" as const, bare }] : []),
    { id: "value", label: "Value", width: widths.value, align: "right", bare },
    ...(bare ? [{ id: "ccy" as const, label: "CCY", width: widths.ccy, align: "left" as const }] : []),
  ];
  // Spare cells spread over the columns, so the last column ends at the
  // pane's edge in the terminal as it does on the desktop.
  const used = columns.reduce((sum, column) => sum + column.width + COLUMN_GAP, 0);
  const spare = Math.max(0, available - used);
  const each = Math.floor(spare / columns.length);
  return columns.map((column) => ({
    ...column,
    width: column.width + each + (column.id === "insider" ? spare - each * columns.length : 0),
  }));
}

function compareNullable(a: number | null, b: number | null): number {
  if (a == null && b == null) return 0;
  if (a == null) return 1;
  if (b == null) return -1;
  return a - b;
}

function compareText(a: string, b: string): number {
  return a.localeCompare(b, "en-US", { sensitivity: "base" });
}

/** Amounts by size within a currency: 2,330 New Taiwan dollars are not more than 100 US ones. */
function compareAmounts(a: InsiderTableRow, b: InsiderTableRow, amount: "price" | "value"): number {
  return a[amount] == null || b[amount] == null ? compareNullable(a[amount], b[amount])
    : compareText(b.currency ?? "", a.currency ?? "") || a[amount] - b[amount];
}

export function compareInsiderRows(a: InsiderTableRow, b: InsiderTableRow, columnId: InsiderColumnId): number {
  switch (columnId) {
    case "date": return compareNullable(a.date?.getTime() ?? null, b.date?.getTime() ?? null);
    case "insider": return compareText(a.name, b.name);
    case "role": return compareText(a.role, b.role);
    case "type": return compareText(a.type, b.type);
    case "security": return compareText(a.security ?? "", b.security ?? "");
    case "shares": return compareNullable(a.shares, b.shares);
    case "price": return compareAmounts(a, b, "price");
    case "value": return compareAmounts(a, b, "value");
    // Rows with an amount before filings without, as the CCY cells read.
    case "ccy": return Number(a.price == null && a.value == null) - Number(b.price == null && b.value == null)
      || compareText(insiderCurrencyText(a), insiderCurrencyText(b));
  }
}
