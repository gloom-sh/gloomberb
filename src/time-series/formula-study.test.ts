import { describe, expect, test } from "bun:test";
import { validateChartSpec } from "./spec";
import { resolveStudies } from "./studies/resolve";
import { formulaContractNote, formulaRollNote } from "./studies/formula";
import { applyResolvedSeriesTransform } from "./transforms";
import { contractPriceUnit, perBarrelUnit, perTonneUnit } from "./price-units";
import { CHART_SPEC_VERSION, type ChartStudySpec, type ResolvedSeries, type TimeSeriesPoint } from "./types";

/** A futures price series: `days` maps a day of January 2026 to its settle. */
function future(symbol: string, unit: string, days: Record<number, number>, currency = "USD"): ResolvedSeries {
  const points: TimeSeriesPoint[] = Object.entries(days).map(([day, value]) => {
    const date = new Date(Date.UTC(2026, 0, Number(day)));
    return { date, observedAt: date, availableAt: date, value, close: value };
  });
  return {
    id: symbol, label: `${symbol}:NYM Price`, color: "#fff", unit, unitGroup: `price:${currency}`, statedUnit: unit,
    priceAssetCategory: "FUTURE", listing: { symbol, exchange: "NYM" }, nativeFrequency: "daily", dataShape: "ohlcv",
    style: "line", transform: "raw", axis: "left", panelId: "main", interpolation: "none", observationKind: "market", points,
  };
}

function formula(inputs: string[], parameters: Record<string, number>): ChartStudySpec {
  return { id: "formula", kind: "formula", inputSeriesIds: inputs, parameters, panelId: "formula", axis: "auto" };
}

function intraday(symbol: string, closes: Record<string, number>): ResolvedSeries {
  const points = Object.entries(closes).map(([start, value]) => {
    const date = new Date(start);
    const end = new Date(date.getTime() + 15 * 60_000);
    return { date, barStart: date, observedAt: date, availableAt: end, value, close: value };
  });
  return {
    id: symbol, label: symbol, color: "#fff", unit: "USD", unitGroup: "price:USD",
    nativeFrequency: "auto", historyResolution: "15m", dataShape: "ohlcv", style: "line", transform: "raw",
    axis: "left", panelId: "main", interpolation: "none", observationKind: "market", points,
  };
}

const HO = future("HO=F", "USD / gallon", { 1: 2.5, 2: 2.6, 3: 2.4 });
const RB = future("RB=F", "USD / gallon", { 1: 2, 2: 2.1, 3: 2.2 });
const CL = future("CL=F", "USD / barrel", { 1: 70, 3: 72 });
const BZ = future("BZ=F", "USD / barrel", { 1: 75, 2: 76, 3: 77 });

describe("formula studies", () => {
  test("42 gallons of a per-gallon leg are a barrel: the crack is per barrel, on dates every leg has", () => {
    const result = resolveStudies([HO, CL], [formula(["HO=F", "CL=F"], { weight1: 42, perBarrel1: 1, weight2: -1, divisor: 1 })]);
    expect(result.errors).toEqual([]);
    const crack = result.series.find(({ id }) => id === "formula")!;
    expect(crack).toMatchObject({ label: "42×HO=F - CL=F", unit: "USD / barrel", statedUnit: "USD / barrel", unitGroup: "price:USD" });
    // CL=F has no settle on the 2nd: never forward-fill the 1st onto the 2nd.
    expect(crack.points.map(({ date, value }) => [date.getUTCDate(), value])).toEqual([
      [1, expect.closeTo(42 * 2.5 - 70, 9)],
      [3, expect.closeTo(42 * 2.4 - 72, 9)],
    ]);
  });

  test.each(["ratio", "formula"] as const)("aligns a mixed-calendar intraday %s on shared bars without carrying a closed session forward", (kind) => {
    const session = intraday("IBIT", {
      "2026-01-05T20:45:00Z": 48,
      "2026-01-06T14:30:00Z": 54,
    });
    const continuous = intraday("BTC-USD", {
      "2026-01-05T20:45:00Z": 24,
      "2026-01-05T21:00:00Z": 16,
      "2026-01-06T14:15:00Z": 12,
      "2026-01-06T14:30:00Z": 18,
    });
    const spec = formula([session.id, continuous.id], kind === "formula" ? { weight1: 1, power2: -1 } : {});
    const result = resolveStudies([session, continuous], [{ ...spec, kind }]);
    expect(result.errors).toEqual([]);
    expect(result.series[0]?.points.map(({ date, barStart, availableAt, value }) => ({ date, barStart, availableAt, value }))).toEqual([
      { date: session.points[0]!.date, barStart: session.points[0]!.date, availableAt: session.points[0]!.availableAt, value: 2 },
      { date: session.points[1]!.date, barStart: session.points[1]!.date, availableAt: session.points[1]!.availableAt, value: 3 },
    ]);
  });

  test("plots an intraday formula at bar start when its daily step input is carried", () => {
    const bars = intraday("INTRADAY", {
      "2026-01-06T14:30:00Z": 20,
      "2026-01-06T14:45:00Z": 25,
    });
    const date = new Date("2026-01-05");
    const daily: ResolvedSeries = {
      ...bars, id: "DAILY", label: "Daily", nativeFrequency: "daily", historyResolution: "1d", interpolation: "step-after",
      points: [{ date, observedAt: date, availableAt: new Date("2026-01-05T21:00:00Z"), value: 10 }],
    };
    const result = resolveStudies([daily, bars], [formula([daily.id, bars.id], { weight1: 1, power2: -1 })]);
    expect(result.errors).toEqual([]);
    expect(result.series[0]?.points.map(({ date, barStart, availableAt, value }) => ({ date, barStart, availableAt, value }))).toEqual(
      bars.points.map(({ date, availableAt, close }) => ({ date, barStart: date, availableAt, value: 10 / close! })),
    );
  });

  test("a crack priced in crude's month takes the products' next month between the rolls, and rolls once", () => {
    /** A continuous future whose bars name their contract: `days` maps a January day to [contract, settle]. */
    const contracts = (symbol: string, unit: string, days: Record<number, [string, number]>): ResolvedSeries => {
      const base = future(symbol, unit, Object.fromEntries(Object.entries(days).map(([day, [, value]]) => [day, value])));
      return { ...base, points: base.points.map((point, index) => ({ ...point, contract: Object.values(days)[index]![0] })) };
    };
    // Crude rolls to its Dec contract on the 2nd; gasoline's front month is still Nov until the 3rd.
    const cl = contracts("CL=F", "USD / barrel", { 1: ["CLX26", 70], 2: ["CLZ26", 71], 3: ["CLZ26", 72] });
    const rb = contracts("RB=F", "USD / gallon", { 1: ["RBX26", 2], 2: ["RBX26", 2.1], 3: ["RBZ26", 2.25] });
    const rb2 = { ...contracts("RB2", "USD / gallon", { 1: ["RBZ26", 2.05], 2: ["RBZ26", 2.15], 3: ["RBF27", 2.3] }), id: "RB2" };
    const terms = { weight1: 42, perBarrel1: 1, weight2: -1, divisor: 1 };
    const [crack] = resolveStudies([rb, cl, rb2], [formula(["RB=F", "CL=F", "RB2"], { ...terms, rollsWith: 2, nextMonthOf3: 1 })]).series;
    expect(crack!.points.map(({ value, legs, roll }) => ({ value, contracts: legs?.map((leg) => leg.contract), roll: !!roll }))).toEqual([
      { value: expect.closeTo(42 * 2 - 70, 9), contracts: ["RBX26", "CLX26"], roll: false },
      // Dec gasoline (RB2 on the 2nd) against Dec crude, not Nov against Dec.
      { value: expect.closeTo(42 * 2.15 - 71, 9), contracts: ["RBZ26", "CLZ26"], roll: true },
      { value: expect.closeTo(42 * 2.25 - 72, 9), contracts: ["RBZ26", "CLZ26"], roll: false },
    ]);
    expect(formulaRollNote(crack!)).toBe("legs in CL=F's delivery month, rolling with it: to RBZ26, CLZ26 on 2026-01-02 (marked roll)");
    expect(formulaContractNote(crack!)).toBeNull();
    // The same legs as served mix Nov gasoline with Dec crude on the 2nd, and say so.
    const [free] = resolveStudies([rb, cl], [formula(["RB=F", "CL=F"], terms)]).series;
    expect(free!.points[1]!.legs?.map((leg) => leg.contract)).toEqual(["RBX26", "CLZ26"]);
    expect(formulaContractNote(free!)).toBe("legs in different months on 1 day, the latest 2026-01-02.");
  });

  test("a leg takes its next month only where that is the leader's month, across Brent's roll and crude's (BZ/HO, CL/RB/HO)", () => {
    const contracts = (symbol: string, unit: string, days: Record<number, [string | null, number]>): ResolvedSeries => {
      const base = future(symbol, unit, Object.fromEntries(Object.entries(days).map(([day, [, value]]) => [day, value])));
      return { ...base, points: base.points.map((point, index) => {
        const contract = Object.values(days)[index]![0];
        return contract ? { ...point, contract } : point;
      }) };
    };
    const months = (series: ResolvedSeries | undefined) => series!.points.map((point) => point.legs?.map((leg) => leg.contract));
    // Heating oil less Brent, in Brent's month: Brent rolls to January on the 2nd, heating oil to December on the 3rd.
    const bz = contracts("BZ=F", "USD / barrel", { 1: ["BZZ26", 75], 2: ["BZF27", 76], 3: ["BZF27", 77] });
    const ho = contracts("HO=F", "USD / gallon", { 1: ["HOX26", 2.4], 2: ["HOX26", 2.5], 3: ["HOZ26", 2.6] });
    const terms = { weight1: 42, perBarrel1: 1, weight2: -1, divisor: 1, rollsWith: 2, nextMonthOf3: 1 };
    // HO2 holds December until the 3rd, the month Brent left on the 2nd: on the 2nd no heating oil leg is in Brent's January.
    const ho2 = { ...contracts("HO2", "USD / gallon", { 1: ["HOZ26", 2.45], 2: ["HOZ26", 2.55], 3: ["HOF27", 2.65] }), id: "HO2" };
    const [brent] = resolveStudies([ho, bz, ho2], [formula(["HO=F", "BZ=F", "HO2"], terms)]).series;
    expect(months(brent)).toEqual([["HOZ26", "BZZ26"], ["HOX26", "BZF27"], ["HOF27", "BZF27"]]);
    expect(brent!.points.map(({ value }) => value)).toEqual([42 * 2.45 - 75, 42 * 2.5 - 76, 42 * 2.65 - 77].map((value) => expect.closeTo(value, 9)));
    expect(formulaContractNote(brent!)).toBe("legs in different months on 1 day, the latest 2026-01-02.");
    // Heating oil's alias already on December beside Brent's January, while HO2 is December too: HO2 is no January, so the leg
    // stays in its month and the day says so, where pricing it as the month after HO=F named December's price HOF27.
    const early = contracts("HO=F", "USD / gallon", { 1: ["HOX26", 2.4], 2: ["HOZ26", 2.55], 3: ["HOZ26", 2.6] });
    const [ahead] = resolveStudies([early, bz, ho2], [formula(["HO=F", "BZ=F", "HO2"], terms)]).series;
    expect(months(ahead)[1]).toEqual(["HOZ26", "BZF27"]);
    expect(ahead!.points[1]!.value).toBeCloseTo(42 * 2.55 - 76, 9);

    // The 3-2-1 crack, in crude's month: crude rolls to December on the 2nd, the products on the 3rd. HO2's bars name no
    // contract: its month is the month after heating oil's own.
    const cl = contracts("CL=F", "USD / barrel", { 1: ["CLX26", 70], 2: ["CLZ26", 71], 3: ["CLZ26", 72] });
    const rb = contracts("RB=F", "USD / gallon", { 1: ["RBX26", 2], 2: ["RBX26", 2.1], 3: ["RBZ26", 2.25] });
    const rb2 = { ...contracts("RB2", "USD / gallon", { 1: ["RBZ26", 2.05], 2: ["RBZ26", 2.15], 3: ["RBF27", 2.3] }), id: "RB2" };
    const unnamed = { ...contracts("HO2", "USD / gallon", { 1: [null, 2.45], 2: [null, 2.55], 3: [null, 2.65] }), id: "HO2" };
    const [crack] = resolveStudies([rb, ho, cl, rb2, unnamed], [formula(["RB=F", "HO=F", "CL=F", "RB2", "HO2"],
      { weight1: 84, perBarrel1: 1, weight2: 42, perBarrel2: 1, weight3: -3, divisor: 3, rollsWith: 3, nextMonthOf4: 1, nextMonthOf5: 2 })]).series;
    expect(months(crack)).toEqual([["RBX26", "HOX26", "CLX26"], ["RBZ26", "HOZ26", "CLZ26"], ["RBZ26", "HOZ26", "CLZ26"]]);
    expect(crack!.points[1]!.value).toBeCloseTo((84 * 2.15 + 42 * 2.55 - 3 * 71) / 3, 9);
    expect(formulaRollNote(crack!)).toBe("legs in CL=F's delivery month, rolling with it: to RBZ26, HOZ26, CLZ26 on 2026-01-02 (marked roll)");
    expect(formulaContractNote(crack!)).toBeNull();
  });

  test("only legs that follow the front month are counted in months, a live bar is its bar before's contract, and a week is matched by week", () => {
    const contracts = (symbol: string, unit: string, days: Record<number, [string | null, number]>): ResolvedSeries => {
      const base = future(symbol, unit, Object.fromEntries(Object.entries(days).map(([day, [, value]]) => [day, value])));
      return { ...base, points: base.points.map((point, index) => {
        const contract = Object.values(days)[index]![0];
        return contract ? { ...point, contract } : point;
      }) };
    };
    const pointWith = (day: number, legs: Array<string | null>): TimeSeriesPoint => {
      const date = new Date(Date.UTC(2026, 0, day));
      return { date, observedAt: date, value: 1, legs: legs.map((contract) => ({ contract, price: 1 })) };
    };
    // A calendar spread is in two months by design; a future less a fund has one month to be in.
    expect(formulaContractNote({ formulaLegs: ["CLZ26", "CLF27"], points: [pointWith(1, ["CLZ26", "CLF27"])] })).toBeNull();
    expect(formulaContractNote({ formulaLegs: ["CL=F", "USO"], points: [pointWith(1, ["CLZ26", null]), pointWith(2, ["CLF27", null])] })).toBeNull();
    // A leg whose bars name no contract leaves the others' months to compare; only no named leg at all says so.
    expect(formulaContractNote({ formulaLegs: ["RB=F", "CL=F", "HO=F"], points: [pointWith(1, ["RBZ26", "CLF27", null])] }))
      .toBe("legs in different months on 1 day, the latest 2026-01-01.");
    expect(formulaContractNote({ formulaLegs: ["RB=F", "CL=F"], points: [pointWith(1, [null, null])] })).toBe("these bars do not name the legs' contracts.");

    // Today's quotes (the 4th) come after the last served bars, which name no contract: crude is still Jan, gasoline Dec,
    // so the crack takes gasoline's next month there too.
    const cl = contracts("CL=F", "USD / barrel", { 3: ["CLF27", 72], 4: [null, 73] });
    const rb = contracts("RB=F", "USD / gallon", { 3: ["RBZ26", 2.2], 4: [null, 2.3] });
    const rb2 = { ...contracts("RB2", "USD / gallon", { 3: ["RBF27", 2.25], 4: [null, 2.35] }), id: "RB2" };
    const terms = { weight1: 42, perBarrel1: 1, weight2: -1, divisor: 1 };
    const [crack] = resolveStudies([rb, cl, rb2], [formula(["RB=F", "CL=F", "RB2"], { ...terms, rollsWith: 2, nextMonthOf3: 1 })]).series;
    expect(crack!.points.at(-1)).toMatchObject({ value: expect.closeTo(42 * 2.35 - 73, 9), legs: [{ contract: "RBF27" }, { contract: "CLF27" }] });
    const [free] = resolveStudies([rb, cl], [formula(["RB=F", "CL=F"], terms)]).series;
    expect(formulaContractNote(free!)).toBe("legs in different months on 2 days, the latest 2026-01-04.");

    // Weekly: the continuous bars are dated Monday the 5th, the generic's Friday the 9th; the same week's.
    const weekly = (series: ResolvedSeries, day: number): ResolvedSeries => ({ ...series, historyResolution: "1wk", nativeFrequency: "weekly",
      points: [{ ...series.points[0]!, date: new Date(Date.UTC(2026, 0, day)), observedAt: new Date(Date.UTC(2026, 0, day)) }] });
    const [week] = resolveStudies([weekly(rb, 5), weekly(cl, 5), weekly(rb2, 9)],
      [formula(["RB=F", "CL=F", "RB2"], { ...terms, rollsWith: 2, nextMonthOf3: 1 })]).series;
    expect(week!.points.at(-1)).toMatchObject({ value: expect.closeTo(42 * 2.25 - 72, 9), legs: [{ contract: "RBF27" }, { contract: "CLF27" }] });
    const [freeWeek] = resolveStudies([weekly(rb, 5), weekly(cl, 5)], [formula(["RB=F", "CL=F"], terms)]).series;
    expect(formulaContractNote(freeWeek!)).toBe("legs in different months on 1 bar, the latest 2026-01-05.");
  });

  test("the 3-2-1 crack divides the weighted sum by three barrels of crude", () => {
    const result = resolveStudies([RB, HO, CL], [formula(["RB=F", "HO=F", "CL=F"], {
      weight1: 84, perBarrel1: 1, weight2: 42, perBarrel2: 1, weight3: -3, divisor: 3,
    })]);
    expect(result.errors).toEqual([]);
    const crack = result.series[0]!;
    expect(crack.label).toBe("(2×42×RB=F + 42×HO=F - 3×CL=F)/3");
    expect(crack.unit).toBe("USD / barrel");
    expect(crack.points[0]?.value).toBeCloseTo((84 * 2 + 42 * 2.5 - 3 * 70) / 3, 9);
  });

  test("any other multiplier keeps a leg's unit, so gallons and barrels still do not mix", () => {
    const result = resolveStudies([HO, CL], [formula(["HO=F", "CL=F"], { weight1: 84, weight2: -1, divisor: 1 })]);
    expect(result.series).toEqual([]);
    expect(result.errors).toEqual(["Formula: HO=F is USD / gallon and CL=F is USD / barrel: write 42*HO=F to compare per barrel."]);
    // Two per-gallon legs need no conversion.
    expect(resolveStudies([HO, RB], [formula(["HO=F", "RB=F"], { weight1: 1, weight2: -1, divisor: 1 })]).series[0]?.unit)
      .toBe("USD / gallon");
  });

  test("7.45 or 8.45 barrels make a tonne of a per-barrel leg", () => {
    const ho = future("HO=F", "USD / gallon", { 1: 2.5123, 2: 2.6031 });
    const result = resolveStudies([ho, BZ], [formula(["HO=F", "BZ=F"], {
      weight1: 7.45 * 42, perBarrel1: 1, perTonne1: 7.45, weight2: -7.45, perTonne2: 7.45, divisor: 1,
    })]);
    expect(result.errors).toEqual([]);
    expect(result.series[0]).toMatchObject({
      label: "7.45×42×HO=F - 7.45×BZ=F", unit: "USD / tonne", statedUnit: "USD / tonne", unitGroup: "price:USD",
    });
    expect(result.series[0]!.points[0]!.value).toBeCloseTo(7.45 * (42 * 2.5123 - 75), 9);
    // On a per-gallon leg, without the 42, 7.45 is a count: gallons do not become tonnes.
    expect(resolveStudies([HO, BZ], [formula(["HO=F", "BZ=F"], { weight1: 7.45, perTonne1: 7.45, weight2: -7.45, perTonne2: 7.45 })]).errors)
      .toEqual(["Formula: HO=F is USD / gallon and BZ=F is USD / tonne: a formula needs every leg in one unit."]);
  });

  test("over an FX rate, quoted per unit of its base, dollars are euros: a crack and a ratio read EUR / barrel", () => {
    const eurusd = { ...future("EURUSD=X", "USD / EUR", { 1: 1.1, 2: 1.125, 3: 1.12 }), statedUnit: undefined, priceAssetCategory: "CURRENCY",
      listing: { symbol: "EURUSD=X", exchange: "CCY" } };
    const crack = resolveStudies([HO, BZ, eurusd], [formula(["HO=F", "BZ=F", "EURUSD=X"], {
      weight1: 42, perBarrel1: 1, weight2: -1, power3: -1, divisor: 1,
    })]);
    expect(crack.errors).toEqual([]);
    expect(crack.series[0]).toMatchObject({
      label: "(42×HO=F - BZ=F)/EURUSD=X", unit: "EUR / barrel", statedUnit: "EUR / barrel", unitGroup: "price:EUR",
    });
    expect(crack.series[0]!.points.map(({ value }) => value))
      .toEqual([(42 * 2.5 - 75) / 1.1, (42 * 2.6 - 76) / 1.125, (42 * 2.4 - 77) / 1.12].map((value) => expect.closeTo(value, 9)));
    // Times the rate, a euro price is in dollars; a formula of nothing but rates has nothing to add up.
    const ttf = future("TTF=F", "EUR / MWh", { 1: 30, 2: 31, 3: 32 }, "EUR");
    expect(resolveStudies([ttf, eurusd], [formula(["TTF=F", "EURUSD=X"], { weight1: 1, power2: 1 })]).series[0])
      .toMatchObject({ label: "(TTF=F)×EURUSD=X", unit: "USD / MWh", unitGroup: "price:USD" });
    expect(resolveStudies([eurusd], [formula(["EURUSD=X"], { power1: -1 })]).errors)
      .toEqual(["Formula: The formula has no series to add up, only series it divides by; write the formula again."]);

    const ratio = resolveStudies([BZ, eurusd], [{ ...formula(["BZ=F", "EURUSD=X"], {}), id: "ratio", kind: "ratio" }]);
    expect(ratio.warnings).toEqual([]);
    expect(ratio.series[0]).toMatchObject({ unit: "EUR / barrel", statedUnit: "EUR / barrel", unitGroup: "price:EUR" });
    // A ratio of two prices in one unit is a plain multiple, with no legs' decimals.
    const multiple = resolveStudies([CL, BZ], [{ ...formula(["CL=F", "BZ=F"], {}), id: "ratio", kind: "ratio" }]).series[0]!;
    expect([multiple.unit, multiple.unitGroup, multiple.valueDecimals]).toEqual(["x", "ratio", undefined]);
  });

  test("an FX rate the wrong way up names the way that converts; a missing or zero rate leaves no value", () => {
    const usdjpy = { ...future("USDJPY=X", "JPY / USD", { 1: 150, 2: 151, 3: 152 }, "JPY"), statedUnit: undefined, priceAssetCategory: "CURRENCY" };
    const crack = formula(["HO=F", "BZ=F", "USDJPY=X"], { weight1: 42, perBarrel1: 1, weight2: -1, power3: -1 });
    expect(resolveStudies([HO, BZ, usdjpy], [crack]).errors).toEqual([
      "Formula: Dividing by USDJPY=X (JPY / USD) leaves USD·USD / barrel·JPY; multiply by USDJPY=X instead to get JPY / barrel.",
    ]);
    expect(resolveStudies([HO, BZ, usdjpy], [{ ...crack, parameters: { ...crack.parameters, power3: 1 } }]).series[0])
      .toMatchObject({ label: "(42×HO=F - BZ=F)×USDJPY=X", unit: "JPY / barrel", unitGroup: "price:JPY" });
    // A ratio cannot multiply: it names the formula that does.
    expect(resolveStudies([BZ, usdjpy], [{ ...formula(["BZ=F", "USDJPY=X"], {}), id: "ratio", kind: "ratio" }]).warnings).toEqual([
      "Ratio: Dividing by USDJPY=X (JPY / USD) leaves USD·USD / barrel·JPY; write (BZ=F)*USDJPY=X instead to get JPY / barrel.",
    ]);
    // A rate with neither side in dollars converts no dollar price.
    const eurjpy = { ...usdjpy, id: "EURJPY=X", unit: "JPY / EUR", listing: { symbol: "EURJPY=X", exchange: "CCY" } };
    expect(resolveStudies([BZ, eurjpy], [formula(["BZ=F", "EURJPY=X"], { weight1: 1, power2: -1 })]).errors).toEqual([
      "Formula: Dividing by EURJPY=X (JPY / EUR) leaves USD·EUR / barrel·JPY; USD / barrel converts only with a rate that has USD on one side.",
    ]);

    // No rate on the 2nd: never forward-fill the 1st onto the 2nd. None before the 2nd: no value on the 1st. A rate of 0: a gap, not Infinity.
    const quoted = (days: Record<number, number>) => ({ ...future("EURUSD=X", "USD / EUR", days), statedUnit: undefined, priceAssetCategory: "CURRENCY" });
    const overEur = (rate: ResolvedSeries) => resolveStudies([BZ, rate], [formula(["BZ=F", "EURUSD=X"], { weight1: 1, power2: -1 })]).series[0]!
      .points.map(({ date, value }) => [date.getUTCDate(), value]);
    expect(overEur(quoted({ 1: 1.25, 3: 1.1 }))).toEqual([[1, 60], [3, 70]].map(([day, value]) => [day, expect.closeTo(value!, 9)]));
    expect(overEur(quoted({ 2: 1.25, 3: 1.1 })).map(([day]) => day)).toEqual([2, 3]);
    expect(overEur(quoted({ 1: 1.25, 2: 0, 3: 1.1 }))).toEqual([[1, 60], [2, null], [3, 70]].map(([day, value]) => [day, value === null ? null : expect.closeTo(value!, 9)]));
  });

  test("a formula takes a colour no series on the chart has", () => {
    // The chart's first three series: blue, green, yellow. A formula's own colour is that yellow.
    const legs = [HO, BZ, { ...future("EURUSD=X", "USD / EUR", { 1: 1.1 }), statedUnit: undefined }]
      .map((series, index) => ({ ...series, color: ["#4dabf7", "#63e6be", "#f6c85f"][index]! }));
    const colors = resolveStudies(legs, [
      formula(["HO=F", "BZ=F", "EURUSD=X"], { weight1: 42, perBarrel1: 1, weight2: -1, power3: -1 }),
      { ...formula(["BZ=F", "EURUSD=X"], {}), id: "ratio", kind: "ratio" },
    ]).series.map(({ color }) => color);
    expect(colors).toEqual(["#b197fc", "#ffa94d"]);
  });

  test("a value worked out from prices prints at its legs' decimals, no more than its own size needs", () => {
    const ho = future("HO=F", "USD / gallon", { 1: 2.5123, 2: 2.6031 });
    const rb = future("RB=F", "USD / gallon", { 1: 2.0011, 2: 2.1046 });
    const decimals = (study: ChartStudySpec, ...inputs: ResolvedSeries[]) => resolveStudies(inputs, [study]).series[0]?.valueDecimals;
    // 42 × 2.6031 - 76 is 33.33: from 10 a crack reads to the cent, whatever its legs' ticks.
    expect(decimals(formula(["HO=F", "BZ=F"], { weight1: 42, perBarrel1: 1, weight2: -1 }), ho, BZ)).toBe(2);
    // 2.6031 - 2.1046 is 0.4985: a small spread keeps its legs' four.
    expect(decimals(formula(["HO=F", "RB=F"], { weight1: 1, weight2: -1 }), ho, rb)).toBe(4);
    // Legs that tick in cents give a small result no more than theirs.
    expect(decimals(formula(["CL=F", "BZ=F"], { weight1: 1, weight2: -1 }), CL, BZ)).toBe(2);
  });

  test("a spread names both legs' units and the fix, whichever side the gallons are on", () => {
    expect(resolveStudies([HO, BZ], [{ ...formula(["HO=F", "BZ=F"], {}), id: "spread", kind: "spread" }]).errors)
      .toEqual(["Spread: HO=F is USD / gallon and BZ=F is USD / barrel: write 42*HO=F to compare per barrel."]);
    expect(resolveStudies([BZ, HO], [{ ...formula(["BZ=F", "HO=F"], {}), id: "spread", kind: "spread" }]).errors)
      .toEqual(["Spread: BZ=F is USD / barrel and HO=F is USD / gallon: write 42*HO=F to compare per barrel."]);
    // Two barrels, spaced or not, subtract.
    const brent = { ...BZ, unit: "USD/barrel", statedUnit: undefined };
    const spread = resolveStudies([CL, brent], [{ ...formula(["CL=F", "BZ=F"], {}), id: "spread", kind: "spread" }]);
    expect(spread.errors).toEqual([]);
    expect(spread.series[0]).toMatchObject({ unit: "USD / barrel", statedUnit: "USD / barrel" });
  });

  test("100 times a percent is basis points: a cash spread less CDX is one formula in bp, and a spread says how to write it", () => {
    const dataset = (expression: string, unit: string, unitGroup: string, days: Record<number, number>): ResolvedSeries => ({
      ...future(expression, unit, days), id: expression, label: `${expression} title`, unitGroup, statedUnit: undefined,
      priceAssetCategory: undefined, listing: undefined, expression, dataShape: "scalar", observationKind: "dataset",
    });
    const treasury = dataset("FRED:DGS5", "%", "percent", { 1: 4.1, 2: 4.2 });
    const cdx = dataset("CAP:cdx:ig", "bp", "series:bp", { 1: 60, 2: 61 });
    const basis = resolveStudies([treasury, cdx], [formula(["FRED:DGS5", "CAP:cdx:ig"], { weight1: 100, percentBp1: 1, weight2: -1, divisor: 1 })]);
    expect(basis.errors).toEqual([]);
    expect(basis.series[0]).toMatchObject({ label: "100×FRED:DGS5 - CAP:cdx:ig", unit: "bp", unitGroup: "series:bp" });
    expect(basis.series[0]!.points.map(({ value }) => value)).toEqual([350, 359]);
    // 0.01 times basis points is a percent.
    expect(resolveStudies([treasury, cdx], [formula(["FRED:DGS5", "CAP:cdx:ig"], { weight1: 1, weight2: -0.01, percentBp2: -1, divisor: 1 })])
      .series[0]).toMatchObject({ unit: "%", unitGroup: "percent" });
    // Unconverted, either side names the conversion, by the series as it is written.
    expect(resolveStudies([cdx, treasury], [{ ...formula(["CAP:cdx:ig", "FRED:DGS5"], {}), id: "spread", kind: "spread" }]).errors)
      .toEqual(["Spread: CAP:cdx:ig is in bp and FRED:DGS5 is in %: write 100*FRED:DGS5 to compare in bp."]);
    // A spread of two published series is named as written, not by their titles, which a short legend cuts alike.
    const oas = dataset("FRED:BAMLC0A0CM", "bp", "series:bp", { 1: 93, 2: 94 });
    expect(resolveStudies([oas, cdx], [{ ...formula(["FRED:BAMLC0A0CM", "CAP:cdx:ig"], {}), id: "spread", kind: "spread" }]).series[0])
      .toMatchObject({ label: "FRED:BAMLC0A0CM - CAP:cdx:ig", unit: "bp" });
    // A 100 times the whole formula lands on both legs: the bp leg cannot convert beside the % one, so it is refused,
    // never 100 times its basis points charted as basis points ((FRED:DGS5 - CAP:cdx:ig)*100 read -5679 bp).
    const whole = resolveStudies([treasury, cdx], [formula(["FRED:DGS5", "CAP:cdx:ig"], { weight1: 100, percentBp1: 1, weight2: -100, percentBp2: 1, divisor: 1 })]);
    expect(whole.series).toEqual([]);
    expect(whole.errors).toEqual(["Formula: FRED:DGS5 is in % and CAP:cdx:ig is in bp: write 100*FRED:DGS5 to compare in bp."]);
    // Both legs in %: both convert.
    const tens = dataset("FRED:DGS10", "%", "percent", { 1: 4.5, 2: 4.6 });
    expect(resolveStudies([tens, treasury], [formula(["FRED:DGS10", "FRED:DGS5"], { weight1: 100, percentBp1: 1, weight2: -100, percentBp2: 1, divisor: 1 })])
      .series[0]).toMatchObject({ unit: "bp", points: [expect.objectContaining({ value: 40 }), expect.objectContaining({ value: 40 })] });
    // A percent over basis points cancels to a plain number: 4.1% over 60bp is 410bp over 60bp.
    const ratio = resolveStudies([treasury, cdx], [{ ...formula(["FRED:DGS5", "CAP:cdx:ig"], {}), id: "ratio", kind: "ratio" }]).series[0]!;
    expect(ratio).toMatchObject({ unit: "x", unitGroup: "ratio" });
    expect(ratio.points.map(({ value }) => value)).toEqual([6.83333333333, 6.88524590164]);
    const over = resolveStudies([treasury, cdx], [formula(["FRED:DGS5", "CAP:cdx:ig"], { weight1: 1, power2: -1, divisor: 1 })]).series[0]!;
    expect(over).toMatchObject({ unit: "x", unitGroup: "ratio" });
    expect(over.points.map(({ value }) => value)).toEqual([6.83333333333, 6.88524590164]);
    // Another multiplier keeps the percent.
    expect(resolveStudies([treasury, cdx], [formula(["FRED:DGS5", "CAP:cdx:ig"], { weight1: 10, weight2: -1, divisor: 1 })]).errors)
      .toEqual(["Formula: FRED:DGS5 is in % and CAP:cdx:ig is in bp: write 100*FRED:DGS5 to compare in bp."]);

    // A stale leg (FRED ending on day 7 while CDX has day 8) is never carried onto day 8,
    // even when the FRED series uses step-after display styling as buildSeriesSpec assigns.
    const oasStale: ResolvedSeries = {
      ...dataset("FRED:BAMLC0A0CM", "bp", "series:bp", { 4: 95, 7: 96 }),
      style: "step",
      interpolation: "step-after",
      timestampMode: "period-end",
      nativeFrequency: "auto",
    };
    const cdxFresh = dataset("CAP:cdx:ig", "bp", "series:bp", { 4: 59.25, 7: 60.59, 8: 59.48 });
    const cashVsCdx = resolveStudies([oasStale, cdxFresh], [{ ...formula(["FRED:BAMLC0A0CM", "CAP:cdx:ig"], {}), id: "spread", kind: "spread" }]).series[0]!;
    expect(cashVsCdx.points.map(({ date, value }) => [date.getUTCDate(), value])).toEqual([
      [4, expect.closeTo(35.75, 9)],
      [7, expect.closeTo(35.41, 9)],
    ]);
    const formulaCashVsCdx = resolveStudies(
      [oasStale, cdxFresh],
      [formula(["FRED:BAMLC0A0CM", "CAP:cdx:ig"], { weight1: 1, weight2: -1, divisor: 1 })],
    ).series[0]!;
    expect(formulaCashVsCdx.points.map(({ date, value }) => [date.getUTCDate(), value])).toEqual([
      [4, expect.closeTo(35.75, 9)],
      [7, expect.closeTo(35.41, 9)],
    ]);
    const ratioCashVsCdx = resolveStudies([oasStale, cdxFresh], [{ ...formula(["FRED:BAMLC0A0CM", "CAP:cdx:ig"], {}), id: "ratio", kind: "ratio" }]).series[0]!;
    expect(ratioCashVsCdx.points.map(({ date }) => date.getUTCDate())).toEqual([4, 7]);
  });

  test("a mismatch names each leg's unit: another currency, cents, or a price with no quantity", () => {
    const ttf = future("TTF=F", "EUR / MWh", { 1: 30 }, "EUR");
    const corn = future("ZC=F", "US cents / bushel", { 1: 450 }, "USX");
    const bare = { ...future("XX=F", "USD", { 1: 5 }), statedUnit: undefined };
    const error = (left: ResolvedSeries, right: ResolvedSeries) => resolveStudies([left, right], [
      formula([left.id, right.id], { weight1: 1, weight2: -1, divisor: 1 }),
    ]).errors;
    expect(error(ttf, CL)).toEqual(["Formula: TTF=F is EUR / MWh and CL=F is USD / barrel: a formula does not convert currencies."]);
    expect(error(corn, CL)).toEqual(["Formula: ZC=F is US cents / bushel and CL=F is USD / barrel: a formula does not convert currencies."]);
    expect(error(bare, CL)).toEqual(["Formula: XX=F is in USD per an unknown quantity and CL=F is USD / barrel: a formula needs every leg in one known unit."]);
  });

  test("a saved formula with a multiplier or divisor no formula was written with is an error, not a silent 1", () => {
    const error = (parameters: Record<string, number>) => resolveStudies([HO, CL], [formula(["HO=F", "CL=F"], parameters)]);
    // A value that is not a number is dropped when a spec loads, so it arrives missing.
    expect(error({ weight1: 42, perBarrel1: 1, divisor: 1 })).toMatchObject({
      series: [], errors: ["Formula: The multiplier of CL=F is missing or not a number; write the formula again."],
    });
    expect(error({ weight1: Number.NaN, weight2: -1 }).errors).toEqual(["Formula: The multiplier of HO=F is missing or not a number; write the formula again."]);
    expect(error({ weight1: 0, weight2: -1 }).errors).toEqual(["Formula: HO=F has a multiplier of 0, which removes it; leave it out of the formula instead."]);
    expect(error({ weight1: 42, perBarrel1: 1, weight2: -1, divisor: 0 }).errors).toEqual(["Formula: A formula cannot be divided by 0."]);
    expect(error({ weight1: 42, perBarrel1: 1, weight2: -1, divisor: Number.POSITIVE_INFINITY }).errors)
      .toEqual(["Formula: The formula's divisor is not a number; write the formula again."]);
    // No divisor is a divisor of 1.
    expect(error({ weight1: 42, perBarrel1: 1, weight2: -1 }).series[0]?.points[0]?.value).toBeCloseTo(42 * 2.5 - 70, 9);
  });

  test("a rebased or log chart of a future no longer states its contract unit", () => {
    expect(applyResolvedSeriesTransform(HO, "percent").statedUnit).toBeUndefined();
    expect(applyResolvedSeriesTransform(HO, "raw").statedUnit).toBe("USD / gallon");
    // A moving average is still in gallons; RSI is not.
    const studies = resolveStudies([HO], [
      { id: "sma", kind: "sma", inputSeriesIds: ["HO=F"], parameters: { period: 2 }, panelId: "main", axis: "auto" },
      { id: "rsi", kind: "rsi", inputSeriesIds: ["HO=F"], parameters: { period: 2 }, panelId: "rsi", axis: "auto" },
    ]);
    expect(studies.series.find(({ id }) => id === "sma")?.statedUnit).toBe("USD / gallon");
    expect(studies.series.find(({ id }) => id === "rsi")?.statedUnit).toBeUndefined();
  });

  test("a formula takes one series or more, up to a chart's limit", () => {
    const spec = (inputs: string[]) => ({
      version: CHART_SPEC_VERSION,
      viewport: { range: "1Y", resolution: "auto" },
      panels: [{ id: "main" }, { id: "formula" }],
      series: inputs.map((id) => ({ id, source: { kind: "security", instrument: { symbol: id }, fieldId: "market.close" },
        style: "line", transform: "raw", axis: "auto", panelId: "main", interpolation: "none" })),
      studies: [formula(inputs, { weight1: 42, divisor: 1 })],
    });
    expect(validateChartSpec(spec(["HO=F", "RB=F", "CL=F"])).errors).toEqual([]);
    expect(validateChartSpec({ ...spec(["HO=F"]), studies: [formula([], {})] }).errors)
      .toEqual([expect.objectContaining({ code: "wrong-input-count", message: "formula requires 1 to 20 input series." })]);
  });
});

describe("futures price units", () => {
  test("a contract's unit is the price's only when it names the quote's currency", () => {
    expect(contractPriceUnit("USD / gallon", "USD")).toBe("USD / gallon");
    expect(contractPriceUnit("US cents / bushel", "USX")).toBe("US cents / bushel");
    expect(contractPriceUnit("US cents / bushel", "USD")).toBeNull();
    expect(contractPriceUnit("% of par", "USD")).toBeNull();
    expect(contractPriceUnit("index points", "USD")).toBeNull();
    expect(contractPriceUnit("USD / gallon", undefined)).toBeNull();
  });

  test("a per-gallon unit becomes per barrel, and a per-barrel one per tonne, in the same wording", () => {
    expect(perTonneUnit("USD / barrel")).toBe("USD / tonne");
    expect(perTonneUnit("USD/bbl")).toBe("USD/tonne");
    expect(perTonneUnit("USD / gallon")).toBe("USD / gallon");
    expect(perBarrelUnit("USD / gallon")).toBe("USD / barrel");
    expect(perBarrelUnit("USD/gallon")).toBe("USD/barrel");
    expect(perBarrelUnit("US cents / gallon")).toBe("US cents / barrel");
    expect(perBarrelUnit("USD / barrel")).toBe("USD / barrel");
    expect(perBarrelUnit("USD / MMBtu")).toBe("USD / MMBtu");
  });
});
