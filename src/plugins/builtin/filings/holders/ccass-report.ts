import { HK_CCASS_BUCKET_SHORT, type HkCcassStockPayload } from "../../../../api-client/hk-ccass";
import type { HeadlessPaneColumn, HeadlessPaneFreshness } from "../../../../types/plugin";
import { formatDay } from "../../../../utils/day-format";
import { MISSING_VALUE, formatCompact, formatNumber } from "../../../../utils/format";

const figure = (value: unknown): number | null => typeof value === "number" && Number.isFinite(value) ? value : null;

function percentText(value: unknown): string {
  const number = figure(value);
  return number == null ? MISSING_VALUE : `${formatNumber(number, 2)}%`;
}

function signedPercentText(value: unknown): string {
  const number = figure(value);
  if (number == null) return MISSING_VALUE;
  return number === 0 ? "0.00%" : `${number > 0 ? "+" : ""}${formatNumber(number, 2)}%`;
}

function signedSharesText(value: unknown): string {
  const number = figure(value);
  if (number == null) return MISSING_VALUE;
  return number === 0 ? "0" : `${number > 0 ? "+" : "-"}${formatCompact(Math.abs(number), { fixedDecimals: true })}`;
}

/** The CCASS tab's columns, in its order: who holds the shares in custody, how many, and the day's change. */
const CCASS_REPORT_COLUMNS: HeadlessPaneColumn[] = [
  { key: "id", header: "ID" },
  { key: "participant", header: "Participant" },
  { key: "group", header: "Group" },
  { key: "shares", header: "Shares", align: "right", format: (value) => figure(value) == null ? MISSING_VALUE : formatCompact(figure(value)!, { fixedDecimals: true }) },
  { key: "held", header: "Held %", align: "right", format: percentText },
  { key: "change", header: "Chg", align: "right", format: signedSharesText },
  { key: "changePercent", header: "Chg %", align: "right", format: signedPercentText },
  { key: "changed", header: "Changed", format: (value) => formatDay(value) },
];

const CCASS_FRESHNESS: HeadlessPaneFreshness = { source: "HKEX CCASS", status: "not-a-feed", basis: "daily custody holdings", oldest: null };

/**
 * A Hong Kong line's CCASS custody as `fn HDS` reports it, the rows its CCASS
 * tab lists: each participant's shares in Hong Kong's clearing system,
 * largest first. `lead` opens the notices, for a report given in place of the
 * 13F holders asked for.
 */
export function ccassCustodyReport(symbol: string, payload: HkCcassStockPayload, limit: number, lead?: string) {
  const rows = [...payload.holdings]
    .sort((left, right) => right.shares - left.shares)
    .slice(0, limit)
    .map((row) => ({
      id: row.ccassId ?? row.partId,
      participant: row.name,
      group: HK_CCASS_BUCKET_SHORT[row.bucket] ?? row.bucket,
      shares: row.shares,
      held: row.pct,
      change: row.deltaShares,
      changePercent: row.deltaPct,
      changed: row.lastChanged,
    }));
  const inCcass = payload.ccassPct == null ? null : `${formatNumber(payload.ccassPct, 2)}% of issued shares in CCASS`;
  return {
    columns: CCASS_REPORT_COLUMNS,
    rows,
    freshness: { ...CCASS_FRESHNESS, asOf: payload.asOfDate },
    metadata: {
      symbol,
      code: payload.code,
      name: payload.stockName || null,
      asOf: payload.asOfDate,
      returned: rows.length,
      total: payload.totalHoldings,
      notices: [
        ...lead ? [lead] : [],
        [payload.stockName || symbol, `CCASS custody ${formatDay(payload.asOfDate)}`, inCcass].filter(Boolean).join(" · "),
      ],
    },
    ...rows.length ? {} : { empty: `No CCASS participant holds ${symbol} on ${formatDay(payload.asOfDate)}.` },
  };
}
