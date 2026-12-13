import type { GloomPlugin } from "../../../../types/plugin";
import { DEFAULT_LEAD_DAYS, isResearchAlertKind, isUsAlertExchange, MACRO_ALERT_EVENTS, normalizeResearchRule, readResearchRule, RESEARCH_ALERT_FORMS, type IvLevelMetric, type MacroAlertEvent, type ResearchAlertKind } from "./research-rules";
import type { EventAlertRule } from "./events";
import { isLiveOptionExpiry, parseOptionExpiration } from "../../../../utils/option-expiry";
import { proRuleFormNote } from "./pro-rules";
import { occContractExample } from "./option-contract";
import { isCurrencyPairListing } from "../../../../utils/fx-market-hours";
import { futuresListingVenue } from "../../../../utils/futures-generic";
import { isFuturesInstrument } from "../../../../market-data/futures-contract";
import { listedOptionsAlternative, optionsUnavailableDetails } from "../../../../market-data/options-alternatives";
import { classifyInstrumentType } from "../../../../tickers/instrument-kind";
import { canonicalExchange, isUsOtcVenue } from "../../../../utils/exchanges";

/** What a macro event is called in a rule, a list and a notification. */
export const MACRO_EVENT_NAMES: Record<MacroAlertEvent, string> = { cpi: "CPI release", fomc: "FOMC decision" };
/** CPI and FOMC and any other calendar release are one kind of alert to the reader, whichever list keeps the rule. */
export const RESEARCH_LABELS: Record<ResearchAlertKind, string> = {
  perps_threshold: "Perpetual threshold", earnings_date: "Earnings date", macro_event: "Macro event", calendar_event: "Macro event", ipo: "IPO", filing_type: "SEC filing", news_keyword: "News keyword", analyst_change: "Analyst change", fifty_two_week: "52-week range", unusual_volume: "Unusual volume", short_interest_change: "Short interest", insider_trade: "Insider trade", iv_spike: "IV spike", iv_level: "IV level", options_flow: "Options flow", hiring_move: "Hiring move", buyback: "HK buyback",
};
/** What an IV level rule follows, as the form, a list and a notification name it. */
export const IV_LEVEL_NAMES: Record<IvLevelMetric, string> = { atm: "30d ATM IV", rr: "30d 25D RR" };
export const IV_LEVEL_DELIVERY = "App open only";
export const FXY_IV_NOTE = "FXY options are listed ETF options, not spot FX. Thin quotes may leave no usable 30-day IV reading.";

export function ivLevelUnavailable(symbol: string, exchange?: string, instrumentType?: string) {
  const kind = classifyInstrumentType(instrumentType);
  const spot = isCurrencyPairListing(symbol, exchange) || kind === "currency";
  const future = !spot && (isFuturesInstrument(symbol, instrumentType)
    || (kind == null && !symbol.startsWith("DX-Y.") && !!futuresListingVenue(symbol, exchange)));
  if (!spot && !future) return null;
  const alternative = listedOptionsAlternative(symbol);
  const message = spot ? `OTC FX implied volatility is not served for ${symbol}.` : `Futures options implied volatility is not served for ${symbol}.`;
  const details = alternative
    ? `${alternative.symbol === "FXY" ? FXY_IV_NOTE : `${alternative.symbol} is a listed fund; its options do not measure IV on ${symbol}.`} Inspect with gloom fn OVDV ${alternative.symbol} or gloom options ${alternative.symbol}.`
    : spot ? optionsUnavailableDetails(symbol, (fund) => `gloom fn OVDV ${fund}`) : "IV level rules use supported listed options, not futures options.";
  return { message, details };
}
/** An IV level in its unit: an ATM IV in percent, a risk reversal in signed vol points. */
export function formatIvLevel(metric: IvLevelMetric, value: number): string {
  const rounded = Number(value.toFixed(2));
  return metric === "atm" ? `${rounded}%` : `${rounded > 0 ? "+" : ""}${rounded} pts`;
}
type Command = Parameters<Parameters<NonNullable<GloomPlugin["setup"]>>[0]["registerCommand"]>[0];
type Field = NonNullable<Command["wizard"]>[number];
/** An earnings alert goes off days before the report, or once its results are out. */
const EARNINGS_ALERT_WHEN = [{ value: "before", label: "Days before the date" }, { value: "results", label: "When results are out" }];
const choices = (values: string[]) => values.map(value => ({label: value.replaceAll("_", " "), value}));
/** What a US company rule's exchange field offers: any US venue, or one of them. */
const US_EXCHANGE_CHOICES = ["US","NASDAQ","NYSE","ARCA","AMEX","BATS","OTC"];
/**
 * The kinds Add Event Alert offers. A calendar event is added by name from the
 * shell (`alerts add "NBS PMI"`), which matches it against the calendar; the
 * form keeps its CPI and FOMC choice under Macro event.
 */
export const RESEARCH_FORM_KINDS = (Object.keys(RESEARCH_LABELS) as ResearchAlertKind[]).filter((kind) => kind !== "calendar_event");
export const researchWizardFields: Field[] = RESEARCH_FORM_KINDS.flatMap(kind => {
  const fields: Field[] = kind === "perps_threshold" ? [
    { key: "marketId", label: "Market", type: "text", placeholder: "hyperliquid:default:BTC", required: true },
    { key: "metric", label: "Metric", type: "select", defaultValue: "funding8h", options: [{ value: "funding8h", label: "Funding / 8h" }, { value: "oiChange24h", label: "OI change / 24h" }, { value: "premium", label: "Premium vs oracle" }, { value: "closedMarketPremium", label: "Closed-market premium" }] },
    { key: "direction", label: "Crossing", type: "select", defaultValue: "above", options: choices(["above", "below"]) },
    { key: "threshold", label: "Threshold (%)", type: "number", allowNegative: true, defaultValue: "0.1" },
  ] : kind === "iv_spike" ? [{key:"contract", label:"OCC contract", type:"text", placeholder:occContractExample(), required:true}]
    : kind === "macro_event" ? [{key:"event", label:"Release", type:"select", defaultValue:"cpi", options:MACRO_ALERT_EVENTS.map((value) => ({value, label:MACRO_EVENT_NAMES[value]}))}]
    // HIRE covers listings worldwide; a non-US one is written with its venue.
    : kind === "hiring_move" ? [{key:"symbol", label:"Symbol", type:"text", placeholder:"RIVN or ADYEN:AMS", required:true}]
    // A Hong Kong listing: its buyback returns are what Cloud reads.
    : kind === "buyback" ? [{key:"symbol", label:"Hong Kong code", type:"text", placeholder:"0700", required:true}]
    // A deal on the IPO calendar has no listing to name yet: it is followed by its name.
    : kind === "ipo" ? [{key:"keyword", label:"Company or keyword", type:"text", placeholder:"Stripe", required:true}]
    : [{key:"symbol",label:kind === "news_keyword" ? "Symbol (optional)" : kind === "options_flow" ? "Symbol (blank: portfolio and watchlists)" : "Symbol",type:"text",placeholder:"AAPL", required:kind !== "news_keyword" && kind !== "options_flow"},
      {key:"exchange",label:"US exchange",type:"select",defaultValue:"US",options:choices(US_EXCHANGE_CHOICES)}];
  if (kind === "earnings_date") {
    fields.push({key:"when",label:"Alert",type:"select",defaultValue:"before",options:EARNINGS_ALERT_WHEN});
    fields.push({key:"leadDays",label:"Days before earnings",type:"number",defaultValue:String(DEFAULT_LEAD_DAYS)});
  }
  if (kind === "macro_event") fields.push({key:"leadDays",label:"Days before",type:"number",defaultValue:String(DEFAULT_LEAD_DAYS)});
  if (kind === "filing_type") fields.push({key:"form",label:"Filing type",type:"select",defaultValue:"8-K",options:choices([...RESEARCH_ALERT_FORMS])});
  if (kind === "news_keyword") fields.push({key:"keyword",label:"Keyword or phrase",type:"text",required:true,placeholder:"buyback"});
  if (kind === "iv_level") fields.push({key:"metric",label:"Measure",type:"select",defaultValue:"atm",options:[{value:"atm",label:"30d ATM IV (%)"},{value:"rr",label:"30d 25D risk reversal (vol pts)"}]});
  const directions: Partial<Record<ResearchAlertKind, string[]>> = {iv_level:["above","below"],analyst_change:["any","upgrade","downgrade"],fifty_two_week:["high","low"],short_interest_change:["either","increase","decrease"],insider_trade:["either","buy","sell"],options_flow:["any","calls","puts"],hiring_move:["either","accelerating","slowing"],buyback:["either","started","stopped"]};
  const direction = directions[kind as ResearchAlertKind];
  if (direction) fields.push({key:"direction",label:kind === "options_flow" ? "Calls or puts" : "Direction",type:"select",defaultValue:direction[0],options:choices(direction)});
  if (kind === "options_flow") {
    fields.push({key:"threshold",label:"Minimum premium ($)",type:"number",defaultValue:"1000000"});
    fields.push({key:"print",label:"Print type",type:"select",defaultValue:"any",options:[{label:"any print",value:"any"},{label:"sweeps only",value:"sweep"},{label:"blocks only",value:"block"}]});
  }
  if (kind === "iv_level") fields.push({key:"threshold",label:"Level (IV %, RR vol pts)",type:"number",allowNegative:true,placeholder:"35",required:true});
  if (kind === "unusual_volume" || kind === "short_interest_change" || kind === "iv_spike") fields.push({key:"threshold",label:kind === "unusual_volume" ? "Volume / prior 20-session average" : kind === "iv_spike" ? "IV rise (percentage points)" : "Settlement change (%)",type:"number",defaultValue:kind === "unusual_volume" ? "2" : kind === "iv_spike" ? "5" : "10"});
  // A Pro kind says so under its first field, before anything is saved: a free account saves it, and nothing checks it.
  const proNote = proRuleFormNote(kind);
  if (proNote && fields[0]) fields[0] = { ...fields[0], body: [proNote] };
  if (kind === "iv_level" && fields[0]) fields[0] = { ...fields[0], body: [`${IV_LEVEL_DELIVERY}. A rule needs usable option quotes to get a reading.`] };
  return fields.map(field => ({...field, key:`${kind}:${field.key}`, dependsOn: kind === "earnings_date" && field.key === "leadDays"
    // The lead time is for an alert before the date, not one waiting for results.
    ? [{key:"event",value:kind}, {key:"earnings_date:when",value:"before"}]
    : {key:"event",value:kind}}));
});
/**
 * The Add Event Alert form filled in for an earnings alert on `symbol` that goes off once its results are out, as ERN
 * opens it; on `exchange` when the listing's US venue is known (BHP on NYSE), in the form's US exchange field, else
 * the form's own US, which reads a bare symbol as every alert does.
 */
export function earningsResultsAlertValues(symbol: string, exchange?: string): Record<string, string> {
  return { event: "earnings_date", "earnings_date:symbol": symbol, ...exchange ? { "earnings_date:exchange": exchange } : {}, "earnings_date:when": "results" };
}
/**
 * The US exchange an earnings alert names for a listing saved on `venue`, as Add Event Alert's US exchange field takes
 * it: a listing exchange as itself, and any over-the-counter tier as OTC (TCEHY's "OTC Markets OTCPK", PNK). Null
 * for a venue the rule refuses, which is every venue abroad.
 */
export function earningsAlertExchange(venue: string): string | null {
  const code = canonicalExchange(venue);
  const exchange = isUsOtcVenue(code) ? "OTC" : code;
  return exchange && isUsAlertExchange(exchange) ? exchange : null;
}
/**
 * The Add Event Alert form filled in for an IV level on a rule's symbol, measure and direction, its level left to
 * type: what a rule that went off opens for its next level. A venue the form's exchange field does not offer
 * leaves the field on any US venue, which reads the symbol as the rule does.
 */
export function ivLevelAlertValues(rule: { symbol: string; exchange?: string; metric: string; direction: string }): Record<string, string> {
  const exchange = rule.exchange === "NYSEARCA" ? "ARCA" : rule.exchange;
  return {
    event: "iv_level", "iv_level:symbol": rule.symbol, ...exchange && US_EXCHANGE_CHOICES.includes(exchange) ? { "iv_level:exchange": exchange } : {},
    "iv_level:metric": rule.metric, "iv_level:direction": rule.direction,
  };
}
/** A US company rule an app pane offers on the listing it shows: before earnings, or on an SEC filing. */
export type ListingResearchAlertKind = Extract<ResearchAlertKind, "earnings_date" | "filing_type">;
/**
 * The Add Event Alert form filled in for `kind` on a US listing, its venue
 * included (BHP on NYSE), as `alerts add BHP:NYSE filing` keeps it. Null for
 * a listing the rule would not read back, which the form would refuse.
 */
export function listingResearchAlertValues(kind: ListingResearchAlertKind, listing: { symbol: string; exchange: string }): Record<string, string> | null {
  if (!normalizeResearchRule(kind, { version: 1, symbol: listing.symbol, exchange: listing.exchange })) return null;
  return { event: kind, [`${kind}:symbol`]: listing.symbol, [`${kind}:exchange`]: listing.exchange };
}
export function createResearchAlert(kind: string, values: Record<string,string>, now = Date.now()): EventAlertRule {
  if (!isResearchAlertKind(kind)) throw new Error("Choose an alert event.");
  const input: Record<string,unknown> = {version:1};
  for (const [key,value] of Object.entries(values)) if (key.startsWith(`${kind}:`)) {
    const field = key.slice(kind.length+1);
    if (kind === "perps_threshold" && field === "threshold" && value.trim()) input[field] = Number(value) / 100;
    // A level reads as typed, signed (a risk reversal is often below zero) and with or without its unit.
    else if (kind === "iv_level" && field === "threshold" && value.trim()) {
      const unitError = ivLevelUnitError(values["iv_level:metric"] === "rr" ? "rr" : "atm", value);
      if (unitError) throw new Error(`${unitError}.`);
      input[field] = parseIvLevel(value);
    }
    else if (value.trim()) input[field] = field === "threshold" || field === "leadDays" ? parseAmount(value) : value;
  }
  const unavailable = kind === "iv_level" && typeof input.symbol === "string"
    ? ivLevelUnavailable(input.symbol.trim().toUpperCase(), typeof input.exchange === "string" ? input.exchange : undefined) : null;
  if (unavailable) throw new Error(`${unavailable.message} ${unavailable.details}`);
  const value = normalizeResearchRule(kind,input);
  // A contract past its last session trades no more: it is refused as a ticker nothing quotes is, never followed.
  const expired = kind === "iv_spike" && value ? expiredContract(readResearchRule(kind, value)!.contract!, now) : null;
  if (expired) throw new Error(`Not a live contract: ${expired.contract} expired on ${expired.expiry}. Its underlying's live expiries: gloom options ${expired.root}.`);
  if (!value) throw new Error(kind === "options_flow"
    ? "Check the symbol and US exchange. The minimum premium is $50,000."
    : kind === "hiring_move" ? "Check the symbol. Write a non-US listing with its exchange, as ADYEN:AMS."
    : kind === "ipo" ? "Name a company or keyword of 2 to 80 characters, such as Stripe."
    : kind === "buyback" ? "Name a Hong Kong listing by its code, such as 0700 or 0700.HK."
    : kind === "iv_level"
      ? "Check the symbol and US exchange. An ATM IV level is 1 to 500 (%), a risk reversal -50 to 50 (vol pts)."
      : kind === "iv_spike"
        ? `Use a valid OCC contract, such as ${occContractExample()}.`
        : "Check the symbol, US exchange and event fields.");
  return {id:crypto.randomUUID(),kind,target:"rule",value,createdAt:now,status:"active"};
}
/** An OCC contract whose expiry's last session has closed, with its expiry and underlying; null for a live one. */
function expiredContract(contract: string, now: number): { contract: string; expiry: string; root: string } | null {
  const match = /^([A-Z.]{1,6})(\d{2})(\d{2})(\d{2})[CP]\d{8}$/.exec(contract);
  if (!match) return null;
  const expiry = `20${match[2]}-${match[3]}-${match[4]}`;
  const expiration = parseOptionExpiration(expiry);
  return expiration != null && !isLiveOptionExpiry(expiration, now) ? { contract, expiry, root: match[1]! } : null;
}
/** "2.5", "1,000,000", "$250k" and "1.5m" all read as numbers; anything else is NaN. */
export function parseAmount(value: string): number {
  const match = /^\$?\s*([0-9][0-9,_]*(?:\.[0-9]+)?)\s*([kmb])?$/i.exec(value.trim());
  if (!match) return Number.NaN;
  const scale = { k: 1e3, m: 1e6, b: 1e9 }[match[2]?.toLowerCase() as "k" | "m" | "b"] ?? 1;
  return Number(match[1]!.replace(/[,_]/g, "")) * scale;
}
const IV_LEVEL_PATTERN = /^([+-]?\d+(?:\.\d+)?)\s*(%|pts?|points?|vol pts?|vol points?)?$/i;
/** "35", "35%", "-4.5", "+2 pts" and "-5.5 vol points" read as numbers; anything else is NaN. */
export function parseIvLevel(value: string): number {
  const match = IV_LEVEL_PATTERN.exec(value.trim());
  return match ? Number(match[1]) : Number.NaN;
}
/** Why a level typed with a unit does not suit its measure (`5 pts` for an ATM IV, `-5%` for a risk reversal); null when it does or has none. */
export function ivLevelUnitError(metric: IvLevelMetric, value: string): string | null {
  const unit = IV_LEVEL_PATTERN.exec(value.trim())?.[2];
  if (!unit) return null;
  const percent = unit === "%";
  if (metric === "atm" && !percent) return `An ATM IV level is in %, not vol points ("${value.trim()}")`;
  if (metric === "rr" && percent) return `A risk reversal is in vol points, not % ("${value.trim()}")`;
  return null;
}
/** $1M, $250K, $1.5B, and $500 under a thousand. */
export function formatPremium(value: number): string {
  if (value >= 1e9) return `$${Number((value / 1e9).toFixed(1))}B`;
  if (value >= 1e6) return `$${Number((value / 1e6).toFixed(1))}M`;
  if (value >= 1e3) return `$${Number((value / 1e3).toFixed(1))}K`;
  return `$${Number(Math.max(0, value).toFixed(2))}`;
}
export function researchAlertDescription(rule: EventAlertRule): string {
  if (!isResearchAlertKind(rule.kind)) return rule.value;
  const config = readResearchRule(rule.kind,rule.value);
  if (!config) return "Invalid rule";
  const symbol = config.symbol ?? "All symbols";
  switch(rule.kind) {
    case "perps_threshold": return `${config.marketId} · ${config.metric} ${config.direction} ${((config.threshold ?? 0) * 100).toFixed(3)}%`;
    case "earnings_date": return `${symbol} · ${config.when === "results" ? "results" : `${config.leadDays}d before`}`;
    case "macro_event": return `${MACRO_EVENT_NAMES[config.event as MacroAlertEvent] ?? config.event} · ${config.leadDays}d before`;
    case "calendar_event": return `${config.event} (${config.country}) · ${config.leadDays}d before`;
    case "filing_type": return `${symbol} · ${config.form}`;
    case "news_keyword": return `${symbol} · ${config.keyword}`;
    case "analyst_change": case "insider_trade": return `${symbol} · ${config.direction}`;
    case "hiring_move": return `${symbol} · ${config.direction === "either" ? "accelerating or slowing" : config.direction}`;
    case "ipo": return config.keyword ?? "";
    case "buyback": return `${symbol} · ${config.direction === "either" ? "starts or stops buying back" : `${config.direction} buying back`}`;
    case "fifty_two_week": return `${symbol} · 52w ${config.direction}`;
    case "unusual_volume": return `${symbol} · ≥${config.threshold}× 20d`;
    case "short_interest_change": return `${symbol} · ${config.direction} ≥${config.threshold}%`;
    case "iv_spike": return `${config.contract} · +${config.threshold}pt`;
    case "iv_level": {
      const metric = config.metric as IvLevelMetric;
      return `${symbol} · ${IV_LEVEL_NAMES[metric]} ${config.direction} ${formatIvLevel(metric, config.threshold ?? 0)}`;
    }
    case "options_flow": return [
      config.symbol ?? "Portfolio and watchlists",
      `≥${formatPremium(config.threshold ?? 0)}`,
      config.direction === "calls" ? "calls" : config.direction === "puts" ? "puts" : null,
      config.print === "sweep" ? "sweeps" : config.print === "block" ? "blocks" : null,
    ].filter(Boolean).join(" · ");
  }
}
