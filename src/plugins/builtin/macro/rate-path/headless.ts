import { formatDay, formatDayTime } from "../../../../utils/day-format";
import { MISSING_VALUE } from "../../../../utils/format";
import type { RateMeeting, RatePathPayload } from "../../../../api-client/rates";
import type { HeadlessPaneColumn, HeadlessPaneDefinition } from "../../../../types/plugin";
import { loadRatePath } from "./client";
import { meetingMoves, moveOddsText, movesPriced, movesText, probabilityText, ratePathMixedDatesNotice, rateText } from "./model";
import { finiteOrNull } from "../../../../utils/guards";

const rate = (value: unknown) => rateText(finiteOrNull(value));
const pctl = (value: unknown) => finiteOrNull(value)?.toFixed(0) ?? MISSING_VALUE;
const bps = (value: unknown) => {
  const bp = finiteOrNull(value);
  return bp == null ? MISSING_VALUE : `${bp > 0 ? "+" : ""}${bp.toFixed(1)}bp`;
};
/** What a text report calls each current policy rate; JSON keeps the keys. */
const POLICY_LABELS: Record<string, string> = {
  effr: "Effective fed funds rate",
  targetLower: "Target range lower",
  targetUpper: "Target range upper",
};
const policyLabel = (value: unknown) => POLICY_LABELS[String(value)] ?? String(value);
const yesNo = (value: unknown) => value === true ? "yes" : value === false ? "no" : MISSING_VALUE;
const timestamp = (value: unknown) => typeof value === "string" ? value.replace("T", " ").slice(0, 16) : MISSING_VALUE;
/** The stamp as the pane writes it, day first; an export keeps `timestamp`. */
const stampText = (value: unknown) => typeof value !== "string" ? MISSING_VALUE : value.includes("T") ? formatDayTime(value) : formatDay(value);
const rateOutcomes = (value: unknown): RateMeeting["probabilities"] => Array.isArray(value) ? value : [];
const exportProbability = new Intl.NumberFormat("en-US", { style: "percent", maximumSignificantDigits: 15 });
const probabilities = (value: unknown) => {
  const outcomes = rateOutcomes(value);
  return outcomes.length === 0 ? MISSING_VALUE
    : outcomes.map(({ targetMidpoint, probability }) => `${targetMidpoint.toFixed(3)}% ${exportProbability.format(probability)}`).join(" / ");
};
const probabilitySummary = (value: unknown) => {
  const outcomes = rateOutcomes(value).toSorted((a, b) => b.probability - a.probability);
  if (outcomes.length === 0) return MISSING_VALUE;
  const shown = outcomes.slice(0, 2).map(({ targetMidpoint, probability }) =>
    `${targetMidpoint.toFixed(3)}% ${probabilityText(probability, 0)}`,
  );
  const remaining = outcomes.length - shown.length;
  return `${shown.join(" / ")}${remaining ? ` (+${remaining} more)` : ""}`;
};

const STALE_COLUMN: HeadlessPaneColumn = { key: "stale", header: "Data stale", stackPriority: 2, format: yesNo };
// A narrow terminal leaves out the sample count, status, percentile and quote time (the closing line has it),
// then moves the month under each row.
const contractColumns: HeadlessPaneColumn[] = [
  { key: "symbol", header: "Symbol", shrink: false }, { key: "month", header: "Month", shrink: false, stackPriority: 1 },
  { key: "price", header: "Price", align: "right", format: (value) => finiteOrNull(value)?.toFixed(3) ?? MISSING_VALUE },
  { key: "impliedRate", header: "Implied rate", align: "right", format: rate },
  { key: "percentile", header: "Pctl 1Y", align: "right", stackPriority: 4, stackRows: 0, format: pctl },
  { key: "samples", header: "Samples", align: "right", stackPriority: 6, stackRows: 0 },
  { key: "asOf", header: "As of UTC", clockHeader: "As of", shrink: false, stackPriority: 3, stackRows: 0, format: timestamp, textFormat: stampText },
  { key: "status", header: "Status", stackPriority: 5, stackRows: 0 }, STALE_COLUMN,
];
/** The text says once which rows are stale, under the tables (`staleNote`), not "no" on every row; JSON keeps the column. */
const textColumns = (columns: HeadlessPaneColumn[]) => columns.filter((column) => column.key !== "stale");

/** "Stale: Effective fed funds rate, ZQX26.CBT.", naming each row whose figure is stale; null when none is. */
function staleNote(data: Pick<RatePathPayload, "current" | "fedFunds" | "sofr">): string | null {
  const stale = [...Object.entries(data.current).filter(([, metric]) => metric.stale).map(([name]) => policyLabel(name)),
    ...[...data.fedFunds, ...data.sofr].filter((contract) => contract.stale && contract.status !== "unavailable").map((contract) => contract.symbol)];
  return stale.length ? `Stale: ${stale.join(", ")}.` : null;
}

/**
 * How far the fed funds and SOFR futures quotes are held back. The rate-path
 * endpoint does not carry a delay. CME Group's delayed market data is at least
 * 10 minutes behind its real-time feed (its information license agreement
 * defines delayed data as published more than 10 minutes after it is
 * disseminated), and the futures-curve endpoint reports `delayMinutes: 10` on
 * every CME contract.
 */
const CME_FUTURES_DELAY_MINUTES = 10;

export const ratePathHeadless: HeadlessPaneDefinition<"bundle"> = {
  discovery: { aliases: ["WIRP", "FFIP"], dataRequirements: ["Gloom Cloud rate-path endpoint"],
    limitations: ["Estimated target odds combine independent meeting moves in 25 bp steps.", "SR3 history from hourly trades.", "Maintained FOMC schedule and SEP snapshot."] },
  shape: "bundle", argument: { kind: "none" }, options: [], describe: "US rate path",
  // Delayed futures quotes; meetings may carry earlier estimate dates so cite the oldest day too.
  freshness: { source: "CME futures", status: "delayed", delayMinutes: CME_FUTURES_DELAY_MINUTES, oldestAnyDay: true, citeOldest: true },
  async load(_args, ctx) {
    const data = await loadRatePath(ctx.refresh, ctx.apiClient);
    const moves = meetingMoves(data.meetings);
    // Count both futures contracts and priced meeting estimates so mixed meeting estimate dates surface in freshness.
    const observations = [
      ...[...data.fedFunds, ...data.sofr].filter((contract) => contract.status !== "unavailable")
        .map(({ asOf, stale }) => ({ asOf, stale })),
      ...data.meetings.filter((meeting) => meeting.impliedRate != null && meeting.asOf)
        .map(({ asOf }) => ({ asOf, stale: false })),
    ];
    const meetingDatesVary = new Set(data.meetings.map((meeting) => meeting.asOf).filter(Boolean)).size > 1;
    const policyColumns: HeadlessPaneColumn[] = [
      { key: "name", header: "Name", minWidth: 18, format: policyLabel }, { key: "value", header: "Value", align: "right", format: rate },
      { key: "asOf", header: "As of", shrink: false }, { key: "percentile", header: "Pctl 1Y", align: "right", stackPriority: 1, format: pctl },
      { key: "samples", header: "Samples", align: "right", stackPriority: 2, stackRows: 0 }, { key: "stale", header: "Data stale", format: yesNo },
    ];
    const stale = staleNote(data);
    const mixed = ratePathMixedDatesNotice(data);
    const notes = [mixed, stale].filter((note): note is string => note !== null);
    return {
      freshness: { observedKey: "asOf", observations },
      sections: [
        { title: "Current policy", columns: policyColumns, textColumns: textColumns(policyColumns),
          rowSourceKey: "publisher", rowAsOfKey: "asOf",
          rows: Object.entries(data.current).map(([name, metric]) => ({
            name, ...metric, publisher: metric.source === "fred" ? "FRED" : metric.source === "nyfed" ? "New York Fed" : "",
          })) },
        // A narrow terminal can move the target odds under each meeting. CSV keeps every target.
        { title: "FOMC meetings", rowAsOfKey: "asOf", columns: [
          { key: "date", header: "Date", shrink: false },
          { key: "moves", header: "Moves", align: "right", format: (value) => movesText(finiteOrNull(value)) },
          { key: "moveOdds", header: "P(move)", align: "right", format: (value) => moveOddsText(finiteOrNull(value)) },
          { key: "impliedRate", header: "Implied rate", align: "right", stackPriority: 3, stackRows: 0, format: rate },
          { key: "targetMidpoint", header: "Target midpoint", align: "right", stackPriority: 6, stackRows: 0, format: (value) => finiteOrNull(value)?.toFixed(3) ?? MISSING_VALUE },
          { key: "changeBps", header: "Change", align: "right", format: bps },
          { key: "percentile", header: "Pctl 1Y", align: "right", stackPriority: 7, stackRows: 0, format: pctl },
          { key: "samples", header: "Samples", align: "right", stackPriority: 8, stackRows: 0 },
          { key: "asOf", header: "As of UTC", clockHeader: "As of", shrink: false, ...(meetingDatesVary ? { stackPriority: 1 } : { stackPriority: 5, stackRows: 0 }), format: timestamp, textFormat: stampText },
          { key: "probabilities", header: "Probabilities", shrink: false, stackPriority: 4, format: probabilities, textFormat: probabilitySummary },
          { key: "method", header: "Method", stackPriority: 9, stackRows: 0 },
          { key: "reason", header: "Reason", underRow: true },
        ], rows: data.meetings.map((meeting) => ({ ...meeting, moves: movesPriced(meeting), moveOdds: moves.get(meeting.date) ?? null })) },
        { title: "Fed funds contracts", rowAsOfKey: "asOf", columns: contractColumns, textColumns: textColumns(contractColumns), rows: data.fedFunds.map((contract) => ({ ...contract })) },
        { title: "SOFR contracts", rowAsOfKey: "asOf", columns: contractColumns, textColumns: textColumns(contractColumns), rows: data.sofr.map((contract) => ({ ...contract })) },
      ],
      ...(notes.length ? { notes } : {}),
      errors: data.gaps,
      metadata: { ...data, probabilityBasis: data.probabilityAssumption, units: "percent", complete: data.status === "available" },
    };
  },
};
