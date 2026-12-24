import type { PsdBalanceRow, PsdPriceForecast } from "../../../../api-client/commodity-balances";
import { compareSortValues, type SortPreference } from "../../../../utils/sort-values";

/** One crop, country and attribute of the latest market year. */
export type BalanceRow = PsdBalanceRow;
/** A season-average farm price forecast. */
export type PriceForecast = PsdPriceForecast;

/** A country's balance in one crop: every attribute the board has of it, side by side. */
export interface CountryBalance {
  id: string;
  crop: string;
  country: string;
  unit: string;
  year: string;
  values: Readonly<Record<string, number>>;
}

/** One column per attribute, named by it, beside the country's own. */
export type BalanceColumnId = "crop" | "country" | "unit" | "year" | `value:${string}`;
export type PriceColumnId = "crop" | "forecast" | "unit" | "season";

export const BALANCE_SORT: SortPreference<BalanceColumnId> = { columnId: null, direction: "asc" };
export const PRICE_SORT: SortPreference<PriceColumnId> = { columnId: null, direction: "asc" };

/** The crops the board carries, in its order; the server names them so. */
export const PSD_CROPS = ["Wheat", "Corn", "Soybeans", "Cotton", "Coffee", "Sugar"] as const;
export type PsdCrop = typeof PSD_CROPS[number];

/** A typed crop as the board names it: "coffee", "Soybean" and "soy" read as Coffee and Soybeans. Null for anything else. */
export function psdCrop(input: string): PsdCrop | null {
  const typed = input.trim().toLowerCase().replace(/s$/, "");
  if (typed.length < 3) return null;
  return PSD_CROPS.find((crop) => crop.toLowerCase().replace(/s$/, "").startsWith(typed)) ?? null;
}

/** What the CLI answers a crop the board does not carry. */
export function unknownCropMessage(input: string): string {
  const names = PSD_CROPS.map((crop) => crop.toLowerCase());
  return `No crop "${input.trim()}". PSD covers ${names.slice(0, -1).join(", ")} and ${names.at(-1)}.`;
}

/** The month a crop's balances were estimated, from its rows; null when the board does not date them. */
export function cropEstimateMonth(rows: readonly BalanceRow[]): string | null {
  return rows.reduce<string | null>((latest, row) => row.month && (!latest || row.month > latest) ? row.month : latest, null);
}

export function formatBalanceValue(value: number): string {
  const rounded = Math.round(value * 100) / 100;
  const shown = Math.abs(rounded - Math.round(rounded)) < 0.001 ? Math.round(rounded) : rounded;
  const negative = shown < 0;
  const [whole, fraction] = Math.abs(shown).toString().split(".");
  const grouped = whole!.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return `${negative ? "-" : ""}${grouped}${fraction ? `.${fraction}` : ""}`;
}

export function formatForecast(value: number): string {
  return value.toFixed(Math.abs(value) >= 1 ? 2 : 3);
}

export const balanceValueColumn = (attribute: string): BalanceColumnId => `value:${attribute}`;

function balanceSortValue(row: CountryBalance, columnId: BalanceColumnId): string | number | null {
  switch (columnId) {
    case "crop":
      return row.crop;
    case "country":
      return row.country;
    case "unit":
      return row.unit;
    case "year":
      return row.year;
    default:
      return row.values[columnId.slice("value:".length)] ?? null;
  }
}

function priceSortValue(row: PriceForecast, columnId: PriceColumnId): string | number {
  switch (columnId) {
    case "crop":
      return row.crop;
    case "forecast":
      return row.forecast;
    case "unit":
      return row.unit;
    case "season":
      return row.seasonYear;
  }
}

/** The attributes the board has, in its order. */
export function balanceAttributes(rows: readonly BalanceRow[]): string[] {
  const order = new Map<string, number>();
  for (const row of rows) order.set(row.attribute, Math.min(order.get(row.attribute) ?? Infinity, row.attributeOrder));
  return [...order].sort((left, right) => left[1] - right[1]).map(([attribute]) => attribute);
}

/**
 * The board as it is read, a crop at a time: a country to a row, its figures side by side. A sort orders the
 * countries within each crop, whose units differ, and the crops keep the board's order.
 */
export function balancesByCrop(rows: readonly BalanceRow[], sort: SortPreference<BalanceColumnId>): Array<{ crop: string; unit: string; countries: CountryBalance[] }> {
  const ordered = rows.toSorted((left, right) => left.cropOrder - right.cropOrder || left.countryOrder - right.countryOrder);
  const crops = new Map<string, Map<string, CountryBalance & { values: Record<string, number> }>>();
  for (const row of ordered) {
    const countries = crops.get(row.crop) ?? new Map<string, CountryBalance & { values: Record<string, number> }>();
    crops.set(row.crop, countries);
    // A crop's figures are one market year's; a country behind on it is a row of its own year.
    const key = `${row.crop}:${row.country}:${row.year}`;
    const balance = countries.get(key) ?? { id: key, crop: row.crop, country: row.country, unit: row.unit, year: row.year, values: {} };
    countries.set(key, balance);
    balance.values[row.attribute] = row.value;
  }
  return [...crops].map(([crop, balances]) => {
    const countries = [...balances.values()];
    const { columnId, direction } = sort;
    return {
      crop,
      unit: countries[0]!.unit,
      countries: columnId == null ? countries
        : countries.sort((left, right) => compareSortValues(balanceSortValue(left, columnId), balanceSortValue(right, columnId), direction)),
    };
  });
}

export function sortPriceRows(
  rows: readonly PriceForecast[],
  sort: SortPreference<PriceColumnId>,
): PriceForecast[] {
  const sorted = rows.slice();
  const columnId = sort.columnId;
  sorted.sort((left, right) => {
    const ranked = columnId == null
      ? 0
      : compareSortValues(priceSortValue(left, columnId), priceSortValue(right, columnId), sort.direction);
    return ranked || left.cropOrder - right.cropOrder || left.seasonYear - right.seasonYear;
  });
  return sorted;
}
