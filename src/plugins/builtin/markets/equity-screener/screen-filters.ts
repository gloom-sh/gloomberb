import { tf } from "../../../../i18n";
import { screenText } from "./labels";
import {
  ATTENTION_FIELDS,
  BUYBACK_FIELDS,
  DIVIDEND_FIELDS,
  GRADE_FIELDS,
  HIRING_APP_FIELDS,
  KPI_FIELDS,
  MEMBERSHIP_FIELDS,
  OPTION_VOLATILITY_FIELDS,
  OWNERSHIP_FIELDS,
  QUALITY_FIELDS,
  RESEARCH_FIELDS,
  SCORE_FIELDS,
  SOCIAL_FIELDS,
  TECHNICAL_FIELDS,
  TRAILING_YIELD_FIELDS,
  VOLATILITY_FIELDS,
  type NumericField,
  type ScreenCriterion,
  type ScreenDefinition,
  type ScreenFieldDefinition,
  type ScreenOperator,
} from "../../../../api-client/equity-screener";
import type { MultiSelectOption } from "../../../../components/ui/multi-select";
import type { SelectButtonOption } from "../../../../components/ui/select-button";
import {
  canonicalExchange,
  exchangeName,
  isKnownExchangeCode,
  typedExchangeVenue,
} from "../../../../utils/exchanges";
import { SCREEN_INDUSTRIES, SCREEN_SECTORS } from "./categories";
import { DEFAULT_SCREEN, firstScreenSortDirection, isValuationMultiple, SCREEN_FIELD_KEYWORDS } from "./model";

/** Primary trading currency by canonical exchange code for smart currency alignment. */
const EXCHANGE_HOME_CURRENCY: Readonly<Record<string, string>> = {
  NASDAQ: "USD",
  NYSE: "USD",
  AMEX: "USD",
  BATS: "USD",
  TXSE: "USD",
  TSX: "CAD",
  TSXV: "CAD",
  B3: "BRL",
  BMV: "MXN",
  BVL: "PEN",
  HKEX: "HKD",
  JPX: "JPY",
  SSE: "CNY",
  SZSE: "CNY",
  BJSE: "CNY",
  SGX: "SGD",
  KRX: "KRW",
  KOSDAQ: "KRW",
  TWSE: "TWD",
  TPEX: "TWD",
  HOSE: "VND",
  HNX: "VND",
  UPCOM: "VND",
  JAKARTA: "IDR",
  SET: "THB",
  BURSAMY: "MYR",
  NSE: "INR",
  BSE: "INR",
  ASX: "AUD",
  NZX: "NZD",
  XPHS: "PHP",
  MSE: "MNT",
  UZSE: "UZS",
  COLOMBO: "LKR",
  KASE: "KZT",
  LSE: "GBP",
  XETRA: "EUR",
  EPA: "EUR",
  AMS: "EUR",
  BRU: "EUR",
  LIS: "EUR",
  BIT: "EUR",
  MCE: "EUR",
  HEL: "EUR",
  ISE: "EUR",
  VIE: "EUR",
  SWX: "CHF",
  SFB: "SEK",
  CPH: "DKK",
  OSL: "NOK",
  WSE: "PLN",
  TADAWUL: "SAR",
  BIST: "TRY",
  TASE: "ILS",
  NGX: "NGN",
};

type ExchangeRegion = "Americas" | "Asia-Pacific" | "Europe" | "Middle East & Africa";

const REGION_ORDER: readonly ExchangeRegion[] = [
  "Asia-Pacific",
  "Americas",
  "Europe",
  "Middle East & Africa",
];

const EXCHANGE_REGION: Readonly<Record<string, ExchangeRegion>> = {
  HKEX: "Asia-Pacific",
  JPX: "Asia-Pacific",
  SSE: "Asia-Pacific",
  SZSE: "Asia-Pacific",
  BJSE: "Asia-Pacific",
  SGX: "Asia-Pacific",
  KRX: "Asia-Pacific",
  KOSDAQ: "Asia-Pacific",
  TWSE: "Asia-Pacific",
  TPEX: "Asia-Pacific",
  HOSE: "Asia-Pacific",
  HNX: "Asia-Pacific",
  UPCOM: "Asia-Pacific",
  JAKARTA: "Asia-Pacific",
  SET: "Asia-Pacific",
  BURSAMY: "Asia-Pacific",
  NSE: "Asia-Pacific",
  BSE: "Asia-Pacific",
  ASX: "Asia-Pacific",
  NZX: "Asia-Pacific",
  XPHS: "Asia-Pacific",
  MSE: "Asia-Pacific",
  UZSE: "Asia-Pacific",
  COLOMBO: "Asia-Pacific",
  KASE: "Asia-Pacific",
  NASDAQ: "Americas",
  NYSE: "Americas",
  AMEX: "Americas",
  BATS: "Americas",
  TXSE: "Americas",
  TSX: "Americas",
  TSXV: "Americas",
  B3: "Americas",
  BMV: "Americas",
  BVL: "Americas",
  LSE: "Europe",
  XETRA: "Europe",
  EPA: "Europe",
  AMS: "Europe",
  BRU: "Europe",
  LIS: "Europe",
  BIT: "Europe",
  MCE: "Europe",
  HEL: "Europe",
  ISE: "Europe",
  VIE: "Europe",
  SWX: "Europe",
  SFB: "Europe",
  CPH: "Europe",
  OSL: "Europe",
  WSE: "Europe",
  TADAWUL: "Middle East & Africa",
  BIST: "Middle East & Africa",
  TASE: "Middle East & Africa",
  NGX: "Middle East & Africa",
};

/** Fallback covered exchanges shown before the first universe payload lands. */
const FALLBACK_SCREEN_EXCHANGES: readonly string[] = [
  "NASDAQ", "NYSE", "AMEX", "TSX", "B3", "BMV",
  "HKEX", "JPX", "SSE", "SZSE", "SGX", "KRX", "KOSDAQ", "TWSE", "TPEX",
  "HOSE", "HNX", "JAKARTA", "SET", "BURSAMY", "NSE", "ASX",
  "LSE", "XETRA", "EPA", "AMS", "SWX", "SFB", "CPH", "OSL", "BIT", "MCE", "WSE", "BRU", "HEL", "ISE", "LIS",
  "TADAWUL", "BIST",
];

const MONETARY_FIELDS: ReadonlySet<string> = new Set([
  "price",
  "marketCap",
  "kpiArr",
  "kpiRpo",
  "kpiCrpo",
  "kpiGmv",
  "kpiBacklog",
  "grahamNumber",
  "lynchFairValue",
]);

export function isMonetaryField(field: string): boolean {
  return MONETARY_FIELDS.has(field);
}

/** Preferred home currency for a canonical exchange code, or null if unknown. */
export function exchangeHomeCurrency(exchange: string): string | null {
  const code = canonicalExchange(exchange);
  return EXCHANGE_HOME_CURRENCY[code] ?? null;
}

/** Resolves a typed exchange code/alias (e.g. `hkex`, `idx`, `klse`, `xhkg`) to its canonical code. */
function normalizeScreenExchange(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  const typed = typedExchangeVenue(trimmed);
  if (typed) return typed;
  return canonicalExchange(trimmed);
}

const EXCHANGE_DISPLAY_NAMES: Readonly<Record<string, string>> = {
  BURSAMY: "Bursa Malaysia",
  JAKARTA: "Indonesia Stock Exchange",
  KOSDAQ: "KOSDAQ (Korea)",
  SSE: "Shanghai Stock Exchange",
  SZSE: "Shenzhen Stock Exchange",
  BJSE: "Beijing Stock Exchange",
  SGX: "Singapore Exchange",
  SET: "Stock Exchange of Thailand",
  TWSE: "Taiwan Stock Exchange",
  TPEX: "Taipei Exchange",
  UPCOM: "UPCoM (Vietnam)",
  XPHS: "Philippine Stock Exchange",
  MSE: "Mongolian Stock Exchange",
  UZSE: "Tashkent Stock Exchange",
  COLOMBO: "Colombo Stock Exchange",
  KASE: "Kazakhstan Stock Exchange",
  XETRA: "Deutsche Börse Xetra",
  EPA: "Euronext Paris",
  AMS: "Euronext Amsterdam",
  BRU: "Euronext Brussels",
  LIS: "Euronext Lisbon",
  BIT: "Borsa Italiana",
  MCE: "Bolsa de Madrid",
  HEL: "Nasdaq Helsinki",
  ISE: "Euronext Dublin",
  VIE: "Vienna Stock Exchange",
  SWX: "SIX Swiss Exchange",
  SFB: "Nasdaq Stockholm",
  CPH: "Nasdaq Copenhagen",
  OSL: "Oslo Børs",
  WSE: "Warsaw Stock Exchange",
  TADAWUL: "Saudi Exchange",
  BIST: "Borsa Istanbul",
  TASE: "Tel Aviv Stock Exchange",
  NGX: "Nigerian Exchange",
};

/** Builds region-grouped, human-readable multi-select options for exchanges. */
export function buildExchangeOptions(exchanges: readonly string[] | undefined): MultiSelectOption[] {
  const codes = [...new Set((exchanges?.length ? exchanges : FALLBACK_SCREEN_EXCHANGES).map((code) => code.trim().toUpperCase()).filter(Boolean))];
  const regionRank = (code: string) => {
    const region = EXCHANGE_REGION[code];
    const index = region ? REGION_ORDER.indexOf(region) : REGION_ORDER.length;
    return index >= 0 ? index : REGION_ORDER.length;
  };
  return codes
    .sort((a, b) => regionRank(a) - regionRank(b) || a.localeCompare(b))
    .map((code) => {
      const fromMap = EXCHANGE_DISPLAY_NAMES[code];
      const known = exchangeName(code);
      const fullName = fromMap ?? (known !== code ? known : "");
      const currency = exchangeHomeCurrency(code);
      const description = [fullName, currency].filter(Boolean).join(" · ") || undefined;
      return {
        value: code,
        label: code,
        group: screenText(EXCHANGE_REGION[code] ?? "Other"),
        ...(description ? { description } : {}),
      };
    });
}

function categoryOption(value: string): MultiSelectOption {
  const label = screenText(value);
  // Multi-select searches the description too. Keep the API spelling searchable.
  return label === value ? { value, label } : { value, label, description: value };
}

export function buildSectorOptions(sectors: readonly string[] | undefined): MultiSelectOption[] {
  const list = [...new Set([...SCREEN_SECTORS, ...(sectors ?? [])])].sort((a, b) => a.localeCompare(b));
  return list.map(categoryOption);
}

export function buildIndustryOptions(): MultiSelectOption[] {
  return SCREEN_INDUSTRIES.map(categoryOption);
}

export function buildCurrencyOptions(currencies: readonly string[] | undefined): MultiSelectOption[] {
  const base = ["USD", "HKD", "JPY", "EUR", "GBP", "CNY", "SGD", "VND", "IDR", "KRW", "TWD", "THB", "MYR", "INR", "AUD", "CAD", "CHF"];
  const list = [...new Set([...(currencies?.length ? currencies : base)])].sort((a, b) => a.localeCompare(b));
  return list.map((code) => ({ value: code, label: code }));
}

/** Extracts selected values of an `in` criterion for `field` (empty if absent). */
export function activeInValues(definition: ScreenDefinition, field: "exchange" | "sector" | "industry" | "currency"): string[] {
  const match = definition.criteria.find((criterion) => criterion.field === field && criterion.op === "in");
  return match && "value" in match && Array.isArray(match.value) ? [...(match.value as string[])] : [];
}

function isUntouchedDefaultMarketCap(criteria: readonly ScreenCriterion[]): boolean {
  if (criteria.length !== 1) return false;
  const only = criteria[0]!;
  const def = DEFAULT_SCREEN.criteria[0]!;
  return only.field === def.field && only.op === def.op && "value" in only && "value" in def && only.value === def.value;
}

export interface ScreenUpdateResult {
  definition: ScreenDefinition;
  /** If the sort had to switch off a monetary metric (e.g. "All currencies"), pass the new focus metric. */
  nextMetric?: NumericField;
  /** Optional friendly explanation when currency or sort adjusted automatically. */
  note?: string;
}

/**
 * Updates the screen's `exchange` filter with smart currency alignment: - Selecting exchanges with one
 * shared home currency (e.g. `HKEX -> HKD`, `JPX -> JPY`, `HOSE -> VND`, `XETRA + EPA -> EUR`) automatically switches `currency` to that home currency so results immediately appear instead of returning 0 rows in USD. - If the only previous criterion was the untouched USD `Market cap >= 10B` default and the user picks a non-USD exchange, drops that arbitrary floor so the full exchange ranks biggest-to-smallest right away. - Selecting exchanges across multiple currencies switches to "All currencies" and moves monetary sorts off `marketCap` cleanly instead of failing.
 */
export function applyExchangeFilter(
  definition: ScreenDefinition,
  rawExchanges: readonly string[],
  availableCurrencies?: readonly string[],
): ScreenUpdateResult {
  const exchanges = [...new Set(rawExchanges.map(normalizeScreenExchange).filter(Boolean))];
  const hadOnlyDefaultMcap = isUntouchedDefaultMarketCap(definition.criteria);
  const withoutExchange = definition.criteria.filter(
    (criterion) => !(criterion.field === "exchange" && criterion.op === "in"),
  );
  let nextCriteria: ScreenCriterion[] = exchanges.length
    ? [{ field: "exchange", op: "in", value: exchanges }, ...withoutExchange]
    : withoutExchange;

  if (exchanges.length === 0) {
    return { definition: { ...definition, criteria: nextCriteria } };
  }

  const homeCurrencies = [
    ...new Set(exchanges.map(exchangeHomeCurrency).filter((code): code is string => !!code)),
  ];

  // All selected exchanges trade in one home currency (e.g. HKEX -> HKD, HOSE+HNX -> VND).
  if (homeCurrencies.length === 1) {
    const targetCurrency = homeCurrencies[0]!;
    const known = !availableCurrencies?.length || availableCurrencies.includes(targetCurrency);
    if (known && definition.currency !== targetCurrency) {
      // Drop untouched 10B USD default when exploring a non-USD exchange so all its companies rank immediately.
      if (hadOnlyDefaultMcap && targetCurrency !== "USD") {
        nextCriteria = [{ field: "exchange", op: "in", value: exchanges }];
      }
      return {
        definition: {
          ...definition,
          currency: targetCurrency,
          criteria: nextCriteria,
        },
        note: tf("Currency switched to {currency} for {exchanges}.", { currency: targetCurrency, exchanges: exchanges.join(", ") }),
      };
    }
    return { definition: { ...definition, criteria: nextCriteria } };
  }

  // Multiple currencies across chosen exchanges (e.g. HKEX + JPX): move cleanly to All currencies.
  if (homeCurrencies.length > 1 && definition.currency !== null) {
    return applyCurrencyFilter({ ...definition, criteria: nextCriteria }, null);
  }

  return { definition: { ...definition, criteria: nextCriteria } };
}

/**
 * Updates the screen's `sector` filter cleanly inside `definition.criteria`.
 */
export function applySectorFilter(
  definition: ScreenDefinition,
  sectors: readonly string[],
): ScreenDefinition {
  const clean = [...new Set(sectors.map((s) => s.trim()).filter(Boolean))];
  const rest = definition.criteria.filter(
    (criterion) => !(criterion.field === "sector" && criterion.op === "in"),
  );
  const criteria: ScreenCriterion[] = clean.length
    ? [...rest, { field: "sector", op: "in", value: clean }]
    : rest;
  return { ...definition, criteria };
}

/**
 * Switches `definition.currency` (including `"All currencies"` -> `null`) without
 * ever throwing a monetary-sort error: when switching to `null`, removes monetary
 * threshold criteria and switches a monetary sort (like `marketCap`) to `changePercent`.
 */
export function applyCurrencyFilter(
  definition: ScreenDefinition,
  nextCurrency: string | null,
): ScreenUpdateResult {
  if (nextCurrency !== null) {
    return {
      definition: { ...definition, currency: nextCurrency },
    };
  }
  const filteredCriteria = definition.criteria.filter(
    (criterion) => !("value" in criterion && MONETARY_FIELDS.has(criterion.field)),
  );
  const needsSortSwitch = MONETARY_FIELDS.has(definition.sort.field);
  const nextSort = needsSortSwitch
    ? { field: "changePercent" as NumericField, direction: "desc" as const }
    : definition.sort;
  const droppedMonetary = filteredCriteria.length < definition.criteria.length;
  return {
    definition: {
      ...definition,
      currency: null,
      criteria: filteredCriteria,
      sort: nextSort,
    },
    ...(needsSortSwitch ? { nextMetric: "changePercent" as NumericField } : {}),
    ...(needsSortSwitch || droppedMonetary
      ? {
          note: screenText("All currencies selected: monetary thresholds cleared and sorted by Change % (pick one currency to rank by Market cap)."),
        }
      : {}),
  };
}

/**
 * Updates `definition.sort` for a newly chosen focus metric. If the screen is on
 * `"All currencies"` (`currency: null`) and the user selects a monetary sort field
 * (like `marketCap` or `price`), automatically sets a sensible currency (the
 * selected exchange's home currency, or `USD`) instead of failing validation.
 */
export function applySortMetric(
  definition: ScreenDefinition,
  metric: NumericField,
  direction?: "asc" | "desc",
): ScreenUpdateResult {
  const nextSort = { field: metric, direction: direction ?? firstScreenSortDirection(metric) };
  if (definition.currency !== null || !MONETARY_FIELDS.has(metric)) {
    return { definition: { ...definition, sort: nextSort } };
  }
  const activeExchanges = activeInValues(definition, "exchange");
  const homeCurrencies = [
    ...new Set(activeExchanges.map(exchangeHomeCurrency).filter((code): code is string => !!code)),
  ];
  const fallbackCurrency = homeCurrencies.length === 1 ? homeCurrencies[0]! : "USD";
  return {
    definition: {
      ...definition,
      currency: fallbackCurrency,
      sort: nextSort,
    },
    note: tf("Currency set to {currency} to rank by monetary metric.", { currency: fallbackCurrency }),
  };
}

/**
 * Parses an optional `EQS <arg>` command-bar argument: if it names an exchange
 * (e.g. `HKEX`, `JPX`, `HOSE`, `LSE`, `NASDAQ`, `idx`, `klse`), builds a clean
 * top-companies screen for that exchange in its home currency.
 */
export function parseEqsArg(rawArg: string | undefined): ScreenDefinition | null {
  const trimmed = rawArg?.trim();
  if (!trimmed) return null;
  const tokens = trimmed
    .split(/[,\s]+/)
    .map((part) => part.trim())
    .filter(Boolean);
  if (!tokens.length) return null;
  const resolved: string[] = [];
  for (const token of tokens) {
    const venue = typedExchangeVenue(token) ?? (isKnownExchangeCode(token) ? canonicalExchange(token) : null);
    if (!venue) return null;
    resolved.push(venue);
  }
  const updated = applyExchangeFilter(
    {
      version: 1,
      currency: "USD",
      criteria: [],
      sort: { field: "marketCap", direction: "desc" },
    },
    resolved,
  );
  return updated.definition;
}

/* --------------------- Grouped Field Picker & Smart Defaults --------------- */

const IDENTITY_FIELDS = new Set<string>(["exchange", "sector", "industry", "currency", "symbol", ...MEMBERSHIP_FIELDS]);
const SIZE_PRICE_FIELDS = new Set<string>(["marketCap", "price", "changePercent", "volume", "averageVolume20d", "relativeVolume"]);
const VALUATION_FIELDS = new Set<string>([
  "trailingPE", "forwardPE", "priceToBook", "evToEbitda", "enterpriseToRevenue",
  "fcfYieldPercent", "earningsYieldPercent", "grahamNumber", "grahamUpsidePercent", "lynchFairValue", "lynchUpsidePercent",
]);
const GROWTH_PROFIT_FIELDS = new Set<string>([
  "revenueGrowthPercent", "earningsGrowthPercent", "grossMarginPercent", "operatingMarginPercent", "netMarginPercent",
  "roePercent", "roicPercent", "returnOnCapitalPercent", "revenueCagr3YPercent", "revenueCagr5YPercent",
  "epsCagr3YPercent", "epsCagr5YPercent", "forwardRevenueGrowthPercent", "forwardEpsGrowthPercent",
  "profitableYears", "revenueGrowthYears",
]);
const DIVIDEND_GROUP_FIELDS = new Set<string>([...DIVIDEND_FIELDS, ...TRAILING_YIELD_FIELDS, ...BUYBACK_FIELDS]);
const GRADE_QUALITY_FIELDS = new Set<string>([...GRADE_FIELDS, ...SCORE_FIELDS, ...QUALITY_FIELDS]);
const TECHNICAL_GROUP_FIELDS = new Set<string>([...TECHNICAL_FIELDS, "return1WPercent", "return1MPercent", "return3MPercent", "returnYtdPercent", "return1YPercent", "totalReturn1YPercent", "fromHigh52WPercent", "rsRating"]);
const VOL_OPTIONS_FIELDS = new Set<string>([...VOLATILITY_FIELDS, ...OPTION_VOLATILITY_FIELDS]);
const OWNERSHIP_RESEARCH_FIELDS = new Set<string>([...OWNERSHIP_FIELDS, ...RESEARCH_FIELDS, ...SOCIAL_FIELDS, "shortInterestShares", "shortInterestChangePercent", "daysToCover", "insiderPurchases90d", "insiderSales90d", "institutionalHolders", "institutionalNewHolders", "institutionalExits"]);
const KPI_ALT_FIELDS = new Set<string>([...KPI_FIELDS, ...HIRING_APP_FIELDS, ...ATTENTION_FIELDS]);

const FIELD_GROUP_ORDER = [
  "Universe & Identity",
  "Size & Price",
  "Valuation",
  "Growth & Profitability",
  "Dividends & Buybacks",
  "Grades & Quality",
  "Momentum & Technicals",
  "Volatility & Options",
  "Ownership & Analyst",
  "KPIs & Alt Data",
] as const;

function fieldGroupName(fieldId: string): string {
  if (IDENTITY_FIELDS.has(fieldId)) return "Universe & Identity";
  if (SIZE_PRICE_FIELDS.has(fieldId)) return "Size & Price";
  if (VALUATION_FIELDS.has(fieldId)) return "Valuation";
  if (GROWTH_PROFIT_FIELDS.has(fieldId)) return "Growth & Profitability";
  if (DIVIDEND_GROUP_FIELDS.has(fieldId)) return "Dividends & Buybacks";
  if (GRADE_QUALITY_FIELDS.has(fieldId)) return "Grades & Quality";
  if (TECHNICAL_GROUP_FIELDS.has(fieldId)) return "Momentum & Technicals";
  if (VOL_OPTIONS_FIELDS.has(fieldId)) return "Volatility & Options";
  if (OWNERSHIP_RESEARCH_FIELDS.has(fieldId)) return "Ownership & Analyst";
  if (KPI_ALT_FIELDS.has(fieldId)) return "KPIs & Alt Data";
  return "Other";
}

export function groupedFieldOptions(fields: readonly ScreenFieldDefinition[]): SelectButtonOption<string>[] {
  const rank = (id: string) => {
    const idx = FIELD_GROUP_ORDER.indexOf(fieldGroupName(id) as (typeof FIELD_GROUP_ORDER)[number]);
    return idx >= 0 ? idx : FIELD_GROUP_ORDER.length;
  };
  return [...fields]
    .sort((a, b) => rank(a.id) - rank(b.id))
    .map((field) => {
      const label = screenText(field.label);
      const keywords = SCREEN_FIELD_KEYWORDS[field.id] ?? [];
      return {
        value: field.id,
        label: field.access === "pro" ? `${label} · Pro` : label,
        group: screenText(fieldGroupName(field.id)),
        keywords: label === field.label ? keywords : [field.label, ...keywords],
      };
    });
}

/** Most intuitive default operator when picking a field in the criterion builder. */
export function defaultOperatorForField(field: Pick<ScreenFieldDefinition, "id" | "kind" | "operators">): ScreenOperator {
  if (field.kind === "category" && field.operators.includes("in")) return "in";
  if ((MEMBERSHIP_FIELDS as readonly string[]).includes(field.id) && field.operators.includes("eq")) return "eq";
  const upperBoundFields = new Set(["netDebtToEbitda", "debtToEquity", "payoutRatioPercent", "beta", "rsi14", "atrPercent"]);
  if ((isValuationMultiple(field.id) || upperBoundFields.has(field.id)) && field.operators.includes("lte")) {
    return "lte";
  }
  if (field.operators.includes("gte")) return "gte";
  return field.operators[0]!;
}

/** One-click threshold presets tailored to common screener fields. */
export function quickPresetsForField(fieldId: string): ReadonlyArray<{ label: string; value: string }> {
  switch (fieldId) {
    case "marketCap":
      return [
        { label: "100M", value: "100M" },
        { label: "1B", value: "1B" },
        { label: "10B", value: "10B" },
        { label: "100B", value: "100B" },
      ];
    case "trailingPE":
    case "forwardPE":
      return [
        { label: "10x", value: "10" },
        { label: "15x", value: "15" },
        { label: "20x", value: "20" },
        { label: "30x", value: "30" },
      ];
    case "priceToBook":
      return [
        { label: "1x", value: "1" },
        { label: "2x", value: "2" },
        { label: "3x", value: "3" },
        { label: "5x", value: "5" },
      ];
    case "evToEbitda":
      return [
        { label: "6x", value: "6" },
        { label: "10x", value: "10" },
        { label: "15x", value: "15" },
        { label: "20x", value: "20" },
      ];
    case "dividendYieldPercent":
    case "trailingDividendYieldPercent":
    case "fcfYieldPercent":
      return [
        { label: "2%", value: "2" },
        { label: "4%", value: "4" },
        { label: "6%", value: "6" },
        { label: "8%", value: "8" },
      ];
    case "revenueGrowthPercent":
    case "earningsGrowthPercent":
    case "roePercent":
    case "roicPercent":
    case "operatingMarginPercent":
    case "grossMarginPercent":
    case "netMarginPercent":
      return [
        { label: "10%", value: "10" },
        { label: "15%", value: "15" },
        { label: "20%", value: "20" },
        { label: "30%", value: "30" },
      ];
    case "rsi14":
      return [
        { label: "30", value: "30" },
        { label: "50", value: "50" },
        { label: "70", value: "70" },
      ];
    case "beta":
      return [
        { label: "0.8", value: "0.8" },
        { label: "1.0", value: "1.0" },
        { label: "1.5", value: "1.5" },
      ];
    case "netDebtToEbitda":
      return [
        { label: "0x", value: "0" },
        { label: "1x", value: "1" },
        { label: "2x", value: "2" },
        { label: "3x", value: "3" },
      ];
    default:
      return [];
  }
}

export const GRADE_LETTER_OPTIONS: readonly SelectButtonOption<string>[] = [
  "A+", "A", "A-", "B+", "B", "B-", "C+", "C", "C-", "D+", "D", "D-", "F",
].map((grade) => ({ value: grade, label: grade }));

export const COMPOSITE_SCORE_OPTIONS: readonly SelectButtonOption<string>[] = [
  { value: "4.5", label: "4.5+ · Top" },
  { value: "3.5", label: "3.5+ · Strong" },
  { value: "2.5", label: "2.5+ · Neutral" },
  { value: "1.5", label: "1.5+ · Weak" },
  { value: "1", label: "1.0+ · Bottom" },
];

export const MEMBERSHIP_OPTIONS: readonly SelectButtonOption<string>[] = [
  { value: "1", label: "Yes (Member)" },
  { value: "0", label: "No (Non-member)" },
];
