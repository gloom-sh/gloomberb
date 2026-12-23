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

const header = "Symbol,ISIN,Exchange,Shares,Price Currency,Cost Currency,Avg Cost";
const fileOf = (lines: string[]) => [header, ...lines, "MSFT,,NASDAQ,2,USD,USD,50"].join("\n");

// Keep both price-currency regressions in even the smallest comparison.
function* files(count: number) {
  const [isin, , aapl] = securities[2];
  const apple = { isin, saved: [], found: [aapl], quotes: [aapl], bare: false };
  const named = `AAPL,${isin},NASDAQ`;
  yield { ...apple, mode: "merge" as const, csv: fileOf([`${named},5,EUR,USD,`, `${named},-5,,USD,`]) };
  yield { ...apple, mode: "replace" as const, csv: fileOf([
    `${named},5,EUR,USD,200`, `${named},-5,EUR,USD,200`, `${named},5,,USD,100`,
  ]) };
  yield { ...apple, mode: "merge" as const, csv: fileOf([
    `${named},0.1,USD,USD,100`, `${named},0.2,USD,USD,100`, "AAPL,,NASDAQ,-0.3,USD,USD,100",
  ]) };
  let seed = 0x7f4a7c15;
  const draw = (n: number) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return Math.floor(seed / 2 ** 32 * n);
  };
  for (let i = 3; i < count; i++) {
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
    const masks = Array.from({ length: 1 + draw(3) }, () => i % 8 ? [1, 2, 3, 5, 6, 7][draw(6)]! : 2);
    // Include exact pair and triple cancellations as well as open fractions.
    const fractions = i % 5 === 0 ? (masks.length === 2 ? [0.1, -0.1] : [0.1, 0.2, -0.3])
      : i % 5 === 1 ? [0.125, -0.125, 0.375] : i % 5 === 2 ? [0.1, 0.2, -0.15] : null;
    const lines = masks.map((mask, index) => [
      mask & 1 ? named.symbol : "", mask & 2 ? isin : "", mask & 4 ? named.exchange : "",
      fractions ? fractions[index] : index ? [3, -5, -2, 4][draw(4)] : 5,
      i % 8 ? ["", "", named.currency, "USD", "EUR"][draw(5)] : "",
      ["", "USD", "EUR", named.currency][draw(4)], ["", 100, 150, 200][draw(4)],
    ].join(","));
    if (draw(2)) lines.reverse();
    // A cost currency is a listing preference on main, even without a price.
    const bare = lines.every((line) => line.startsWith(`,${isin},,`) && !line.split(",")[4] && !line.split(",")[5]);
    yield { csv: fileOf(lines), isin, saved, found, quotes, bare, mode: draw(2) ? "merge" as const : "replace" as const };
  }
}

type Sample = ReturnType<typeof files> extends Generator<infer T> ? T : never;
const key = (ticker: TickerRecord) => `${ticker.metadata.ticker.split(":")[0]}:${ticker.metadata.exchange}`;
function lots(records: TickerRecord[]) {
  const held = records.filter((item) => item.metadata.portfolios.includes("main"));
  const result = Object.fromEntries(held.map((item) => [key(item), item.metadata.positions] as const));
  if (Object.keys(result).length !== held.length) throw new Error("Duplicate listing in portfolio");
  return result;
}

async function run(api: typeof current, sample: Sample) {
  const { csv, isin, found, quotes, mode } = sample;
  const saved = structuredClone(sample.saved);
  const holdings = saved.filter((item) => item.metadata.portfolios.includes("main"));
  const byKey = new Map(saved.map((item) => [item.metadata.ticker, item]));
  let searches = 0;
  const dataProvider = createTestDataProvider({
    search: async (query) => {
      searches += 1;
      return query === isin ? found : [...quotes, msft].filter((row) => row.symbol === query.split(":")[0]);
    },
  });
  const file = api.parsePositionsFile(csv, new Date("2025-02-01"));
  const { resolutions } = await api.lookUpFilePositions(file.positions, {
    dataProvider, skippedRows: file.skipped, store: {
      loadTicker: async (key) => byKey.get(key) ?? null,
      loadAllTickers: async () => saved,
      createTicker: async (metadata) => ({ metadata }),
      saveTicker: async () => { throw new Error("Lookup wrote a ticker"); },
      deleteTicker: async () => { throw new Error("Lookup deleted a ticker"); },
    },
  });
  const plan = api.buildPositionsImportPlan({ file, portfolio, mode, holdings, resolutions });
  const blocked = !!plan.error || (mode === "replace" && !!api.replaceRefusal(plan));
  const writes: string[] = [];
  if (!blocked) {
    const result = api.applyPositionsImportPlan(plan, { portfolioId: "main", config, holdings, current: (key) => byKey.get(key) });
    for (const item of result.tickers) {
      writes.push(key(item));
      byKey.set(item.metadata.ticker, item);
    }
  }
  const reason = plan.error || (blocked && api.replaceRefusal(plan))
    || plan.skipped.find((row) => row.line < csv.split("\n").length)?.reason;
  const destinations = plan.rows.filter((row) => key(row.ticker) !== independent).map((row) => ({
    listing: key(row.ticker), currency: row.ticker.metadata.currency, lines: row.lines, shares: row.shares, unchanged: row.unchanged,
  }));
  const resolved = new Set(file.positions.filter((row) => row.symbol !== "MSFT").map((row) => {
    const result = resolutions.get(row.lookupSymbol);
    if (!result || !("ticker" in result)) return null;
    const listing = key(result.ticker);
    if (result.isinFallback && !sample.saved.some((item) => item.metadata.isin === row.isin && key(item) === listing)) return null;
    const currency = result.ticker.metadata.currency;
    return contradiction(csv, { listing, currency, lines: row.lines }) ? null : listing;
  }));
  return { searches, lots: lots([...byKey.values()]), blocked, reason, destinations, writes: writes.sort(),
    allLookedUp: !file.skipped.length, oneListing: resolved.size === 1 && !resolved.has(null),
    pending: plan.choices.length, skips: plan.skipped.map((r) => r.kind) };
}

const independent = "MSFT:NASDAQ";
type Outcome = Awaited<ReturnType<typeof run>>;

// A preserved holding alone cannot distinguish an unchanged plan from a
// refusal. Compare the preview decision and the writes returned by apply.
function sameImport(a: Outcome, b: Outcome) {
  const decisions = (result: Outcome) => result.destinations.map(({ listing, shares, unchanged }) =>
    ({ listing, shares, unchanged }));
  return a.blocked === b.blocked && (a.blocked || Bun.deepEquals(decisions(a), decisions(b)))
    && Bun.deepEquals(a.writes, b.writes) && Bun.deepEquals(a.lots, b.lots);
}

function security(state: Outcome["lots"]) {
  const { [independent]: msft, ...positions } = state;
  return positions;
}

// The generated fixtures use plain symbols, Nasdaq venue aliases and major
// currencies. Check the original CSV directly, independently of both parsers.
function contradiction(csv: string, destination: Pick<Outcome["destinations"][number], "listing" | "currency" | "lines">) {
  const [symbol, venue] = destination.listing.split(":");
  const lines = csv.split("\n");
  for (const line of destination.lines) {
    const [ticker, , exchange, , price] = lines[line - 1]!.split(",");
    if (ticker && ticker !== symbol) return "wrong symbol";
    const requested = ["NDQ", "NAS", "NSQ"].includes(exchange!) ? "NASDAQ" : exchange;
    if (requested && requested !== venue) return "wrong venue";
    if (price && price !== destination.currency) return "wrong quote currency";
  }
  return null;
}

// Search has the ISIN, but no line of it on the exchange a row names.
function lacksVenue({ csv, found }: Sample) {
  return found.length > 0 && csv.split("\n").slice(1, -1).some((line) => {
    const [ticker, isin, exchange] = line.split(",");
    return !!ticker && !!isin && !!exchange && !found.some((row) => row.exchange === exchange);
  });
}

// Without a pick, a listing that search does not tie to a row's ISIN is only written when it is saved with that ISIN.
function unconfirmed({ csv, isin, found, saved }: Sample, destination: Outcome["destinations"][number]) {
  const [symbol, venue] = destination.listing.split(":");
  return destination.lines.some((line) => csv.split("\n")[line - 1]!.split(",")[1] === isin)
    && !found.some((row) => row.symbol === symbol && row.exchange === venue)
    && !saved.some((item) => item.metadata.isin === isin && key(item) === destination.listing);
}

// The generated quantities have at most three decimal places. Check every
// planned total independently in integer thousandths, including zero.
const thousandths = (line: string) => Math.round(Number(line.split(",")[3]) * 1000);

function wrongTotal(csv: string, destination: Outcome["destinations"][number]) {
  const lines = csv.split("\n");
  const sum = destination.lines.reduce((total, line) => total + thousandths(lines[line - 1]!), 0);
  return sum === 0 || destination.shares !== sum / 1000;
}

// Main can mistake 0.1 + 0.2 - 0.3 for a position. Replay a cancellation
// with integer quantities to verify the skip, other holdings and MSFT write.
async function checkCancellation(base: typeof current, sample: Sample, actual: Outcome, reference: Outcome) {
  const lines = sample.csv.split("\n").slice(1, -1);
  if (actual.skips.length !== lines.length || !actual.skips.every((kind) => kind === "netZero")
    || reference.skips.includes("netZero") || lines.reduce((sum, line) => sum + thousandths(line), 0) !== 0
    || lines.reduce((sum, line) => sum + Number(line.split(",")[3]), 0) === 0) return false;
  const scaled = lines.map((line) => {
    const cells = line.split(",");
    cells[3] = String(thousandths(line));
    return cells.join(",");
  });
  const result = await run(base, { ...sample, csv: fileOf(scaled) });
  return sameImport(result, actual) && result.reason === actual.reason && result.pending === actual.pending
    && Bun.deepEquals(result.skips, actual.skips);
}

// Count a file in every category it affects, including differences hidden by
// a Replace refusal. Compare the entire security across all its destinations.
function compare(sample: Sample, before: Outcome["lots"], actual: Outcome, reference: Outcome) {
  const kinds = new Set<string>();
  if (actual.blocked !== reference.blocked) kinds.add(actual.blocked ? "refused" : "accepted");
  if (actual.pending !== reference.pending) kinds.add(actual.pending > reference.pending ? "more choices" : "fewer choices");
  if (!Bun.deepEquals(actual.skips, reference.skips)) kinds.add("skips");
  if (!Bun.deepEquals(actual.lots[independent], reference.lots[independent])) kinds.add("MSFT");
  const after = security(actual.lots);
  const expected = security(reference.lots);
  for (const listing of new Set([...Object.keys(after), ...Object.keys(expected)])) {
    const a = after[listing];
    const b = expected[listing];
    if (Bun.deepEquals(a, b)) continue;
    if (before[listing]) kinds.add(Bun.deepEquals(before[listing], a) ? "kept holding" : "changed holding");
    else kinds.add(!a ? "omitted new listing" : !b ? "added new listing" : "changed new listing");
    if (!a || !b) {
      kinds.add("destination");
      continue;
    }
    kinds.add("lots");
    const shares = (rows: typeof a) => rows.reduce((sum, lot) => sum + lot.shares, 0);
    if (shares(a) !== shares(b)) kinds.add("shares");
    const cost = (rows: typeof a) => rows.map((lot) => [lot.avgCost, lot.currency]);
    if (!Bun.deepEquals(cost(a), cost(b))) kinds.add("cost");
    const fx = (rows: typeof a) => rows.map((lot) => [lot.costFxRate, lot.costFxCurrency, lot.costFxSource]);
    if (!Bun.deepEquals(fx(a), fx(b))) kinds.add("FX");
  }
  const matches = Bun.deepEquals(after, expected);
  const untouched = Bun.deepEquals(after, before) && !!actual.reason;
  if (!kinds.size) kinds.add("same");
  if (matches) {
    kinds.add("same security");
    return { kinds, valid: true };
  }
  if (untouched) {
    kinds.add("untouched with reason");
    for (const skip of actual.skips) kinds.add(`withheld: ${skip}`);
    return { kinds, valid: true };
  }
  // Main may have written a second listing in spite of a conflicting field.
  // Every other destination must still match in full, including its lots and FX.
  const changed = Object.keys({ ...after, ...expected }).filter((k) => !Bun.deepEquals(after[k], expected[k]));
  const rejected = !!actual.reason && changed.every((k) => {
    const destination = reference.destinations.find((row) => row.listing === k);
    const conflict = destination && contradiction(sample.csv, destination);
    if (!conflict || !Bun.deepEquals(after[k], before[k])) return false;
    kinds.add(conflict);
    return true;
  });
  return { kinds, valid: rejected };
}

// Main sometimes removes another held listing of a skipped ISIN. Only
// restore that exact holding, and only for a separately closed ISIN pair.
function protectOffsetIsin(sample: Sample, reference: Outcome, expected: Outcome["lots"]) {
  if (sample.mode !== "replace" || !reference.skips.includes("netZero")) return false;
  const pair = sample.csv.split("\n").slice(1, -1).filter((line) => line.split(",")[1] === sample.isin);
  if (pair.length !== 2 || thousandths(pair[0]!) + thousandths(pair[1]!) !== 0) return false;
  const matching = sample.saved.filter((item) => item.metadata.isin === sample.isin);
  const missing = Object.entries(lots(matching)).filter(([listing]) => !expected[listing]);
  for (const [listing, original] of missing) expected[listing] = original;
  return missing.length > 0;
}

// A second independent baseline for costs. Main rounds and nets by identifier
// before joining a symbol to an ISIN. Give main the very same amounts under a
// single identifier and require an exact match of the entire resulting portfolio.
async function checkCost(base: typeof current, sample: Sample, actual: Outcome, reference: Outcome) {
  const [destination] = actual.destinations;
  if (!destination || actual.destinations.length !== 1 || actual.skips.length || reference.blocked
    || reference.destinations.length !== 1 || reference.destinations[0]!.listing !== destination.listing
    || reference.destinations[0]!.shares !== destination.shares
    || contradiction(sample.csv, destination)) return null;
  const lines = sample.csv.split("\n").slice(1, -1).map((line) => line.split(","));
  if (!Bun.deepEquals(destination.lines, lines.map((_, i) => i + 2)) || !lines.every((line) => line[6])) return null;
  const [ticker, venue] = destination.listing.split(":");
  const normalized = lines.map(([, , , shares, , cost, avg]) =>
    [ticker, sample.isin, venue, shares, destination.currency, cost, avg].join(","));
  const onePass = await run(base, { ...sample, csv: fileOf(normalized) });
  const key = destination.listing;
  const corrected = onePass.lots[key];
  if (onePass.blocked || onePass.skips.length || onePass.destinations[0]?.listing !== key
    || !corrected || Bun.deepEquals(reference.lots[key], corrected) || !Bun.deepEquals(actual.lots[key], corrected)
    || onePass.destinations[0]?.unchanged !== destination.unchanged
    || actual.writes.includes(key) !== onePass.writes.includes(key)) return null;
  const pair = [...Map.groupBy(lines, (line) => line[1]).values()].find((group) => group.length === 2);
  if (!pair) return null;
  const [a, b] = pair.map((line) => Number(line[3]));
  const offset = a! + b! === 0;
  const causes = [offset ? "offset cost" : a! * b! < 0 ? "net cost" : "rounded cost"];
  // Normalizing identifiers can change which other holdings Replace removes.
  // Compare those with the original file. A skipped ISIN pair must protect
  // every matching holding even if main removed one of them.
  const expected = { ...reference.lots, [key]: corrected };
  if (protectOffsetIsin(sample, reference, expected)) causes.push("removed holding of offset ISIN");
  return Bun.deepEquals(actual.lots, expected) ? causes : null;
}

// Use integer nanoshare parts to write exact totals independently of either
// importer. Also reproduce the 15 significant digits in a main table export.
function* roundTrips(groups: number) {
  const [isin, , hit] = securities[2];
  const decimal = (units: bigint) => `${units / 1_000_000_000n}.${String(units % 1_000_000_000n).padStart(9, "0")}`;
  for (let i = 0; i < groups; i++) {
    const whole = [1_000_000, 1, 9_000_000, 100_000][i % 4]!;
    const parts = i === 1 ? [9_000_000_000_000_001n, 500_000_001n]
      : [BigInt(whole) * 1_000_000_000n, BigInt(1 + (123456788 + i * 7919) % 500_000_000)];
    if (i > 1 && i % 3 === 1) parts.push(1n);
    if (i % 3 === 2) parts.reverse();
    const sign = i % 5 === 1 ? "-" : "";
    const positions = parts.map((part, j) => ({
      portfolio: "main", broker: "manual", shares: Number(sign + decimal(part)),
      avgCost: 100 + (i % 2 ? 25 * j : 0), currency: "USD",
      costFxSource: "manual" as const, costFxRate: 0.8 + j / 10, costFxCurrency: "EUR",
    }));
    const total = positions.reduce((sum, lot) => sum + lot.shares, 0);
    const average = positions.reduce((sum, lot) => sum + lot.shares * lot.avgCost, 0) / total;
    const units = parts.reduce((a, b) => a + b);
    const edit = [1n, -1n, 10n, -10n, 100n, -100n][i % 6]!;
    const single = BigInt(whole) * 1_000_000_000n + BigInt(1 + i * 7919);
    // Include 17-digit inputs at the limit of binary double precision.
    const singleText = (value: bigint) => sign + decimal(value) + (i % 3 === 2 ? "7" : "");
    const line = (shares: string, cost?: number, id = "", venue = "NASDAQ") =>
      `AAPL,${id},${venue},${shares},USD,USD,${cost ?? ""}`;
    // Venue aliases form distinct sets that all resolve to AAPL. Interleave
    // the two identifiers and alternate which one the parser encounters first.
    const first = i % 2 ? "" : isin;
    const second = i % 2 ? isin : "";
    const large = String(whole + i);
    const small = i % 3 ? decimal(BigInt(1 + i * 7919)) : "0.1";
    const tenths = 1 + (i + 5) % 8;
    const interleaved = {
      threeSets: [line(large, 100, first), line(small, 100, second), line("-" + large, 100, first, "NDQ")],
      fourSets: [
        line(large, 100, first), line(small, 100, second), line("-" + large, 100, first, "NAS"),
        line("0.025", 100, second, "NSQ"), line("0.125", 100, first),
      ],
      // The first lookup nets to zero, so the planner visits it last.
      // Its set also has a later row with a blank price currency.
      splitSet: [
        line(large, 100, first), line(small, 100, second), line("-" + large, 100, first, "NDQ"),
        line("-" + large, 100, first), `AAPL,${first},NASDAQ,${large},,USD,100`,
      ],
      nearZero: [
        line(`0.${tenths}`, 100, first), line(`-0.${tenths + 1}00000000000000001`, 100, second),
        line("0.1", 100, first, "NDQ"),
      ],
    };
    const forms = {
      ...interleaved,
      lots: parts.map((part, j) => line(sign + decimal(part), positions[j]!.avgCost)),
      total: [line(sign + decimal(units), average)],
      exported: [line(total.toPrecision(15), Number(average.toPrecision(15)))],
      edited: [line(sign + decimal(units + edit), average)],
      // Splitting by venue must preserve the set's sum. Splitting by
      // identifier rounds each set before adding the two totals.
      venue: parts.map((part, j) => line(sign + decimal(part), positions[j]!.avgCost, isin, j ? "" : "NASDAQ")),
      identifiers: parts.map((part, j) => line(sign + decimal(part), undefined, j ? isin : "")),
      partial: parts.map((part) => line(sign + decimal(part))),
      partialEdit: [line(sign + decimal(units + edit))],
      single: [line(singleText(single), 100)],
      singleEdit: [line(singleText(single - edit), 100)],
    };
    for (const [form, rows] of Object.entries(forms)) {
      const held = form in interleaved ? [0.04, 0.06].map((shares, j) => ({ ...positions[j]!, shares, avgCost: 100 }))
        : form.startsWith("single") ? [{ ...positions[0]!, shares: Number(singleText(single)) }]
        : form.startsWith("partial") ? [positions[0]!, { ...positions[1]!, avgCost: undefined }, ...positions.slice(2)]
        : positions;
      const saved = [createTestTicker(hit.symbol, hit.name, {
        isin, exchange: hit.exchange, currency: hit.currency, portfolios: ["main"], positions: held,
      })];
      for (const mode of ["merge", "replace"] as const) {
        yield { sample: { csv: fileOf(rows), isin, saved, found: [hit], quotes: [hit], bare: false, mode }, form };
      }
    }
  }
}

// Rows that name a holding without importing it: a zero, a net-zero pair, an unreadable count, or
// identifiers that disagree. `expected` is worked out from each file's own parameters: the holdings
// left untouched, or the whole portfolio when the import is refused.
interface NamedSample extends Sample {
  pattern: string;
  /** Kinds of difference from main this file may show. None: it must match main. */
  fix?: string;
  refused: boolean;
  untouched: string[];
}

function* namedHoldings(rounds: number): Generator<NamedSample> {
  let seed = 0x2545f491;
  const draw = <T>(values: readonly T[]): T => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return values[Math.floor(seed / 2 ** 32 * values.length)]!;
  };
  const holding = (ticker: string, exchange: string, currency: string, extra: { isin?: string; cusip?: string } = {}) =>
    createTestTicker(ticker, ticker, {
      exchange, currency, ...extra, portfolios: ["main"],
      positions: [5, 3].map((shares, i) => ({ portfolio: "main", broker: "manual", shares, avgCost: 90 + i * 20, currency })),
    });
  const apple = { isin: "US0378331005", cusip: "037833100", wkn: "865985", row: hit("AAPL", "NASDAQ", "USD") };
  const nvidia = { isin: "US67066G1040", cusip: "67066G104", wkn: "918422", row: hit("NVDA", "NASDAQ", "USD") };
  const sap = { isin: "DE0007164600", cusip: undefined, wkn: "716460", row: hit("SAP", "XETRA", "EUR") };
  const tencent = { isin: "KYG875721634", rows: [hit("0700", "HKEX", "HKD"), hit("80700", "HKEX", "CNY")] };
  const coke = "US1912161007";
  const finish = (sample: Pick<NamedSample, "pattern" | "csv" | "isin" | "found" | "quotes" | "refused" | "fix"> & {
    held: TickerRecord[]; named: string[]; absentIsin?: string;
  }, mode: "merge" | "replace"): NamedSample => {
    const { held, named, absentIsin = draw([undefined, coke]), ...rest } = sample;
    // KO is in no file, so Replace removes it.
    const saved = [...held, holding("KO", "NYSE", "USD", { isin: absentIsin })];
    return {
      ...rest, saved, mode, bare: false,
      untouched: rest.refused || mode === "merge" ? saved.map(key) : named,
    };
  };
  for (let i = 0; i < rounds; i++) {
    for (const mode of ["merge", "replace"] as const) {
      // 1. A zero that resolves to a venue, beside a holding saved with or without one.
      {
        const { isin, row } = draw([apple, nvidia, { isin: "IE00B4L5Y983", row: hit("IWDA", "AMS", "USD") }]);
        // Some brokers only give the market a holding trades in.
        const exchange = draw(["", "", row.exchange === "NASDAQ" ? "US" : "", row.exchange]);
        const open = exchange !== row.exchange;
        const saved = draw([undefined, undefined, isin, "US5949181045"]);
        const symbol = draw(["", "", row.symbol]);
        const venue = draw([row.exchange, ""]);
        const quantity = draw([["0"], ["0"], ["5", "-5"]]);
        // A saved ISIN of another security rules a holding out, unless the row also names its symbol or venue.
        const named = !saved || saved === isin || !!symbol || !open;
        const unproven = open && !saved && !symbol;
        const csv = ["ClientAccountID,Symbol,ISIN,ListingExchange,Position,LevelOfDetail",
          ...quantity.map((shares, j) => `A${j},${symbol},${isin},${venue},${shares},SUMMARY`),
          "B,MSFT,,NASDAQ,2,SUMMARY"].join("\n");
        yield finish({
          pattern: "zero without a saved venue", csv, isin, found: [row], quotes: [row],
          refused: false,
          held: [holding(row.symbol, exchange, draw(["", "USD"]), { isin: saved })], absentIsin: coke,
          named: named ? [`${row.symbol}:${exchange}`] : [],
          // Main only knew whose the first line of a net-zero pair was, and stopped for the other.
          fix: mode === "replace" && unproven ? quantity.length === 1 ? "kept holding without a venue" : "went ahead and kept the holding" : undefined,
        }, mode);
      }
      // 2. A zero whose only currency column may be the account's.
      {
        const { isin, rows } = tencent;
        const saved = draw([undefined, undefined, isin]);
        const currency = draw(["CNY", "CNY", "HKD"]);
        const priced = draw([false, false, true]);
        const counters = draw([[rows[0]!], [rows[1]!], rows]);
        const other = draw([true, false]);
        const held = counters.map((row) => holding(row.symbol, row.exchange, row.currency, { isin: saved }));
        // HSBC is in Hong Kong too, but is no counter of this ISIN.
        if (other) held.push(holding("0005", "HKEX", "HKD"));
        const column = priced ? "PriceCurrency" : "Currency";
        const csv = [`ClientAccountID,Symbol,ISIN,ListingExchange,Position,${column},LevelOfDetail`,
          `A,,${isin},HKEX,0,${currency},SUMMARY`, "B,MSFT,,NASDAQ,2,USD,SUMMARY"].join("\n");
        const named = counters.filter((row) => saved || !priced || row.currency === currency);
        yield finish({
          pattern: "zero in the account's currency", csv, isin, found: rows, quotes: rows, refused: false,
          held, named: named.map((row) => `${row.symbol}:${row.exchange}`),
          fix: mode === "replace" && !saved && !priced && counters.some((row) => row.currency !== currency) ? "kept other counter" : undefined,
        }, mode);
      }
      // 3. One filled cell: an identifier with no readable count, or a footer.
      {
        const { isin, row } = draw([apple, nvidia, { isin: "KYG875721634", row: rows0700 }]);
        const saved = draw([undefined, isin]);
        const text = draw(["isin", "isin", "symbol", "listing", "footer"] as const);
        const count = draw(["--", "-", "", "4"]);
        const cell = text === "isin" ? isin : text === "symbol" ? row.symbol : text === "listing" ? `${row.symbol}:${row.exchange}`
          : draw(["Total", "Positions Total", "Grand total:", "Summe", "Figures are delayed.", "End of report", "2025-01-31", "Notes", "2025", "004512"]);
        const inSymbol = text !== "isin" || draw([true, false]);
        const line = text === "footer" ? `${cell},,` : inSymbol ? `${cell},,${count}` : `,${cell},${count}`;
        const csv = ["Symbol,ISIN,Shares", ...draw([[line, "MSFT,,2"], ["MSFT,,2", line]])].join("\n");
        const read = text !== "footer" && count === "4";
        // 0700 alone on a line reads like a year or a page.
        const unreadable = text !== "footer" && !read && !(cell === "0700" && !count);
        const known = `${row.symbol}:${row.exchange}`;
        yield finish({
          pattern: "one filled cell", csv, isin, found: [row], quotes: [row], refused: unreadable && mode === "replace",
          held: read ? [] : [holding(row.symbol, row.exchange, row.currency, { isin: saved })], named: read ? [] : unreadable ? [known] : [],
          fix: unreadable && (text !== "symbol" || row === rows0700) ? "refused unreadable count" : undefined,
        }, mode);
      }
      // 4. A CUSIP beside a symbol, for the same security or the other one held.
      {
        const agrees = draw([true, false]);
        const ids = draw(["cusip", "isin", "none"] as const);
        const on = draw(["both", "named", "other"] as const);
        const identity = (of: typeof apple, known: boolean) => !known || ids === "none" ? {} : { [ids]: of[ids] };
        const held = [
          holding("NVDA", "NASDAQ", "USD", identity(nvidia, on !== "other")),
          holding("AAPL", "NASDAQ", "USD", identity(apple, on !== "named")),
        ];
        const code = (agrees ? nvidia : apple).cusip;
        const split = draw([false, true]);
        const other = draw([false, true]);
        const refused = !agrees && ids !== "none";
        const csv = ["Symbol,CUSIP,Exchange,Shares,Avg Cost,Cost Currency",
          ...split ? [`NVDA,${draw(["", nvidia.cusip])},NASDAQ,3,100,USD`, `NVDA,${code},NASDAQ,5,100,USD`] : [`NVDA,${code},NASDAQ,8,100,USD`],
          // A row of the other security has a total the refused one could belong to.
          ...other ? [`AAPL,${draw(["", apple.cusip])},NASDAQ,4,100,USD`] : [],
          "MSFT,,NASDAQ,2,50,USD"].join("\n");
        yield {
          ...finish({
            pattern: "symbol beside a CUSIP", csv, isin: apple.isin, found: [apple.row], quotes: [apple.row, nvidia.row],
            refused: refused && mode === "replace", held, named: [], fix: refused ? "refused conflicting CUSIP" : undefined,
          }, mode),
          ...refused ? {} : { untouched: mode === "merge" ? [...other ? [] : ["AAPL:NASDAQ"], "KO:NYSE"] : [] },
        };
      }
      // 5. An ordinary row beside one of the same security that cannot be counted.
      {
        const { row, ...codes } = draw([apple, nvidia, sap]);
        const columns = ["symbol", "isin", "cusip", "wkn"] as const;
        const write = (ids: readonly string[], shares: string) =>
          [...columns.map((id) => !ids.includes(id) ? "" : id === "symbol" ? row.symbol : codes[id] ?? ""), shares].join(",");
        const counted = draw([["symbol"], ["isin"], ["symbol", "isin"], ["symbol", "cusip"], ["isin", "wkn"], columns]);
        const uncounted = draw([["symbol"], ["isin"], ["cusip"], ["wkn"], ["symbol", "isin"], columns]
          .filter((ids) => codes.cusip || ids[0] !== "cusip"));
        const count = draw(["--", "", "n/a", "4"]);
        const saved = draw([undefined, codes.isin]);
        const code = uncounted.length === 1 && (uncounted[0] === "cusip" || uncounted[0] === "wkn") ? uncounted[0] : undefined;
        // Two rows with a symbol or an ISIN and a count are a sum, and a WKN alone is as likely a year as a holding.
        const read = count === "4" && !code;
        const footer = code === "wkn" && !count;
        const proven = !code || code === "cusip" || counted.includes(code) || ((saved || counted.includes("isin")) && row === sap.row);
        const withheld = !read && !footer && (proven || count !== "4");
        // Even when the code names no known holding, KO could be it.
        const refused = mode === "replace" && !read && !footer;
        const lines = [write(counted, "4"), write(uncounted, count)];
        const csv = ["Symbol,ISIN,CUSIP,WKN,Shares", ...draw([lines, lines.toReversed()]), "MSFT,,594918104,870747,2"].join("\n");
        yield {
          ...finish({
            pattern: "a counted row beside an uncounted one", csv, isin: codes.isin, found: [row], quotes: [row], refused,
            held: [holding(row.symbol, row.exchange, row.currency, { isin: saved })], named: [],
            fix: withheld || refused ? "withheld partial total" : undefined,
          }, mode),
          ...withheld || refused ? {} : { untouched: mode === "merge" ? ["KO:NYSE"] : [] },
        };
      }
      // 6. An ordinary row of another account beside a zero.
      {
        const { isin, row } = draw([apple, nvidia]);
        const exchange = draw(["", "US", row.exchange, row.exchange]);
        const open = exchange !== row.exchange;
        const zero = `A,${draw(["", row.symbol])},${isin},${draw(["", row.exchange])},0,SUMMARY`;
        const counted = `B,${draw([`${row.symbol},`, `,${isin}`, `${row.symbol},${isin}`])},${row.exchange},4,SUMMARY`;
        const csv = ["ClientAccountID,Symbol,ISIN,ListingExchange,Position,LevelOfDetail",
          ...draw([[zero, counted], [counted, zero]]), "C,MSFT,,NASDAQ,2,SUMMARY"].join("\n");
        yield {
          ...finish({
            pattern: "a counted row beside a zero", csv, isin, found: [row], quotes: [row], refused: open && mode === "replace",
            held: [holding(row.symbol, exchange, "USD", { isin: draw([undefined, isin]) })], named: [],
            fix: exchange === "US" ? "refused a listing saved under its market" : undefined,
          }, mode),
          ...open ? {} : { untouched: mode === "merge" ? ["KO:NYSE"] : [] },
        };
      }
      // 7. An ordinary row of one counter beside a zero whose currency may be the account's.
      {
        const { isin, rows } = tencent;
        const saved = draw([undefined, isin]);
        const currency = draw(["CNY", "HKD"]);
        const counters = draw([[rows[1]!], rows]);
        const lines = [`A,,${isin},HKEX,0,${currency},SUMMARY`, "B,0700,,HKEX,4,HKD,SUMMARY"];
        const csv = ["ClientAccountID,Symbol,ISIN,ListingExchange,Position,Currency,LevelOfDetail",
          ...draw([lines, lines.toReversed()]), "C,MSFT,,NASDAQ,2,USD,SUMMARY"].join("\n");
        const other = finish({
          pattern: "a counted counter beside a zero", csv, isin, found: rows, quotes: rows, refused: false,
          held: counters.map((row) => holding(row.symbol, row.exchange, row.currency, { isin: saved })), named: ["80700:HKEX"],
          fix: mode === "replace" && !saved && currency === "HKD" ? "kept other counter" : undefined,
        }, mode);
        yield { ...other, untouched: other.untouched.filter((listing) => listing !== "0700:HKEX") };
      }
    }
  }
}
const rows0700 = hit("0700", "HKEX", "HKD");

// PR verification has fetched the base into FETCH_HEAD. Locally an exported
// base tree with dependencies can be supplied for a larger differential run.
async function baseline(root: string): Promise<typeof current> {
  const parse = await import(join(root, "src/portfolio/positions-import/parse.ts"));
  const plan = await import(join(root, "src/portfolio/positions-import/plan.ts"));
  const lookup = await import(join(root, "src/plugins/builtin/portfolio/portfolio-list/positions-import/lookup.ts"));
  return { ...parse, ...plan, ...lookup };
}

async function withBaseline(check: (base: typeof current | undefined) => Promise<void>) {
  let temp: string | undefined;
  try {
    let root = process.env.POSITIONS_IMPORT_BASE;
    if (!root && process.env.GITHUB_ACTIONS && process.env.GITHUB_EVENT_NAME === "pull_request") {
      root = temp = await mkdtemp(join(tmpdir(), "positions-base-"));
      await Bun.$`git archive FETCH_HEAD src package.json plugin-manifest.json | tar -xf - -C ${root}`.quiet();
      await symlink(resolve("node_modules"), join(root, "node_modules"), "dir");
    }
    await check(root ? await baseline(root) : undefined);
  } finally {
    if (temp) await rm(temp, { recursive: true, force: true });
  }
}

const count = Number(process.env.POSITIONS_IMPORT_CASES ?? 96);

test("generated listing groups protect partial totals and match main on resolved quantities and lot edits", async () => {
  await withBaseline(async (base) => {
    const differences = new Map<string, number>();
    const failures = [];
    let bareFiles = 0;
    let fractional = 0;
    let pairs = 0;
    let triples = 0;
    let strict = 0;
    let strictCosts = 0;
    for (const sample of files(count)) {
      if (sample.bare) bareFiles++;
      const units = sample.csv.split("\n").slice(1, -1).map(thousandths);
      if (units.some((value) => value % 1000)) {
        fractional++;
        if (units.reduce((a, b) => a + b) === 0) {
          if (units.length === 2) pairs++;
          if (units.length === 3) triples++;
        }
      }
      const before = lots(sample.saved);
      const actual = await run(current, sample);
      const reference = base && await run(base, sample);
      if (actual.blocked ? !actual.reason || !Bun.deepEquals(before, actual.lots) : actual.lots[independent]?.[0]?.shares !== 2) {
        failures.push({ sample, actual, reference, listing: "MSFT" });
      }
      if (actual.destinations.some((row) => contradiction(sample.csv, row))) {
        failures.push({ sample, actual, reference, listing: "contradiction" });
      }
      if (actual.destinations.some((row) => wrongTotal(sample.csv, row))) {
        failures.push({ sample, actual, reference, listing: "share total" });
      }
      const elsewhere = lacksVenue(sample);
      if (elsewhere && actual.destinations.some((row) => unconfirmed(sample, row))) {
        failures.push({ sample, actual, reference, listing: "unconfirmed" });
      }
      if (!base || !reference) continue;
      // Main refused these rows. Now their listing waits to be confirmed, or its saved ISIN confirms it.
      if (elsewhere && reference.skips.includes("lookup")) {
        differences.set("ISIN found elsewhere", (differences.get("ISIN found elsewhere") ?? 0) + 1);
        continue;
      }
      if (!elsewhere && actual.searches !== reference.searches) failures.push({ sample, actual, reference, listing: "searches" });
      const { kinds, valid } = compare(sample, before, actual, reference);
      const cancellation = await checkCancellation(base, sample, actual, reference);
      if (cancellation) {
        kinds.add("fractional residue");
        if (sample.bare) kinds.add("bare residue");
        if (reference.blocked) kinds.add("residue blocked Replace");
        else if (reference.destinations.length) kinds.add("residue written");
        else kinds.add("residue pending or failed");
      }
      if (!cancellation && !actual.blocked && !Bun.deepEquals(actual.lots[independent], reference.lots[independent])) {
        failures.push({ sample, actual, reference, listing: independent });
      }
      // A grouped failure is now reported on every source line. Require the
      // same bare-ISIN decision and skip reasons regardless of repetition.
      if (!cancellation && sample.bare && (!Bun.deepEquals(actual.lots, reference.lots) || actual.pending !== reference.pending
        || actual.blocked !== reference.blocked || !Bun.deepEquals(new Set(actual.skips), new Set(reference.skips)))) {
        failures.push({ sample, actual, reference, listing: "bare" });
      }
      const nonzero = units.reduce((a, b) => a + b) !== 0 && !units.some((value) => units.includes(-value));
      // A set rejected at parse time for incompatible cost currencies
      // never reaches listing resolution on main.
      const resolved = actual.allLookedUp && reference.allLookedUp && actual.oneListing && nonzero;
      if (resolved) strict++;
      if ((resolved && !sameImport(actual, reference)) || (!valid && !cancellation)) {
        const protectedLots = { ...reference.lots };
        const causes = await checkCost(base, sample, actual, reference);
        if (causes) {
          if (resolved) strictCosts++;
          for (const cause of causes) kinds.add(cause);
        } else if (!resolved && protectOffsetIsin(sample, reference, protectedLots) && Bun.deepEquals(actual.lots, protectedLots)) {
          kinds.add("removed holding of offset ISIN");
        } else {
          failures.push({ sample, actual, reference, resolved, kinds: [...kinds] });
        }
      }
      for (const kind of kinds) differences.set(kind, (differences.get(kind) ?? 0) + 1);
    }
    const reimports = new Map<string, number>();
    for (const { sample, form } of roundTrips(Math.ceil(count / 32))) {
      const original = lots(sample.saved);
      const actual = await run(current, sample);
      const reference = base && await run(base, sample);
      const [row] = actual.destinations;
      const skipped = form === "partialEdit" && actual.skips.includes("lookup");
      const closed = form === "nearZero" && actual.skips.length === 3 && actual.skips.every((kind) => kind === "netZero");
      const preserved = Bun.deepEquals(security(actual.lots), original);
      const consistent = skipped || closed ? !row && preserved && !!actual.reason
        : !actual.blocked && !actual.skips.length && row && row.unchanged === preserved;
      if (!actual.allLookedUp || !actual.oneListing || !consistent || (reference && !sameImport(actual, reference))
        || (reference && actual.searches !== reference.searches) || (!actual.blocked && actual.lots[independent]?.[0]?.shares !== 2)) {
        failures.push({ form, sample, actual, reference });
      }
      const outcome = skipped ? "skipped" : closed ? "closed" : row?.unchanged ? "kept" : "written";
      const key = `${form}: ${outcome}`;
      reimports.set(key, (reimports.get(key) ?? 0) + 1);
    }
    if (count > 96) console.log({
      count, bareFiles, fractional, pairs, triples, strict, strictCosts, differences, reimports, failures: failures.length,
    });

    expect(failures.slice(0, 2)).toEqual([]);
  });
}, 300_000);

test("a generated row that names a holding never deletes or misassigns it, and every other file matches main", async () => {
  await withBaseline(async (base) => {
    const outcomes = new Map<string, number>();
    const failures = [];
    for (const sample of namedHoldings(Math.ceil(count / 8))) {
      const before = lots(sample.saved);
      const actual = await run(current, sample);
      const reference = base && await run(base, sample);
      const wrong = [
        actual.blocked !== sample.refused && "decision",
        sample.untouched.some((listing) => !Bun.deepEquals(actual.lots[listing], before[listing])) && "holding",
        !sample.refused && actual.lots[independent]?.[0]?.shares !== 2 && "MSFT",
        // Whatever the file neither names nor imports goes in Replace.
        !sample.refused && sample.mode === "replace" && Object.keys(before).some((listing) => actual.lots[listing]
          && !sample.untouched.includes(listing) && !actual.destinations.some((row) => row.listing === listing)) && "absent holding",
        reference && !sample.fix && !(sameImport(actual, reference) && Bun.deepEquals(actual.skips, reference.skips)) && "main",
      ].filter(Boolean);
      if (wrong.length) failures.push({ wrong, sample, actual, reference });
      const same = reference && sameImport(actual, reference);
      const outcome = !reference ? "no base" : same ? Bun.deepEquals(actual.skips, reference.skips) ? "same" : "same lots, row reported"
        : `${sample.fix} (main ${reference.blocked ? "refused" : Object.keys(before).every((listing) => reference.lots[listing]) ? "wrote" : "deleted"})`;
      const label = `${sample.pattern}, ${sample.mode}: ${outcome}`;
      outcomes.set(label, (outcomes.get(label) ?? 0) + 1);
    }
    if (count > 96) console.log({ outcomes, failures: failures.length, wrong: Object.fromEntries(Map.groupBy(failures,
      (row) => `${row.sample.pattern}, ${row.sample.mode}: ${row.wrong.join()}`).entries().map(([k, v]) => [k, v.length])) });
    expect(failures.slice(0, 2)).toEqual([]);
  });
}, 300_000);

// Every way one row can fail to say what it holds: the identifiers it carries, its count and its exchange, beside
// what an ordinary row and the saved holding of the same security say, and what search answers: every listing, the
// home one alone, nothing, or an error. Microsoft is
// held and in every file. Coca-Cola is held and in none.
const APPLE = { symbol: "AAPL", isin: "US0378331005", cusip: "037833100", wkn: "865985", name: "Apple Inc." };
const MICROSOFT = { symbol: "MSFT", isin: "US5949181045", name: "Microsoft Corporation" };
type AppleField = keyof typeof APPLE;
const fields = Object.keys(APPLE) as AppleField[];
const problemTable = {
  flex: [false, true],
  problem: [...fields.map((field) => [field]), ...fields.flatMap((a, i) => fields.slice(i + 1).map((b) => [a, b]))],
  count: ["--", "n/a", "", "0", "4"],
  venue: ["", "NASDAQ", "Chi-X"],
  ordinary: [null, ["symbol"], ["isin"], ["symbol", "isin"], ["symbol", "cusip"], ["symbol", "name"], ["isin", "wkn"], fields] as (AppleField[] | null)[],
  savedId: ["none", "isin", "cusip"] as const,
  savedAt: ["", "SMART", "US", "NASDAQ", "XETRA", null],
  search: ["answers", "home", "nothing", "fails"] as const,
  other: ["symbol", "isin"] as const,
  mode: ["merge", "replace"] as const,
};
type ProblemCase = { [K in keyof typeof problemTable]: (typeof problemTable)[K][number] };
const problemCases = Object.values(problemTable).reduce((size, values) => size * values.length, 1);

function problemCase(index: number): ProblemCase | null {
  const picked = Object.fromEntries(Object.entries(problemTable).map(([dimension, values]) => {
    const value = values[index % values.length];
    index = Math.floor(index / values.length);
    return [dimension, value];
  })) as ProblemCase;
  // A Flex report has no WKN, and a security that is not held has no saved identifier.
  if (picked.flex && (picked.problem.includes("wkn") || (picked.ordinary?.includes("wkn") && picked.ordinary !== fields))) return null;
  if (picked.savedAt === null && picked.savedId !== "none") return null;
  // A name or six digits on a line of their own are a heading or a number.
  const lone = picked.problem.length === 1 && !picked.count && !picked.venue && !picked.flex;
  return lone && (picked.problem[0] === "name" || picked.problem[0] === "wkn") ? null : picked;
}

function problemFile({ flex, problem, count, venue, ordinary, other }: ProblemCase): string {
  const line = (of: Partial<typeof APPLE>, named: readonly string[], shares: string, account: string, exchange = "") => {
    const cell = (field: AppleField) => named.includes(field) ? of[field] ?? "" : "";
    return flex ? [account, cell("name"), cell("symbol"), cell("isin"), cell("cusip"), exchange, shares, "SUMMARY"].join(",")
      : [...(["name", "symbol", "isin", "cusip", "wkn"] as const).map(cell), exchange, shares].join(",");
  };
  return [
    flex ? "ClientAccountID,Description,Symbol,ISIN,CUSIP,ListingExchange,Position,LevelOfDetail" : "Name,Symbol,ISIN,CUSIP,WKN,Exchange,Shares",
    ...ordinary ? [line(APPLE, ordinary, "2", "A")] : [],
    line(APPLE, problem, count, "B", venue),
    line(MICROSOFT, [other], "3", "C"),
  ].join("\n");
}

const appleHome = { ...hit("AAPL", "NASDAQ", "USD"), name: APPLE.name, homeListing: true };
const appleAbroad = { ...hit("APC", "XETRA", "EUR"), name: APPLE.name };
const microsoft = { ...hit("MSFT", "NASDAQ", "USD"), name: MICROSOFT.name };

async function importProblem(api: typeof current, item: ProblemCase, csv: string, index: number) {
  const held = (row: InstrumentSearchResult, exchange: string, extra: { isin?: string; cusip?: string } = {}) => createTestTicker(row.symbol, row.name, {
    exchange, currency: row.currency, ...extra, portfolios: ["main"],
    positions: [5, 3].map((shares, i) => ({
      portfolio: "main", broker: "manual", shares, avgCost: 90 + i * 20, currency: row.currency,
      costFxSource: "manual" as const, costFxRate: 0.8 + i / 10, costFxCurrency: "GBP",
    })),
  });
  const coke = { ...hit("KO", "NYSE", "USD"), name: "Coca-Cola Company" };
  const saved = [
    ...item.savedAt === null ? [] : [held(item.savedAt === "XETRA" ? appleAbroad : appleHome, item.savedAt, item.savedId === "none" ? {} : { [item.savedId]: APPLE[item.savedId] })],
    held(microsoft, "NASDAQ"), held(coke, "NYSE", (index >> 5) % 2 ? { isin: "US1912161007" } : {}),
  ];
  const searches: string[] = [];
  const answer = (query: string) => {
    searches.push(query);
    if (query === APPLE.isin) {
      if (item.search === "fails") throw new Error("search unavailable");
      return item.search === "nothing" ? [] : item.search === "home" ? [appleHome] : [appleHome, appleAbroad];
    }
    if (query === MICROSOFT.isin) return [microsoft];
    return [appleHome, appleAbroad, microsoft, coke].filter((row) => row.symbol === query.split(":")[0]);
  };
  const byKey = new Map(saved.map((row) => [row.metadata.ticker, row]));
  const file = api.parsePositionsFile(csv, new Date("2025-02-01"));
  const { resolutions } = await api.lookUpFilePositions(file.positions, {
    dataProvider: createTestDataProvider({ search: async (query) => answer(query) }), skippedRows: file.skipped, store: {
      loadTicker: async (ticker) => byKey.get(ticker) ?? null,
      loadAllTickers: async () => saved,
      createTicker: async (metadata) => ({ metadata }),
      saveTicker: async () => { throw new Error("Lookup wrote a ticker"); },
      deleteTicker: async () => { throw new Error("Lookup deleted a ticker"); },
    },
  });
  const before = lots(structuredClone(saved));
  const plan = api.buildPositionsImportPlan({ file, portfolio, mode: item.mode, holdings: saved, resolutions });
  const refused = plan.error ?? (item.mode === "replace" ? api.replaceRefusal(plan) : null);
  if (!refused) {
    const result = api.applyPositionsImportPlan(plan, { portfolioId: "main", config, holdings: saved, current: (ticker) => byKey.get(ticker) });
    for (const row of result.tickers) byKey.set(row.metadata.ticker, row);
  }
  return {
    before, after: lots([...byKey.values()]), refused, searches, choosing: plan.choices.length > 0,
    written: refused ? [] : plan.rows.flatMap((row) => row.lines), skipped: plan.skipped.map((row) => `${row.line} ${row.kind}: ${row.reason}`),
  };
}

/** What is wrong with an import, from the file's own parameters. `unknowable` has a count but only a code that nothing ties to a security. */
function problemFaults(item: ProblemCase, { before, after, refused, written }: Awaited<ReturnType<typeof importProblem>>) {
  const { problem, count, venue, ordinary, savedAt, savedId, search } = item;
  const has = (field: AppleField) => problem.includes(field);
  const counted = count === "4";
  const uncounted = !counted && count !== "0";
  const line = ordinary ? 3 : 2;
  // What leads to a listing: its own ticker, what is saved with it, and the codes search has an answer for.
  const known = new Set<AppleField>(["symbol", ...search === "answers" || search === "home" ? ["isin" as const, "cusip" as const] : []]);
  if (savedAt !== null) known.add("name");
  if (savedAt !== null && savedId !== "none") known.add("isin").add("cusip");
  // An ordinary row that leads to one ties the rest of its cells to it, and the CUSIP inside an ISIN.
  if (ordinary?.some((field) => known.has(field))) for (const field of [...ordinary, "name" as const]) known.add(field);
  if (known.has("isin") || known.has("cusip")) known.add("isin").add("cusip");
  const tied = problem.some((field) => known.has(field));
  const leadsNowhere = (row: readonly AppleField[]) => !row.some((field) => known.has(field)) && row.some((field) => field !== "name");
  const lost = leadsNowhere(problem) || (!!ordinary && leadsNowhere(ordinary));
  const total = (listing: string) => after[listing]?.reduce((sum, row) => sum + row.shares, 0) ?? 0;
  const same = (listing: string) => Bun.deepEquals(after[listing], before[listing]);
  const faults: string[] = [];
  const full = (ordinary ? 2 : 0) + (counted ? 4 : 0);
  const mine = savedAt === null ? null : savedAt === "XETRA" ? "APC:XETRA" : `AAPL:${savedAt}`;
  for (const listing of Object.keys(after).filter((name) => /^(?:AAPL|APC):/.test(name))) {
    if (!same(listing) && total(listing) && (uncounted || total(listing) !== full)) {
      faults.push((!tied && counted) || (lost && listing !== mine) ? "unknowable" : "partial total");
    }
    if (listing !== mine && mine?.startsWith("AAPL:") && total(listing) && total(mine)) faults.push("held twice");
  }
  if (mine && !total(mine)) {
    // Another listing's ticker or venue, or a row that was imported, says nothing of the one abroad.
    const abroad = mine === "APC:XETRA" && (has("symbol") || venue === "NASDAQ" || written.includes(line));
    if (!abroad) faults.push("deleted");
  }
  // A code that leads nowhere could be Microsoft's too, unless its own row has a code to compare.
  const couldBeOther = [count === "0" ? [] : problem, ordinary ?? []].some((row) => leadsNowhere(row)
    && !(item.other === "isin" && (row.includes("isin") || row.includes("cusip"))));
  if (!refused && total("MSFT:NASDAQ") !== 3 && !couldBeOther) faults.push("other withheld");
  if (item.mode === "merge" && refused) faults.push("merge refused");
  if (item.mode === "merge" ? !same("KO:NYSE") : !refused && total("KO:NYSE")) faults.push("absent holding");
  // Keeping the line abroad of a security the file still names is no fault, nor is it one to let it go where the file names another line.
  const { "APC:XETRA": abroad, ...rest } = after;
  return { faults, couldBeOther, decided: abroad && same("APC:XETRA") ? rest : after };
}

test("a row that does not say what it holds never costs a holding, whatever else the file and search say", async () => {
  await withBaseline(async (base) => {
    const all = count >= problemCases;
    const [shard, shards] = (process.env.POSITIONS_IMPORT_SHARD ?? "0/1").split("/").map(Number) as [number, number];
    const tally = new Map<string, number>();
    const examples = new Map<string, unknown>();
    const failures = [];
    let ran = 0;
    // A step prime to the size of the table visits every value of every dimension.
    for (let i = shard; i < (all ? problemCases : count * 60); i += shards) {
      const index = all ? i : i * 7919 % problemCases;
      const item = problemCase(index);
      if (!item) continue;
      ran++;
      const csv = problemFile(item);
      const actual = await importProblem(current, item, csv, index);
      const { faults, couldBeOther, decided } = problemFaults(item, actual);
      const reference = base && await importProblem(base, item, csv, index);
      // What main imports right, this does too. Main takes an exchange it cannot place for another one, so it is right there by luck.
      const main = reference && !reference.refused && item.venue !== "Chi-X" && !couldBeOther ? problemFaults(item, reference) : null;
      if (main && !main.faults.length) {
        // Replace stops for a count it cannot read, even where main left the holding alone.
        if (actual.refused) faults.push(...item.count === "0" || item.count === "4" ? ["refused, main right"] : []);
        else if (!Bun.deepEquals(decided, main.decided) && !Bun.deepEquals(decided, reference!.after)) faults.push("differs, main right");
      }
      for (const fault of faults) {
        const label = `${fault}, ${item.mode}`;
        tally.set(label, (tally.get(label) ?? 0) + 1);
        const example = `${label}: ${item.flex ? "flex " : ""}${item.problem.join("+")} count ${JSON.stringify(item.count)}`;
        if (!examples.has(example)) examples.set(example, { item, csv, actual });
      }
      if (actual.refused && (item.count === "0" || item.count === "4")) tally.set(`(refused with a count, ${item.mode})`, (tally.get(`(refused with a count, ${item.mode})`) ?? 0) + 1);
      if (faults.some((fault) => fault !== "unknowable")) failures.push({ faults, item, csv, actual, reference });
    }
    if (count > 96) console.log({ ran, failures: failures.length, tally: Object.fromEntries([...tally].sort()) });
    if (process.env.POSITIONS_IMPORT_DUMP) await Bun.write(`${process.env.POSITIONS_IMPORT_DUMP}.${shard}`, failures.map((row) => JSON.stringify(row)).join("\n"));
    expect(failures.slice(0, 2)).toEqual([]);
  });
}, 1_200_000);
