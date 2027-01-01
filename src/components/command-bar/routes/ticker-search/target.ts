import { canonicalExchange } from "../../../../utils/exchanges";
import { getLanguage } from "../../../../i18n";
import { scopedText } from "../../../../i18n/scoped-display";
import { classifyInstrumentType } from "../../../../tickers/instrument-kind";
import { equityListingKey } from "../../../../tickers/search/mainland-names";
import type { ResultItem } from "../../list/model";

/** Only a chosen directory row can supply this context. Never resolve or save a ticker from it. */
export class SearchTarget {
  constructor(
    readonly key: string,
    readonly name: string,
    readonly currency: string,
    readonly kind: "index" | "equity",
  ) {}

  get label(): string {
    return [this.name, this.key, scopedText("search-badge:", this.kind === "index" ? "Index" : "Stock"), this.currency].join(" · ");
  }

  sameKey(row: ResultItem): boolean {
    return equityListingKey(row.label, row.listing?.exchange ?? row.right) === this.key;
  }

  matches(row: ResultItem): boolean {
    const listing = row.listing;
    return !row.disabled && !row.stoppedTrading && !row.otherVenue && !row.contractKey && !row.instrument
      && (row.kind === "search" || row.kind === "ticker")
      && listing?.currency === this.currency
      && this.key.endsWith(":" + canonicalExchange(listing.exchange))
      && classifyInstrumentType(listing.type ?? row.instrumentType) === this.kind
      && (!row.instrumentType || classifyInstrumentType(row.instrumentType) === this.kind)
      && this.sameKey(row);
  }
}

export function selectedTarget(key: string, name: string, currency: string, type: string) {
  const kind = classifyInstrumentType(type);
  if (getLanguage() !== "zh-CN" || (kind !== "index" && kind !== "equity")) return;
  return new SearchTarget(key, name, currency, kind);
}
