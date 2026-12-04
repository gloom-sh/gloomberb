import { expect, test } from "bun:test";
import type { IpoCalendarParams, IpoCalendarPayload, IpoDeal } from "../../../../api-client/ipo";
import type { HeadlessPaneContext } from "../../../../types/headless";
import { createTestDataProvider } from "../../../../test-support/data-provider";
import { ipoCalendarHeadless } from "./headless";
import { formatIpoDate } from "./model";

const deal = (patch: Partial<IpoDeal>): IpoDeal => ({
  id: "d1", company: "Example Culture and Tourism Co., Ltd.", companyLocal: null, symbol: "6157", mic: "XHKG", exchange: "HKEX", venue: "HKEX",
  segment: null, country: "HK", region: "apac", timezone: "Asia/Hong_Kong", listingDate: null, dateKind: null, subscriptionOpen: null,
  subscriptionClose: null, currency: "HKD", priceLow: null, priceHigh: null, offerPrice: null, sharesOffered: null, offerSize: null,
  offerSizeUsd: null, status: "postponed", listingType: "ipo", filedDate: null, firstDay: null, updatedAt: "2026-11-30T00:00:00Z", ...patch,
});
const sources = [{ id: "hk", mics: ["XHKG"], ok: true, asOf: "2026-12-01T00:00:00Z" }, { id: "uk", mics: ["XLON"], ok: false, asOf: "2026-10-22T00:00:00Z" }];

test("a ticker the default window misses is found among postponed and withdrawn deals, said as such, and no other market's lag fails it", async () => {
  const asked: Array<IpoCalendarParams["status"]> = [];
  const calendar = async (params: IpoCalendarParams = {}): Promise<IpoCalendarPayload> => {
    asked.push(params.status);
    return { asOf: "2026-12-01T20:00:00Z", sources, deals: params.status ? [deal({}), deal({ id: "d2", symbol: "WDRN", company: "Withdrawn plc", status: "withdrawn" })] : [] };
  };
  const load = (argument: string) => ipoCalendarHeadless.load({ rawArgument: argument, argument, symbols: [], options: {} }, {
    signal: new AbortController().signal, config: {} as HeadlessPaneContext["config"], marketData: createTestDataProvider(),
    apiClient: { getCloudIpoCalendar: calendar, searchCloudNews: async () => ({ articles: [] }) } as unknown as HeadlessPaneContext["apiClient"],
  });
  const found = await load("6157");
  expect(asked).toEqual([undefined, ["filed", "postponed", "withdrawn"]]);
  expect(found.rows.map((row) => [row.ticker, row.status])).toEqual([["6157", "postponed"]]);
  expect(found.notes).toContain("6157 was postponed: it was to list on HKEX.");
  expect(found.errors ?? []).toEqual([]);
  const missed = await load("ZZZQ");
  expect(missed.rows).toEqual([]);
  expect(missed.errors ?? []).toEqual([]);
  expect(missed.notes).toContain("UK not updated since 2026-10-22; a deal there may be missing.");
});

test("a calendar date outside the current year carries its year, so a list that runs into January never reads as this year's", () => {
  const now = new Date("2026-12-01T20:00:00Z");
  expect([formatIpoDate("2026-12-10", now), formatIpoDate("2027-01-06", now), formatIpoDate("2025-12-30", now)])
    .toEqual(["10 Dec", "6 Jan 2027", "30 Dec 2025"]);
});
