import { expect, test } from "bun:test";
import { mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { lookUpFilePositions } from "../../plugins/builtin/portfolio/portfolio-list/positions-import/lookup";
import { createTestDataProvider } from "../../test-support/data-provider";
import { createTestTicker } from "../../test-support/ticker";
import { createDefaultConfig } from "../../types/config";
import type { InstrumentSearchResult } from "../../types/instrument";
import type { TickerRecord } from "../../types/ticker";
import { parsePositionsFile } from "./parse";
import { applyPositionsImportPlan, buildPositionsImportPlan, replaceRefusal } from "./plan";

const current = { parsePositionsFile, lookUpFilePositions, buildPositionsImportPlan, applyPositionsImportPlan, replaceRefusal };
const portfolio = { id: "main", name: "Main", currency: "USD" };
const config = { ...createDefaultConfig(":memory:"), portfolios: [portfolio] };
const hit = (symbol: string, exchange: string, currency: string): InstrumentSearchResult =>
  ({ symbol, exchange, currency, name: symbol, type: "EQUITY", providerId: "test" });
const msft = hit("MSFT", "NASDAQ", "USD");
const securities = [
  ["JP3756600007", hit("NTDOF", "OTC", "USD"), hit("7974", "JPX", "JPY")],
  ["IE00B4L5Y983", hit("IWDA", "AMS", "USD"), hit("IWDA", "LSE", "USD")],
  ["US0378331005", hit("APC", "XETRA", "EUR"), hit("AAPL", "NASDAQ", "USD")],
] as const;

// Every generated file describes one compatible group plus an independent position.
// Each mask keeps a different subset of symbol, ISIN and exchange.
function* files(count: number) {
  let seed = 0x7f4a7c15;
  const draw = (n: number) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return Math.floor(seed / 2 ** 32 * n);
  };
  for (let i = 0; i < count; i++) {
    const [isin, first, second] = securities[draw(securities.length)]!;
    const named = draw(2) ? first : second;
    const home = draw(3);
    const listings = [first, second].map((row, index) => ({ ...row, homeListing: index === home }));
    const found = listings.filter(() => draw(2));
    const quotes = listings.filter(() => draw(2));
    const saved: TickerRecord[] = [];
    for (const row of listings) {
      const state = draw(3);
      if (!state) continue;
      const symbol = saved.some((item) => item.metadata.ticker === row.symbol) ? `${row.symbol}:${row.exchange}` : row.symbol;
      saved.push(createTestTicker(symbol, row.name, {
        isin, exchange: row.exchange, currency: row.currency, portfolios: state === 2 ? ["main"] : [],
        positions: state === 2 ? [5, 3].map((shares, j) => ({
          portfolio: "main", broker: "manual", shares, avgCost: 90 + j * 20, currency: row.currency,
          costFxSource: "manual", costFxRate: 1.1 + j / 10, costFxCurrency: row.currency === "USD" ? "EUR" : "USD",
        })) : [],
      }));
    }
    const masks = Array.from({ length: 2 + draw(2) }, () => i % 8 ? [1, 2, 3, 5, 6, 7][draw(6)]! : 2);
    const lines = masks.map((mask, index) => [
      mask & 1 ? named.symbol : "", mask & 2 ? isin : "", mask & 4 ? named.exchange : "",
      index ? [3, -5, -2, 4][draw(4)] : 5,
    ].join(","));
    if (draw(2)) lines.reverse();
    const csv = ["Symbol,ISIN,Exchange,Shares", ...lines, "MSFT,,NASDAQ,2"].join("\n");
    yield { csv, isin, saved, found, quotes, bare: masks.every((mask) => mask === 2), mode: draw(2) ? "merge" as const : "replace" as const };
  }
}

type Sample = ReturnType<typeof files> extends Generator<infer T> ? T : never;
const key = (ticker: TickerRecord) => `${ticker.metadata.ticker.split(":")[0]}:${ticker.metadata.exchange}`;
function lots(records: TickerRecord[]) {
  return Object.fromEntries(records.filter((item) => item.metadata.portfolios.includes("main"))
    .map((item) => [key(item), item.metadata.positions] as const));
}

async function run(api: typeof current, sample: Sample) {
  const { csv, isin, found, quotes, mode } = sample;
  const saved = structuredClone(sample.saved);
  const holdings = saved.filter((item) => item.metadata.portfolios.includes("main"));
  const byKey = new Map(saved.map((item) => [item.metadata.ticker, item]));
  const dataProvider = createTestDataProvider({
    search: async (query) => query === isin ? found : [...quotes, msft].filter((row) => row.symbol === query.split(":")[0]),
  });
  const file = api.parsePositionsFile(csv, new Date("2025-02-01"));
  const { resolutions } = await api.lookUpFilePositions(file.positions, {
    dataProvider, store: {
      loadTicker: async (key) => byKey.get(key) ?? null,
      loadAllTickers: async () => saved,
      createTicker: async (metadata) => ({ metadata }),
      saveTicker: async () => { throw new Error("Lookup wrote a ticker"); },
      deleteTicker: async () => { throw new Error("Lookup deleted a ticker"); },
    },
  });
  const plan = api.buildPositionsImportPlan({ file, portfolio, mode, holdings, resolutions });
  const blocked = !!plan.error || (mode === "replace" && !!api.replaceRefusal(plan));
  if (!blocked) {
    const result = api.applyPositionsImportPlan(plan, { portfolioId: "main", config, holdings, current: (key) => byKey.get(key) });
    for (const item of result.tickers) byKey.set(item.metadata.ticker, item);
  }
  const group = plan.rows.find((row) => row.lines.length === csv.split("\n").length - 2);
  const complete = group && key(group.ticker);
  return { lots: lots([...byKey.values()]), blocked, complete, pending: plan.choices.length, skips: plan.skipped.map((r) => r.kind) };
}

// PR verification has fetched the base into FETCH_HEAD. Locally an exported
// base tree with dependencies can be supplied for a larger differential run.
async function baseline(root: string): Promise<typeof current> {
  const parse = await import(join(root, "src/portfolio/positions-import/parse.ts"));
  const plan = await import(join(root, "src/portfolio/positions-import/plan.ts"));
  const lookup = await import(join(root, "src/plugins/builtin/portfolio/portfolio-list/positions-import/lookup.ts"));
  return { ...parse, ...plan, ...lookup };
}

test("generated listing groups cannot write partial totals for new or held listings", async () => {
  let temp: string | undefined;
  try {
    let root = process.env.POSITIONS_IMPORT_BASE;
    if (!root && process.env.GITHUB_ACTIONS && process.env.GITHUB_EVENT_NAME === "pull_request") {
      root = temp = await mkdtemp(join(tmpdir(), "positions-base-"));
      await Bun.$`git archive FETCH_HEAD src package.json plugin-manifest.json | tar -xf - -C ${root}`.quiet();
      await symlink(resolve("node_modules"), join(root, "node_modules"), "dir");
    }
    const base = root ? await baseline(root) : undefined;
    const count = Number(process.env.POSITIONS_IMPORT_CASES ?? 96);
    const differences = new Map<string, number>();
    const failures = [];
    let bareFiles = 0;
    for (const sample of files(count)) {
      if (sample.bare) bareFiles++;
      const before = lots(sample.saved);
      const actual = await run(current, sample);
      const reference = base && await run(base, sample);
      if (sample.bare && reference && !Bun.deepEquals(actual, reference)) {
        failures.push({ sample, actual, reference, listing: "bare" });
      }
      // Every successful import must still include the independent MSFT row.
      if (!actual.blocked && actual.lots["MSFT:NASDAQ"]?.[0]?.shares !== 2) {
        failures.push({ sample, actual, reference, listing: "MSFT" });
      }
      for (const listing of new Set([...Object.keys(before), ...Object.keys(actual.lots)])) {
        if (listing === "MSFT:NASDAQ") continue;
        const original = before[listing];
        const after = actual.lots[listing];
        if (Bun.deepEquals(original, after) || actual.complete === listing) continue;
        if (reference ? !Bun.deepEquals(reference.lots[listing], after) : original && after) {
          failures.push({ sample, actual, reference, listing });
        }
      }
      if (reference && count > 96) {
        const changed = Object.keys(before).filter((k) => !Bun.deepEquals(reference.lots[k], actual.lots[k]));
        let kind = "same";
        if (actual.blocked !== reference.blocked) kind = actual.blocked ? "replace refused" : "replace accepted";
        else if (changed.length) kind = changed.every((k) => Bun.deepEquals(before[k], actual.lots[k]))
          ? "kept holding" : "all rows resolved";
        else if (!Bun.deepEquals(actual.lots, reference.lots)) {
          const added = Object.keys(actual.lots).some((k) => !(k in reference.lots));
          const omitted = Object.keys(reference.lots).some((k) => !(k in actual.lots));
          kind = added && omitted ? "different new listing" : added ? "added new listing" : omitted ? "omitted new listing" : "different new total";
        } else if (actual.pending !== reference.pending) kind = actual.pending > reference.pending ? "more choices" : "fewer choices";
        else if (!Bun.deepEquals(actual.skips, reference.skips)) kind = "skips only";
        differences.set(kind, (differences.get(kind) ?? 0) + 1);
      }
    }
    if (count > 96) console.log({ count, bareFiles, differences, failures: failures.length });

    expect(failures.slice(0, 1)).toEqual([]);
  } finally {
    if (temp) await rm(temp, { recursive: true, force: true });
  }
}, 300_000);
