import { getLanguage, tc, tf } from "../../../../../i18n";
import { valuationColumnsPriceNote, type ValuationPriceStamp } from "../../../../../market-data/quotes/regular-session-valuation";
import { padTo } from "../../../../../utils/format";
import { ratioCellText, ratioInputLabel, type RatioCell, type RatioTableRow } from "./ratios";

export const ratioText = (label: string) => tc("ratio:", label);

/** Translate the operand before adding the operator, annualization or TTM basis and money unit. */
export function ratioInputName(row: Extract<RatioTableRow, { kind: "input" }>): string {
  const input = row.def.inputs[row.index]!;
  return ratioInputLabel(input, row.quarterly, ratioText);
}

export function ratioInputText(row: Extract<RatioTableRow, { kind: "input" }>): string {
  return ratioInputName(row) + row.unitLabel.slice(row.label.length);
}

/** A translated gap must still export the same text. Numeric cells keep the table's normal number parsing. */
export function ratioValueCell(row: RatioTableRow, cell: RatioCell, width: number, locale: string | null = "en") {
  const raw = ratioCellText(row, cell, locale);
  const amount = row.kind === "input" ? cell.inputs[row.index] : cell.value;
  const label = typeof amount !== "number" || row.def.format === "months" ? ratioText(raw) : raw;
  const text = padTo(raw, width, "right");
  if (label === raw) return { text };
  return { text: padTo(label, width, "right"), reportText: text, value: text };
}

export function ratioBlankNote(periods: string[], tab: string): string {
  return tf("{periods} omitted from {tab} because all required inputs are missing.", {
    periods: periods.join(getLanguage() === "zh-CN" ? "、" : ", "), tab: ratioText(tab),
  });
}

const currencyLabel = (code: string) => code === "unknown" ? ratioText(code) : code;

export function ratioCurrencyWarning(price: string, reporting: string[]): string {
  return tf("Valuation currency mismatch or unknown basis: {reporting} reporting, {price} price. Affected ratios are unavailable.", {
    reporting: reporting.map(currencyLabel).join("/"), price: currencyLabel(price),
  });
}

export function ratioConversionNote(price: string, reporting: string[]): string {
  return tf("Period-end FX: {price} prices converted to {reporting}.", { price, reporting: reporting.join("/") });
}

export function ratioPriceNote(stamp: ValuationPriceStamp, newestRight: boolean): string {
  if (getLanguage() !== "zh-CN") return valuationColumnsPriceNote(stamp, newestRight);
  let price = tf(stamp.close ? "{at} closing price" : "{at} market price", { at: stamp.at });
  if (!stamp.close && stamp.feed) {
    const delay = /^(\d+) min delayed$/.exec(stamp.feed);
    const feed = delay ? tf("{minutes}m delayed", { minutes: delay[1]! }) : ratioText(stamp.feed);
    price += "（" + feed + "）";
  }
  return tf(newestRight
    ? "The last column uses {price}. Other columns use the last close on or before each period end."
    : "The first column uses {price}. Other columns use the last close on or before each period end.", { price });
}
