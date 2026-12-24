import type {
  CloudDisclosureCategory,
  CloudDisclosureCountry,
  CloudDisclosureItem,
  CloudDisclosuresRequest,
} from "../../../../api-client/disclosures";
import { t, tf } from "../../../../i18n";
import type { Portfolio, TickerRecord, Watchlist } from "../../../../types/ticker";
import { canonicalTickerKey } from "../../../../utils/exchanges";
import { formatShortDate } from "../../../../utils/datetime-format";
import {
  formatDisclosureReaderMarkdown,
  type DisclosureReaderDocumentState,
  type DisclosureReaderSummaryState,
} from "../../shared/disclosure-reader";
import type { StateTone } from "../../shared/research-cells";

export const ALL_VALUE = "all";
export const PAN_ASIA_VALUE = "pan-asia";
export const ALL_WATCHED_SCOPE = "watched:all";

export function disclosureScopeParams(
  market: string | undefined,
  symbols?: string[] | null,
): CloudDisclosuresRequest {
  const selected = market ?? (symbols?.length ? ALL_VALUE : PAN_ASIA_VALUE);
  const params: CloudDisclosuresRequest = {};
  if (symbols?.length) params.symbols = symbols;
  if (selected === PAN_ASIA_VALUE) params.panAsia = true;
  else if (selected !== ALL_VALUE) params.countries = [selected];
  return params;
}

export const DISCLOSURE_MARKET_OPTIONS: ReadonlyArray<{
  value: string;
  label: string;
}> = [
  { value: PAN_ASIA_VALUE, label: "Pan-Asia" },
  { value: ALL_VALUE, label: "All markets" },
  { value: "HK", label: "Hong Kong (HKEX)" },
  { value: "JP", label: "Japan (TDnet)" },
  { value: "CN", label: "China (CNINFO)" },
  { value: "SG", label: "Singapore (SGX)" },
  { value: "ID", label: "Indonesia (IDX)" },
  { value: "VN", label: "Vietnam (HOSE/HNX)" },
  { value: "PH", label: "Philippines (PSE)" },
  { value: "KR", label: "South Korea (KRX)" },
  { value: "TW", label: "Taiwan (MOPS)" },
  { value: "TH", label: "Thailand (SET)" },
  { value: "MY", label: "Malaysia (Bursa)" },
  { value: "MN", label: "Mongolia (MSE)" },
  { value: "UZ", label: "Uzbekistan (OpenInfo)" },
  { value: "LK", label: "Sri Lanka (Colombo)" },
  { value: "KZ", label: "Kazakhstan (KASE)" },
  { value: "US", label: "US / ADRs (SEC)" },
];

export const DISCLOSURE_CATEGORY_OPTIONS: ReadonlyArray<{
  value: string;
  label: string;
}> = [
  { value: ALL_VALUE, label: "All categories" },
  { value: "results", label: "Results" },
  { value: "guidance", label: "Guidance" },
  { value: "dividends_buybacks", label: "Dividends & Buybacks" },
  { value: "capital_raising", label: "Capital Raising" },
  { value: "mna", label: "M&A" },
  { value: "ownership", label: "Ownership" },
  { value: "investor_qa", label: "Investor Q&A" },
  { value: "corporate_regulatory", label: "Corporate" },
];

export const DISCLOSURE_CATEGORY_LABELS: Readonly<
  Record<CloudDisclosureCategory, string>
> = {
  results: "Results",
  guidance: "Guidance",
  dividends_buybacks: "Dividends & Buybacks",
  capital_raising: "Capital Raising",
  mna: "M&A",
  ownership: "Ownership",
  investor_qa: "Investor Q&A",
  corporate_regulatory: "Corporate",
};

const TZ_ABBR_BY_COUNTRY: Readonly<Record<CloudDisclosureCountry, string>> = {
  HK: "HKT",
  JP: "JST",
  CN: "CST",
  SG: "SGT",
  ID: "WIB",
  VN: "ICT",
  PH: "PHT",
  KR: "KST",
  TW: "TST",
  TH: "ICT",
  MY: "MYT",
  MN: "ULAT",
  UZ: "UZT",
  LK: "IST",
  KZ: "ALMT",
  US: "ET",
};

const COUNTRY_CODES = new Set<string>([
  "HK", "JP", "CN", "SG", "ID", "VN", "PH", "KR", "TW", "TH", "MY", "MN", "UZ", "LK", "KZ", "US",
]);

const EXCHANGE_TO_COUNTRY: Readonly<Record<string, CloudDisclosureCountry>> = {
  HKEX: "HK",
  JPX: "JP",
  TSE: "JP",
  TDNET: "JP",
  SSE: "CN",
  SZSE: "CN",
  BJSE: "CN",
  CNINFO: "CN",
  SGX: "SG",
  IDX: "ID",
  JAKARTA: "ID",
  HOSE: "VN",
  HNX: "VN",
  PSE: "PH",
  XPHS: "PH",
  KRX: "KR",
  KOSDAQ: "KR",
  DART: "KR",
  TWSE: "TW",
  TPEX: "TW",
  MOPS: "TW",
  SET: "TH",
  BURSA: "MY",
  BURSAMY: "MY",
  MSE: "MN",
  XULA: "MN",
  UZSE: "UZ",
  XSTE: "UZ",
  OPENINFO: "UZ",
  COLOMBO: "LK",
  XCOL: "LK",
  CSELK: "LK",
  KASE: "KZ",
  XKAZ: "KZ",
  SEC: "US",
};

export function disclosureCategoryTone(
  category: CloudDisclosureCategory,
  priceSensitive?: boolean | null,
): StateTone {
  if (priceSensitive) return "accent";
  switch (category) {
    case "results":
    case "guidance":
      return "accent";
    case "dividends_buybacks":
    case "mna":
      return "positive";
    case "capital_raising":
      return "negative";
    case "ownership":
    case "investor_qa":
      return "accent";
    default:
      return "muted";
  }
}

const disclosureFormatters = new Map<string, Intl.DateTimeFormat>();

function cachedFormatter(key: string, locale: string, options: Intl.DateTimeFormatOptions): Intl.DateTimeFormat {
  let formatter = disclosureFormatters.get(key);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat(locale, options);
    disclosureFormatters.set(key, formatter);
  }
  return formatter;
}

function localClock(date: Date, timeZone: string): string {
  return cachedFormatter(`hhmm:${timeZone}`, "en-GB", {
    timeZone,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(date);
}

function localDayKey(date: Date, timeZone: string): string {
  try {
    return cachedFormatter(`dayKey:${timeZone}`, "en-CA", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(date);
  } catch {
    return date.toISOString().slice(0, 10);
  }
}

/**
 * Formats a disclosure release instant in its local exchange timezone: - Today (with minute
 * precision): `14:03 HKT` - Earlier day (with minute precision): `27 Nov 17:22` - Day-only feeds (e.g. Bursa Malaysia): `27 Nov 2026`
 */
export function formatDisclosureLocalTime(
  item: Pick<
    CloudDisclosureItem,
    "publishedAt" | "marketTimezone" | "datePrecision" | "country"
  >,
  now = new Date(),
  language = "en",
): string {
  const date = new Date(item.publishedAt);
  if (!Number.isFinite(date.getTime())) return "—";
  const tz = item.marketTimezone || "UTC";
  const abbr = TZ_ABBR_BY_COUNTRY[item.country] ?? "";
  if (language === "zh-CN" && item.datePrecision === "day") return localDayKey(date, tz);
  if (item.datePrecision === "day") {
    try {
      if (language === "zh-TW") return formatShortDate(date, { day: "2-digit", timeZone: tz, language });
      return cachedFormatter(`day:${tz}`, "en-GB", {
        timeZone: tz,
        day: "2-digit",
        month: "short",
        year: "numeric",
      }).format(date);
    } catch {
      return date.toISOString().slice(0, 10);
    }
  }

  try {
    const hhmm = localClock(date, tz);
    if (localDayKey(date, tz) === localDayKey(now, tz)) {
      return abbr ? `${hhmm} ${abbr}` : hhmm;
    }
    if (language === "zh-CN") return `${localDayKey(date, tz).slice(5)} ${hhmm}`;
    if (language === "zh-TW") return `${formatShortDate(date, { day: "2-digit", year: false, timeZone: tz, language })} ${hhmm}`;
    const dayMonth = cachedFormatter(`dayMonth:${tz}`, "en-GB", {
      timeZone: tz,
      day: "2-digit",
      month: "short",
    }).format(date);
    return `${dayMonth} ${hhmm}`;
  } catch {
    return date.toISOString().slice(5, 16).replace("T", " ");
  }
}

/** A day-only release exports the exchange calendar day. A timed release keeps its source instant. */
export function disclosureTimeCell(item: CloudDisclosureItem, language: string, now = new Date()) {
  const text = formatDisclosureLocalTime(item, now, language);
  const day = item.datePrecision === "day" ? new Date(item.publishedAt) : null;
  const value = day && Number.isFinite(day.getTime()) ? localDayKey(day, item.marketTimezone || "UTC") : item.publishedAt;
  return { text, value };
}

export function formatDisclosureFullLocalTime(
  item: Pick<
    CloudDisclosureItem,
    "publishedAt" | "marketTimezone" | "datePrecision" | "country"
  >,
  language = "en",
): string {
  const date = new Date(item.publishedAt);
  if (!Number.isFinite(date.getTime())) return "—";
  const tz = item.marketTimezone || "UTC";
  const abbr = TZ_ABBR_BY_COUNTRY[item.country] ?? tz;
  try {
    if (language === "zh-TW") {
      const day = formatShortDate(date, { day: "2-digit", timeZone: tz, language });
      return item.datePrecision === "day" ? day : `${day} ${localClock(date, tz)} ${abbr}`;
    }
    if (language === "zh-CN") {
      const day = localDayKey(date, tz);
      if (item.datePrecision === "day") return day;
      const time = localClock(date, tz);
      return `${day} ${time} ${abbr}`;
    }
    if (item.datePrecision === "day") {
      return cachedFormatter(`day:${tz}`, "en-GB", {
        timeZone: tz,
        day: "2-digit",
        month: "short",
        year: "numeric",
      }).format(date);
    }
    const formatted = cachedFormatter(`full:${tz}`, "en-GB", {
      timeZone: tz,
      day: "2-digit",
      month: "short",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    }).format(date);
    return `${formatted} ${abbr}`;
  } catch {
    return date.toISOString();
  }
}

export function disclosureTitle(item: CloudDisclosureItem, language: string): string {
  const original = item.title.trim();
  if (language === "zh-CN" && /^zh(?:-|$)/i.test(item.language) && original) return original;
  return item.titleEn?.trim() || original;
}

export function disclosureHeadline(item: CloudDisclosureItem, language = "en"): string {
  const base = disclosureTitle(item, language);
  const prefix = item.priceSensitive ? "★ " : "";
  return `${prefix}${item.companyName}: ${base}`;
}

export function disclosureSourceLabel(item: CloudDisclosureItem): string {
  return `${item.listingKey} · ${item.publisher}`;
}

export function disclosureDetailBody(
  item: CloudDisclosureItem,
  summary: DisclosureReaderSummaryState,
  document?: DisclosureReaderDocumentState | null,
  language = "en",
): string {
  return formatDisclosureReaderMarkdown({
    useOriginalTitle: disclosureTitle(item, language) === item.title.trim(),
    title: item.title,
    titleEn: item.titleEn,
    language: item.language,
    summary,
    document,
  });
}

export function symbolsForScope(
  scope: string,
  tickers: readonly TickerRecord[],
): string[] | null {
  if (!scope || scope === ALL_VALUE) return null;
  if (scope === ALL_WATCHED_SCOPE) {
    const out = new Set<string>();
    for (const t of tickers) {
      if (t.metadata.watchlists.length > 0 || t.metadata.positions.some((p) => p.shares !== 0)) {
        out.add(canonicalTickerKey(t.metadata.ticker, t.metadata.exchange));
      }
    }
    return [...out];
  }
  if (scope.startsWith("watch:")) {
    const id = scope.slice("watch:".length);
    return tickers
      .filter((t) => t.metadata.watchlists.includes(id))
      .map((t) => canonicalTickerKey(t.metadata.ticker, t.metadata.exchange));
  }
  if (scope.startsWith("port:")) {
    const id = scope.slice("port:".length);
    return tickers
      .filter((t) => t.metadata.positions.some((p) => p.portfolio === id && p.shares !== 0))
      .map((t) => canonicalTickerKey(t.metadata.ticker, t.metadata.exchange));
  }
  if (scope.startsWith("tickers:")) {
    return scope
      .slice("tickers:".length)
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
  }
  return null;
}

export function buildScopeOptions(
  watchlists: readonly Watchlist[],
  portfolios: readonly Portfolio[],
  customSymbols?: string | null,
): Array<{ value: string; label: string }> {
  const options: Array<{ value: string; label: string }> = [
    { value: ALL_VALUE, label: t("All names") },
    { value: ALL_WATCHED_SCOPE, label: t("Watchlists & holdings") },
  ];
  for (const w of watchlists) {
    options.push({ value: `watch:${w.id}`, label: tf("Watchlist · {name}", { name: w.name }) });
  }
  for (const p of portfolios) {
    options.push({ value: `port:${p.id}`, label: tf("Portfolio · {name}", { name: p.name }) });
  }
  if (customSymbols?.trim()) {
    options.push({
      value: `tickers:${customSymbols.trim()}`,
      label: tf("Tickers · {name}", { name: customSymbols.trim() }),
    });
  }
  return options;
}

/**
 * Parses an optional command-bar argument to `DISC` / `FIL`:
 * - `DISC HK` / `DISC JP` / `DISC VN` / `DISC TDNET` → market filter
 * - `DISC @asia` or a matching watchlist/portfolio name → scope filter
 * - `DISC 7203:JPX, 0700:HKEX` or `DISC 7203.T` → explicit ticker filter
 */
export function parseDisclosuresArg(
  rawArg: string | undefined,
  watchlists: readonly Watchlist[],
  portfolios: readonly Portfolio[],
): { market?: string; scope?: string; customSymbols?: string } {
  const arg = rawArg?.trim();
  if (!arg) return {};
  const upper = arg.toUpperCase();
  if (upper === "ASIA" || upper === "PAN-ASIA" || upper === "PANASIA") {
    return { market: PAN_ASIA_VALUE };
  }
  if (upper === "ALL") {
    return { market: ALL_VALUE, scope: ALL_VALUE };
  }
  if (upper === "WATCHED" || upper === "WATCHLIST" || upper === "PORTFOLIO") {
    return { scope: ALL_WATCHED_SCOPE };
  }
  if (COUNTRY_CODES.has(upper)) {
    return { market: upper };
  }
  if (EXCHANGE_TO_COUNTRY[upper]) {
    return { market: EXCHANGE_TO_COUNTRY[upper] };
  }

  const listName = arg.replace(/^@/, "").toLowerCase();
  const matchedWatchlist = watchlists.find(
    (w) => w.name.toLowerCase() === listName || w.name.toLowerCase().startsWith(listName),
  );
  if (matchedWatchlist) {
    return { scope: `watch:${matchedWatchlist.id}` };
  }
  const matchedPortfolio = portfolios.find(
    (p) => p.name.toLowerCase() === listName || p.name.toLowerCase().startsWith(listName),
  );
  if (matchedPortfolio) {
    return { scope: `port:${matchedPortfolio.id}` };
  }

  return {
    scope: `tickers:${arg.toUpperCase()}`,
    customSymbols: arg.toUpperCase(),
    market: ALL_VALUE,
  };
}
