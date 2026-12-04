import { useCallback, useMemo, useState } from "react";
import { isAccessDenied } from "../../../api-client/errors";
import { usePlanAccess } from "../../../api-client/plan-access";
import { ActionRow, ColumnGrid, SectionHeading, type ColumnGridCell, type ColumnGridColumn } from "../../../components";
import { hiddenTableColumnText, markHiddenTableColumns } from "../../../components/ui/table-layout";
import { t, tf } from "../../../i18n";
import { useAsyncResource, useAutoRefresh } from "../../../public/react";
import { useAgeClock } from "../../../react/auto-refresh";
import { useThemeColors } from "../../../theme/theme-context";
import { perpetualListing } from "../../../tickers/perpetual-listing";
import { underlyingPremiumReading } from "../../../market-data/perpetual-premium";
import type { Quote } from "../../../types/financials";
import { Box, Text } from "../../../ui";
import { isRoundTheClockCoin } from "../../../utils/crypto-pair";
import { displayWidth, MISSING_VALUE } from "../../../utils/format";
import { statusLineWithin } from "../../../utils/status-line-fit";
import { parsePublicTickerKey } from "../../../utils/exchanges";
import { useResearchCloudSession } from "../shared/research-cloud-session";
import { loadPerpsCompare, loadPerpsEquity } from "./client";
import { perpEquityIdentity } from "./equity-identity";
import { useLivePerpRows } from "./live-rows";
import { compact, perpCell, percent, perpMarkText, stockPerpPremiumText, venueName } from "./model";
import { openPerpLabel, useOpenPerpMarket } from "./open-market";
import { freshnessLine } from "./status-line";
import { contractText, foldSmallMarkets, mergeVenueMarkets, venueMarketsFreshness, withPrimaryReading } from "./venue-markets";

const STOCK_TYPES = new Set(["STK", "EQUITY", "STOCK", "COMMON STOCK"]);
const COIN_PAIR = /^([A-Z0-9]{1,15})[-/](?:USD|USDT|USDC)$/;

/** What an asset's contracts are looked up by: a stock's listing, or a coin's base asset. Null for a contract itself. */
function perpAsset(symbol: string, exchange: string | undefined, instrumentType: string | undefined):
  { kind: "stock"; symbol: string; exchange: string } | { kind: "coin"; base: string } | null {
  if (perpetualListing(symbol, exchange)) return null;
  if (isRoundTheClockCoin(symbol, exchange)) {
    const bare = parsePublicTickerKey(symbol).symbol.toUpperCase();
    const base = COIN_PAIR.exec(bare)?.[1] ?? (/^[A-Z0-9]{1,15}$/.test(bare) ? bare : null);
    return base ? { kind: "coin", base } : null;
  }
  const identity = perpEquityIdentity(symbol, exchange);
  return identity && STOCK_TYPES.has(instrumentType?.toUpperCase() ?? "") ? { kind: "stock", ...identity } : null;
}

const VENUE_MIN_WIDTH = 11;
/** Coinbase International, in full. */
const VENUE_MAX_WIDTH = 22;

interface Column { id: "venue" | "contract" | "mark" | "premium" | "funding" | "oi" | "volume"; label: string; width: number; align?: "right" }
// Reading order.
const COLUMNS: readonly Column[] = [
  { id: "venue", label: "Venue", width: VENUE_MIN_WIDTH },
  { id: "contract", label: "Contract", width: 11 },
  { id: "mark", label: "Mark", width: 11, align: "right" },
  { id: "premium", label: "Premium", width: 8, align: "right" },
  { id: "funding", label: "Fund 8h", width: 9, align: "right" },
  { id: "oi", label: "OI USD", width: 7, align: "right" },
  { id: "volume", label: "Vol 24h", width: 7, align: "right" },
];
/**
 * What a narrow overview gives up first: the volume, then the contract, the premium, the open interest and the
 * funding, so the columns left fit whole rather than squeezed into cut figures ("+0." for +0.0050%).
 */
const DROP_ORDER: readonly Column["id"][] = ["volume", "contract", "premium", "oi", "funding"];
const GAP = 2;
const span = (columns: readonly Column[]) => columns.reduce((sum, column) => sum + column.width, 0) + GAP * (columns.length - 1);

function fitColumns(width: number, contentWidths: Partial<Record<Column["id"], number>>): Column[] {
  const original = COLUMNS.map((column) => ({ ...column, width: Math.max(column.width, contentWidths[column.id] ?? 0) }));
  let columns = original;
  for (const id of DROP_ORDER) {
    if (span(columns) <= width) break;
    columns = columns.filter((column) => column.id !== id);
  }
  return markHiddenTableColumns(original, columns);
}

/**
 * DES's perpetual markets on a stock or a coin: one row per venue (its contracts merged, `venue-markets.ts`), the
 * deepest first, markets with a small share of the open interest folded behind a row that shows them. A row opens
 * PERP on its venue's deepest contract. The figures move with the quote stream while the venue streams, and the
 * section ends with PERP's status line: each venue's time, never newer than a figure on its row.
 */
export function PerpMarketsSection({ symbol, exchange, instrumentType, quote, width }: {
  symbol: string;
  exchange?: string;
  instrumentType?: string;
  /** The security's own quote: a stock's contracts are priced against it while it streams. */
  quote?: Quote | null;
  width: number;
}) {
  const colors = useThemeColors();
  const session = useResearchCloudSession();
  const plan = usePlanAccess();
  const openMarket = useOpenPerpMarket();
  const [expanded, setExpanded] = useState(false);
  const asset = perpAsset(symbol, exchange, instrumentType);
  const assetKey = asset ? asset.kind === "coin" ? `coin:${asset.base}` : `stock:${asset.symbol}:${asset.exchange}` : null;
  const accessKey = `${session.requestKey}:${plan.hasProAccess ? "pro" : "preview"}`;
  const loader = useCallback((force: boolean) => {
    const [kind, first, second] = assetKey!.split(":");
    return kind === "coin" ? loadPerpsCompare(first!, accessKey, force) : loadPerpsEquity({ symbol: first!, exchange: second! }, accessKey, force);
  }, [assetKey, accessKey]);
  const resource = useAsyncResource(assetKey ? loader : null, { clearOnError: isAccessDenied });
  useAutoRefresh(resource.updatedAt, resource.load, { intervalMs: 60_000 });
  const markets = useMemo(() => mergeVenueMarkets(resource.data?.payload.rows ?? []), [resource.data]);
  const { shown, folded } = useMemo(() => foldSmallMarkets(markets), [markets]);
  const visible = expanded ? markets : shown;
  // The deepest contract of each row on screen follows the quote stream.
  const primaries = useMemo(() => visible.map((market) => market.primary), [visible]);
  const live = useLivePerpRows(primaries, { surface: "detail" });
  const now = useAgeClock(resource.updatedAt);
  if (!assetKey || !markets.length) return null;
  // A streamed reading moves the venue's whole row: its mark, and the open interest and volume counted with it.
  const rows = visible.map((market, index) => {
    const row = live.rows[index] ?? market.primary;
    const mark = perpMarkText(row.markPrice ?? row.lastPrice, row.quoteCurrency);
    // A stock contract's premium names the price it is against when that is not the quote shown above.
    const reading = asset?.kind === "stock" ? underlyingPremiumReading(row, quote) : null;
    const premium = reading ? reading.premium : row.premium;
    const premiumText = reading ? stockPerpPremiumText(row, premium, reading.reference) : percent(premium, 2);
    return { market: withPrimaryReading(market, row), row, mark, premium: premiumText ? premium : null, premiumText };
  });
  // The venue column fits the longest venue name shown.
  const venueWidth = Math.min(VENUE_MAX_WIDTH, Math.max(VENUE_MIN_WIDTH, ...visible.map((market) => displayWidth(venueName(market.venue)))));
  const columns = fitColumns(width, {
    venue: venueWidth,
    mark: Math.max(...rows.map(({ mark }) => displayWidth(mark))),
    premium: Math.max(...rows.map(({ premiumText }) => displayWidth(premiumText ?? ""))),
  });
  const fixed = span(columns);
  // The last text column takes what the figures leave, on the desktop too, so a venue keeps its contract beside it.
  const growing = columns.some((column) => column.id === "contract") ? "contract" : "venue";
  const gridColumns: ColumnGridColumn[] = columns.map((column, index) => ({
    width: column.id === growing ? Math.max(column.width, width - fixed + column.width) : column.width,
    align: column.align,
    gapBefore: index > 0 ? GAP : 0,
    ...(column.id === growing ? { growFrom: column.width } : {}),
  }));
  const header: ColumnGridCell[] = columns.map((column) => ({ text: t(column.label), color: colors.textDim }));
  const cell = (column: Column, { market, row, mark, premium, premiumText }: typeof rows[number]): ColumnGridCell => {
    if (column.id === "venue") {
      return { text: venueName(market.venue), color: row.stale ? colors.textDim : colors.textBright,
        link: { label: openPerpLabel(row), onOpen: () => openMarket(row.marketId) } };
    }
    if (column.id === "contract") return { text: contractText(market), color: colors.textMuted };
    if (column.id === "mark") return { text: mark, color: colors.text };
    if (column.id === "premium") {
      return { text: premiumText ?? MISSING_VALUE, color: premium == null || premium === 0 ? colors.textMuted : premium > 0 ? colors.positive : colors.negative };
    }
    if (column.id === "funding") {
      const { text, color } = perpCell(row, "fundingRate8h", colors);
      return { text, color };
    }
    // A venue's open interest and volume are its contracts' together.
    return { text: compact(column.id === "oi" ? market.openInterestUsd : market.volume24hUsd), color: colors.text };
  };
  const body = rows.map((entry) => columns.map((column) => cell(column, entry)));
  // Each venue's own time, as `fn PERP` gives it: the first form that fits.
  const status = freshnessLine(venueMarketsFreshness(rows.map(({ market }) => market), { now, streaming: live.liveMarkets, refreshFailed: !!resource.data?.stale }), now);
  // Too narrow for every form, the line keeps its venues' times and what is wrong with them, never their labels alone.
  const statusText = statusLineWithin(status.variants, width);
  return (
    <Box flexDirection="column" data-gloom-role="perp-markets">
      <SectionHeading title={t("Perpetuals")} />
      {hiddenTableColumnText(columns) && <Text fg={colors.textDim}>{hiddenTableColumnText(columns)}</Text>}
      <ColumnGrid columns={gridColumns} rows={[header, ...body]} width={width} role="perp-markets-grid" header />
      {folded.length > 0 && (
        <ActionRow expanded={expanded} width={width}
          label={expanded ? t("Fewer markets") : folded.length === 1 ? t("1 smaller market") : tf("{count} smaller markets", { count: String(folded.length) })}
          onPress={() => setExpanded((value) => !value)} />
      )}
      {statusText && <Text fg={status.stale ? colors.warning : colors.textDim}>{statusText}</Text>}
    </Box>
  );
}
