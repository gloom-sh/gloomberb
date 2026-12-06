import { useState } from "react";
import {
  DataTableView, EmptyState, Notice, PaneStatusBody, StatGrid, statGridRows, usePaneTicker,
  type DataTableCell, type DataTableColumn, type StatItem,
} from "../../../../../components";
import { useFxRateObservations, useQuoteEntry } from "../../../../../market-data/hooks";
import { resolveEntryData } from "../../../../../market-data/selectors";
import { spotFromUsdValue } from "../../../../../market-data/depositary-pair";
import { heldCurrencyUnit } from "../../../../../utils/currency-units";
import type { TickerResearchTabProps } from "../../../../../types/plugin";
import { Box } from "../../../../../ui";
import { useRemoteUiNode } from "../../../../../remote/semantic-tree";
import { MISSING_VALUE } from "../../../../../utils/format";
import { fitTickerColumn, tickerCells } from "../../../shared/column-fit";
import { useOpenDescription } from "../../../shared/open-description";
import {
  adrPairComparison, adrPairFigures, adrPairInputRows, adrPairLegs, adrPairQuotes,
  ahPairFigures, ahPairInputRows, dShareFigures, dShareInputRows, type AdrPairInputRow,
} from "./model";
import { useAhPair, useDirectoryDepositaryPair } from "./ah";

// The price and its time first: a narrow pane keeps them and drops the role.
const COLUMNS: DataTableColumn[] = [
  { id: "listing", label: "Listing", width: 9, align: "left" },
  { id: "price", label: "Price", width: 13, align: "right" },
  { id: "asOf", label: "As of (UTC)", clockLabel: "As of", width: 16, align: "left" },
  { id: "session", label: "Session", width: 7, align: "left" },
  { id: "role", label: "Role", width: 24, align: "left" },
];

function renderCell(row: AdrPairInputRow, column: DataTableColumn): DataTableCell {
  // The time draws on the reader's clock; an export writes its UTC instant under `As of (UTC)`.
  if (column.id === "asOf") return { text: row.asOf, ...(row.asOfAt ? { value: row.asOfAt } : {}) };
  return { text: String(row[column.id as keyof AdrPairInputRow] ?? "") };
}

/**
 * DES "Cross-Listings": a depositary receipt beside its home line, and/or a
 * Chinese issuer's onshore and offshore share classes (A, H, and Frankfurt
 * CEINEX D shares) compared at FX spot.
 */
export function AdrPairResearchTab({ width, height, focused }: TickerResearchTabProps) {
  const { symbol, ticker, financials } = usePaneTicker();
  const directory = useDirectoryDepositaryPair(symbol, ticker, financials);
  const legs = adrPairLegs(financials, ticker, symbol, directory.pair);
  // Both legs through the quote path, so each is read alike whichever side the pane is on.
  const ownEntry = useQuoteEntry(ticker?.metadata.ticker ?? symbol, ticker);
  const otherEntry = useQuoteEntry(legs?.otherKey ?? null, null);
  const quotes = legs
    ? adrPairQuotes(legs, { own: resolveEntryData(ownEntry), other: resolveEntryData(otherEntry) }, financials?.quote)
    : { receipt: null, home: null };
  const receiptQuote = quotes.receipt;
  const homeQuote = quotes.home;
  const [receiptEntry, homeEntry] = legs?.receiptSide ? [ownEntry, otherEntry] : [otherEntry, ownEntry];
  // The home price's currency, a minor unit read as its own (GBp as GBP), as the comparison reads it.
  const homeCurrency = homeQuote?.currency ? heldCurrencyUnit(homeQuote.currency).currency : "";
  const observed = useFxRateObservations([homeCurrency]).get(homeCurrency);
  const spot = spotFromUsdValue(observed?.rate, observed?.asOf);
  const comparison = legs ? adrPairComparison(legs, { receipt: receiptQuote, home: homeQuote }, spot) : null;
  const ah = useAhPair(ticker?.metadata.ticker ?? symbol, ticker?.metadata.exchange || financials?.quote?.listingExchangeName,
    resolveEntryData(ownEntry) ?? financials?.quote);
  const ahComparison = ah?.comparison ?? null;
  const dComparison = ah?.dComparison ?? null;
  const openDescription = useOpenDescription();
  const [selectedIndex, setSelectedIndex] = useState(0);

  const adrRows = comparison ? adrPairInputRows(comparison, { receipt: receiptQuote, home: homeQuote }) : [];
  const ahStats = ahComparison && ah ? ahPairFigures(ahComparison, ah.quotes.h) : [];
  const dStats = dComparison && ah ? dShareFigures(dComparison, ah.quotes) : [];
  const shareStats = ah?.side === "d" ? [...dStats, ...ahStats] : [...ahStats, ...dStats];
  const stats: StatItem[] = [...comparison ? adrPairFigures(comparison) : [], ...shareStats];

  let rows: AdrPairInputRow[] = [...adrRows];
  if (ah?.side === "d") {
    if (dComparison && ah) rows = [...rows, ...dShareInputRows(dComparison, ah.quotes, rows.map((row) => row.listing))];
    if (ahComparison && ah) rows = [...rows, ...ahPairInputRows(ahComparison, ah.quotes, rows.map((row) => row.listing))];
  } else {
    if (ahComparison && ah) rows = [...rows, ...ahPairInputRows(ahComparison, ah.quotes, rows.map((row) => row.listing))];
    if (dComparison && ah) rows = [...rows, ...dShareInputRows(dComparison, ah.quotes, rows.map((row) => row.listing))];
  }

  const pending = (entry: typeof receiptEntry) => !entry || entry.phase === "loading" || entry.phase === "idle";
  const hasShareClassComparison = !!ahComparison || !!dComparison;
  // A leg with a quote is not waiting on its read.
  const loading = legs
    ? !comparison && ((!receiptQuote && pending(receiptEntry)) || (!homeQuote && pending(homeEntry)))
    : !hasShareClassComparison && !!ah?.loading;
  const missingShare = ah
    ? (!ah.quotes.a ? ah.pair.a : ah.pair.h && !ah.quotes.h ? ah.pair.h : ah.pair.d ?? ah.pair.a)
    : "";
  const error = rows.length === 0 && !loading
    ? `Prices unavailable for ${legs ? !receiptQuote ? legs.receiptKey : legs.homeKey : missingShare}.`
    : null;
  const notes = [...new Set([comparison?.timingNote, ahComparison?.timingNote, dComparison?.timingNote].filter((note): note is string => !!note))];
  const figures = comparison ? adrPairFigures(comparison).filter((figure) => figure.value !== MISSING_VALUE) : [];
  useRemoteUiNode(comparison ? {
    role: "report-notice", label: "Cross-listing comparison",
    getMetadata: () => ({
      text: [...figures.map(({ label, value, detail }) => `${label}: ${value}${detail ? ` (${detail})` : ""}`), ...notes].join(" · "),
      key: "adrComparison",
      value: { ratio: comparison.ratio, impliedFx: comparison.impliedFx, premiumPercent: comparison.premiumPercent },
    }),
  } : null);
  if (!legs && !ah) return directory.loading ? <PaneStatusBody subject="cross-listing pair" loading />
    : <EmptyState title="No cross-listing pair for this listing." />;
  // Each note wraps to the pane's width, less its inset.
  const noteRows = notes.reduce((total, note) => total + Math.ceil(note.length / Math.max(1, width - 2)), 0);
  const tableHeight = Math.max(3, height - statGridRows(stats, width) - noteRows);

  return <Box width={width} height={height} flexDirection="column" overflow="hidden">
    <PaneStatusBody subject={legs ? "ADR pair" : "cross-listing pair"} loading={loading} error={error} width={width} height={height}>
      {rows.length > 0 ? <>
        <StatGrid items={stats} width={width} />
        {notes.map((note) => <Box key={note} paddingX={1} flexShrink={0}><Notice>{note}</Notice></Box>)}
        <DataTableView<AdrPairInputRow>
          focused={focused}
          // A listing's key longer than the column (NOVO-B:CPH) shows whole where the pane is wider than the table.
          columns={fitTickerColumn(COLUMNS, tickerCells(rows.map((row) => row.listing)), width, "listing")}
          items={rows}
          rootWidth={width}
          rootHeight={tableHeight}
          getItemKey={(row) => row.id}
          emptyStateTitle="No prices."
          sortColumnId={null}
          sortDirection="asc"
          selection={{ kind: "index", selectedIndex, onChange: setSelectedIndex }}
          isNavigable={(row) => row.opens != null}
          onActivate={(row) => { if (row.opens) openDescription(row.opens); }}
          renderCell={renderCell}
        />
      </> : null}
    </PaneStatusBody>
  </Box>;
}
