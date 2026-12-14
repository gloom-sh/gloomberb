import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { getLoadablePlugins } from "../catalog";
import { SeriesRegistry, seriesExpression } from "../../series/registry";
import { parseSeriesExpression } from "./equities/chart-composer/series-expression";
import { parseFormulaExpression } from "./equities/chart-composer/formula";
import { findCatalogSeries } from "../../cli/series-search";
import { catalogRowsFromEntries, filterCatalogRows } from "./equities/chart-composer/catalog-inventory";
import { SERIES_INVENTORY } from "./series-inventory";

const BUILTIN_DIR = import.meta.dir;
/** What drawing a chart looks like in a module's source. */
const CHART_USE = /\b(?:CompositeChart|StaticChartSurface|CurveSurface|ScatterChartSurface|TrailChartSurface|PriceSparkline|MetricTreemapSurface|SeriesDetailChart|Surface3DChart)\b|\bstaticSeries\(/;
/** Folders that hold shared or bundle wiring rather than a domain module. */
const NOT_MODULES = new Set(["shared", "composite"]);
/** Top-level built-in folders that are a module themselves rather than a domain container. */
const DIRECT_MODULES = new Set(["cloud"]);
/** The public bodies built-in series may name as their publisher. */
// Ember publishes open energy data under CC-BY-4.0, whose attribution the day-ahead series carry; EEX is
// the EU ETS common auction platform, which publishes the auction results; the BIS publishes the central
// bank policy rates the policy-rate series chart outside the US and the euro area; GIE AGSI+ is the
// storage operators' transparency platform, which asks to be named as the source of its data; IMF
// PortWatch publishes the chokepoint transits, and the IMF's terms ask for attribution; TurkStat, Türkiye's
// statistics institute, compiles the Turkish CPI the central bank republishes. DefiLlama publishes the open
// DeFi TVL data whose measure the total is, which CRYP's DeFi tab already names as its source. TSA, the U.S.
// Transportation Security Administration, publishes the daily checkpoint travel numbers. DTCC's swap data
// repository publishes the public CDS trade reports whose daily medians the CDX and sovereign CDS series are,
// as `fn SOVR` and `fn CDX` name their source.
const PUBLISHERS = new Set(["FRED", "BIS", "EIA", "CFTC", "FINRA", "Bundesbank", "Bank of England", "Japan Ministry of Finance", "Bank of Canada", "Banxico", "Tesouro Nacional", "ECB", "U.S. Treasury", "SEC", "Ember", "EEX", "GIE AGSI+", "IMF PortWatch", "TurkStat", "IBGE", "NAHB", "MAS", "DefiLlama", "TSA", "DTCC",
  "ABS", "Eurostat", "INSEE", "ONS", "Statistics Bureau of Japan", "Cabinet Office of Japan", "StatCan", "Reserve Bank of Australia", "Bank of Japan", "Ministry of Manpower",
  "Bank of Korea", "C&SD", "Enterprise Singapore", "General Administration of Customs", "HKMA", "Korea Customs Service", "Land Registry", "NBS", "PBOC", "Rating and Valuation Department", "SingStat", "Singapore Economic Development Board", "Taiwan Ministry of Finance",
  "ADP Research Institute", "Bureau of Economic Analysis", "Bureau of Economic Analysis and Census Bureau", "Bureau of Labor Statistics", "Cboe", "Census Bureau", "Department of Labor", "European Central Bank", "Federal Reserve Bank of New York", "Federal Reserve Bank of St. Louis", "Federal Reserve Board", "Freddie Mac", "Freddie Mac and Federal Reserve Board", "International Monetary Fund", "National Association of Realtors", "OECD", "U.S. Energy Information Administration", "University of Michigan", "ICE Data Indices", "ICE Futures Europe"]);
const SAMPLE_INPUTS = { ticker: "AAPL", option: "AAPL260618C00200000", crypto: "BTC-USD" } as const;

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sourceFiles(path);
    return /\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name) ? [path] : [];
  });
}

function chartModules(): string[] {
  const modules: string[] = [];
  for (const name of readdirSync(BUILTIN_DIR)) {
    if (NOT_MODULES.has(name)) continue;
    const path = join(BUILTIN_DIR, name);
    if (!statSync(path).isDirectory()) continue;
    if (DIRECT_MODULES.has(name)) {
      if (sourceFiles(path).some((file) => CHART_USE.test(readFileSync(file, "utf8")))) modules.push(name);
      continue;
    }
    for (const child of readdirSync(path)) {
      const childPath = join(path, child);
      if (statSync(childPath).isDirectory() && sourceFiles(childPath).some((file) => CHART_USE.test(readFileSync(file, "utf8")))) {
        modules.push(`${name}/${child}`);
      }
    }
  }
  return modules.sort();
}

function matches(pattern: string, id: string): boolean {
  return pattern.endsWith("*") ? id.startsWith(pattern.slice(0, -1)) : id === pattern;
}

function registerBuiltins() {
  const plugins = getLoadablePlugins();
  const registry = new SeriesRegistry({ pluginHosts: (id) => plugins.find((plugin) => plugin.id === id)?.hosts });
  const errors: string[] = [];
  for (const plugin of plugins) {
    for (const definition of plugin.series ?? []) {
      try {
        registry.register(plugin.id, definition);
      } catch (error) {
        errors.push(error instanceof Error ? error.message : String(error));
      }
    }
  }
  return { registry, errors };
}

describe("built-in series inventory", () => {
  test("every module that draws a chart is audited, and every audited module exists", () => {
    const audited = new Set(SERIES_INVENTORY.map((entry) => entry.module));
    expect(chartModules().filter((module) => !audited.has(module))).toEqual([]);
    expect([...audited].filter((module) => !statSync(join(BUILTIN_DIR, module), { throwIfNoEntry: false })?.isDirectory()))
      .toEqual([]);
  });

  test("the audit and the registered series name each other", () => {
    const { registry, errors } = registerBuiltins();
    expect(errors).toEqual([]);
    const ids = registry.list().map((series) => series.definition.id);
    const patterns = SERIES_INVENTORY.flatMap((entry) => "series" in entry ? entry.series : []);
    const staticPatterns = SERIES_INVENTORY.flatMap((entry) => "series" in entry && !entry.runtime ? entry.series : []);
    expect(staticPatterns.filter((pattern) => !ids.some((id) => matches(pattern, id)))).toEqual([]);
    expect(ids.filter((id) => !patterns.some((pattern) => matches(pattern, id)))).toEqual([]);
  });

  test("CAT and CLI searches agree on chartable economic indicators and their publishers", () => {
    const { registry } = registerBuiltins();
    const rows = catalogRowsFromEntries(registry.catalog());
    const plugins = getLoadablePlugins();
    for (const [query, publisher, ids, frequency = "monthly"] of [
      ["australia cpi", "ABS", ["au-cpi-yoy"]],
      ["eurozone cpi", "Eurostat", ["ea-cpi-yoy"]],
      ["france unemployment", "INSEE", ["fr-unemployment"], "quarterly"],
      ["japan cpi", "Statistics Bureau of Japan", ["jp-cpi-yoy"]],
      ["UK GDP", "ONS", ["gb-gdp-qoq"], "quarterly"],
      ["Canada policy rate", "Bank of Canada", ["ca-policy-rate"], "daily"],
      ["Hong Kong GDP", "C&SD", ["hk-gdp-qoq"], "quarterly"],
      ["Singapore CPI", "SingStat", ["sg-cpi-yoy"]],
      ["china cpi", "NBS", ["cn-cpi-yoy"]],
      ["china pmi", "NBS", ["cn-pmi", "cn-non-mfg-pmi"]],
      ["china m2", "PBOC", ["cn-m2", "cn-m2-yoy"]],
      ["china home prices", "NBS", ["cn-new-homes", "cn-resale-homes"]],
      ["hong kong retail sales", "C&SD", ["hk-retail"]],
      ["singapore bank loans", "MAS", ["sg-loans"]],
    ] as const) {
      const cat = filterCatalogRows(rows, "all", query);
      const cli = findCatalogSeries(plugins, query);
      for (const id of ids) {
        const match = expect.objectContaining({ expression: `CAP:macro:${id}`, publisher, frequency });
        expect(cat, query).toContainEqual(match);
        expect(cli, query).toContainEqual(match);
      }
    }
  });

  test("every built-in series charts: its expression parses, once per input, and its publisher is a public body", () => {
    const { registry } = registerBuiltins();
    const seen = new Map<string, string>();
    const problems: string[] = [];
    for (const { definition } of registry.list()) {
      const template = seriesExpression(definition);
      const key = `${definition.input ?? ""}|${template}`;
      if (seen.has(key)) problems.push(`${definition.id} charts the same as ${seen.get(key)}`);
      seen.set(key, definition.id);
      const sample = definition.input ? template.replaceAll("{ticker}", SAMPLE_INPUTS[definition.input]) : template;
      // A formula of series (a crack spread) charts as one line.
      if (!parseSeriesExpression(sample) && !parseFormulaExpression(sample)) problems.push(`${definition.id}: ${sample} does not parse`);
      if (definition.publisher && !PUBLISHERS.has(definition.publisher)) problems.push(`${definition.id}: publisher ${definition.publisher}`);
      if (!definition.group) problems.push(`${definition.id} has no group`);
    }
    expect(problems).toEqual([]);
    // MAS's licence asks for its attribution wherever SORA is shown as MAS's: the catalog lists it beside the series.
    expect(registry.list().find(({ definition }) => definition.id === "fred:SORA")?.definition)
      .toMatchObject({ publisher: "MAS", limitation: expect.stringContaining("Singapore Open Data Licence") });
  });
});
