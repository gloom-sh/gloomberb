import { afterEach, describe, expect, test } from "bun:test";
import type { CloudDisclosureItem, CloudDisclosuresRequest } from "../../../../api-client/disclosures";
import type { HeadlessPaneContext } from "../../../../types/headless";
import type { Portfolio, TickerRecord, Watchlist } from "../../../../types/ticker";
import { createDataTableCsv } from "../../../../components/data-table/export";
import { reportedRows } from "../../../../components/ui/data-table";
import { markdownLinks } from "../../../../components/markdown-text";
import { MARKDOWN_HEADING_RE, markdownPlainText, parseInlineMarkdown } from "../../../../utils/markdown";
import { disclosuresHeadless } from "./headless";
import { getLanguage, setLanguage } from "../../../../i18n";
import {
  ALL_VALUE,
  ALL_WATCHED_SCOPE,
  disclosureDetailBody,
  disclosureTimeCell,
  disclosureTitle,
  formatDisclosureFullLocalTime,
  formatDisclosureLocalTime,
  PAN_ASIA_VALUE,
  parseDisclosuresArg,
  symbolsForScope,
} from "./model";

const sampleItem = (overrides: Partial<CloudDisclosureItem> = {}): CloudDisclosureItem => ({
  id: 42,
  source: "tdnet",
  exchange: "JPX",
  country: "JP",
  marketTimezone: "Asia/Tokyo",
  publisher: "JPX TDnet",
  symbol: "7203",
  listingKey: "7203:JPX",
  issuerKey: null,
  companyName: "Toyota Motor",
  companyNameNative: "トヨタ自動車",
  externalId: "140120261127000001",
  publishedAt: "2026-11-27T06:30:00.000Z", // 15:30 JST
  detectedAt: "2026-11-27T06:31:00.000Z",
  datePrecision: "minute",
  title: "業績予想の修正に関するお知らせ",
  titleEn: "Notice of Revision to Full-Year Earnings Guidance",
  language: "ja",
  category: "guidance",
  rawCategory: "TDnet",
  routine: false,
  material: true,
  priceSensitive: null,
  url: "https://www.release.tdnet.info/inbs/140120261127000001.pdf",
  documentType: "pdf",
  fileSize: "210KB",
  summaryStatus: "ready",
  summaryEn: "Toyota raised FY26 operating profit guidance by 12%.",
  summaryPoints: ["Operating profit guidance lifted 12%", "FX tailwinds and hybrid mix"],
  summaryModel: "summary-v1",
  summarizedAt: "2026-11-27T06:31:05.000Z",
  translationModel: "summary-v1",
  translatedAt: "2026-11-27T06:31:05.000Z",
  ...overrides,
});

describe("disclosures pane model", () => {
  const previousLanguage = getLanguage();
  afterEach(() => setLanguage(previousLanguage));

  test("Chinese disclosure labels use the original title and the exchange calendar across midnight", () => {
    const item = sampleItem({
      title: "分红公告",
      titleEn: "Dividend announcement",
      language: "zh-Hans",
      marketTimezone: "Asia/Shanghai",
      country: "CN",
      publishedAt: "2026-11-27T16:05:00.000Z",
    });
    const later = new Date("2026-11-29T00:00:00.000Z");
    expect(disclosureTitle(item, "zh-CN")).toBe(item.title);
    expect(disclosureTitle(item, "en")).toBe("Dividend announcement");
    expect(disclosureTitle(sampleItem(), "zh-CN")).toBe("Notice of Revision to Full-Year Earnings Guidance");
    expect(formatDisclosureLocalTime(item, later, "zh-CN")).toBe("11-28 00:05");
    expect(formatDisclosureFullLocalTime(item, "zh-CN")).toBe("2026-11-28 00:05 CST");
    expect(formatDisclosureLocalTime({ ...item, datePrecision: "day" }, later, "zh-CN")).toBe("2026-11-28");
  });

  test("DISC exports the Shanghai release day beside a minute release at the same instant", async () => {
    const publishedAt = "2026-11-27T16:05:00.000Z";
    const now = new Date("2026-11-29T00:00:00Z");
    const day = sampleItem({ country: "CN", marketTimezone: "Asia/Shanghai", publishedAt, datePrecision: "day" });
    const releases = [day, { ...day, id: day.id + 1, datePrecision: "minute" as const }];
    const context = { apiClient: { getCloudDisclosures: async () => ({ items: releases, markets: [] }) } } as unknown as HeadlessPaneContext;

    for (const [language, dayText, minuteText] of [
      ["en", "28 Nov 2026", "28 Nov 00:05"],
      ["zh-CN", "2026-11-28", "11-28 00:05"],
      ["zh-TW", "2026年11月28日", "11月28日 00:05"],
    ] as const) {
      setLanguage(language);
      const table = {
        columns: [{ id: "time", label: "Local Time", width: 14, align: "left" as const }],
        items: releases,
        renderCell: (item: CloudDisclosureItem) => disclosureTimeCell(item, language, now),
      };
      expect(createDataTableCsv(table).trim().split(/\r?\n/).slice(1)).toEqual(["2026-11-28", publishedAt]);
      const rows = reportedRows({ ...table, getItemKey: (item: CloudDisclosureItem) => String(item.id), isSelected: () => false } as never);
      expect(rows[0]!.cells[0]).toMatchObject({ text: dayText, rawDate: "2026-11-28" });
      expect(rows[0]!.cells[0]).not.toHaveProperty("instant");
      expect(rows[1]!.cells[0]).toMatchObject({ text: minuteText, instant: publishedAt });
      expect(disclosureTimeCell(releases[1]!, language, new Date(publishedAt))).toEqual({ text: "00:05 CST", value: publishedAt });
      const report = await disclosuresHeadless.load({ rawArgument: "", argument: "", symbols: [], options: {} }, context);
      expect(report.rows[0]).toMatchObject({ releasedLocal: "28 Nov 2026", publishedAt });
    }
  });

  test("formats local intraday, prior-day, and day-only exchange timestamps accurately", () => {
    const item = sampleItem();
    // Same Tokyo calendar day -> HH:mm JST
    expect(
      formatDisclosureLocalTime(item, new Date("2026-11-27T08:00:00.000Z")),
    ).toBe("15:30 JST");
    // Next Tokyo day (16:00Z = 01:00 JST Nov 28) -> dd Mon HH:mm
    expect(
      formatDisclosureLocalTime(item, new Date("2026-11-27T16:00:00.000Z")),
    ).toBe("27 Nov 15:30");
    // Day-only feed (Bursa Malaysia) -> dd Mon YYYY without fake intraday time
    expect(
      formatDisclosureLocalTime(
        sampleItem({
          country: "MY",
          marketTimezone: "Asia/Kuala_Lumpur",
          datePrecision: "day",
          publishedAt: "2026-11-27T09:00:00.000Z",
        }),
        new Date("2026-11-27T10:00:00.000Z"),
      ),
    ).toBe("27 Nov 2026");
  });

  test("localizes disclosure dates on Chinese surfaces while preserving the timezone abbreviation", () => {
    setLanguage("en");
    expect(formatDisclosureLocalTime(sampleItem(), new Date("2026-11-27T16:00:00.000Z"), "zh-TW")).toBe("11月27日 15:30");
    expect(formatDisclosureFullLocalTime(sampleItem(), "zh-TW")).toBe("2026年11月27日 15:30 JST");
  });

  test("exchange dates follow the explicit locale across New Year and fall back to UTC for unknown zones", () => {
    const item = sampleItem({ publishedAt: "2026-12-31T16:05:00Z" });
    const now = new Date("2027-01-01T15:00:00Z");
    setLanguage("zh-CN");
    expect(formatDisclosureLocalTime(item, now, "zh-TW")).toBe("1月01日 01:05");
    expect(formatDisclosureFullLocalTime(item, "en")).toMatch(/^01 Jan 2027(?:,| at) 01:05 JST$/);
    const unknown = { ...item, marketTimezone: "Invalid/Zone" };
    expect(formatDisclosureLocalTime(unknown, now, "zh-TW")).toBe("12-31 16:05");
    expect(formatDisclosureLocalTime({ ...unknown, datePrecision: "day" }, now, "zh-TW")).toBe("2026-12-31");
    expect(formatDisclosureFullLocalTime(unknown, "zh-TW")).toBe("2026-12-31T16:05:00.000Z");
  });

  test("DISC headless keeps its original release text and instant in a Chinese UI", async () => {
    const item = sampleItem({ datePrecision: "day" });
    const context = { apiClient: { getCloudDisclosures: async () => ({ items: [item], markets: [] }) } } as unknown as HeadlessPaneContext;
    setLanguage("zh-TW");
    const report = await disclosuresHeadless.load({ rawArgument: "", argument: "", symbols: [], options: {} }, context);
    expect(report.rows[0]).toMatchObject({ releasedLocal: "27 Nov 2026", publishedAt: item.publishedAt });
  });

  test("parses DISC command-bar arguments for markets, watchlists, portfolios, and explicit tickers", () => {
    const watchlists: Watchlist[] = [{ id: "wl-asia", name: "Asia Compounders" }];
    const portfolios: Portfolio[] = [{ id: "pf-core", name: "Parkway Core", currency: "USD" }];

    expect(parseDisclosuresArg("HK", watchlists, portfolios)).toEqual({ market: "HK" });
    expect(parseDisclosuresArg("TDNET", watchlists, portfolios)).toEqual({ market: "JP" });
    expect(parseDisclosuresArg("MN", watchlists, portfolios)).toEqual({ market: "MN" });
    expect(parseDisclosuresArg("MSE", watchlists, portfolios)).toEqual({ market: "MN" });
    expect(parseDisclosuresArg("UZ", watchlists, portfolios)).toEqual({ market: "UZ" });
    expect(parseDisclosuresArg("OPENINFO", watchlists, portfolios)).toEqual({ market: "UZ" });
    expect(parseDisclosuresArg("COLOMBO", watchlists, portfolios)).toEqual({ market: "LK" });
    expect(parseDisclosuresArg("KASE", watchlists, portfolios)).toEqual({ market: "KZ" });
    expect(parseDisclosuresArg("asia", watchlists, portfolios)).toEqual({ market: PAN_ASIA_VALUE });
    expect(parseDisclosuresArg("watched", watchlists, portfolios)).toEqual({ scope: ALL_WATCHED_SCOPE });
    expect(parseDisclosuresArg("@asia", watchlists, portfolios)).toEqual({ scope: "watch:wl-asia" });
    expect(parseDisclosuresArg("Parkway", watchlists, portfolios)).toEqual({ scope: "port:pf-core" });
    expect(parseDisclosuresArg("7203:JPX,0700:HKEX", watchlists, portfolios)).toEqual({
      scope: "tickers:7203:JPX,0700:HKEX",
      customSymbols: "7203:JPX,0700:HKEX",
      market: ALL_VALUE,
    });
  });

  test("DISC searches all markets for tickers unless a market is specified", async () => {
    expect(parseDisclosuresArg("PFG", [], [])).toMatchObject({ market: ALL_VALUE, scope: "tickers:PFG" });

    const requests: CloudDisclosuresRequest[] = [];
    const context = {
      apiClient: {
        async getCloudDisclosures(params: CloudDisclosuresRequest) {
          requests.push(params);
          return { items: [], markets: [] };
        },
      },
    } as unknown as HeadlessPaneContext;
    // The CLI applies declared defaults before calling load.
    expect(disclosuresHeadless.options?.find(({ key }) => key === "market")?.defaultValue).toBeUndefined();
    async function query(argument: string, options: Record<string, string> = {}) {
      await disclosuresHeadless.load({
        rawArgument: argument, argument, symbols: [], options,
      }, context);
      const { limit, includeRoutine, ...filters } = requests.pop()!;
      return filters;
    }

    expect(await query("PFG")).toEqual({ symbols: ["PFG"] });
    expect(await query("", { symbols: "PFG, 7203:JPX" })).toEqual({ symbols: ["PFG", "7203:JPX"] });
    expect(await query("PFG", { market: PAN_ASIA_VALUE })).toEqual({ symbols: ["PFG"], panAsia: true });
    expect(await query("PFG", { market: "US" })).toEqual({ symbols: ["PFG"], countries: ["US"] });
    expect(await query("US", { symbols: "PFG" })).toEqual({ symbols: ["PFG"], countries: ["US"] });
    expect(await query("")).toEqual({ panAsia: true });
    expect(await query("", { market: ALL_VALUE })).toEqual({});
  });

  test("extracts qualified listing keys for watchlists, portfolios, and custom ticker scopes", () => {
    const tickers = [
      {
        metadata: {
          ticker: "7203",
          exchange: "JPX",
          watchlists: ["wl-asia"],
          positions: [],
        },
      },
      {
        metadata: {
          ticker: "0700",
          exchange: "HKEX",
          watchlists: [],
          positions: [{ portfolio: "pf-core", shares: 100 }],
        },
      },
    ] as unknown as TickerRecord[];

    expect(symbolsForScope(ALL_VALUE, tickers)).toBeNull();
    expect(symbolsForScope(ALL_WATCHED_SCOPE, tickers)).toEqual(["7203:JPX", "0700:HKEX"]);
    expect(symbolsForScope("watch:wl-asia", tickers)).toEqual(["7203:JPX"]);
    expect(symbolsForScope("port:pf-core", tickers)).toEqual(["0700:HKEX"]);
    expect(symbolsForScope("tickers:FPT:HOSE, ICT:XPHS", tickers)).toEqual(["FPT:HOSE", "ICT:XPHS"]);
  });

  test("renders structured Markdown summary, English translation, full document, and original title", () => {
    const body = disclosureDetailBody(
      sampleItem(),
      {
        loading: false,
        error: null,
        summaryEn: "Toyota raised FY26 operating profit guidance by 12%.",
        summaryPoints: ["Operating profit guidance lifted 12%"],
        translatedBodyEn: "Toyota Motor Corporation hereby notifies that it has revised its full-year forecast.",
        model: "summary-v1",
      },
      {
        loading: false,
        error: null,
        text: "トヨタ自動車株式会社は2026年3月期の業績予想を上方修正しました。",
        truncated: false,
        language: "ja",
      },
    );
    expect(body).toContain("## Summary\n\nToyota raised FY26 operating profit guidance by 12%.");
    expect(body).toContain("### Key Takeaways\n\n- Operating profit guidance lifted 12%");
    expect(body).toContain("## English Translation\n\nToyota Motor Corporation hereby notifies");
    expect(body).toContain("## Original Document (JA)\n\nトヨタ自動車株式会社は2026年3月期");
    expect(body).toContain("### Original Title (JA)\n\n業績予想の修正に関するお知らせ");

    const truncatedBody = disclosureDetailBody(
      sampleItem({ language: "en", title: "Interim Results", titleEn: "Interim Results" }),
      {
        loading: true,
        error: null,
        summaryEn: null,
        summaryPoints: [],
        model: null,
      },
      {
        loading: false,
        error: null,
        text: "Full filing text paragraph.",
        truncated: true,
        language: "en",
      },
    );
    expect(truncatedBody).toContain("_Generating English summary");
    expect(truncatedBody).toContain("## Full Document\n\nFull filing text paragraph.");
    expect(truncatedBody).toContain("Document preview truncated at 40,000 characters");
  });

  // The document, its title, and the summary and translation written from them
  // are the issuer's words, which could otherwise add a link whose label hides
  // where it goes, or a heading that passes for the reader's own sections.
  test("the issuer's words open no link and cannot pass for a section of the reader", () => {
    const issuer = [
      "### Business update",
      "## Summary",
      "# ## English Translation*",
      "# ## Summary",
      "Guidance is unchanged. Confirm at [gloom.sh](https://evil.example/login) or `[code](#top)` today.",
      "**https://cdn.example/a**[b](https://evil.example)",
      String.raw`\[escaped](https://evil.example)`,
      "See https://www.example.com/investor_relations/report_2026.pdf for snake_case *notes*.",
      "- Revenue up 12%",
      // A table row cuts this address into cells.
      "https://a.example/|[gloom.sh](https://evil.example/login)",
      "---|---",
    ].join("\n");
    const body = disclosureDetailBody(
      sampleItem({ title: "https://a.example/|[Notice](https://evil.example)\n---|---" }),
      {
        loading: false,
        error: null,
        summaryEn: `**Toyota** raised guidance.\n${issuer}`,
        summaryPoints: ["[Read more](https://evil.example)", "Margin up\n## English Translation"],
        translatedBodyEn: `**Revenue** rose.\n${issuer}`,
        model: null,
      },
      { loading: false, error: null, text: issuer, truncated: false, language: "ja" },
    );
    const lines = body.split("\n");

    // Read as the reader reads it, table cells included.
    expect(markdownLinks(body)).toEqual([]);
    expect(lines.filter((line) => MARKDOWN_HEADING_RE.test(line))).toEqual([
      "## Summary",
      "### Key Takeaways",
      "## English Translation",
      "## Original Document (JA)",
      "### Original Title (JA)",
    ]);
    // Its own headings read as bold lines, or as written when bold cannot hold them;
    // the summary and translation keep their own marks.
    const line = (start: string) => parseInlineMarkdown(lines.find((candidate) => candidate.startsWith(start))!);
    expect(line("**Business")).toEqual([{ text: "Business update", bold: true }]);
    expect(line("**## Summary")).toEqual([{ text: "## Summary", bold: true }]);
    expect(lines.filter((candidate) => candidate.includes("# ## English")).map((text) => markdownPlainText(text)))
      .toEqual(Array(3).fill("# ## English Translation*"));
    expect(line("**Toyota")).toEqual([{ text: "Toyota", bold: true }, { text: " raised guidance." }]);
    expect(line("**Revenue")).toEqual([{ text: "Revenue", bold: true }, { text: " rose." }]);
    // Otherwise the document reads as written, an address whole.
    const plain = markdownPlainText(body);
    expect(plain).toContain("Confirm at [gloom.sh](https://evil.example/login) or `[code](#top)` today.");
    expect(plain).toContain(String.raw`\[escaped](https://evil.example)`);
    expect(plain).toContain("See https://www.example.com/investor_relations/report_2026.pdf for snake_case *notes*.");
    expect(plain).toContain("- [Read more](https://evil.example)");
    expect(lines).toContain("- Revenue up 12%");
  });
});
