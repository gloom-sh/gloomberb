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
  return { lots: lots([...byKey.values()]), blocked, reason, destinations, writes: writes.sort(),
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

// PR verification has fetched the base into FETCH_HEAD. Locally an exported
// base tree with dependencies can be supplied for a larger differential run.
async function baseline(root: string): Promise<typeof current> {
  const parse = await import(join(root, "src/portfolio/positions-import/parse.ts"));
  const plan = await import(join(root, "src/portfolio/positions-import/plan.ts"));
  const lookup = await import(join(root, "src/plugins/builtin/portfolio/portfolio-list/positions-import/lookup.ts"));
  return { ...parse, ...plan, ...lookup };
}

test("generated listing groups protect partial totals and match main on resolved quantities and lot edits", async () => {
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
      if (!base || !reference) continue;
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
        || (!actual.blocked && actual.lots[independent]?.[0]?.shares !== 2)) {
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
  } finally {
    if (temp) await rm(temp, { recursive: true, force: true });
  }
}, 300_000);
