import { describe, expect, spyOn, test } from "bun:test";
import { mkdtemp, readFile, rm } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import { parseCliGlobalArgs } from "./options";
import { inferCliErrorOptions } from "./errors";
import { cliPlainEnabled, plainByDefault, setCliColorEnabledOverride, setCliPlainOverride, setCliWidthOverride } from "../utils/cli-output";
import { dateOptionError, isoDateOption, readCalendarDate } from "../utils/calendar-date";
import { compactReleaseName, econFigureCell, figureGap, figureGapText, isUpcomingRelease, COUNTRY_FILTER_HINT, ecoFunctionCommand, parseEcoArgument } from "../plugins/builtin/macro/econ/calendar-model";
import { renderHeadlessPaneText, seriesLatestReading } from "./pane-functions/headless";
import { withLatestQuoteDay } from "../plugins/builtin/equities/chart-composer/headless";
import type { HeadlessSeries } from "../types/headless";
import { quoteBarNotes } from "../market-data/quotes/intraday-bar";
import { setReaderClockZone } from "../utils/utc-time";
import type { Quote } from "../types/financials";
import { priorWithPeriod, withFedUpperBound } from "../plugins/builtin/macro/econ/figures";
import { resolveFredMapping } from "../plugins/builtin/macro/econ/fred-series-map";
import { econCalendarColumns } from "../plugins/builtin/macro/econ/columns";
import { getLanguage, setLanguage } from "../i18n";
import { calendarText, matchesRelease, releaseDay, releaseName } from "../plugins/builtin/macro/econ/display";
import { displayWidth } from "../utils/format";
import type { EconEvent } from "../plugins/builtin/macro/econ/types";

describe("--decimal", () => {
  test("names a CSV's decimal mark for one run, and is refused without --csv", () => {
    expect(parseCliGlobalArgs(["fn", "RV", "V", "--csv", "--decimal", "comma"]).options.decimal).toBe("comma");
    expect(parseCliGlobalArgs(["quote", "V", "--csv", "--decimal=dot"]).options.decimal).toBe("dot");
    expect(parseCliGlobalArgs(["fn", "RV", "V", "--csv", "--decimal", "comma"]).args).toEqual(["fn", "RV", "V"]);
    expect(() => parseCliGlobalArgs(["quote", "V", "--csv", "--decimal", "semicolon"])).toThrow("--decimal takes comma or dot");
    // Text and JSON keep the dot: the flag says what it is for rather than doing nothing.
    expect(() => parseCliGlobalArgs(["quote", "V", "--decimal", "comma"])).toThrow("--decimal sets the decimal mark of a CSV export: add --csv");
    expect(() => parseCliGlobalArgs(["quote", "V", "--json", "--decimal", "comma"])).toThrow("add --csv");
  });
});

describe("parseCliGlobalArgs", () => {
  test("extracts global output and execution flags anywhere before --", () => {
    const parsed = parseCliGlobalArgs([
      "quote",
      "--json",
      "AAPL",
      "--limit",
      "2",
      "--refresh",
      "--dry-run",
      "--yes",
      "--no-color",
    ]);

    expect(parsed.args).toEqual(["quote", "AAPL"]);
    expect(parsed.options).toMatchObject({
      format: "json",
      limit: 2,
      refresh: true,
      dryRun: true,
      yes: true,
      color: false,
    });
  });

  test("--plain and --no-plain decide plain output either way, the last one wins, and with neither NO_COLOR or a pipe does", async () => {
    expect(parseCliGlobalArgs(["econ"]).options.plain).toBeNull();
    expect(parseCliGlobalArgs(["econ", "--plain"]).options.plain).toBe(true);
    expect(parseCliGlobalArgs(["--no-plain", "econ"]).options.plain).toBe(false);
    expect(parseCliGlobalArgs(["econ", "--no-plain", "--plain"]).options.plain).toBe(true);
    expect(parseCliGlobalArgs(["notes", "set", "AAPL", "--", "--plain"]).options.plain).toBeNull();
    // An error printed before the arguments parse reads them the same way.
    expect(inferCliErrorOptions(["econ", "--no-plain", "--limit", "x"]).plain).toBe(false);
    expect(inferCliErrorOptions(["econ", "--plain"]).plain).toBe(true);

    // NO_COLOR with a value turns it on; an empty one is the same as unset.
    const terminal = { isTTY: true };
    expect(plainByDefault({}, terminal)).toBe(false);
    expect(plainByDefault({ NO_COLOR: "" }, terminal)).toBe(false);
    expect(plainByDefault({ NO_COLOR: "1" }, terminal)).toBe(true);
    expect(plainByDefault({ NO_COLOR: "true" }, terminal)).toBe(true);
    expect(plainByDefault({}, { isTTY: false })).toBe(true);

    // A pipe turns it on in the entry; --no-plain turns it back off, and no flag keeps the entry's choice.
    const { dispatchCli } = await import("./index");
    try {
      setCliPlainOverride(plainByDefault({}, { isTTY: false }));
      await dispatchCli([]);
      expect(cliPlainEnabled()).toBe(true);
      await dispatchCli(["--no-plain"]);
      expect(cliPlainEnabled()).toBe(false);
      await dispatchCli(["--plain"]);
      expect(cliPlainEnabled()).toBe(true);
    } finally {
      setCliPlainOverride(null);
      setCliColorEnabledOverride(null);
      setCliWidthOverride(null);
    }
  });

  test("takes help flags out of the arguments so a command never reads them as input", () => {
    const parsed = parseCliGlobalArgs(["notes", "set", "-h", "AAPL", "--help"]);
    expect(parsed.args).toEqual(["notes", "set", "AAPL"]);
    expect(parsed.help).toBe(true);
  });

  test("leaves arguments after -- untouched", () => {
    const parsed = parseCliGlobalArgs(["ai", "ask", "--", "--json", "--help"]);
    expect(parsed.args).toEqual(["ai", "ask", "--json", "--help"]);
    expect(parsed.options.format).toBe("text");
    expect(parsed.help).toBe(false);
  });

  test("takes --width as a column count for every command except shot, whose --width is pixels", () => {
    expect(parseCliGlobalArgs(["quote", "AAPL", "TSLA", "--width", "80"])).toMatchObject({ args: ["quote", "AAPL", "TSLA"], options: { width: 80 } });
    expect(parseCliGlobalArgs(["fn", "WEI", "--width=72"]).options.width).toBe(72);
    expect(parseCliGlobalArgs(["--width", "60", "indices"])).toMatchObject({ args: ["indices"], options: { width: 60 } });
    expect(parseCliGlobalArgs(["quote", "AAPL"]).options.width).toBeUndefined();
    for (const command of ["shot", "screenshot", "--json shot", "--limit 3 shot"]) {
      const raw = [...command.split(" "), "HP", "AAPL", "--width", "1600"];
      const parsed = parseCliGlobalArgs(raw);
      expect(parsed.options.width).toBeUndefined();
      expect(parsed.args).toContain("1600");
    }
    // Arguments after -- are never options.
    expect(parseCliGlobalArgs(["notes", "--", "--width", "5"]).args).toEqual(["notes", "--width", "5"]);
    for (const bad of ["x", "10", "80.5", "-5"]) {
      expect(() => parseCliGlobalArgs(["quote", "AAPL", "--width", bad])).toThrow("--width must be a whole number of columns");
    }
    expect(() => parseCliGlobalArgs(["quote", "AAPL", "--width"])).toThrow("--width must be");
  });

  test("--output saves any command's export to a UTF-8 file; fn and shot keep their own, and a text report is refused", async () => {
    // A redirect is UTF-16 in Windows PowerShell 5.1 (`financials MSFT --csv > msft.csv`); --output writes UTF-8 anywhere.
    expect(parseCliGlobalArgs(["financials", "MSFT", "--csv", "--output", "msft.csv"])).toMatchObject({ args: ["financials", "MSFT"], options: { output: "msft.csv" } });
    expect(parseCliGlobalArgs(["--out=q.json", "--json", "quote", "SAP"]).options.output).toBe("q.json");
    for (const command of ["fn RV NVDA", "shot HP AAPL"]) {
      const parsed = parseCliGlobalArgs([...command.split(" "), "--csv", "--output", "x.csv"]);
      expect(parsed.options.output).toBeUndefined();
      expect(parsed.args).toEqual([...command.split(" "), "--output", "x.csv"]);
    }
    expect(() => parseCliGlobalArgs(["quote", "NVDA", "--output", "x.txt"])).toThrow("--output writes an export: add --csv, --json or --ndjson");
    expect(() => parseCliGlobalArgs(["quote", "NVDA", "--csv", "--output"])).toThrow("--output needs a file to write");

    const folder = await mkdtemp(join(tmpdir(), "gloom-output-"));
    const path = join(folder, "nested", "version.csv");
    const printed: string[] = [];
    const write = spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => { printed.push(String(chunk)); return true; });
    try {
      const { dispatchCli } = await import("./index");
      await dispatchCli(["version", "--csv", "--output", path]);
    } finally {
      write.mockRestore();
      setCliPlainOverride(null);
      setCliColorEnabledOverride(null);
      setCliWidthOverride(null);
    }
    // The rows are the file's, not stdout's, which says where they went.
    const bytes = await readFile(path);
    expect(bytes.subarray(0, 2).toString("hex")).not.toBe("fffe");
    expect(bytes.toString("utf8")).toStartWith("version,bun,platform,arch,dataDir,export_notes\n");
    expect(printed.join("")).toBe(`Saved ${path}\n`);
    await rm(folder, { recursive: true, force: true });
  });

  test("takes --tail like --limit, and rejects bad counts or both together", () => {
    expect(parseCliGlobalArgs(["history", "ZAR=X", "--tail", "2"]).options).toMatchObject({ tail: 2 });
    expect(parseCliGlobalArgs(["history", "ZAR=X", "--tail=5"]).options.limit).toBeUndefined();
    expect(() => parseCliGlobalArgs(["quote", "AAPL", "--limit=0"])).toThrow("--limit");
    expect(() => parseCliGlobalArgs(["history", "AAPL", "--tail", "x"])).toThrow("--tail must be a positive integer");
    expect(() => parseCliGlobalArgs(["history", "AAPL", "--tail", "2", "--limit", "2"])).toThrow("not both");
  });
});

describe("date options", () => {
  // `fn GC --date 27/11/2026` was refused with "type --date 2026-11-27 for 27/11/2026", the one date it can be.
  test("a slashed date is read where one reading is a day of the calendar, and one that could be either is refused naming both", () => {
    expect(["27/11/2026", "11/27/2026", "27-11-2026", "5/5/2026"].map(readCalendarDate)).toEqual(["2026-11-27", "2026-11-27", "2026-11-27", "2026-05-05"]);
    expect(isoDateOption("20/11/2026", "from")).toBe("2026-11-20");
    expect(readCalendarDate("1/11/2026")).toBeNull();
    expect(readCalendarDate("31/02/2026")).toBeNull();
    expect(dateOptionError("1/11/2026", "--date")).toContain("1/11/2026 is 1 Nov or 11 Jan; type --date 2026-11-01 for 1 Nov or --date 2026-01-11 for 11 Jan");
  });

  // `ECO 2026-11-10` was refused as an unknown country: the calendar had no way to a past day.
  test("ECO takes countries and a day to list from in either order, and a date written wrong is the date's error", () => {
    expect(parseEcoArgument("US 2026-11-10")).toEqual({ country: "US", from: "2026-11-10" });
    expect(parseEcoArgument("2026-11-10")).toEqual({ country: null, from: "2026-11-10" });
    expect(parseEcoArgument("Nov 10 2026 mx,br")).toEqual({ country: "MX,BR", from: "2026-11-10" });
    expect(parseEcoArgument("uk")).toEqual({ country: "GB", from: "" });
    expect(parseEcoArgument("2026-11-31")).toMatchObject({ error: expect.stringContaining("a day to list from") });
    expect(parseEcoArgument("XX 2026-11-10")).toMatchObject({ error: expect.stringContaining('Unknown country "XX"') });
    // A region with a digit in its name is the region, not a date written wrong (`ECO G7` was refused).
    expect(parseEcoArgument("G7")).toEqual({ country: "G7", from: "" });
    expect(parseEcoArgument("US,G7")).toEqual({ country: "US,G7", from: "" });
    expect(parseEcoArgument("g7 2026-11-10")).toEqual({ country: "G7", from: "2026-11-10" });
    expect(parseEcoArgument("2026-11-10 US,G7")).toEqual({ country: "US,G7", from: "2026-11-10" });
    expect(parseEcoArgument("Nov 10 2026 G7")).toEqual({ country: "G7", from: "2026-11-10" });
    expect(parseEcoArgument("G7 2026-11-31")).toMatchObject({ error: expect.stringContaining("a day to list from") });
  });

  test("`fn ECO` runs `econ` with the words before its options as --country and --from, high impact unless asked", () => {
    const run = (line: string) => {
      const parsed = parseCliGlobalArgs(line.split(" "));
      const command = ecoFunctionCommand(parsed.args.slice(2), parsed.literalStart - 2);
      return "error" in command ? command : { args: command.args, literalStart: command.literalStart };
    };
    expect(run("fn ECO US 2026-11-10")).toEqual({
      args: ["econ", "--country", "US", "--from", "2026-11-10", "--impact", "high"], literalStart: 7,
    });
    expect(run("fn ECO 2026-11-10 G7 --impact medium").args).toEqual(["econ", "--country", "G7", "--from", "2026-11-10", "--impact", "medium"]);
    expect(run("fn ECO --country JP").args).toEqual(["econ", "--country", "JP", "--impact", "high"]);
    expect(run("fn ECO").args).toEqual(["econ", "--impact", "high"]);
    // Words after `--` are the literal part, never countries, a day or options, and stay last.
    expect(run("fn ECO US -- 2026-11-10 --impact")).toEqual({
      args: ["econ", "--country", "US", "--impact", "high", "2026-11-10", "--impact"], literalStart: 5,
    });
    expect(run("fn ECO XX")).toEqual({ error: 'Unknown country "XX".', hint: COUNTRY_FILTER_HINT });
    expect(run("fn ECO 2026-11-31")).toMatchObject({ error: expect.stringContaining("a day to list from") });
    expect(run("fn ECO 2026-11-31")).not.toHaveProperty("hint");
  });
});

describe("economic calendar figures", () => {
  // Enter on "Inflation Rate MoM" or "PPI MoM" said no history; the Dec 10 CPI y/y prior was September's, unlabelled.
  test("each name a release goes by reads one history, and a prior from before a skipped month names its period", () => {
    const series = (title: string, indicatorId?: string) => resolveFredMapping(title, "US", indicatorId)?.seriesId ?? null;
    for (const [title, id] of [["CPI m/m", "CPIAUCSL"], ["Inflation Rate MoM", "CPIAUCSL"], ["Core Inflation Rate YoY", "CPILFENS"],
      ["PPI MoM", "PPIFIS"], ["PPI YoY", "PPIFID"], ["Core PPI MoM", "PPIFES"], ["GDP Growth Rate QoQ Adv", "GDPC1"],
      ["Michigan Consumer Sentiment Prel", "UMCSENT"], ["Non Farm Payrolls", "PAYEMS"]] as const) expect(series(title), title).toBe(id);
    // Another series of the same family is not taken for it; a title only the id explains is read by the id.
    expect(series("Inflation Rate MoM NSA")).toBeNull();
    expect(series("Cleveland Fed CPI MoM")).toBeNull();
    expect(series("Consumer Prices y/y", "us-core-inflation-rate-yoy")).toBe("CPILFENS");
    expect(resolveFredMapping("Inflation Rate MoM", "GB")).toBeNull();
    const row = { prior: "3.7%", referencePeriod: "Nov. 2026" };
    expect(priorWithPeriod({ ...row, priorReferencePeriod: "Sep 2026" })).toBe("3.7% (Sep)");
    expect(priorWithPeriod({ ...row, priorReferencePeriod: "2025-12" })).toBe("3.7% (Dec 2025)");
    expect(priorWithPeriod(row)).toBe("3.7%");
    // The month right before is what any prior is for, and is not named.
    expect(priorWithPeriod({ ...row, priorReferencePeriod: "Oct. 2026" })).toBe("3.7%");
    // The Fed's decision in one form: a range is its upper bound.
    const fed = { country: "US", event: "Fed Interest Rate Decision", actual: null, forecast: "4.25%", prior: "3.75-4.00%" };
    expect(withFedUpperBound([fed])[0]).toMatchObject({ forecast: "4.25%", prior: "4.00%" });
    expect(withFedUpperBound([{ ...fed, country: "GB" }])[0]!.prior).toBe("3.75-4.00%");
  });

  test("localized calendar searches keep the original names, qualifiers and UTC calendar day", () => {
    const language = getLanguage();
    const event: EconEvent = { id: "cpi", date: new Date("2026-12-10T23:30:00Z"), time: "23:30", country: "EU",
      event: "Italian Inflation Rate YoY Prel", actual: null, forecast: "2.9%", prior: "2.6%", impact: "high" };
    try {
      setLanguage("zh-CN");
      expect(releaseName(event)).toBe("意大利通胀率 同比 初值");
      expect(releaseName(event, true)).toBe("通胀率 同比 初值");
      expect(matchesRelease(event, "通胀 YoY")).toBe(true);
      expect(matchesRelease(event, "就业 OR 通胀")).toBe(true);
      expect(matchesRelease(event, "零售")).toBe(false);
      expect(matchesRelease(event, "Italian Inflation")).toBe(true);
      expect(releaseDay(event.date, new Date("2026-12-11T00:10:00Z"))).toContain("昨天");
      expect(releaseName({ ...event, event: "Unknown Survey YoY" })).toBe("Unknown Survey YoY");
      expect(releaseName({ ...event, country: "US", event: "Federal Funds Rate" })).toContain("上限");
      // Cross-day localized reader times ("次日 07:30", "前日 18:30") and compact ACT/EST headers fit whole.
      expect(displayWidth(`${calendarText("Next day")} 07:30`)).toBe(10);
      expect(displayWidth(`${calendarText("Previous day")} 18:30`)).toBe(10);
      const wideZh = econCalendarColumns({
        width: 120, events: [event], countryFilter: "all", impactFilter: "all", flagged: false,
        readerZone: "Asia/Tokyo", readerCrossDayWidth: 10, minCompactValueWidth: 4,
      });
      expect(wideZh.columns.find((column) => column.id === "readerTime")?.width).toBeGreaterThanOrEqual(10);
      const compactZh = econCalendarColumns({
        width: 54, events: [{ ...event, actual: "2%", forecast: "2%", prior: "2%" }], countryFilter: "US", impactFilter: "high", flagged: false,
        readerZone: null, readerCrossDayWidth: 10, minCompactValueWidth: 4,
      });
      for (const id of ["actual", "forecast"] as const) {
        const col = compactZh.columns.find((column) => column.id === id);
        if (col) expect(col.width).toBeGreaterThanOrEqual(displayWidth(calendarText(col.label)));
      }
      setLanguage("en");
      expect(releaseName(event)).toBe(event.event);
      const wideEn = econCalendarColumns({
        width: 120, events: [event], countryFilter: "all", impactFilter: "all", flagged: false,
        readerZone: "Asia/Tokyo",
      });
      expect(wideEn.columns.find((column) => column.id === "readerTime")?.width).toBe(9);
    } finally {
      setLanguage(language);
    }
  });

  test("a single calendar figure labels upcoming estimates and gives way to the print", () => {
    const event: EconEvent = { id: "cpi", date: new Date("2026-12-10T13:30:00Z"), time: "13:30", country: "US",
      event: "Core Inflation Rate YoY", actual: null, forecast: "2.9%", prior: "2.6%", impact: "high" };
    const { columns, exportColumns } = econCalendarColumns({ width: 40, events: [event], countryFilter: "ALL",
      impactFilter: "high", flagged: true, readerZone: null });
    expect(columns.at(-1)?.id).toBe("release");
    expect(exportColumns.slice(-3).map(({ id }) => id)).toEqual(["actual", "forecast", "prior"]);
    const due = event.date.getTime();
    const next = econCalendarColumns({ width: 40, events: [event], countryFilter: "all", upcoming: true,
      impactFilter: "high", flagged: false, readerZone: null });
    expect(next.columns.map((column) => column.label)).toEqual(["UTC", "", "EVENT", "FORECAST"]);
    expect(next.exportColumns.slice(-3).map(({ id }) => id)).toEqual(["actual", "forecast", "prior"]);
    expect(isUpcomingRelease(event, due - 1)).toBe(true);
    expect(isUpcomingRelease({ ...event, actual: "0" }, due - 1)).toBe(false);
    expect(isUpcomingRelease(event, due)).toBe(false);
    expect(isUpcomingRelease({ ...event, time: "All Day" }, due + 1)).toBe(true);
    expect(compactReleaseName(event.event)).toBe("Core CPI YoY");
    expect(econFigureCell("release", event, due - 1).text).toBe("Est 2.9%");
    expect(econFigureCell("release", event, due + 1)).toEqual(econFigureCell("actual", event, due + 1));
    expect(econFigureCell("release", { ...event, actual: "3.1%" }, due + 1).text).toBe("3.1%");
  });

  // A second clock took the room a figure needed at 80 columns: both show only where every figure stays, and with room for one it is the reader's.
  test("the calendar shows UTC beside the reader's clock only where the figures and their widths stay as they are without it", () => {
    const at = (time: string, event: string, actual: string | null, forecast: string | null, prior: string | null): EconEvent => ({
      id: `${time}-${event}`, date: new Date(`2026-12-10T${time}:00Z`), time, country: "US", event, actual, forecast, prior, impact: "high",
      referencePeriod: "Nov. 2026", ...(event.includes("YoY") ? { priorReferencePeriod: "Sep 2026" } : {}),
    });
    const events = [
      at("13:30", "Core Inflation Rate YoY", null, "2.9%", "2.6%"),
      at("13:30", "Inflation Rate YoY", null, "3.7%", "3.7%"),
      at("13:30", "Inflation Rate MoM", null, "-0.1%", "0.4%"),
      at("19:00", "Fed Interest Rate Decision", null, "3.75%", "4.00%"),
      at("23:50", "BSI Large Manufacturing QoQ", null, null, "-1.0"),
    ];
    const figures = (columns: readonly { id: string; width: number }[]) =>
      columns.filter((column) => ["actual", "forecast", "prior"].includes(column.id)).map(({ id, width }) => `${id}:${width}`);
    const shownFrom = (impactFilter: "all" | "high") => {
      const shownAt: number[] = [];
      for (let width = 80; width <= 130; width += 1) {
        const base = { width, events, countryFilter: "ALL", impactFilter, flagged: false } as const;
        const plain = econCalendarColumns({ ...base, readerZone: null }).columns;
        const clocked = econCalendarColumns({ ...base, readerZone: "Asia/Singapore" }).columns;
        const label = `${impactFilter} at ${width}`;
        if (!clocked.some((column) => column.id === "time")) {
          expect(clocked.map((column) => column.id), label).toEqual(plain.map((column) => column.id === "time" ? "readerTime" : column.id));
          continue;
        }
        shownAt.push(width);
        expect(figures(clocked), label).toEqual(figures(plain));
        expect(clocked.find((column) => column.id === "event")!.width, label).toBeGreaterThanOrEqual(12);
      }
      // From the first width it fits at, at every width past it.
      expect(shownAt, impactFilter).toEqual(Array.from({ length: 131 - shownAt[0]! }, (_, index) => shownAt[0]! + index));
      return shownAt[0];
    };
    // At 80 columns the figures come first; with an IMPACT column the second clock waits for a wider pane than without one.
    expect(shownFrom("all")).toBeGreaterThan(80);
    expect(shownFrom("all")).toBeGreaterThan(shownFrom("high")!);
  });

  test("past-due releases without actuals stay awaiting figure across off-5m times and past 2h", () => {
    const now = Date.parse("2026-12-16T11:33:00Z");
    const jp: EconEvent = {
      id: "jp", date: new Date("2026-12-16T04:30:00Z"), time: "04:30", country: "JP",
      event: "Tertiary Industry Activity m/m", actual: null, forecast: "0.7%", prior: "-0.5%", impact: "low",
      source: { name: "METI" },
    };
    const sibling: EconEvent = {
      id: "jp-sib", date: new Date("2026-12-16T04:30:00Z"), time: "04:30", country: "JP",
      event: "Tertiary Industry Index YoY NSA", actual: "-0.4%", forecast: null, prior: "3.5%", impact: "low",
      source: { name: "METI" },
    };
    const offGrid: EconEvent = {
      id: "au", date: new Date("2026-12-16T00:02:00Z"), time: "00:02", country: "AU",
      event: "MI Leading Index m/m", actual: null, forecast: null, prior: "0.0%", impact: "low",
    };
    expect(figureGap(jp, now, [jp, sibling])).toBe("awaiting");
    expect(figureGapText(jp, "awaiting")).toBe("due 04:30 UTC, awaiting figure");
    expect(figureGap(offGrid, now, [offGrid])).toBe("awaiting");
    expect(figureGapText(offGrid, "awaiting")).toBe("due 00:02 UTC, awaiting figure");
    expect(econFigureCell("actual", jp, now, [jp, sibling]).text).toBe("awaiting");
    expect(econFigureCell("actual", offGrid, now, [offGrid]).text).toBe("awaiting");
  });
});

describe("forming intraday bar labels", () => {
  test("labels forming intraday bars as forming with last print time rather than bar close", () => {
    setReaderClockZone("UTC");
    try {
      const barStart = Date.parse("2026-12-16T10:45:00Z");
      const barEnd = Date.parse("2026-12-16T11:00:00Z");
      const printAt = Date.parse("2026-12-16T10:57:00Z");
      const formingPoint = { date: new Date(barStart), barStart: new Date(barStart), availableAt: new Date(barEnd), partial: true, close: 1.07 };
      expect(seriesLatestReading({ id: "eur", label: "EURUSD=X", interval: "15m", latestPrintAt: printAt, points: [formingPoint] }, formingPoint, printAt))
        .toBe("2026-12-16 10:45–11:00 UTC (15-minute bar forming, as of 10:57 UTC)");
      expect(seriesLatestReading({ id: "eur", label: "EURUSD=X", interval: "1h", points: [{ ...formingPoint, availableAt: new Date(barStart + 3_600_000) }] },
        { ...formingPoint, availableAt: new Date(barStart + 3_600_000) }, printAt))
        .toBe("2026-12-16 10:45–11:45 UTC (hourly bar forming)");
      const closedPoint = { date: new Date(barStart), barStart: new Date(barStart), availableAt: new Date(barEnd), close: 1.07 };
      expect(seriesLatestReading({ id: "eur", label: "EURUSD=X", interval: "15m", points: [closedPoint] }, closedPoint, barEnd + 60_000))
        .toBe("2026-12-16 10:45–11:00 UTC (15-minute bar close)");

      const quote = { symbol: "USD/BRL", price: 5.5, currency: "BRL", change: 0, changePercent: 0, lastUpdated: barEnd,
        intradayBar: { start: barStart, minutes: 15 } } as Quote;
      expect(quoteBarNotes("USD/BRL", quote, printAt)[0]).toContain("bar forming, quotes paused");
      expect(quoteBarNotes("USD/BRL", quote, barEnd + 60_000)[0]).toContain("bar close, quotes paused");

      // Delayed intraday series whose wall clock has passed barEnd still renders as forming when freshness.delayMinutes puts the feed clock inside the bar.
      const delayedPoint = { date: new Date(barStart), barStart: new Date(barStart), availableAt: new Date(barEnd), close: 1.07 };
      const text = renderHeadlessPaneText(
        { shape: "series", options: [], load: async () => ({ series: [] }) },
        { series: [{ id: "eur", label: "EURUSD=X", interval: "15m", latestPrintAt: printAt, points: [delayedPoint] }] },
        { symbols: ["EURUSD=X"], raw: "EURUSD=X", options: {} },
        "Custom Chart",
        {
          source: "Gloom Cloud",
          retrievedAt: new Date(barEnd + 3 * 60_000).toISOString(),
          asOf: new Date(printAt).toISOString(),
          status: "delayed",
          delayMinutes: 10,
        },
      );
      expect(text).toContain("10:45–11:00 UTC (15-minute bar forming, as of 10:57 UTC)");
      expect(text).not.toContain("bar close");

      // withLatestQuoteDay keeps a closed bar as "bar close" once the feed clock has passed barEnd,
      // even for an illiquid symbol on a delayed feed during REGULAR session whose last print was inside the bar.
      const bar5Start = Date.parse("2026-12-16T10:55:00Z");
      const bar5End = Date.parse("2026-12-16T11:00:00Z");
      const lastTrade = Date.parse("2026-12-16T10:57:00Z");
      const fiveMinSeries: HeadlessSeries & { historyResolution: "5m" } = {
        id: "illiquid",
        label: "ILLQ",
        interval: "5m",
        historyResolution: "5m",
        points: [{ date: new Date(bar5Start), barStart: new Date(bar5Start), availableAt: new Date(bar5End), close: 42.1 }],
      };
      const delayedQuote = {
        symbol: "ILLQ",
        price: 42.1,
        currency: "USD",
        change: 0,
        changePercent: 0,
        marketState: "REGULAR",
        dataSource: "delayed",
        providerId: "gloomberb-cloud",
        exchangeName: "NYSE",
        lastUpdated: lastTrade,
      } as Quote;
      const at1300 = Date.parse("2026-12-16T13:00:00Z");
      const closedAfterDelay = withLatestQuoteDay(fiveMinSeries, delayedQuote, at1300);
      expect(closedAfterDelay.points.at(-1)?.partial).toBeUndefined();
      expect(seriesLatestReading(closedAfterDelay, closedAfterDelay.points.at(-1)!, at1300))
        .toBe("2026-12-16 10:55–11:00 UTC (5-minute bar close)");

      // Unknown delay on a delayed quote is capped at the standard 15-minute quote delay.
      const unknownDelayQuote = { ...delayedQuote, providerId: "custom-delayed" } as Quote;
      const stillFormingAt1110 = withLatestQuoteDay(fiveMinSeries, unknownDelayQuote, Date.parse("2026-12-16T11:10:00Z"));
      expect(stillFormingAt1110.points.at(-1)?.partial).toBe(true);
      expect(seriesLatestReading(stillFormingAt1110, stillFormingAt1110.points.at(-1)!, Date.parse("2026-12-16T11:10:00Z")))
        .toBe("2026-12-16 10:55–11:00 UTC (5-minute bar forming, as of 10:57 UTC)");
      const closedAt1120 = withLatestQuoteDay(fiveMinSeries, unknownDelayQuote, Date.parse("2026-12-16T11:20:00Z"));
      expect(closedAt1120.points.at(-1)?.partial).toBeUndefined();
      expect(seriesLatestReading(closedAt1120, closedAt1120.points.at(-1)!, Date.parse("2026-12-16T11:20:00Z")))
        .toBe("2026-12-16 10:55–11:00 UTC (5-minute bar close)");

      // When a slower-delay venue (e.g. 20m nominal lag) delivers a forming 15m bar slightly ahead of nominal lag
      // so feedNow < barStart < barEnd <= now, the bar is still forming while feedNow < barEnd.
      const dxyStart = Date.parse("2026-12-16T12:45:00Z");
      const dxyEnd = Date.parse("2026-12-16T13:00:00Z");
      const dxyPrint = Date.parse("2026-12-16T12:53:00Z");
      const dxySeries: HeadlessSeries & { historyResolution: "15m" } = {
        id: "dxy",
        label: "DX-Y.NYB",
        interval: "15m",
        historyResolution: "15m",
        points: [{ date: new Date(dxyStart), barStart: new Date(dxyStart), availableAt: new Date(dxyEnd), close: 106.3 }],
      };
      const dxyQuote = {
        ...delayedQuote,
        symbol: "DX-Y.NYB",
        exchangeName: "ICE",
        lastUpdated: dxyPrint,
      } as Quote;
      const dxyAt1304 = withLatestQuoteDay(dxySeries, dxyQuote, Date.parse("2026-12-16T13:04:00Z"));
      expect(dxyAt1304.points.at(-1)?.partial).toBe(true);
      expect(seriesLatestReading(dxyAt1304, dxyAt1304.points.at(-1)!, Date.parse("2026-12-16T13:04:00Z")))
        .toBe("2026-12-16 12:45–13:00 UTC (15-minute bar forming, as of 12:53 UTC)");
    } finally {
      setReaderClockZone(null);
    }
  });
});
