import { applyTransform, type StatTransform } from "../../shared/stat-transform";
import type { DatedObservation } from "../../shared/series-cache";


export interface FredMapping {
  seriesId: string;
  /** Transform the reference-period observations; these are revised history, not release vintages. */
  displayMode: StatTransform;
  relatedTickers: string[];
}

const CPI_MOM: FredMapping = { seriesId: "CPIAUCSL", displayMode: "mom", relatedTickers: ["TIP", "DX-Y.NYB", "^TNX"] };
const CORE_CPI_MOM: FredMapping = { seriesId: "CPILFESL", displayMode: "mom", relatedTickers: ["TIP", "DX-Y.NYB", "^TNX"] };
const GDP_QOQ: FredMapping = { seriesId: "GDPC1", displayMode: "qoq-annualized", relatedTickers: ["SPY", "DX-Y.NYB"] };
const PAYROLLS: FredMapping = { seriesId: "PAYEMS", displayMode: "change", relatedTickers: ["SPY", "DX-Y.NYB", "^TNX"] };
const SENTIMENT: FredMapping = { seriesId: "UMCSENT", displayMode: "level", relatedTickers: ["SPY"] };
const FED_FUNDS: FredMapping = { seriesId: "DFEDTARU", displayMode: "level", relatedTickers: ["^TNX", "TLT", "DX-Y.NYB"] };
const CORE_RETAIL: FredMapping = { seriesId: "RSFSXMV", displayMode: "mom", relatedTickers: ["XRT", "SPY"] };
const CORE_DURABLES: FredMapping = { seriesId: "ADXTNO", displayMode: "mom", relatedTickers: ["XLI"] };
const CLAIMS: FredMapping = { seriesId: "ICSA", displayMode: "level", relatedTickers: ["SPY"] };
const TRADE: FredMapping = { seriesId: "BOPGSTB", displayMode: "level", relatedTickers: ["DX-Y.NYB"] };
const CAPACITY: FredMapping = { seriesId: "TCU", displayMode: "level", relatedTickers: ["XLI"] };

// Canonical event title (`canonicalTitle`) → FRED mapping. The two ways the calendar names a release ("CPI m/m" and
// "Inflation Rate MoM") read as one title, so each is written once here.
const SERIES_MAP: Record<string, FredMapping> = {
  "cpi m/m": CPI_MOM,
  "core cpi m/m": CORE_CPI_MOM,
  "cpi y/y": { seriesId: "CPIAUCNS", displayMode: "yoy", relatedTickers: ["TIP", "DX-Y.NYB"] },
  "core cpi y/y": { seriesId: "CPILFENS", displayMode: "yoy", relatedTickers: ["TIP", "DX-Y.NYB"] },
  "ppi m/m": { seriesId: "PPIFIS", displayMode: "mom", relatedTickers: ["DX-Y.NYB"] },
  // BLS's headline year-on-year is of the index not seasonally adjusted, as CPI's is.
  "ppi y/y": { seriesId: "PPIFID", displayMode: "yoy", relatedTickers: ["DX-Y.NYB"] },
  "core ppi m/m": { seriesId: "PPIFES", displayMode: "mom", relatedTickers: ["DX-Y.NYB"] },
  "core ppi y/y": { seriesId: "PPIFES", displayMode: "yoy", relatedTickers: ["DX-Y.NYB"] },
  "core pce price index m/m": { seriesId: "PCEPILFE", displayMode: "mom", relatedTickers: ["TIP", "DX-Y.NYB", "^TNX"] },
  "core pce price index y/y": { seriesId: "PCEPILFE", displayMode: "yoy", relatedTickers: ["TIP", "DX-Y.NYB", "^TNX"] },
  "pce price index m/m": { seriesId: "PCEPI", displayMode: "mom", relatedTickers: ["TIP", "DX-Y.NYB"] },
  "pce price index y/y": { seriesId: "PCEPI", displayMode: "yoy", relatedTickers: ["TIP", "DX-Y.NYB"] },
  "gdp q/q": GDP_QOQ,
  "gdp growth rate q/q": GDP_QOQ,
  "unemployment rate": { seriesId: "UNRATE", displayMode: "level", relatedTickers: ["SPY", "DX-Y.NYB"] },
  "unemployment claims": CLAIMS,
  "initial jobless claims": CLAIMS,
  "continuing jobless claims": { seriesId: "CCSA", displayMode: "level", relatedTickers: ["SPY"] },
  "non-farm employment change": PAYROLLS,
  "non farm payrolls": PAYROLLS,
  "adp non-farm employment change": { seriesId: "NPPTTL", displayMode: "change", relatedTickers: ["SPY"] },
  "average hourly earnings m/m": { seriesId: "CES0500000003", displayMode: "mom", relatedTickers: ["SPY", "^TNX"] },
  "average hourly earnings y/y": { seriesId: "CES0500000003", displayMode: "yoy", relatedTickers: ["SPY", "^TNX"] },
  "retail sales m/m": { seriesId: "RSAFS", displayMode: "mom", relatedTickers: ["XRT", "SPY"] },
  "retail sales y/y": { seriesId: "RSAFS", displayMode: "yoy", relatedTickers: ["XRT", "SPY"] },
  "core retail sales m/m": CORE_RETAIL,
  "retail sales ex autos m/m": CORE_RETAIL,
  "uom consumer sentiment": SENTIMENT,
  "michigan consumer sentiment": SENTIMENT,
  "federal funds rate": FED_FUNDS,
  "fed interest rate decision": FED_FUNDS,
  "housing starts": { seriesId: "HOUST", displayMode: "level", relatedTickers: ["XHB", "ITB"] },
  "building permits": { seriesId: "PERMIT", displayMode: "level", relatedTickers: ["XHB", "ITB"] },
  "existing home sales": { seriesId: "EXHOSLUSM495S", displayMode: "level", relatedTickers: ["XHB"] },
  "new home sales": { seriesId: "HSN1F", displayMode: "level", relatedTickers: ["XHB", "ITB"] },
  // Freddie Mac's PMMS, not the MBA's contract rate ("mba 30-year mortgage rate"), which is another survey.
  "30-year mortgage rate": { seriesId: "MORTGAGE30US", displayMode: "level", relatedTickers: ["XHB", "ITB"] },
  "15-year mortgage rate": { seriesId: "MORTGAGE15US", displayMode: "level", relatedTickers: ["XHB", "ITB"] },
  "nahb housing market index": { seriesId: "NAHBHMI", displayMode: "level", relatedTickers: ["XHB", "ITB"] },
  "durable goods orders m/m": { seriesId: "DGORDER", displayMode: "mom", relatedTickers: ["XLI", "SPY"] },
  "core durable goods orders m/m": CORE_DURABLES,
  "durable goods orders ex transp m/m": CORE_DURABLES,
  "durable goods orders ex transportation m/m": CORE_DURABLES,
  "factory orders m/m": { seriesId: "AMTMNO", displayMode: "mom", relatedTickers: ["XLI"] },
  "trade balance": TRADE,
  "balance of trade": TRADE,
  "industrial production m/m": { seriesId: "INDPRO", displayMode: "mom", relatedTickers: ["XLI", "SPY"] },
  "industrial production y/y": { seriesId: "INDPRO", displayMode: "yoy", relatedTickers: ["XLI", "SPY"] },
  "capacity utilization rate": CAPACITY,
  "capacity utilization": CAPACITY,
  "personal income m/m": { seriesId: "PI", displayMode: "mom", relatedTickers: ["SPY"] },
  "personal spending m/m": { seriesId: "PCE", displayMode: "mom", relatedTickers: ["XRT", "SPY"] },
  "current account": { seriesId: "NETFI", displayMode: "level", relatedTickers: ["DX-Y.NYB"] },
  "import prices m/m": { seriesId: "IR", displayMode: "mom", relatedTickers: ["DX-Y.NYB"] },
  "import prices y/y": { seriesId: "IR", displayMode: "yoy", relatedTickers: ["DX-Y.NYB"] },
  "export prices m/m": { seriesId: "IQ", displayMode: "mom", relatedTickers: ["DX-Y.NYB"] },
  "export prices y/y": { seriesId: "IQ", displayMode: "yoy", relatedTickers: ["DX-Y.NYB"] },
  "jolts job openings": { seriesId: "JTSJOL", displayMode: "level", relatedTickers: ["SPY"] },
  "nonfarm productivity q/q": { seriesId: "OPHNFB", displayMode: "qoq-annualized", relatedTickers: ["SPY"] },
  "unit labor costs q/q": { seriesId: "ULCNFB", displayMode: "qoq-annualized", relatedTickers: ["SPY", "^TNX"] },
};

/** Other countries' releases Gloom Cloud serves a series for, by country and normalized title. */
const COUNTRY_SERIES_MAP: Record<string, Record<string, FredMapping>> = {
  // TurkStat's CPI, published as percent changes; the related ticker is the US-listed MSCI Turkey ETF.
  TR: {
    "cpi y/y": { seriesId: "TURCPIYOY", displayMode: "level", relatedTickers: ["TUR"] },
    "cpi m/m": { seriesId: "TURCPIMOM", displayMode: "level", relatedTickers: ["TUR"] },
  },
};

/**
 * An event title as the map is keyed: lower case, MoM, YoY and QoQ written m/m, y/y and q/q, "Inflation Rate" as
 * CPI ("Core Inflation Rate YoY" is "core cpi y/y"), and the estimate a release is (Adv, Prel, 2nd Est, Final) left
 * off the end, as the one before it is ("Prelim", "Final") left off the front by `resolveFredMapping`.
 */
function canonicalTitle(title: string): string {
  return title.toLowerCase().trim().replace(/\s+/g, " ")
    .replace(/\bmom\b/g, "m/m").replace(/\byoy\b/g, "y/y").replace(/\bqoq\b/g, "q/q")
    .replace(/^(core )?inflation rate\b/, (_whole, core: string | undefined) => `${core ?? ""}cpi`)
    .replace(/ (?:adv|advance|prel|prelim|2nd est|3rd est|final|revised|flash)$/, "");
}

/** An indicator id (`us-core-inflation-rate-yoy`) as a title: its country left off, its words spaced. */
function indicatorTitle(indicatorId: string, country: string): string | null {
  const prefix = `${country.toLowerCase()}-`;
  return indicatorId.startsWith(prefix) ? indicatorId.slice(prefix.length).replace(/-/g, " ") : null;
}

function mappingOf(map: Record<string, FredMapping>, title: string): FredMapping | null {
  const normalized = canonicalTitle(title);
  if (map[normalized]) return map[normalized]!;
  // Fuzzy: try removing common prefixes
  for (const prefix of ["final ", "prelim ", "revised ", "flash ", "advance "]) {
    const stripped = normalized.startsWith(prefix) ? normalized.slice(prefix.length) : null;
    if (stripped && map[stripped]) return map[stripped]!;
  }
  // Substring matching can replace an unknown release with a different metric.
  return null;
}

/**
 * The series a calendar row's history is read from: by its title, else by its indicator id, which is the same for
 * every release of an indicator whatever the title of the feed it came from.
 */
export function resolveFredMapping(eventTitle: string, country: string, indicatorId?: string | null): FredMapping | null {
  // Otherwise only US events have FRED data
  const map = COUNTRY_SERIES_MAP[country] ?? (country === "US" || country === "USD" ? SERIES_MAP : null);
  if (!map) return null;
  const byId = indicatorId ? indicatorTitle(indicatorId, country === "USD" ? "US" : country) : null;
  return mappingOf(map, eventTitle) ?? (byId ? mappingOf(map, byId) : null);
}

export function projectFredHistory(observations: readonly DatedObservation[], mapping: FredMapping) {
  return applyTransform(observations, mapping.displayMode);
}

export function fredHistoryUnits(mapping: FredMapping, rawUnits: string): string {
  if (mapping.displayMode === "yoy") return "Percent change from year ago";
  if (mapping.displayMode === "mom") return "Percent change from previous month";
  if (mapping.displayMode === "qoq-annualized") return "Percent change, annualized";
  if (mapping.displayMode === "change") return `${rawUnits} change from previous period`;
  return rawUnits;
}
