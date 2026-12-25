import { studyAvailability } from "./availability";
import { MISSING_VALUE } from "../../../../utils/format";
import type { GpuEvent, GpuObservation } from "../../../../api-client/gpu";
import type { HeadlessPaneDefinition, HeadlessPaneRow } from "../../../../types/plugin";
import { formatReaderTime, parseReportTime } from "../../../../utils/utc-time";
import { fetchGpuBoard, fetchGpuEvents, fetchGpuHistory, fetchGpuIndex, fetchGpuModelPreviews, gpuPreviewModels, loadGpuEquityHistory } from "./client";
import {
  GPU_TABS, gpuBasisLabel, gpuBoardSections, gpuChange, gpuChangesLocked, gpuEquityGap, gpuEquityModels, gpuEquityRows, gpuEventDate, gpuFamilies, gpuFamily, gpuIndexPrice,
  gpuLabel, gpuNoMatch, gpuPrice, gpuProvenanceLabel, gpuRows, gpuSettleRows, gpuSource, gpuTab, gpuVariant, GPU_SETTLE_SECTION, isGpuDailyStamp,
} from "./model";
import { gpuIndexLine, gpuIndexRows } from "./price-index";
import { gpuTermLong, gpuTermSheet, gpuTermShort, gpuTermText } from "./terms";
import { quoteFreshnessFields } from "../../shared/report-freshness";
import { countOf, freePreviewNote } from "../../shared/free-preview";
import { numCell } from "../../shared/headless-columns";
import { argumentText, enumOption } from "../../shared/headless-options";
import { getRegularSessionDisplay } from "../../../../market-data/market/status";
import { logFailure } from "../../../../utils/log-failure";

const observationRow = (row: GpuObservation) => ({ gpu: gpuLabel(row), source: gpuSource(row), basis: gpuBasisLabel(row.basis), term: gpuTermText(row) || null,
  price: row.pricePerGpuHr, availability: row.availability, observedAt: row.observedAt, effectiveAt: row.effectiveAt, provenance: row.provenance ?? "live", provenanceLabel: gpuProvenanceLabel(row, true),
  sourceUrl: row.sourceUrl ?? null, evidenceUrl: row.evidenceUrl ?? null });
const percent = (value: unknown) => gpuChange(typeof value === "number" ? value : null);
/** Prices to the cent and times to the minute, as the pane draws them; exports keep the full value. */
const price = numCell(gpuPrice);
/** Published daily observations (reference/archive/official-history) and date-only values print as calendar days; live observations keep their clock time. */
const minute = (value: unknown, row?: HeadlessPaneRow) => {
  if (typeof value !== "string") return MISSING_VALUE;
  const provenance = typeof row?.provenance === "string" ? row.provenance as GpuObservation["provenance"] : undefined;
  const time = parseReportTime(value);
  return time && isGpuDailyStamp(value, provenance) ? formatReaderTime({ ...time, dateOnly: true }) : formatReaderTime(value);
};
/** A move the free preview leaves to Pro says so, instead of reading as missing. */
const change = (value: unknown, row: HeadlessPaneRow) => row.changesLocked === true ? "Pro" : percent(value);
/** The basis in one word, a commitment with its length; exports keep the full basis and the term apart. */
const basisText = (value: unknown, row: HeadlessPaneRow) => {
  const basis = String(value ?? "").replace("Provider-declared spot", "Spot").replace("List price", "List");
  return typeof row.term === "string" ? `${basis}, ${row.term}` : basis;
};
const columns = [
  { key: "gpu", header: "GPU" }, { key: "source", header: "Source" }, { key: "basis", header: "Basis", format: basisText },
  { key: "price", header: "$/GPU-hr", align: "right" as const, format: price },
  { key: "change1d", header: "1D", align: "right" as const, format: change }, { key: "change7d", header: "7D", align: "right" as const, format: change },
  { key: "change30d", header: "30D", align: "right" as const, format: change, omitWhenEmpty: true }, { key: "availability", header: "Avail" },
  { key: "observedAt", header: "As of", format: minute },
];
const recordColumn = { key: "provenance", header: "Record", format: (value: unknown) => gpuProvenanceLabel({ provenance: value as GpuObservation["provenance"] }) };

const settleColumns = [
  // A status and settle time every GPU shares are no columns: the source line dates the settle.
  { key: "gpu", header: "GPU" }, { key: "status", header: "Settle", omitWhenSame: true },
  { key: "price", header: "$/GPU-hr", align: "right" as const, format: price },
  { key: "change1d", header: "1D", align: "right" as const, format: percent }, { key: "change7d", header: "7D", align: "right" as const, format: percent },
  { key: "change30d", header: "30D", align: "right" as const, format: percent, omitWhenEmpty: true },
  { key: "settleAt", header: "Settled", format: minute, omitWhenSame: true },
];

/** Moves are like for like: each provider is compared only with its own earlier prices. */
const indexColumns = [
  { key: "gpu", header: "GPU" }, { key: "onDemand", header: "$/GPU-hr", align: "right" as const, format: price },
  { key: "level", header: "Level", align: "right" as const, format: numCell((value) => value.toFixed(1)) },
  { key: "change1d", header: "1D", align: "right" as const, format: percent }, { key: "change7d", header: "7D", align: "right" as const, format: percent },
  { key: "change30d", header: "30D", align: "right" as const, format: percent }, { key: "change1y", header: "1Y", align: "right" as const, format: percent },
  { key: "spot", header: "Spot", align: "right" as const, format: price }, { key: "spotGap", header: "Spot off", align: "right" as const, format: percent },
  { key: "yearGap", header: "1Y off", align: "right" as const, format: percent, omitWhenEmpty: true },
  { key: "providers", header: "Quotes", align: "right" as const }, { key: "historyStart", header: "Since" },
];

export const gpuHeadless: HeadlessPaneDefinition<"bundle"> = {
  // Observed rental prices; the Equities tab's quotes keep their market line.
  shape: "bundle", freshness: { dataset: true }, argument: { kind: "free-text", optional: true, placeholder: "GPU", description: "GPU model, such as H100, h-100 or B200." },
  options: [enumOption("tab", GPU_TABS, { description: "Index (what every GPU rents for, and one GPU's daily history), board, commitment terms, history, hourly availability study, changes or equities. Without it: the index, or the board of the GPU you name." }),
    enumOption("changes", ["price", "availability", "membership", "all"], { defaultValue: "price", description: "Which changes the changes tab lists." })],
  discovery: { aliases: ["GPU"], dataRequirements: ["GPU rental price observations"],
    limitations: ["The Gloom GPU index is a daily average across providers, on demand and on spot; its moves and its like-for-like price compare each provider only with its own earlier prices. Days before December 2026 were built afterwards from stored and archived price lists.",
      "List prices, provider-declared spot and asks are distinct bases.",
      "Hyperscaler and Neocloud rows are list indexes: the median of the providers' list prices linked over time, so a provider joining or leaving causes no jump; sample.rawMedian is the raw median of today's providers and can differ slightly.",
      "1D/7D/30D need sufficient observation history; unavailable changes remain null.",
      "The Gloom daily settle is Gloom's official price per GPU and form factor, set at 20:00 UTC and never revised; a day with too few prices has no settle.",
      "Free: the index with its last 30 days, and three board rows, or the latest rows of the GPU asked for; Pro unlocks every provider, the moves, the commitment terms and all history."] },
  describe: "GPU rental prices in USD per GPU-hour",
  async load(args, ctx) {
    const argument = argumentText(args.argument);
    const board = await fetchGpuBoard(ctx.apiClient);
    const families = gpuFamilies(board.rows);
    const model = argument.trim() ? gpuFamily(argument, families) : "";
    if (model === null) throw new Error(gpuNoMatch(argument, families));
    const tab = args.options.tab == null ? model ? "board" : "index" : gpuTab(args.options.tab);
    const metadata = { asOf: board.asOf, stale: board.stale, complete: board.status === "available" && !board.access?.locked, unit: "USD/GPU-hour", access: board.access,
      methodology: "https://gloom.sh/docs/gpu-rental-prices" };
    // Prices observed on providers' pages, not a feed; each board row says whether its source has gone quiet.
    const freshness = { source: "GPU cloud providers", status: "not-a-feed" as const, basis: "observed prices" };
    if (tab === "index") {
      const index = await fetchGpuIndex(model ? { gpuModel: model, limit: 20_000 } : {}, ctx.apiClient);
      const rows = gpuIndexRows(index.latest, board.rows).map((row) => ({ gpu: [row.name, ...gpuVariant(row)].join(" "), date: row.lead.date,
        onDemand: row.onDemand && gpuIndexPrice(row.onDemand), level: row.lead.level, change1d: row.lead.change1d, change7d: row.lead.change7d, change30d: row.lead.change30d,
        change90d: row.lead.change90d, change1y: row.lead.change1y, spot: row.spot && gpuIndexPrice(row.spot), spotLevel: row.spot?.level ?? null, spotGap: row.spotGap,
        yearGap: row.yearGap, low: row.lead.low, high: row.lead.high, providers: row.lead.providers, historyStart: row.lead.historyStart }));
      const daily = index.latest.flatMap((latest) => {
        const points = index.points.filter((point) => point.seriesId === latest.seriesId).sort((a, b) => a.date.localeCompare(b.date));
        const line = gpuIndexLine(latest, points);
        return points.map((point, i) => ({ date: point.date, series: latest.label, price: point.pricePerGpuHr, likeForLike: line[i]!.value,
          level: point.level, providers: point.providers, reconstructed: point.reconstructed }));
      }).sort((a, b) => b.date.localeCompare(a.date) || a.series.localeCompare(b.series));
      const title = `Gloom GPU index${rows[0] ? `, ${rows[0].date} 20:00 UTC` : ""}`;
      return { sections: [{ title: "Gloom GPU index", textTitle: title, columns: indexColumns, rows, empty: `No ${model ? `${model} ` : ""}index is published yet.` },
        ...(daily.length ? [{ title: "Daily index", columns: [{ key: "date", header: "Date" }, { key: "series", header: "Series" },
          { key: "price", header: "$/GPU-hr", align: "right" as const, format: price }, { key: "likeForLike", header: "Like for like", align: "right" as const, format: price },
          { key: "level", header: "Level", align: "right" as const, format: numCell((value) => value.toFixed(1)) }, { key: "providers", header: "Providers", align: "right" as const },
        ], rows: daily }] : [])],
      freshness: { ...freshness, source: "Gloom GPU index", basis: "daily average" }, complete: !index.access?.locked,
      metadata: { ...metadata, asOf: rows[0]?.date ?? null, access: index.access ?? board.access },
      errors: index.access?.locked && model ? [freePreviewNote({ shows: "the last 30 days of the index", adds: "all of its history" })] : [] };
    }
    if (tab === "terms") {
      const gpu = model || "H100";
      const sheet = board.access?.locked ? null : gpuTermSheet(board.rows, gpu);
      return { sections: [{ title: `${gpu} commitment rates`, columns: [
        { key: "provider", header: "Provider" }, { key: "variant", header: "Variant" }, { key: "onDemand", header: "On demand", align: "right" as const, format: price },
        ...(sheet?.terms ?? []).map((term) => ({ key: term, header: gpuTermShort(term), align: "right" as const, format: price })),
        { key: "deepest", header: "Deepest", align: "right" as const, format: percent },
      ], rows: (sheet?.rows ?? []).map((row) => ({ provider: row.provider, variant: gpuVariant(row).join(" "), onDemand: row.onDemand, ...row.prices, deepest: row.deepest })),
      empty: sheet ? `No commitment rates for ${gpu} on the board.` : "Commitment rates are available with Pro." },
      ...(sheet && Object.keys(sheet.typical).length ? [{ title: "Middle discount against on demand", columns: [{ key: "term", header: "Commitment" },
        { key: "discount", header: "Discount", align: "right" as const, format: percent }],
      rows: sheet.terms.flatMap((term) => sheet.typical[term] === undefined ? [] : [{ term: gpuTermLong(term), discount: sheet.typical[term]! }]) }] : [])],
      freshness, complete: !!sheet && board.status === "available", metadata, errors: board.gaps };
    }
    if (tab === "availability") {
      const history = await fetchGpuHistory({ gpuModel: model || "H100", limit: 10_000 }, ctx.apiClient);
      const groups = new Map<string, GpuObservation[]>();
      const locked = !!(history.access ?? board.access)?.locked;
      for (const p of locked ? [] : history.points) {
        const key = JSON.stringify([p.source, p.skuKey, p.region, p.gpuCount, p.basis]);
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key)!.push(p);
      }
      const rows = [...groups.values()].flatMap(points => {
        const p = points[0]!, study = studyAvailability(points);
        return study.rows.map(row => ({ provider: gpuSource(p), region: p.region, gpu: p.gpuModel, count: p.gpuCount,
          basis: p.basis, first: study.first, last: study.last, ...row }));
      });
      return { sections: [{ title: "Hourly availability and walk-forward scores", columns: [
        { key: "provider", header: "Provider" }, { key: "region", header: "Region" }, { key: "hour", header: "UTC" },
        { key: "weekdays", header: "Mon-Fri %" }, { key: "weekends", header: "Sat-Sun %" },
        { key: "weekdayChecks", header: "Weekday n" }, { key: "weekendChecks", header: "Weekend n" },
        { key: "trials", header: "Tests" }, { key: "brier", header: "Brier" }, { key: "baseline", header: "Base" },
      ], rows, empty: locked ? "Full availability history is available with Pro." : "No hourly availability flags." }],
        complete: !locked && history.points.length < 10_000, freshness: { ...freshness, oldest: null },
        metadata: { ...metadata, unit: "Availability %, probability squared error", access: history.access ?? board.access,
          method: "Last observation per UTC hour. Compare the prior same-hour weekday or weekend frequency after three checks with the prior overall frequency. Lower Brier score wins." },
        errors: board.gaps };
    }
    if (tab === "history") {
      const history = await fetchGpuHistory({ ...(model ? { gpuModel: model } : {}), limit: 10_000 }, ctx.apiClient);
      const points = [...history.points].sort((a, b) => b.observedAt.localeCompare(a.observedAt));
      return { sections: [{ title: "Dated observations", columns: [...columns.filter((column) => !column.key.startsWith("change")), recordColumn], rows: points.map(observationRow),
        empty: history.access?.locked ? "Full history is available with Pro." : `No ${model || "GPU"} observations yet.` }],
      freshness: { ...freshness, oldest: null }, complete: !history.access?.locked, metadata: { ...metadata, access: history.access ?? board.access }, errors: board.gaps };
    }
    if (tab === "changes") {
      const kind = args.options.changes === "all" ? undefined : (args.options.changes ?? "price") as GpuEvent["kind"];
      const payload = await fetchGpuEvents(model || undefined, ctx.apiClient, kind);
      return { sections: [{ title: kind === "price" ? "Price changes" : kind === "availability" ? "Availability changes" : kind === "membership" ? "Index membership changes" : "Price, availability and membership changes", columns: [
        { key: "date", header: "Date", format: minute }, { key: "gpu", header: "GPU" }, { key: "source", header: "Source" }, { key: "basis", header: "Basis", format: basisText },
        { key: "oldPrice", header: "Old $/GPU-hr", align: "right" as const, format: price }, { key: "newPrice", header: "New $/GPU-hr", align: "right" as const, format: price },
        { key: "changePct", header: "Change", align: "right" as const, format: percent },
        ...(kind ? [] : [{ key: "kind", header: "Event" }]),
        ...(kind === "price" ? [] : [{ key: "oldAvailability", header: "Old availability", omitWhenEmpty: true }, { key: "newAvailability", header: "New availability", omitWhenEmpty: true }]),
        recordColumn,
      ], rows: payload.events.map((event) => ({ date: gpuEventDate(event), observedAt: event.observedAt,
        effectiveAt: event.effectiveAt, origin: event.origin ?? "observed", gpu: gpuLabel(event), source: gpuSource(event), basis: gpuBasisLabel(event.basis),
        oldPrice: event.oldPrice, newPrice: event.newPrice, changePct: event.changePct, kind: event.kind,
        oldMembers: event.oldMembers, newMembers: event.newMembers, provenance: event.provenance ?? "live",
        provenanceLabel: gpuProvenanceLabel(event, true), evidenceUrl: event.evidenceUrl ?? null, sourceUrl: event.sourceUrl ?? null,
        oldAvailability: event.oldAvailability ?? null, newAvailability: event.newAvailability ?? null })),
      empty: payload.access?.locked ? "Full change history is available with Pro." : "No such changes recorded yet." }],
      freshness: { ...freshness, oldest: null }, complete: !payload.access?.locked, metadata: { ...metadata, access: payload.access ?? board.access }, errors: board.gaps };
    }
    const selected = tab === "equities" ? model || "H100" : model;
    const previews = await fetchGpuModelPreviews(gpuPreviewModels(board, tab === "equities" ? gpuEquityModels(selected) : [selected]), ctx.apiClient);
    const rows = [...board.rows, ...previews];
    const previewed = [...new Set(previews.map((row) => row.gpuModel))];
    // What the free view leaves to Pro is the report's Pro line, never a note or an error.
    const locks = previewed.length
      ? [freePreviewNote({ shows: `the latest rows of ${previewed.join(" and ")}, which the free board leaves out`, adds: "every provider and the 1D, 7D and 30D moves" })]
      : board.access?.locked && !model && tab === "board"
        ? [freePreviewNote({ shows: `${countOf(board.rows.length, "board row")}, or the latest rows of a GPU you name (GPU H100)`, adds: "every GPU and provider, with the 1D, 7D and 30D moves" })]
        : [];
    if (tab === "equities") {
      const [index, histories] = await Promise.all([
        fetchGpuIndex({}, ctx.apiClient).catch(logFailure("gpu.headless", "Load GPU index for equities failed", null)),
        loadGpuEquityHistory(ctx.marketData),
      ]);
      const related = gpuEquityRows(rows, selected, !!board.access?.locked, index?.latest);
      const equities = await Promise.all(related.map(async (row) => {
        const quote = await ctx.marketData.getQuote(row.symbol, row.exchange).catch(logFailure("gpu.headless", "Load GPU equity quote failed", null));
        const history = histories.find((entry) => entry.symbol === row.symbol);
        // The regular session's last and move, as the pane's board shows them.
        const headline = getRegularSessionDisplay(quote);
        const gauge = row.gauge;
        return { symbol: row.symbol, role: row.role, price: headline?.price ?? null, change1d: headline?.changePercent ?? null,
          change5d: history?.value ?? null, fiveDayAsOf: history?.asOf ?? null, quoteAsOf: quote?.lastUpdated ? new Date(quote.lastUpdated).toISOString() : null,
          ...quoteFreshnessFields(quote),
          gpu: gauge ? [gauge.gpuModel, ...gpuVariant(gauge)].join(" ") : row.gpuModel, gpuSource: gauge?.source ?? null, gpuPrice: gauge?.price ?? null,
          gpuChange30d: gauge?.change30d ?? null, gpuLocked: row.gap === "pro" || !!gauge?.locked, gpuGap: gpuEquityGap(row) };
      }));
      const locked = (value: unknown, row: HeadlessPaneRow, show: (value: unknown) => string) => value == null && row.gpuLocked === true ? "Pro" : show(value);
      return { sections: [{ title: "Related equities", columns: [
        { key: "symbol", header: "Ticker" }, { key: "role", header: "Related through" }, { key: "price", header: "Last $", align: "right" as const, format: price },
        { key: "change1d", header: "1D", align: "right" as const, format: percent }, { key: "change5d", header: "5D", align: "right" as const, format: percent },
        { key: "gpu", header: "GPU" }, { key: "gpuSource", header: "GPU price from", format: (value: unknown, row: HeadlessPaneRow) => typeof value === "string" ? value : String(row.gpuGap ?? MISSING_VALUE) },
        { key: "gpuPrice", header: "$/GPU-hr", align: "right" as const, format: (value: unknown, row: HeadlessPaneRow) => locked(value, row, price) },
        { key: "gpuChange30d", header: "GPU 30D", align: "right" as const, format: (value: unknown, row: HeadlessPaneRow) => locked(value, row, percent) },
      ], rows: equities }], complete: !board.access?.locked, metadata, errors: [...locks, ...board.gaps, ...histories.flatMap((entry) => entry.error ? [entry.error] : [])],
      unavailableSymbols: equities.filter((row) => row.price == null || row.change5d == null).map((row) => row.symbol) };
    }
    const boardRows = [...gpuBoardSections(rows, model).flatMap((section) => section.rows), ...gpuRows(rows, model, "index")].map((row) => ({ ...observationRow(row), change1d: row.change1d, change7d: row.change7d,
      change30d: row.change30d, stale: row.stale, sample: row.stats ?? null, ...(gpuChangesLocked(row) ? { changesLocked: true } : {}) }));
    const settles = gpuSettleRows(board.settles, model).map(({ settle }) => ({ gpu: gpuLabel(settle), status: settle.status === "settled" ? "settled" : "no settle",
      price: settle.pricePerGpuHr, change1d: settle.change1d, change7d: settle.change7d, change30d: settle.change30d, settleAt: settle.settleAt,
      date: settle.date, ...(settle.kind === "correction" ? { corrected: true } : {}) }));
    // One settle time for every GPU heads the table instead of filling a column.
    const settleTimes = new Set(settles.map((row) => row.settleAt));
    const settleTitle = settles.length > 1 && settleTimes.size === 1 && settles[0]!.settleAt
      ? `${GPU_SETTLE_SECTION}, ${minute(settles[0]!.settleAt)}` : GPU_SETTLE_SECTION;
    return { sections: [...(settles.length ? [{ title: GPU_SETTLE_SECTION, textTitle: settleTitle, columns: settleColumns, rows: settles }] : []),
      { title: "GPU rental prices", columns, rows: boardRows, empty: `No ${model ? `${model} ` : ""}rental prices have been observed yet.` }],
      freshness, complete: !board.access?.locked, metadata, errors: [...locks, ...board.gaps] };
  },
};
