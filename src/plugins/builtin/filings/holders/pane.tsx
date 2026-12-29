import { useLocalizedColumns } from "../../shared/column-fit";
import { getLanguage, t, tf } from "../../../../i18n";
import { ownershipHint, ownershipStakeNote, ownershipText } from "../ownership-display";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Box, TextAttributes, useUiCapabilities, type ScrollBoxRenderable } from "../../../../ui";
import {
  Badge,
  DataTableView,
  Notice,
  usePagedRows,
  usePaneFooter,
  usePaneTabs,
  usePaneTicker,
  useTableLoadMore,
  type DataTableCell,
  type DataTableKeyEvent,
  type PageRequest,
} from "../../../../components";
import { ClippedText } from "../../../../components/ui/display";
import { useCompanyDataFooter } from "../../../../components/layout/pane/status-footer";
import { footerTimeText, type PaneFooterSegment } from "../../../../components/layout/pane/footer";
import { usePaneCapture } from "../../../../components/layout/pane/capture-status";
import { handleRefreshKey, loadingErrorFooterInfo } from "../../../../components/data-table/table-pane";
import { useAsyncResource } from "../../../../react/async-resource";
import { cachedValueForDisplay } from "../../../../data/cached-query";
import { useCloudDisplayScope } from "../../../../api-client/plan-access";
import { isPermanentClientError } from "../../../../api-client/errors";
import { isNetworkFailure } from "../../../../utils/network-failure";
import { useRemoteUiNode } from "../../../../remote/semantic-tree";
import { useShortcut } from "../../../../react/input";
import { colors, priceColor } from "../../../../theme/colors";
import type { HolderData } from "../../../../types/financials";
import { displayWidth, formatCompact } from "../../../../utils/format";
import { isPlainKey } from "../../../../utils/keyboard";
import { logFailure } from "../../../../utils/log-failure";
import { usePersistedTableSort } from "../../shared/pane-resource";
import { useAssetData, usePluginAppActions } from "../../../runtime";
import { THIRTEENF_TEMPLATE_ID } from "../thirteenf/model";
import { quarterFallbackFooter, quarterFallbackText } from "../thirteenf/signals";
import { SEC_FILINGS } from "../../shared/report-freshness";
import { useInResearchTab } from "../../equities/ticker-detail/research-tab-keys";
import {
  displayDate,
  formatHolderChangePercent,
  formatHolderOwnershipPercent,
  formatMoneyCompact,
  formatSignedCompact,
  holderStakeFooterText,
  holderStakesShown,
  holderValueCurrency,
  resolveHolderOwnershipPercent,
} from "./format";
import { holderPeriodsDiffer, holderReportDate, holderShareBasisMarker, isNoHoldersAnswer, nonUsHolderCaveat, noHoldersText } from "./report-header";
import {
  buildColumns,
  hasHolderChanges,
  buildRows,
  DEFAULT_SORT,
  HOLDER_COLUMN_DROP_ORDER,
  holderPeriodShown,
  holderTabs,
  nextViewMode,
  sortRows,
} from "./table-model";
import { classSharesAsOf, classSharesToday, loadHolderData } from "./client";
import { HoldersTreemap } from "./treemap";
import { disclosureListing } from "../../../../api-client/ownership-disclosures";
import { hkCcassCode } from "../../../../api-client/hk-ccass";
import { OwnershipDisclosureView } from "./disclosures-view";
import { CcassStockView } from "./ccass-view";
import { BeneficialOwnersView } from "./beneficial-view";
import { useCommandTab } from "../../shared/command-tab";
import { useIssuerListing } from "../../shared/ticker-request";
import type { HolderColumn, HolderRow, SortPreference, ViewMode } from "./types";
import { loadHolder13FMatches, type Holder13FMatch } from "./thirteenf-match";
import { displayedHolderQuarter, indexedHolderUnits, indexHolderTicker, loadIndexedHolderPage, withIndexedHolders } from "./index-holders";
import { useSampledValue, useTickerQuoteStream } from "../../../../state/hooks/live-ticker-financials";
import { timestampFooterSegment } from "../../../../components/layout/pane/footer/freshness";
import { registeredName } from "../../../../tickers/company-name";

const HOLDER_MARKET_CAP_SAMPLE_MS = 5_000;
/** Rows past the end of the table that a scroll loads the next page within, as `useTableLoadMore` does. */
const LOAD_MORE_ROWS = 8;

/** Index rows have their CIK, so their 13F filing needs no name search. */
function cikMatches(rows: readonly HolderRow[]): Map<string, Holder13FMatch> {
  return new Map(rows.flatMap((row) => row.cik ? [[row.id, { cik: row.cik, fundName: row.name, periodOfReport: row.reportDate }]] : []));
}

/** The width of a three-letter badge ("13F", "ADR"): the label and its padding. */
const BADGE_WIDTH = 5;

/** A holder's name and its markers. */
function holderNameCell(
  name: string,
  { receipts, fund }: { receipts: string; fund: boolean },
  color: string,
  width: number,
): DataTableCell {
  if (!receipts && !fund) return { text: name, color, attributes: TextAttributes.BOLD };
  const badges = (receipts ? 1 : 0) + (fund ? 1 : 0);
  return {
    text: [name, receipts, fund ? "13F" : ""].filter(Boolean).join(" "),
    contentWidth: displayWidth(name) + badges * (BADGE_WIDTH + 1),
    content: (
      <Box flexDirection="row" gap={1} width={width} overflow="hidden">
        <ClippedText fg={color} attributes={TextAttributes.BOLD} text={name} width={Math.max(1, width - badges * (BADGE_WIDTH + 1))} />
        {receipts ? <Badge label={receipts} /> : null}
        {fund ? <Badge label="13F" tone="accent" /> : null}
      </Box>
    ),
  };
}

/** What the footer and a report say of the source's short list standing in for a 13F holder index that could not be read. */
const INDEX_UNREAD = "holder index could not be read; short list";

/**
 * The footer's segment for the source's short list standing in for a 13F holder index that could not
 * be read: what the rows are, and when the list was read (`readAt`).
 */
function indexUnreadFooter(readAt: number | null, savedCopy: boolean, now = Date.now()): PaneFooterSegment {
  const when = !savedCopy && readAt !== null ? ` from ${footerTimeText(readAt, now)}` : "";
  return {
    id: "index-unread",
    // A picture of the rows cannot say they are not every filer.
    capture: true,
    title: "The 13F holder index could not be read: this is the short list of the largest holders, not every filer.",
    notice: tf("The 13F holder index could not be read: this is the short list{when} of the largest holders, not every filer.", { when }),
    parts: [{ text: `${INDEX_UNREAD}${when}`, tone: "warning" }],
    variants: [[{ text: `short list${when}`, tone: "warning" }]],
  };
}

export function HoldersView({ focused, width, height }: { focused: boolean; width: number; height: number }) {
  const { nativePaneChrome } = useUiCapabilities();
  const capture = usePaneCapture();
  const { symbol, ticker, financials } = usePaneTicker();
  const dataProvider = useAssetData();
  const scope = useCloudDisplayScope();
  const { createPaneFromTemplate } = usePluginAppActions();
  const [preferredView, setViewMode] = useCommandTab<ViewMode>(
    "holders",
    "viewMode",
    ["table", "chart", "13dg", "disclosures", "ccass"],
    "table",
  );
  const { sort: sortPreference, sortProps } = usePersistedTableSort<SortPreference>("sortPreference", DEFAULT_SORT, {
    firstDirection: (id) => (id === "holder" || id === "reportDate" ? "asc" : "desc"),
  });
  const [fundMatches, setFundMatches] = useState<Map<string, Holder13FMatch>>(() => new Map());
  const [fundMatching, setFundMatching] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const fundMatchAbortRef = useRef<AbortController | null>(null);
  const tableScrollRef = useRef<ScrollBoxRenderable | null>(null);

  const exchange = ticker?.metadata.exchange ?? "";
  const localListing = disclosureListing(symbol, exchange);
  const ccassTarget = hkCcassCode(symbol, exchange);
  const tabs = useMemo(
    () => holderTabs({ hasDisclosures: !!localListing, hasCcass: !!ccassTarget }),
    [ccassTarget, localListing],
  );
  const chosenView =
    (!localListing && preferredView === "disclosures") ||
    (!ccassTarget && preferredView === "ccass")
      ? "table"
      : preferredView;
  // The ticker a view was picked for: until one is, an HKEX line no 13F filer reports shows its CCASS custody.
  const [viewPickedFor, setViewPickedFor] = useState<string | null>(null);
  const savedCurrency = ticker?.metadata.currency ?? "";
  const issuerListing = useIssuerListing(ticker);
  const loadHolders = useMemo(() => symbol ? async (forceRefresh: boolean) => {
    if (!dataProvider) throw new Error("Holder data unavailable");
    return loadHolderData(dataProvider, symbol, exchange, forceRefresh ? { cacheMode: "refresh" } : undefined).catch((error: unknown) => {
      // The source has none: the pane says so, and abroad which filings were read, not the source's NO_DATA.
      throw isNoHoldersAnswer(error) ? new Error(noHoldersText(symbol, exchange, savedCurrency)) : error;
    });
  } : null, [dataProvider, exchange, savedCurrency, symbol]);
  const { data, loading, error, reload, updatedAt, savedAt } = useAsyncResource<HolderData>(loadHolders, {
    keepPreviousData: scope,
    initialData: () => scope && symbol && dataProvider?.getCachedQuery
      ? cachedValueForDisplay(dataProvider.getCachedQuery("getHolders", [symbol, exchange]).getSnapshot().result)
      : null,
    savedCopy: scope && dataProvider && symbol ? { key: ["holders", scope, dataProvider.id, symbol, exchange] } : null,
  });
  const noFilers = !!symbol && !!ccassTarget && !data && error === noHoldersText(symbol, exchange, savedCurrency);
  const viewMode: ViewMode = chosenView === "table" && noFilers && viewPickedFor !== symbol ? "ccass" : chosenView;
  const pickView = useCallback((value: ViewMode) => {
    setViewPickedFor(symbol ?? null);
    setViewMode(value);
  }, [setViewMode, symbol]);

  // A US line's 13F holders are every filer in the SEC holder index, paged
  // as fn 13F pages them and asked beside the source's short list, which
  // stands until the first page answers and whenever the index cannot be read.
  const indexTicker = indexHolderTicker(symbol, exchange);
  const loadIndexPage = useMemo(() => indexTicker
    ? ({ offset, signal }: PageRequest) => loadIndexedHolderPage(indexTicker, offset, signal)
    : null, [indexTicker]);
  const index = usePagedRows(loadIndexPage, {
    getId: (row) => row.cik,
    savedCopy: scope && indexTicker ? { key: ["indexed-holders", scope, symbol, exchange, indexTicker] } : null,
  });
  const base = data && indexHolderTicker(data.symbol) === indexTicker ? data : null;
  const indexed = index.rows.length > 0 && (!!base || !loading) && indexHolderTicker(symbol, exchange, base) != null;
  const indexPending = !!indexTicker && index.loading && index.rows.length === 0;
  // The index could not be read, as opposed to not listing the ticker: the source's short list stands in.
  const indexUnread = !!indexTicker && !indexed && index.error !== null && !isPermanentClientError(index.error);
  // Nor could the data service be reached, which every 13F name lookup would ask in turn.
  const serviceUnreached = indexUnread && isNetworkFailure(index.error);
  // Index rows take the source's price; the quote's only when the source gave none, sampled so ticks do not re-sort.
  // The rows follow the units in use, so a quote that is not the price used leaves them as they are.
  const quotePrice = useSampledValue(financials?.quote?.price, HOLDER_MARKET_CAP_SAMPLE_MS, symbol ?? "");
  const { price: unitPrice } = indexedHolderUnits(base, quotePrice);
  const listData = useMemo(() => {
    const first = index.pages[0];
    if (!indexed || !first || !indexTicker) return data;
    return withIndexedHolders(base, indexTicker, { ...first, rows: index.rows }, {
      ...(unitPrice != null ? { price: unitPrice } : {}),
    });
  }, [base, data, index.pages, index.rows, indexTicker, indexed, unitPrice]);

  // The values' own currency: dollars from the 13F filings on a London line, not its pence.
  const currency = holderValueCurrency(listData, ticker?.metadata.currency || "USD")!;
  // Dollars on a line priced in another currency (Alibaba's 9988) say USD, never a "$" read as Hong Kong dollars.
  const listingCurrency = listData?.currency?.trim() || ticker?.metadata.currency || currency;
  const currencyCode = currency !== listingCurrency;
  useTickerQuoteStream(ticker ? symbol : null, ticker, { surface: "detail", visible: false, weight: 30 });
  // Today's share count, which a 13D/13G report's own base is checked against.
  const sharesOutstanding = classSharesToday(financials);
  const sharesOutstandingAsOf = classSharesAsOf(financials);
  const rows = useMemo(() => buildRows(listData), [listData]);
  const shortListShown = indexUnread && rows.length > 0;
  const heldNote = useMemo(() => holderStakeFooterText(rows), [rows]);
  // A report of the view says so after its date, which is the short list's, as it says what HELD is on:
  // a capture's status line stands in for the footer, which carries both.
  const periodsDiffer = useMemo(() => holderPeriodsDiffer(rows), [rows]);
  // The quarter the holders reported for dates the report, as the footer's `as of` does (the SEC index's 13F quarter,
  // with the newer quarter it is not yet indexed for), unless the rows are of different periods.
  const reportPeriod = useMemo(() => holderReportDate(rows, listData?.asOf), [rows, listData?.asOf]);
  const quarterStatus = displayedHolderQuarter(indexed ? index.pages[0] : null, indexTicker, listData);
  const quarterNote = quarterFallbackText(quarterStatus);
  const mixedPeriodNote = periodsDiffer ? "latest period per holder" : null;
  const reportNotes = [quarterNote, mixedPeriodNote, shortListShown ? INDEX_UNREAD : null, heldNote].filter((note): note is string => !!note);
  useRemoteUiNode((reportNotes.length > 0 || reportPeriod || periodsDiffer) && viewMode !== "13dg" && viewMode !== "disclosures" && viewMode !== "ccass" ? {
    role: "report-freshness", label: "Holder list",
    getMetadata: () => ({
      // Worded as the 13F view words its holders (SEC_FILINGS): the filings' quarter, from SEC EDGAR, not a feed.
      ...(reportPeriod || periodsDiffer ? { status: SEC_FILINGS.status, basis: indexed ? "13F filings" : "holder filings", oldest: null } : {}),
      ...(reportPeriod ? { asOf: reportPeriod } : {}),
      ...(indexed ? { source: SEC_FILINGS.source } : {}),
      ...(reportNotes.length ? {
        note: reportNotes.join(" · "),
        noteVariants: [[quarterNote, mixedPeriodNote, shortListShown ? "short list" : null, heldNote].filter(Boolean).join(" · ")],
      } : {}),
    }),
  } : null);
  // The SEC index lists 13F filers only: a 13F mark on every row tells none apart, and Enter still opens each.
  const everyFund = rows.length > 1 && rows.every((row) => fundMatches.has(row.id));
  const sortedRows = useMemo(() => sortRows(rows, sortPreference), [rows, sortPreference]);
  // Change columns only when the source reports a change; otherwise every row would read as missing.
  const showChange = useMemo(() => hasHolderChanges(rows), [rows]);
  const showHeld = useMemo(() => holderStakesShown(rows), [rows]);
  const showPeriod = useMemo(() => holderPeriodShown(rows), [rows]);
  const baseColumns = useMemo(() => buildColumns(width, showChange, showHeld, { showPeriod, fitsColumns: nativePaneChrome }),
    [nativePaneChrome, showChange, showHeld, showPeriod, width]);
  const columns = useLocalizedColumns(baseColumns, "ownership");
  const selectedIdx = selectedId
    ? sortedRows.findIndex((row) => row.id === selectedId)
    : -1;
  const activeIdx = selectedIdx >= 0 ? selectedIdx : (sortedRows.length > 0 ? 0 : -1);

  // Fresh holders start from the top row.
  useEffect(() => { setSelectedId(null); }, [data]);

  useEffect(() => {
    if (selectedId && sortedRows.some((row) => row.id === selectedId)) return;
    setSelectedId(sortedRows[0]?.id ?? null);
  }, [selectedId, sortedRows]);

  // Keyed on the holder set itself: re-sorting or a ticking market cap must not
  // restart 25 two-request 13F lookups.
  useEffect(() => {
    fundMatchAbortRef.current?.abort();
    if (rows.length > 0 && rows.every((row) => row.cik)) {
      setFundMatches(cikMatches(rows));
      setFundMatching(false);
      return;
    }
    setFundMatches(new Map());
    // The source's rows are not matched while the index's may replace them, nor by a service that does not answer.
    if (rows.length === 0 || indexPending || serviceUnreached) {
      setFundMatching(false);
      return;
    }

    const controller = new AbortController();
    fundMatchAbortRef.current = controller;
    setFundMatching(true);
    loadHolder13FMatches(rows, controller.signal)
      .then((matches) => {
        if (fundMatchAbortRef.current !== controller) return;
        setFundMatches(matches);
      })
      // A holder that cannot be matched is left unmatched; anything else is logged.
      .catch(logFailure("holders.pane", "Matching holders to 13F filers failed"))
      .finally(() => {
        if (fundMatchAbortRef.current === controller) setFundMatching(false);
      });

    return () => {
      controller.abort();
      if (fundMatchAbortRef.current === controller) {
        fundMatchAbortRef.current = null;
      }
    };
  }, [indexPending, rows, serviceUnreached]);

  const selectedRow = activeIdx >= 0 ? sortedRows[activeIdx] ?? null : null;
  const selectedFundMatch = selectedRow ? fundMatches.get(selectedRow.id) ?? null : null;

  const openFundDetail = useCallback((row: HolderRow | null | undefined) => {
    if (!row) return;
    const match = fundMatches.get(row.id);
    if (!match) return;
    createPaneFromTemplate(THIRTEENF_TEMPLATE_ID, {
      arg: match.fundName,
      values: {
        cik: match.cik,
        query: match.fundName,
        tab: "search",
      },
    });
  }, [createPaneFromTemplate, fundMatches]);

  const toggleView = useCallback(() => {
    pickView(nextViewMode(viewMode, tabs));
  }, [pickView, viewMode, tabs]);

  const reloadIndex = index.reload;
  const refresh = useCallback(() => {
    reload();
    reloadIndex();
  }, [reload, reloadIndex]);
  const loadMoreFromScroll = useTableLoadMore(tableScrollRef, indexed && index.hasMore, index.loadMore);

  // Plain keys only: Cmd/Ctrl+Shift+R, S and O resize, share and pop out the pane.
  const handleKeyDown = useCallback((event: DataTableKeyEvent) => {
    if (handleRefreshKey(event, refresh, { stopPropagation: true })) return true;
    if (isPlainKey(event, "s")) {
      event.preventDefault?.();
      event.stopPropagation?.();
      toggleView();
      return true;
    }
    if (isPlainKey(event, "o", "enter", "return") && selectedFundMatch) {
      event.preventDefault?.();
      event.stopPropagation?.();
      openFundDetail(selectedRow);
      return true;
    }
    return false;
  }, [openFundDetail, refresh, selectedFundMatch, selectedRow, toggleView]);

  useShortcut((event) => {
    if (!focused || viewMode !== "chart") return;
    if (isPlainKey(event, "j", "down")) {
      event.preventDefault?.();
      event.stopPropagation?.();
      const nextIdx = Math.min((selectedIdx >= 0 ? selectedIdx : 0) + 1, sortedRows.length - 1);
      const nextRow = sortedRows[nextIdx];
      if (nextRow) setSelectedId(nextRow.id);
      return;
    }
    if (isPlainKey(event, "k", "up")) {
      event.preventDefault?.();
      event.stopPropagation?.();
      const nextIdx = Math.max((selectedIdx >= 0 ? selectedIdx : 0) - 1, 0);
      const nextRow = sortedRows[nextIdx];
      if (nextRow) setSelectedId(nextRow.id);
      return;
    }
    if (handleRefreshKey(event, refresh, { stopPropagation: true })) return;
    if (isPlainKey(event, "s")) {
      event.preventDefault?.();
      event.stopPropagation?.();
      toggleView();
      return;
    }
    if (isPlainKey(event, "o", "enter", "return") && selectedFundMatch) {
      event.preventDefault?.();
      event.stopPropagation?.();
      openFundDetail(selectedRow);
    }
  });

  const renderCell = useCallback((
    row: HolderRow,
    column: HolderColumn,
    _index: number,
    rowState: { selected: boolean },
  ): DataTableCell => {
    switch (column.id) {
      case "holder": {
        const color = rowState.selected ? colors.selectedText : colors.textBright;
        return holderNameCell(registeredName(row.name), { receipts: holderShareBasisMarker(row), fund: !everyFund && fundMatches.has(row.id) }, color, column.width);
      }
      case "value":
        return { text: formatMoneyCompact(row.value, currency, { code: currencyCode }), color: colors.text };
      case "shares":
        return { text: formatCompact(row.shares), color: colors.text };
      case "changeShares":
        return {
          text: formatSignedCompact(row.changeShares),
          color: row.changeShares != null ? priceColor(row.changeShares) : colors.textDim,
        };
      case "changePercent":
        return {
          text: formatHolderChangePercent(row.changePercent),
          color: row.changePercent != null ? priceColor(row.changePercent) : colors.textDim,
        };
      case "percentHeld":
        return {
          text: formatHolderOwnershipPercent(resolveHolderOwnershipPercent(row)),
          color: colors.textDim,
        };
      case "reportDate":
        return { text: displayDate(row.reportDate), color: colors.textDim };
    }
  }, [currency, currencyCode, everyFund, fundMatches]);

  // Holders read from the company's home line say whose; the SEC index's rows are the listing's own.
  useCompanyDataFooter(indexed ? null : listData?.companyFrom, viewMode !== "13dg" && viewMode !== "disclosures" && viewMode !== "ccass");
  // The 13D/G, disclosures and CCASS tabs register their own footers.
  usePaneFooter("holders", () => {
    if (viewMode === "13dg" || viewMode === "disclosures" || viewMode === "ccass") return null;
    const asOf = timestampFooterSegment("as-of", ownershipText("as of"), reportPeriod);
    if (asOf && getLanguage() === "zh-CN" && reportPeriod && /^\d{4}-\d{2}-\d{2}$/.test(reportPeriod)) {
      asOf.parts = [{ text: `${ownershipText("as of")} ${reportPeriod}`, tone: "muted" }];
      asOf.variants = [[{ text: reportPeriod, tone: "muted" }]];
    }
    return {
      info: [
        ...quarterFallbackFooter(quarterStatus),
        // One date only when every holder's row is of it; the PERIOD column dates each row.
        ...(periodsDiffer
          ? [{ id: "as-of", capture: true, parts: [{ text: ownershipText("latest period per holder"), tone: "muted" as const }] }]
          : asOf ? [asOf] : []),
        // The index's first page replaces the source's list, so it is loading too; a failed one leaves that list.
        ...loadingErrorFooterInfo(loading || (indexPending && !!data), listData ? error : null),
        ...(index.loadingMore ? [{ id: "loading-more", progress: true, parts: [{ text: ownershipText("loading more"), tone: "muted" as const }] }] : []),
        // A later page that failed keeps the rows loaded; scrolling asks for it again.
        ...(indexed && index.moreError && !index.loadingMore
          ? [{ id: "more-error", notice: t("More holders could not be loaded."), parts: [{ text: ownershipText("more holders could not be read"), tone: "warning" as const }] }]
          : []),
        ...(fundMatching ? [{ id: "fund-matching", parts: [{ text: ownershipText("13F matching"), tone: "muted" as const }] }] : []),
        ...(heldNote ? [{ id: "held", parts: [{ text: ownershipStakeNote(heldNote), tone: "muted" as const }] }] : []),
        ...(shortListShown ? [indexUnreadFooter(capture ? null : updatedAt, savedAt !== null)] : []),
      ],
      // The title-bar tabs (or the query bar inside Ticker Research) switch
      // views, so the footer only carries the fund action.
      hints: [
        // `f` is the filter key in sibling panes, so opening a fund uses `o`.
        ...(selectedFundMatch ? [{ id: "fund", key: "o", ...ownershipHint("Open 13F", "pen 13F"), onPress: () => openFundDetail(selectedRow) }] : []),
      ],
    };
  }, [capture, columns, data, error, fundMatching, heldNote, index.loadingMore, index.moreError, index.pages, indexed, indexPending, listData, loading, openFundDetail, periodsDiffer, reportPeriod, savedAt, selectedFundMatch, selectedRow, shortListShown, updatedAt, viewMode]);

  const selectView = useCallback((value: string) => pickView(value as ViewMode), [pickView]);
  // As a research tab, h/l move between research tabs; `s` switches the view.
  const inResearchTab = useInResearchTab();
  const { strip: tabStrip, rows: tabRows } = usePaneTabs({
    tabs,
    activeValue: viewMode,
    onSelect: selectView,
    focused,
    keyboardNavigation: !inResearchTab,
    compact: true,
    variant: "bare",
    queryBarWidth: width,
  });

  // Both views share one status; the treemap must not claim "no chartable
  // values" while the request is still in flight or the pane has no ticker.
  const statusTitle = !symbol
    ? ownershipText("No ticker selected.")
    : (loading || indexPending) && !listData
      ? ownershipText("Loading holders...")
      : !listData && error ? error : sortedRows.length === 0 ? ownershipText("No holders available") : null;
  const chartHeight = Math.max(1, height - tabRows - (nativePaneChrome ? 1 : 0));
  // A line abroad lists US 13F filers, not its own market's register: the table says so above the holders.
  const registerCaveat = listData && sortedRows.length > 0 ? nonUsHolderCaveat(exchange || listData.exchange, listData.currency ?? "USD") : null;
  // A report of the table (`fn DES D05:SGX --tab holders`) reads its rows, so it says the same above them.
  useRemoteUiNode(registerCaveat && viewMode === "table" ? { role: "report-notice", label: "Holder list", getMetadata: () => ({ text: registerCaveat }) } : null);

  // A list shorter than the table cannot scroll to load more, so it pages on
  // until it fills the table, as a scroll would; a failed page waits for one.
  const { hasMore: indexHasMore, loading: indexLoading, loadingMore: indexLoadingMore, moreError: indexMoreError, loadMore: loadMoreIndex } = index;
  useEffect(() => {
    if (viewMode !== "table" || !indexed || !indexHasMore || indexLoading || indexLoadingMore || indexMoreError) return;
    if (sortedRows.length < chartHeight + LOAD_MORE_ROWS) loadMoreIndex();
  }, [chartHeight, indexHasMore, indexLoading, indexLoadingMore, indexMoreError, indexed, loadMoreIndex, sortedRows.length, viewMode]);

  return (
    <Box flexDirection="column" width={width} height={height}>
      {nativePaneChrome ? tabStrip : tabStrip && <Box height={1} paddingX={1}>{tabStrip}</Box>}

      {viewMode === "table" ? (
        <DataTableView<HolderRow, HolderColumn>
          focused={focused}
          selection={{
            kind: "id",
            selectedId,
            getId: (row) => row.id,
            onChange: (id) => setSelectedId(id),
          }}
          onActivate={openFundDetail}
          onRootKeyDown={handleKeyDown}
          scrollRef={tableScrollRef}
          onBodyScrollActivity={loadMoreFromScroll}
          resetScrollKey={data?.symbol}
          rootWidth={width}
          columns={columns}
          columnDropOrder={HOLDER_COLUMN_DROP_ORDER}
          items={sortedRows}
          {...sortProps}
          getItemKey={(row) => row.id}
          renderCell={renderCell}
          selectedTextOverridesCellColor
          emptyStateTitle={statusTitle ?? ownershipText("No holders available")}
          rootBefore={registerCaveat ? <Box paddingX={1}><Notice tone="muted">{registerCaveat}</Notice></Box> : undefined}
        />
      ) : viewMode === "disclosures" && localListing ? (
        <OwnershipDisclosureView listing={localListing} focused={focused} width={width} onCycle={toggleView} />
      ) : viewMode === "ccass" && ccassTarget ? (
        <CcassStockView code={ccassTarget.code} viaAdr={ccassTarget.viaAdr} focused={focused} width={width} onCycle={toggleView} />
      ) : viewMode === "13dg" ? (
        <BeneficialOwnersView
          focused={focused}
          width={width}
          symbol={symbol ?? null}
          listing={issuerListing}
          holderRows={rows}
          fundMatches={fundMatches}
          sharesOutstanding={sharesOutstanding}
          sharesOutstandingAsOf={sharesOutstandingAsOf}
          onCycleView={toggleView}
          onRefreshHolders={refresh}
        />
      ) : (
        <HoldersTreemap
          rows={sortedRows}
          emptyStateTitle={statusTitle ?? undefined}
          width={width}
          height={chartHeight}
          selectedId={selectedId}
          onSelect={(row) => setSelectedId(row.id)}
          onActivate={openFundDetail}
          currency={currency}
          currencyCode={currencyCode}
        />
      )}
    </Box>
  );
}
