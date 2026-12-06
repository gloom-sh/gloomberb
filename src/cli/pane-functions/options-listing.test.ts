import { expect, test } from "bun:test";
import { ivHistoryModule } from "../../plugins/builtin/derivatives/iv-history";
import { optionsModule } from "../../plugins/builtin/derivatives/options";
import { optionsPositioningModule } from "../../plugins/builtin/derivatives/options-positioning";
import { optionsPositioningHeadless } from "../../plugins/builtin/derivatives/options-positioning/headless";
import { buildCbbcChartModel, cbbcReferenceSpot, cbbcSpotDetail, cbbcUnderlyingInstrument, cbbcZonesFromSpot } from "../../plugins/builtin/derivatives/options-positioning/cbbc-model";
import type { HkCbbcSummary } from "../../api-client/hk-cbbc";
import { optionsScenarioModule } from "../../plugins/builtin/derivatives/options-scenario";
import { realizedVolModule } from "../../plugins/builtin/derivatives/realized-vol";
import { realizedVolHeadless } from "../../plugins/builtin/derivatives/realized-vol/headless";
import { shortInterestModule } from "../../plugins/builtin/filings/short-interest";
import { volSurfaceModule } from "../../plugins/builtin/derivatives/vol-surface";
import { buildVisibleTickerResearchTabs } from "../../plugins/builtin/equities/ticker-detail/settings";
import { createTestDataProvider, createTestQuote } from "../../test-support/data-provider";
import { createTestTicker } from "../../test-support/ticker";
import { createDefaultConfig } from "../../types/config";
import type { Quote } from "../../types/financials";
import type { HeadlessPaneContext, HeadlessPaneLoadArgs } from "../../types/headless";
import type { GloomPluginContext, TickerResearchTabDef } from "../../types/plugin";
import { ListingArgError } from "../listing-arg";
import { asksIndexChain, defaultOptionsChainRequest, optionsListingAbroad, optionsTabOffer, resolveOptionsTarget } from "../../utils/options";
import { MarketDataCoordinator } from "../../market-data/coordinator";
import { optionsChainAnswer } from "../../market-data/options-alternatives";
import { noProviderError } from "../../sources/provider-errors";
import { ApiRequestError } from "../../api-client/errors";

const headlessArgs = (overrides: Partial<HeadlessPaneLoadArgs> = {}): HeadlessPaneLoadArgs => ({
  rawArgument: "", argument: null, symbols: [], options: {}, ...overrides,
});
const headlessContext = (overrides: Partial<HeadlessPaneContext> = {}): HeadlessPaneContext => ({
  marketData: createTestDataProvider(),
  apiClient: {} as HeadlessPaneContext["apiClient"],
  config: createDefaultConfig("."),
  signal: new AbortController().signal,
  ...overrides,
});
import type { MarketContext } from "../types";
import type { PaneFunctionCatalog } from "./catalog";
import { parsePaneFunctionArgs } from "./options";
import { applyListingArgument } from "./resolver";
import { deriveHeadlessFreshness } from "./freshness";
import { reportCoverage, reportGaps } from "./headless";
import { reportFailure } from "./index";
import { optionsScenarioHeadless } from "../../plugins/builtin/derivatives/options-scenario/headless";

const modules = [ivHistoryModule, optionsModule, optionsPositioningModule, optionsScenarioModule, realizedVolModule, shortInterestModule, volSurfaceModule];
const panes = modules.flatMap((plugin) => plugin.panes ?? []);
const templates = modules.flatMap((plugin) => plugin.paneTemplates ?? []);
const registry: PaneFunctionCatalog = {
  panes: new Map(panes.map((pane) => [pane.id, pane])),
  paneTemplates: new Map(templates.map((template) => [template.id, template])),
  destroy: () => {},
};

const foreign = createTestQuote({ symbol: "PIRC", name: "Pirelli & C. S.p.A.", listingExchangeName: "BIT", currency: "EUR" });
const us = createTestQuote({ symbol: "AAPL", name: "Apple Inc.", listingExchangeName: "NASDAQ" });
const dataProvider = createTestDataProvider({
  knownUsStock: (symbol) => symbol === "AAPL",
  getQuote: async (key) => key.startsWith("PIRC") ? foreign : us,
});
const market = {
  config: createDefaultConfig("."), dataProvider,
  store: { loadTicker: async () => null, loadAllTickers: async () => [] },
} as unknown as MarketContext;

const apply = (code: string, key: string, context = market) => applyListingArgument(registry, context, parsePaneFunctionArgs([code, key]));

async function refusal(code: string, key: string, context = market) {
  try {
    await apply(code, key, context);
  } catch (error) {
    if (!(error instanceof ListingArgError)) throw error;
    return { message: error.message, details: error.details };
  }
  throw new Error(`${code} did not refuse ${key}`);
}

test.each(["HIVG", "VCA", "OVDV", "OPX", "GEX", "OSA", "CSP"])("%s refuses the foreign primary just like its named venue, but keeps US listings", async (code) => {
  const explicit = await refusal(code, "PIRC:BIT");
  expect(explicit.message).toContain("covers US listings only, and PIRC:BIT is Pirelli");
  expect(await refusal(code, "PIRC")).toEqual(explicit);
  expect((await apply(code, "AAPL")).arg).toBe("AAPL");
  expect((await apply(code, "AAPL:NASDAQ")).arg).toBe("AAPL:NASDAQ");
});

// `fn OSA MSFT` with neither --legs nor --strategy has nothing to value. Its report prints the reason under Errors,
// and it is a failed run, not an empty success: exit 1, and `ok: false` with `no_data` in JSON.
test("OSA with no position is a failed report that says a position is missing", async () => {
  const args = headlessArgs({ rawArgument: "AAPL", argument: "AAPL", symbols: ["AAPL"] });
  const ctx = headlessContext({
    marketData: { ...dataProvider, getOptionsChain: async () => ({ underlyingSymbol: "AAPL", expirationDates: [1_797_552_000], calls: [], puts: [] }) },
    apiClient: { getCloudYieldCurve: async () => { throw new Error("Test yield curve unavailable"); } } as unknown as HeadlessPaneContext["apiClient"],
  });
  const result = await optionsScenarioHeadless.load(args, ctx);
  expect(result.errors?.at(-1)).toBe("No position supplied; add --legs or select --strategy");
  const coverage = reportCoverage({ definition: optionsScenarioHeadless, args, result });
  expect(coverage).toMatchObject({ rowCount: 0, complete: false, unavailableSymbols: ["AAPL"] });
  const failure = reportFailure({ ...coverage, empty: coverage.rowCount === 0, errors: result.errors }, "fn OSA AAPL");
  expect(failure).toMatchObject({ code: "no_data", message: expect.stringContaining("No position supplied; add --legs or select --strategy.") });
});

test("a foreign listing already saved without its venue in the key is still refused", async () => {
  const saved = createTestTicker("PIRC", foreign.name!, { exchange: "BIT", currency: "EUR" });
  const context = { ...market,
    store: { loadTicker: async (key) => key === "PIRC" ? saved : null, loadAllTickers: async () => [saved] } as MarketContext["store"],
  };
  expect(await refusal("HIVG", "PIRC", context)).toEqual(await refusal("HIVG", "PIRC:BIT", context));
});

test("OMON receives the same foreign routing in both spellings without rekeying a bare US stock", async () => {
  const explicit = await apply("OMON", "PIRC:BIT");
  expect((await apply("OMON", "PIRC")).listing?.request).toEqual(explicit.listing?.request);
  expect((await apply("OMON", "AAPL")).listing?.request).toEqual({ symbol: "AAPL", exchange: "" });
  expect((await apply("OMON", "AAPL:NASDAQ")).arg).toBe("AAPL:NASDAQ");
});

test("SIW keeps a bare dual listing in a pasted list but still refuses its explicit foreign venue", async () => {
  const ry = createTestQuote({ symbol: "RY", name: "Royal Bank of Canada", listingExchangeName: "TSX" });
  const context = {
    ...market,
    dataProvider: {
      ...dataProvider,
      getQuote: async (key: string) => key.startsWith("RY") ? ry : us,
    },
  };
  const list = await apply("SIW", `"AAPL";'RY' ;`, context);
  expect(list.arg).toBe("AAPL, RY");
  expect(list.listingNotes).toContain('Ignored the stray ";" after RY.');
  expect((await refusal("SIW", "RY:TSX", context)).message).toContain("covers US listings only, and RY:TSX");
});

// DES offered an Options tab on every index, failing inside it on ^DJI; a fixed list of indices then took it from
// ^XAU and ^SOX alike. The tab follows the options path's own answer, asked once through the read OMON opens on.
test("an index keeps its Options tab where the options path lists a chain and loses it where it lists none", async () => {
  expect(resolveOptionsTarget(createTestTicker("^GSPC", "S&P 500", { exchange: "SNP" }))).toMatchObject({ effectiveTicker: "^SPX", effectiveExchange: "" });
  const index = (symbol: string, exchange = "NASDAQ GIDS") => resolveOptionsTarget(createTestTicker(symbol, symbol, { exchange }))!;
  // A share and the index chains served for certain are offered without asking (^DJI is not DJX, a hundredth of it).
  for (const symbol of ["AAPL", "^GSPC", "^SPX", "^NDX", "^RUT", "^VIX"]) {
    expect(asksIndexChain(index(symbol).effectiveTicker), symbol).toBe(false);
    expect(optionsTabOffer(index(symbol), { abroad: false, answer: "unknown" }), symbol).toBe(true);
  }
  const asked: string[] = [];
  const coordinator = new MarketDataCoordinator(createTestDataProvider({
    getOptionsChain: async (symbol) => {
      asked.push(symbol);
      if (symbol === "^XAU") return { underlyingSymbol: "^XAU", expirationDates: [1_797_552_000], calls: [], puts: [] };
      if (symbol === "^OSX") return { underlyingSymbol: "^OSX", expirationDates: [], calls: [], puts: [] };
      // The router's answer when no source lists options on it, and when the one that might did not answer.
      throw noProviderError(`No options provider available for ${symbol}`,
        symbol === "^MXEF" ? { failure: new ApiRequestError("Service unavailable", 503) } : undefined, symbol);
    },
  }));
  const offer = async (symbol: string) => {
    const target = index(symbol, symbol === "^DJI" ? "DJI" : symbol === "DX-Y.NYB" ? "NYB" : "NASDAQ GIDS");
    expect(asksIndexChain(target.effectiveTicker), symbol).toBe(true);
    expect(optionsListingAbroad(target, null), symbol).toBeNull();
    const request = defaultOptionsChainRequest(target);
    const pending = optionsChainAnswer(coordinator.getOptionsEntry(request));
    await coordinator.loadOptions(request);
    return [pending, optionsTabOffer(target, { abroad: false, answer: optionsChainAnswer(coordinator.getOptionsEntry(request)) })];
  };
  expect(await offer("^XAU")).toEqual(["pending", true]);
  expect(await offer("^SOX")).toEqual(["pending", false]);
  expect(await offer("^DJI")).toEqual(["pending", false]);
  expect(await offer("^OSX")).toEqual(["pending", false]);
  // The US Dollar Index trades under its ICE code, no caret before it: asked like any index, none listed.
  expect(await offer("DX-Y.NYB")).toEqual(["pending", false]);
  // A source that could not answer says nothing of the chain: the tab stays, and says so when opened.
  expect(await offer("^MXEF")).toEqual(["pending", true]);
  expect(optionsTabOffer(index("^XAU"), { abroad: false, answer: "pending" })).toBe("pending");
  // An index abroad is asked nothing: Gloom serves chains on US listings.
  const sti = index("^STI", "SGX");
  expect(optionsListingAbroad(sti, null)).toBe("SGX");
  expect(optionsTabOffer(sti, { abroad: true, answer: "unknown" })).toBe(false);
  const foreignStock = resolveOptionsTarget(createTestTicker("9999", "Example", { exchange: "JPX" }));
  expect(optionsListingAbroad(foreignStock)).toBe("JPX");
  expect(optionsTabOffer(foreignStock, { abroad: true, answer: "unknown" })).toBe(false);
  expect(asked).toEqual(["^XAU", "^SOX", "^DJI", "^OSX", "DX-Y.NYB", "^MXEF"]);
});

// The CBBC map measured each call zone from a level read between the nearest bull and bear call levels (22,471 for the
// HSI on a day it closed at 22,272.52), undated. Zones are measured from the close on the inventory's day, or say they are not.
test("a CBBC map measures its zones from the underlying's close on the inventory's day, or names its estimate", () => {
  expect(cbbcUnderlyingInstrument("HSI")).toEqual({ symbol: "^HSI" });
  expect(cbbcUnderlyingInstrument("00700")).toEqual({ symbol: "0700", exchange: "HKEX" });
  expect(cbbcUnderlyingInstrument("ZZZ")).toBeNull();
  const summary = { atDate: "2026-12-04", spotLevel: 22_470.5 };
  const bar = (day: string, close: number, partial?: boolean) => ({ date: new Date(`${day}T00:00:00Z`), close, ...(partial ? { partial } : {}) });
  const bars = [bar("2026-12-03", 22_536.62), bar("2026-12-04", 22_272.52)];
  expect(cbbcReferenceSpot(summary, { dailyBars: bars })).toEqual({ level: 22_272.52, basis: "close", date: "2026-12-04" });
  // Bars that crossed a JSON boundary carry text dates; weekly bars name no day of the inventory.
  const revived = JSON.parse(JSON.stringify(bars)) as typeof bars;
  expect(cbbcReferenceSpot(summary, { dailyBars: revived }).level).toBe(22_272.52);
  expect(cbbcReferenceSpot(summary, { dailyBars: [bar("2026-11-30", 22_272.52)] }).basis).toBe("estimate");
  // Without the bar, the quote's close dated that day, and a shut session's price once it is that day's.
  const quote = (overrides: Partial<Quote>) => createTestQuote({ symbol: "^HSI", exchangeName: "HKEX", price: 22_300, ...overrides });
  expect(cbbcReferenceSpot(summary, { quote: quote({ regularClose: 22_272.52, regularCloseSessionDate: "2026-12-04" }) }).level).toBe(22_272.52);
  expect(cbbcReferenceSpot(summary, { quote: quote({ marketState: "REGULAR", previousClose: 22_272.52, previousCloseDate: "2026-12-04",
    changeSessionDate: "2026-12-07" }) }).level).toBe(22_272.52);
  expect(cbbcReferenceSpot(summary, { quote: quote({ marketState: "CLOSED", price: 22_272.52, changeSessionDate: "2026-12-04" }) }).level).toBe(22_272.52);
  expect(cbbcReferenceSpot(summary, { quote: quote({ marketState: "REGULAR", changeSessionDate: "2026-12-04" }) }).basis).toBe("estimate");
  const estimate = cbbcReferenceSpot(summary, { dailyBars: [bar("2026-12-04", 22_272.52, true)] });
  expect(estimate).toEqual({ level: 22_470.5, basis: "estimate", date: "2026-12-04" });
  expect(cbbcSpotDetail(estimate)).toBe("est. from call levels");
  expect(cbbcSpotDetail(cbbcReferenceSpot(summary, { dailyBars: bars }))).toContain("Dec 2026 close");
  // A zone's distance is from its midpoint, to two places; the estimate keeps the service's.
  const zones = [{ zoneLow: 22_700, zoneHigh: 22_800, distancePct: 1.22 }];
  expect(cbbcZonesFromSpot(zones, cbbcReferenceSpot(summary, { dailyBars: bars }))[0]!.distancePct).toBe(2.14);
  expect(cbbcZonesFromSpot(zones, estimate)[0]!.distancePct).toBe(1.22);
  // The chart marks the spot where it falls among the zones, one slot each, low to high: the close inside the
  // 22,200 bull zone, an estimate between the bulls and bears at their shared edge, and none off the axis.
  const zone = (zoneLow: number, direction: "bull" | "bear") => ({ zoneLow, zoneHigh: zoneLow + 100, label: `${zoneLow}`, direction,
    contractsCount: 1, streetUnits: 1, equivUnits: 1, equivFutures: 1, distancePct: null, turnoverHkd: 1, topIssuer: null, isHeavyZone: false });
  const bulls = [zone(22_200, "bull"), zone(22_100, "bull"), zone(22_000, "bull")];
  const bears = [zone(22_700, "bear"), zone(22_800, "bear")];
  const markAt = (level: number | null) => buildCbbcChartModel({ isIndex: true } as HkCbbcSummary, bulls, bears, { bull: "g", bear: "r" }, level).spotRatio;
  expect(markAt(22_272.52)).toBeCloseTo((2 - 0.5 + 0.7252) / 4, 6);
  expect(markAt(22_470.5)).toBeCloseTo(2.5 / 4, 6);
  for (const level of [21_000, 22_010, 23_500, null]) expect(markAt(level)).toBeNull();
});

test("only supported crypto pairs offer the Options tab", () => {
  for (const [symbol, supported] of [["ETH-USD", true], ["BTC-USD", true], ["SOL-USD", false]] as const) {
    const target = resolveOptionsTarget(createTestTicker(symbol, symbol, { exchange: "CCC" }));
    expect(optionsTabOffer(target, { abroad: false, answer: "unknown" }), symbol).toBe(supported);
  }
});

test("the Options research tab is not shown for listed futures", () => {
  const tabs: TickerResearchTabDef[] = [];
  optionsModule.setup!({ registerTickerResearchTab: (tab: TickerResearchTabDef) => tabs.push(tab) } as GloomPluginContext);
  const future = createTestTicker("ETHZ26", "Ether futures", { exchange: "CME", assetCategory: "FUT" });
  expect(buildVisibleTickerResearchTabs(tabs, future, null, { config: createDefaultConfig("/synthetic/options-tabs"), hasOptionsChain: true })).toEqual([]);
});

test("GEX reports missing expiry coverage and provider errors without calling a full read incomplete", async () => {
  const definition = optionsPositioningHeadless("gex");
  const args = headlessArgs();
  const expiry = "2026-12-18";
  const missingExpiry = "2026-12-11";
  const openInterest = {
    oiDate: "2026-11-30", previousOiDate: null, spot: 100, delayed: false, warnings: [], strikes: [],
    expiries: [expiry, missingExpiry].map((date) => ({ date, days: 16, callOI: 100, putOI: 80, putCallRatio: 0.8, maxPain: 100 })),
  };
  const gamma = {
    expiry: null, expiries: [expiry], missing: [missingExpiry], total: { calls: 100, puts: 80, net: 20 }, band: null,
    strikes: [{ strike: 100, calls: 100, puts: 80, net: 20 }], warnings: [],
  };
  for (const [resultGamma, gap] of [
    [{ ...gamma, expiries: [expiry, missingExpiry], missing: [] }, null],
    [gamma, "No volatility for 1 of 2 expiries; left out of gamma"],
    [new Error("Source timed out"), "Dealer gamma: Source timed out"],
  ] as const) {
    const ctx = headlessContext();
    Object.assign(ctx.apiClient, { optionsPositioning: async (path: string) => {
      if (path.startsWith("open-interest?")) return openInterest;
      if (resultGamma instanceof Error) throw resultGamma;
      return resultGamma;
    } });
    const result = await definition.load(args, ctx);
    expect(reportCoverage({ definition, args, result }).complete).toBe(gap === null);
    expect(reportGaps({ definition, args, result }, deriveHeadlessFreshness(definition, result))).toBe(gap);
  }
});

test.each(["HVT", "HVG"])("%s still shows foreign HV and only skips the IV request", async (code) => {
  const definition = realizedVolHeadless(code === "HVT" ? "cone" : "graph");
  let optionsRequests = 0;
  const bars = [{ date: new Date("2026-11-18T00:00:00Z"), close: 100 }];
  const ctx = headlessContext({ marketData: { ...dataProvider,
    getPriceHistory: async () => bars, getPriceHistoryForResolution: async () => bars,
    getOptionsChain: async () => { optionsRequests += 1; throw new Error("Test chain unavailable"); },
  } });
  Object.assign(ctx.apiClient, { getCloudYieldCurve: async () => [] });
  for (const key of ["PIRC", "PIRC:BIT", "AAPL", "AAPL:NASDAQ"]) {
    const resolved = await apply(code, key);
    const result = await definition.load(headlessArgs({ symbols: [resolved.arg], options: { windows: "20", showIv: true } }), ctx);
    expect(result.freshness?.asOf).toBe("2026-11-18");
    expect(result.metadata?.notices).toEqual(key.startsWith("PIRC")
      ? ["Options data covers US listings only, so PIRC:BIT has no current IV."] : undefined);
    if (key.startsWith("PIRC")) expect(optionsRequests).toBe(0);
  }
  expect(optionsRequests).toBe(2);
});
