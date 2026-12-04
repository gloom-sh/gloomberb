import type { HeadlessPaneColumn, HeadlessPaneDefinition } from "../../../../types/plugin";
import { fetchBalances } from "./client";
import { BALANCE_FIGURE_KEYS, BALANCE_FLOW_KEYS, balanceDigits, balanceTitle, balanceUnits, formatBalance, formatBalanceMonth, type BalanceCommodity, type BalanceRow } from "./model";
import { COMMODITIES_VIEW_STATE } from "../commodities-energy/view-state";

const number = (value: unknown) => typeof value === "number" ? formatBalance(value) : "—";

const COLUMNS: HeadlessPaneColumn[] = [
  { key: "country", header: "Country" },
  { key: "month", header: "Month", format: (value) => typeof value === "string" ? formatBalanceMonth(value) : "—", description: "The country's latest reported month; the figures on the row are for it." },
  { key: "production", header: "Production", align: "right", format: number },
  { key: "demand", header: "Demand", align: "right", format: number },
  { key: "imports", header: "Imports", align: "right", format: number },
  { key: "exports", header: "Exports", align: "right", format: number },
  { key: "stocks", header: "Stocks", align: "right", format: number, description: "Closing stocks. Thousand barrels for crude; million cubic metres for natural gas." },
  { key: "unit", header: "Unit" },
];

function commodityOf(value: unknown): BalanceCommodity {
  return value === "gas" ? "gas" : "oil";
}

/** Each row is dated by its own month, so the report cites the oldest one beside the newest. */
function reportRow(row: BalanceRow) {
  return { ...row, asOf: row.month ? `${row.month}-01` : null };
}

export const jodiHeadless: HeadlessPaneDefinition<"bundle"> = {
  shape: "bundle",
  argument: { kind: "none" },
  options: [{
    key: "commodity",
    type: "enum",
    values: [{ value: "oil" }, { value: "gas" }],
    defaultValue: "oil",
    description: "Crude oil or natural gas.",
    pluginState: { pluginId: COMMODITIES_VIEW_STATE.balances, key: "commodity" },
  }],
  discovery: {
    aliases: ["JODI"],
    dataRequirements: ["Monthly crude oil and natural gas country balances"],
    limitations: [
      "Each country's latest reported month; countries that report late or stopped reporting show an older month.",
      "Crude flows are thousand barrels per day. Crude closing stocks are thousand barrels.",
      "Crude demand is not in the primary table.",
      "Natural gas is million cubic metres, including closing stocks.",
    ],
  },
  freshness: { source: "JODI", status: "not-a-feed", basis: "monthly country reports", periodicity: "monthly" },
  describe: (args) => commodityOf(args.options.commodity) === "gas"
    ? "Monthly natural gas balances"
    : "Monthly crude oil balances",
  async load(args, ctx) {
    const commodity = commodityOf(args.options.commodity);
    const balances = await fetchBalances(ctx.signal);
    const board = commodity === "gas" ? balances.gas : balances.oil;
    if (!board) throw new Error("Gas balances are unavailable.");
    // One precision down each figure column, as the pane (balanceDigits).
    const digits = balanceDigits(board.rows);
    const columns = (board.commodity === "oil" ? COLUMNS.filter((column) => column.key !== "demand") : COLUMNS).map((column) => {
      const key = BALANCE_FIGURE_KEYS.find((figure) => figure === column.key);
      return key ? { ...column, format: (value: unknown) => typeof value === "number" ? formatBalance(value, digits[key]) : "—" } : column;
    });
    const units = balanceUnits(board.rows);
    return {
      sections: [{
        title: balanceTitle(board),
        columns,
        // As the pane: one set of units for every country heads the figures instead of a Unit column.
        ...(units ? { textColumns: columns.flatMap((column): HeadlessPaneColumn[] => {
          if (column.key === "unit") return [];
          const unit = BALANCE_FLOW_KEYS.has(column.key) ? units.flow : column.key === "stocks" ? units.stock : null;
          return [unit ? { ...column, textHeader: `${column.header} ${unit}` } : column];
        }) } : {}),
        rows: board.rows.map(reportRow),
      }],
      metadata: {
        asOf: `${board.month}-01`,
        month: board.month,
        commodity: board.commodity,
        unit: board.rows[0]?.unit ?? null,
        stale: balances.stale,
      },
      ...(balances.gaps.length ? { notes: balances.gaps } : {}),
    };
  },
};
