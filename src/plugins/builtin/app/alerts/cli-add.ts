import { closeBasis, isDailyMetric, isRelativeMetric, metricName } from "./metric-model";
import { parseMetricAlert, type MetricAlertInput } from "./metric-command";
import { ALERT_KINDS_TEXT, parseRuleAddArgs, type RuleAddRequest } from "./cli-forms";
import {
  formatMetricReading,
} from "./format";
import { createEventAlert, type EventAlertRule } from "./events";
import {
  isResearchAlertKind,
  IV_LEVEL_RANGES,
  MAX_LEAD_DAYS,
  type IvLevelMetric,
  type MacroAlertEvent,
} from "./research-rules";
import { checkedOnlyWithPro } from "./pro-rules";
import {
  OCC_CONTRACT,
  occContractExample,
  occFormText,
  parseLooseOptionContract,
  type LooseOptionContract,
} from "./option-contract";
import type { Quote } from "../../../../types/financials";
import { getActiveQuoteDisplay } from "../../../../market-data/market/status";
import { canonicalExchange, parsePublicTickerKey } from "../../../../utils/exchanges";
import type { SeriesDefinition } from "../../../../series/types";
import { DVOL_COINS, dvolSeriesId } from "../../macro/volatility/dvol";
import {
  meantThousandsDot,
  parsePastedNumber,
  thousandsDotReadings,
  type ThousandsDotReadings,
} from "../../../../utils/decimal-comma";
import { COUNTRY_FILTER_HINT, parseCountryFilter, type CountryFilter } from "../../macro/econ/calendar-model";
import { hasAlertCurrency, isDollarMark, isPenceLevel, parseAlertPrice, readAlertLevel } from "./price";
import { createResearchAlert, formatPremium, ivLevelUnitError, parseAmount, parseIvLevel } from "./research-builder";
import {
  parseLeadDays,
  parseMacroEventName,
} from "./scheduled";
import {
  parseMoveAddArgs, 
  type MoveAddRequest,
} from "./cli-move";
import type { AlertCondition, AlertRule } from "./types";

export const ADD_USAGE = `Usage: gloom alerts add <symbol> <above|below|crosses> <price>, or another kind. ${ALERT_KINDS_TEXT}`;
const DAYS_RULE = `--days takes a whole number of days from 1 to ${MAX_LEAD_DAYS}; without it the alert goes off 1 day before.`;

/** How a release in the economic calendar is named, CPI and FOMC among them. */
export const CALENDAR_EXAMPLES = `alerts add "NBS Manufacturing PMI" --country CN, alerts add CN PMI, alerts add CPI --days 1`;

const COUNTRY_RULE = "--country is for an alert on a calendar event, such as alerts add PMI --country CN.";
const BENCHMARK_RULE = "--benchmark takes the listing an RRG alert is measured against (SPY by default, as in RRG),";

/** `XLK/SPY`, `XLK:NYSEARCA/SPY`: two listings, or one written with a slash (BRK/B, EUR/USD). */
export const PAIR_SHAPE = /^[^/\s]+\/[^/\s]+$/;

/** What `alerts add` was asked for, before any listing or date is looked up. */
export type AlertAddRequest =
  | ({ kind: "metric" } & MetricAlertInput)
  | {
    kind: "price"; symbol: string; condition: AlertCondition; price: number;
    /** A price typed as 81.000, which the last price may show was 81000 with a dot between thousands. */
    thousandsDot?: ThousandsDotReadings & { text: string };
    /** The price as typed, `70p` for a London line in pence (`price` is then in pounds). */
    typed?: string;
    pence?: true;
    currency?: string;
  }
  /** A move from the previous close, on one symbol, several, or a watchlist's listings. */
  | MoveAddRequest
  /** `results`: once the report's actual EPS is out, rather than `leadDays` before the date. */
  | { kind: "earnings"; symbol: string; leadDays: number; results?: true }
  | { kind: "macro"; event: MacroAlertEvent; leadDays: number }
  /** A release in the economic calendar by name, matched against the calendar once it is read; `country` narrows it. */
  | { kind: "release"; query: string; country: CountryFilter | null; leadDays: number }
  /** Gloom Cloud's research rules, as Add Event Alert makes them; a news or flow rule without a symbol follows every name (news) or your lists (flow). */
  | { kind: "news"; symbol: string | null; keyword: string }
  | { kind: "flow"; symbol: string | null; premium: number; side: "any" | "calls" | "puts"; print: "any" | "sweep" | "block" }
  /** The symbol's 30-day ATM IV (`atm`, in %) or 25-delta risk reversal (`rr`, in vol points) above or below a level, checked by the running app. */
  | { kind: "iv_level"; symbol: string; metric: IvLevelMetric; direction: "above" | "below"; level: number }
  /**
   * One OCC contract's IV rising by `points`. A contract typed loosely (`SPY 680C 11/19`) carries what it was
   * read as (`loose`), for the chain to name the one listed contract it is before the rule is made.
   */
  | { kind: "iv_spike"; contract: string; points: number; loose?: LooseOptionContract }
  /** The rest of what Add Event Alert offers: 52-week range, unusual volume, filings, insiders, short interest and more. */
  | RuleAddRequest;

/** The `alerts add` forms Gloom Cloud's research rules take: they follow US listings. */
export type ResearchAddRequest = Extract<AlertAddRequest, { kind: "news" | "flow" | "iv_level" | "iv_spike" }>;

const CONDITIONS: readonly AlertCondition[] = ["above", "below", "crosses"];

export const capitalize = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/** The first word of a price typed with a space between thousands and no quotes (`81 000`): one to three digits. */
const LEADING_GROUP = /^[+-]?\d{1,3}$/;

/** `--country` as typed: a country code or the calendar's regions (`CN`, `uk`, `EU`); null when not given. Throws when it names none. */
function readCountryOption(country: string | null | undefined): CountryFilter | null {
  if (country === undefined) return null;
  if (country === null) throw new Error(`--country takes a two-letter country code, such as --country CN. ${COUNTRY_FILTER_HINT}`);
  const parsed = parseCountryFilter(country);
  if ("error" in parsed) throw new Error(`${parsed.error} ${COUNTRY_FILTER_HINT}`);
  return parsed.filter === "all" ? null : parsed.filter;
}

/**
 * A release named by its words (`NBS PMI`, `Industrial Profits`), a country
 * code first standing for `--country` (`CN PMI`). CPI and FOMC, in the US or
 * with no country, are the macro alerts whose dates come from their own
 * calendars.
 */
function releaseRequest(args: readonly string[], country: CountryFilter | null, leadDays: number): AlertAddRequest {
  const words = args.join(" ").trim().split(/\s+/);
  let query = words.join(" ");
  if (!country && words.length >= 2 && /^[a-z]{2}$/i.test(words[0]!)) {
    const parsed = parseCountryFilter(words[0]!);
    if (!("error" in parsed) && parsed.filter !== "all") {
      country = parsed.filter;
      query = words.slice(1).join(" ");
    }
  }
  const event = parseMacroEventName(query);
  if (event && (!country || country === "US")) return { kind: "macro", event, leadDays };
  return { kind: "release", query, country, leadDays };
}

/**
 * Reads `alerts add` arguments: `<symbol> above 400`, `<symbol> earnings`,
 * `<symbol> earnings results`, or a release in the economic calendar by name
 * (`CPI`, `FOMC`, `NBS PMI`, `CN PMI`), with `--days` (already taken out of
 * `args`, `null` when the flag came without a value) and `--country` for the
 * event forms only, and `--exchange`, which a command to type again keeps.
 * Throws a message that names what the command takes.
 */
export function parseAlertAddArgs(
  args: readonly string[],
  days: string | null | undefined,
  exchange?: string | null,
  country?: string | null,
  benchmark?: string | null,
  /** `--watchlist` names the listings, so the words are only the move. */
  watchlist = false,
): AlertAddRequest {
  const [first, second, third, ...rest] = args;
  if (!first) throw new Error(watchlist ? `Name the move for the watchlist's listings: alerts add --watchlist <name> up 3%.` : ADD_USAGE);
  const countryFilter = readCountryOption(country);
  if (benchmark === null) throw new Error(`${BENCHMARK_RULE} such as alerts add XLE rrg leading --benchmark QQQ.`);
  const rrgFlag = benchmark !== undefined && second?.toLowerCase() === "rrg";
  const typedVs = /^(vs\.?|versus|against)$/i.test(args[3] ?? "") ? args[4] : undefined;
  if (rrgFlag && typedVs !== undefined) {
    // `vs QQQ --benchmark SMH` names two benchmarks; the same one twice (SPY and SPY:NYSEARCA) is one.
    const [typed, flag] = [typedVs, benchmark].map((text) => parsePublicTickerKey(text.toUpperCase()));
    if (typed!.symbol !== flag!.symbol || (typed!.exchange && flag!.exchange && typed!.exchange !== flag!.exchange)) {
      throw new Error(`An RRG alert names its benchmark once: vs ${typedVs.toUpperCase()} or --benchmark ${benchmark.toUpperCase()}, not both.`);
    }
  }
  const metric = parseMetricAlert(rrgFlag && typedVs === undefined ? [...args, "vs", benchmark].join(" ") : args.join(" "));
  if (benchmark !== undefined && metric?.metric.kind !== "rrg") throw new Error(`${BENCHMARK_RULE} such as alerts add XLE rrg leading --benchmark QQQ; a ratio names both listings, as in alerts add XLK/SPY above 0.25.`);
  if (metric) {
    if (days !== undefined || country !== undefined) throw new Error(`${isRelativeMetric(metric.metric) ? "Relative strength" : "Valuation and daily technical"} alerts take neither --days nor --country.`);
    return { kind: "metric", ...metric };
  }
  const research = watchlist ? null : parseResearchAddArgs(args) ?? parseRuleAddArgs(args);
  if (research) {
    if (days !== undefined) throw new Error("--days is for earnings and calendar event alerts, not this kind of alert.");
    if (country !== undefined) throw new Error(COUNTRY_RULE);
    return research;
  }
  // `moves 0.5%`, `up 3%`, `down 3%`, on one symbol, several or a watchlist; `below -3%` is down 3%.
  const move = parseMoveAddArgs(args, watchlist);
  if (move) {
    if (days !== undefined || country !== undefined) throw new Error("A move alert takes neither --days nor --country.");
    return move;
  }
  if (watchlist) throw new Error(`A watchlist takes a move from the previous close: alerts add --watchlist <name> up 3%, down 3% or moves 2%.`);
  const leadDays = () => {
    const parsed = days === null ? null : parseLeadDays(days);
    if (parsed == null) throw new Error(DAYS_RULE);
    return parsed;
  };
  if (second === undefined) {
    if (first.toLowerCase() === "earnings") {
      throw new Error("Name the company: gloom alerts add <symbol> earnings, such as alerts add CRWV earnings --days 3.");
    }
    return releaseRequest(args, countryFilter, leadDays());
  }
  if (second.toLowerCase() === "earnings" && country !== undefined) throw new Error(COUNTRY_RULE);
  if (second.toLowerCase() === "earnings") {
    if (third?.toLowerCase() === "results" && rest.length === 0) {
      if (days !== undefined) throw new Error("An alert for results goes off once they are out and takes no --days.");
      return { kind: "earnings", symbol: first, leadDays: 0, results: true };
    }
    if (third !== undefined) throw new Error(`Earnings alerts take a symbol and --days or results, not "${[third, ...rest].join(" ")}". ${ADD_USAGE}`);
    return { kind: "earnings", symbol: first, leadDays: leadDays() };
  }
  const condition = second.toLowerCase() as AlertCondition;
  if (!CONDITIONS.includes(condition)) {
    // Words with no price after them name a release (CN PMI, Industrial Profits); a price ends a mistyped price alert.
    if (parseAlertPrice(args.at(-1)!).kind === "invalid" && !isPenceLevel(args.at(-1)!)) return releaseRequest(args, countryFilter, leadDays());
    throw new Error(`Unknown alert "${second}". ${ALERT_KINDS_TEXT}`);
  }
  if (country !== undefined) throw new Error(COUNTRY_RULE);
  if (days !== undefined) throw new Error("--days is for earnings and calendar event alerts, not price alerts.");
  if (third === undefined) throw new Error(ADD_USAGE);
  // A dollar mark the shell split from its price (`$ 757.75`, `757.75 USD`) is part of it.
  if (rest.length === 1 && (isDollarMark(third) || (!hasAlertCurrency(third) && hasAlertCurrency(`${third} ${rest[0]}`)))) {
    return parseAlertAddArgs([first, second, `${third} ${rest[0]}`], days, exchange, country, benchmark, watchlist);
  }
  const retype = (price: number) => retypeCommand(first, condition, price, exchange);
  // `81 000` without quotes arrives as 81 and a stray 000; neither reading is taken for granted.
  const spaced = rest.length > 0 && LEADING_GROUP.test(third) ? parsePastedNumber([third, ...rest].join(" ")) : null;
  if (spaced?.kind === "number") {
    const typed = Number(third);
    throw new Error(`${[third, ...rest].join(" ")} could be ${spaced.value} (thousands) or ${typed} and a stray ${rest.join(" ")}; type ${retype(spaced.value)} or ${retype(typed)}`);
  }
  // A price pasted from a sheet (1.350,5, 1,350.5, 1 350,5) reads as it is written; `1,350` could be either, so it asks.
  // `70p` is pence, a London line's unit, kept in pounds as the line's quote is.
  const { price, pence, currency } = readAlertLevel(third);
  if (rest.length > 0) throw new Error(`A price alert takes one price, not "${rest.join(" ")}" after ${third}; type ${retype(price)}`);
  const thousandsDot = pence ? null : thousandsDotReadings(third);
  return { kind: "price", symbol: first, condition, price, typed: third.trim(), ...pence ? { pence } : {}, ...currency ? { currency } : {},
    ...(thousandsDot ? { thousandsDot: { ...thousandsDot, text: third.trim() } } : {}) };
}

const LEVEL_DIRECTIONS = ["above", "below"] as const;

/** An IV spike's rise in vol points, with the unit or without it (`5`, `5 pts`), refused with its range when it does not read. */
function readSpikePoints(typed: string, contract: string): number {
  const value = typed && !/%/.test(typed) ? parseIvLevel(typed) : Number.NaN;
  if (!Number.isFinite(value) || value < 0.1 || value > 100) {
    throw new Error(`An IV spike is a rise of 0.1 to 100 vol points: gloom alerts add ${/\s/.test(contract) ? `"${contract}"` : contract} iv spike 5.`);
  }
  return value;
}

/** A level typed for an IV level rule, with its unit or without (`50`, `50%`, `-5.5 pts`), refused with its unit and range when it does not read. */
function readLevel(metric: IvLevelMetric, typed: string | undefined, symbol: string): number {
  const word = metric === "atm" ? "iv" : "rr";
  const example = metric === "atm" ? `alerts add ${symbol} iv above 50` : `alerts add ${symbol} rr below -5`;
  if (!typed) throw new Error(`Name the level: gloom ${example}.`);
  const unitError = ivLevelUnitError(metric, typed);
  if (unitError) throw new Error(`${unitError}: gloom ${example}.`);
  const level = parseIvLevel(typed);
  const { min, max } = IV_LEVEL_RANGES[metric];
  if (!Number.isFinite(level) || level < min || level > max) {
    throw new Error(metric === "atm"
      ? `An ${word} level is the 30-day ATM IV in percent, ${min} to ${max}, not "${typed}": gloom ${example}.`
      : `An ${word} level is the 30-day 25-delta risk reversal in vol points, ${min} to ${max}, not "${typed}": gloom ${example}.`);
  }
  return level;
}

/**
 * The research forms of `alerts add`, the ones Add Event Alert makes: `[symbol] news <keyword>`,
 * `[symbol] flow [premium] [calls|puts] [sweeps|blocks]`, `<symbol> iv|rr <above|below> <level>` and
 * `<OCC contract> iv spike <points>`. Null for any other form. A bare `news` or `flow` with no symbol
 * follows every name or your lists; `NEWS above 10` is still a price alert on a symbol.
 */
function parseResearchAddArgs(args: readonly string[]): ResearchAddRequest | null {
  const [first = "", second, third, ...rest] = args;
  const word = (value: string | undefined) => value?.toLowerCase() ?? "";
  const isCondition = (value: string | undefined) => (CONDITIONS as readonly string[]).includes(word(value)) || word(value) === "earnings";
  const lead = word(first);
  // `<contract> iv spike <points>`, the contract typed as OCC writes it or loosely, over one word or several
  // (`SPY 680C 11/19`, `SPY241119C680`), read against the listed chain once the command runs.
  const spikeAt = args.findIndex((arg, index) => index > 0 && word(arg) === "iv" && word(args[index + 1]) === "spike");
  if (spikeAt > 0 && !(spikeAt === 1 && OCC_CONTRACT.test(first.trim()))) {
    const typed = args.slice(0, spikeAt).join(" ").trim();
    const points = readSpikePoints(args.slice(spikeAt + 2).join(" "), typed);
    if (OCC_CONTRACT.test(typed.replace(/\s+/g, ""))) return { kind: "iv_spike", contract: typed.replace(/\s+/g, "").toUpperCase(), points };
    const loose = parseLooseOptionContract(typed);
    if (!loose) {
      // A ticker alone has an IV level to follow, not one contract's spike.
      const level = /^[A-Z.^=:-]+$/i.test(typed) ? ` For ${typed.toUpperCase()}'s 30-day ATM IV, add a level: gloom alerts add ${typed.toUpperCase()} iv above 50.` : "";
      throw new Error(`"${typed}" is not an option contract. ${occFormText(occContractExample())}: gloom alerts add ${occContractExample()} iv spike 5.${level}`);
    }
    return { kind: "iv_spike", contract: typed, points, loose };
  }
  const [symbol, kind, tail] = (lead === "news" || lead === "flow") && !isCondition(second)
    ? [null, lead, args.slice(1)] as const
    : [first, word(second), args.slice(2)] as const;
  if (kind === "news") {
    const keyword = tail.join(" ").trim();
    if (!keyword) throw new Error(`Name a keyword or phrase: gloom alerts add ${symbol ?? "AAPL"} news buyback, or alerts add news "rate cut" for any company.`);
    return { kind: "news", symbol, keyword };
  }
  if (kind === "flow") {
    let premium = 1_000_000;
    let side: "any" | "calls" | "puts" = "any";
    let print: "any" | "sweep" | "block" = "any";
    for (const token of tail) {
      const lower = token.toLowerCase();
      if (lower === "calls" || lower === "call") side = "calls";
      else if (lower === "puts" || lower === "put") side = "puts";
      else if (lower === "sweeps" || lower === "sweep") print = "sweep";
      else if (lower === "blocks" || lower === "block") print = "block";
      else if (Number.isFinite(parseAmount(token))) premium = parseAmount(token);
      else throw new Error(`A flow alert takes a minimum premium (1m, $250k), calls or puts, and sweeps or blocks, not "${token}".`);
    }
    if (premium < 50_000) throw new Error(`The minimum premium is $50,000, not ${formatPremium(premium)}: Gloom Cloud records no smaller print.`);
    return { kind: "flow", symbol, premium, side, print };
  }
  if (!symbol || (kind !== "iv" && kind !== "rr")) return null;
  if (OCC_CONTRACT.test(symbol)) {
    if (kind !== "iv" || word(third) !== "spike") {
      throw new Error(`An option contract takes an IV spike in vol points: gloom alerts add ${symbol.toUpperCase()} iv spike 5. For a level, name the underlying: alerts add ${symbol.replace(/^O:/i, "").match(/^[A-Z.]+/i)![0]!.toUpperCase()} iv above 50.`);
    }
    return { kind: "iv_spike", contract: symbol.toUpperCase(), points: readSpikePoints(rest.join(" "), symbol.toUpperCase()) };
  }
  const metric: IvLevelMetric = kind === "iv" ? "atm" : "rr";
  const direction = word(third);
  if (!(LEVEL_DIRECTIONS as readonly string[]).includes(direction)) {
    throw new Error(`${kind === "iv" ? "An iv" : "An rr"} alert takes above or below and a level: gloom alerts add ${symbol} ${kind} ${kind === "iv" ? "above 50" : "below -5"}${kind === "iv" ? ", or iv spike on one OCC contract" : ""}.`);
  }
  // The level, with its unit or without it: `50`, `50%`, `-5.5 pts`.
  return { kind: "iv_level", symbol, metric, direction: direction as "above" | "below", level: readLevel(metric, rest.join(" "), symbol) };
}

/** The Add Event Alert form's values for a research request, so the CLI makes the rule the dialog makes. */
export function researchFormValues(request: ResearchAddRequest, exchange: string): { kind: string; values: Record<string, string> } {
  switch (request.kind) {
    case "news": return { kind: "news_keyword", values: { "news_keyword:keyword": request.keyword,
      ...request.symbol ? { "news_keyword:symbol": request.symbol, "news_keyword:exchange": exchange } : {} } };
    case "flow": return { kind: "options_flow", values: { "options_flow:threshold": String(request.premium),
      "options_flow:direction": request.side, "options_flow:print": request.print,
      ...request.symbol ? { "options_flow:symbol": request.symbol, "options_flow:exchange": exchange } : {} } };
    case "iv_level": return { kind: "iv_level", values: { "iv_level:symbol": request.symbol, "iv_level:exchange": exchange,
      "iv_level:metric": request.metric, "iv_level:direction": request.direction, "iv_level:threshold": String(request.level) } };
    case "iv_spike": return { kind: "iv_spike", values: { "iv_spike:contract": request.contract, "iv_spike:threshold": String(request.points) } };
  }
}

/**
 * Who checks a research rule and how it reaches you, as docs/usage.md states it: an IV level is read by the
 * running app; the rest by Gloom Cloud for a signed-in account with Cloud sync, IV spikes and flow on Pro.
 */
export function researchDelivery(kind: ResearchAddRequest["kind"]): string {
  if (kind === "iv_level") return "the app checks it every 15 minutes while it is running, on the same option fits as OVDV";
  const plan = checkedOnlyWithPro({ kind: kind === "flow" ? "options_flow" : kind }) ? " on Gloom Pro" : "";
  // Said apart from the app, which checks IV levels and price alerts: this one goes on with the app closed, and only signed in.
  return `Gloom Cloud checks it, not the app, for a signed-in account with Cloud sync${plan} and sends it to your phone`;
}

/**
 * The rule Add Event Alert saves for a form `alerts add` named by its words,
 * on the listing `quote` read the symbol as: a US research rule keeps its
 * symbol and venue, hiring and a catalyst's company their listing as typed
 * (ADYEN:AMS).
 */
export function createFormRule(request: RuleAddRequest, listing: { symbol: string; key: string; exchange: string } | null): EventAlertRule {
  const { event } = request;
  if (!isResearchAlertKind(event)) return createEventAlert(event, listing?.key ?? request.values.value ?? "");
  const values = Object.fromEntries(Object.entries(request.values).map(([key, value]) => [`${event}:${key}`, value]));
  if (listing && request.listing === "any") values[`${event}:symbol`] = listing.key;
  else if (listing) {
    const typed = listing.exchange ? canonicalExchange(listing.exchange) : "";
    values[`${event}:symbol`] = listing.symbol;
    values[`${event}:exchange`] = RESEARCH_EXCHANGES.has(typed) ? typed : "US";
  }
  return createResearchAlert(event, values);
}

export const isResearchRequest = (request: AlertAddRequest): request is ResearchAddRequest =>
  request.kind === "news" || request.kind === "flow" || request.kind === "iv_level" || request.kind === "iv_spike";

/** The US venue a research rule keeps: one typed and known to it, else any US venue. */
export const RESEARCH_EXCHANGES = new Set(["NASDAQ", "NYSE", "AMEX", "ARCA", "BATS", "OTC"]);

/** The names stories call the coins with options by, which their pair's name ("Bitcoin USD") is not. */
const COIN_NEWS_NAMES: Readonly<Record<string, string>> = { BTC: "bitcoin", ETH: "ethereum" };

/**
 * A coin as stories name it: bitcoin for BTC-USD, else its pair's name
 * without the currency it is quoted in (Solana USD is solana), else its
 * ticker. Never the pair's name.
 */
function coinNewsName(pair: string, pairName: string | null | undefined): string {
  const [base = pair, quoted = ""] = pair.toUpperCase().split("-");
  const known = COIN_NEWS_NAMES[base];
  if (known) return known;
  const name = (pairName ?? "").trim().toLowerCase();
  const plain = quoted && name.endsWith(` ${quoted.toLowerCase()}`) ? name.slice(0, -(quoted.length + 1)).trim() : name;
  return plain || base.toLowerCase();
}

/**
 * Where a news alert on a coin (BTC-USD) points: a keyword alert on the words
 * typed when they name the coin (its name or ticker), else on the coin's name.
 */
export function coinNewsHint(pair: string, pairName: string | null | undefined, keyword: string): string {
  const name = coinNewsName(pair, pairName);
  const base = pair.toUpperCase().split("-")[0]!.toLowerCase();
  const typed = keyword.trim().replace(/\s+/g, " ");
  const words = ` ${typed.toLowerCase().replace(/[^a-z0-9]+/g, " ")} `;
  const named = words.includes(` ${name} `) || words.includes(` ${base} `);
  const phrase = named ? typed : name;
  return `A coin's news is followed by keyword, in every story: gloom alerts add news ${/\s/.test(phrase) ? `"${phrase}"` : phrase}`;
}

/**
 * What a price or metric alert typed as a bare ticker that is also a catalog series' name says: the
 * listing it was saved on, named, and where the series is.
 */
export function sameNameSeriesNote(
  typed: string,
  priced: { listing: { symbol: string; exchange?: string }; quote: Pick<Quote, "name" | "listingExchangeName" | "exchangeName"> },
  series: Pick<SeriesDefinition, "id" | "name"> | undefined,
  request: { kind: string; price?: number; condition?: string },
): string | null {
  if (!series) return null;
  const name = priced.quote.name?.trim();
  const venue = canonicalExchange(priced.listing.exchange || priced.quote.listingExchangeName || priced.quote.exchangeName);
  const coin = (["BTC", "ETH"] as const).find((currency) => series.id === dvolSeriesId(currency));
  const level = request.kind === "price" && (request.condition === "above" || request.condition === "below") && request.price != null
    ? `${request.condition} ${request.price}` : "above 60";
  return `${typed.toUpperCase()} was read as ${priced.listing.symbol}${venue ? `:${venue}` : ""}${name ? `, ${name}` : ""}, and the alert follows that listing.`
    + ` ${series.name} is a series: gloom fn G CAP:${series.id}.`
    + (coin ? ` For an alert on ${DVOL_COINS[coin]}'s 30-day implied volatility: gloom alerts add ${coin}-USD iv ${level}.` : "");
}

/** `alerts add` as typed, with another price: what an error tells someone to type. */
function retypeCommand(symbol: string, condition: AlertCondition, price: number, exchange: string | null | undefined): string {
  return `gloom alerts add ${symbol} ${condition} ${price}${exchange ? ` --exchange ${exchange}` : ""}`;
}

/** The listing's last price, as the alert will check it, for telling 81.000 typed for 81000 from 81. */
export function lastPrice(quote: Quote): number | null {
  const price = getActiveQuoteDisplay(quote)?.price ?? quote.price;
  return price != null && Number.isFinite(price) && price !== 0 ? price : null;
}

/**
 * Asks which price `81.000` meant when the last price shows it was a dot
 * between thousands: both readings, and the command to type for each.
 */
export function thousandsDotMessage(
  request: Extract<AlertAddRequest, { kind: "price" }>,
  listing: string,
  last: number | null,
  exchange?: string | null,
): string | null {
  const dot = request.thousandsDot;
  if (!dot || !meantThousandsDot(dot, last)) return null;
  const retype = (price: number) => retypeCommand(request.symbol, request.condition, price, exchange);
  return `${dot.text} could be ${dot.thousands} (thousands) or ${dot.decimal} (decimal point), and ${listing.toUpperCase()} last traded at ${Number(last!.toFixed(2))}; type ${retype(dot.thousands)} or ${retype(dot.decimal)}`;
}

/**
 * What a valuation or daily technical alert read when it was added:
 * "RSI(14) was 61.23 on the 2026-10-26 close", "50-day MA was 186.32 against
 * the 200-day MA at 180.11 on the 2026-10-26 close", "P/E (TTM) is 24.10".
 */
export function metricReadingNote(alert: AlertRule): string {
  const metric = alert.metric!;
  // "Ratio to SPY was 0.2434 on the 2026-10-26 close", "RRG vs SPY was Leading (strength 110.06, momentum 108.88) on the 2026-10-23 weekly close".
  if (isRelativeMetric(metric)) {
    const reading = formatMetricReading(metric, { value: alert.lastCheckedPrice ?? Number.NaN, target: alert.lastCheckedTarget ?? Number.NaN });
    return `${metricName(metric)} was ${reading} on the ${alert.lastDailyClose} ${closeBasis(metric) === "weekly close" ? "weekly close" : "close"}`;
  }
  const value = (alert.lastCheckedPrice ?? Number.NaN).toFixed(2);
  if (!isDailyMetric(metric)) return `${metricName(metric)} is ${value}`;
  const against = metric.kind === "ma_cross" ? metric.slowPeriod : metric.kind === "close_ma" ? metric.period : null;
  const target = against != null && alert.lastCheckedTarget != null ? ` against the ${against}-day MA at ${alert.lastCheckedTarget.toFixed(2)}` : "";
  return `${metricName(metric)} was ${value}${target} on the ${alert.lastDailyClose} close`;
}
