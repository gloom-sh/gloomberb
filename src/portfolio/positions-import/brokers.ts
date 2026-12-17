import { listingSuffixExchange } from "../../sources/listing-symbols";

import { isKnownExchangeCode } from "../../utils/exchanges";
import type { PositionsColumn } from "./parse";

export type BrokerLayoutId = "ibkr" | "moomoo" | "tiger" | "longbridge" | "webull" | "saxo" | "bea";

interface BrokerLayout {
  id: BrokerLayoutId;
  name: string;
  matches: (has: (name: string) => boolean, ibkrSection: boolean) => boolean;
  aliases: Partial<Record<PositionsColumn, readonly string[]>>;
  currencies: readonly string[];
}

export const BROKER_LAYOUTS: readonly BrokerLayout[] = [
  {
    id: "ibkr",
    name: "Interactive Brokers",
    matches: (has, section) => section || (has("symbol") && (has("position") || has("cost basis price") || has("cost basis money"))
      && (has("conid") || has("level of detail") || has("currency primary") || has("listing exchange"))),
    aliases: {
      quantity: ["position"], costPerShare: ["cost basis price", "cost price"], costTotal: ["cost basis money"],
      exchange: ["listing exchange"], securityType: ["asset category", "asset class"],
    },
    currencies: ["currency primary", "currency"],
  },
  {
    id: "moomoo",
    name: "Futu/moomoo",
    matches: (has) => has("diluted cost") && (has("symbol") || has("stock code")) && has("quantity"),
    aliases: { symbol: ["stock code"], costPerShare: ["diluted cost"] },
    currencies: ["currency"],
  },
  {
    id: "tiger",
    name: "Tiger Brokers",
    matches: (has) => has("symbol") && has("position qty") && has("salable qty") && has("average cost"),
    aliases: { quantity: ["position qty"], price: ["market price"], securityType: ["sec type"] },
    currencies: ["currency"],
  },
  {
    id: "longbridge",
    name: "Longbridge",
    matches: (has) => has("equity type") && has("code") && has("ledger quantity") && has("change quantity"),
    aliases: { symbol: ["code"], quantity: ["ledger quantity"], costPerShare: ["cost price"], securityType: ["equity type"] },
    currencies: ["currency"],
  },
  {
    id: "webull",
    name: "Webull",
    matches: (has) => has("position id") && has("instrument type") && has("option strategy") && has("cost price"),
    aliases: { costPerShare: ["cost price"] },
    currencies: ["currency"],
  },
  {
    id: "saxo",
    name: "Saxo",
    matches: (has) => has("instrument currency") && (has("opening price") || has("open price"))
      && (has("instrument") || has("symbol") || has("isin")),
    aliases: { quantity: ["quantity", "amount"], costPerShare: ["opening price", "open price"] },
    currencies: ["instrument currency"],
  },
  {
    id: "bea",
    name: "Bank of East Asia",
    matches: (has) => has("stock code") && has("name of securities") && has("quantity / nominal value")
      && has("base ccy") && has("reference market price"),
    aliases: { symbol: ["stock code"], description: ["name of securities"], quantity: ["quantity / nominal value"] },
    currencies: ["base ccy"],
  },
];

export function brokerLayoutFor(has: (name: string) => boolean, ibkrSection: boolean): BrokerLayout | undefined {
  return BROKER_LAYOUTS.find((layout) => layout.matches(has, ibkrSection));
}

const HK_VENUE = /^(?:HK|HKG|HKEX|SEHK|XHKG|HONG KONG(?: STOCK EXCHANGE)?)$/;
const SG_VENUE = /^(?:SG|SI|SGX|XSES|SINGAPORE(?: EXCHANGE)?)$/;

function asiaVenue(text: string): "HKG" | "SGX" | null {
  const upper = text.toUpperCase();
  return HK_VENUE.test(upper) ? "HKG" : SG_VENUE.test(upper) ? "SGX" : null;
}

/** Numeric vendor codes cannot be US share classes. Use their listing
 * venue even for a single-letter suffix such as Tokyo's .T. */
export function numericBrokerListing(symbol: string): { symbol: string; exchange: string } | null {
  const match = /^(?:(SH|SZ|HK)\.?)?(\d{1,6})(?:\.([A-Z]+))?$/.exec(symbol);
  if (!match || (match[1] && match[3])) return null;
  const code = match[2]!;
  const market = match[1] || match[3];
  if (!market) return null;
  if (market === "HK" && code.length <= 5) return { symbol: String(Number(code)).padStart(4, "0"), exchange: "HKEX" };
  if (code.length === 6 && (market === "SH" || market === "SS")) return { symbol: code, exchange: "SSE" };
  if (code.length === 6 && market === "SZ") return { symbol: code, exchange: "SZSE" };
  const exchange = listingSuffixExchange(symbol);
  return exchange ? { symbol: code, exchange } : null;
}

export function brokerListing(symbol: string, exchange: string, currency: string | null, layout: string | null): { symbol: string; exchange: string | null } {
  const suffix = /^(.+?)[.: ]([A-Z]+)$/.exec(symbol);
  const prefix = /^(HK|SG|US)\.(.+)$/.exec(symbol);
  const suffixVenue = suffix ? asiaVenue(suffix[2]!) : null;
  const prefixVenue = prefix ? asiaVenue(prefix[1]!) : null;
  if (suffixVenue) {
    symbol = suffix![1]!;
    exchange = suffixVenue;
  } else if (prefixVenue) {
    symbol = prefix![2]!;
    exchange = prefixVenue;
  } else if (layout === "moomoo" && prefix?.[1] === "US") {
    symbol = prefix[2]!;
  } else if (layout === "moomoo" && suffix?.[2] === "US") {
    symbol = suffix[1]!;
  }
  const numericHk = /^0*[1-9]\d{0,4}$/.test(symbol) && symbol.length <= 5 && (
    (!exchange && layout === "tiger") || (!exchange && layout !== null && currency === "HKD")
  );
  const venue = asiaVenue(exchange) ?? (numericHk ? "HKG" : null);
  if (venue === "HKG" && /^\d{1,5}$/.test(symbol)) symbol = String(Number(symbol)).padStart(4, "0");
  if (venue && /^[A-Z0-9][A-Z0-9.\-]*$/.test(symbol)) symbol = `${symbol}:${venue}`;
  return { symbol, exchange: venue ?? (exchange || null) };
}

export function qualifiedSaxoSymbol(instrument: string): string {
  const match = /(?:^|\()([A-Z0-9][A-Z0-9.\-]*:[A-Z0-9]+)\)?$/i.exec(instrument);
  if (!match) return "";
  const token = match[1]!;
  const exchange = token.split(":")[1]!;
  return isKnownExchangeCode(exchange) || asiaVenue(exchange) ? token : "";
}
