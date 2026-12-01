import type { CryptoAssetKind, DefiTvlPayload, StablecoinSupplyPayload } from "../../../api-client/crypto-markets";
import type { HeadlessExportTable, HeadlessPaneColumn } from "../../../types/headless";
import type { HeadlessPaneDefinition } from "../../../types/plugin";
import { formatDay } from "../../../utils/day-format";
import { formatCompactAmount } from "../../../utils/format";
import { errorMessage } from "../../../utils/errors";
import { fetchCryptoMarkets, fetchDefiTvl, fetchStablecoinSupply } from "./client";
import { buildDefiRows, defiHasIncome, defiHistoryRows, defiHistoryStart, defiProtocolsAtClose, defiSummaryLine, type DefiList, type DefiRow } from "./defi";
import {
  buildCryptoRows,
  CHECKING_EXCHANGES,
  CRYPTO_BOARD_FRESHNESS,
  CRYPTO_CHANGE_BASIS_LABEL,
  CRYPTO_SORT_OPTIONS,
  formatCryptoPercent,
  formatDayRangeTime,
  formatOffPeg,
  sortCryptoRows,
  withCryptoSupply,
} from "./model";
import { stackedSupply, supplyByCode, supplyFailure, supplyHistoryRows, supplySummaryLine } from "./supply";
import { argumentText, enumOption, limitOption } from "../shared/headless-options";
import { compactCell, fixedCell, numCell } from "../shared/headless-columns";

const NO_QUOTES = new Map();
const number = (value: unknown) => (typeof value === "number" ? value : null);
const percent = (value: unknown) => formatCryptoPercent(number(value));
const compact = compactCell({ fixedDecimals: true });
const text = (key: string) => (_value: unknown, row: Record<string, unknown>) => String(row[key] ?? "—");
/** Exports keep the date; the text table reads `Sat 11:30`, the weekday enough inside 24 hours. */
const isoMinute = (value: unknown) => typeof value === "string" ? `${value.slice(0, 16).replace("T", " ")} UTC` : "";
const dayTime = (value: unknown) => formatDayRangeTime(typeof value === "string" ? Date.parse(value) : null);
const signedCompact = numCell((value) => formatCompactAmount(value, { signed: true }));
const share = fixedCell(2, { suffix: "%" });

const COIN_COLUMNS: HeadlessPaneColumn[] = [
  { key: "rank", header: "#", align: "right" },
  { key: "code", header: "Coin" },
  { key: "name", header: "Name" },
  // Every coin is priced, traded and valued in US dollars: the text headers say so; an export keeps its headers.
  { key: "price", header: "Price", textHeader: "Price USD", align: "right", format: (_value, row) => String(row.priceText ?? "—") },
  // Whose the price is: an exchange's own trade, the composite of several, or a composite held back.
  { key: "priceVenue", header: "Venue", literalHeader: true },
  // Since 00:00 UTC, the day `quote` gives a coin (CRYPTO_CHANGE_BASIS_LABEL): the text says so, as the pane's
  // CHG% UTC does, and an export keeps the header it has always had.
  { key: "changePercent", header: "Chg %", textHeader: "Chg % UTC", align: "right", format: percent },
  { key: "return7d", header: "7D %", align: "right", format: percent },
  { key: "return30d", header: "30D %", align: "right", format: percent },
  { key: "return1y", header: "1Y %", align: "right", format: percent },
  { key: "volume24h", header: "Vol 24h", textHeader: "Vol 24h USD", align: "right", format: compact },
  { key: "marketCap", header: "Market cap", textHeader: "Market cap USD", align: "right", format: compact },
];

/**
 * A stablecoin's peg, how far off it is and its 24-hour low and high with
 * their times follow its price. Fitted to a narrow terminal, the returns and
 * volume leave the table first.
 */
const STABLECOIN_COLUMNS: HeadlessPaneColumn[] = [
  ...COIN_COLUMNS.slice(0, 5),
  { key: "peg", header: "Peg", literalHeader: true, format: text("pegText") },
  { key: "offPegBp", header: "Off peg", literalHeader: true, align: "right", format: (value) => formatOffPeg(number(value)) },
  { key: "low24h", header: "24h low", literalHeader: true, align: "right", format: text("low24hText") },
  { key: "low24hAt", header: "Low UTC", literalHeader: true, shrink: false, format: isoMinute, textFormat: dayTime },
  // The one exchange that alone reached the low or high, or how many did: one exchange's wick is not the market's.
  { key: "low24hVenue", header: "Low venue", literalHeader: true },
  { key: "high24h", header: "24h high", literalHeader: true, align: "right", format: text("high24hText") },
  { key: "high24hAt", header: "High UTC", literalHeader: true, shrink: false, format: isoMinute, textFormat: dayTime },
  { key: "high24hVenue", header: "High venue", literalHeader: true },
  ...COIN_COLUMNS.slice(5).map((column, index) => column.key === "marketCap"
    ? column
    : { ...column, stackPriority: 4 - index, stackRows: 0 }),
];

/**
 * With supply loaded, each coin's supply follows the market cap. In a narrow
 * terminal the supply's dollar changes and its share leave after the returns.
 */
const STABLECOIN_SUPPLY_COLUMNS: HeadlessPaneColumn[] = [
  ...STABLECOIN_COLUMNS,
  { key: "supply", header: "Supply", align: "right", format: compact },
  { key: "supply7dPercent", header: "Supply 7D %", align: "right", format: percent },
  { key: "supply7d", header: "Supply 7D", align: "right", format: signedCompact, stackPriority: 0.6, stackRows: 0 },
  { key: "supply30dPercent", header: "Supply 30D %", align: "right", format: percent },
  { key: "supply30d", header: "Supply 30D", align: "right", format: signedCompact, stackPriority: 0.8, stackRows: 0 },
  { key: "supplyShare", header: "Share", align: "right", format: share, stackPriority: 0.4, stackRows: 0 },
];

/** Daily supply in USD, oldest first: the total, the charted coins and the rest, for `--csv`; the newest `limit` days with one. */
function supplyHistoryTable(payload: StablecoinSupplyPayload, limit: number | null): HeadlessExportTable | null {
  const layers = stackedSupply(payload, "ALL")?.layers;
  const rows = newestRows(supplyHistoryRows(payload), limit);
  if (!layers || !rows.length) return null;
  return {
    title: "Stablecoin supply",
    unit: "USD",
    interval: "1d",
    columns: [
      { key: "date", header: "Date" },
      { key: "total", header: "Total", align: "right" },
      ...layers.map((layer) => ({ key: layer.id, header: layer.label, literalHeader: true, align: "right" as const })),
    ],
    rows,
  };
}

/** What the JSON report carries of the supply: the total line's figures and when they are from. */
function supplyMetadata(payload: StablecoinSupplyPayload) {
  return {
    status: payload.status,
    asOf: payload.asOf,
    fetchedAt: payload.fetchedAt,
    total: payload.total,
    charted: payload.history?.coins.map((coin) => coin.symbol) ?? [],
  };
}

// Every DeFi amount is in US dollars: each text header of one says so, and each exported row names USD.
const TVL_COLUMN: HeadlessPaneColumn = { key: "tvl", header: "TVL", textHeader: "TVL USD", align: "right", format: compact };
const TVL_CHANGE_COLUMNS: Record<"change7d" | "change30d", HeadlessPaneColumn> = {
  change7d: { key: "change7d", header: "7D", textHeader: "7D USD", align: "right", format: signedCompact, stackPriority: 1, stackRows: 0 },
  change30d: { key: "change30d", header: "30D", textHeader: "30D USD", align: "right", format: signedCompact, stackPriority: 0.5, stackRows: 0 },
};

/** A protocol's fees and revenue, USD: the 30-day figures stay in a narrow table longest, the 24-hour and 7-day ones only where they fit. */
const INCOME_COLUMNS: HeadlessPaneColumn[] = [
  { key: "fees24h", header: "Fees 24h", textHeader: "Fees 24h USD", literalHeader: true, align: "right", format: compact, stackPriority: 6, stackRows: 0 },
  { key: "fees7d", header: "Fees 7D", textHeader: "Fees 7D USD", literalHeader: true, align: "right", format: compact, stackPriority: 7, stackRows: 0 },
  { key: "fees30d", header: "Fees 30D", textHeader: "Fees 30D USD", literalHeader: true, align: "right", format: compact, stackPriority: 5, stackRows: 0 },
  { key: "revenue24h", header: "Revenue 24h", textHeader: "Revenue 24h USD", literalHeader: true, align: "right", format: compact, stackPriority: 6, stackRows: 0 },
  { key: "revenue7d", header: "Revenue 7D", textHeader: "Revenue 7D USD", literalHeader: true, align: "right", format: compact, stackPriority: 7, stackRows: 0 },
  { key: "revenue30d", header: "Revenue 30D", textHeader: "Revenue 30D USD", literalHeader: true, align: "right", format: compact, stackPriority: 5, stackRows: 0 },
];

const PROTOCOL_COLUMNS: HeadlessPaneColumn[] = [
  { key: "rank", header: "#", align: "right" },
  { key: "name", header: "Protocol" },
  { key: "category", header: "Category", stackPriority: 2, stackRows: 0 },
  TVL_COLUMN,
  { key: "change1dPercent", header: "1D %", align: "right", format: percent, stackPriority: 3, stackRows: 0 },
  TVL_CHANGE_COLUMNS.change7d,
  { key: "change7dPercent", header: "7D %", align: "right", format: percent },
  TVL_CHANGE_COLUMNS.change30d,
  { key: "change30dPercent", header: "30D %", align: "right", format: percent },
  { key: "chains", header: "Chains", align: "right", stackPriority: 4, stackRows: 0 },
];

const PROTOCOL_INCOME_COLUMNS: HeadlessPaneColumn[] = [...PROTOCOL_COLUMNS, ...INCOME_COLUMNS];

const CHAIN_COLUMNS: HeadlessPaneColumn[] = [
  { key: "rank", header: "#", align: "right" },
  { key: "name", header: "Chain" },
  { key: "token", header: "Token", stackPriority: 2, stackRows: 0 },
  TVL_COLUMN,
  TVL_CHANGE_COLUMNS.change7d,
  { key: "change7dPercent", header: "7D %", align: "right", format: percent },
  TVL_CHANGE_COLUMNS.change30d,
  { key: "change30dPercent", header: "30D %", align: "right", format: percent },
  { key: "share", header: "Share", align: "right", format: share },
];

function defiRecord(row: DefiRow, list: DefiList, income: boolean) {
  return {
    rank: row.rank,
    name: row.name,
    ...(list === "chain" ? { token: row.detail } : { category: row.detail, chains: row.chains, change1dPercent: row.change1dPercent }),
    tvl: row.tvl,
    change7d: row.change7d,
    change7dPercent: row.change7dPercent,
    change30d: row.change30d,
    change30dPercent: row.change30dPercent,
    ...(list === "chain" ? { share: row.share } : {}),
    ...(list === "protocol" && income ? {
      fees24h: row.fees24h, fees7d: row.fees7d, fees30d: row.fees30d,
      revenue24h: row.revenue24h, revenue7d: row.revenue7d, revenue30d: row.revenue30d,
    } : {}),
    unit: "USD",
  };
}

/**
 * A report is read once, and the server reads each extreme's exchanges in the background, its next refresh a minute
 * on: an extreme it is still reading has no venue in the report (null, a dash), never `checking`, and a note says why.
 */
const settledVenue = (text: string): string | null => text === CHECKING_EXCHANGES ? null : text;
const CHECKING_VENUES_NOTE = "Low venue and High venue are blank where the exchanges' own candles were still being read; run it again in a minute for them.";

const defiColumns = (list: DefiList, income: boolean) =>
  list === "chain" ? CHAIN_COLUMNS : income ? PROTOCOL_INCOME_COLUMNS : PROTOCOL_COLUMNS;

/**
 * The note under a protocol list: one as-of date for the whole list, by the
 * pane's rule (defiProtocolsAtClose). Protocols read at the board's day close
 * are dated by the source line; a later read (a retry) says when it was.
 */
function protocolsNote(payload: DefiTvlPayload): string {
  if (defiProtocolsAtClose(payload)) return "Protocols are read at the day's close; their versions are counted together.";
  return `Protocols as of ${isoMinute(payload.protocolsAsOf)}, the source's latest; their versions are counted together.`;
}

/**
 * The other list and the total's daily history, for `--csv`: one file carries
 * the whole tab, each table capped by `--limit` as the list is (the history's
 * newest days).
 */
function defiExportTables(payload: DefiTvlPayload, list: DefiList, limit: number | null): HeadlessExportTable[] {
  const other: DefiList = list === "chain" ? "protocol" : "chain";
  const income = defiHasIncome(payload);
  const otherRows = limitRows(buildDefiRows(payload, other).map((row) => defiRecord(row, other, income)), limit);
  const history = newestRows(defiHistoryRows(payload), limit);
  return [
    ...(otherRows.length ? [{ title: other === "chain" ? "DeFi TVL by chain" : "DeFi TVL by protocol", unit: "USD", columns: defiColumns(other, income), rows: otherRows }] : []),
    ...(history.length ? [{
      title: "Total DeFi TVL",
      unit: "USD",
      interval: "1d",
      columns: [{ key: "date", header: "Date" }, { key: "tvl", header: "TVL", align: "right" as const }],
      rows: history,
    }] : []),
  ];
}

/** A day's close dated `YYYY-MM-DD` reads from that day's 00:00 UTC; it is stale 36 hours after the day ends. */
const DEFI_CLOSE_STALE_MINUTES = (24 + 36) * 60;

/**
 * `--list defi`: the largest protocols (or chains, `--by chain`) by TVL with
 * their 7D and 30D change, under the total's line. Dated by the total's day,
 * from a source that publishes it daily.
 */
async function loadDefi(list: DefiList, limit: number | null, ctx: Parameters<HeadlessPaneDefinition<"rows">["load"]>[1]) {
  const payload = await fetchDefiTvl(ctx.apiClient);
  const income = defiHasIncome(payload);
  const rows = limitRows(buildDefiRows(payload, list).map((row) => defiRecord(row, list, income)), limit);
  const summary = defiSummaryLine(payload);
  const exportTables = defiExportTables(payload, list, limit);
  return {
    // The text writes the summary's days first, as the pane does; JSON keeps them in ISO.
    ...(summary ? { textNotices: [defiSummaryLine(payload, formatDay)!] } : {}),
    rows,
    columns: defiColumns(list, income),
    rowUnitKey: "unit",
    ...(exportTables.length ? { exportTables } : {}),
    errors: payload.warnings,
    ...(list === "protocol" && payload.protocolsAsOf ? { notes: [protocolsNote(payload)] } : {}),
    empty: list === "chain" ? "No chains returned." : "No protocols returned.",
    freshness: {
      source: "Gloom Cloud",
      publisher: payload.source.name,
      status: "not-a-feed" as const,
      basis: "daily TVL",
      asOf: payload.asOf,
      // The as-of day is a close: it is aged from the day's end, not its start, and stale 36 hours after it.
      maxAgeMinutes: DEFI_CLOSE_STALE_MINUTES,
    },
    metadata: {
      list: "defi",
      by: list,
      status: payload.status,
      asOf: payload.asOf,
      fetchedAt: payload.fetchedAt,
      protocolsAsOf: payload.protocolsAsOf,
      ...(payload.incomeAsOf !== undefined ? { incomeAsOf: payload.incomeAsOf } : {}),
      unit: "USD",
      source: payload.source,
      total: payload.total,
      historyStart: defiHistoryStart(payload),
      ...(summary ? { notices: [summary] } : {}),
    },
  };
}

/**
 * The supply columns, the supply headed with its day when that is older than
 * the prices beside it (`Supply 04 Nov` on a board priced on the 5th): a daily
 * supply figure says its date, as the prices say theirs.
 */
function datedSupplyColumns(supplyAsOf: string | null | undefined, pricesAsOf: string | null | undefined): HeadlessPaneColumn[] {
  const supplyDay = supplyAsOf?.slice(0, 10);
  const pricesDay = pricesAsOf?.slice(0, 10);
  if (!supplyDay || !pricesDay || supplyDay >= pricesDay) return STABLECOIN_SUPPLY_COLUMNS;
  return STABLECOIN_SUPPLY_COLUMNS.map((column) => column.key === "supply" ? { ...column, textHeader: `Supply ${formatDay(supplyDay, "no-year")}` } : column);
}

/** The first `limit` rows, in the list's order; every row without one. */
function limitRows<T>(rows: T[], limit: number | null): T[] {
  return limit == null ? rows : rows.slice(0, limit);
}

/** A history's newest `limit` rows, still oldest first; every row without one. */
function newestRows<T>(rows: T[], limit: number | null): T[] {
  return limit == null ? rows : rows.slice(-limit);
}

/** The board's lists, as `--list` and the word after CRYP name them. */
const CRYPTO_LISTS = [
  { value: "coin", aliases: ["coins"] },
  { value: "stablecoin", aliases: ["stablecoins", "stable", "stables"] },
  { value: "defi", aliases: ["tvl"] },
] as const;
export type CryptoList = (typeof CRYPTO_LISTS)[number]["value"];

/**
 * The list a word after CRYP names (`stablecoins`, `tvl`, `--list defi`),
 * null for none typed; any other word is refused with the lists there are.
 */
export function cryptoListOf(typed: string | null | undefined): CryptoList | null {
  const word = (typed ?? "").trim().replace(/^--list(?:\s+|=)/i, "").trim().toLowerCase();
  if (!word) return null;
  const list = CRYPTO_LISTS.find((entry) => entry.value === word || (entry.aliases as readonly string[]).includes(word));
  if (list) return list.value;
  throw new Error(`No list "${typed!.trim()}". CRYP lists: coin, stablecoin, defi (or tvl).`);
}

/** The list a run asked for: the word after CRYP, else --list. */
function requestedList(args: { argument: string | string[] | null; options: Record<string, unknown> }): CryptoList {
  return cryptoListOf(argumentText(args.argument)) ?? (args.options.list === "defi" || args.options.list === "stablecoin" ? args.options.list : "coin");
}

export const cryptoBoardHeadless: HeadlessPaneDefinition<"rows"> = {
  shape: "rows",
  argument: { kind: "free-text", optional: true, placeholder: "list", description: "The list to open, as --list names it: coin, stablecoin, or defi (tvl).", examples: ["stablecoin", "tvl"] },
  options: [
    enumOption("list", CRYPTO_LISTS.map((entry) => ({ value: entry.value, aliases: [...entry.aliases] })), {
      description: "Coins, stablecoins, or DeFi TVL.", defaultValue: "coin", example: "--list stablecoin",
      pluginState: { pluginId: "market-overview", key: "activeTab" },
    }),
    enumOption("by", [{ value: "protocol", aliases: ["protocols"] }, { value: "chain", aliases: ["chains"] }], {
      // No default: the coin and stablecoin reports carry no `by`, and a missing one is by protocol.
      description: "DeFi TVL by protocol (the default) or by chain, with --list defi.", example: "--list defi --by chain",
      pluginState: { pluginId: "market-overview", key: "defiList" },
    }),
    enumOption("sort", [{ value: "mcap", aliases: ["cap", "marketcap", "rank"] }, { value: "offpeg", aliases: ["off-peg", "peg", "depeg"] }], {
      // No default: a missing one is the board's market-cap order, which every list keeps.
      description: "Row order: market cap (the default), or offpeg for the stablecoins furthest off their peg first, either way, with --list stablecoin.",
      example: "--list stablecoin --sort offpeg",
    }),
    limitOption({
      description: "Rows to list, in the list's order, and of each table --csv adds (a history's newest days): every row unless given.",
      maximum: 1000, example: "--limit 10",
    }),
  ],
  columns: COIN_COLUMNS,
  describe: (args) => {
    const list = requestedList(args);
    return `Crypto | ${list === "defi" ? `DeFi TVL by ${args.options.by === "chain" ? "chain" : "protocol"}` : list === "stablecoin" ? "Stablecoins" : "Coins"}`;
  },
  discovery: {
    aliases: ["CRYP"],
    // `fn TVL` is the DeFi list and `fn STABLECOINS` the stablecoins, not the coins.
    opens: [
      { words: ["TVL", "defi", "defi tvl", "total value locked", "protocol fees", "protocol revenue", "defi fees", "defi revenue"], argument: "defi" },
      { words: ["stablecoin", "stablecoins", "stables", "stablecoin supply"], argument: "stablecoin" },
    ],
    dataRequirements: ["Gloom Cloud crypto markets"],
  },
  // The pane opens on the order asked for, as its header sorts it.
  shotState: (args, _load, given) => {
    const sort = given.has("sort") ? CRYPTO_SORT_OPTIONS[String(args.options.sort)] : undefined;
    const typed = cryptoListOf(argumentText(args.argument));
    const state = { ...(sort ? { sort } : {}), ...(typed ? { activeTab: typed } : {}) };
    return Object.keys(state).length ? { pluginState: { "market-overview": state } } : {};
  },
  // The board as the server read it, at most 15 seconds before; the pane streams, the report does not.
  // Each row keeps the time of its own last trade, so a coin that has not traded lately reads its age.
  freshness: CRYPTO_BOARD_FRESHNESS,
  async load(args, ctx) {
    const list = requestedList(args);
    const offPeg = args.options.sort === "offpeg";
    if (offPeg && list !== "stablecoin") {
      throw new Error("--sort offpeg orders the stablecoins by how far each is off its peg: add --list stablecoin.");
    }
    const limit = args.options.limit == null ? null : Number(args.options.limit);
    if (list === "defi") return loadDefi(args.options.by === "chain" ? "chain" : "protocol", limit, ctx);
    const kind = list === "stablecoin" ? "stablecoin" : "coin" satisfies CryptoAssetKind;
    // Supply is its own request: a failure there leaves the prices whole.
    const [data, supplyResult] = await Promise.all([
      fetchCryptoMarkets(ctx.apiClient),
      kind === "stablecoin"
        ? fetchStablecoinSupply(ctx.apiClient).then((payload) => ({ payload }), (error: unknown) => ({ error }))
        : null,
    ]);
    const supply = supplyResult && "payload" in supplyResult ? supplyResult.payload : null;
    const built = withCryptoSupply(buildCryptoRows(data.assets, kind, NO_QUOTES), supplyByCode(supply));
    const rows = limitRows(sortCryptoRows(built, CRYPTO_SORT_OPTIONS[String(args.options.sort ?? "mcap")] ?? { columnId: null, direction: "asc" }), limit).map((row) => ({
      rank: row.rank,
      symbol: row.asset.symbol,
      code: row.code,
      name: row.name,
      price: row.price,
      priceText: row.priceText,
      changePercent: row.changePercent,
      return7d: row.return7d,
      return30d: row.return30d,
      return1y: row.return1y,
      volume24h: row.volume24h,
      marketCap: row.marketCap,
      circulatingSupply: row.asset.circulatingSupply,
      maxSupply: row.asset.maxSupply,
      quoteTime: row.asset.quoteTime,
      priceVenue: row.priceVenueText,
      ...(kind === "stablecoin" ? {
        peg: row.peg,
        pegText: row.pegText || "—",
        offPegBp: row.offPegBp,
        low24h: row.low24h,
        low24hText: row.low24hText,
        low24hAt: row.low24hAt == null ? null : new Date(row.low24hAt).toISOString(),
        high24h: row.high24h,
        high24hText: row.high24hText,
        high24hAt: row.high24hAt == null ? null : new Date(row.high24hAt).toISOString(),
        low24hVenue: settledVenue(row.low24hVenueText),
        high24hVenue: settledVenue(row.high24hVenueText),
        supply: row.supply,
        supply7d: row.supply7d,
        supply7dPercent: row.supply7dPercent,
        supply30d: row.supply30d,
        supply30dPercent: row.supply30dPercent,
        supplyShare: row.supplyShare,
        pegType: row.pegType,
      } : {}),
    }));
    const metadata = {
      list: kind, status: data.status, asOf: data.asOf, generatedAt: data.generatedAt, changeBasis: CRYPTO_CHANGE_BASIS_LABEL,
      ...(data.marketCapBasis ? { marketCapBasis: data.marketCapBasis } : {}),
      ...(offPeg ? { sort: "offpeg" } : {}),
    };
    // The source's own market cap can be on another supply (Toncoin's was 1.5 times price by circulating supply): the server's is circulating, and says so.
    const capNote = data.marketCapBasis === "circulating" ? ["Market cap is price times circulating supply."] : [];
    if (kind !== "stablecoin") return { rows, errors: data.warnings, ...(capNote.length ? { notes: capNote } : {}), metadata };
    const summary = supply ? supplySummaryLine(supply) : null;
    const history = supply ? supplyHistoryTable(supply, limit) : null;
    // A supply outage is a caveat, not a failure: the prices are the report, and they are complete.
    const checking = rows.some((row) => row.low24hVenue === null || row.high24hVenue === null);
    const notes = [
      // A coin with a supply is valued on it, so its row counts one supply.
      ...(supply?.coins.length ? ["Market cap is price times the supply shown, else times circulating supply."] : capNote),
      ...(checking ? [CHECKING_VENUES_NOTE] : []),
      ...(supply?.warnings ?? []),
      ...(supplyResult && "error" in supplyResult
        ? [`${supplyFailure(errorMessage(supplyResult.error)).replace(/\.$/, "")}; the prices are complete without it.`]
        : []),
    ];
    return {
      rows,
      columns: supply?.coins.length ? datedSupplyColumns(supply.asOf, data.asOf) : STABLECOIN_COLUMNS,
      ...(history ? { exportTables: [history] } : {}),
      errors: data.warnings,
      ...(notes.length ? { notes } : {}),
      // The text writes the summary's days first, as the pane does; JSON keeps them in ISO.
      ...(summary && supply ? { textNotices: [supplySummaryLine(supply, formatDay)!] } : {}),
      metadata: { ...metadata, ...(summary ? { notices: [summary] } : {}), ...(supply ? { supply: supplyMetadata(supply) } : {}) },
    };
  },
};
