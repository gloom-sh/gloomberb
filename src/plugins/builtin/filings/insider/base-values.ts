import type { HeadlessPaneColumn, HeadlessPaneRow } from "../../../../types/headless";
import { fxCloseOnOrBefore, loadDailyFxCloses, type FxCloses, type FxHistoryClient } from "../../../../market-data/fx-closes";
import { logFailure } from "../../../../utils/log-failure";
import { formatCompactMoney } from "../../../../market-data/market/format";
import { MISSING_VALUE, formatCompact, formatCurrency, formatNumber } from "../../../../utils/format";
import { quotedFxPair } from "../../../../utils/currency-pair";
import { FORM4_CURRENCY } from "./price-currency";

/** The rows with their currency, and for a base currency other than USD each value in it, with the columns and note that say so. */
export interface InsiderBaseValues {
  rows: HeadlessPaneRow[];
  /** The money columns labelled with their currency, and the converted value and its rate; null for a USD base, whose columns stay as they are. */
  columns: HeadlessPaneColumn[] | null;
  note: string | null;
}

const dash = (value: unknown, format: (value: number) => string) => (typeof value === "number" && Number.isFinite(value) ? format(value) : MISSING_VALUE);

/** A row's price in its own currency: $5.63, NT$2,330.00, or the bare figure when the filing does not settle which. */
export const insiderPriceCell = (value: unknown, row: HeadlessPaneRow) => dash(value, (price) => (
  typeof row.currency === "string" ? formatCurrency(price, row.currency) : formatNumber(price, 2)));
/** A row's value in its own currency: $7.02M, NT$2.33M. */
export const insiderValueCell = (value: unknown, row: HeadlessPaneRow) => dash(value, (amount) => (
  formatCompactMoney(amount, typeof row.currency === "string" ? row.currency : null)));

/**
 * Every row carries the currency its price and value are in: USD, as a Form 4 states them, unless its
 * notes name another. Only dollars are converted; another currency's value stays as filed.
 */
export async function withInsiderBaseValues(
  rows: readonly HeadlessPaneRow[],
  baseCurrency: string,
  client: FxHistoryClient,
  now = new Date(),
): Promise<InsiderBaseValues> {
  const labelled: HeadlessPaneRow[] = rows.map((row) => ({ ...row, currency: row.currency === undefined ? FORM4_CURRENCY : row.currency }));
  const inDollars = (row: HeadlessPaneRow) => row.currency === FORM4_CURRENCY && typeof row.totalValue === "number";
  const base = baseCurrency.trim().toUpperCase();
  if (!base || base === FORM4_CURRENCY) return { rows: labelled, columns: null, note: null };
  // The pair as markets quote it: USD/CAD, but EUR/USD for a euro base.
  const pair = quotedFxPair(FORM4_CURRENCY, base, 1).pair;
  const days = labelled.flatMap((row) => typeof row.transactionDate === "string" && inDollars(row)
    ? [row.transactionDate.slice(0, 10)] : []).sort();
  let closes: FxCloses | null = null;
  if (days.length > 0) {
    try {
      closes = await loadDailyFxCloses(base, days[0]!, client, now);
    } catch (error) {
      logFailure("insider.base-values", `Daily ${pair} closes failed`)(error);
    }
  }
  const converted = labelled.map((row) => {
    const day = typeof row.transactionDate === "string" ? row.transactionDate.slice(0, 10) : null;
    const reading = closes && day && inDollars(row) ? fxCloseOnOrBefore(closes, day) : null;
    // The close is USD per unit of the base currency: the base currency per dollar is its inverse.
    const perDollar = reading ? 1 / reading.rate : null;
    return {
      ...row,
      baseCurrency: base,
      valueBase: perDollar != null ? (row.totalValue as number) * perDollar : null,
      fxPair: pair,
      fxRate: perDollar != null ? quotedFxPair(FORM4_CURRENCY, base, perDollar).rate : null,
      fxDate: reading?.date ?? null,
    };
  });
  // Under "Price (USD)" stand dollars alone: beside a price in another currency, or an unsettled one, each cell names its own.
  const dollars = labelled.every((row) => row.currency === FORM4_CURRENCY || (row.pricePerShare == null && row.totalValue == null));
  const columns: HeadlessPaneColumn[] = [
    ...dollars ? [
      { key: "pricePerShare", header: `Price (${FORM4_CURRENCY})`, align: "right" as const, format: (value: unknown) => dash(value, (price) => formatNumber(price, 2)) },
      { key: "totalValue", header: `Value (${FORM4_CURRENCY})`, align: "right" as const, format: (value: unknown) => dash(value, formatCompact) },
    ] : [
      { key: "pricePerShare", header: "Price", align: "right" as const, format: insiderPriceCell },
      { key: "totalValue", header: "Value", align: "right" as const, format: insiderValueCell },
    ],
    ...closes ? [
      { key: "valueBase", header: `Value (${base})`, align: "right" as const, format: (value: unknown) => dash(value, formatCompact) },
      { key: "fxRate", header: pair, align: "right" as const, stackPriority: 1, format: (value: unknown) => dash(value, (rate) => formatNumber(rate, 4)) },
    ] : [],
  ];
  const note = days.length === 0 ? null
    : closes ? `Value (${base}) is each value at the ${pair} daily close of its transaction day, or of the trading day before it; ${pair} is that rate.`
      : `Daily ${pair} closes are unavailable, so values stay in ${FORM4_CURRENCY}.`;
  return { rows: closes ? converted : labelled, columns, note };
}

/**
 * Rows of dollars dated by one day each (a ranking's companies, by their last
 * trade day), each value under `keys` also in a base currency other than USD
 * at the daily close of USD against it on that day, or the last close before:
 * the rate the trades' own table converts the last trade at. `columns` are the
 * converted values, each headed with its currency, then the rate; null for a
 * USD base, or when the closes cannot be read (the note then says why).
 */
export async function withDayBaseValues(
  rows: readonly HeadlessPaneRow[],
  keys: ReadonlyArray<{ key: string; header: string }>,
  dayKey: string,
  baseCurrency: string,
  client: FxHistoryClient,
  now = new Date(),
): Promise<InsiderBaseValues> {
  const base = baseCurrency.trim().toUpperCase();
  if (!base || base === FORM4_CURRENCY || rows.length === 0) return { rows: [...rows], columns: null, note: null };
  const pair = quotedFxPair(FORM4_CURRENCY, base, 1).pair;
  const days = rows.flatMap((row) => typeof row[dayKey] === "string" ? [(row[dayKey] as string).slice(0, 10)] : []).sort();
  let closes: FxCloses | null = null;
  if (days.length > 0) {
    try {
      closes = await loadDailyFxCloses(base, days[0]!, client, now);
    } catch (error) {
      logFailure("insider.base-values", `Daily ${pair} closes failed`)(error);
    }
  }
  if (!closes) return { rows: [...rows], columns: null, note: days.length ? `Daily ${pair} closes are unavailable, so values stay in ${FORM4_CURRENCY}.` : null };
  const read = closes;
  const converted = rows.map((row) => {
    const day = typeof row[dayKey] === "string" ? (row[dayKey] as string).slice(0, 10) : null;
    const reading = day ? fxCloseOnOrBefore(read, day) : null;
    const perDollar = reading ? 1 / reading.rate : null;
    return {
      ...row,
      baseCurrency: base,
      ...Object.fromEntries(keys.map(({ key }) => [`${key}Base`, perDollar != null && typeof row[key] === "number" ? (row[key] as number) * perDollar : null])),
      fxPair: pair,
      fxRate: perDollar != null ? quotedFxPair(FORM4_CURRENCY, base, perDollar).rate : null,
      fxDate: reading?.date ?? null,
    };
  });
  return {
    rows: converted,
    columns: [
      ...keys.map(({ key, header }): HeadlessPaneColumn => ({
        key: `${key}Base`, header: `${header} (${base})`, align: "right", format: (value) => dash(value, formatCompact),
      })),
      { key: "fxRate", header: pair, align: "right", stackPriority: 1, format: (value) => dash(value, (rate) => formatNumber(rate, 4)) },
    ],
    note: null,
  };
}
