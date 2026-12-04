import { describe, expect, test } from "bun:test";
import { createOpenTuiTestHarness } from "../../../../../renderers/opentui/test-utils";
import type { IssuerListings } from "../../../../../types/issuer-listings";
import {
  buildOtherListingItems,
  formatReceiptRatio,
  otherListingOpenKey,
  otherListingVenueLabel,
} from "./other-listings";
import { OtherListingsSection } from "./other-listings-section";

const tui = createOpenTuiTestHarness({ width: 90, height: 18 });

describe("other listings model", () => {
  test("orders HSBC's London, US ADR and Frankfurt lines from its Hong Kong listing and excludes itself", () => {
    const hsbc: IssuerListings = {
      requestedSymbol: "0005:HKEX",
      issuer: "cik:1089113",
      name: "HSBC HOLDINGS PLC",
      country: "GB",
      listings: [
        { symbol: "HSBA:LSE", exchange: "LSE", name: "HSBC HOLDINGS PLC", primary: true, isin: "GB0005405286" },
        { symbol: "0005:HKEX", exchange: "HKEX", name: "HSBC HOLDINGS", primary: false, isin: "GB0005405286", boardLot: 400 },
        { symbol: "HSBC", exchange: "NYSE", name: "HSBC HOLDINGS PLC", primary: false, isin: "US4042804066", depositary: true, underlyingIsin: "GB0005405286", sharesPerReceipt: 5 },
        { symbol: "HBC1:FWB2", exchange: "FWB2", name: "HSBC HOLDINGS", primary: false, isin: "GB0005405286", directoryOnly: true },
        { symbol: "HBC1:XSTU", exchange: "XSTU", name: "HSBC HOLDINGS", primary: false, isin: "GB0005405286", directoryOnly: true },
      ],
    };

    const items = buildOtherListingItems(hsbc, "00005", "HKEX");
    expect(items.map((item) => [item.venueLabel, item.key, item.detail])).toEqual([
      ["London", "HSBA:LSE", "Primary"],
      ["NYSE", "HSBC", ["ADR 1:5", "1:5"]],
      ["Frankfurt", "HBC1:FWB2", "Same class"],
      ["Stuttgart", "HBC1:XSTU", "Same class"],
    ]);
  });

  test("labels A+H lines, OTC ADRs, GDRs and distinct share classes honestly", () => {
    const byd: IssuerListings = {
      issuer: "isin:CNE100000296",
      name: "BYD COMPANY LIMITED",
      country: "CN",
      listings: [
        { symbol: "002594:SZSE", exchange: "SZSE", name: "BYD COMPANY LIMITED", primary: true, isin: "CNE100000296" },
        { symbol: "1211:HKEX", exchange: "HKEX", name: "BYD COMPANY", primary: false, isin: "CNE100000296" },
        { symbol: "BYDDY:OTC", exchange: "OTC", name: "BYD CO LTD ADR", primary: false, isin: "US05606L1008", depositary: true, underlyingIsin: "CNE100000296", sharesPerReceipt: 2, directoryOnly: true },
        { symbol: "BY6:FWB2", exchange: "FWB2", name: "BYD CO LTD H", primary: false, isin: "CNE100000296", directoryOnly: true },
      ],
    };

    expect(buildOtherListingItems(byd, "1211", "HKEX").map((item) => [item.venueLabel, item.key, item.detail])).toEqual([
      ["Shenzhen", "002594:SZSE", ["Primary · A share", "Primary"]],
      ["OTC", "BYDDY:OTC", ["ADR 1:2", "1:2"]],
      ["Frankfurt", "BY6:FWB2", "Same class"],
    ]);

    const samsung: IssuerListings = {
      issuer: "isin:KR7005930003",
      name: "Samsung Electronics",
      country: "KR",
      listings: [
        { symbol: "005930:KRX", exchange: "KRX", name: "Samsung Electronics", primary: true, isin: "KR7005930003" },
        { symbol: "SMSN:LSE", exchange: "LSE", name: "SAMSUNG GDR", primary: false, isin: "US7960508882", depositary: true, underlyingIsin: "KR7005930003", sharesPerReceipt: 25 },
        { symbol: "SMSD:LSE", exchange: "LSE", name: "SAMSUNG PREF GDR", primary: false, isin: "US7960502018", depositary: true, underlyingIsin: "KR7005931001", sharesPerReceipt: 25 },
      ],
    };

    expect(buildOtherListingItems(samsung, "005930", "KRX").map((item) => [item.key, item.detail])).toEqual([
      ["SMSN:LSE", ["GDR 1:25", "1:25"]],
      ["SMSD:LSE", ["GDR 1:25 · other class", "GDR 1:25"]],
    ]);

    // A preferred share line's same-ISIN listings must say "Same class", never "Ordinary".
    const vwPref: IssuerListings = {
      issuer: "isin:DE0007664039",
      name: "Volkswagen AG",
      country: "DE",
      listings: [
        { symbol: "VOW3:XETRA", exchange: "XETRA", name: "Volkswagen AG Pref", primary: true, isin: "DE0007664039" },
        { symbol: "VOW3:FWB2", exchange: "FWB2", name: "Volkswagen AG Pref", primary: false, isin: "DE0007664039" },
        { symbol: "VLKPF:OTC", exchange: "OTC", name: "Volkswagen AG Pref", primary: false, isin: "DE0007664039" },
        { symbol: "VOW:XETRA", exchange: "XETRA", name: "Volkswagen AG Ord", primary: false, isin: "DE0007664005" },
      ],
    };
    expect(buildOtherListingItems(vwPref, "VOW3", "XETRA").map((item) => [item.key, item.detail])).toEqual([
      ["VOW3:FWB2", "Same class"],
      ["VOW:XETRA", "Other class"],
      ["VLKPF:OTC", "Same class"],
    ]);
  });

  test("formats integer and fractional receipt ratios and canonical opening keys", () => {
    expect(formatReceiptRatio(5)).toBe("1:5");
    expect(formatReceiptRatio(0.05)).toBe("20:1");
    expect(formatReceiptRatio(0.5)).toBe("2:1");
    expect(otherListingOpenKey({ symbol: "HSBC", exchange: "NYSE" })).toBe("HSBC");
    expect(otherListingOpenKey({ symbol: "TCEHY:OTC", exchange: "OTC" })).toBe("TCEHY:OTC");
    expect(otherListingOpenKey({ symbol: "5", exchange: "HKEX" })).toBe("0005:HKEX");
    expect(otherListingVenueLabel("FWB2")).toBe("Frankfurt");
    expect(otherListingVenueLabel("BYMA")).toBe("Buenos Aires");
  });
});

describe("OtherListingsSection rendering", () => {
  test("renders HSBC's other listings and folds lists longer than six behind an expand row", async () => {
    const issuer: IssuerListings = {
      issuer: "cik:1089113",
      name: "HSBC HOLDINGS PLC",
      country: "GB",
      listings: [
        { symbol: "HSBA:LSE", exchange: "LSE", name: "HSBC", primary: true, isin: "GB0005405286" },
        { symbol: "0005:HKEX", exchange: "HKEX", name: "HSBC", primary: false, isin: "GB0005405286" },
        { symbol: "HSBC", exchange: "NYSE", name: "HSBC", primary: false, depositary: true, underlyingIsin: "GB0005405286", sharesPerReceipt: 5 },
        { symbol: "HBC1:FWB2", exchange: "FWB2", name: "HSBC", primary: false, isin: "GB0005405286", directoryOnly: true },
        { symbol: "HBC1:XETRA", exchange: "XETRA", name: "HSBC", primary: false, isin: "GB0005405286", directoryOnly: true },
        { symbol: "HBC1:XSTU", exchange: "XSTU", name: "HSBC", primary: false, isin: "GB0005405286", directoryOnly: true },
        { symbol: "HBC1:MUNICH", exchange: "MUNICH", name: "HSBC", primary: false, isin: "GB0005405286", directoryOnly: true },
        { symbol: "HBC1:XDUS", exchange: "XDUS", name: "HSBC", primary: false, isin: "GB0005405286", directoryOnly: true },
        { symbol: "HSBC:BYMA", exchange: "BYMA", name: "HSBC CEDEAR", primary: false, depositary: true, underlyingIsin: "GB0005405286", sharesPerReceipt: 2.5, directoryOnly: true },
      ],
    };
    const items = buildOtherListingItems(issuer, "0005", "HKEX");
    expect(items).toHaveLength(8);

    await tui.render(
      <OtherListingsSection
        items={items}
        currentKey="0005:HKEX"
        width={88}
        onOpenListing={() => {}}
      />,
    );
    const frame = await tui.waitForFrameToContain("Other Listings");
    expect(frame).toContain("HSBA:LSE");
    expect(frame).toContain("HSBC");
    expect(frame).toContain("ADR 1:5");
    expect(frame).toContain("HBC1:FWB2");
    expect(frame).toContain("Show all 8 other listings");
  });
});
