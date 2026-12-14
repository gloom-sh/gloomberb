import { formatNumber } from "../../../../utils/format";
import type { SeriesDefinition } from "../../../../series/types";
import type { StatDef } from "./defs";
import { macroSeries } from "./series";
import { STATS } from "./stats";

interface Market {
  value: string;
  label: string;
  aliases?: string[];
  publisher: string;
  labour?: string;
  output?: string;
  bank?: string;
  instrument?: string;
}

const markets: Market[] = [
  { value: "AU", label: "Australia", publisher: "ABS", bank: "Reserve Bank of Australia", instrument: "Cash rate target" },
  { value: "EA", label: "Euro area", aliases: ["eurozone", "euro zone"], publisher: "Eurostat", bank: "ECB", instrument: "Deposit rate" },
  { value: "FR", label: "France", publisher: "INSEE" },
  { value: "GB", label: "United Kingdom", aliases: ["UK", "britain"], publisher: "ONS", bank: "Bank of England", instrument: "Bank Rate" },
  { value: "JP", label: "Japan", publisher: "Statistics Bureau of Japan", output: "Cabinet Office of Japan", bank: "Bank of Japan", instrument: "Call rate target" },
  { value: "CA", label: "Canada", publisher: "StatCan", bank: "Bank of Canada", instrument: "Overnight target" },
  { value: "CN", label: "China", publisher: "NBS", bank: "PBOC", instrument: "1Y loan prime rate" },
  { value: "HK", label: "Hong Kong", publisher: "C&SD", bank: "HKMA", instrument: "Base Rate" },
  { value: "SG", label: "Singapore", publisher: "SingStat", labour: "Ministry of Manpower" },
];

export const countryOptions = [
  { value: "US", label: "United States", aliases: ["United States"] },
  ...markets.map(({ value, label, aliases }) => ({ value, label, aliases: [label, ...(aliases ?? [])] })),
];

export const countrySeries: SeriesDefinition[] = [];
const boards = new Map<string, StatDef[]>();

for (const market of markets) {
  const { value, label, aliases, publisher, labour, output, bank, instrument } = market;
  const stats: StatDef[] = [];
  function add(id: string, shortLabel: string, category: StatDef["category"], frequency: "monthly" | "quarterly" | "daily",
    source: string, keywords: string, name = shortLabel) {
    const key = `${value.toLowerCase()}-${id}`;
    const series = macroSeries(key, `${label} ${name}`, "%", source, keywords, frequency);
    series.tags = [...(series.tags ?? []), ...(aliases ?? [])];
    countrySeries.push(series);
    stats.push({
      id, shortLabel, label: series.name, category, seriesId: series.id,
      macro: { publisher: source, frequency }, transform: "level", axisUnit: "%",
      direction: category === "growth" ? "higher-is-good" : category === "rates" ? "neutral" : "higher-is-bad",
      formatValue: number => `${formatNumber(number, frequency === "daily" ? 2 : 1)}%`,
      staleAfterMs: (frequency === "monthly" ? 115 : frequency === "quarterly" ? 260 : 14) * 86_400_000,
      note: name, keywords: series.tags, reference: null,
    });
  }
  add("cpi-yoy", "CPI y/y", "inflation", "monthly", publisher, "inflation consumer price index",
    value === "EA" ? "CPI (HICP) y/y" : value === "HK" ? "composite CPI y/y" : "CPI y/y");
  add("unemployment", "Unemployment", "labor", value === "FR" || value === "SG" ? "quarterly" : "monthly",
    labour ?? publisher, "jobs labour labor jobless", value === "CN" ? "surveyed urban unemployment rate" : "unemployment rate");
  add("gdp-qoq", "GDP q/q", "growth", "quarterly", output ?? publisher, "growth gross domestic product qoq", "real GDP growth q/q");
  if (bank && instrument) {
    if (value === "CN") add("lpr", instrument, "rates", "daily", bank, "LPR interest");
    else add("policy-rate", instrument, "rates", "daily", bank, value === "EA" ? "interest France FR" : "interest", `policy rate (${instrument})`);
  }
  boards.set(value, stats);
}

// France shares the euro area's deposit rate and its chart.
const depositRate = boards.get("EA")?.find(stat => stat.category === "rates");
if (depositRate) boards.get("FR")?.push(depositRate);

export function countryStats(country: string): readonly StatDef[] {
  return boards.get(country) ?? STATS;
}
