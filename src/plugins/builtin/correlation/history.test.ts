import { expect, test } from "bun:test";
import type { Quote } from "../../../types/financials";
import { correlationBarFreshness } from "./history";
import { buildRelationshipAnalysis } from "./relationship/model";

const day = "2026-11-27";
const bell = Date.parse(`${day}T18:00:00Z`);
const quote = (symbol: string, price: number, lastUpdated: number, extra: Partial<Quote> = {}): Quote => ({
  symbol, price, lastUpdated, currency: "USD", change: 0, changePercent: 0, ...extra,
});
const cashLeg = (symbol: string, close: number, latest: Quote) => ({
  exchange: "NYSE", points: [{ date: new Date(day), close, partial: true }], quote: latest,
});
const hci = cashLeg("HCI", 185.13, quote("HCI", 185.13, bell, { marketState: "REGULAR" }));
const cb = cashLeg("CB", 381.02, quote("CB", 382.77, Date.parse(`${day}T21:50:00Z`), {
  marketState: "POST", postMarketPrice: 382.77, regularClose: 381.02, regularCloseSessionDate: day,
}));

test("the verified early close dates the cash prices used without changing the ratio or claiming full bars", () => {
  const now = Date.parse("2026-11-28T15:20:00Z");
  expect(buildRelationshipAnalysis(hci.points, cb.points, 120).latestRatio).toBeCloseTo(0.4859, 4);
  expect(correlationBarFreshness([hci, cb], day, now)).toEqual({
    asOf: "2026-11-27T18:00:00.000Z", basis: "daily bars", note: "regular-session close price verified (not full daily bars)",
  });
  const unconfirmed = { ...cb, quote: { ...cb.quote, regularClose: 380 } };
  expect(correlationBarFreshness([hci, unconfirmed], day, now)).toMatchObject({ note: expect.stringContaining("cash close unconfirmed") });
  expect(correlationBarFreshness([hci, unconfirmed], day, now)?.asOf).toBeUndefined();
  expect(correlationBarFreshness([], day, now)).toBeNull();
});

test("a forming crypto or futures leg keeps its own status alongside a closed US cash leg", () => {
  const now = Date.parse(`${day}T22:00:00Z`);
  const time = Date.parse(`${day}T20:00:00Z`);
  const forming = { exchange: "CCC", points: [{ date: new Date(day), close: 100, partial: true }], quote: quote("BTC/USD", 100, time) };
  for (const leg of [forming, { ...forming, exchange: "CME", quote: quote("ES=F", 100, time) }]) {
    expect(correlationBarFreshness([cb, leg], day, now)).toMatchObject({
      asOf: "2026-11-27T20:00:00.000Z", note: expect.stringContaining("today so far"),
    });
  }
  const future = { exchange: "CME", points: [{ date: new Date(day), close: 100, unsettled: true }] };
  expect(correlationBarFreshness([cb, future], day, now)).toMatchObject({ note: expect.stringContaining("not yet settled") });
  expect(correlationBarFreshness([cb, future], day, now)?.asOf).toBeUndefined();
});
