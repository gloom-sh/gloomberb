import { describe, expect, test } from "bun:test";
import type { TeamCollection, TeamCollectionItem } from "../api-client";
import { appReducer, createInitialState } from "../core/state/app/state";
import { JsonTickerRepository } from "../data/json-ticker-repository";
import { createDefaultConfig } from "../types/config";
import type { TickerPosition, TickerRecord } from "../types/ticker";
import {
  applyMembership,
  blankTickerRecord,
  diffMembership,
  localMembership,
  parseCollectionRef,
  reconcileConfigCollections,
  teamCollectionLocalId,
} from "./collections";
import { createTeamCollectionsSync } from "./collections-sync";

function collection(overrides: Partial<TeamCollection>): TeamCollection {
  return {
    id: "c1",
    teamId: "org-1",
    kind: "watchlist",
    name: "Rates names",
    currency: null,
    createdBy: "u1",
    createdAt: "2026-09-14T12:00:00.000Z",
    updatedAt: "2026-09-14T12:00:00.000Z",
    itemCount: 0,
    ...overrides,
  };
}

function item(symbol: string, quantity: number | null = null): TeamCollectionItem {
  return {
    collectionId: "c1",
    symbol,
    exchange: "",
    quantity,
    note: null,
    addedBy: "u1",
    addedAt: "2026-09-14T12:00:00.000Z",
    updatedAt: "2026-09-14T12:00:00.000Z",
  };
}

describe("scoped collection references", () => {
  test("bare ids are personal, team ids carry the team", () => {
    expect(parseCollectionRef("main")).toEqual({ scope: "user", id: "main" });
    expect(parseCollectionRef(teamCollectionLocalId("org-1", "c1"))).toEqual({ scope: "team", teamId: "org-1", id: "c1" });
    expect(parseCollectionRef("team:broken")).toEqual({ scope: "user", id: "team:broken" });
    expect(parseCollectionRef("team:org-1:")).toEqual({ scope: "user", id: "team:org-1:" });
  });
});

describe("reconcileConfigCollections", () => {
  test("replaces a team's entries and leaves personal and other teams alone", () => {
    const config = {
      ...createDefaultConfig("/tmp/gloomberb-team-collections"),
      watchlists: [
        { id: "mine", name: "Mine" },
        { id: teamCollectionLocalId("org-2", "x"), name: "Other team", teamId: "org-2" },
        { id: teamCollectionLocalId("org-1", "stale"), name: "Stale", teamId: "org-1" },
      ],
      portfolios: [{ id: "main", name: "Main", currency: "USD" }],
    };
    const next = reconcileConfigCollections(config, ["org-1"], [
      collection({ id: "c1", name: "Rates names" }),
      collection({ id: "c2", kind: "portfolio", name: "Paper book", currency: "EUR" }),
    ]);
    expect(next.watchlists).toEqual([
      { id: "mine", name: "Mine" },
      { id: "team:org-2:x", name: "Other team", teamId: "org-2" },
      { id: "team:org-1:c1", name: "Rates names", teamId: "org-1" },
    ]);
    expect(next.portfolios).toEqual([
      { id: "main", name: "Main", currency: "USD" },
      { id: "team:org-1:c2", name: "Paper book", currency: "EUR", teamId: "org-1" },
    ]);
    expect(reconcileConfigCollections(next, ["org-1"], [
      collection({ id: "c1", name: "Rates names" }),
      collection({ id: "c2", kind: "portfolio", name: "Paper book", currency: "EUR" }),
    ])).toBe(next);
  });

  test("a team list synced back without its team is the team's: replaced, never shown beside it", () => {
    const copy = { id: teamCollectionLocalId("org-1", "c1"), name: "Rates names" };
    const otherTeam = { id: teamCollectionLocalId("org-2", "x"), name: "Other team" };
    const config = {
      ...createDefaultConfig("/tmp/gloomberb-team-collections-teamless"),
      watchlists: [{ id: "mine", name: "Mine" }, copy, copy, otherTeam, copy],
      portfolios: [{ id: "main", name: "Main", currency: "USD" }, { id: teamCollectionLocalId("org-1", "c2"), name: "Paper book", currency: "EUR" }],
    };
    const server = [collection({ id: "c1", name: "Rates names" }), collection({ id: "c2", kind: "portfolio", name: "Paper book", currency: "EUR" })];
    const next = reconcileConfigCollections(config, ["org-1"], server);
    expect(next.watchlists).toEqual([
      { id: "mine", name: "Mine" },
      otherTeam,
      { id: "team:org-1:c1", name: "Rates names", teamId: "org-1" },
    ]);
    expect(next.portfolios).toEqual([
      { id: "main", name: "Main", currency: "USD" },
      { id: "team:org-1:c2", name: "Paper book", currency: "EUR", teamId: "org-1" },
    ]);
    expect(reconcileConfigCollections(next, ["org-1"], server)).toBe(next);
  });
});

test("team sync leaves stored holdings missing after startup alone and sends real removals", async () => {
  const portfolio = collection({ kind: "portfolio" });
  const id = teamCollectionLocalId(portfolio.teamId, portfolio.id);
  const holding = (symbol: string) => applyMembership(blankTickerRecord(symbol, "NASDAQ", "USD"), id, "portfolio", item(symbol, 5), "USD")!;
  const loaded = holding("MSFT");
  const tickerRepository = new JsonTickerRepository(undefined, [holding("AAPL"), holding("AVGO"), loaded]);
  let state = createInitialState(createDefaultConfig(":memory:"));
  state = appReducer(state, { type: "SET_TICKERS", tickers: new Map([["MSFT", loaded]]) });
  const removed: string[] = [];
  const sent: string[] = [];
  const sync = createTeamCollectionsSync({
    dispatch: (action) => { state = appReducer(state, action); },
    getState: () => state,
    persistConfig: () => {},
    tickerRepository,
  }, new AbortController().signal, {
    listTeamCollections: async () => [portfolio],
    getTeamCollection: async () => ({ ...portfolio, items: [item("AAPL", 5), item("AVGO", 2), item("MSFT", 5)] }),
    putTeamCollectionItem: async (_team, _id, row) => { sent.push(row.symbol); return item(row.symbol); },
    removeTeamCollectionItem: async (_team, _id, symbol) => { removed.push(symbol); },
  });
  await sync.pullCollections([portfolio.teamId]);
  const edited = applyMembership(loaded, id, "portfolio", null, "USD")!;
  await tickerRepository.saveTicker(edited);
  state = appReducer(state, { type: "UPDATE_TICKER", ticker: edited });
  await sync.pushOutbound();
  expect(removed).toEqual(["MSFT"]);
  expect(sent).toEqual([]);
  expect((await tickerRepository.loadTicker("AVGO"))?.metadata.positions[0]?.shares).toBe(5);
});

test.each(["list", "detail", "ticker"] as const)("a late team collection %s cannot modify the next workspace", async (stage) => {
  const accountA = new AbortController();
  const waiting = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const pause = async (step: typeof stage) => {
    if (step !== stage) return;
    waiting.resolve();
    await release.promise;
  };
  const config = createDefaultConfig(":memory:");
  let state = createInitialState(config);
  const savedConfigs: Array<typeof config> = [];
  const tickerRepository = new JsonTickerRepository();
  const loadTicker = tickerRepository.loadTicker.bind(tickerRepository);
  tickerRepository.loadTicker = async (symbol) => {
    const ticker = await loadTicker(symbol);
    await pause("ticker");
    return ticker;
  };
  const portfolio = collection({ kind: "portfolio", name: "Account A team portfolio" });
  let detailReads = 0;
  const sync = createTeamCollectionsSync({
    dispatch: (action) => { state = appReducer(state, action); },
    getState: () => state,
    persistConfig: (next) => { savedConfigs.push(next); },
    tickerRepository,
  }, accountA.signal, {
    listTeamCollections: async () => { await pause("list"); return [portfolio]; },
    getTeamCollection: async () => {
      detailReads += 1;
      await pause("detail");
      return { ...portfolio, items: [item("AAPL", 5)] };
    },
    putTeamCollectionItem: async () => { throw new Error("Unexpected team collection write"); },
    removeTeamCollectionItem: async () => { throw new Error("Unexpected team collection removal"); },
  });
  const pending = sync.pullCollections([portfolio.teamId]);
  await waiting.promise;
  accountA.abort();
  const holding = blankTickerRecord("MSFT", "NASDAQ", "USD");
  tickerRepository.replaceAll([holding]);
  state = appReducer(state, { type: "REPLACE_ACCOUNT_WORKSPACE", config, tickers: new Map([["MSFT", holding]]) });
  const installed = state;
  const savedCount = savedConfigs.length;
  release.resolve();
  await pending;

  expect(state).toBe(installed);
  expect(savedConfigs).toHaveLength(savedCount);
  expect((await tickerRepository.loadAllTickers()).map((ticker) => ticker.metadata.ticker)).toEqual(["MSFT"]);
  expect(detailReads).toBe(stage === "list" ? 0 : 1);
});

describe("membership", () => {
  const localId = teamCollectionLocalId("org-1", "c1");
  const aapl: TickerRecord = blankTickerRecord("AAPL", "NASDAQ", "USD");

  test("applies watchlist adds and removes only when something changes", () => {
    const added = applyMembership(aapl, localId, "watchlist", item("AAPL"), "USD");
    expect(added?.metadata.watchlists).toEqual([localId]);
    expect(applyMembership(added!, localId, "watchlist", item("AAPL"), "USD")).toBeNull();
    const removed = applyMembership(added!, localId, "watchlist", null, "USD");
    expect(removed?.metadata.watchlists).toEqual([]);
    expect(applyMembership(aapl, localId, "watchlist", null, "USD")).toBeNull();
  });

  test("paper portfolio items carry a manual position with the quantity", () => {
    const added = applyMembership(aapl, localId, "portfolio", item("AAPL", 10), "EUR");
    expect(added?.metadata.portfolios).toEqual([localId]);
    expect(added?.metadata.positions).toEqual([
      { portfolio: localId, shares: 10, avgCost: 0, currency: "EUR", broker: "manual" },
    ]);
    const updated = applyMembership(added!, localId, "portfolio", item("AAPL", 12), "EUR");
    expect(updated?.metadata.positions[0]?.shares).toBe(12);
    expect(applyMembership(updated!, localId, "portfolio", item("AAPL", 12), "EUR")).toBeNull();
    const cleared = applyMembership(updated!, localId, "portfolio", null, "EUR");
    expect(cleared?.metadata.portfolios).toEqual([]);
    expect(cleared?.metadata.positions).toEqual([]);
  });

  test("reads local membership and diffs it against the known server set", () => {
    const inList = applyMembership(aapl, localId, "portfolio", item("AAPL", 10), "USD")!;
    const msft = applyMembership(blankTickerRecord("MSFT", "", "USD"), localId, "portfolio", item("MSFT", 3), "USD")!;
    const tickers = new Map<string, TickerRecord>([["AAPL", inList], ["MSFT", msft], ["TSLA", blankTickerRecord("TSLA", "", "USD")]]);
    const local = localMembership(tickers, localId, "portfolio");
    expect([...local.keys()]).toEqual(["AAPL", "MSFT"]);
    expect(local.get("AAPL")?.quantity).toBe(10);

    const known = new Map([["AAPL", item("AAPL", 10)], ["NVDA", item("NVDA", 1)]]);
    const diff = diffMembership(local, known);
    expect(diff.add).toMatchObject([{ symbol: "MSFT", quantity: 3 }]);
    expect(diff.remove).toEqual(["NVDA"]);
    const knownStale = new Map([["AAPL", item("AAPL", 8)]]);
    expect(diffMembership(local, knownStale).add.map((entry) => entry.symbol)).toEqual(["AAPL", "MSFT"]);
  });
});

describe("membership of a ticker held in several lots", () => {
  const localId = teamCollectionLocalId("org-1", "c1");
  const lot = (shares: number, avgCost: number, extra: Partial<TickerPosition> = {}): TickerPosition =>
    ({ portfolio: localId, shares, avgCost, currency: "USD", broker: "manual", ...extra });
  const held = (...positions: TickerPosition[]): TickerRecord => ({
    metadata: { ...blankTickerRecord("AAPL", "NASDAQ", "USD").metadata, portfolios: [localId], positions },
  });
  const twoLots = held(lot(10, 150, { dateAcquired: "2024-01-02" }), lot(5, 170, { dateAcquired: "2024-06-03" }));

  test("sends the total of the lots, not the first lot's shares", () => {
    const local = localMembership(new Map([["AAPL", twoLots]]), localId, "portfolio");
    expect(local.get("AAPL")?.quantity).toBe(15);
    expect(diffMembership(local, new Map([["AAPL", item("AAPL", 15)]]))).toEqual({ add: [], remove: [] });
    expect(diffMembership(local, new Map([["AAPL", item("AAPL", 10)]])).add).toMatchObject([{ symbol: "AAPL", quantity: 15, terms: { dateAcquired: "2024-01-02" } }]);
  });

  test("an equal server quantity leaves the lots alone, and a different one collapses them to the weighted cost", () => {
    expect(applyMembership(twoLots, localId, "portfolio", item("AAPL", 15), "USD")).toBeNull();

    const collapsed = applyMembership(twoLots, localId, "portfolio", item("AAPL", 20), "USD")!;
    expect(collapsed.metadata.positions).toHaveLength(1);
    expect(collapsed.metadata.positions[0]).toEqual({
      portfolio: localId, shares: 20, avgCost: 156.666666666667, currency: "USD", broker: "manual", dateAcquired: "2024-01-02",
    });
  });

  test("lots that cannot be totalled are never rewritten from a quantity, and send none", () => {
    const mixed = held(lot(10, 150), lot(5, 140, { currency: "EUR" }));
    const local = localMembership(new Map([["AAPL", mixed]]), localId, "portfolio");
    expect(local.get("AAPL")).toMatchObject({ quantity: null, lotsNotTotalled: true });
    // The server keeps what it has; a ticker it lacks goes up without a quantity.
    expect(diffMembership(local, new Map([["AAPL", item("AAPL", 15)]]))).toEqual({ add: [], remove: [] });
    expect(diffMembership(local, new Map()).add).toEqual([{ symbol: "AAPL", quantity: null }]);

    for (const quantity of [20, null]) expect(applyMembership(mixed, localId, "portfolio", item("AAPL", quantity), "USD")).toBeNull();
    const shorted = held(lot(10, 150), lot(5, 170, { side: "short" }));
    expect(applyMembership(shorted, localId, "portfolio", item("AAPL", 20), "USD")).toBeNull();
    // Removing the item from the collection still takes its lots with it.
    expect(applyMembership(mixed, localId, "portfolio", null, "USD")?.metadata.positions).toEqual([]);
  });

  test("a short future goes up as a negative quantity and comes back a short of the same contract size", () => {
    const gold = (shares: number, extra: Partial<TickerPosition> = {}): TickerRecord => ({
      metadata: { ...blankTickerRecord("GC=F", "CMX", "USD").metadata, assetCategory: "FUTURE", portfolios: [localId],
        positions: [lot(shares, 4216.3, { multiplier: 100, dateAcquired: "2026-10-01", ...extra })] },
    });
    const short = gold(-5);
    const local = localMembership(new Map([["GC=F", short]]), localId, "portfolio");
    expect(diffMembership(local, new Map()).add).toMatchObject([{ symbol: "GC=F", quantity: -5 }]);
    // The server stores and returns the sign, so the pull that follows the push changes nothing.
    expect(applyMembership(short, localId, "portfolio", item("GC=F", -5), "USD")).toBeNull();
    // A teammate's new count keeps the cost, the date and the contract size.
    expect(applyMembership(short, localId, "portfolio", item("GC=F", -7), "USD")?.metadata.positions).toEqual([
      lot(-7, 4216.3, { multiplier: 100, dateAcquired: "2026-10-01" }),
    ]);
    // One that turns the short into a long is another position: the short's cost and date go, the size stays.
    expect(applyMembership(short, localId, "portfolio", item("GC=F", 3), "USD")?.metadata.positions).toEqual([
      { portfolio: localId, shares: 3, currency: "USD", broker: "manual", multiplier: 100 },
    ]);
    // A short entered as a positive count on a short side goes up, and comes back, negative.
    const sided = gold(5, { side: "short" });
    expect(localMembership(new Map([["GC=F", sided]]), localId, "portfolio").get("GC=F")?.quantity).toBe(-5);
    expect(applyMembership(sided, localId, "portfolio", item("GC=F", -5), "USD")).toBeNull();
  });

  test("a single lot keeps its cost and date, and is rewritten only when the quantity changes", () => {
    const single = held(lot(10, 150, { dateAcquired: "2024-01-02" }));
    expect(localMembership(new Map([["AAPL", single]]), localId, "portfolio").get("AAPL")).toMatchObject({ quantity: 10 });
    expect(applyMembership(single, localId, "portfolio", item("AAPL", 10), "USD")).toBeNull();
    expect(applyMembership(single, localId, "portfolio", item("AAPL", 12), "USD")?.metadata.positions).toEqual([
      lot(12, 150, { dateAcquired: "2024-01-02" }),
    ]);
  });
});

describe("a team portfolio holding's purchase date and cost FX rate", () => {
  const localId = teamCollectionLocalId("org-1", "c1");
  const lot = (shares: number, avgCost: number, extra: Partial<TickerPosition> = {}): TickerPosition =>
    ({ portfolio: localId, shares, avgCost, currency: "USD", broker: "manual", ...extra });
  const held = (...positions: TickerPosition[]): TickerRecord => ({
    metadata: { ...blankTickerRecord("BRK.B", "NYSE", "USD").metadata, portfolios: [localId], positions },
  });
  /** The item a server that keeps terms answers with after a PUT of `sent`, as the platform stores it. */
  const stored = (quantity: number | null, sent: Record<string, unknown> = {}, before: Partial<TeamCollectionItem> = {}): TeamCollectionItem =>
    ({ ...item("BRK.B", quantity), dateAcquired: null, currency: null, costFxRate: null, costFxCurrency: null, ...before, ...sent });
  const push = (ticker: TickerRecord, known: Map<string, TeamCollectionItem>) =>
    diffMembership(localMembership(new Map([["BRK.B", ticker]]), localId, "portfolio"), known).add;

  test("round trip: a teammate's lot carries the date and rate it was set with, and neither side sends it again", () => {
    const alice = held(lot(10, 410, { dateAcquired: "2024-03-01", costFxRate: 31.3694, costFxCurrency: "TRY" }));
    const [sent] = push(alice, new Map());
    expect(sent).toEqual({ symbol: "BRK.B", quantity: 10,
      terms: { dateAcquired: "2024-03-01", currency: "USD", costFxRate: 31.3694, costFxCurrency: "TRY" } });
    const server = stored(10, sent!.terms);

    // Bob had no BRK.B: his lot is in the holding's currency, with its date and rate (a TRY book would otherwise get a TRY lot).
    const bob = applyMembership(blankTickerRecord("BRK.B", "NYSE", "USD"), localId, "portfolio", server, "TRY")!;
    expect(bob.metadata.positions).toEqual([{ portfolio: localId, shares: 10, avgCost: 0, currency: "USD", broker: "manual",
      dateAcquired: "2024-03-01", costFxRate: 31.3694, costFxCurrency: "TRY" }]);
    for (const ticker of [alice, bob]) {
      expect(push(ticker, new Map([["BRK.B", server]]))).toEqual([]);
      expect(applyMembership(ticker, localId, "portfolio", server, "TRY")).toBeNull();
    }

    // Alice re-dates the lot: only the date goes up, and Bob's lot takes it with its count unchanged.
    const redated = held(lot(10, 410, { dateAcquired: "2024-02-15", costFxRate: 31.3694, costFxCurrency: "TRY" }));
    const [change] = push(redated, new Map([["BRK.B", server]]));
    expect(change).toEqual({ symbol: "BRK.B", quantity: 10, terms: { dateAcquired: "2024-02-15" } });
    expect(applyMembership(bob, localId, "portfolio", { ...server, ...change!.terms }, "TRY")?.metadata.positions[0])
      .toMatchObject({ dateAcquired: "2024-02-15", costFxRate: 31.3694 });
  });

  test("a server that never had the date or rate does not clear a teammate's, and an older server is sent no terms on their own", () => {
    const alice = held(lot(10, 410, { dateAcquired: "2024-03-01", costFxRate: 31.37, costFxCurrency: "TRY" }));
    const blank = stored(10);
    expect(applyMembership(alice, localId, "portfolio", blank, "TRY")).toBeNull();
    expect(push(alice, new Map([["BRK.B", blank]]))).toEqual([{ symbol: "BRK.B", quantity: 10,
      terms: { dateAcquired: "2024-03-01", currency: "USD", costFxRate: 31.37, costFxCurrency: "TRY" } }]);
    expect(push(alice, new Map([["BRK.B", item("BRK.B", 10)]]))).toEqual([]);
  });

  test("a rate goes only to a lot in its currency, and teammates holding it in two currencies do not overwrite each other", () => {
    const usdRate = stored(10, { currency: "USD", costFxRate: 31.37, costFxCurrency: "TRY" });
    const liraLot = held(lot(10, 13_000, { currency: "TRY" }));
    expect(applyMembership(liraLot, localId, "portfolio", usdRate, "TRY")).toBeNull();
    const euroLot = held(lot(10, 380, { currency: "EUR", costFxRate: 35.1, costFxCurrency: "TRY" }));
    expect(applyMembership(euroLot, localId, "portfolio", usdRate, "TRY")).toBeNull();
    expect(push(euroLot, new Map([["BRK.B", usdRate]]))).toEqual([]);
    // Pence and GBX are one unit: a rate per penny is the same rate.
    const pence = held(lot(100, 7050, { currency: "GBp" }));
    expect(applyMembership(pence, localId, "portfolio", stored(100, { currency: "GBX", costFxRate: 0.52, costFxCurrency: "TRY" }), "TRY")
      ?.metadata.positions[0]).toMatchObject({ currency: "GBp", costFxRate: 0.52 });
    // A GBp holder over a teammate's GBX item sends nothing back, and a new date goes up alone, so the two never take turns.
    const gbx = stored(100, { dateAcquired: "2024-03-01", currency: "GBX", costFxRate: 0.52, costFxCurrency: "TRY" });
    const penceLot = held(lot(100, 7050, { currency: "GBp", dateAcquired: "2024-03-01", costFxRate: 0.52, costFxCurrency: "TRY" }));
    expect(applyMembership(penceLot, localId, "portfolio", gbx, "TRY")).toBeNull();
    expect(push(penceLot, new Map([["BRK.B", gbx]]))).toEqual([]);
    expect(push(held(lot(100, 7050, { currency: "GBp", dateAcquired: "2024-02-15", costFxRate: 0.52, costFxCurrency: "TRY" })), new Map([["BRK.B", gbx]])))
      .toEqual([{ symbol: "BRK.B", quantity: 100, terms: { dateAcquired: "2024-02-15" } }]);
  });

  test("an emptied purchase date or rate reaches the server, and neither a refresh nor a teammate brings it back", () => {
    const terms = { dateAcquired: "2024-03-01", costFxRate: 31.37, costFxCurrency: "TRY" };
    let server = stored(10, { ...terms, currency: "USD" });
    const known = () => new Map([["BRK.B", server]]);
    let bob = held(lot(10, 0, terms));

    // Alice empties Purchase Date: the clear goes up, her lot stays without one, and Bob's follows.
    const undated = held(lot(10, 410, { costFxRate: 31.37, costFxCurrency: "TRY" }));
    const [noDate] = push(undated, known());
    expect(noDate).toEqual({ symbol: "BRK.B", quantity: 10, terms: { dateAcquired: null } });
    server = stored(10, noDate!.terms, server);
    expect(applyMembership(undated, localId, "portfolio", server, "TRY")).toBeNull();
    expect(push(undated, known())).toEqual([]);
    bob = applyMembership(bob, localId, "portfolio", server, "TRY")!;
    expect(bob.metadata.positions).toEqual([lot(10, 0, { costFxRate: 31.37, costFxCurrency: "TRY" })]);
    expect(push(bob, known())).toEqual([]);

    // Then Cost FX: the holding's currency goes up with no rate.
    const unrated = held(lot(10, 410));
    const [noRate] = push(unrated, known());
    expect(noRate).toEqual({ symbol: "BRK.B", quantity: 10, terms: { currency: "USD", costFxRate: null, costFxCurrency: null } });
    server = stored(10, noRate!.terms, server);
    expect(applyMembership(unrated, localId, "portfolio", server, "TRY")).toBeNull();
    expect(push(unrated, known())).toEqual([]);
    bob = applyMembership(bob, localId, "portfolio", server, "TRY")!;
    expect(bob.metadata.positions).toEqual([lot(10, 0)]);
    expect(push(bob, known())).toEqual([]);

    // A new count carries the clears with it; several lots without a date or rate clear none of the holding's.
    const dated = stored(10, { ...terms, currency: "USD" });
    expect(push(held(lot(12, 410)), new Map([["BRK.B", dated]]))).toEqual([{ symbol: "BRK.B", quantity: 12,
      terms: { dateAcquired: null, currency: "USD", costFxRate: null, costFxCurrency: null } }]);
    expect(push(held(lot(5, 410), lot(7, 410)), new Map([["BRK.B", dated]]))).toEqual([{ symbol: "BRK.B", quantity: 12 }]);
  });

  test("a new count collapses lots keeping their earliest date and cost-weighted rate, and refuses lots whose rates cannot become one", () => {
    const lots = held(
      lot(10, 410, { dateAcquired: "2024-03-01", costFxRate: 31, costFxCurrency: "TRY" }),
      lot(20, 395, { dateAcquired: "2023-11-15", costFxRate: 34, costFxCurrency: "TRY" }),
    );
    const [collapsed] = applyMembership(lots, localId, "portfolio", stored(40), "TRY")!.metadata.positions;
    expect(collapsed).toMatchObject({ shares: 40, dateAcquired: "2023-11-15", costFxCurrency: "TRY" });
    expect(collapsed!.costFxRate! * 12_000).toBeCloseTo(4_100 * 31 + 7_900 * 34, 6);

    const mixed = held(lot(10, 410, { costFxRate: 31, costFxCurrency: "TRY" }), lot(20, 395));
    expect(applyMembership(mixed, localId, "portfolio", stored(40), "TRY")).toBeNull();
    // Kept lots send their count only for a holding the server does not have yet, never over the teammate's.
    const local = localMembership(new Map([["BRK.B", mixed]]), localId, "portfolio");
    expect(local.get("BRK.B")).toMatchObject({ quantity: 30, lotsKept: true });
    expect(diffMembership(local, new Map([["BRK.B", stored(40)]])).add).toEqual([]);
    // The teammate's own rate for the new count is the position's: they collapse into it.
    expect(applyMembership(mixed, localId, "portfolio", stored(40, { currency: "USD", costFxRate: 32, costFxCurrency: "TRY" }), "TRY")
      ?.metadata.positions).toEqual([lot(40, 400, { costFxRate: 32, costFxCurrency: "TRY" })]);
  });
});
