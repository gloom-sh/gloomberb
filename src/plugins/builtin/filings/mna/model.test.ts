import { MISSING_VALUE } from "../../../../utils/format";
import { expect, test } from "bun:test";
import type { MnaDeal } from "../../../../api-client/mna";
import type { Quote } from "../../../../types/financials";
import { annualizedMayBeBlank, dealSpread, dealsSymbol, electionLeg, expectedCloseDate, expectsDealSpread, formatDealValue, formatListDate, formatPercentShort, inQuoteCurrency, legsApart, mnaLockedError, mnaLockedNotice, offerSeries, spreadBasisLabel, spreadWithheldReason, stageLabel, termsDetailLabel, termsLabel } from "./model";
import { loadDeals, mnaHeadless } from "./headless";
import { errorsAccessGate, isProLock } from "../../../../cli/pane-functions/access-gate";
import { renderHeadlessPaneText } from "../../../../cli/pane-functions/headless";

const stripAnsi = (value: string) => value.replace(/\u001b\[[0-9;]*m/g, "");

const NOW = Date.parse("2026-09-27T12:00:00Z");

function deal(overrides: Partial<MnaDeal> = {}, terms: Partial<MnaDeal["terms"]> = {}): MnaDeal {
  return {
    id: "d1",
    target: { name: "ACV Auctions Inc.", symbol: "ACVA", country: "US" },
    acquirer: { name: "Copart, Inc.", symbol: "CPRT", country: "US" },
    status: "pending",
    stage: "Tender offer",
    hostile: false,
    terms: { consideration: "cash", cashPerShare: 10.5, exchangeRatio: null, ratioSymbol: null, currency: "USD", cvr: false, partial: false, ...terms },
    value: 1.78e9,
    valueCurrency: "USD",
    valueUsd: 1.78e9,
    announced: "2026-09-10",
    expectedClose: "2026-10-15",
    closed: null,
    headline: "",
    updatedAt: "2026-09-17T00:00:00Z",
    lastReported: "2026-09-17",
    stale: false,
    ...overrides,
  };
}

const quote = (symbol: string, price: number, currency = "USD") => ({ symbol, price, currency } as Quote);

test("a cash deal's spread annualizes to the expected close", () => {
  const spread = dealSpread(deal(), quote("ACVA", 10.46), null, NOW)!;
  expect(spread.offer).toBe(10.5);
  expect(formatPercentShort(spread.spread)).toBe("0.38%");
  // 0.38% over 17.5 days
  expect(spread.annualized!).toBeCloseTo(0.0798, 3);
});

test("ANN. may be blank on a close less than a day off, the boundary dealSpread annualizes from, and is owed past it", () => {
  const read = (expectedClose: string) => {
    const offer = deal({ expectedClose });
    const spread = dealSpread(offer, quote("ACVA", 10.46), null, NOW)!;
    // The figure dealSpread gave, whether its absence may be blank, whether it may once the figure is lost, and with no quote.
    return [
      spread.annualized != null, annualizedMayBeBlank(offer, spread, NOW),
      annualizedMayBeBlank(offer, { ...spread, annualized: null }, NOW), annualizedMayBeBlank(offer, null, NOW),
    ];
  };
  // NOW is noon on 27 Sep: midnight on the 28th is half a day off, on the 29th a day and a half.
  expect(read("2026-09-28")).toEqual([false, true, true, true]);
  expect(read("2026-09-29")).toEqual([true, false, false, false]);
  expect(read("Q1 2027")).toEqual([true, false, false, false]);
});

test("a stock deal prices the ratio at the paying listing", () => {
  const stock = deal({}, { consideration: "stock", cashPerShare: null, exchangeRatio: 1.5401, ratioSymbol: "INDV", currency: null });
  expect(dealSpread(stock, quote("SUPN", 42.66), quote("INDV", 35.82), NOW)!.offer).toBeCloseTo(55.166, 3);
  // No price for the paying listing, no spread.
  expect(dealSpread(stock, quote("SUPN", 42.66), null, NOW)).toBeNull();
});

test("an offer in pence compares with a London quote in pounds", () => {
  const uk = deal({ target: { name: "Capricorn Energy", symbol: "CNE.L", country: "GB" } }, { cashPerShare: 250, currency: "GBp" });
  expect(dealSpread(uk, quote("CNE.L", 2.45, "GBP"), null, NOW)!.offer).toBe(2.5);
  // Another currency is never compared as if it were the quote's.
  expect(dealSpread(uk, quote("CNE.L", 2.45, "EUR"), null, NOW)).toBeNull();
});

test("a partial offer or a negative spread has no annualized return", () => {
  expect(dealSpread(deal({}, { partial: true }), quote("ACVA", 10), null, NOW)!.annualized).toBeNull();
  const above = dealSpread(deal(), quote("ACVA", 11), null, NOW)!;
  expect(formatPercentShort(above.spread)).toBe("-4.5%");
  expect(above.annualized).toBeNull();
  // Talks and closed deals have no spread at all.
  expect(dealSpread(deal({ status: "completed" }), quote("ACVA", 10.46), null, NOW)).toBeNull();
});

test("an expected close reads as the last day of its period", () => {
  expect(expectedCloseDate("Q4 2026")?.toISOString().slice(0, 10)).toBe("2026-12-31");
  expect(expectedCloseDate("H1 2027")?.toISOString().slice(0, 10)).toBe("2027-06-30");
  expect(expectedCloseDate("2027")?.toISOString().slice(0, 10)).toBe("2027-12-31");
  expect(expectedCloseDate("2026-02-30")).toBeNull();
});

test("a private deal nobody has reported on for months says so", () => {
  const quiet = deal({ target: { name: "Quiet Co", symbol: null, country: "US" }, stale: true, lastReported: "2025-11-04" });
  expect(stageLabel(quiet)).toBe("No news since Nov 2025");
  expect(stageLabel(quiet, 16)).toBe("Last news Nov'25");
  expect(stageLabel(quiet, 22)).toBe(stageLabel(quiet));
  expect(expectsDealSpread(quiet)).toBe(false);
});

test("only a pending listed target with per-share terms needs spread columns, regardless of quote availability", () => {
  expect(expectsDealSpread(deal())).toBe(true);
  expect(expectsDealSpread(deal({ status: "completed" }))).toBe(false);
  expect(expectsDealSpread(deal({ status: "talks" }))).toBe(false);
  expect(expectsDealSpread(deal({}, { cashPerShare: null }))).toBe(false);
  expect(expectsDealSpread(deal({}, { consideration: "stock", cashPerShare: null, exchangeRatio: 0.5 }))).toBe(true);
});

test("a missing deal currency stays blank, and an explicit code still prints", () => {
  expect(formatDealValue(1.8e9, null)).toBe("1.8B");
  expect(formatDealValue(1.8e9, "")).toBe("1.8B");
  expect(formatDealValue(1.8e9, "USD")).toBe("$1.8B");
  expect(formatDealValue(1.8e9, "usd")).toBe("$1.8B");
  expect(formatDealValue(1.8e9, "EUR")).toBe("€1.8B");
  expect(formatDealValue(null, "USD")).toBe(MISSING_VALUE);
});

// Athabasca: each holder takes CAD 12.00 or 0.264 Cenovus, prorated. blueharbor: $12.70 and 1.0534 TowneBank for every share.
const athabasca = (election: boolean | undefined) => deal(
  { target: { name: "Athabasca Oil", symbol: "ATH.TO", country: "CA" }, acquirer: { name: "Cenovus Energy", symbol: "CVE.TO", country: "CA" }, expectedClose: "2026-12-31" },
  { consideration: "mixed", cashPerShare: 12, exchangeRatio: 0.264, ratioSymbol: "CVE.TO", currency: "CAD", election },
);
const blueharbor = (election: boolean | undefined) => deal(
  { target: { name: "blueharbor bank", symbol: "BLHK", country: "US" }, acquirer: { name: "TowneBank", symbol: "TOWN", country: "US" }, expectedClose: "2027-03-31" },
  { consideration: "mixed", cashPerShare: 12.7, exchangeRatio: 1.0534, ratioSymbol: "TOWN", election },
);

test("an election is priced at its cash leg, and legs paid together add up", () => {
  const ath = dealSpread(athabasca(true), quote("ATH.TO", 12.06, "CAD"), quote("CVE.TO", 46.54, "CAD"), NOW)!;
  expect(ath.offer).toBe(12);
  expect(formatPercentShort(ath.spread)).toBe("-0.50%");
  expect(ath.annualized).toBeNull();
  // The cash leg needs no quote for the shares.
  expect(dealSpread(athabasca(true), quote("ATH.TO", 11.8, "CAD"), null, NOW)!.offer).toBe(12);
  // Cash the quote cannot be compared with: the stock leg stands in.
  expect(dealSpread(athabasca(true), quote("ATH.TO", 12.06, "USD"), quote("CVE.TO", 46.54, "USD"), NOW)!.offer).toBeCloseTo(12.287, 3);

  const blhk = dealSpread(blueharbor(false), quote("BLHK", 49.5), quote("TOWN", 36.15), NOW)!;
  expect(blhk.offer).toBeCloseTo(50.78, 2);
  expect(formatPercentShort(blhk.spread)).toBe("2.6%");
  expect(blhk.annualized!).toBeCloseTo(0.0511, 3);
  expect(dealSpread(blueharbor(false), quote("BLHK", 49.5), null, NOW)).toBeNull();
});

test("the offer line draws the leg the Offer is priced at", () => {
  const days = ["2026-09-09", "2026-09-10", "2026-09-11"];
  const closes = [
    { date: new Date("2026-09-10T00:00:00Z"), close: 45 },
    { date: new Date("2026-09-11T00:00:00Z"), close: 46.54 },
  ];
  const last = (points: Array<{ value: number }>) => points.at(-1)!.value;
  // Priced at the cash: a flat line at the cash, before the announcement nothing.
  const ath = athabasca(true);
  const cad = quote("ATH.TO", 12.06, "CAD");
  expect(electionLeg(ath.terms, cad)).toBe("cash");
  expect(offerSeries(ath, closes, days, "cash")).toEqual([{ day: "2026-09-10", value: 12 }, { day: "2026-09-11", value: 12 }]);
  // Cash the quote cannot be compared with: the line follows the stock leg alone, as the Offer does.
  const usd = quote("ATH.TO", 12.06, "USD");
  const cveUsd = quote("CVE.TO", 46.54, "USD");
  expect(electionLeg(ath.terms, usd)).toBe("stock");
  const stock = offerSeries(ath, closes, days, "stock", (close) => inQuoteCurrency(close, "USD", "USD"));
  expect(last(stock)).toBeCloseTo(dealSpread(ath, usd, cveUsd, NOW)!.offer, 6);
  // Legs paid together add up, every day.
  const blhk = blueharbor(false);
  expect(last(offerSeries(blhk, closes, days, null))).toBeCloseTo(12.7 + 1.0534 * 46.54, 6);
});

test("a server without the election field keeps pricing both legs within sane spread bounds", () => {
  expect(dealSpread(blueharbor(undefined), quote("BLHK", 49.5), quote("TOWN", 36.15), NOW)!.offer).toBeCloseTo(50.78, 2);
  // Summing both legs on a 24 CAD quote stays in bounds and adds both legs; at 12.06 CAD (+101.4%) the outlier is withheld.
  expect(dealSpread(athabasca(undefined), quote("ATH.TO", 24, "CAD"), quote("CVE.TO", 46.54, "CAD"), NOW)!.offer).toBeCloseTo(24.287, 3);
  expect(dealSpread(athabasca(undefined), quote("ATH.TO", 12.06, "CAD"), quote("CVE.TO", 46.54, "CAD"), NOW)).toBeNull();
  expect(spreadWithheldReason(athabasca(undefined), quote("ATH.TO", 12.06, "CAD"), quote("CVE.TO", 46.54, "CAD"))).toContain("outside bounds");
  expect(termsLabel(athabasca(undefined).terms)).toBe("CAD 12.00 + 0.264 CVE.TO");
});

test("terms read as what one share gets", () => {
  expect(termsLabel(deal().terms)).toBe("$10.50 cash");
  expect(termsLabel(blueharbor(false).terms)).toBe("$12.70 + 1.0534 TOWN");
  expect(termsLabel(athabasca(true).terms)).toBe("CAD 12.00 or 0.264 CVE.TO");
  expect(termsLabel(deal({}, { cvr: true, partial: true }).terms)).toBe("$10.50 cash + CVR, partial");
  expect(termsLabel(deal({}, { cashPerShare: null, currency: null, consideration: "undisclosed" }).terms)).toBe(MISSING_VALUE);
});

test("deals are asked for by the symbol they are filed under: the quote symbol abroad, the bare symbol in the US", () => {
  // A listing abroad goes by its venue's suffix, whichever way the key spells the venue.
  expect(dealsSymbol("ATH:TSX")).toBe("ATH.TO");
  expect(dealsSymbol("ATH:XTSE")).toBe("ATH.TO");
  expect(dealsSymbol("ath:tsx")).toBe("ATH.TO");
  expect(dealsSymbol("SHEL:LSE")).toBe("SHEL.L");
  expect(dealsSymbol("AIR:EPA")).toBe("AIR.PA");
  expect(dealsSymbol("9984:JPX")).toBe("9984.T");
  expect(dealsSymbol("CYBE:VENTURE")).toBe("CYBE.V");
  expect(dealsSymbol("BHP:ASX")).toBe("BHP.AX");
  // The saved venue stands in for a key with none.
  expect(dealsSymbol("ATH", "TSX")).toBe("ATH.TO");
  expect(dealsSymbol("ATH:TSX", "NASDAQ")).toBe("ATH.TO");
  // Already a quote symbol: left as it is.
  expect(dealsSymbol("ATH.TO")).toBe("ATH.TO");
  expect(dealsSymbol("ATH.TO", "TSX")).toBe("ATH.TO");
  expect(dealsSymbol("0700.HK")).toBe("0700.HK");
  // A US listing, with or without its venue, is the bare symbol, as before.
  expect(dealsSymbol("ATH")).toBe("ATH");
  expect(dealsSymbol("ATH:NYSE")).toBe("ATH");
  expect(dealsSymbol("AMD:XNAS", "NASDAQ")).toBe("AMD");
  expect(dealsSymbol("BRK.B", "NYSE")).toBe("BRK.B");
  expect(dealsSymbol("ACVA", "")).toBe("ACVA");
  // Order routing is not a listing.
  expect(dealsSymbol("ACVA", "SMART")).toBe("ACVA");
  // No ticker, no symbol.
  expect(dealsSymbol(null)).toBe("");
  expect(dealsSymbol("  ")).toBe("");
});

/**
 * SHLS for 1.6931 ARRY, read at 12:14 UTC on Tuesday 17 November 2026, New
 * York's pre-market: SHLS last traded at 04:24 New York that morning, ARRY at
 * 19:47 the evening before. Their two prints gave +0.39%; Monday's closes,
 * 8.02 and 4.67, give -1.41%.
 */
const SHLS_ARRY = {
  now: Date.parse("2026-11-17T12:14:00Z"),
  deal: deal(
    { target: { name: "Shoals Technologies Group, Inc.", symbol: "SHLS", country: "US" }, acquirer: { name: "ARRAY Technologies", symbol: "ARRY", country: "US" }, expectedClose: null },
    { consideration: "stock", cashPerShare: null, exchangeRatio: 1.6931, ratioSymbol: "ARRY", currency: null },
  ),
  quote: (symbol: string, price: number, at: string, close: number, overrides: Partial<Quote> = {}) => ({
    symbol, price, currency: "USD", exchangeName: "NASDAQ", marketState: "PRE", lastTradeTime: Date.parse(at), lastUpdated: Date.parse(at),
    regularClose: close, regularCloseSessionDate: "2026-11-16", ...overrides,
  } as Quote),
};

// The spread was the latest prints, 8.6 hours apart, with nothing saying so.
test("out of the regular session a spread is the legs' matched closes, with the latest prints and how far apart beside it", () => {
  const { now, deal: shls, quote: q } = SHLS_ARRY;
  const spread = dealSpread(shls, q("SHLS", 7.91, "2026-11-17T09:24:49Z", 8.02), q("ARRY", 4.69, "2026-11-17T00:47:51Z", 4.67), now)!;
  expect(spread.basis).toEqual({ kind: "close", session: "2026-11-16" });
  expect(spread.spread).toBeCloseTo(-0.014118, 5);
  expect(spread.offer).toBeCloseTo(7.9068, 4);
  const clock = (at: number) => new Date(at).toISOString().slice(11, 16);
  expect(spreadBasisLabel(spread.basis, clock, now)).toBe("Mon close");
  expect(formatPercentShort(spread.latest!.spread)).toBe("0.39%");
  expect(spread.latest!.basis).toMatchObject({ apartMs: Date.parse("2026-11-17T09:24:49Z") - Date.parse("2026-11-17T00:47:51Z"), session: "after-hours" });
  expect(spreadBasisLabel(spread.latest!.basis, clock, now)).toBe("8h apart");
  expect(spread.legs.map((entry) => [entry.symbol, entry.price, entry.session])).toEqual([["SHLS", 7.91, "pre-market"], ["ARRY", 4.69, "after-hours"]]);

  // Closes of two sessions are not one moment's either: the latest prints stand, flagged.
  const unmatched = dealSpread(shls, q("SHLS", 7.91, "2026-11-17T09:24:49Z", 8.02), q("ARRY", 4.69, "2026-11-17T00:47:51Z", 4.6, { regularCloseSessionDate: "2026-11-13" }), now)!;
  expect(unmatched.basis.kind).toBe("last");
  expect(legsApart(unmatched.basis)).toBe(true);
  expect(unmatched.latest).toBeNull();
});

test("in the regular session a spread is the last trades, timed by the older one, flagged once they are half an hour apart", () => {
  const { deal: shls, quote: q } = SHLS_ARRY;
  const now = Date.parse("2026-11-17T15:43:00Z");
  const open = { marketState: "REGULAR" as const, regularClose: undefined, regularCloseSessionDate: undefined };
  const clock = (at: number) => new Date(at).toISOString().slice(11, 16);
  const together = dealSpread(shls, q("SHLS", 7.95, "2026-11-17T15:42:30Z", 8.02, open), q("ARRY", 4.70, "2026-11-17T15:42:10Z", 4.67, open), now)!;
  expect(together.basis).toMatchObject({ kind: "last", at: Date.parse("2026-11-17T15:42:10Z"), apartMs: 20_000, session: "regular" });
  expect(spreadBasisLabel(together.basis, clock, now)).toBe("15:42");
  expect(together.latest).toBeNull();
  const stale = dealSpread(shls, q("SHLS", 7.95, "2026-11-17T15:42:30Z", 8.02, open), q("ARRY", 4.70, "2026-11-17T14:40:00Z", 4.67, open), now)!;
  expect(spreadBasisLabel(stale.basis, clock, now)).toBe("1h apart");
});

// A trade printed on a Saturday or on Thanksgiving read "pre-market", a session that never opened that day.
test("a print on a weekend or a holiday is labelled by the session it was, never the next day's pre-market", () => {
  const { deal: shls, quote: q } = SHLS_ARRY;
  const cash = deal({ target: shls.target, expectedClose: null });
  const session = (at: string) => dealSpread(cash, q("SHLS", 7.9, at, 8.02, { marketState: "CLOSED" }), null, Date.parse(at))!.legs[0]!.session;
  expect(session("2026-11-21T00:00:00Z")).toBe("after-hours"); // Friday 19:00 New York
  expect(session("2026-11-21T02:00:00Z")).toBe("closed"); // Friday 21:00: no overnight session before a Saturday
  expect(session("2026-11-21T15:00:00Z")).toBe("closed"); // Saturday 10:00
  expect(session("2026-11-26T03:00:00Z")).toBe("closed"); // Wednesday 22:00, the eve of Thanksgiving
  expect(session("2026-11-26T15:00:00Z")).toBe("closed"); // Thanksgiving, 10:00
  expect(session("2026-11-27T19:00:00Z")).toBe("after-hours"); // 14:00 the day after, past its 13:00 close
  expect(session("2026-11-30T02:00:00Z")).toBe("overnight"); // Sunday 21:00, before Monday's session
  expect(session("2026-11-30T07:00:00Z")).toBe("overnight"); // Monday 02:00
  expect(session("2026-11-30T13:00:00Z")).toBe("pre-market"); // Monday 08:00
});

test("incomplete mixed deals display missing leg and withhold bogus cash-only spreads", () => {
  const incompleteCash = deal(
    { target: { name: "Iridium Communications", symbol: "IRDM", country: "US" } },
    { consideration: "mixed", cashPerShare: 27, exchangeRatio: null, ratioSymbol: null, currency: "USD" },
  );
  expect(termsLabel(incompleteCash.terms)).toBe("$27.00 + stock");
  expect(dealSpread(incompleteCash, quote("IRDM", 45.65), null, NOW)).toBeNull();
  expect(spreadWithheldReason(incompleteCash, quote("IRDM", 45.65), null)).toContain("stock leg missing");

  const incompleteStock = deal(
    { target: { name: "Nexa Resources", symbol: "NEXA", country: "BR" } },
    { consideration: "mixed", cashPerShare: null, exchangeRatio: 0.25, ratioSymbol: "BOL.ST", currency: null },
  );
  expect(termsLabel(incompleteStock.terms)).toBe("cash + 0.25 BOL.ST");
  expect(dealSpread(incompleteStock, quote("NEXA", 10), quote("BOL.ST", 300, "SEK"), NOW)).toBeNull();
  expect(spreadWithheldReason(incompleteStock, quote("NEXA", 10), quote("BOL.ST", 300, "SEK"))).toContain("cash leg missing");
});

test("collared mixed deals, floating-dollar stock legs, and 3-way elections value full consideration", () => {
  const collared = deal(
    { target: { name: "Iridium Communications", symbol: "IRDM", country: "US" }, acquirer: { name: "Rocket Lab", symbol: "RKLB", country: "US" } },
    {
      consideration: "mixed",
      cashPerShare: 27,
      exchangeRatio: null,
      ratioSymbol: "RKLB",
      currency: "USD",
      collar: { lowPrice: 67.5, highPrice: 112.5, lowRatio: 0.4, highRatio: 0.24, stockValue: 27 },
    },
  );
  expect(termsLabel(collared.terms)).toBe("$27.00 + 0.24-0.4 RKLB");
  expect(termsDetailLabel(collared.terms)).toContain("collar $67.50-$112.50");
  // Below collar floor ($64.58): 27 + 0.4 * 64.58 = 52.832 -> +15.7% vs 45.65
  const below = dealSpread(collared, quote("IRDM", 45.65), quote("RKLB", 64.58), NOW)!;
  expect(below.offer).toBeCloseTo(52.832, 3);
  expect(formatPercentShort(below.spread)).toBe("15.7%");
  // Inside collar ($90): fixed $27 cash + $27 stock = $54.00
  const inside = dealSpread(collared, quote("IRDM", 48), quote("RKLB", 90), NOW)!;
  expect(inside.offer).toBeCloseTo(54, 4);

  const floating = deal(
    { target: { name: "MidCap Financial", symbol: "MFIC", country: "US" }, acquirer: { name: "Ares Capital", symbol: "ARCC", country: "US" } },
    { consideration: "mixed", cashPerShare: 1.21, exchangeRatio: null, ratioSymbol: "ARCC", currency: "USD", stockValuePerShare: 9.67 },
  );
  expect(termsLabel(floating.terms)).toBe("$1.21 + $9.67 ARCC");
  const mficSpread = dealSpread(floating, quote("MFIC", 10.18), null, NOW)!;
  expect(mficSpread.offer).toBeCloseTo(10.88, 4);
  expect(formatPercentShort(mficSpread.spread)).toBe("6.9%");

  const electionDeal = deal(
    { target: { name: "Instacart", symbol: "CART", country: "US" }, acquirer: { name: "DoorDash", symbol: "DASH", country: "US" } },
    {
      consideration: "mixed",
      cashPerShare: 65,
      exchangeRatio: 0.3372,
      ratioSymbol: "DASH",
      currency: "USD",
      election: true,
      electionMix: { cashPerShare: 48.75, exchangeRatio: 0.0843 },
    },
  );
  expect(termsLabel(electionDeal.terms)).toBe("$65.00 or 0.3372 DASH");
  expect(termsDetailLabel(electionDeal.terms)).toContain("election; mix $48.75 + 0.0843 DASH");
  // Prorated mixed leg: 48.75 + 0.0843 * 211.79 = 66.604
  const electSpread = dealSpread(electionDeal, quote("CART", 60), quote("DASH", 211.79), NOW)!;
  expect(electSpread.offer).toBeCloseTo(66.6039, 3);
});

test("spreads outside sane bounds and ordinary-on-ADS mismatches are withheld with a reason", () => {
  const adsOk = deal(
    { target: { name: "Silence Therapeutics", symbol: "SLN", country: "GB" } },
    { consideration: "cash", cashPerShare: 20, currency: "USD", unit: "ADS", adsRatio: 3 },
  );
  expect(termsLabel(adsOk.terms)).toBe("$20.00/ADS cash");
  expect(dealSpread(adsOk, quote("SLN", 19.95), null, NOW)!.spread).toBeCloseTo(0.0025, 4);

  const adsMismatch = deal(
    { target: { name: "Silence Therapeutics", symbol: "SLN", country: "GB" } },
    { consideration: "cash", cashPerShare: 6.6667, currency: "USD" },
  );
  const adsQuote = { symbol: "SLN", price: 19.95, currency: "USD", isDepositaryReceipt: true, adrRatio: 3 } as Quote;
  expect(dealSpread(adsMismatch, adsQuote, null, NOW)).toBeNull();
  expect(spreadWithheldReason(adsMismatch, adsQuote, null)).toContain("3:1 ADS");

  const deepBelow = deal(
    { target: { name: "Oatly", symbol: "OTLY", country: "SE" } },
    { consideration: "cash", cashPerShare: 4.13, currency: "USD", unit: "ADS", adsRatio: 20 },
  );
  expect(dealSpread(deepBelow, quote("OTLY", 14.4), null, NOW)).toBeNull();
  expect(spreadWithheldReason(deepBelow, quote("OTLY", 14.4), null)).toContain("outside bounds");

  const wrongEntity = deal(
    { target: { name: "Controladora Axtel", symbol: "CTAXTELA.MX", country: "MX" } },
    { consideration: "cash", cashPerShare: 3.86, currency: "MXN" },
  );
  expect(dealSpread(wrongEntity, quote("CTAXTELA.MX", 1.19, "MXN"), null, NOW)).toBeNull();
  expect(spreadWithheldReason(wrongEntity, quote("CTAXTELA.MX", 1.19, "MXN"), null)).toContain("outside bounds");
});

test("non-US closed quotes use session close basis and exact closing-bell prints are regular, not after-hours", () => {
  const weekendNow = Date.parse("2026-12-06T11:00:00Z");
  const jpDeal = deal(
    { target: { name: "IBC", symbol: "3920.T", country: "JP" }, expectedClose: null },
    { consideration: "cash", cashPerShare: 1490, currency: "JPY" },
  );
  const jpQuote = {
    symbol: "3920.T",
    price: 1485,
    currency: "JPY",
    exchangeName: "JPX",
    marketState: "CLOSED",
    changeSessionDate: "2026-12-04",
    lastTradeTime: Date.parse("2026-12-04T06:30:00Z"),
    lastUpdated: Date.parse("2026-12-04T06:30:00Z"),
  } as Quote;
  const jpSpread = dealSpread(jpDeal, jpQuote, null, weekendNow)!;
  expect(jpSpread.basis).toEqual({ kind: "close", session: "2026-12-04" });
  expect(jpSpread.legs[0]!.session).toBe("regular");
  expect(jpSpread.latest).toBeNull();

  const tsxDeal = deal(
    { target: { name: "Canaccord", symbol: "CF.TO", country: "CA" }, expectedClose: null },
    { consideration: "cash", cashPerShare: 11.25, currency: "CAD" },
  );
  const tsxQuote = {
    symbol: "CF.TO",
    price: 11.1,
    currency: "CAD",
    exchangeName: "TSX",
    marketState: "CLOSED",
    changeSessionDate: "2026-12-04",
    lastTradeTime: Date.parse("2026-12-04T21:00:00Z"),
    lastUpdated: Date.parse("2026-12-04T21:00:00Z"),
  } as Quote;
  const tsxSpread = dealSpread(tsxDeal, tsxQuote, null, weekendNow)!;
  expect(tsxSpread.basis).toEqual({ kind: "close", session: "2026-12-04" });
  expect(tsxSpread.legs[0]!.session).toBe("regular");

  // Compact table label never drops the zoned time into bare "after-hours".
  const ahBasis = { kind: "last" as const, at: Date.parse("2026-12-04T22:04:00Z"), apartMs: 0, session: "after-hours" as const };
  expect(spreadBasisLabel(ahBasis, () => "Fri 22:04 UTC", weekendNow, { timed: false })).toBe("AH Fri 22:04 UTC");
});

test("formatDealValue labels valueUsd fallback as USD even when valueCurrency is non-USD", () => {
  expect(formatDealValue(73_662_000, null, 73_662_000)).toBe("$73.66M");
  expect(formatDealValue(73_662_000, null, 95_000_000)).toBe("73.66M");
  expect(formatDealValue(null, "CAD", 500_000_000)).toBe("$500M");
  expect(formatDealValue(0, "GBP", 1_250_000_000)).toBe("$1.25B");
});

test("close-basis spreads expose closeLegs alongside extended-hours latest prints and support full dated labels", () => {
  const weekendNow = Date.parse("2026-12-06T11:00:00Z");
  const stockDeal = deal(
    { target: { name: "Lumentum", symbol: "LITE", country: "US" }, expectedClose: "2027-12-31" },
    { consideration: "stock", exchangeRatio: 4.5, ratioSymbol: "MRVL" },
  );
  const targetQuote = {
    symbol: "LITE",
    price: 561,
    regularClose: 577.87,
    regularCloseSessionDate: "2026-12-04",
    currency: "USD",
    exchangeName: "NASDAQ",
    marketState: "CLOSED",
    lastTradeTime: Date.parse("2026-12-05T00:59:00Z"),
  } as Quote;
  const ratioQuote = {
    symbol: "MRVL",
    price: 147.14,
    regularClose: 151.91,
    regularCloseSessionDate: "2026-12-04",
    currency: "USD",
    exchangeName: "NASDAQ",
    marketState: "CLOSED",
    lastTradeTime: Date.parse("2026-12-05T00:59:00Z"),
  } as Quote;
  const spread = dealSpread(stockDeal, targetQuote, ratioQuote, weekendNow)!;
  expect(spread.basis).toEqual({ kind: "close", session: "2026-12-04" });
  expect(spread.closeLegs?.map((entry) => [entry.symbol, entry.price])).toEqual([["LITE", 577.87], ["MRVL", 151.91]]);
  expect(spread.legs.map((entry) => [entry.symbol, entry.price])).toEqual([["LITE", 561], ["MRVL", 147.14]]);
  expect(spread.latest?.price).toBe(561);
  expect(spreadBasisLabel(spread.basis, () => "", weekendNow, { timed: false, dated: true })).toBe("Fri 4 Dec close");
  expect(formatListDate("2026-10-28", new Date(weekendNow), { year: true })).toBe("28 Oct 2026");
});

test("out-of-session close spread stays priced when only the after-hours print is outside bounds", () => {
  const cashDeal = deal(
    { target: { name: "Target Co", symbol: "TCO", country: "US" }, expectedClose: "2027-06-30" },
    { consideration: "cash", cashPerShare: 100, currency: "USD" },
  );
  const outlierAhQuote = {
    symbol: "TCO",
    price: 49,
    currency: "USD",
    exchangeName: "NYSE",
    marketState: "CLOSED",
    regularClose: 90,
    regularCloseSessionDate: "2026-12-04",
    lastTradeTime: Date.parse("2026-12-04T21:15:00Z"),
    lastUpdated: Date.parse("2026-12-04T21:15:00Z"),
  } as Quote;
  const spread = dealSpread(cashDeal, outlierAhQuote, null, Date.parse("2026-12-06T11:00:00Z"))!;
  expect(spread).not.toBeNull();
  expect(spread.basis).toEqual({ kind: "close", session: "2026-12-04" });
  expect(spread.spread).toBeCloseTo(100 / 90 - 1, 5);
  expect(formatPercentShort(spread.spread)).toBe("11.1%");
  expect(spread.latest).toBeNull();
  expect(spread.latestWithheldReason).toContain("outside bounds");
  expect(spreadWithheldReason(cashDeal, outlierAhQuote, null)).toBeNull();

  // Conversely, when the regular close is outside bounds ($40 -> +150%) while latest ($95 -> +5.3%) is valid,
  // evaluateDealSpread still validates latest and serves it on last-trade basis.
  const badCloseGoodLatest = {
    ...outlierAhQuote,
    regularClose: 40,
    price: 95,
  } as Quote;
  const fallbackLatest = dealSpread(cashDeal, badCloseGoodLatest, null, Date.parse("2026-12-06T11:00:00Z"))!;
  expect(fallbackLatest).not.toBeNull();
  expect(fallbackLatest.basis.kind).toBe("last");
  expect(fallbackLatest.price).toBe(95);
  expect(fallbackLatest.spread).toBeCloseTo(100 / 95 - 1, 5);
  expect(spreadWithheldReason(cashDeal, badCloseGoodLatest, null)).toBeNull();
});

test("sessionClose requires price-specific close evidence and never uses dayRangeSessionDate or US post-close grace", () => {
  const weekendNow = Date.parse("2026-12-06T11:00:00Z");
  // Stale Thursday trade on a non-US CLOSED quote with Friday dayRangeSessionDate must NOT become Friday's close.
  const jpDeal = deal(
    { target: { name: "IBC", symbol: "3920.T", country: "JP" }, expectedClose: null },
    { consideration: "cash", cashPerShare: 1490, currency: "JPY" },
  );
  const staleRangeQuote = {
    symbol: "3920.T",
    price: 1485,
    currency: "JPY",
    exchangeName: "JPX",
    marketState: "CLOSED",
    dayRangeSessionDate: "2026-12-04",
    lastTradeTime: Date.parse("2026-12-03T05:00:00Z"),
    lastUpdated: Date.parse("2026-12-04T06:30:00Z"),
  } as Quote;
  const staleSpread = dealSpread(jpDeal, staleRangeQuote, null, weekendNow)!;
  expect(staleSpread.basis.kind).toBe("last");

  // A non-US CLOSED quote with a midday trade (11:00 JST, not the 15:30 JST close) must NOT pass as official close.
  const middayJpQuote = {
    symbol: "3920.T",
    price: 1485,
    currency: "JPY",
    exchangeName: "JPX",
    marketState: "CLOSED",
    changeSessionDate: "2026-12-04",
    lastTradeTime: Date.parse("2026-12-04T02:00:00Z"), // 11:00 JST midday
    lastUpdated: Date.parse("2026-12-04T06:30:00Z"),
  } as Quote;
  const middaySpread = dealSpread(jpDeal, middayJpQuote, null, weekendNow)!;
  expect(middaySpread.basis.kind).toBe("last");

  // Genuine US 16:04 ET after-hours trade stays after-hours (no 5-minute regular grace).
  const usDeal = deal(
    { target: { name: "US Target", symbol: "UST", country: "US" }, expectedClose: null },
    { consideration: "cash", cashPerShare: 20, currency: "USD" },
  );
  const usAh1604 = {
    symbol: "UST",
    price: 19.5,
    currency: "USD",
    exchangeName: "NASDAQ",
    marketState: "CLOSED",
    lastTradeTime: Date.parse("2026-12-04T21:04:00Z"), // 16:04 EST
    lastUpdated: Date.parse("2026-12-04T21:04:00Z"),
  } as Quote;
  const usAhSpread = dealSpread(usDeal, usAh1604, null, weekendNow)!;
  expect(usAhSpread.basis.kind).toBe("last");
  expect(usAhSpread.legs[0]!.session).toBe("after-hours");

  // Exact US 16:00 ET bell remains regular close.
  const usExactBell = { ...usAh1604, lastTradeTime: Date.parse("2026-12-04T21:00:00Z"), lastUpdated: Date.parse("2026-12-04T21:00:00Z") } as Quote;
  const usBellSpread = dealSpread(usDeal, usExactBell, null, weekendNow)!;
  expect(usBellSpread.basis).toEqual({ kind: "close", session: "2026-12-04" });
  expect(usBellSpread.legs[0]!.session).toBe("regular");
});

test("ordinary-share terms on a 2:1 ADS normalize known units and withhold untagged in-bounds mismatches", () => {
  const adsQuote2to1 = { symbol: "ADS2", price: 19.9, currency: "USD", isDepositaryReceipt: true, adrRatio: 2 } as Quote;

  // Explicit ordinary-share unit normalizes $10/share * 2 = $20.00/ADS -> +0.50%.
  const knownOrdinary = deal(
    { target: { name: "Two-to-One ADR", symbol: "ADS2", country: "GB" } },
    { consideration: "cash", cashPerShare: 10, currency: "USD", unit: "share" },
  );
  const normalized = dealSpread(knownOrdinary, adsQuote2to1, null, NOW)!;
  expect(normalized).not.toBeNull();
  expect(normalized.offer).toBeCloseTo(20, 4);
  expect(formatPercentShort(normalized.spread)).toBe("0.50%");
  expect(spreadWithheldReason(knownOrdinary, adsQuote2to1, null)).toBeNull();

  // Untagged $10 or $15 vs $19.90 2:1 ADS (both inside [-50%, +100%]) must be withheld BEFORE spread bounds.
  const untaggedOrdinary = deal(
    { target: { name: "Two-to-One ADR", symbol: "ADS2", country: "GB" } },
    { consideration: "cash", cashPerShare: 10, currency: "USD" },
  );
  expect(dealSpread(untaggedOrdinary, adsQuote2to1, null, NOW)).toBeNull();
  expect(spreadWithheldReason(untaggedOrdinary, adsQuote2to1, null)).toContain("2:1 ADS");

  const untaggedInBoundsWrong = deal(
    { target: { name: "Two-to-One ADR", symbol: "ADS2", country: "GB" } },
    { consideration: "cash", cashPerShare: 15, currency: "USD" },
  );
  expect(dealSpread(untaggedInBoundsWrong, adsQuote2to1, null, NOW)).toBeNull();
  expect(spreadWithheldReason(untaggedInBoundsWrong, adsQuote2to1, null)).toContain("2:1 ADS");

  // A 1:1 ADR has no unit discrepancy between ordinary share and ADS.
  const adsQuote1to1 = { symbol: "ADS1", price: 19.5, currency: "USD", isDepositaryReceipt: true, adrRatio: 1 } as Quote;
  const oneToOneDeal = deal(
    { target: { name: "One-to-One ADR", symbol: "ADS1", country: "GB" } },
    { consideration: "cash", cashPerShare: 20, currency: "USD" },
  );
  expect(dealSpread(oneToOneDeal, adsQuote1to1, null, NOW)!.spread).toBeCloseTo(20 / 19.5 - 1, 5);
});

test("loadDeals with --terms priced continues after the last returned match across consecutive pages", async () => {
  // 130 deals: 110 priced interleaved with 20 unpriced.
  const allDeals: MnaDeal[] = Array.from({ length: 130 }, (_, index) => {
    const unpriced = index % 6 === 0;
    return deal(
      { id: `d${index}`, target: { name: `Target ${index}`, symbol: `T${index}`, country: "US" } },
      unpriced ? { consideration: "undisclosed", cashPerShare: null, currency: null } : { consideration: "cash", cashPerShare: 10 + index * 0.01 },
    );
  });
  const apiClient = {
    async getCloudMnaDeals(params: { offset?: number; limit?: number }) {
      const offset = params.offset ?? 0;
      const limit = params.limit ?? 50;
      const slice = allDeals.slice(offset, offset + limit);
      return {
        deals: slice,
        hasMore: offset + slice.length < allDeals.length,
        nextOffset: offset + slice.length,
        access: "full" as const,
        delayDays: 0,
        lockedDeals: 0,
        asOf: "2026-12-06T00:00:00Z",
      };
    },
  };
  const expectedPricedIds = allDeals.filter((entry) => entry.terms.cashPerShare != null).map((entry) => entry.id);

  const page1 = await loadDeals({ limit: 50, offset: 0 }, "priced", { apiClient: apiClient as never });
  expect(page1.deals).toHaveLength(50);
  expect(page1.hasMore).toBe(true);
  expect(page1.deals.map((d) => d.id)).toEqual(expectedPricedIds.slice(0, 50));

  const page2 = await loadDeals({ limit: 50, offset: page1.nextOffset }, "priced", { apiClient: apiClient as never });
  expect(page2.deals).toHaveLength(50);
  expect(page2.hasMore).toBe(true);
  expect(page2.deals.map((d) => d.id)).toEqual(expectedPricedIds.slice(50, 100));

  const page3 = await loadDeals({ limit: 50, offset: page2.nextOffset }, "priced", { apiClient: apiClient as never });
  expect(page3.deals.map((d) => d.id)).toEqual(expectedPricedIds.slice(100));
  expect(page3.hasMore).toBe(false);
});

test("delayed M&A gate wording names Gloom Plus consistently across pane notice, headless JSON, and rendered CLI text", async () => {
  expect(mnaLockedNotice(14, 7)).toBe("Gloom Plus: 14 newer deals from the last 7 days.");
  expect(mnaLockedNotice(1, 7)).toBe("Gloom Plus: 1 newer deal from the last 7 days.");
  expect(mnaLockedNotice(0, 7)).toBeNull();

  expect(mnaLockedError(14, 7)).toBe("14 deals from the last 7 days need Gloom Plus");
  expect(mnaLockedError(1, 7)).toBe("1 deal from the last 7 days needs Gloom Plus");
  expect(isProLock(mnaLockedError(14, 7)!)).toBe(true);
  expect(errorsAccessGate([mnaLockedError(14, 7)!])).toBe("pro");

  const delayedApi = {
    async getCloudMnaDeals() {
      return {
        deals: [deal({ id: "d1", target: { name: "ACV Auctions Inc.", symbol: "ACVA", country: "US" } })],
        hasMore: false,
        nextOffset: 1,
        access: "delayed" as const,
        delayDays: 7,
        lockedDeals: 14,
        asOf: "2026-12-06T00:00:00Z",
      };
    },
  };
  const args = { symbols: [], options: { status: "pending", limit: 50, offset: 0 } };
  const result = await mnaHeadless.load(args as never, {
    apiClient: delayedApi as never,
    dataProvider: { getQuotes: async () => new Map() } as never,
  } as never);
  expect(result.errors).toEqual(["14 deals from the last 7 days need Gloom Plus"]);

  const rendered = stripAnsi(renderHeadlessPaneText(mnaHeadless, result, args as never, "M&A"));
  expect(rendered).toContain("Plus: 14 deals from the last 7 days need Gloom Plus · gloom.sh/cloud");
  expect(rendered).not.toContain("Gloom Pro");
  expect(rendered).not.toContain("Errors:");

  // Empty single-ticker delayed view (e.g. only recent deal locked) renders the Plus gate line without a fake row or Pro wording.
  const emptyDelayedApi = {
    async getCloudMnaDeals() {
      return {
        deals: [],
        hasMore: false,
        nextOffset: 0,
        access: "delayed" as const,
        delayDays: 7,
        lockedDeals: 1,
        asOf: "2026-12-06T00:00:00Z",
      };
    },
  };
  const tickerArgs = { symbols: ["ACVA"], options: { status: "all", limit: 50, offset: 0 } };
  const emptyResult = await mnaHeadless.load(tickerArgs as never, {
    apiClient: emptyDelayedApi as never,
    dataProvider: { getQuotes: async () => new Map() } as never,
  } as never);
  expect(emptyResult.errors).toEqual(["1 deal from the last 7 days needs Gloom Plus"]);
  const emptyRendered = stripAnsi(renderHeadlessPaneText(mnaHeadless, emptyResult, tickerArgs as never, "M&A"));
  expect(emptyRendered).toContain("Plus: 1 deal from the last 7 days needs Gloom Plus · gloom.sh/cloud");
  expect(emptyRendered).not.toContain("Gloom Pro");
  expect(emptyRendered).not.toContain("Errors:");
});


