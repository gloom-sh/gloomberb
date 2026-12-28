import { tf } from "../../../i18n";
import { AmbiguousTickerError } from "../../../tickers/search";
import { formatTickerListInput, parseTickerListInput } from "../../../tickers/list";
import { displayTickerKey } from "../../../utils/exchanges";
import type { CommandBarWorkflowRoute } from "./types";

/** Which field a listing choice writes, and the whole field value each choice gives it. */
export interface TickerListingPicker {
  fieldId: string;
  title: string;
  options: Array<{ id: string; label: string; detail?: string }>;
}

/** Keep the form intact while the user resolves one ambiguous listing at a time. */
export function buildTickerListingPicker(
  route: CommandBarWorkflowRoute,
  error: unknown,
  readValue: (fieldId: string) => string,
): TickerListingPicker | null {
  if (!(error instanceof AmbiguousTickerError) || route.payload.kind !== "pane-template") return null;
  const fieldId = String(route.payloadMeta?.argPlaceholder ?? "");
  if ((fieldId !== "ticker" && fieldId !== "tickers") || !route.fields.some((field) => field.id === fieldId)) return null;
  let tokens: string[];
  try {
    const maximum = route.payloadMeta?.tickerListMaximum;
    tokens = fieldId === "tickers"
      ? parseTickerListInput(readValue(fieldId), typeof maximum === "number" ? maximum : undefined)
      : [readValue(fieldId).trim().toUpperCase()];
  } catch {
    // Intentional ignore: a field value the list parser rejects offers no listing choice, so the submit error stands.
    return null;
  }
  if (!tokens.includes(error.query) || error.listings.length < 2) return null;
  return {
    fieldId,
    title: tf("Choose listing for {symbol}", { symbol: error.query }),
    options: error.listings.map((listing) => ({
      id: formatTickerListInput(tokens.map((token) => token === error.query ? listing : token)),
      // By the venue's code (9992:HKEX); the field is written with the listing's key as stored.
      label: error.listingNames[listing] ? `${displayTickerKey(listing)} · ${error.listingNames[listing]}` : displayTickerKey(listing),
      detail: error.listingNames[listing],
    })),
  };
}
