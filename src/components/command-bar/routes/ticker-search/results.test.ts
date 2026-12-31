import { SearchTarget } from "./target";
import { ApiRequestError } from "../../../../api-client/errors";
import { ProviderBusyError } from "../../../../sources/provider-errors";
import { OperationTimeoutError } from "../../../../utils/async-deadline";
import { DataServiceUnreachableError } from "../../../../utils/network-failure";
import { getLanguage, setLanguage, t } from "../../../../i18n";
import { AssetDataRouter } from "../../../../sources/provider-router";
import { attachTestRegistry, brokerInstance, setBrokerInstances } from "../../../../sources/provider-router/test-support";
import type { BrokerAdapter } from "../../../../types/broker";
import { tickerLookupText, typedListingChoice } from "../root/ticker-first";
import { hydrateTickerMetadata } from "../../../../tickers/metadata";
import { readListingNames } from "../../../../tickers/search/listing-names";
import { expect, test } from "bun:test";
import {
  appendEquityRows, awaitsLocalNames, chosenRowIndex, followLocalNames, noteLocalNamesFailed, readListingSuggestions, type LocalNames,
} from "./mainland";
import { isCounterName, readEquityNames, readMainlandNames } from "../../../../tickers/search/mainland-names";
import { exchangeNameDirectory, mainlandNameDirectory } from "../../../../tickers/search/name-directories";
import { resolveRowBadge } from "../../list/badge";
import { getResultItemLines, buildListRows, buildNativeListRows, isDefaultSelectable, orderListResults, type ResultItem } from "../../list/model";
import { buildTickerSearchCandidates, OTHER_VENUES_CATEGORY } from "../../../../tickers/search";
import type { InstrumentSearchResult } from "../../../../types/instrument";
import { exactMatchAfterCommands, getEmptyState } from "../../view-model";
import { normalizeCommandTickerSearchText, shortSymbolDefaults, tickerSearchFailureItems, DID_YOU_MEAN_CATEGORY, formatInstrumentBadge, mergePlainRootTickerResults, mergeShortcutTickerResults, mergeTickerSearchResultItems, readRootTickerQuery, twinHoldings, venueDropdownResults, withMajorCoinCandidate, withTypedInstrumentCandidates, wordNamesCommand } from "./results";
import { resolveTickerSearchRouteQueries, runTickerRouteSearch, searchTickerRouteCandidates } from "./route";
import { createTestDataProvider } from "../../../../test-support/data-provider";
import searchAnswers from "../../../../tickers/search/fixtures/search-answers-2026-11-13.json";
import { createTestTicker } from "../../../../test-support/ticker";

function resultItem(id: string, label: string, right: string, kind: ResultItem["kind"] = "ticker"): ResultItem {
  return {
    id,
    label,
    detail: "Apple Inc.",
    category: kind === "info" ? "Search" : "Saved",
    kind,
    right,
    action: () => {},
  };
}

test("an unverified listing cannot advertise an exact match or hide a selectable alternative", () => {
  const previous = getLanguage();
  try {
    setLanguage("zh-CN");
    const conflict = { ...resultItem("wrong", "000001", "SSE", "search"), category: "Exact Match", disabled: true };
    const alternative = { ...resultItem("other", "000001", "SZSE"), defaultSelectable: false };
    const results = [conflict, alternative];
    const rows = buildListRows({ results } as Parameters<typeof buildListRows>[0]);
    expect(rows.some(row => row.kind === "heading" && row.label === "Exact Match")).toBe(false);
    expect(getResultItemLines(conflict)[0]?.segments[0]?.text).toContain("身份未核实");
    expect(getResultItemLines(alternative)).toEqual([]);
    expect(results.some(isDefaultSelectable)).toBe(false);
    expect(alternative.disabled).not.toBe(true);
  } finally {
    setLanguage(previous);
  }
});

test("search status follows typed causes, keeps matches and never selects an unverified counter", () => {
  const saved = resultItem("saved", "0700", "HKEX");
  for (const [cause, label] of [
    [new ApiRequestError("offline", 429), "Search rate limit reached"],
    [new ApiRequestError("timeout", 503), "Search temporarily unavailable"],
    [new OperationTimeoutError("timeout"), "Search timed out"],
    [new DataServiceUnreachableError(new Error()), "Cannot reach data service"],
    [new ProviderBusyError(), "Search is busy"],
    [new Error("Failed to fetch"), "Search failed"],
  ] as const) {
    const failure = cause instanceof ApiRequestError || cause instanceof OperationTimeoutError
      ? new ProviderBusyError("busy", { cause }) : cause;
    const rows = tickerSearchFailureItems(failure, "0700", [saved]);
    const merged = mergePlainRootTickerResults("0700", rows, []);
    expect(merged.at(-1)).toMatchObject({ label, disabled: true });
    expect(merged[0]?.id).toBe("saved");
    expect(merged.filter(item => item.disabled)).toHaveLength(1);
    expect(merged.at(-1)?.lines?.map(line => line.segments[0]?.text)).toEqual(["Results may be incomplete", "Try again in a moment"]);
    const pending = appendEquityRows(merged, { listings: [], exact: false }, () => {});
    expect(pending.some(isDefaultSelectable)).toBe(false);
    // The bar draws the label as it is, so a language without one would fall back to English.
    // The rows stay up while the language changes, so what they draw follows it.
    for (const language of ["es", "zh-CN", "zh-TW", "ja", "ko"] as const) {
      setLanguage(language);
      for (const text of [label, "Results may be incomplete"]) expect([language, t(text)]).not.toEqual([language, text]);
      expect(getResultItemLines(merged.at(-1)!).map(line => line.segments[0]?.text)).toEqual([t("Results may be incomplete"), t("Try again in a moment")]);
    }
    setLanguage("en");
  }
});

test("only the chosen listing can satisfy a named picker target", () => {
  const target = new SearchTarget("000001:SSE", "上证指数", "CNY", "index");
  const listing = { name: "SSE Composite", exchange: "XSHG", type: "INDEX", currency: "CNY" };
  const row = { ...resultItem("index", "000001", "SSE", "search"), listing };
  expect(target.matches(row)).toBe(true);
  for (const change of [
    { exchange: "SZSE" }, { currency: "HKD" }, { type: "EQUITY" }, { currency: undefined },
  ]) expect(target.matches({ ...row, listing: { ...listing, ...change } })).toBe(false);
  expect(target.matches({ ...row, label: "000001:SZSE" })).toBe(false);
  expect(target.matches({ ...row, instrumentType: "OPT" })).toBe(false);
  expect(target.matches({ ...row, contractKey: "contract" })).toBe(false);
  expect(target.matches({ ...row, otherVenue: true })).toBe(false);
  const counter = new SearchTarget("80700:HKEX", "腾讯控股-R", "CNY", "equity");
  const hk = { ...row, label: "80700", listing: { ...listing, type: "Common Stock", exchange: "XHKG" } };
  expect(counter.matches(hk)).toBe(true);
  expect(counter.matches({ ...hk, label: "0700" })).toBe(false);
});

test("a function's ticker search draws a fast broker's rows, and caches only a whole answer that is still wanted", async () => {
  const broker: BrokerAdapter = {
    id: "ibkr", name: "IBKR", configSchema: [], validate: async () => true, importPositions: async () => [],
    searchInstruments: async () => [{ providerId: "ibkr", symbol: "ZX2", name: "Sample", exchange: "NASDAQ", type: "STK" }],
  };
  // A text searched again has its last whole answer on screen, which a fast broker's rows must not cut short.
  for (const [outcome, shown] of [["answers", false], ["fails", false], ["is replaced", false], ["answers", true], ["fails", true]] as const) {
    let settle!: () => void;
    const router = new AssetDataRouter(createTestDataProvider({
      search: () => new Promise((resolve, reject) => {
        settle = () => outcome === "fails" ? reject(new Error("catalogue failed"))
          : resolve([{ providerId: "gloomberb-cloud", symbol: "ZX2A", name: "Sample A", exchange: "NASDAQ", type: "EQUITY" }]);
      }),
    }));
    attachTestRegistry(router, { brokers: [["ibkr", broker]] });
    setBrokerInstances(router, [brokerInstance()]);
    const drawn: { symbols: string[]; failure?: string }[] = [];
    const cached: string[][] = [];
    let current = true;
    const search = runTickerRouteSearch({ routeQuery: "ZX2", tickers: new Map(), dataProvider: router, shown }, {
      isCurrent: () => current,
      draw: ({ candidates }, failure) => drawn.push({ symbols: candidates.map((row) => row.symbol), failure: failure?.message }),
      drawFailure: () => drawn.push({ symbols: [], failure: "nothing" }),
      cache: (candidates) => cached.push(candidates.map((row) => row.symbol)),
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(drawn.map((list) => list.symbols)).toEqual(shown ? [] : [["ZX2"]]);
    expect(cached).toEqual([]);
    current = outcome !== "is replaced";
    settle();
    await search;
    if (outcome === "answers") {
      expect(drawn.at(-1)).toEqual({ symbols: ["ZX2", "ZX2A"], failure: undefined });
      expect(cached).toEqual([["ZX2", "ZX2A"]]);
    } else {
      expect(cached).toEqual([]);
      expect(drawn.at(-1)).toEqual(shown ? { symbols: [], failure: "nothing" }
        : { symbols: ["ZX2"], failure: outcome === "fails" ? "catalogue failed" : undefined });
    }
  }
});

test("a rewritten lookup that goes unanswered is no miss, unless the text found the listing itself", async () => {
  const timeout = new ProviderBusyError("busy", { cause: new OperationTimeoutError("deadline") });
  const search = async (rawRows: InstrumentSearchResult[]) => {
    const failures: Error[] = [];
    const { candidates } = await searchTickerRouteCandidates({
      routeQuery: "vow3 de", tickers: new Map(), onIncomplete: (error) => failures.push(error),
      dataProvider: createTestDataProvider({ search: async (query) => {
        if (query === "VOW3.DE") throw timeout;
        return rawRows;
      } }),
    });
    return { symbols: candidates.map((row) => row.symbol), failures };
  };
  const row = (symbol: string, name: string): InstrumentSearchResult => ({ providerId: "test", symbol, name, exchange: "XETRA", type: "EQUITY" });
  await expect(search([])).rejects.toBe(timeout);
  expect(await search([row("ZX9", "Vow3 De Tracker")])).toEqual({ symbols: ["ZX9"], failures: [timeout] });
  expect(await search([row("VOW3.DE", "Volkswagen AG")])).toEqual({ symbols: ["VOW3.DE"], failures: [] });
});

test("short ticker searches keep fuzzy saved rows and translated collection actions out of Enter", () => {
  const action = resultItem("add", "将 MT 添加到投资组合", "AP", "command");
  const saved = resultItem("saved", "MT", "NYSE");
  const fuzzy = [resultItem("msft", "MSFT", "NASDAQ"), resultItem("meta", "META", "NASDAQ")];
  for (const raw of ["MT", "mt", "ＭＴ", "ｍｔ", "MＴ"]) {
    const query = tickerLookupText(raw);
    expect(query.toUpperCase()).toBe("MT");
    expect(normalizeCommandTickerSearchText(action.label)).not.toBe(normalizeCommandTickerSearchText(query));
    const defaults = (items: ResultItem[]) => shortSymbolDefaults(query, mergePlainRootTickerResults(query, items, [action]), { answered: true, activeTicker: "MT", order: {} })
      .filter(isDefaultSelectable).map(row => row.id);
    expect(defaults([])).toEqual([]);
    expect(defaults(fuzzy)).toEqual([]);
    expect(defaults(tickerSearchFailureItems(new ProviderBusyError(), query, [saved]))).toEqual(["saved"]);
    expect(defaults([...fuzzy, saved])).toEqual(["saved"]);
  }
});

test("a two-letter word runs the function it names, and only a listing or a code runs before search answers", () => {
  const fn = (label: string, searchText = "", shortcutQuery = "XYZ") => ({ ...resultItem(label, label, "", "action"), shortcutQuery, searchText });
  const enter = (query: string, rows: ResultItem[], answered: boolean, activeTicker: string | null = null) =>
    shortSymbolDefaults(query, rows, { answered, activeTicker, order: {} }).find(isDefaultSelectable)?.id;
  for (const answered of [false, true]) {
    expect(enter("fx", [fn("FX Cross Rates")], answered)).toBe("FX Cross Rates");
    expect(enter("fx", [fn("外汇交叉汇率", "FX Cross Rates")], answered)).toBe("外汇交叉汇率");
    // A one-letter active ticker is not taken out of the middle of a word.
    expect(enter("fx", [fn("FX Cross Rates")], answered, "F")).toBe("FX Cross Rates");
    expect(enter("he", [fn("Help", "", "HE")], answered)).toBe("Help");
    // Letters that only occur inside or across words name nothing, nor does a row further down.
    expect(enter("ll", [fn("Scroll Speed")], answered)).toBeUndefined();
    expect(enter("fx", [fn("Font Size", "text extra"), fn("FX Cross Rates")], answered)).toBeUndefined();
  }
  // HE is a listing too, so Help waits until search has not found it.
  expect(enter("he", [fn("Help")], false)).toBeUndefined();
  expect(enter("he", [fn("Help")], true)).toBe("Help");
  expect(enter("he", [fn("Help")], true, "H")).toBe("Help");
  expect(enter("he", mergePlainRootTickerResults("he", [resultItem("HE", "HE", "NYSE")], [fn("Help")]), true)).toBe("HE");
});

test("two letters run the future or the share class they name, and never the future of a code a security keeps", () => {
  const enter = (query: string, rows: ResultItem[]) => shortSymbolDefaults(query, mergePlainRootTickerResults(query, rows, []), {
    answered: true, activeTicker: null, order: {},
  }).filter(isDefaultSelectable).map((row) => row.id);
  // Search files a future under its continuous symbol alone.
  const bond = [resultItem("ZB=F", "ZB=F", "CBT"), resultItem("ZBH", "ZBH", "NYSE")];
  for (const query of ["zb", "ZB"]) expect(enter(query, bond)).toEqual(["ZB=F"]);
  const gas = [resultItem("NG=F", "NG=F", "NYM"), resultItem("NGG", "NGG", "NYSE")];
  expect(enter("ng", gas)).toEqual([]);
  expect(enter("ng", [resultItem("NG", "NG", "AMEX"), ...gas])).toEqual(["NG"]);
  expect(enter("bf", [resultItem("BFAM", "BFAM", "NYSE"), resultItem("BF.B", "BF.B", "NYSE")])).toEqual(["BF.B"]);
});

test("rows a two-letter word leaves without Enter are selected in the order they are drawn", () => {
  const order = { sectionOrder: "app-first" as const };
  const rows = orderListResults([
    { ...resultItem("move", "Move to New Layout", "", "action"), category: "Focused Pane", disabled: true },
    { ...resultItem("msft", "MSFT", "NASDAQ"), category: "Instruments" },
  ], order);
  const left = shortSymbolDefaults("mt", rows, { answered: true, activeTicker: null, order });
  const drawn = buildListRows({ kind: "root", title: "", emptyLabel: "", emptyDetail: "", results: left, selectedIdx: -1, hoveredIdx: null, ...order } as Parameters<typeof buildListRows>[0]);
  expect(drawn.flatMap((row) => row.kind === "item" ? [row.item.id] : [])).toEqual(left.map((row) => row.id));
});

test("standalone width variants preserve listing keys and explicit venue defaults", () => {
  for (const [raw, expected] of [["ＭＴ：ＮＹＳＥ", "MT:NYSE"], ["０７００：ＨＫＥＸ", "0700:HKEX"],
    ["ＢＲＫ．Ｂ", "BRK.B"], ["ＭＳＦＴ", "MSFT"], ["ＱＱ：", "QQ:"]] as const) {
    expect(tickerLookupText(raw)).toBe(expected);
  }
  for (const raw of ["ＱＱ ＭＴ", "ＭＴ QQ", "腾讯控股－Ｒ", "Ａ①", "ＥＴＦ 300"]) expect(tickerLookupText(raw)).toBe(raw);
  // The add row hands the bar "MT:", and the venue may go on in the other width.
  for (const raw of ["MT:NY", "MT:ＮＹ", "ＭＴ：ＮＹ"]) expect(typedListingChoice(raw)).toEqual({ symbol: "MT", suffix: "NY" });
  expect(typedListingChoice("ＱＱ ＭＴ：")).toBeNull();
  const peer = resultItem("peer", "MT", "NASDAQ");
  const exact = resultItem("exact", "MT", "NYSE");
  const foreign = resultItem("other", "MT", "AMS");
  // US venues are peers: with no listing on the one typed, Enter opens the ticker where it trades (SPY:NYSE, on ARCA).
  expect(venueDropdownResults("MT", [foreign, peer], "NYSE").filter(isDefaultSelectable).map((row) => row.id)).toEqual(["peer"]);
  expect(venueDropdownResults("MT", [foreign, peer, exact], "NYSE").find(isDefaultSelectable)).toEqual({ ...exact, category: "Exact Match" });
});

test("a local name can receive Enter after a search failure without picking an ambiguous or partial match", async () => {
  const opened: string[] = [];
  const failed = tickerSearchFailureItems(new Error("offline"), "GZMT", []);
  expect(failed.some(isDefaultSelectable)).toBe(false);
  expect(failed[0]?.lines?.[0]?.segments[0]?.text).toBe("Try again in a moment");
  for (const query of ["guizhoumaotai", "GZMT", "ylgf", "GZM"]) {
    const rows = appendEquityRows(failed, await readMainlandNames(query), key => { if (key) opened.push(key); });
    expect(rows.at(-1)).toMatchObject({ id: "search-error", disabled: true, label: "Online search failed · local matches" });
    const first = orderListResults(rows).find(isDefaultSelectable);
    if (query === "ylgf" || query === "GZM") expect(first).toBeUndefined();
    else await first!.action();
  }
  expect(opened).toEqual(["600519:SSE", "600519:SSE"]);
  expect(appendEquityRows(failed, null, () => {})).toBe(failed);
});

test("name suggestions leave literal listings first and only open a selected qualified code", async () => {
  const opened: string[] = [];
  const open = (key?: string) => { if (key) opened.push(key); };
  const etf = resultItem("etf", "PAYH", "BATS", "search");
  const rows = appendEquityRows([etf], await readMainlandNames("PAYH"), open);
  expect(rows[0]).toBe(etf);
  expect(rows[1]).toMatchObject({ label: "000001:SZSE", name: "平安银行", category: "Instruments" });
  await rows[1]!.action();
  expect(opened).toEqual(["000001:SZSE"]);
  const saved = resultItem("saved", "002594:SZSE", "SZSE");
  expect(appendEquityRows([saved], await readMainlandNames("byd"), open)).toEqual([saved]);
  const multiple = appendEquityRows([], await readMainlandNames("ylgf"), open);
  expect(multiple[0]?.disabled).toBe(true);
  expect(multiple.filter((row) => row.kind === "search")).toHaveLength(5);
  expect(multiple.every((row) => row.disabled || row.defaultSelectable === false)).toBe(true);
});

test("fund name collisions require a choice and preserve other venues and saved labels", async () => {
  const opened: string[] = [];
  const open = (key: string) => { opened.push(key); };
  const saved = { ...resultItem("saved", "510300", "SSE"), name: "My ETF" };
  const foreign = resultItem("foreign", "510300", "KRX", "search");
  const rows = appendEquityRows([foreign, saved], await readListingNames("300ETF"), open);
  expect(rows[0]).toBe(foreign);
  expect(rows[1]).toMatchObject({ name: "My ETF", badge: "ETF", defaultSelectable: false });
  expect(rows.filter(isDefaultSelectable)).toEqual([foreign]);
  expect(rows[1]?.lines?.[0]?.segments[0]?.text).toBe("华泰柏瑞基金管理有限公司");
  const one = appendEquityRows([], await readListingNames("159919"), open);
  expect(one[0]).toMatchObject({ label: "159919:SZSE", badge: "ETF", defaultSelectable: true });
  await one[0]!.action();
  expect(opened).toEqual(["159919:SZSE"]);
});

test("pending counter names cannot default to a saved alias or busy fallback", async () => {
  const saved = { ...resultItem("saved", "0700:HKEX", "HKEX"), name: "腾讯控股R" };
  const wrong = { ...resultItem("wrong", "80700", "HKEX"), listing: {
    name: "Tencent", exchange: "HKEX", currency: "HKD", type: "STK",
  } };
  for (const query of ["腾讯控股R", "腾讯控股R:HKEX", "騰訊控股－Ｒ", "小米集团WR", "京东集团SWR"]) {
    expect(isCounterName(query), query).toBe(true);
  }
  for (const id of ["search-busy", "search-error"]) {
    const status = { ...resultItem(id, "Search", "", "info"), disabled: true };
    const pending = appendEquityRows([saved, status], { listings: [], exact: false }, () => {});
    expect(pending.map(row => row.id)).toEqual(["saved", id]);
    expect(pending.some(isDefaultSelectable)).toBe(false);
    for (const query of ["腾讯控股R:HKEX", "腾讯控股-R"]) {
      const matches = await readListingNames(query);
      const verified = appendEquityRows([saved, status], matches, () => {});
      expect(verified.filter(isDefaultSelectable).map(row => row.label)).toEqual(["80700:HKEX"]);
      expect(appendEquityRows([saved, wrong, status], matches, () => {}).some(isDefaultSelectable)).toBe(false);
    }
  }
});

test("a conflicting saved RMB line stays reachable with a note and never leads", async () => {
  const contract = (currency: string) => ({
    broker_contracts: [{ brokerId: "test", symbol: "80700", secType: "STK", currency }],
  });
  const other = { ...resultItem("adr", "TCEHY", "OTC", "search"), name: "Tencent ADR" };
  for (const query of ["腾讯控股R", "腾讯控股-R"]) {
    const matches = await readListingNames(query);
    const list = (metadata: Parameters<typeof createTestTicker>[2], onScreen = true) => {
      const ticker = createTestTicker("80700", "Mine", { exchange: "HKEX", ...metadata });
      const rows = [...onScreen ? [resultItem("saved", "80700", "HKEX")] : [], other];
      return appendEquityRows(rows, matches, () => {}, new Map([["80700", ticker]]));
    };
    // No saved currency proves nothing, and a broker files the RMB line under CNH.
    for (const metadata of [{ currency: "" }, { currency: undefined }, { currency: "CNH" }, { currency: "CNY" },
      { currency: "CNY", ...contract("CNH") }, { currency: "", ...contract("CNY") }]) {
      const rows = list(metadata);
      expect(rows.map((row) => row.id), JSON.stringify(metadata)).toEqual(["saved", "adr"]);
      expect(rows.find(isDefaultSelectable)?.id).toBe("saved");
    }
    for (const metadata of [{ currency: "HKD" }, { currency: "CNY", ...contract("HKD") }]) {
      const rows = list(metadata);
      expect(rows.map((row) => row.id), JSON.stringify(metadata)).toEqual(["saved", "adr", "counter-conflict:80700:HKEX"]);
      expect(rows.some(isDefaultSelectable)).toBe(false);
      expect(rows[0]?.disabled).toBeFalsy();
      // Saved under a name the search did not match, it is still offered by its code.
      const unlisted = list(metadata, false);
      expect(unlisted.map((row) => row.id)).toEqual(["adr", "counter-conflict:80700:HKEX", "mainland:80700:HKEX"]);
      expect(unlisted.some(isDefaultSelectable)).toBe(false);
    }
  }
});

test("SMART routing uses the public venue for deduplication and counter selection", async () => {
  const smart = {
    ...resultItem("smart", "0700", "HKEX", "search"),
    listing: { name: "Tencent", exchange: "SMART", type: "STK", currency: "HKD" },
  };
  const rows = appendEquityRows([smart], await readListingNames("TXKG : XHKG"), () => {});
  expect(rows.filter((row) => row.kind === "search").map((row) => row.label)).toEqual(["0700", "80700:HKEX"]);
  const rmb = await readListingNames("腾讯控股-R : HKEX");
  expect(appendEquityRows([smart], rmb, () => {}).map((row) => row.label)).toEqual(["80700:HKEX"]);
  const foreign = { ...smart, right: "LSE" };
  expect(appendEquityRows([foreign], rmb, () => {})[0]).toBe(foreign);
});

test("local names preserve the literal row and require a choice between Tencent counters", async () => {
  const opened: string[] = [];
  const open = (key: string) => { opened.push(key); };
  const literal = resultItem("literal", "TXKG", "NYSE", "search");
  const rows = appendEquityRows([literal], await readEquityNames("TXKG"), open);
  expect(rows[0]).toBe(literal);
  expect(rows.filter(isDefaultSelectable)).toEqual([literal]);
  await rows.find((row) => row.label === "80700:HKEX")!.action();
  expect(opened).toEqual(["80700:HKEX"]);
  const hkd = resultItem("hk", "00700", "HKEX", "search");
  const combined = appendEquityRows([hkd], await readEquityNames("腾讯控股"), open);
  expect(combined.filter((row) => row.kind === "search")).toHaveLength(2);
  expect(combined.filter(isDefaultSelectable)).toEqual([]);
  const rmb = appendEquityRows([hkd], await readEquityNames("腾讯控股-R"), open);
  expect(rmb.map((row) => row.label)).toEqual(["80700:HKEX"]);
});

test.each([["MAP", "World Map"], ["FXC", "FX Cross Rates"], ["CAT", "Series Catalog"], ["GE", "P/E Across Tickers"], ["HP", "Price History"], ["BR", "Brokers"], ["G", "Chart"], ["CMP", "Compare"]])(
  "%s runs its exact function while keeping its colliding listings selectable",
  (symbol, label) => {
    const shortcut = { ...resultItem("function", label, "", "command"), category: "Functions", shortcutQuery: symbol };
    const ticker = symbol === "MAP" ? resultItem("listing", "MAP:MCE", "MCE", "search") : resultItem("listing", symbol, "NASDAQ", "search");
    const alias = { ...resultItem("alias", "CL=F", "NYMEX", "search"), category: "Exact Match" };
    const otherVenue = resultItem("other-venue", `${symbol}:TSX`, "TSX", "search");
    expect(orderListResults(mergeShortcutTickerResults(symbol, [alias, ticker, otherVenue], [shortcut]), { sectionOrder: "ranked" })
      .map((row) => row.id)).toEqual(["function", "listing", "other-venue"]);
    expect(mergeShortcutTickerResults(symbol, [ticker], [{ ...shortcut, disabled: true }])[0]?.id).toBe("listing");
    expect(mergeShortcutTickerResults(symbol, [alias], [shortcut])).toEqual([shortcut]);
    expect(wordNamesCommand(symbol, [shortcut])).toBe(false);
    const lowercase = symbol.toLowerCase();
    expect(wordNamesCommand(lowercase, [shortcut])).toBe(true);
    expect(orderListResults(mergePlainRootTickerResults(lowercase, [ticker], [shortcut]), {
      categoryPriorities: exactMatchAfterCommands(),
    }).map((row) => row.id)).toEqual(["function", "listing"]);
  },
);

test("Chinese index names select the named venue even when the number also trades elsewhere", () => {
  const reading = readRootTickerQuery("上证指数")!;
  expect(reading.search).toBe("000001.SS");
  expect(reading.names(resultItem("index", "000001", "SSE", "search"))).toBe(true);
  expect(reading.names(resultItem("bank", "000001", "SZSE", "search"))).toBe(false);
  const bank = resultItem("saved", "000001:SZSE", "SZSE");
  const index = { ...resultItem("index", "000001", "XSHG", "search"), instrumentType: "INDEX" };
  const rows = mergePlainRootTickerResults(reading.search, [bank], [], reading);
  expect(rows.map(row => row.id)).toEqual(["saved"]);
  expect(rows[0]!.action).toBe(bank.action);
  expect(rows.some(isDefaultSelectable)).toBe(false);
  expect(reading.names({ ...index, instrumentType: "EQUITY" })).toBe(false);
  expect(mergePlainRootTickerResults(reading.search, [bank, index], [], reading)
    .find(isDefaultSelectable)?.id).toBe("index");
  expect(mergePlainRootTickerResults("000001", [bank], []).find(isDefaultSelectable)?.id).toBe("saved");
});

test("keeps completed ticker-search results authoritative over provisional rows", () => {
  const authoritative = [
    resultItem("ranked:AAPL", "AAPL", "Equity NASDAQ"),
    resultItem("ranked:APC", "APC", "Equity XETRA"),
  ];
  const provisional = [
    resultItem("local:APC", "APC", "Equity XETRA"),
    resultItem("local:AAPL", "AAPL", "Equity NASDAQ"),
  ];

  expect(mergeTickerSearchResultItems("Apple", authoritative, provisional).map((item) => item.id)).toEqual([
    "ranked:AAPL",
    "ranked:APC",
  ]);

  const noResults = resultItem("no-results", "No matches for Apple", "", "info");
  expect(mergeTickerSearchResultItems("Apple", [noResults], [])).toEqual([noResults]);
});

test("an explicit market keeps cached and saved alternatives out of the default selection", () => {
  const hk = resultItem("hk", "3988", "HKEX", "search");
  const sh = resultItem("sh", "601988", "SSE");
  const defaults = (...args: Parameters<typeof mergeTickerSearchResultItems>) =>
    mergeTickerSearchResultItems(...args).filter(isDefaultSelectable);
  expect(defaults("中国银行:HKEX", [hk], [sh]).map(row => row.id)).toEqual(["hk"]);
  expect(defaults("中国银行:NYSE", [hk], [sh])).toEqual([]);
  expect(defaults("510300:HKEX", [], [sh])).toEqual([]);
  expect(defaults("中国银行", [hk], [sh])).toHaveLength(2);
  expect(defaults("中国银行:XHKG", [hk, sh], []).map(row => row.id)).toEqual(["hk"]);
  expect(defaults("NET:N", [hk, sh], [])).toHaveLength(2);
});

test("exact-match categories preserve a requested listing's venue", () => {
  const items = mergeTickerSearchResultItems("VOD.L", [
    { ...resultItem("london", "VOD", "LSE", "search"), category: "Other Listings" },
    { ...resultItem("cboe", "VODL", "CBOE", "search"), category: "Other Listings" },
  ], []);
  expect(items[0]?.category).toBe("Exact Match");
  expect(items[1]?.category).not.toBe("Exact Match");
});

test("exact-match promotion never treats a futures or FX spelling as an equity", () => {
  for (const [query, lookalike] of [["ES=F", "ESF"], ["EUR/USD", "EURUSD"], ["JPY=X", "JPYX"]]) {
    const rows = mergeTickerSearchResultItems(query!, [
      { ...resultItem("equity", lookalike!, "MTA", "search"), category: "Other Listings" },
      { ...resultItem("market", query!, "", "search"), category: "Other Listings" },
    ], []);
    expect(rows[0]?.category).not.toBe("Exact Match");
    expect(rows[1]?.category).toBe("Exact Match");
    expect(mergePlainRootTickerResults(query!, rows, [resultItem("pane", "Research", "", "action")])[0]?.id)
      .toBe("market");
  }
});

test("crypto punctuation aliases never outrank the verified exact symbol in command results", () => {
  const rows = mergeTickerSearchResultItems("SHIB-USD", [
    { ...resultItem("alias", "SHIB/USD", "COINBASE PRO", "search"), category: "Other Listings", instrumentType: "Digital Currency" },
    { ...resultItem("exact", "SHIB-USD", "CCC", "search"), category: "Other Listings", instrumentType: "CRYPTOCURRENCY" },
  ], []);
  expect(rows[0]?.category).not.toBe("Exact Match");
  expect(rows[1]?.category).toBe("Exact Match");
  expect(mergePlainRootTickerResults("SHIB-USD", rows, [resultItem("pane", "Research", "", "action")])[0]?.id).toBe("exact");
});

test("\"full\" runs Fullscreen Pane: a line that stopped trading goes last, and a word naming a command puts the command first", () => {
  const fullscreen = { ...resultItem("fullscreen", "Fullscreen Pane", "", "action"), category: "Focused Pane", searchText: "maximize maximise zoom", commandWords: ["fullscreen", "full", "maximize"] };
  const delisted = { ...resultItem("eq-full", "FULL", "NASDAQ", "search"), category: "Other Listings", stoppedTrading: true };
  const other = { ...resultItem("fuller", "FUL", "NYSE", "search"), category: "Other Listings" };
  // Research Search answers "full" by its "full text" keyword, ranked above the command by the bar's own matching.
  const research = { ...resultItem("research", "Research Search", "", "action"), category: "Panes", shortcutQuery: "SRCH", searchText: "full text" };
  const merged = mergePlainRootTickerResults("full", [delisted, other], [research, fullscreen]);
  // EQ FULL, last traded in 2016, is no exact match: it follows the other listings.
  expect(merged.map((item) => [item.id, item.category])).toEqual([
    ["fullscreen", "Focused Pane"], ["research", "Panes"], ["fuller", "Instruments"], ["eq-full", "Instruments"],
  ]);
  // A listing that trades keeps its exact match, under the command the word names when typed in small letters.
  const trading = { ...delisted, stoppedTrading: undefined };
  const rows = mergePlainRootTickerResults("full", [trading], [fullscreen]);
  expect(wordNamesCommand("full", [fullscreen])).toBe(true);
  expect(wordNamesCommand("maxim", [fullscreen])).toBe(true);
  expect(orderListResults(rows, { sectionOrder: "app-first", categoryPriorities: exactMatchAfterCommands() }).map((item) => item.id))
    .toEqual(["fullscreen", "eq-full"]);
  // Capitals are a ticker, and three letters name a command only as its whole word: "ask" is Ask Gloom, above EQ ASK.
  expect(wordNamesCommand("FULL", [fullscreen])).toBe(false);
  expect(wordNamesCommand("ful", [fullscreen])).toBe(false);
  const askGloom = { ...resultItem("pane-template:askg", "Ask Gloom", "", "command"), category: "Panes", shortcutQuery: "ASKG" };
  expect(wordNamesCommand("ask", [askGloom])).toBe(true);
  expect(wordNamesCommand("ASK", [askGloom])).toBe(false);
  const ask = { ...resultItem("eq-ask", "ASK", "SET", "search"), category: "Other Listings" };
  expect(orderListResults(mergePlainRootTickerResults("ask", [ask], [askGloom]), { sectionOrder: "app-first", categoryPriorities: exactMatchAfterCommands() })
    .map((item) => item.id)).toEqual(["pane-template:askg", "eq-ask"]);
  // A function's examples name no command: "nvda" is not EXPO's `NVDA=40%`.
  expect(wordNamesCommand("nvda", [{ ...resultItem("expo", "Exposure", "", "action"), shortcutQuery: "EXPO", searchText: "AAPL=60% NVDA=40%" }])).toBe(false);
  expect(orderListResults(rows, { sectionOrder: "app-first" }).map((item) => item.id)).toEqual(["eq-full", "fullscreen"]);
});

// The AI's rows repeat the word ("nvda · Ask Gloom", "NVDA · Open security details"), and any word of a function's name counted.
test("a lowercase ticker keeps its exact match beside the AI's rows, functions that merely contain it and actions that describe it", () => {
  for (const word of ["nvda", "tsla", "cash", "open", "team", "docu"]) {
    const bar = [
      { ...resultItem("ask", `${word} · Ask Gloom`, "", "action"), category: "Ask AI", searchChoice: { kind: "ask-gloom" as const } },
      { ...resultItem("assist", `${word.toUpperCase()} · Open security details`, "", "action"), category: "Ask AI", searchChoice: { kind: "assist" as const, input: `DES ${word}` } },
      { ...resultItem("pane-template:jobs:", `Jobs ${word} postings`, "", "action"), category: "Panes", searchText: `${word} hiring` },
      { ...resultItem("flow", "Fund Flows", "", "action"), category: "Panes", shortcutQuery: "FLOW", searchText: `${word} cash open` },
      // An action's label and search text describe it: "Hide Cash Positions" and "Open Brokers" name no ticker away.
      { ...resultItem("pane-setting:hideCash", "Hide Cash Positions", "", "action"), category: "Portfolio Pane Settings", searchText: `Portfolio Hide Cash Positions ${word}` },
      { ...resultItem("open-brokers", `${word[0]!.toUpperCase()}${word.slice(1)} Brokers`, "", "command"), category: "Broker", searchText: `Open Brokers ${word}` },
    ];
    expect(wordNamesCommand(word, bar), word).toBe(false);
    const listing = { ...resultItem("listing", word.toUpperCase(), "NASDAQ", "search"), category: "Other Listings" };
    expect(mergePlainRootTickerResults(word, [listing], bar)[0]?.category, word).toBe("Exact Match");
  }
});

test("an exact symbol that stopped trading stays first unless a live listing or a command answers the word", () => {
  const sivb = { ...resultItem("sivb", "SIVB", "NASDAQ", "search"), category: "Other Listings", stoppedTrading: true };
  const other = { ...resultItem("sivbq", "SIVBQ", "OTC", "search"), category: "Other Listings" };
  expect(mergePlainRootTickerResults("SIVB", [other, sivb], []).map((item) => [item.id, item.category]))
    .toEqual([["sivb", "Exact Match"], ["sivbq", "Instruments"]]);
  const live = { ...resultItem("sivb-live", "SIVB", "LSE", "search"), category: "Other Listings" };
  expect(mergePlainRootTickerResults("SIVB", [sivb, live], []).map((item) => [item.id, item.category]))
    .toEqual([["sivb-live", "Exact Match"], ["sivb", "Instruments"]]);
});

// Search sends no coin for BTC (or sends it last): the bar showed Grayscale's trust and four companies, never bitcoin.
test("a major coin's bare ticker offers the coin, first when the listing ahead cannot be it", () => {
  const listing = (symbol: string, name: string, exchange: string, type = "Common Stock"): InstrumentSearchResult => (
    { providerId: "gloomberb-cloud", symbol, name, exchange, type }
  );
  const order = (query: string, results: InstrumentSearchResult[]) => withMajorCoinCandidate(
    query,
    buildTickerSearchCandidates({ query, tickers: new Map(), providerResults: results, totalLimit: 30 }),
    new Map(),
  ).map((candidate) => `${candidate.symbol}:${candidate.result?.exchange}`);

  // A fund named for the coin cannot be it: the coin leads, the row search sent last moving up.
  expect(order("BTC", [
    listing("BTC", "Grayscale Bitcoin Mini Trust ETF", "ARCA", "ETF"),
    listing("BTC", "BTC Health Ltd.", "CXA"),
    listing("BTC-USD", "Bitcoin USD", "CCC", "CRYPTOCURRENCY"),
  ]).slice(0, 2)).toEqual(["BTC-USD:CCC", "BTC:ARCA"]);
  // A live company of those letters keeps the lead; the coin, which search did not send, follows it.
  expect(order("LINK", [listing("LINK", "Interlink Electronics, Inc.", "NASDAQ"), listing("LINK", "Link Net Tbk.", "JAKARTA")]))
    .toEqual(["LINK:NASDAQ", "LINK-USD:CCC", "LINK:JAKARTA"]);
  expect(order("AAPL", [listing("AAPL", "Apple Inc.", "NASDAQ")])).toEqual(["AAPL:NASDAQ"]);

  const rows = mergeTickerSearchResultItems("BTC", [
    { ...resultItem("coin", "BTC-USD", "CCC", "search"), category: "Other Listings", instrumentType: "CRYPTOCURRENCY" },
    { ...resultItem("pair", "BCH-USD", "CCC", "search"), category: "Other Listings", instrumentType: "CRYPTOCURRENCY" },
  ], []);
  expect(rows.map((row) => row.category)).toEqual(["Exact Match", "Other Listings"]);
});

// SPX in the bar listed SpaceX's six German lines first and the S&P 500 twelfth; `fn SEAS SPX` opens ^SPX.
test("an index root leads with its index, unless a US listing or a saved ticker trades as the letters", () => {
  const listing = (symbol: string, name: string, exchange: string, type = "Common Stock"): InstrumentSearchResult => (
    { providerId: "gloomberb-cloud", symbol, name, exchange, type }
  );
  const order = (query: string, results: InstrumentSearchResult[], tickers = new Map()) => withTypedInstrumentCandidates(
    query,
    buildTickerSearchCandidates({ query, tickers, providerResults: results, totalLimit: 30 }),
    tickers,
  ).map((candidate) => `${candidate.symbol}:${candidate.result?.exchange ?? candidate.ticker?.metadata.exchange}`);

  expect(order("spx", [listing("SPX", "Space Exploration Technologies Corp.", "XETRA"), listing("SPX", "Spirax Group plc", "LSE"),
    { ...listing("^GSPC", "S&P 500", "SNP", "INDEX"), searchAliases: ["SPX"] }]).slice(0, 2)).toEqual(["^SPX:", "SPX:XETRA"]);
  // A root with no listing at all, and one quoted under another symbol (VHSI is ^HSIL).
  expect(order("VIX", [])).toEqual(["^VIX:"]);
  expect(order("vhsi", [])).toEqual(["^HSIL:"]);
  // An index search sent keeps its own row, moved to the front.
  expect(order("NDX", [listing("NDX", "Nordex SE", "XETRA"), listing("^NDX", "NASDAQ-100", "NIM", "INDEX")])).toEqual(["^NDX:NIM", "NDX:XETRA"]);
  // MOVE trades as Corvex in New York, as every command reads it: the index follows it.
  expect(order("MOVE", [listing("MOVE", "Corvex, Inc.", "NASDAQ"), listing("MOVE", "Movella", "TSX")])).toEqual(["MOVE:NASDAQ", "^MOVE:", "MOVE:TSX"]);
  // A ticker saved under the letters is what the user meant by them before.
  const saved = new Map([["RUT", createTestTicker("RUT", "Saved RUT")]]);
  expect(order("RUT", [], saved).map((key) => key.split(":")[0])).toEqual(["RUT", "^RUT"]);
  // Neither a caret nor a word that is no root adds an index.
  expect(order("^SPX", [listing("^SPX", "S&P 500 Index", "", "INDEX")])).toEqual(["^SPX:"]);
  expect(order("AAPL", [listing("AAPL", "Apple Inc.", "NASDAQ")])).toEqual(["AAPL:NASDAQ"]);

  // The index is the exact match for its root, as the coin is for BTC.
  const rows = mergeTickerSearchResultItems("spx", [
    { ...resultItem("index", "^SPX", "", "search"), detail: "S&P 500 Index", category: "Other Listings", instrumentType: "INDEX" },
  ], []);
  expect(rows.map((row) => row.category)).toEqual(["Exact Match"]);
});

test("an index typed by its code is the exact match; the fund named for it and a name search are not", () => {
  const rows = (query: string) => mergeTickerSearchResultItems(query, [
    { ...resultItem("index", "^BVSP", "B3", "search"), detail: "Ibovespa", category: "Primary Listing", instrumentType: "INDEX", searchAliases: ["^BVSP", "IBOV", "IBOV Index"] },
    { ...resultItem("fund", "IBOV11", "B3", "search"), detail: "IBOV11 Fund", category: "Other Listings", instrumentType: "Common Stock", searchAliases: ["IBOV11"] },
  ], []);
  for (const query of ["IBOV", "ibov", "IBOV Index"]) {
    expect(rows(query).map((item) => [item.id, item.category]), query).toEqual([["index", "Exact Match"], ["fund", "Other Listings"]]);
  }
  expect(rows("ibovespa")[0]?.category).toBe("Primary Listing");
  const pane: ResultItem = { id: "pane:news", label: "News", detail: "", category: "Panes", kind: "action", action: () => {} };
  expect(mergePlainRootTickerResults("IBOV", rows("IBOV"), [pane]).map((item) => [item.id, item.category])).toEqual([
    ["index", "Exact Match"],
    ["pane:news", "Panes"],
    ["fund", "Instruments"],
  ]);
});

test("a commodity typed by its name is the exact match with its benchmark future first; a name search is not", () => {
  const rows = (query: string) => mergeTickerSearchResultItems(query, [
    { ...resultItem("future", "GC=F", "CMX", "search"), detail: "Gold", category: "Funds & Derivatives", instrumentType: "FUTURE", searchAliases: ["GC=F", "Gold"] },
    { ...resultItem("company", "GOLD", "NYSE", "search"), detail: "Gold.com, Inc.", category: "Primary Listing", instrumentType: "Common Stock", searchAliases: ["GOLD"] },
  ], []);
  for (const query of ["gold", "Gold", "GOLD"]) {
    expect(rows(query).map((item) => [item.id, item.category]), query).toEqual([["future", "Exact Match"], ["company", "Exact Match"]]);
  }
  expect(rows("gold futures").map((item) => [item.id, item.category])).toEqual([["future", "Exact Match"], ["company", "Primary Listing"]]);
  expect(rows("gold miners").map((item) => item.category)).toEqual(["Funds & Derivatives", "Primary Listing"]);
  const pane: ResultItem = { id: "pane:news", label: "News", detail: "", category: "Panes", kind: "action", action: () => {} };
  expect(mergePlainRootTickerResults("gold", rows("gold"), [pane]).map((item) => item.id)).toEqual(["future", "company", "pane:news"]);
});

test("folds a plain query's symbol hits into one capped Instruments section behind the local rows", () => {
  const pane: ResultItem = {
    id: "pane:news",
    label: "News",
    detail: "",
    category: "Panes",
    kind: "action",
    action: () => {},
  };
  const providerItems = [
    resultItem("search:NVDA", "NVDA", "NASDAQ", "search"),
    // The saved row for the same symbol carries a different badge; one row per symbol.
    resultItem("goto:NVDA", "NVDA", "NASDAQ"),
    resultItem("search:NVDA.MX", "NVDA.MX", "Equity BMV", "search"),
    resultItem("search:NVD.DE", "NVD.DE", "Equity XETRA", "search"),
    resultItem("search:NVDL", "NVDL", "Fund NASDAQ", "search"),
    resultItem("search:NVDS", "NVDS", "Fund NASDAQ", "search"),
    resultItem("search:NVDX", "NVDX", "Fund NASDAQ", "search"),
    resultItem("search-error", "Search failed", "", "info"),
  ];

  const merged = mergePlainRootTickerResults("nvda", providerItems, [pane]);

  expect(merged.map((item) => [item.id, item.category])).toEqual([
    ["search:NVDA", "Exact Match"],
    ["pane:news", "Panes"],
    ["search:NVDA.MX", "Instruments"],
    ["search:NVD.DE", "Instruments"],
    ["search:NVDL", "Instruments"],
    ["search:NVDS", "Instruments"],
  ]);
  expect(merged.find((item) => item.id === "search:NVDA.MX")?.right).toBe("Equity BMV");
});

test("a plain query with no instruments keeps a busy or failed search's row, and drops a no-match one", () => {
  const pane: ResultItem = { id: "pane:news", label: "News", detail: "", category: "Panes", kind: "action", action: () => {} };
  const ids = (providerItems: ResultItem[]) => mergePlainRootTickerResults("semiconductor etf", providerItems, [pane]).map((item) => item.id);
  // A search that did not answer must not read as one that found nothing.
  expect(ids([resultItem("search-busy", "Search is busy", "", "info")])).toEqual(["pane:news", "search-busy"]);
  expect(ids([resultItem("search-error", "Search failed", "", "info")])).toEqual(["pane:news", "search-error"]);
  // One that found nothing leaves the list to say so.
  expect(ids([resultItem("no-results", "No matches", "", "info")])).toEqual(["pane:news"]);
});

test("a listing the server marks with the name as typed is an exact match beside the ticker's: 0005 for hsbc", () => {
  const row = (id: string, label: string, right: string, searchAliases?: string[]): ResultItem =>
    ({ ...resultItem(id, label, right, "search"), ...(searchAliases ? { searchAliases } : {}) });
  const merged = mergePlainRootTickerResults("hsbc", [
    row("hsbc-nyse", "HSBC", "NYSE"),
    row("hsba", "HSBA", "LSE", ["HSBA", "hsbc"]),
    row("hsbc-iex", "HSBC", "IEX"),
    row("0005", "0005", "HKEX", ["0005", "5", "hsbc"]),
    row("hbcyf", "HBCYF", "OTC"),
  ], []);
  expect(merged.filter((item) => item.category === "Exact Match").map((item) => item.id)).toEqual(["hsbc-nyse", "hsba", "hsbc-iex", "0005"]);
  // A saved listing search marked for the name is one too: MSFT, saved, for "micro".
  const saved: ResultItem = { ...resultItem("goto:MSFT", "MSFT", "NASDAQ"), searchAliases: ["MSFT", "micro"] };
  expect(mergePlainRootTickerResults("micro", [saved, row("micro", "MICRO", "SET")], []).map((item) => [item.id, item.category]))
    .toEqual([["goto:MSFT", "Exact Match"], ["micro", "Exact Match"]]);
});

test("each line the server marks with the word is a row of its own, not a further venue of the company's first: ccb's 0939 beside its 601939", () => {
  const query = "ccb";
  const items = buildTickerSearchCandidates({
    query, tickers: new Map(), providerResults: searchAnswers.answers.ccb as InstrumentSearchResult[], totalLimit: 30,
  }).map((candidate): ResultItem => ({
    ...resultItem(candidate.id, candidate.label, candidate.exchangeLabel ?? "", "search"),
    detail: candidate.detail, category: candidate.category, instrumentType: candidate.instrumentType,
    searchAliases: candidate.searchAliases, badge: formatInstrumentBadge(candidate),
  }));
  const merged = mergePlainRootTickerResults(query, mergeTickerSearchResultItems(query, items, []), []);
  // China Construction Bank's Hong Kong line, in the service's order, ahead of the other CCBs' further companies.
  expect(merged.map((item) => `${item.label}:${item.right}`)).toEqual(["CCB:NASDAQ", "601939:SSE", "0939:HKEX", "CCB:FWB2", "CCB:BVC"]);
});

/**
 * The class tag is what the eye sorts instruments by, so the mapping from a
 * provider's type strings has to stay put: an exchange-traded fund is not a
 * mutual fund, and an unclassified instrument gets no tag rather than a stand-in.
 */
test("names the instrument class for the badge column", () => {
  const search = (type: string) => ({ providerId: "gloom", symbol: "X", name: "X", exchange: "NYQ", type });
  expect(formatInstrumentBadge({ instrumentClass: "equity" })).toBe("EQ");
  const recent = { metadata: hydrateTickerMetadata({ ticker: "AAPL", exchange: ["CCC"] }) };
  expect(formatInstrumentBadge({ instrumentClass: "other", ticker: recent })).toBeUndefined();
  expect(formatInstrumentBadge({ instrumentClass: "fund", result: search("ETF") })).toBe("ETF");
  expect(formatInstrumentBadge({ instrumentClass: "fund", result: search("ETN") })).toBe("ETF");
  expect(formatInstrumentBadge({ instrumentClass: "fund", result: search("MUTUALFUND") })).toBe("FUND");
  expect(formatInstrumentBadge({ instrumentClass: "fund", result: search("Closed-end Fund") })).toBe("FUND");
  expect(formatInstrumentBadge({ instrumentClass: "other", result: search("MONEY_MARKET") })).toBe("FUND");
  expect(formatInstrumentBadge({
    instrumentClass: "fund",
    ticker: { metadata: { ticker: "VTI", assetCategory: "ETF" } } as never,
  })).toBe("ETF");
  expect(formatInstrumentBadge({ instrumentClass: "derivative", result: search("Warrant") })).toBe("DERIV");
  // The class codes a query can end with (ES FUT) are the badges of the rows they keep.
  expect(formatInstrumentBadge({ instrumentClass: "derivative", result: search("FUTURE") })).toBe("FUT");
  expect(formatInstrumentBadge({ instrumentClass: "other", result: search("INDEX") })).toBe("IDX");
  expect(formatInstrumentBadge({ instrumentClass: "other", result: search("CRYPTOCURRENCY") })).toBe("CRYP");
  expect(formatInstrumentBadge({ instrumentClass: "other", result: search("Unit") })).toBeUndefined();
});


test("a colon dropdown is one exact venue per row, narrowed by the exchange prefix", () => {
  const items = [
    resultItem("lse", "NET", "LSE", "search"),
    resultItem("nyse", "NET", "NYSE", "search"),
    resultItem("lookalike", "NETE", "NASDAQ", "search"),
    resultItem("command", "NET", "DES", "command"),
  ];
  expect(venueDropdownResults("NET", items, "").map((item) => [item.id, item.category])).toEqual([
    ["lse", "Exact Match"],
    ["nyse", "Exact Match"],
  ]);
  expect(venueDropdownResults("NET", items, "N").map((item) => item.right)).toEqual(["NYSE"]);
  expect(venueDropdownResults("NET", items, "X").map((item) => item.right)).toEqual(["LSE", "NYSE"]);
  expect(venueDropdownResults("NET", items, "LON").map((item) => item.right)).toEqual(["LSE"]);
  // A code Gloom Cloud reads as a venue the app has no code of: INTP:IDX is Jakarta's line, and a row saved on IDX.
  const intp = [resultItem("jakarta", "INTP", "JAKARTA", "search"), resultItem("saved", "INTP", "IDX"), resultItem("us", "INTP", "NYSE", "search")];
  expect(venueDropdownResults("INTP", intp, "IDX").map((item) => item.id)).toEqual(["jakarta", "saved"]);
  // EURUSD:FX and EURUSD:CCY pick the pair search lists on the currency venue.
  const pairs = [resultItem("eurusd", "EURUSD=X", "CCY", "search"), resultItem("fund", "EURUSD", "LSE", "search")];
  for (const suffix of ["FX", "CCY", ""]) {
    expect(venueDropdownResults("EURUSD", pairs, suffix).map((item) => item.id), suffix).toEqual(suffix ? ["eurusd"] : ["eurusd", "fund"]);
  }
  expect(venueDropdownResults("USDJPY", [resultItem("jpy", "JPY=X", "CCY", "search")], "FX").map((item) => item.id)).toEqual(["jpy"]);
  // A search that did not answer says so in the dropdown too, rather than leave it reading as no venue.
  expect(venueDropdownResults("NET", [resultItem("search-error", "Search failed", "", "info")], "").map((item) => item.id)).toEqual(["search-error"]);
});

test("plain exact-symbol search retains venue choices while deduplicating the same listing", () => {
  const items = [resultItem("gld:tsv", "GLD", "TSXV", "search"),
    resultItem("gld:nyse", "GLD", "NYSE", "search"), resultItem("gld:byma", "GLD", "BYMA", "search"),
    resultItem("gld:duplicate", "GLD", "XNYS", "search")];
  expect(mergePlainRootTickerResults("GLD", items, []).map((item) => item.id))
    .toEqual(["gld:tsv", "gld:nyse", "gld:byma"]);
});

test("an exact symbol keeps a row for each security before more exchanges of one, then looser hits", () => {
  const listing = (id: string, label: string, right: string, detail: string): ResultItem => ({
    ...resultItem(id, label, right, "search"), detail, badge: "EQ",
  });
  // Cloud's answer for SAP: SAP SE on nine venues, Saputo on Toronto last.
  const sapSe = ["NYSE", "XETRA", "XSTU", "FWB2", "VIE", "SWX", "MUNICH", "HANOVER", "BUD"]
    .map((venue) => listing(`sap:${venue}`, "SAP", venue, "SAP SE | Common Stock"));
  const providerItems = [
    ...sapSe,
    listing("sap:TSX", "SAP", "TSX", "Saputo Inc. | EQUITY"),
    listing("sapr", "SAPR", "IDX", "Saraswati Persada | Common Stock"),
  ];

  expect(mergePlainRootTickerResults("SAP", providerItems, []).map((item) => [item.id, item.category])).toEqual([
    ["sap:NYSE", "Exact Match"],
    ["sap:XETRA", "Exact Match"],
    ["sap:XSTU", "Exact Match"],
    ["sap:FWB2", "Exact Match"],
    ["sap:TSX", "Exact Match"],
  ]);
  // Fewer exact rows than the cap leave the rest to looser hits, as before.
  expect(mergePlainRootTickerResults("SAP", [sapSe[0]!, sapSe[1]!, providerItems.at(-1)!], [])
    .map((item) => item.id)).toEqual(["sap:NYSE", "sap:XETRA", "sapr"]);
});

test("both rows of a listing saved twice are listed, told apart by what they hold, the key typed first", () => {
  const row = (key: string, shares: number) => createTestTicker(key, "Kweichow Moutai", {
    exchange: "SSE", currency: "CNY", portfolios: ["main"], positions: [{ portfolio: "main", shares, avgCost: 10, broker: "manual" }],
  });
  const tickers = new Map([row("600519:SSE", 37), row("600519:XSHG", 83), createTestTicker("0700:HKEX", "Tencent", { exchange: "HKEX" })]
    .map((ticker) => [ticker.metadata.ticker, ticker]));
  const found: InstrumentSearchResult = { providerId: "cloud", symbol: "600519", exchange: "SSE", currency: "CNY", name: "Kweichow Moutai", type: "Common Stock" };
  for (const providerResults of [[], [found]]) {
    for (const [query, first, second] of [
      ["600519:XSHG", "600519:XSHG", "600519:SSE"], ["600519:SSE", "600519:SSE", "600519:XSHG"], ["600519", "600519:SSE", "600519:XSHG"],
    ] as const) {
      const listed = buildTickerSearchCandidates({ query, tickers, providerResults });
      const own = listed.filter((candidate) => candidate.label.startsWith("600519"));
      expect(own.map((candidate) => candidate.label)).toEqual([first, second]);
      expect(own.map((candidate) => twinHoldings(listed).get(candidate.id))).toEqual([first, second].map((key) => (key === "600519:SSE" ? "37 held" : "83 held")));
    }
  }
  // A listing saved once says nothing of the kind.
  const once = buildTickerSearchCandidates({ query: "0700", tickers, providerResults: [] });
  expect(twinHoldings(once).size).toBe(0);
});

test("one exchange is one exact row however the listing is spelled", () => {
  const items = [
    resultItem("saved:SAP", "SAP", "NYSE"),
    resultItem("saved:SAP:XETR", "SAP:XETR", "XETRA"),
    resultItem("search:XETRA", "SAP", "XETRA", "search"),
    resultItem("search:FWB2", "SAP", "FWB2", "search"),
  ];
  expect(mergePlainRootTickerResults("SAP", items, []).map((item) => item.id))
    .toEqual(["saved:SAP", "saved:SAP:XETR", "search:FWB2"]);
  // Cloud answers BRK.B and its BRK-B spelling with a row each for NYSE.
  const berkshire = [
    resultItem("dot:NYSE", "BRK.B", "NYSE", "search"),
    resultItem("dot:IEX", "BRK.B", "IEX", "search"),
    resultItem("dash:NYSE", "BRK-B", "NYSE", "search"),
    resultItem("compact:BMV", "BRKB", "BMV", "search"),
  ];
  expect(mergePlainRootTickerResults("BRK.B", berkshire, []).map((item) => item.id))
    .toEqual(["dot:NYSE", "dot:IEX", "compact:BMV"]);
});

test("a Bloomberg code's listing is the exact match; an unknown market code or a near miss offers the row it was read from above Ask AI", () => {
  const search = (id: string, label: string, right: string): ResultItem => ({ ...resultItem(id, label, right, "search"), category: "Other Listings" });
  const ask: ResultItem = { id: "ask", label: "Ask AI", detail: "", category: "Ask AI", kind: "action", action: () => {} };
  const merged = (query: string, rows: ResultItem[]) => mergePlainRootTickerResults(readRootTickerQuery(query)!.search, rows, [ask], readRootTickerQuery(query))
    .map((item) => [item.id, item.category]);
  const vod = [search("adr", "VOD", "NASDAQ"), search("lse", "VOD", "LSE"), search("xetra", "VODI", "XETRA")];
  expect(merged("VOD LN", vod)).toEqual([["lse", "Exact Match"], ["ask", "Ask AI"], ["adr", "Instruments"], ["xetra", "Instruments"]]);
  expect(merged("VOD US Equity", vod)[0]).toEqual(["adr", "Exact Match"]);
  // Search lists Volvo's B shares as VOLV.B, the code glues the class on.
  expect(merged("VOLVB SS", [search("prague", "VOLVB", "PSE"), search("sto", "VOLV.B", "SFB")])[0]).toEqual(["sto", "Exact Match"]);
  const apple = [search("aapl", "AAPL", "NASDAQ"), search("other", "AAPLUSTRAD", "BSE")];
  for (const query of ["AAPL GY", "AAPL GP"]) {
    expect(merged(query, apple), query).toEqual([["aapl", DID_YOU_MEAN_CATEGORY], ["ask", "Ask AI"], ["other", "Instruments"]]);
  }
  expect(merged("700.HK", [search("tencent", "0700", "HKEX")])[0]).toEqual(["tencent", DID_YOU_MEAN_CATEGORY]);
  expect(merged("6758.JP", [search("sony", "6758", "JPX")])[0]).toEqual(["sony", DID_YOU_MEAN_CATEGORY]);
  expect(merged("BRK/B", [search("brk", "BRK.B", "NYSE")])[0]).toEqual(["brk", DID_YOU_MEAN_CATEGORY]);
  // A name before a legal form, lowercase company-name phrases (`nestle sw`), and US preferred tickers (`USB-PA`) stay untouched.
  for (const query of ["AAPL", "apple", "VOD.L", "AAPL MSFT", "vod ln", "nestle sw", "apple us", "USB-PA", "BAC-PL", "SAP SE", "SIEMENS AG", "P/E"]) expect(readRootTickerQuery(query), query).toBeNull();
  // Spaced and dashed exchange suffixes ("mbg-de", "vow3 de") promote the intended venue listing even beyond top 5.
  const mbgRows = [
    search("otc1", "MBGNF", "OTC"),
    search("otc2", "MBGYY", "OTC"),
    search("other1", "MBG1", "NYSE"),
    search("other2", "MBG2", "NASDAQ"),
    search("other3", "MBG3", "LSE"),
    search("xetra", "MBG", "XETRA"),
  ];
  expect(readRootTickerQuery("mbg-de")).toMatchObject({ search: "MBG.DE" });
  expect(merged("mbg-de", mbgRows)[0]).toEqual(["xetra", DID_YOU_MEAN_CATEGORY]);
  expect(readRootTickerQuery("vow3 de")).toMatchObject({ search: "VOW3.DE" });
});

test("ticker-search route preserves literal US preferreds and company-name lookups alongside suffix rewrites", async () => {
  const seenQueries: string[] = [];
  const dataProvider = createTestDataProvider({
    search: async (query) => {
      seenQueries.push(query);
      const q = query.trim().toUpperCase();
      if (q === "USB-PA") return [{ providerId: "test", symbol: "USB-PA", name: "U.S. Bancorp Series A Preferred", exchange: "NYSE", currency: "USD", type: "Preferred Stock" }];
      if (q === "USB.PA") return [{ providerId: "test", symbol: "USB", name: "USB Paris Listing", exchange: "EPA", currency: "EUR", type: "Common Stock" }];
      if (q === "NESTLE SW") return [{ providerId: "test", symbol: "NESN", name: "Nestle S.A.", exchange: "SWX", currency: "CHF", type: "Common Stock" }];
      if (q === "NESTLE.SW") return [{ providerId: "test", symbol: "NESTLE", name: "Wrong Rewrite Listing", exchange: "SWX", currency: "CHF", type: "Common Stock" }];
      if (q === "MBG.DE") return [{ providerId: "test", symbol: "MBG", name: "Mercedes-Benz Group AG", exchange: "XETRA", currency: "EUR", type: "Common Stock" }];
      if (q === "MBG-DE") return [{ providerId: "test", symbol: "MBGNF", name: "Many Bright Ideas Technologies Inc.", exchange: "OTC", currency: "USD", type: "Common Stock" }];
      if (q === "VOW3.DE") return [{ providerId: "test", symbol: "VOW3", name: "Volkswagen AG", exchange: "XETRA", currency: "EUR", type: "Common Stock" }];
      if (q === "FORD DE") return [{ providerId: "test", symbol: "F", name: "Ford Deutschland Motor Co.", exchange: "NYSE", currency: "USD", type: "Common Stock" }];
      if (q === "XYZ-DE") return [{ providerId: "test", symbol: "XYZ-DE", name: "XYZ Series DE Preferred", exchange: "NYSE", currency: "USD", type: "Preferred Stock" }];
      if (q === "XYZ.DE") return [{ providerId: "test", symbol: "XYZ", name: "XYZ Xetra AG", exchange: "XETRA", currency: "EUR", type: "Common Stock" }];
      return [];
    },
  });
  const tickers = new Map();

  // Literal US preferred USB-PA is never rewritten to USB.PA, and its exact NYSE preferred beats any `.PA` alias hit.
  expect(resolveTickerSearchRouteQueries("USB-PA")).toEqual({ rawQuery: "USB-PA", rewrittenQuery: null });
  seenQueries.length = 0;
  const pref = await searchTickerRouteCandidates({ routeQuery: "USB-PA", tickers, dataProvider });
  expect(pref.effectiveQuery).toBe("USB-PA");
  expect(pref.candidates[0]).toMatchObject({ symbol: "USB-PA", exchangeLabel: "NYSE" });
  expect(seenQueries[0]).toBe("USB-PA");

  seenQueries.length = 0;
  const wide = await searchTickerRouteCandidates({ routeQuery: "ＵＳＢ－ＰＡ", tickers, dataProvider });
  expect(wide.effectiveQuery).toBe(pref.effectiveQuery);
  expect(seenQueries[0]).toBe("USB-PA");

  // Existing company-name query `nestle sw` is never rewritten to NESTLE.SW, so the company match leads.
  expect(resolveTickerSearchRouteQueries("nestle sw")).toEqual({ rawQuery: "nestle sw", rewrittenQuery: null });
  seenQueries.length = 0;
  const nestle = await searchTickerRouteCandidates({ routeQuery: "nestle sw", tickers, dataProvider });
  expect(nestle.effectiveQuery).toBe("nestle sw");
  expect(nestle.candidates[0]).toMatchObject({ symbol: "NESN", exchangeLabel: "SWX" });
  expect(seenQueries[0]).toBe("nestle sw");

  // Intended dashed/spaced suffix forms promote the exact XETRA listing while keeping fallback hits.
  expect(resolveTickerSearchRouteQueries("mbg-de")).toEqual({ rawQuery: "mbg-de", rewrittenQuery: "MBG.DE" });
  const mbg = await searchTickerRouteCandidates({ routeQuery: "mbg-de", tickers, dataProvider });
  expect(mbg.effectiveQuery).toBe("MBG.DE");
  expect(mbg.candidates[0]).toMatchObject({ symbol: "MBG", exchangeLabel: "XETRA" });

  expect(resolveTickerSearchRouteQueries("vow3 de")).toEqual({ rawQuery: "vow3 de", rewrittenQuery: "VOW3.DE" });
  const vow3 = await searchTickerRouteCandidates({ routeQuery: "vow3 de", tickers, dataProvider });
  expect(vow3.effectiveQuery).toBe("VOW3.DE");
  expect(vow3.candidates[0]).toMatchObject({ symbol: "VOW3", exchangeLabel: "XETRA" });

  // When a literal ticker exists verbatim (`XYZ-DE`), the literal match wins even though a suffix rewrite (`XYZ.DE`) also matches.
  expect(resolveTickerSearchRouteQueries("XYZ-DE")).toEqual({ rawQuery: "XYZ-DE", rewrittenQuery: "XYZ.DE" });
  const literalWins = await searchTickerRouteCandidates({ routeQuery: "XYZ-DE", tickers, dataProvider });
  expect(literalWins.effectiveQuery).toBe("XYZ-DE");
  expect(literalWins.candidates[0]).toMatchObject({ symbol: "XYZ-DE", exchangeLabel: "NYSE" });
  expect(literalWins.candidates.some((item) => item.symbol === "XYZ" && item.exchangeLabel === "XETRA")).toBe(true);

  // Even when a short two-word query triggers a rewrite with no listing match (`ford de` -> `FORD.DE`), company-name lookup survives.
  expect(resolveTickerSearchRouteQueries("ford de")).toEqual({ rawQuery: "ford de", rewrittenQuery: "FORD.DE" });
  const ford = await searchTickerRouteCandidates({ routeQuery: "ford de", tickers, dataProvider });
  expect(ford.effectiveQuery).toBe("ford de");
  expect(ford.candidates[0]).toMatchObject({ symbol: "F", exchangeLabel: "NYSE" });
});

test("numeric aliases keep other listings selectable without marking a different code exact", () => {
  const hk = { ...resultItem("hk", "0981", "HKEX", "search"), searchAliases: ["688981"], category: "Other Listings" };
  const sh = resultItem("sh", "688981", "SSE", "search");
  const items = mergeTickerSearchResultItems("688981", [hk, sh], []);
  const rows = mergePlainRootTickerResults("688981", items, []);
  expect(rows.map((row) => row.id)).toEqual(["sh", "hk"]);
  expect(rows.filter((row) => row.category === "Exact Match").map((row) => row.id)).toEqual(["sh"]);
  const padded = { ...hk, label: "0700", searchAliases: ["700", "00700"] };
  expect(mergeTickerSearchResultItems("00700", [padded], [])[0]?.category).toBe("Exact Match");
});

test("explicit-venue queries keep off-venue listings non-default under Other Venues and announce no listing on the named venue", () => {
  const tencentHk: ResultItem = {
    ...resultItem("tencent", "0700", "HKEX", "search"),
    detail: "Tencent Holdings Limited",
    category: "Primary Listing",
    searchAliases: ["腾讯控股"],
  };
  const tencentOtc: ResultItem = {
    ...resultItem("tencent-otc", "TCEHY", "OTC", "search"),
    detail: "Tencent Holdings Limited",
    category: "Other Listings",
    searchAliases: ["腾讯控股"],
  };
  const rootOffVenue = orderListResults(mergePlainRootTickerResults("腾讯控股:NYSE", [tencentHk, tencentOtc], []), { sectionOrder: "app-first" });
  expect(rootOffVenue).toHaveLength(2);
  expect(rootOffVenue.map((row) => [row.id, row.category, row.otherVenue, row.defaultSelectable])).toEqual([
    ["tencent", OTHER_VENUES_CATEGORY, true, false],
    ["tencent-otc", OTHER_VENUES_CATEGORY, true, false],
  ]);
  expect(rootOffVenue.findIndex(isDefaultSelectable)).toBe(-1);

  const emptyState = getEmptyState("default", "腾讯控股:NYSE");
  expect(emptyState.label).toBe("No listing on NYSE");
  const listState = {
    kind: "root" as const,
    title: "Commands",
    query: "腾讯控股:NYSE",
    selectedIdx: -1,
    hoveredIdx: null,
    results: rootOffVenue,
    searching: false,
    emptyLabel: emptyState.label,
    emptyDetail: emptyState.detail,
    footerLeft: "",
    footerRight: "",
    sectionOrder: "app-first" as const,
  };
  const nativeRows = buildNativeListRows(listState, buildListRows(listState));
  expect(nativeRows.map((row) => row.kind === "message" || row.kind === "heading" ? [row.kind, row.label] : [row.kind])).toEqual([
    ["message", "No listing on NYSE"],
    ["spacer"],
    ["heading", OTHER_VENUES_CATEGORY],
    ["item"],
    ["item"],
  ]);

  const bocHk: ResultItem = { ...resultItem("boc-hk", "3988", "HKEX", "search"), category: "Primary Listing", detail: "Bank of China Limited", searchAliases: ["中国银行"] };
  const bocSh: ResultItem = { ...resultItem("boc-sh", "601988", "SSE", "search"), category: "Other Listings", detail: "Bank of China Limited", searchAliases: ["中国银行", "中国银行:HKEX"] };
  const mergedBoc = orderListResults(mergePlainRootTickerResults("中国银行:HKEX", [bocSh, bocHk], []), { sectionOrder: "app-first" });
  expect(mergedBoc.map((row) => [row.id, row.category, row.defaultSelectable !== false])).toEqual([
    ["boc-hk", "Exact Match", true],
    ["boc-sh", OTHER_VENUES_CATEGORY, false],
  ]);
  expect(mergedBoc.findIndex(isDefaultSelectable)).toBe(0);

  const routeBoc = orderListResults(mergeTickerSearchResultItems("中国银行:HKEX", [bocSh, bocHk], []), { sectionOrder: "ranked" });
  expect(routeBoc.map((row) => [row.id, row.category, row.defaultSelectable !== false])).toEqual([
    ["boc-hk", "Exact Match", true],
    ["boc-sh", OTHER_VENUES_CATEGORY, false],
  ]);

  const csi = resultItem("csi", "510300", "SSE", "search");
  expect(venueDropdownResults("510300", [csi], "HKEX")).toEqual([]);
  expect(venueDropdownResults("510300", [csi], "SSE").map((row) => row.id)).toEqual(["csi"]);

  // US primary listing venues match one another in colon dropdowns while excluding foreign venues and OTC; partial prefixes stay prefix-filtered.
  const spyArca = resultItem("spy-arca", "SPY", "ARCA", "search");
  const spyAsx = resultItem("spy-asx", "SPY", "ASX", "search");
  const qqqNasdaq = resultItem("qqq-nasdaq", "QQQ", "NASDAQ", "search");
  const qqqByma = resultItem("qqq-byma", "QQQ", "BYMA", "search");
  const arkkBats = resultItem("arkk-bats", "ARKK", "BATS", "search");
  const arkkKuwait = resultItem("arkk-kuwait", "ARKK", "KUWAIT", "search");
  const brkNyse = resultItem("brk-nyse", "BRK.B", "NYSE", "search");
  expect(venueDropdownResults("SPY", [spyArca, spyAsx], "NYSE").map((row) => row.id)).toEqual(["spy-arca"]);
  expect(venueDropdownResults("SPY", [spyArca, spyAsx], "AMEX").map((row) => row.id)).toEqual(["spy-arca"]);
  expect(venueDropdownResults("SPY", [spyArca, spyAsx], "N")).toEqual([]);
  expect(venueDropdownResults("QQQ", [qqqNasdaq, qqqByma], "NYSE").map((row) => row.id)).toEqual(["qqq-nasdaq"]);
  expect(venueDropdownResults("ARKK", [arkkKuwait, arkkBats], "NYSE").map((row) => row.id)).toEqual(["arkk-bats"]);
  expect(venueDropdownResults("BRK.B", [brkNyse], "NYSE").map((row) => row.id)).toEqual(["brk-nyse"]);
  expect(venueDropdownResults("TCEHY", [tencentOtc], "NYSE")).toEqual([]);
  expect(venueDropdownResults("TCEHY", [tencentOtc], "OTC").map((row) => row.id)).toEqual(["tencent-otc"]);
});

test("company nicknames suggest qualified shares without becoming resolver names", async () => {
  const cases = [
    ["茅台", "600519:SSE"],
    ["招行", "600036:SSE", "3968:HKEX"],
    ["工行", "601398:SSE", "1398:HKEX"],
    ["农行", "601288:SSE", "1288:HKEX"],
    ["建行", "601939:SSE", "0939:HKEX"],
    ["中行", "601988:SSE", "3988:HKEX"],
    ["交行", "601328:SSE", "3328:HKEX"],
    ["招行 : XHKG", "3968:HKEX"],
    ["招行:XSHG", "600036:SSE"],
    ["建行.HK", "0939:HKEX"],
  ] as const;
  for (const [query, ...keys] of cases) {
    expect(await readListingNames(query)).toBeNull();
    const matches = await readListingSuggestions(query);
    expect(matches?.exact).toBe(false);
    const opened: string[] = [];
    const rows = appendEquityRows([], matches, key => { if (key) opened.push(key); });
    expect(rows.some(isDefaultSelectable)).toBe(false);
    for (const row of rows.filter(item => item.kind === "search")) {
      expect(row.badge).toBe(row.label.endsWith(":HKEX") ? "HKD" : "CNY");
      await row.action();
    }
    expect(opened).toEqual(keys);
  }
  for (const query of ["茅台:SZSE", "招行:SZSE", "招行:NYSE", "招行-R", "小招行"]) {
    expect(await readListingSuggestions(query)).toBeNull();
  }
  expect(await readListingSuggestions("贵州茅台")).toEqual(await readListingNames("贵州茅台"));
});

test("nickname suggestions defer to saved names and do not relabel conflicting quotes", async () => {
  const matches = await readListingSuggestions("招行");
  const saved = { ...resultItem("saved", "600036", "SSE"), name: "招行" };
  const external = {
    ...resultItem("provider", "03968.HK", "HKEX", "search"),
    name: "招行", listing: { name: "招行", exchange: "HKEX", type: "STK", currency: "USD" },
  };
  const unrelated = { ...resultItem("other", "9999", "HKEX", "search"), name: "招行" };
  const agreeing = { ...external, name: "China Merchants Bank", listing: { ...external.listing, currency: "HKD" } };
  expect(appendEquityRows([agreeing], matches, () => {})[0])
    .toEqual({ ...agreeing, badge: "HKD", name: "招商銀行 · China Merchants Bank", defaultSelectable: false });
  const record = createTestTicker("600036", "招行", { exchange: "SSE", currency: "CNY" });
  const rows = appendEquityRows([saved, external, unrelated], matches, () => {}, new Map([["600036", record]]));
  expect(rows.filter(isDefaultSelectable)).toEqual([saved]);
  const second = { ...resultItem("second", "0700", "HKEX"), name: "招行" };
  expect(appendEquityRows([saved, second], matches, () => {}).some(isDefaultSelectable)).toBe(false);
  // The user's own name for another company is no pick either.
  const other = createTestTicker("0700", "招行", { exchange: "HKEX", currency: "HKD" });
  expect(appendEquityRows([second], matches, () => {}, new Map([["0700", other]])).some(isDefaultSelectable)).toBe(false);
  expect(rows.filter(row => row.kind === "search")).toEqual([
    { ...external, defaultSelectable: false }, { ...unrelated, defaultSelectable: false },
  ]);
});

test("saved nickname defaults respect the stored listing even when the result omits its currency", async () => {
  for (const [key, exchange, currency] of [["3968:HKEX", "HKEX", "HKD"], ["600036:SSE", "SSE", "CNY"]] as const) {
    const item = { ...resultItem("saved", key, exchange), name: "招行" };
    for (const query of ["招行", "招行:" + exchange]) {
      const matches = await readListingSuggestions(query);
      for (const actual of [currency, "USD"]) {
        const ticker = createTestTicker(key, "招行", { exchange, currency: actual });
        const rows = appendEquityRows([item], matches, () => {}, new Map([[key, ticker]]));
        expect(rows.filter(isDefaultSelectable)).toEqual(actual === currency ? [item] : []);
        expect(rows[0]?.action).toBe(item.action);
      }
    }
  }
});

test("company suggestions keep literal prefixes first and both currencies of a paired listing", async () => {
  const cases = [
    ["中移动", "600941:SSE", "0941:HKEX", "80941:HKEX"],
    ["中石油", "601857:SSE", "0857:HKEX"],
    ["中石化", "0934:HKEX", "1033:HKEX", "2386:HKEX", "600028:SSE", "0386:HKEX"],
    ["中海油", "601808:SSE", "2883:HKEX", "600938:SSE", "0883:HKEX", "80883:HKEX"],
    ["中海油:XSHG", "601808:SSE", "600938:SSE"],
    ["中石油.HK", "0857:HKEX"],
    ["中移动:XHKG", "0941:HKEX", "80941:HKEX"],
  ] as const;
  for (const [query, ...keys] of cases) {
    const matches = await readListingSuggestions(query);
    expect(matches?.exact).toBe(false);
    const rows = appendEquityRows([], matches, () => {});
    expect(rows.some(isDefaultSelectable)).toBe(false);
    const offers = rows.filter(row => row.kind === "search");
    expect(offers.map(row => row.label)).toEqual(keys);
    for (const row of offers) {
      const rmb = row.label.endsWith(":SSE") || row.label === "80941:HKEX" || row.label === "80883:HKEX";
      expect(row.badge).toBe(rmb ? "CNY" : "HKD");
    }
  }
  expect(await readListingSuggestions("中移动:SZSE")).toBeNull();
  expect(await readListingSuggestions("中石化冠德")).toEqual(await readListingNames("中石化冠德"));
});

test("a saved RMB counter cannot borrow the HKD listing's currency when an alias names both", async () => {
  for (const [query, key] of [["中移动", "80941:HKEX"], ["中海油", "80883:HKEX"]] as const) {
    const matches = await readListingSuggestions(query);
    const row = { ...resultItem("saved", key, "HKEX"), name: query };
    for (const currency of ["HKD", "CNY", "CNH"]) {
      const ticker = createTestTicker(key, query, { exchange: "HKEX", currency });
      const items = appendEquityRows([row], matches, () => {}, new Map([[key, ticker]]));
      expect(items.filter(isDefaultSelectable)).toEqual(currency === "HKD" ? [] : [row]);
    }
  }
});

test("a nickname whose names hang or fail picks nothing and does not read as one nobody has", async () => {
  const failed = async () => { throw new Error("no file"); };
  const hung = () => new Promise<never>(() => {});
  const saved = { ...resultItem("saved", "600036", "SSE"), name: "招商银行" };
  const none: ResultItem = { id: "no-results", label: "No matches", kind: "info", category: "Search", detail: "", disabled: true, action: () => {} };
  for (const query of ["招行", "中海油", "中海油:XHKG"]) for (const read of [failed, hung]) {
    const names = await new Promise<LocalNames>((resolve) => { followLocalNames(query, resolve, { read, wait: 10 }); });
    expect(names).toMatchObject({ state: "failed", matches: { listings: [] } });
    expect(awaitsLocalNames(names)).toBe(true);
    const rows = noteLocalNamesFailed(appendEquityRows([saved, none], names.matches, () => {}));
    expect(rows.some(isDefaultSelectable)).toBe(false);
    expect(rows.map((row) => row.id)).toEqual([saved.id, "local-names-failed"]);
  }
  const answered = await new Promise<LocalNames>((resolve) => { followLocalNames("招行", resolve); });
  expect(awaitsLocalNames(answered)).toBe(false);
  expect(answered.matches?.listings.map((listing) => listing.key)).toEqual(["600036:SSE", "3968:HKEX"]);
});

test("whole syllables and two spoken nicknames only offer venue-qualified interactive choices", async () => {
  for (const [query, ...keys] of [
    ["ＧＵＩ　ｚｈｏｕ  mao tai", "600519:SSE"],
    ["gui zhou mao tai : XSHG", "600519:SSE"],
    ["ｍａｏｔａｉ", "600519:SSE"],
    ["mao tai.SH", "600519:SSE"],
    ["zhao shang yin hang", "600036:SSE", "3968:HKEX"],
    ["zhaohang", "600036:SSE", "3968:HKEX"],
    ["zhao hang：ＨＫＥＸ", "3968:HKEX"],
    ["teng xun kong gu", "0700:HKEX", "80700:HKEX"],
    ["xi an yin hang", "600928:SSE"],
  ] as const) {
    expect(await readListingNames(query)).toBeNull();
    expect(await readListingSuggestions(query)).toBeNull();
    const matches = await readListingSuggestions(query, { allowPinyin: true });
    expect(matches?.exact).toBe(false);
    const opened: string[] = [];
    const rows = appendEquityRows([], matches, key => { if (key) opened.push(key); });
    expect(rows.some(isDefaultSelectable)).toBe(false);
    for (const row of rows.filter(item => item.kind === "search")) {
      expect(row.badge).toBe(["0700:HKEX", "3968:HKEX"].includes(row.label) ? "HKD" : "CNY");
      await row.action();
    }
    expect(opened).toEqual(keys);
  }
  for (const query of [
    "gui zhoumaotai", "gui zhou mao", "xian yin hang", "g z m t", "ma otai", "zh ao hang", "gui zhou mao tai:HKEX",
    "zhao hang:SZSE", "maotai:NYSE", "zhaohang.HK:SSE", "mao tai:SSE:HKEX", "maotai:bogus",
    "zhonghang", "zhongshihua", "zhonghaiyou", "gonghang", "nonghang", "jianhang", "jiaohang",
    "zhongyidong", "zhongshiyou", "gzmt", "guizhoumaotai", "zhaoshangyinhang", "mt", "QQ",
    "HP gui zhou mao tai", "mao tai AW", "AP maotai", "zhao hang QQ", "ETF 300", "VOD LN",
  ]) {
    expect(await readListingSuggestions(query, { allowPinyin: true })).toEqual(await readListingNames(query));
  }
});

test("every syllable of a local name reads as pinyin, and ordinary words do not wait as if they were one", async () => {
  const pending = (query: string) => {
    let shown: LocalNames | undefined;
    const stop = followLocalNames(query, (names) => { shown = names; }, { wait: 0, allowPinyin: true, read: () => new Promise(() => {}) });
    return Bun.sleep(5).then(() => { stop(); return shown; });
  };
  const [mainland, exchange] = await Promise.all([mainlandNameDirectory(), exchangeNameDirectory()]);
  const readings = [...mainland.directory.names, ...exchange.directory.names].flatMap(({ reading }) => reading?.split(/[ |]/) ?? []);
  const words = [...new Set(readings)].filter((word) => /^[a-z]{2,}$/.test(word));
  // Until the names answer, the list stays as it is for any other text: "can you" may start a question.
  expect(await pending(words.join(" "))).toEqual({ matches: null, state: "failed", pinyin: words.join(" ") });
  for (const query of ["cash flow", "best buy", "home depot", "wells fargo", "sun life", "he said", "ping"]) {
    expect(await pending(query)).toEqual({ matches: null, state: "failed", pinyin: undefined });
  }
});

test("a listing chosen from spoken suggestions stays chosen when search answers with its own row", async () => {
  const matches = await readListingSuggestions("zhaohang", { allowPinyin: true });
  const late = resultItem("provider", "03968.HK", "HKEX", "search");
  const offered = appendEquityRows([], matches, () => {});
  const chosen = offered.find(row => row.label === "3968:HKEX")!;
  const rows = appendEquityRows([resultItem("unrelated", "ZHAO", "NYSE"), late], matches, () => {});
  expect(rows[chosenRowIndex(rows, chosen)]).toMatchObject({ id: "provider", badge: "HKD" });
  // A row in another currency is not the listing the user chose.
  const wrong = { ...late, listing: { name: "Bank", exchange: "HKEX", type: "STK", currency: "USD" } };
  const conflicted = appendEquityRows([wrong], matches, () => {});
  expect(conflicted.find(row => row.id === "counter-conflict:3968:HKEX")?.disabled).toBe(true);
  expect(chosenRowIndex(conflicted, chosen)).toBe(-1);
});

test("a hidden currency conflict is not offered under a spoken name", async () => {
  const matches = await readListingSuggestions("maotai", { allowPinyin: true });
  const saved = createTestTicker("600519:SSE", "贵州茅台", { exchange: "SSE", currency: "USD" });
  const rows = appendEquityRows([], matches, () => {}, new Map([["600519:SSE", saved]]));
  expect(rows.some(row => row.kind === "search")).toBe(false);
  expect(rows.find(row => row.id === "counter-conflict:600519:SSE")?.disabled).toBe(true);
});

test("a spoken name checks every row for its listing, and the row below a dropped first one does not take Enter", async () => {
  const matches = await readListingSuggestions("maotai", { allowPinyin: true });
  const row = (id: string, currency: string) => ({
    ...resultItem(id, "600519", "SSE", "search"), listing: { name: "Kweichow Moutai", exchange: "SSE", type: "STK", currency },
  });
  const other = resultItem("other", "MAO", "NYSE", "search");
  for (const found of [[row("first", "CNY"), row("second", "USD")], [row("first", "USD"), row("second", "CNY")]]) {
    const rows = appendEquityRows([...found, other], matches, () => {});
    expect(rows.map(({ id }) => id)).toEqual(["other", "counter-conflict:600519:SSE"]);
    expect(rows.some(isDefaultSelectable)).toBe(false);
  }
  // A dropped row that was not first leaves Enter where it was.
  expect(appendEquityRows([other, row("late", "USD")], matches, () => {}).filter(isDefaultSelectable).map(({ id }) => id)).toEqual(["other"]);
});

test("Chinese instrument badges preserve raw codes, shortcuts and counter currencies", () => {
  for (const kind of ["ticker", "search"] as const) {
    for (const [badge, shown] of [
      ["EQ", "股票"], ["INDEX", "指数"], ["IDX", "指数"], ["ETF", "ETF"],
      ["HKD", "HKD"], ["CNY", "CNY"], ["OTHER", "OTHER"],
    ] as const) {
      const item = { kind, badge };
      expect(resolveRowBadge(item, "zh-CN")?.text).toBe(shown);
      expect(resolveRowBadge(item, "en")?.text).toBe(badge);
      expect(resolveRowBadge(item, "zh-TW")?.text).toBe(badge);
      expect(item.badge).toBe(badge);
    }
  }
  expect(resolveRowBadge({ kind: "command", right: "EQ" }, "zh-CN")?.text).toBe("EQ");
  expect(resolveRowBadge({ kind: "action", badge: "INDEX" }, "zh-CN")?.text).toBe("INDEX");
});

test("Chinese mixed counts include each index and fund once before merging and truncation", async () => {
  const previous = getLanguage();
  try {
    setLanguage("zh-CN");
    const matches = (await readListingNames("沪深300"))!;
    const index = matches.listings.find(row => "type" in row && row.type === "INDEX")!;
    const saved = { ...resultItem("saved", "510300", "SSE"), name: "我的基金" };
    const rows = appendEquityRows([saved], {
      ...matches, listings: [...matches.listings, index, matches.listings[1]!],
    }, () => {});
    expect(rows.find(row => row.id === "mainland:count")?.label).toBe("1 项指数 · 41 只 ETF");
    expect(rows.find(row => row.id === "saved")?.name).toBe("我的基金");
    expect(rows.filter(isDefaultSelectable).map(row => row.label)).toEqual(["000300:SSE"]);
    const pure = appendEquityRows([], await readListingNames("中证500"), () => {});
    expect(pure[0]?.label).toBe("共 35 只 ETF · 请选择基金");
    setLanguage("en");
    expect(appendEquityRows([], matches, () => {})[0]?.label).toBe("41 ETFs · choose a listing");
  } finally {
    setLanguage(previous);
  }
});
