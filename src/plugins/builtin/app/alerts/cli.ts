import { closeBasis, isDailyMetric, isRelativeMetric, metricDescription, metricName, validMetricRule } from "./metric-model";
import { logFailure } from "../../../../utils/log-failure";
import { benchmarkKey, namesTwoListings, parseMetricAlert, type MetricAlertInput } from "./metric-command";
import { firstDailyCheck, metricAvailabilityError, metricReadingFields, metricReadings } from "./metric-data";
import { ALERT_ADD_FORMS, ALERT_KINDS_TEXT, parseRuleAddArgs, RULE_US_DATA, ruleDelivery, type RuleAddRequest } from "./cli-forms";
import { alertChangeEntry, appendAlertLog, firedLogStateKey, type AlertLogAction } from "./fired-log";
import { alertLogRule } from "./alert-log";
import {
  alertBenchmarkListing, alertComparatorReadingText, alertDisplayPrice, alertListing, alertReadingAt, alertReadingCurrency, alertReadingFeed, alertReadingText, isoUtc, listingWithCurrency,
  formatMetricReading, measureLabel, NOT_CHECKED_YET, readingSessionWords,
} from "./format";
import { isQuoteStaleForCurrentSession } from "../../../../market-data/quotes/freshness";
import { alertQuoteListingFields, displayOnlyQuoteAlertFields, quoteAlertFields, alertCurrencyMismatch, assertAlertCurrency, commodityFutureNote, farTargetMessage, levelInQuoteUnit } from "./quotes";
import { createEventAlert, MAX_EVENT_ALERTS, eventAlertTarget, toggleEventAlert, writeEventAlertStores, type EventAlertRule } from "./events";
import { isResearchAlertKind, readResearchRule, IV_LEVEL_RANGES, MAX_LEAD_DAYS, type IvLevelMetric, type MacroAlertEvent } from "./research-rules";
import { withConfigData, withMarketData } from "../../../../cli/scoped-context";
import { formatReaderClockLabel, readerClockBeside } from "../../../../utils/utc-time";
import { resolvePersistedCloudSessionToken } from "../../../../cli/pane-functions/cloud-session";
import type { ConfigContext } from "../../../../cli/types";
import { checkedWhenSignedIn, NEEDS_SIGN_IN, needsSignInNote } from "./event-rows";
import { checkedOnlyWithPro, checksProRules, NEEDS_PRO, needsProNote, savedWithoutProNote } from "./pro-rules";
import { acceptsAlertSession, alertSessionLabel, regularSessionAlertQuote } from "./session";
import { controlledSpotRateNote, fxSymbolSpotRate } from "../../../../market-data/depositary-pair";
import { OCC_CONTRACT, occContractExample, occFormText, parseLooseOptionContract, resolveLooseOptionContract, type LooseOptionContract } from "./option-contract";
import { CLI_COMMAND_GROUPS } from "../../../../cli/help";
import { dryRunNote } from "../../../../cli/helpers";
import { requireArg, takeOption } from "../../../../cli/commands/command-utils";
import { AlertListingRefusal, resolveAlertListing } from "../../../../cli/alert-listing";
import { earningsListingVenue } from "./earnings-listing";
import { coinListingNotes, EXCHANGE_OPTION, listingReadNotes, requireListingArg, usListingsOnlyMessage, type ListingDeps } from "../../../../cli/listing-arg";
import { saveConfig } from "../../../../data/config/store";
import { resumeStateKey } from "../../../registry/plugin-state";
import type { CliCommandDef } from "../../../../types/plugin";
import type { Quote } from "../../../../types/financials";
import { getActiveQuoteDisplay } from "../../../../market-data/market/status";
import { cliStyles } from "../../../../utils/cli-output";
import { canonicalExchange, isUsListingExchange, parsePublicTickerKey } from "../../../../utils/exchanges";
import { isRoundTheClockCoin } from "../../../../utils/crypto-pair";
import { listedCoinOptions } from "../../../../market-data/options-alternatives";
import type { SeriesDefinition } from "../../../../series/types";
import { DVOL_COINS, dvolSeriesId } from "../../macro/volatility/dvol";
import { notATickerSymbol } from "../../../../sources/provider-errors";
import { meantThousandsDot, parsePastedNumber, thousandsDotReadings, type ThousandsDotReadings } from "../../../../utils/decimal-comma";
import { newYorkToday } from "../../equities/earnings/board-model";
import { fetchEconCalendarFrom } from "../../macro/econ/calendar-source";
import { COUNTRY_FILTER_HINT, dateKey, loadCalendar, parseCountryFilter, type CountryFilter } from "../../macro/econ/calendar-model";
import { isAllDayEvent, type EconEvent } from "../../macro/econ/types";
import {
  calendarEventLabel,
  calendarNameWords,
  expectsFigures,
  macroEventNamed,
  matchCalendarEvent,
  releaseInstant,
  releaseRenameNote,
  releaseRowOn,
  type CalendarEventChoice,
  type ReleaseRename,
} from "./calendar-events";
import { createAlert, formatAlertDescription, levelAlreadyMet, rearmAlert, sameLevelRule } from "./alert-engine";
import { alertPriceText, alertPriceWithCurrency, alertQuoteTime } from "./price-text";
import { ALERTS_PLUGIN_ID, PRICE_DELIVERY } from "./constants";
import { alertKindLabel, fetchAlertHistory, ruleStateText, type AlertRuleState } from "./history";
import { apiClient } from "../../../../api-client";
import { IV_LEVEL_CHECKS_KEY, ivLevelCheckText, readIvLevelChecks, rearmIvLevelAlert, type IvLevelCheck } from "./iv-level";
import { hasAlertCurrency, isDollarMark, isPenceLevel, parseAlertPrice, readAlertLevel } from "./price";
import { isPenceQuotedLine, isSharePriceQuote } from "../../../../market-data/market/format";
import { FXY_IV_NOTE, IV_LEVEL_DELIVERY, MACRO_EVENT_NAMES, createResearchAlert, formatPremium, ivLevelUnavailable, ivLevelUnitError, parseAmount, parseIvLevel } from "./research-builder";
import {
  createScheduledAlert,
  eventDateUnavailableMessage,
  followsRelease,
  leadStartDate,
  lookupScheduledDates,
  noUpcomingEventMessage,
  parseLeadDays,
  parseMacroEventName,
  readScheduledRule,
  rearmScheduledAlert,
  scheduledAlertStatus,
  scheduledEventName,
  scheduledPhase,
  scheduledTargetKey,
  scheduledToday,
  scheduledTriggerText,
  type ScheduledDateLookup,
  type ScheduledEventSources,
  type ScheduledEventTarget,
} from "./scheduled";
import { scheduledEventSources } from "./scheduled-sources";
import { readAlertStores, writeLevelAlertStores } from "./storage";
import {
  bulkMoveLogRule, MOVE_REARM, moveNowText, parseMoveAddArgs, planMoveAlerts, quoteSavedListings, quoteTypedSymbols, uniqueInputs, venueCounts,
  watchlistListings, MAX_BULK_ALERTS, type MoveAddRequest, type MoveListing, type MovePlan,
} from "./cli-move";
import { MOVE_DELIVERY, moveRuleWords } from "./move";
import { MOVE_CHECKS_KEY, moveChecksOf, readMoveChecks, withMoveChecks, type MoveCheck } from "./move-checks";
import { listAddLookups } from "../../portfolio/portfolio-list/cli/bulk-symbols";
import type { AlertCondition, AlertRule } from "./types";
import { errorMessage } from "../../../../utils/errors";


const ADD_USAGE = `Usage: gloom alerts add <symbol> <above|below|crosses> <price>, or another kind. ${ALERT_KINDS_TEXT}`;
const DAYS_RULE = `--days takes a whole number of days from 1 to ${MAX_LEAD_DAYS}; without it the alert goes off 1 day before.`;
/** How a release in the economic calendar is named, CPI and FOMC among them. */
const CALENDAR_EXAMPLES = `alerts add "NBS Manufacturing PMI" --country CN, alerts add CN PMI, alerts add CPI --days 1`;
const COUNTRY_RULE = "--country is for an alert on a calendar event, such as alerts add PMI --country CN.";
const BENCHMARK_RULE = "--benchmark takes the listing an RRG alert is measured against (SPY by default, as in RRG),";
/** `XLK/SPY`, `XLK:NYSEARCA/SPY`: two listings, or one written with a slash (BRK/B, EUR/USD). */
const PAIR_SHAPE = /^[^/\s]+\/[^/\s]+$/;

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
type ResearchAddRequest = Extract<AlertAddRequest, { kind: "news" | "flow" | "iv_level" | "iv_spike" }>;

const CONDITIONS: readonly AlertCondition[] = ["above", "below", "crosses"];

const capitalize = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/** The lines under a bulk move add: what was set already, what quoted nothing, what was dropped, each named. */
function moveSummaryLines(
  plan: Pick<MovePlan, "existing" | "sameListing" | "failed">,
  moves: { repeats: number; leftOut: number },
): string[] {
  const names = (inputs: string[]) => inputs.length > 12 ? `${inputs.slice(0, 12).join(", ")} and ${inputs.length - 12} more` : inputs.join(", ");
  // 7203.T beside `7203 JP` is the alert the command just made, not one set before: "Same listing as 7203:JPX in this command: 7203.T."
  const same = new Map<string, string[]>();
  for (const entry of plan.sameListing) {
    const listing = alertListing(entry.alert);
    same.set(listing, [...same.get(listing) ?? [], entry.input]);
  }
  return [
    ...plan.existing.length ? [`  Already set (${plan.existing.length}): ${names(plan.existing.map((entry) => entry.input))}.`] : [],
    ...[...same].slice(0, 12).map(([listing, inputs]) => `  Same listing as ${listing} in this command: ${names(inputs)}.`),
    ...same.size > 12 ? [`  And ${same.size - 12} more listings typed twice.`] : [],
    // Each with why, on its own line: `ZZZQQQ: Not a ticker: ZZZQQQ.`
    ...plan.failed.length ? [`  Not added (${plan.failed.length}):`, ...plan.failed.slice(0, 12).map((entry) => `    ${entry.input}: ${entry.error.split("\n")[0]}`),
      ...plan.failed.length > 12 ? [`    and ${plan.failed.length - 12} more: ${plan.failed.slice(12).map((entry) => entry.input).join(", ")}`] : []] : [],
    ...moves.repeats ? [`  Repeats skipped: ${moves.repeats}.`] : [],
    ...moves.leftOut ? [`  Left out: ${moves.leftOut}, past the ${MAX_BULK_ALERTS} one command adds.`] : [],
  ];
}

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
function researchFormValues(request: ResearchAddRequest, exchange: string): { kind: string; values: Record<string, string> } {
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
function researchDelivery(kind: ResearchAddRequest["kind"]): string {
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
function createFormRule(request: RuleAddRequest, listing: { symbol: string; key: string; exchange: string } | null): EventAlertRule {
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

const isResearchRequest = (request: AlertAddRequest): request is ResearchAddRequest =>
  request.kind === "news" || request.kind === "flow" || request.kind === "iv_level" || request.kind === "iv_spike";

/** The US venue a research rule keeps: one typed and known to it, else any US venue. */
const RESEARCH_EXCHANGES = new Set(["NASDAQ", "NYSE", "AMEX", "ARCA", "BATS", "OTC"]);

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
function coinNewsHint(pair: string, pairName: string | null | undefined, keyword: string): string {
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
function sameNameSeriesNote(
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
function lastPrice(quote: Quote): number | null {
  const price = getActiveQuoteDisplay(quote)?.price ?? quote.price;
  return price != null && Number.isFinite(price) && price !== 0 ? price : null;
}

/**
 * Asks which price `81.000` meant when the last price shows it was a dot
 * between thousands: both readings, and the command to type for each.
 */
function thousandsDotMessage(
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
function metricReadingNote(alert: AlertRule): string {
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

/** An event alert still waiting to go off, as `alerts list` says `active`: not paused, and not alerted for its coming event or level. */
function eventRuleArmed(rule: EventAlertRule, now: number): boolean {
  if (rule.status !== "active") return false;
  const scheduled = readScheduledRule(rule);
  if (!scheduled) return !rule.triggeredAt;
  return scheduledAlertStatus(rule, scheduled.leadDays, scheduledToday(scheduled.target, now), scheduled.trigger) === "active";
}

/** One row of `alerts list`: a price alert as stored, or an event alert with its next date. */
type AlertListRow = Record<string, unknown> & {
  id: string;
  kind: string;
  status: string;
};

const AUDIT_COLUMNS = ["lastReadingFeed", "numeratorValue", "numeratorAsOf", "denominatorValue", "denominatorAsOf"] as const;

function priceRow(alert: AlertRule): AlertListRow {
  const inputs = alert.metric?.kind === "rs_ratio" && !alert.lastCheckError ? alert.lastRatioInputs : undefined;
  return {
    ...alert, kind: alert.metric?.kind ?? (alert.move ? "move" : "price"), rule: alert.metric ? metricDescription(alert) : undefined,
    session: alertSessionLabel(alert),
    // A move's rule in the words it was added with: `up 3.00%`, `moves 0.50%`.
    ...alert.move ? { rule: `${moveRuleWords(alert)} from the previous close`, appOnly: true } : {},
    // The listing as it was kept: 7203:JPX, never 7203:JPX:JPX.
    target: alertListing({ symbol: alert.symbol, exchange: alert.exchange }),
    // The listing it is checked on, the currency its readings are in (none for a ratio, RSI or a multiple), and its
    // last reading in words with when it is from.
    listing: alertListing(alert), currency: alertReadingCurrency(alert),
    lastReading: alertReadingText(alert), lastReadingAt: isoUtc(alertReadingAt(alert)) || null,
    // What the reading is measured against: the slow average of a crossover, or the listing a ratio divides by.
    comparatorReading: alertComparatorReadingText(alert) || null,
    benchmarkListing: alertBenchmarkListing(alert) || null,
    lastReadingFeed: alertReadingFeed(alert),
    numeratorValue: inputs?.numerator ?? null,
    numeratorAsOf: isoUtc(inputs?.numeratorAt) || null,
    denominatorValue: inputs?.denominator ?? null,
    denominatorAsOf: isoUtc(inputs?.denominatorAt) || null,
  };
}

function eventRow(
  rule: EventAlertRule, now: number, eventDate: string | null | undefined, check?: IvLevelCheck, cloud?: CloudRuleStates, signedIn = true,
  pro = signedIn,
): AlertListRow {
  const scheduled = readScheduledRule(rule);
  if (!scheduled) {
    const triggered = rule.status === "active" && rule.triggeredAt ? "triggered" : rule.status;
    // Without Pro, nothing checks options flow or an IV spike, signed in or not: it waits on Pro. Signed out,
    // nothing checks any other rule only a signed-in account gets checked: it waits on a sign-in, not on its event.
    const status = triggered !== "active" ? triggered
      : !pro && checkedOnlyWithPro(rule) ? NEEDS_PRO
      : !signedIn && checkedWhenSignedIn(rule) ? NEEDS_SIGN_IN : triggered;
    // An IV level is read by this app, so its last reading is this device's; Gloom Cloud reads the rest.
    const state = cloud?.states.get(rule.id);
    const reading = rule.kind === "iv_level" ? {
      lastReading: ivLevelCheckText(rule, check), delivery: IV_LEVEL_DELIVERY,
      lastReadingAt: check?.value != null ? isoUtc(check.quoteAt ? Date.parse(check.quoteAt) : check.checkedAt) || null : null,
      lastReadingFeed: check?.value != null ? check.source ?? "feed not recorded" : null,
    } : state ? {
      lastReading: ruleStateText(state),
      lastReadingAt: state.asOf ? isoUtc(Date.parse(state.asOf)) || null : null,
      lastReadingFeed: state.value != null && state.asOf ? "feed not recorded" : null,
    } : cloud?.failed ? {} : { lastReading: NOT_CHECKED_YET };
    return { id: rule.id, kind: rule.kind, target: eventAlertTarget(rule), status, createdAt: rule.createdAt,
      listing: eventRuleListing(rule), ...reading,
      ...check ? { lastCheck: check } : {}, ...rule.triggeredAt ? { triggeredAt: rule.triggeredAt } : {} };
  }
  const date = eventDate ?? null;
  return {
    id: rule.id,
    kind: rule.kind,
    target: scheduled.target.kind === "earnings" ? scheduled.target.symbol
      : scheduled.target.kind === "release" ? calendarEventLabel(scheduled.target) : scheduled.target.event.toUpperCase(),
    leadDays: scheduled.leadDays,
    when: scheduled.trigger === "results" ? "results" : "before",
    // CPI, FOMC and calendar releases also alert with their figures once they print.
    ...followsRelease(scheduled.target) ? { onRelease: true } : {},
    eventDate: date,
    status: scheduledAlertStatus({ ...rule, eventDate: date ?? undefined }, scheduled.leadDays, scheduledToday(scheduled.target, now), scheduled.trigger),
    createdAt: rule.createdAt,
    listing: scheduled.target.kind === "earnings" ? scheduled.target.exchange ? `${scheduled.target.symbol}:${scheduled.target.exchange}` : scheduled.target.symbol : "",
  };
}

/** Gloom Cloud's last reading of each rule it checks, as ALRT's Events tab shows them; `failed` when it could not be asked. */
interface CloudRuleStates {
  states: Map<string, AlertRuleState>;
  failed: boolean;
  warning?: string;
}

/**
 * Gloom Cloud checks the event rules this app does not, for a signed-in account. With no session nothing has
 * read them, so they are not checked yet; with one (`session`, the app's saved one), their readings are Cloud's.
 * The command runs with that session from here on, as market commands do (`initMarketData`): it is set once and
 * never put back, so the earnings-date lookup running beside this never loses it midway.
 */
async function cloudRuleStates(rules: readonly EventAlertRule[], session: string | null): Promise<CloudRuleStates> {
  const empty = { states: new Map<string, AlertRuleState>(), failed: false };
  if (!session || !rules.some(checkedWhenSignedIn)) return empty;
  apiClient.setSessionToken(session);
  try {
    const history = await fetchAlertHistory(0);
    return { states: new Map(history.states.map((state) => [state.ruleId, state])), failed: false };
  } catch (error) {
    return { ...empty, failed: true, warning: `Gloom Cloud's readings of event alerts could not be loaded: ${errorMessage(error)}` };
  }
}

/** The Gloom Cloud session the app saved after sign-in, as `fn` and market commands read with; null signed out. */
/** This device's readings of its move rules, as the app keeps them: never in the synced list. */
function savedMoveChecks(config: Partial<Pick<ConfigContext, "persistence">>): Record<string, MoveCheck> {
  return readMoveChecks(config.persistence?.pluginState?.get(ALERTS_PLUGIN_ID, resumeStateKey(MOVE_CHECKS_KEY))?.value);
}

function savedSession(config: Partial<Pick<ConfigContext, "persistence">>): string | null {
  const persistence = config.persistence;
  return apiClient.getSessionToken() ?? (persistence?.pluginState ? resolvePersistedCloudSessionToken({ persistence }) : null);
}

/** The listing a research rule follows (AAPL, ADYEN:AMS for a hiring rule); empty for one on no symbol. */
function eventRuleListing(rule: EventAlertRule): string {
  if (rule.target === "ticker") return rule.value;
  if (!isResearchAlertKind(rule.kind)) return "";
  const config = readResearchRule(rule.kind, rule.value);
  if (!config?.symbol) return "";
  return config.symbol.includes(":") || !config.exchange || config.exchange === "US" ? config.symbol : `${config.symbol}:${config.exchange}`;
}

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;

/**
 * One row as text and CSV give it. CSV keeps the columns it has always had in
 * their order, Triggered in ISO UTC, then Created (ISO UTC), the listing, its currency and the last
 * reading, in words and dated, the session it is read in, and what that
 * reading is measured against: the comparator's own reading and the
 * benchmark listing of a ratio or RRG rule.
 */
function textRow(row: AlertListRow): Record<string, unknown> {
  const price = row.kind === "price";
  return {
    id: row.id,
    // A move says in its row that only the running app hears of it, as ALRT's Measure does.
    kind: price ? "Price" : row.kind === "move" ? measureLabel({ move: true }) : alertKindLabel(row.kind),
    target: row.target,
    // A level at the instrument's precision, in the unit its quote shows: below 1.3375, below 70.00p.
    trigger: row.rule ?? (price
      ? `${row.condition} ${alertPriceText(row as unknown as AlertRule, Number(row.targetPrice))}`
      : typeof row.leadDays === "number"
        ? scheduledTriggerText({ leadDays: row.leadDays, trigger: row.when === "results" ? "results" : "date", prints: row.onRelease === true })
        : ""),
    eventDate: typeof row.leadDays === "number" ? row.eventDate ?? (row.kind === "earnings_date" ? "waiting for next date" : "not known") : "",
    status: row.status,
    lastCheckedPrice: row.lastCheckedPrice,
    // ISO 8601 in UTC, as createdAt: a spreadsheet reads an epoch count as a number.
    triggeredAt: isoUtc(typeof row.triggeredAt === "number" ? row.triggeredAt : null),
    createdAt: isoUtc(typeof row.createdAt === "number" ? row.createdAt : null),
    listing: row.listing ?? "",
    currency: row.currency ?? "",
    lastReading: row.delivery ? `${row.delivery} · ${row.lastReading}` : row.lastReading ?? "",
    lastReadingAt: row.lastReadingAt ?? "",
    session: row.session ?? "",
    comparatorReading: row.comparatorReading ?? "",
    benchmarkListing: row.benchmarkListing ?? "",
    ...Object.fromEntries(AUDIT_COLUMNS.map((key) => [key, row[key] ?? ""])),
  };
}

/** The next event date of each scheduled rule: the saved one while it is still ahead, otherwise looked up. */
async function listEventDates(
  rules: readonly EventAlertRule[],
  now: number,
  lookup: (targets: ScheduledEventTarget[]) => Promise<Map<string, ScheduledDateLookup>>,
): Promise<{ dates: Map<string, string | null>; warnings: string[] }> {
  const dates = new Map<string, string | null>();
  const stale: Array<{ rule: EventAlertRule; target: ScheduledEventTarget }> = [];
  for (const rule of rules) {
    const scheduled = readScheduledRule(rule);
    if (!scheduled) continue;
    if (rule.eventDate && rule.eventDate >= scheduledToday(scheduled.target, now)) dates.set(rule.id, rule.eventDate);
    else stale.push({ rule, target: scheduled.target });
  }
  if (stale.length === 0) return { dates, warnings: [] };
  const lookups = await lookup(stale.map((entry) => entry.target));
  const warnings = new Set<string>();
  for (const { rule, target } of stale) {
    const lookup = lookups.get(scheduledTargetKey(target));
    if (lookup && "date" in lookup) dates.set(rule.id, lookup.date);
    else if (lookup) warnings.add(`Next ${scheduledEventName(target)} date unavailable: ${lookup.error}`);
  }
  return { dates, warnings: [...warnings] };
}

/** How far back a release is looked for: a monthly one is named in the calendar a month back before its next date is listed. */
const CALENDAR_LOOKBACK_DAYS = 40;

/**
 * The calendar a release is named from: the stored past five weeks and the
 * listing ahead, or the listing alone from a server that keeps no past.
 */
async function loadAlertCalendar(now: number): Promise<readonly EconEvent[]> {
  const from = new Date(now - CALENDAR_LOOKBACK_DAYS * 86_400_000).toISOString().slice(0, 10);
  const stored = await fetchEconCalendarFrom(from);
  if (stored.events) return stored.events;
  return (await loadCalendar()).data;
}

const quoted = (text: string) => (/\s/.test(text) ? `"${text}"` : text);
const weekday = new Intl.DateTimeFormat("en-US", { weekday: "short", timeZone: "UTC" });

/** "on Sat 2026-10-31 01:30 UTC", "on Mon 2026-10-26, all day": when a release is next listed. */
function releaseWhen(event: EconEvent): string {
  const day = `on ${weekday.format(event.date)} ${dateKey(event.date)}`;
  if (isAllDayEvent(event)) return `${day}, all day`;
  // The print time in UTC, as the calendar lists it, and on the reader's clock beside it where that is not UTC.
  return event.timeNote ? day : `${day} ${event.date.toISOString().slice(11, 16)} UTC${readerClockBeside(event.date.getTime())}`;
}

/** The release an alert was added for, as `--json` gives it. */
function releaseData(choice: CalendarEventChoice) {
  return {
    name: choice.name,
    country: choice.country,
    publisher: choice.publisher,
    impact: choice.impact,
    next: choice.next ? { at: choice.next.date.toISOString(), allDay: isAllDayEvent(choice.next) } : null,
  };
}

const choiceList = (choices: readonly CalendarEventChoice[]) => choices.map((choice) => calendarEventLabel({ event: choice.name, country: choice.country }));

/** What a name read as, and what else it names in that country: said beside the alert added. */
function releaseReadNotes(
  query: string,
  choice: CalendarEventChoice,
  others: readonly CalendarEventChoice[],
  renamed?: ReleaseRename,
): string[] {
  const notes: string[] = [];
  if (calendarNameWords(query).join(" ") !== calendarNameWords(choice.name).join(" ")) {
    notes.push(`Read "${query}" as ${calendarEventLabel({ event: choice.name, country: choice.country })}, ${choice.impact} impact.`
      + (renamed ? ` ${releaseRenameNote(renamed)}` : ""));
  }
  if (others.length > 0) {
    const shown = choiceList(others.slice(0, 4));
    const more = others.length > 4 ? ` and ${others.length - 4} more` : "";
    notes.push(`Also matching: ${shown.join(", ")}${more}. To follow one of them instead: alerts add ${quoted(others[0]!.name)} --country ${others[0]!.country}.`);
  }
  return notes;
}

/** Every kind `alerts add` takes, as a refusal of words none of them reads ends. */
const ADD_FORMS = ALERT_KINDS_TEXT;

/**
 * Why a name could not be looked up. A single word (alerts add AAPL) may be
 * a slip of another form as much as a release, so it also says what each
 * form takes.
 */
function calendarUnavailableMessage(query: string, country: CountryFilter | null, error: string): string {
  if (country || /\s/.test(query.trim())) return eventDateUnavailableMessage({ kind: "release", event: query, country: country ?? "" }, error);
  return `Unknown event "${query}": the economic calendar could not be loaded to look it up (${error}). ${ADD_FORMS}`;
}

/** The refusal of a name nothing in the calendar matches: the nearest names, and every form `alerts add` takes. */
function noReleaseMessage(
  query: string,
  country: CountryFilter | null,
  suggestions: readonly CalendarEventChoice[],
  renamed?: ReleaseRename,
): string {
  const near = suggestions.length > 0 ? ` Did you mean ${choiceList(suggestions).join(", ")}?` : "";
  // Words with a country are a release named; anything else may as well be a kind of alert mistyped.
  if (country) {
    return `No release in the economic calendar matches "${query}" in ${country.split(",").join(", ")}.`
      + `${renamed ? ` ${releaseRenameNote(renamed)}` : ""}${near} gloom econ --country <code> lists the calendar.`;
  }
  return `No kind of alert and no release in the economic calendar matches "${query}".`
    + `${renamed ? ` ${releaseRenameNote(renamed)}` : ""}${near} `
    + `${ADD_FORMS} Calendar releases go by name (${CALENDAR_EXAMPLES}); gloom econ --country <code> lists the calendar.`;
}

/** The refusal of a name listed in several countries, with the best of each. */
function severalCountriesMessage(query: string, choices: readonly CalendarEventChoice[]): string {
  const shown = choiceList(choices.slice(0, 6));
  const more = choices.length > 6 ? ` and ${choices.length - 6} more` : "";
  return `"${query}" is listed for several countries: ${shown.join(", ")}${more}. Name the country: alerts add ${quoted(query)} --country ${choices[0]!.country}.`;
}

/** Looks up the next date for a new event alert, or fails saying why there is none. */
async function requireEventDate(
  target: ScheduledEventTarget,
  sources: ScheduledEventSources,
  today: string,
  fail: (message: string) => never,
): Promise<string | null> {
  const lookup = (await lookupScheduledDates([target], sources, today)).get(scheduledTargetKey(target));
  if (!lookup || "error" in lookup) fail(eventDateUnavailableMessage(target, lookup?.error ?? "no answer"));
  if (!lookup.date && target.kind !== "earnings") fail(noUpcomingEventMessage(target));
  return lookup.date;
}

export const alertsCliCommand: CliCommandDef = {
  name: "alerts",
  aliases: ["alert"],
  description: "List, add, re-arm and remove price, valuation, daily technical and relative strength alerts, alerts before earnings and any economic calendar release (CPI, FOMC, NBS PMI), and every event alert ALRT offers: news, options flow, IV, 52-week range, unusual volume, filings, insiders, short interest, analysts, hiring, perpetuals, catalysts, Congress and 13F",
  help: {
    group: CLI_COMMAND_GROUPS.portfolios,
    // Every form `alerts add` takes, as the refusal of an unknown phrase names them and the CLI docs page lists them.
    usage: [
      "alerts list",
      ...ALERT_ADD_FORMS.map((form) => `alerts add ${form.usage}`),
      "alerts delete <id>",
      "alerts rearm <id>",
    ],
    options: [
      EXCHANGE_OPTION,
      { flags: "--days <n>", description: `Days before the event the alert goes off, 1 to ${MAX_LEAD_DAYS} (default 1); earnings and calendar event alerts` },
      { flags: "--country <code>", description: "The country of a calendar event, as econ --country takes it (CN, US, DE); a code before the name does the same (alerts add CN PMI)" },
      { flags: "--benchmark <symbol>", description: "The listing an RRG alert is measured against; SPY by default, as in RRG" },
      { flags: "--watchlist <name>", description: `A move alert on each listing of the watchlist, up to ${MAX_BULK_ALERTS} (alerts add --watchlist Book up 3%)` },
      { flags: "--session <regular|extended>", description: "Watch regular hours only, or regular and extended hours (default); price and move alerts" },
    ],
    examples: [
      "alerts",
      "alerts add AAPL above 400",
      "alerts add GBPUSD=X moves 0.5%",
      "alerts add HSBA.L BARC.L down 3%",
      "alerts add --watchlist Book up 3%",
      "alerts add VOD.L below 70p",
      "alerts add AAPL pe below 25",
      "alerts add AAPL ps above 12",
      'alerts add NVDA "rsi(14)" under 30',
      'alerts add SPY "ma(50)" crosses above "ma(200)"',
      'alerts add TSLA closes above "ma(200)"',
      "alerts add XLK/SPY above 0.25",
      "alerts add XLE rrg leading",
      "alerts add SMH rrg weakening --benchmark QQQ",
      "alerts add SAN:EPA below 70",
      "alerts add CRWV earnings --days 3",
      "alerts add CRWV earnings results",
      "alerts add CPI --days 1",
      "alerts add \"NBS PMI\"",
      "alerts add \"Industrial Profits\" --country CN --days 2",
      "alerts add AAPL news buyback",
      "alerts add NVDA flow 5m calls sweeps",
      "alerts add IBIT iv above 50",
      "alerts add SPY rr below -6",
      "alerts add XLE 52-week high",
      "alerts add NVDA unusual volume 3x",
      "alerts add AAPL filing 8-K",
      "alerts add TSLA insider sell",
      "alerts add GME short interest increase 20%",
      "alerts add AAPL analyst downgrade",
      "alerts add RIVN hiring slowing",
      "alerts add perps hyperliquid:default:BTC funding above 0.05%",
      "alerts add catalyst type clinical",
      "alerts add congress \"Nancy Pelosi\"",
      "alerts add 13f 1067983",
    ],
  },
  execute: async (rawArgs, ctx) => {
    const args = [...rawArgs];
    const daysFlag = rawArgs.some((arg) => arg === "--days" || arg.startsWith("--days="));
    const daysValue = takeOption(args, "--days");
    const days = daysFlag && daysValue === undefined ? null : daysValue;
    const exchangeOption = takeOption(args, "--exchange");
    const countryFlag = rawArgs.some((arg) => arg === "--country" || arg.startsWith("--country="));
    const countryValue = takeOption(args, "--country");
    const country = countryFlag && countryValue === undefined ? null : countryValue;
    const benchmarkFlag = rawArgs.some((arg) => arg === "--benchmark" || arg.startsWith("--benchmark="));
    const benchmarkValue = takeOption(args, "--benchmark");
    const benchmark = benchmarkFlag && benchmarkValue === undefined ? null : benchmarkValue;
    const watchlistFlag = rawArgs.some((arg) => arg === "--watchlist" || arg.startsWith("--watchlist="));
    const watchlistName = takeOption(args, "--watchlist");
    const sessionFlag = rawArgs.some((arg) => arg === "--session" || arg.startsWith("--session="));
    const sessionMode = takeOption(args, "--session")?.toLowerCase();
    if (sessionFlag && sessionMode !== "regular" && sessionMode !== "extended") ctx.fail("Use --session regular or --session extended (regular and extended hours).");
    const sessionRule = sessionMode === "regular" ? { regularHoursOnly: true as const } : {};
    if (watchlistFlag && !watchlistName?.trim()) ctx.fail("--watchlist takes a watchlist's name: alerts add --watchlist Book up 3%.");
    const action = args[0] ?? "list";
    if (watchlistFlag && action !== "add") ctx.fail("--watchlist is for alerts add: alerts add --watchlist Book up 3%.");
    const now = Date.now();
    const today = newYorkToday(new Date(now));
    const failWith = (error: unknown): never => ctx.fail(errorMessage(error));
    // A symbol whose company moved names the same add on its new symbol.
    const alertRetry = (symbol: string) => `gloom alerts add ${symbol} ${args.slice(2).join(" ")}${sessionMode ? ` --session ${sessionMode}` : ""}`;
    // The listing an alert follows, read as `quote` reads it and held to one that trades (`resolveAlertListing`).
    const requireAlertListing = (typed: string, market: ListingDeps, exchange: string | null | undefined = exchangeOption) =>
      resolveAlertListing(typed, exchange, market, { retry: alertRetry }).catch((error: unknown) => {
        if (error instanceof AlertListingRefusal) return ctx.fail(error.message, error.details);
        throw error;
      });

    const parseAdd = (): AlertAddRequest => {
      try {
        return parseAlertAddArgs(args.slice(1), days, exchangeOption, country, benchmark, watchlistFlag);
      } catch (error) {
        return failWith(error);
      }
    };
    const typedRequest = action === "add" ? parseAdd() : null;
    if (sessionFlag && typedRequest?.kind !== "price" && typedRequest?.kind !== "move") ctx.fail("--session is only for price and move alerts.");
    // A move's listings, each read as `quote` reads it, or a watchlist's as it keeps them, with what was dropped.
    let moves: { listings: MoveListing[]; repeats: number; leftOut: number; watchlist?: string } | null = null;
    if (typedRequest?.kind === "move") {
      const move = typedRequest;
      if (watchlistName && exchangeOption) ctx.fail("--exchange names a symbol's venue; a watchlist's listings keep their own.");
      moves = await withMarketData(ctx, async (opened) => {
        // Signed out, a list's quotes wait for room in the service's allowance rather than being refused.
        const market = { ...opened, dataProvider: await listAddLookups(opened.dataProvider) as typeof opened.dataProvider };
        if (watchlistName) {
          const list = await watchlistListings(market, watchlistName, ctx.fail);
          if (list.listings.length === 0) ctx.fail(`Watchlist "${list.name}" has no listings. Add some with gloom watchlist add ${list.name} <symbols>.`);
          const unique = uniqueInputs(list.listings);
          return { listings: await quoteSavedListings(market, unique.inputs), repeats: 0, leftOut: unique.leftOut, watchlist: list.name };
        }
        const unique = uniqueInputs(move.symbols.map((input) => ({ input })));
        // One symbol, however often it was typed (`ZZZQQQ zzzqqq`), fails the command with why, as a price alert's does;
        // of several, each that fails is named in the summary.
        if (unique.inputs.length === 1) {
          const input = unique.inputs[0]!.input;
          const quoted = await requireAlertListing(input, market);
          const exchange = quoted.listing.exchange || canonicalExchange(quoted.quote.listingExchangeName || quoted.quote.exchangeName);
          return { listings: [{ input, listing: { symbol: quoted.listing.key, ...exchange ? { exchange } : {} }, quote: quoted.quote, notes: quoted.notes }], repeats: unique.repeats, leftOut: 0 };
        }
        const listings = await quoteTypedSymbols(unique.inputs.map((entry) => entry.input), (symbol) => resolveAlertListing(symbol, exchangeOption, market, { retry: alertRetry }));
        return { listings, repeats: unique.repeats, leftOut: unique.leftOut };
      });
    }
    // XLK/SPY is first a listing written with a slash (BRK/B, EUR/USD); one that quotes nothing is the ratio of the two.
    // META:NASDAQ/GOOGL, with a venue before the slash, can only be the ratio.
    const pairListing = typedRequest?.kind === "price" && PAIR_SHAPE.test(typedRequest.symbol)
      ? namesTwoListings(typedRequest.symbol) ? null : await withMarketData(ctx, (market) => resolveAlertListing(typedRequest.symbol, exchangeOption, market, { retry: alertRetry })).catch((error: unknown) => {
        if (!(error instanceof AlertListingRefusal)) throw error;
        if (!notATickerSymbol(error.message)) return ctx.fail(error.message, error.details);
        return null;
      })
      : undefined;
    let request: AlertAddRequest | null = typedRequest;
    if (typedRequest?.kind === "price" && pairListing === null) {
      if (exchangeOption) ctx.fail("A ratio alert names each listing, such as alerts add XLK:NYSEARCA/SPY above 0.25, and takes no --exchange.");
      try {
        request = { kind: "metric", ...parseMetricAlert(`${typedRequest.symbol} ratio ${typedRequest.condition} ${typedRequest.price}`)! };
      } catch (error) {
        failWith(error);
      }
    }
    const research = request && isResearchRequest(request) ? request : null;
    const formRule = request?.kind === "rule" ? request : null;
    const listedSymbol = (request?.kind === "price" || request?.kind === "metric") ? request.symbol
      : research && research.kind !== "iv_spike" ? research.symbol : formRule?.symbol ?? null;
    // Gloom Cloud's research rules follow US listings; hiring and a catalyst's company may list anywhere.
    const usOnly = research ? research.kind === "news" ? "News alerting" : research.kind === "flow" ? "Options flow" : "Options data"
      : formRule?.listing === "us" ? RULE_US_DATA[formRule.event] ?? "This alert" : null;
    // A price alert is kept for the listing `quote` prints for the symbol, and for no symbol that quotes nothing;
    // a news, flow or IV rule on a symbol follows that listing too, and only in the US, where their data is.
    const priced = pairListing ? pairListing : listedSymbol
      ? await withMarketData(ctx, async (market) => {
        const quoted = await requireAlertListing(listedSymbol, market);
        // BTC-USD and ETH-USD have Deribit's options, which OPX and OVDV read: an IV level or risk reversal follows that fit.
        const coinOptions = research?.kind === "iv_level" && listedCoinOptions(quoted.listing.key) != null;
        if (usOnly && !coinOptions) {
          const venue = quoted.listing.exchange || canonicalExchange(quoted.quote.listingExchangeName || quoted.quote.exchangeName);
          const unavailable = research?.kind === "iv_level" ? ivLevelUnavailable(quoted.listing.key, venue, quoted.quote.instrumentType) : null;
          if (unavailable) ctx.fail(unavailable.message, unavailable.details);
          if (!isUsListingExchange(venue)) {
            const { message, details } = await usListingsOnlyMessage(usOnly, quoted.listing, market,
              (key) => `gloom alerts add ${key} ${args.slice(2).join(" ")}`);
            // A coin has no company whose news to follow: a keyword alert reads every story for it.
            ctx.fail(message, research?.kind === "news" && isRoundTheClockCoin(quoted.listing.symbol, venue)
              ? coinNewsHint(quoted.listing.symbol, quoted.quote.name, research.keyword) : details);
          }
        }
        return quoted;
      })
      : null;
    const priceListing = priced?.listing ?? null;
    // A bare coin ticker read as another listing (SOL, a stale company; BTC, the Grayscale trust) gets `quote`'s note
    // naming the coin's pair, before a metric alert names the venue it was read on.
    const coinNote = priced ? coinListingNotes(priced.listing, priced.quote)[0] ?? null : null;
    // GOLD is Gold.com, whose price is no gold future's: `quote` names GC=F beside it, and so does the alert.
    const futureNote = priced && listedSymbol && !exchangeOption && !coinNote
      ? commodityFutureNote(listedSymbol, priced.quote, request?.kind === "price" ? alertRetry : null) : null;
    // What the alert reads now, which it is saved with, so lists and ALRT show it before the app has run.
    let reading: Partial<AlertRule> = {};
    // A daily rule whose close could not be read yet: why, which the add says beside when it is first checked.
    let unread: string | null = null;
    // A ratio or RRG alert's benchmark, as its listing was read.
    const benchmarkNotes: string[] = [];
    if (request?.kind === "metric" && priced) {
      const exchange = canonicalExchange(priced.listing.exchange || priced.quote.listingExchangeName || priced.quote.exchangeName);
      const typedMetric = request.metric;
      if (isRelativeMetric(typedMetric)) {
        // The benchmark is held to a listing that quotes, as the symbol is.
        const reference = await withMarketData(ctx, (market) => requireAlertListing(benchmarkKey(typedMetric), market, null));
        const benchmarkExchange = canonicalExchange(reference.listing.exchange || reference.quote.listingExchangeName || reference.quote.exchangeName);
        if (reference.listing.symbol === priced.listing.symbol && benchmarkExchange === exchange) {
          ctx.fail(`${typedMetric.kind === "rrg" ? "An RRG alert" : "A ratio alert"} compares two listings; ${priced.listing.symbol} is on both sides.`);
        }
        request.metric = { ...typedMetric, benchmark: reference.listing.symbol, ...(benchmarkExchange ? { benchmarkExchange } : {}) };
        // Never save a rule its own list would refuse to read back.
        if (!validMetricRule({ ...request, targetPrice: request.price })) ctx.fail(`${reference.listing.key} cannot be a benchmark: relative strength alerts compare two US listings.`);
        benchmarkNotes.push(...reference.notes);
      }
      const preview = { ...createAlert(priced.listing.symbol, request.condition, request.price, exchange), metric: request.metric };
      // A listing without a published close calendar can never be checked; anything else is saved and checked as it can be.
      const unavailable = metricAvailabilityError(preview);
      if (unavailable) ctx.fail(unavailable);
      try {
        const value = await withMarketData(ctx, market => metricReadings(market.dataProvider, now)(preview));
        reading = metricReadingFields(value, now);
      } catch (error) {
        const message = errorMessage(error);
        // A valuation the inputs cannot give is refused; a daily close not yet final, or history not there yet, is read once it is.
        if (!isDailyMetric(request.metric)) ctx.fail(message);
        unread = message;
      }
      if (priced.quote.currency) reading.lastQuoteCurrency = priced.quote.currency;
      priced.listing.exchange = exchange;
    }
    // A London line's level is in the pence its quote shows: `70p`, or 70 where 70 in pounds is far off its price.
    let penceNote: string | null = null;
    if (request?.kind === "price" && request.currency && !priced) ctx.fail(alertCurrencyMismatch(request.currency, undefined, request.symbol)!);
    if (request?.kind === "price" && priced) {
      try {
        if (alertCurrencyMismatch(request.currency, priced.quote.currency, priced.listing.key)) {
          const typed = request;
          const { quote, listing } = priced;
          await withMarketData(ctx, (market) => assertAlertCurrency(typed, quote, listing.key, market.dataProvider));
        }
        const level = levelInQuoteUnit(request, priced.quote, priced.listing.key);
        request.price = level.price;
        penceNote = level.note;
      } catch (error) {
        failWith(error);
      }
    }
    if (request?.kind === "price" && priced && !isQuoteStaleForCurrentSession(priced.quote)) {
      // The price it is added at is its first reading and the baseline a crossing is measured from, as Add Alert keeps it.
      // For `--session regular` outside regular hours, store a verified regular close for display only without setting a crossing baseline.
      const accepted = acceptsAlertSession(sessionRule, priced.quote);
      const effectiveQuote = sessionRule.regularHoursOnly
        ? regularSessionAlertQuote(priced.quote)
        : (() => {
            const price = lastPrice(priced.quote);
            return price != null ? { ...priced.quote, price } : null;
          })();
      reading = effectiveQuote
        ? accepted
          ? quoteAlertFields(effectiveQuote, now)
          : displayOnlyQuoteAlertFields(effectiveQuote, now)
        : alertQuoteListingFields(priced.quote);
    } else if (request?.kind === "price" && priced && sessionRule.regularHoursOnly) {
      reading = alertQuoteListingFields(priced.quote);
    }
    if (request?.kind === "price" && request.thousandsDot && priced) {
      const question = thousandsDotMessage(request, priced.listing.key, lastPrice(priced.quote), exchangeOption);
      if (question) ctx.fail(question);
    }
    if (request?.kind === "price" && priced) {
      // A target ten times away is a slip or another instrument's price, such as bitcoin's on the BTC fund.
      const referencePrice = sessionRule.regularHoursOnly ? priced.quote.price : lastPrice(priced.quote);
      const far = farTargetMessage(priced.listing.key, request.price, referencePrice, coinNote ?? futureNote, isPenceQuotedLine(priced.quote));
      if (far) ctx.fail(far);
    }
    // What a typed listing was read as (7203:TSE as 7203:JPX, MXN as MXN:FWB2), said beside what was added.
    // A bare ticker that is also a series' name (DVOL, a fund, and Deribit's bitcoin volatility index) names what it was saved on.
    const seriesNote = priced && (request?.kind === "price" || request?.kind === "metric") && !exchangeOption && listedSymbol
      && !listedSymbol.includes(":") && !PAIR_SHAPE.test(listedSymbol)
      ? await withMarketData(ctx, (market) => sameNameSeriesNote(listedSymbol, priced, market.findCatalogSeriesNamed?.(listedSymbol), request))
      : null;
    const fxControlNote = priced
      ? (() => {
          const control = fxSymbolSpotRate(priced.quote.symbol || priced.listing.symbol, priced.listing.exchange || priced.quote.listingExchangeName || priced.quote.exchangeName);
          return control ? controlledSpotRateNote([control.currency]) : null;
        })()
      : null;
    let read = [...priced?.notes ?? [], ...coinNote ? [coinNote] : [], ...futureNote ? [futureNote] : [], ...seriesNote ? [seriesNote] : [], ...benchmarkNotes, ...penceNote ? [penceNote] : [], ...fxControlNote ? [fxControlNote] : []];
    let newEventRule: EventAlertRule | null = null;
    let newResearchRule: EventAlertRule | null = null;
    // A contract typed loosely is the one listed contract it names, read from the chain; one past its expiry is
    // kept as typed, for the rule to refuse it as expired.
    if (research?.kind === "iv_spike" && research.loose) {
      const { loose, contract: typedContract } = research;
      const resolved = await withMarketData(ctx, (market) => resolveLooseOptionContract(typedContract, loose, (expiration) => {
        if (!market.dataProvider.getOptionsChain) throw new Error(`Option chains cannot be read here to find ${typedContract}.`);
        return market.dataProvider.getOptionsChain(loose.root, "", expiration);
      }, now)).catch(failWith);
      research.contract = resolved.contract;
      if (resolved.readAs) read = [...read, resolved.readAs];
    }
    if (research) {
      const typed = priceListing?.exchange ? canonicalExchange(priceListing.exchange) : "";
      const { kind, values } = researchFormValues(
        research.kind === "iv_spike" ? research : { ...research, symbol: priceListing?.symbol ?? null } as ResearchAddRequest,
        RESEARCH_EXCHANGES.has(typed) ? typed : "US",
      );
      try {
        newResearchRule = createResearchAlert(kind, values);
      } catch (error) {
        ctx.fail(errorMessage(error));
      }
    }
    if (formRule?.thirteenFFilerOf && priceListing) {
      // The fund the company files its 13F as: the CIK its SEC filings are listed under.
      const filer = await withMarketData(ctx, (market) => market.dataProvider.getSecFilings?.(priceListing.symbol, 1, priceListing.exchange))
        .then((filings) => filings?.[0] ?? null, (error: unknown) => ctx.fail(`${priceListing.key}'s SEC filer could not be read for its 13F alert: ${errorMessage(error)}`));
      if (!filer?.cik) ctx.fail(`${priceListing.key} has no SEC filer to follow 13F filings for. A 13F alert follows a fund by its CIK: gloom alerts add 13f 1067983.`);
      const cik = filer!.cik.replace(/^0+/, "");
      Object.assign(formRule, { symbol: null, values: { value: cik } });
      read = [...read, `A 13F alert follows ${priceListing.key}'s filer, ${filer!.companyName || "its company"} (CIK ${cik}), as gloom alerts add 13f ${cik} does.`];
    }
    if (formRule) {
      try {
        newResearchRule = createFormRule(formRule, formRule.thirteenFFilerOf ? null : priceListing);
      } catch (error) {
        ctx.fail(errorMessage(error));
      }
    }
    // A release named from the calendar, with what the words were read as and what else they name.
    let newRelease: CalendarEventChoice | null = null;
    // CPI and FOMC, typed so or named by one of their calendar rows (CPI y/y, Fed Interest Rate Decision).
    let macro: { event: MacroAlertEvent; leadDays: number } | null = request?.kind === "macro" ? request : null;
    let calendar: readonly EconEvent[] | null = null;
    if (request?.kind === "release") {
      const events = await loadAlertCalendar(now).catch((error: unknown) =>
        ctx.fail(calendarUnavailableMessage(request.query, request.country, errorMessage(error))));
      calendar = events;
      const match = matchCalendarEvent(request.query, request.country, events, now);
      if (match.kind !== "match") {
        return ctx.fail(match.kind === "none"
          ? noReleaseMessage(request.query, request.country, match.suggestions, match.renamed)
          : severalCountriesMessage(request.query, match.choices));
      }
      const { choice, others } = match;
      const macroEvent = macroEventNamed(choice);
      if (macroEvent) {
        macro = { event: macroEvent, leadDays: request.leadDays };
        read = [`Read "${request.query}" as the ${MACRO_EVENT_NAMES[macroEvent]} alert, which follows ${calendarEventLabel({ event: choice.name, country: choice.country })}.`];
      } else {
        newRelease = choice;
        read = releaseReadNotes(request.query, choice, others, match.renamed);
        const target: ScheduledEventTarget = { kind: "release", event: choice.name, country: choice.country, ...(choice.publisher ? { publisher: choice.publisher } : {}) };
        try {
          newEventRule = createScheduledAlert(target, request.leadDays, choice.next ? dateKey(choice.next.date) : null);
          // Its print time, which the Events tab and `fn ALRT` show beside the day.
          const at = choice.next ? releaseInstant(choice.next) : null;
          if (at != null) newEventRule.eventTime = new Date(at).toISOString().replace(/\.000Z$/, "Z");
        } catch (error) {
          ctx.fail(errorMessage(error));
        }
      }
    }
    // When CPI or FOMC came out earlier today: its figures are not sent to an alert set after them.
    let macroOutAt: number | null = null;
    const earnings = request?.kind === "earnings" ? request : null;
    if (macro || earnings) {
      const target: ScheduledEventTarget = macro
        ? { kind: "macro", event: macro.event }
        : await requireListingArg(earnings!.symbol, exchangeOption, ctx)
          .then(async (listing) => {
            read = listingReadNotes(listing);
            if (listing.exchange) return { kind: "earnings" as const, symbol: listing.symbol, exchange: listing.exchange };
            // A bare symbol is the listing `quote` reads it as: D05 and "Singtel" are on SGX, which earnings alerts do not follow.
            const abroad = await withMarketData(ctx, (market) => earningsListingVenue(earnings!.symbol, market, { retry: alertRetry })
              .catch((error: unknown) => error instanceof AlertListingRefusal ? ctx.fail(error.message, error.details) : Promise.reject(error)));
            read.push(...abroad.notes);
            return abroad.exchange
              ? { kind: "earnings" as const, symbol: abroad.symbol, exchange: abroad.exchange }
              : { kind: "earnings" as const, symbol: listing.symbol, exchange: listing.exchange };
          });
      const lead = earnings?.results ? "results" as const : (macro ?? earnings!).leadDays;
      // A listing the rule cannot follow fails before any request.
      try {
        createScheduledAlert(target, lead, null);
      } catch (error) {
        ctx.fail(errorMessage(error));
      }
      const eventDate = target.kind === "earnings"
        ? await withMarketData(ctx, (market) => requireEventDate(target, scheduledEventSources(market.dataProvider), today, (message) => ctx.fail(message)))
        : await requireEventDate(target, scheduledEventSources(null), today, (message) => ctx.fail(message));
      newEventRule = createScheduledAlert(target, lead, eventDate);
      if (target.kind === "macro" && eventDate === today) {
        const events = calendar ?? await loadAlertCalendar(now).catch(() => {
          // Intentional ignore: without the calendar the alert is added as before, only without saying today's release is out.
          return null;
        });
        const row = events ? releaseRowOn(target, eventDate, events) : null;
        const at = row ? releaseInstant(row) : null;
        if (at != null && at <= now) macroOutAt = at;
      }
    }

    if (action === "list") {
      // An IV level's last reading is this device's, beside the rules, as are a move rule's and whether it went off this session.
      const { alerts, alertsError, events, checks, session } = await withConfigData(ctx, (config) => {
        const stores = readAlertStores(config.config);
        return {
          ...stores,
          alerts: withMoveChecks(stores.alerts, savedMoveChecks(config)),
          checks: readIvLevelChecks(config.persistence?.pluginState?.get(ALERTS_PLUGIN_ID, resumeStateKey(IV_LEVEL_CHECKS_KEY))?.value),
          session: savedSession(config),
        };
      });
      // Earnings dates come through market data; CPI, FOMC and calendar dates do not need it.
      const lookup = (targets: ScheduledEventTarget[]) => targets.some((target) => target.kind === "earnings")
        ? withMarketData(ctx, (market) => lookupScheduledDates(targets, scheduledEventSources(market.dataProvider), today, now))
        : lookupScheduledDates(targets, scheduledEventSources(null), today, now);
      const [{ dates, warnings }, cloud] = await Promise.all([listEventDates(events.rules, now, lookup), cloudRuleStates(events.rules, session)]);
      const rows = [
        ...alerts.map(priceRow),
        ...events.rules.map((rule) => eventRow(rule, now, dates.has(rule.id) ? dates.get(rule.id) : rule.eventDate, checks[rule.id], cloud, !!session,
          checksProRules(!!session, apiClient.getCurrentUser()))),
      ];
      const waiting = rows.filter((row) => row.status === NEEDS_SIGN_IN).length;
      // The Pro note `alerts add` prints, once for the list: options flow and IV spikes are checked only with Pro.
      const proRules = events.rules.filter(checkedOnlyWithPro);
      const fxControlNotes = [...new Set(alerts.flatMap((alert) => {
        const control = fxSymbolSpotRate(alert.symbol, alert.exchange || alert.lastQuoteExchange);
        const note = control ? controlledSpotRateNote([control.currency]) : null;
        return note ? [note] : [];
      }))];
      const allWarnings = [...(alertsError ? [alertsError] : []), ...(events.error ? [events.error] : []), ...warnings, ...cloud.warning ? [cloud.warning] : [],
        ...fxControlNotes,
        ...waiting ? [needsSignInNote(waiting)] : [],
        ...proRules.length ? [needsProNote(proRules, rows.filter((row) => row.status === NEEDS_PRO).length)] : []];
      ctx.printResult({ data: rows, ...(allWarnings.length ? { warnings: allWarnings } : {}) }, {
        rows: (data) => data.map(textRow),
        csvTrailingColumns: AUDIT_COLUMNS,
        textColumns: [
          { key: "id", header: "ID", shrink: false },
          { key: "kind", header: "Kind" },
          // A price or technical alert names the listing it is checked on, in its currency.
          { key: "target", header: "Target", format: (value, row) => row.currency ? listingWithCurrency(String(row.listing), String(row.currency)) : String(value ?? "") },
          { key: "trigger", header: "Trigger" },
          { key: "eventDate", header: "Event Date" },
          { key: "status", header: "Status" },
          { key: "lastReading", header: "Last Reading" },
          { key: "lastReadingFeed", header: "Feed", optional: true },
          // ISO 8601 in UTC, as CSV writes it.
          { key: "createdAt", header: "Created", format: (value) => String(value ?? "") },
          { key: "triggeredAt", header: "Triggered", optional: true, format: (value) => String(value ?? "") },
          { key: "session", header: "Session", optional: true },
          { key: "comparatorReading", header: "Against", optional: true },
          { key: "benchmarkListing", header: "Benchmark", optional: true },
        ],
        empty: "No alerts. Add one with gloom alerts add AAPL above 400, alerts add CRWV earnings --days 3, alerts add CPI --days 1, or alerts add CN PMI.",
      });
      return;
    }

    await withConfigData(ctx, async (config) => {
      const stores = readAlertStores(config.config);
      const { pluginState, alertsError, levelErrors, events } = stores;
      // Move rules as this device reads them; saving writes the rules alone (`writeLevelAlertStores`).
      const alerts = withMoveChecks(stores.alerts, savedMoveChecks(config));
      // A move rule's readings are this device's, kept beside its alert log; a dry run keeps nothing.
      const keepMoveChecks = (update: (checks: Record<string, MoveCheck>) => Record<string, MoveCheck>) => {
        const state = config.persistence?.pluginState;
        if (ctx.cliOptions.dryRun || !state) return;
        try {
          state.set(ALERTS_PLUGIN_ID, resumeStateKey(MOVE_CHECKS_KEY), update(savedMoveChecks(config)));
        } catch (error) {
          logFailure("alerts.cli", "Keep move alert readings failed")(error);
        }
      };
      const save = async (next: { alerts?: AlertRule[]; events?: EventAlertRule[] }) => {
        if (next.alerts) for (const [key, value] of Object.entries(writeLevelAlertStores(next.alerts))) {
          if (levelErrors[key] && value !== "[]") ctx.fail(levelErrors[key]!);
        }
        const nextConfig = {
          ...config.config,
          pluginConfig: {
            ...config.config.pluginConfig,
            [ALERTS_PLUGIN_ID]: {
              ...pluginState,
              ...(next.alerts ? Object.fromEntries(Object.entries(writeLevelAlertStores(next.alerts)).filter(([key]) => !levelErrors[key])) : {}),
              // Each list keeps what it holds of kinds this version does not know; IV levels go in their own.
              ...(next.events ? writeEventAlertStores(events.lists, next.events) : {}),
            },
          },
        };
        if (!ctx.cliOptions.dryRun) await saveConfig(nextConfig);
      };
      // Saved event alerts that do not read are never written over.
      const requireEvents = () => {
        if (events.error) ctx.fail(events.error);
        return events.rules;
      };
      // Each rule created, re-armed or deleted here goes in this device's alert log, beside the alerts that fired.
      const record = (action: AlertLogAction, rule: AlertRule | EventAlertRule | Parameters<typeof alertChangeEntry>[1]) => {
        const state = config.persistence?.pluginState;
        if (ctx.cliOptions.dryRun || !state) return;
        const token = savedSession(config);
        let logKey: string | null = firedLogStateKey(null);
        if (token) {
          logKey = null;
          for (const key of ["resume:session", "session"] as const) {
            const saved = state.get<{ sessionToken?: unknown; user?: { id?: unknown } | null }>("gloomberb-cloud", key, 1)?.value;
            if (saved && saved.sessionToken === token && typeof saved.user?.id === "string" && saved.user.id) {
              logKey = firedLogStateKey(saved.user.id);
              break;
            }
          }
        }
        try {
          appendAlertLog({
            get: (key) => state.get(ALERTS_PLUGIN_ID, resumeStateKey(key))?.value,
            set: (key, value) => state.set(ALERTS_PLUGIN_ID, resumeStateKey(key), value),
          }, [alertChangeEntry(action, "ruleId" in rule ? rule : alertLogRule(rule), Date.now())], logKey);
        } catch (error) {
          logFailure("alerts.cli", "Record alert change failed")(error);
        }
      };

      if (request?.kind === "move" && moves) {
        const plan = planMoveAlerts({ ...request, ...sessionRule }, moves.listings, alerts, now);
        const single = moves.listings.length === 1 && !moves.watchlist;
        const rule = moveRuleWords({ condition: request.condition, targetPrice: request.percent });
        if (single && plan.existing[0]) {
          const existing = plan.existing[0].alert;
          const rearm = existing.status === "triggered" ? "; it went off this session and arms again in the next" : "";
          ctx.fail(`${formatAlertDescription(existing)} already exists as alert ${existing.id}${rearm}. Nothing was added.`);
        }
        // One symbol that made no alert fails with why, never prints an alert it did not make.
        if (single && plan.added.length === 0) ctx.fail(plan.failed[0]?.error ?? "No move alert was added.");
        if (plan.added.length === 0 && !single) {
          ctx.fail(`No move alert was added: ${[plan.existing.length ? `${plan.existing.length} already set` : "", plan.failed.length ? `${plan.failed.length} not quoted` : ""].filter(Boolean).join(", ")}.`,
            moveSummaryLines(plan, moves).join("\n") || undefined);
        }
        await save({ alerts: [...alerts, ...plan.added] });
        // The reading each was added on is its first, on this device, until the app's next check.
        keepMoveChecks((checks) => ({ ...checks, ...moveChecksOf(plan.added) }));
        // One entry for the add, however many alerts it made: "109 move alerts up 3.00% on Book's listings: 1605:JPX, … and 106 more".
        if (plan.added.length === 1) record("created", plan.added[0]!);
        else if (plan.added.length > 1) record("created", bulkMoveLogRule(plan.added, moves.watchlist));
        const moveFxNotes = [...new Set(plan.added.flatMap((alert) => {
          const control = fxSymbolSpotRate(alert.symbol, alert.exchange || alert.lastQuoteExchange);
          const note = control ? controlledSpotRateNote([control.currency]) : null;
          return note ? [note] : [];
        }))];
        const notes = [...request.readAs ? [request.readAs] : [], ...moves.listings.flatMap((entry) => entry.notes ?? []), ...moveFxNotes];
        if (single) {
          const alert = plan.added[0]!;
          const nowText = moveNowText(alert, now);
          ctx.printResult({ data: { changed: !ctx.cliOptions.dryRun, dryRun: ctx.cliOptions.dryRun, alert }, ...(notes.length ? { warnings: notes } : {}) }, {
            text: (data) => `Added alert ${data.alert.id}: ${formatAlertDescription(data.alert)} (${MOVE_REARM}).${nowText ? ` ${capitalize(nowText)}.` : alert.regularHoursOnly ? " Waiting for a regular-hours quote." : ""}${dryRunNote(data.dryRun)}\n${MOVE_DELIVERY}`,
          });
          return;
        }
        const source = moves.watchlist ? `on ${moves.watchlist}'s listings` : "";
        ctx.printResult({
          data: { changed: !ctx.cliOptions.dryRun, dryRun: ctx.cliOptions.dryRun, added: plan.added,
            existing: plan.existing.map((entry) => ({ input: entry.input, id: entry.alert.id })), failed: plan.failed,
            repeats: moves.repeats, leftOut: moves.leftOut },
          ...(notes.length ? { warnings: notes } : {}),
        }, {
          text: (data) => [
            `Added ${data.added.length} move ${data.added.length === 1 ? "alert" : "alerts"}${source ? ` ${source}` : ""}: ${rule} from the previous close (${MOVE_REARM}).${dryRunNote(data.dryRun)}`,
            ...data.added.length ? [`  ${MOVE_DELIVERY}`] : [],
            ...data.added.length ? [`  By venue: ${venueCounts(data.added)}.`] : [],
            ...moveSummaryLines(plan, moves),
          ].join("\n"),
        });
        return;
      }
      if (request?.kind === "price" || request?.kind === "metric") {
        const { condition } = request;
        const symbol = requireArg(priceListing?.key, ADD_USAGE, ctx);
        const alert: AlertRule = { ...createAlert(symbol, condition, request.price, priceListing?.exchange), ...sessionRule, ...(request.kind === "metric" ? { metric: request.metric } : {}),
          // A London line's level is shown in pence from the first, before any check has read its quote.
          ...request.kind === "price" && priced ? {
            lastQuoteCurrency: priced.quote.currency || undefined, lastQuotePence: isPenceQuotedLine(priced.quote) || undefined,
          } : {}, ...reading };
        // The same rule on the same listing is one alert: a second add names it and adds nothing.
        const existing = alerts.find((entry) => sameLevelRule(entry, alert));
        if (existing) {
          const rearm = existing.status === "triggered" ? `; it went off, so re-arm it with gloom alerts rearm ${existing.id}` : "";
          ctx.fail(`${alertLogRule(alert).rule} already exists as alert ${existing.id}${rearm}. Nothing was added.`);
        }
        await save({ alerts: [...alerts, alert] });
        record("created", alert);
        // A daily rule is first judged on the first close after it was set, once that close has settled.
        // An RRG quadrant, on the last session of that week.
        const weekly = alert.metric?.kind === "rrg";
        const daily = !!alert.metric && isDailyMetric(alert.metric);
        const firstCheck = daily ? firstDailyCheck(alert.exchange, now, weekly) : null;
        const checkedPrice = alertDisplayPrice(alert);
        // An above or below rule that already holds goes off at its first check, not on the next cross: said with the reading.
        const alreadyMet = alert.metric
          ? levelAlreadyMet(alert.condition, alert.lastCheckedPrice, alert.lastCheckedTarget)
          : levelAlreadyMet(alert.condition, checkedPrice, alert.targetPrice);
        const regularClosed = !!alert.regularHoursOnly && !!priced && !acceptsAlertSession(sessionRule, priced.quote);
        const level = alert.metric?.kind === "close_ma" ? "it" : alert.metric ? String(alert.targetPrice) : alertPriceText(alert, alert.targetPrice);
        const met = alreadyMet ? `, already ${alert.condition} ${level}${daily ? "" : regularClosed ? ", so it goes off at the next regular session" : ", so it goes off at the next check"}` : "";
        const goesOffThen = daily && alreadyMet ? ` It goes off then if it is still ${alert.condition}.` : "";
        const notes = [
          alert.metric ? unread ? `Not read yet: ${unread.replace(/\.$/, "")}.` : `${metricReadingNote(alert)}${met}.`
            : checkedPrice != null ? `Last price ${alertPriceWithCurrency(alert, checkedPrice)}${readingSessionWords(alert)} · ${alertQuoteTime(alert.lastQuoteUpdatedAt)}${met}.` : alert.regularHoursOnly ? "Waiting for a regular-hours quote." : null,
          firstCheck ? `First checked on the ${firstCheck.day} ${weekly ? "weekly close" : "close"}, from ${formatReaderClockLabel(firstCheck.at)}.${goesOffThen}`
            : goesOffThen ? `It goes off on the first close it is checked on if it is still ${alert.condition}.` : null,
        ].filter(Boolean).join(" ");
        ctx.printResult({ data: { changed: !ctx.cliOptions.dryRun, dryRun: ctx.cliOptions.dryRun, alert,
          ...alreadyMet ? { alreadyMet } : {},
          ...firstCheck ? { firstCheck: { close: firstCheck.day, at: isoUtc(firstCheck.at) } } : {},
          ...unread ? { unread } : {} }, ...(read.length > 0 ? { warnings: read } : {}) }, {
          // The delivery, as docs/usage.md states it, before any full stop, which after the price would read as part of it (below 81.).
          // The listing with its venue, the level at its precision and in its unit: `VOD:LSE below 70.00p`, `GBPUSD=X below 1.33750`.
          text: (data) => `Added alert ${data.alert.id}: ${data.alert.metric ? metricDescription(data.alert)
            : `${alertListing(data.alert)} ${condition} ${alertPriceWithCurrency(data.alert, data.alert.targetPrice)}${priced && isSharePriceQuote(priced.quote) ? " per share" : ""}`} (${PRICE_DELIVERY}).${notes ? ` ${notes}` : ""}${dryRunNote(data.dryRun)}`,
        });
        return;
      }
      if (newResearchRule) {
        const rule = newResearchRule;
        const rules = requireEvents();
        const existing = rules.find((entry) => entry.kind === rule.kind && entry.target === rule.target && entry.value.toLowerCase() === rule.value.toLowerCase());
        if (existing) ctx.fail(`This alert already exists (ID ${existing.id}). Nothing was added.`);
        if (rules.length >= MAX_EVENT_ALERTS) ctx.fail(`Keep at most ${MAX_EVENT_ALERTS} event alerts. Delete one with gloom alerts delete <id>.`);
        await save({ events: [...rules, rule] });
        record("created", rule);
        const delivery = research ? researchDelivery(research.kind) : ruleDelivery(formRule!.event);
        // Saved signed out, it waits on a sign-in, and `alerts list` and ALRT say so until there is one.
        // Options flow and an IV spike wait on Pro, which a free sign-in does not bring.
        const session = savedSession(config);
        const needsPro = checkedOnlyWithPro(rule) && !checksProRules(!!session, apiClient.getCurrentUser());
        const needsSignIn = !needsPro && checkedWhenSignedIn(rule) && !session;
        const signIn = needsPro ? savedWithoutProNote(rule) : needsSignIn
          ? " It needs sign-in: nothing checks it while you are signed out. Open the app (gloom) and log in or sign up free from the command bar (Ctrl+P, Log In or Sign Up)."
          : "";
        ctx.printResult({ data: { changed: !ctx.cliOptions.dryRun, dryRun: ctx.cliOptions.dryRun, alert: rule,
          ...needsPro ? { status: NEEDS_PRO } : needsSignIn ? { status: NEEDS_SIGN_IN } : {} },
          ...(read.length > 0 ? { warnings: read } : {}) }, {
          text: (data) => `Added alert ${data.alert.id}: ${alertKindLabel(rule.kind)} ${eventAlertTarget(rule)} (${delivery}).${signIn}${dryRunNote(data.dryRun)}`
            + (rule.kind === "iv_level" && priceListing?.symbol === "FXY" ? `\n${FXY_IV_NOTE}` : ""),
        });
        return;
      }
      if (newEventRule) {
        const rule = newEventRule;
        const rules = requireEvents();
        const scheduled = readScheduledRule(rule)!;
        const name = scheduledEventName(scheduled.target);
        const existing = rules.find((entry) => entry.kind === rule.kind && entry.value.toLowerCase() === rule.value.toLowerCase());
        if (existing) ctx.fail(scheduled.trigger === "results"
          ? `An alert for ${name} results already exists (ID ${existing.id}). Nothing was added.`
          : `An alert ${plural(scheduled.leadDays, "day")} before ${name} already exists (ID ${existing.id}). Nothing was added.`);
        if (rules.length >= MAX_EVENT_ALERTS) ctx.fail(`Keep at most ${MAX_EVENT_ALERTS} event alerts. Delete one with gloom alerts delete <id>.`);
        await save({ events: [...rules, rule] });
        record("created", rule);
        const eventDate = rule.eventDate ?? null;
        const due = !!eventDate && scheduledPhase(eventDate, scheduled.leadDays, undefined, scheduledToday(scheduled.target, now)) === "due";
        const release = followsRelease(scheduled.target);
        // A release that prints no figures (a plenum, a speech) alerts only before it.
        const prints = release && (!newRelease?.next || expectsFigures(newRelease.next));
        const delivery = release ? ", only while it is running" : " while it is running, or on your phone with Cloud sync";
        const when = !eventDate ? null : newRelease?.next ? releaseWhen(newRelease.next) : `on ${eventDate}`;
        const reminder = !eventDate
          ? scheduled.target.kind === "earnings" ? "waiting for the next earnings date to be published" : "the app alerts once the calendar lists its next date, about two weeks ahead"
          : macroOutAt != null ? `it came out today at ${formatReaderClockLabel(macroOutAt)}, so the app alerts before the next one`
          : due ? "already reached, so the app alerts at its next check" : `the app alerts on ${leadStartDate(eventDate, scheduled.leadDays)}`;
        ctx.printResult({ data: { changed: !ctx.cliOptions.dryRun, dryRun: ctx.cliOptions.dryRun, alert: rule,
          ...newRelease ? { release: releaseData(newRelease) } : {} }, ...(read.length > 0 ? { warnings: read } : {}) }, {
          // Delivery, as docs/usage.md states it: CPI, FOMC and calendar releases notify in the running app only; earnings also reach the phone,
          // which Gloom Cloud alerts with the same results once the actual EPS is stored for a results alert.
          text: (data) => scheduled.trigger === "results"
            ? `Added alert ${data.alert.id}: ${name}${eventDate ? ` on ${eventDate}` : ""}, when results are out (the app alerts once the actual EPS is in while it is running, and with Cloud sync your phone gets the same alert).${eventDate ? "" : " Waiting for the next earnings date to be published."}${dryRunNote(data.dryRun)}`
            : `Added alert ${data.alert.id}: ${name}${when ? ` ${when}` : ""}, ${plural(scheduled.leadDays, "day")} before${prints ? " and when it prints" : ""} (${reminder}${
              prints ? ", and with the actual, forecast and prior once out" : ""}${delivery}).${dryRunNote(data.dryRun)}`,
        });
        return;
      }
      // `remove`, as the command's own description says it does, and `rm` delete as `delete` does.
      if (action === "delete" || action === "remove" || action === "rm") {
        const id = requireArg(args[1], "Usage: gloom alerts delete <id>", ctx);
        const level = alerts.find((alert) => alert.id === id) ?? null;
        const rule = level ? null : events.rules.find((entry) => entry.id === id) ?? null;
        if (!level && !rule && alertsError) ctx.fail(alertsError);
        if (level) await save({ alerts: alerts.filter((alert) => alert.id !== id) });
        if (rule) await save({ events: requireEvents().filter((entry) => entry.id !== id) });
        const gone = level ?? rule;
        if (gone) record("deleted", gone);
        const changed = !!gone;
        ctx.printResult({ data: { changed: !ctx.cliOptions.dryRun && changed, dryRun: ctx.cliOptions.dryRun, id } }, {
          text: (data) => changed
            ? `Deleted alert ${id}.${dryRunNote(data.dryRun)}`
            : cliStyles.muted(`No alert with ID ${id}.`),
        });
        return;
      }
      if (action === "rearm") {
        const id = requireArg(args[1], "Usage: gloom alerts rearm <id>", ctx);
        const level = alerts.find((alert) => alert.id === id) ?? null;
        const rule = level ? null : events.rules.find((entry) => entry.id === id) ?? null;
        if (!level && !rule && alertsError) ctx.fail(alertsError);
        // An alert still waiting to go off has nothing to re-arm, and is left as it is.
        const active = level ? level.status === "active" : rule ? eventRuleArmed(rule, now) : false;
        // A move rule that went off this session is armed again on this device, where it went off: its reading goes, the rule stays.
        if (level?.move && !active) keepMoveChecks((checks) => Object.fromEntries(Object.entries(checks).filter(([key]) => key !== id)));
        else if (level && !active) await save({ alerts: alerts.map((alert) => alert.id === id ? rearmAlert(alert) : alert) });
        if (rule && !active) {
          // A scheduled alert alerts again for its coming event; any other event alert resumes.
          const next = readScheduledRule(rule) ? rearmScheduledAlert(rule)
            : rule.kind === "iv_level" && rule.triggeredAt ? rearmIvLevelAlert(rule)
            : rule.status === "paused" ? toggleEventAlert(rule) : rule;
          await save({ events: requireEvents().map((entry) => entry.id === id ? next : entry) });
        }
        const found = level ?? rule;
        if (found && !active) record("rearmed", found);
        ctx.printResult({ data: { changed: !ctx.cliOptions.dryRun && !!found && !active, dryRun: ctx.cliOptions.dryRun, id, ...active ? { active: true } : {} } }, {
          text: (data) => !found ? cliStyles.muted(`No alert with ID ${id}.`)
            : active ? cliStyles.muted(`Alert ${id} is already active; nothing to re-arm.`)
            : `Re-armed alert ${id}.${dryRunNote(data.dryRun)}`,
        });
        return;
      }
      ctx.fail("Usage: gloom alerts list|add|delete|rearm");
    });
  },
};
