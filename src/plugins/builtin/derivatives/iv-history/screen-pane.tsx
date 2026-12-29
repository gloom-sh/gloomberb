import { useCustomTickerList } from "../../shared/pane-ticker-list";
import { parsePublicTickerKey } from "../../../../utils/exchanges";
import { MISSING_VALUE } from "../../../../utils/format";
import { useCallback, useMemo, useState } from "react";
import { DataTableView, PaneStatusBody, QueryBar, usePaneFooter, usePaneNoticeFooter, type DataTableCell, type DataTableColumn, type DataTableKeyEvent } from "../../../../components";
import { useTableSort } from "../../../../components/data-table/table-pane";
import { usePaneResource } from "../../shared/pane-resource";
import { useCloudDisplayScope } from "../../../../api-client/plan-access";
import { usePaneCollection, usePaneSettingValue, usePluginAppActions, useTickers } from "../../../../public/react";
import { useThemeColors } from "../../../../theme/theme-context";
import type { PaneProps } from "../../../../types/plugin";
import { Box, Text, useUiCapabilities } from "../../../../ui";
import { wrapTextLines } from "../../../../utils/text-wrap";
import { compareSortValues, type SortDirection } from "../../../../utils/sort-values";
import { loadIvScreen, loadScreenVolatilities, type ScreenHv } from "./client";
import { loadLatestCloseSurfaceAtmIv } from "../vol-surface/stored";
import { useTickerColumn } from "../../shared/column-fit";
import { formatPoints, formatRank, formatSpot, formatVol, readingLabel, readingValue, sharedDates, shortDate, vcaDefinitions, verdictLabel } from "./format";
import { VCA_CLOSE_SURFACE_FALLBACK_LIMIT, VCA_LIMIT, projectRichCheap, readingSource, type RichCheapDates, type RichCheapRow, richCheapDates, type ScreenCloseSurfaceFallback, screenCloseSurfaceCapNote, screenPaneNotices, type VcaPreset } from "./model";
import { vcaUniverse } from "./universe";
import { MovedTickerState } from "../../../../components/layout/pane/ticker-fate-gate";
import { TICKER_LIST_SEPARATOR } from "../../../../tickers/list";
import type { MovedTickerChange } from "../../../../tickers/ticker-changes";
import { resolveOptionScreenListings } from "../../../../market-data/options-listings";
import { usListingsOnlyNote } from "../../../../utils/sec";
import { logFailure } from "../../../../utils/log-failure";
import { useAssetData } from "../../../runtime";

type SortId = Exclude<keyof RichCheapRow, "stale" | "riskReversalFullYear">;
const HV_WINDOW = 20;
/** Pane borders and the footer's own padding. */
const FOOTER_MARGIN = 6;
const VCA_COLUMNS: DataTableColumn[] = [
  { id: "symbol", label: "Symbol", width: 8, align: "left" },
  { id: "iv30", label: "IV30", width: 7, align: "right",
    title: "30-day at-the-money implied volatility. VIX usually reads higher: it takes the whole SPX strike strip, skew included." },
  { id: "date", label: "As of", width: 12, align: "left" },
  { id: "spot", label: "Spot", width: 9, align: "right" },
  { id: "rank", label: "IVR", width: 5, align: "right", title: "IV30 between its lowest and highest of the past 52 weeks" },
  { id: "percentile", label: "IVP", width: 5, align: "right", title: "Share of the past 52 weeks with a lower IV30" },
  { id: "verdict", label: "Rich/Cheap", width: 11, align: "left" },
  { id: "iv1y", label: "IV1Y", width: 7, align: "right" },
  { id: "iv1yPercentile", label: "IVP1Y", width: 6, align: "right" },
  { id: "termSlope", label: "30-90", width: 7, align: "right", title: "IV30 minus IV90" },
  { id: "riskReversal", label: "25D RR", width: 9, align: "right",
    title: "30-day 25-delta call IV minus 25-delta put IV, in vol points. Positive: calls are richer." },
  { id: "riskReversalPercentile", label: "RR pctl", width: 8, align: "right" },
  { id: "skewDate", label: "RR as of", width: 12, align: "right" },
  { id: "hv", label: `HV${HV_WINDOW}`, width: 7, align: "right" },
  { id: "hvDate", label: "HV as of", width: 9, align: "right" },
  { id: "ivHv", label: "IV/HV", width: 6, align: "right", title: `IV30 over the HV${HV_WINDOW} of the same date` },
];
/**
 * What a narrow desktop pane gives up first. The verdict rests on IV30 against
 * its own year (IVR, IVP) and against realized (HV, IV/HV), each with its
 * date, so those stay; the spot, the one-year tenor and the skew go first. A
 * figure and its date are one set: they leave together, and both stay while
 * the table is sorted by either. The risk reversal and its percentile are each
 * as of the skew's date, so where the pane draws that date the three are one
 * set, and neither figure is left beside the IV's "As of". Where every date
 * agrees and the pane draws none, the percentile leaves before the reversal.
 */
const VCA_COLUMN_DROP_ORDER = ["spot", "iv1yPercentile", "iv1y", ["riskReversalPercentile", "skewDate"], ["riskReversal", "skewDate"], "termSlope",
  ["hv", "hvDate", "ivHv"]] as const;

/**
 * The columns the screen draws for its rows. A date every row shares moves to
 * the footer; a column no row fills, or whose dates agree with the row's own,
 * is left out.
 */
const rowSymbol = (row: RichCheapRow) => row.symbol;
function vcaColumns(rows: readonly RichCheapRow[], dates: RichCheapDates = richCheapDates(rows)): DataTableColumn[] {
  // A close solved from quote midpoints or close surface names itself, which a date alone has no room for.
  const dateWidth = rows.some((row) => {
    if (row.stale) return false;
    const source = readingSource(row.method, row.basis);
    return source === "close mid" || source === "close surface";
  }) ? 20 : 12;
  return VCA_COLUMNS.filter((column) => {
    switch (column.id) {
      case "date": return !dates.reading;
      case "iv1y": return rows.some((row) => row.iv1y != null);
      case "iv1yPercentile": return rows.some((row) => row.iv1yPercentile != null);
      case "riskReversal": return rows.some((row) => row.riskReversal != null);
      case "riskReversalPercentile": return rows.some((row) => row.riskReversalPercentile != null);
      case "skewDate": return dates.skewApart;
      case "hvDate": return dates.hvApart;
      default: return true;
    }
  }).map((column) => column.id === "date" ? { ...column, width: dateWidth } : column);
}

export function IvScreenPane({ paneId, width, height, focused }: PaneProps) {
  const colors = useThemeColors();
  const { nativePaneChrome } = useUiCapabilities();
  const [scope, setScope] = usePaneSettingValue("scope", "etfs");
  const [symbolsText, setSymbolsText] = usePaneSettingValue("symbols", "");
  const [symbolsActive, setSymbolsActive] = useState(false);
  const { collectionId } = usePaneCollection();
  const tickers = useTickers();
  const assetData = useAssetData();
  const { createPaneFromTemplate } = usePluginAppActions();
  const universe = useMemo(() => vcaUniverse(scope, symbolsText, collectionId, [...tickers.values()]), [scope, symbolsText, collectionId, tickers]);
  const key = universe.instruments.map(({ symbol, exchange }) => exchange ? `${symbol}:${exchange}` : symbol).join(",");
  const [hv, setHv] = useState<Map<string, ScreenHv | null>>(new Map());
  const [closeSurfaces, setCloseSurfaces] = useState<Map<string, ScreenCloseSurfaceFallback | null>>(new Map());
  const [surfaceCapNote, setSurfaceCapNote] = useState<string | null>(null);
  // Symbols whose company moved: their rows have no HV and the footer says where each company went.
  const [moved, setMoved] = useState<Array<{ symbol: string; change: MovedTickerChange }>>([]);
  const loader = useCallback(async (_force: boolean, signal: AbortSignal) => {
    const listings = scope === "custom" ? await resolveOptionScreenListings(universe.instruments, assetData) : universe.instruments;
    signal.throwIfAborted();
    const refused: string[] = [];
    const covered = new Map(listings.flatMap((instrument) => {
      const { symbol, exchange } = instrument;
      const note = usListingsOnlyNote("Implied volatility", symbol, exchange);
      if (note) refused.push(note);
      return note ? [] : [[symbol, instrument] as const];
    }));
    const instruments = [...covered.values()];
    const payload = instruments.length ? await loadIvScreen(instruments.map(({ symbol }) => symbol), { signal })
      : { version: 1 as const, asOf: "", rows: [] };
    signal.throwIfAborted();
    setHv(new Map());
    setCloseSurfaces(new Map());
    setSurfaceCapNote(null);
    setMoved([]);
    if (instruments.length) {
      const allNeedsSurface = projectRichCheap(payload.rows).filter((row) => row.iv30 == null || row.stale);
      const needsSurface = allNeedsSurface.slice(0, VCA_CLOSE_SURFACE_FALLBACK_LIMIT);
      setSurfaceCapNote(screenCloseSurfaceCapNote(allNeedsSurface.length));
      if (needsSurface.length) {
        const today = new Date().toISOString().slice(0, 10);
        void Promise.all(needsSurface.map(async (row) => {
          const atm = await loadLatestCloseSurfaceAtmIv(row.symbol, { targetDays: 30, today, signal });
          if (!signal.aborted && atm) {
            setCloseSurfaces((previous) => new Map(previous).set(row.symbol, { value: atm.value, sessionDate: atm.sessionDate, spot: atm.spot }));
          }
        })).catch(logFailure("iv-history.screen-pane", "Load close surface ATM IV fallback failed"));
      }
    }
    if (instruments.length) void loadScreenVolatilities(instruments, Promise.resolve(payload.rows), HV_WINDOW, { signal,
      onValue: (symbol, value) => { if (!signal.aborted) setHv((previous) => new Map(previous).set(symbol, value)); },
      onFates: (fates) => {
        const changes = [...fates].flatMap(([symbol, fate]) => fate.moved ? [{ symbol, change: fate.moved }] : []);
        if (changes.length === 0) return;
        setMoved(changes);
        setHv((previous) => {
          const next = new Map(previous);
          for (const change of changes) next.set(change.symbol, null);
          return next;
        });
      } });
    return { ...payload, refused, allRefused: !instruments.length };
  }, [key, scope, assetData]);
  const access = useCloudDisplayScope();
  const resource = usePaneResource(access && universe.instruments.length ? loader : null, {
    focused,
    refreshKey: false,
    savedCopy: access ? { key: ["iv-screen", access, key] } : null,
  });
  const { sort, sortProps } = useTableSort<{ columnId: SortId; direction: SortDirection }>({ columnId: "percentile", direction: "desc" }, { firstDirection: "desc" });
  const rows = useMemo(() => {
    const projected = projectRichCheap(resource.data?.rows ?? [], hv, closeSurfaces);
    return projected.sort((left, right) => compareSortValues(left[sort.columnId], right[sort.columnId], sort.direction));
  }, [resource.data, hv, closeSurfaces, sort]);
  const dates = useMemo(() => richCheapDates(rows), [rows]);
  const hasSkew = useMemo(() => rows.some((row) => row.riskReversal != null), [rows]);
  const shownColumns = useMemo(() => vcaColumns(rows, dates), [rows, dates]);
  // A listing longer than the column shows whole where the pane is wider than the table.
  const columns = useTickerColumn(shownColumns, rows, rowSymbol, width, "symbol");
  const [selected, setSelected] = useState<string | null>(null);
  const coverageNotices = useMemo(() => screenPaneNotices(rows), [rows]);
  // One symbol to screen whose company moved has nothing to show but where it went, as a ticker's panes say.
  const movedOnly = universe.instruments.length === 1 && moved[0]?.symbol === universe.instruments[0]!.symbol ? moved[0]!.change : null;
  const refusal = resource.data?.allRefused ? resource.data.refused.join(" ") : undefined;
  const notices = [universe.error, resource.error, ...(!refusal ? resource.data?.refused ?? [] : []),
    ...(movedOnly ? [] : [...moved.map((entry) => entry.change.note), ...coverageNotices, surfaceCapNote])]
    .filter((value): value is string => !!value);
  usePaneNoticeFooter({ registrationId: "iv-screen-notices", notices, focused });
  const openHistory = (row: RichCheapRow) => createPaneFromTemplate("iv-history-pane", { symbol: row.symbol });
  // The full wording gives way to the short form in a pane too narrow to show the rank date.
  const fullDatesText = useMemo(() => sharedDates(dates).join(" · "), [dates]);
  const datesText = fullDatesText.length + FOOTER_MARGIN > width ? sharedDates(dates, true).join(" · ") : fullDatesText;
  usePaneFooter("iv-screen", () => ({ info: [
    ...(resource.loading ? [{ id: "loading", progress: true, parts: [{ text: "loading", tone: "muted" as const }] }] : []),
    ...(datesText ? [{ id: "dates", parts: [{ text: datesText, tone: "muted" as const }] }] : []),
  ] }), [resource.loading, datesText]);
  const handleKey = (event: DataTableKeyEvent): boolean => {
    if (event.ctrl || event.alt || event.meta || event.name !== "r") return false;
    resource.reload();
    event.preventDefault?.(); event.stopPropagation?.(); return true;
  };
  const cell = (row: RichCheapRow, id: string): DataTableCell => {
    switch (id) {
      case "symbol": return { text: row.symbol, listing: row.symbol, color: colors.textBright };
      case "iv30": return { text: formatVol(row.iv30), color: row.stale ? colors.textDim : colors.text };
      case "spot": return { text: formatSpot(row.spot), color: colors.textDim };
      case "date": return { text: row.date ? readingLabel(row.date, row.method, true, { basis: row.basis, stale: row.stale })
        : row.status === "queued" || row.status === "backfilling" ? row.status : row.warning ? "not collected" : MISSING_VALUE,
        // The export keeps the ISO day with the words beside it: a stale reading or a close solved from midpoints says so there too.
        ...(row.date ? { value: readingValue(row.date, row.method, true, { basis: row.basis, stale: row.stale }) } : {}), color: row.stale ? colors.warning : colors.textDim };
      case "rank": return { text: formatRank(row.rank) };
      case "percentile": return { text: formatRank(row.percentile) };
      case "verdict": return { text: verdictLabel(row.verdict), color: row.verdict === "rich" ? colors.negative : row.verdict === "cheap" ? colors.positive : colors.textDim };
      case "iv1y": return { text: formatVol(row.iv1y) };
      case "iv1yPercentile": return { text: formatRank(row.iv1yPercentile) };
      case "termSlope": return { text: formatPoints(row.termSlope), color: row.termSlope != null && row.termSlope > 0 ? colors.negative : colors.text };
      case "riskReversal": return { text: formatPoints(row.riskReversal) };
      case "riskReversalPercentile": return { text: formatRank(row.riskReversalPercentile) };
      case "skewDate": return { text: row.skewDate ? readingLabel(row.skewDate, row.skewMethod, true) : MISSING_VALUE, ...(row.skewDate ? { value: readingValue(row.skewDate, row.skewMethod, true) } : {}), color: colors.textDim };
      case "hv": return { text: hv.has(row.symbol) ? formatVol(row.hv) : "..." };
      case "hvDate": return { text: row.hvDate ? shortDate(row.hvDate) : MISSING_VALUE, ...(row.hvDate ? { value: row.hvDate } : {}), color: colors.textDim };
      case "ivHv": return { text: row.ivHv == null ? MISSING_VALUE : row.ivHv.toFixed(2) };
      default: return { text: "" };
    }
  };
  const custom = scope === "custom";
  const selectedSymbol = rows.find((row) => row.symbol === selected)?.symbol ?? rows[0]?.symbol;
  const named = [...new Set(symbolsText.toUpperCase().split(TICKER_LIST_SEPARATOR).filter(Boolean))];
  useCustomTickerList(custom && !symbolsActive ? {
    symbols: named, maximum: VCA_LIMIT,
    selected: named.find((entry) => parsePublicTickerKey(entry).symbol === selectedSymbol),
  } : null);
  // What the figures are: each header says it on the desktop and the web; the terminal has no hover, so it stays under the table.
  const definitions = useMemo(() => nativePaneChrome ? []
    : vcaDefinitions({ skew: hasSkew }).flatMap((line) => wrapTextLines(line, Math.max(1, width - 2))), [hasSkew, nativePaneChrome, width]);
  return <Box width={width} height={height} flexDirection="column" overflow="hidden">
    <QueryBar width={width} filters={[
      { id: "universe", label: "Universe", value: VCA_SCOPE_OPTIONS.some((option) => option.value === scope) ? scope : "etfs",
        options: VCA_UNIVERSE_OPTIONS, onChange: setScope },
      ...(custom ? [{ id: "symbols", kind: "text" as const, label: "Symbols", value: symbolsText, placeholder: "AAPL, MSFT, SPY",
        width: SYMBOLS_FIELD_WIDTH, debounceMs: SYMBOLS_DEBOUNCE_MS, focused, active: symbolsActive, onActiveChange: setSymbolsActive,
        onChange: setSymbolsText }] : []),
    ]} />
    {movedOnly ? <MovedTickerState change={movedOnly} paneId={paneId} /> : <PaneStatusBody subject="volatility rich/cheap" loading={resource.loading && !resource.data}
      empty={!!refusal} emptyTitle={refusal} error={universe.error && !universe.instruments.length ? universe.error : !resource.data ? resource.error : null}>
      <DataTableView<RichCheapRow> focused={focused && !symbolsActive} columns={columns} columnDropOrder={VCA_COLUMN_DROP_ORDER} items={rows} rootWidth={width}
        rootHeight={Math.max(2, height - 1 - definitions.length)}
        getItemKey={(row) => row.symbol} emptyStateTitle="No symbols to screen."
        {...sortProps}
        selection={{ kind: "id", selectedId: selectedSymbol ?? "", getId: (row) => row.symbol, onChange: (id) => setSelected(id) }}
        onActivate={openHistory} onRootKeyDown={handleKey}
        getExportMetadata={() => [["universe", universe.label], ["as of", fullDatesText || undefined],
          ["IV", "30-day ATM, annualized"], ["IV1Y", "one-year ATM, annualized"], ["rank window", "prior 52 weeks of trade-close readings"], ["HV", `${HV_WINDOW}-session close-to-close`]]}
        renderCell={(row, column) => cell(row, column.id)} />
      {definitions.length > 0 ? (
        <Box flexDirection="column" paddingX={1} height={definitions.length} flexShrink={0}>
          {definitions.map((line, index) => <Text key={index} fg={colors.textDim}>{line}</Text>)}
        </Box>
      ) : null}
    </PaneStatusBody>}
  </Box>;
}

export const VCA_SCOPE_OPTIONS = [
  { value: "etfs", label: "Index and sector ETFs" },
  { value: "megacaps", label: "US mega caps" },
  { value: "collection", label: "Linked watchlist or portfolio" },
  { value: "custom", label: "Custom symbols" },
] as const satisfies ReadonlyArray<{ value: VcaPreset | "collection" | "custom"; label: string }>;
/** The bar's menu keeps the settings wording; its trigger uses the short form. */
const VCA_UNIVERSE_SHORT: Record<(typeof VCA_SCOPE_OPTIONS)[number]["value"], string> = {
  etfs: "ETFs", megacaps: "Mega caps", collection: "Linked list", custom: "Custom",
};
const VCA_UNIVERSE_OPTIONS = VCA_SCOPE_OPTIONS.map((option) => ({ ...option, short: VCA_UNIVERSE_SHORT[option.value] }));
const SYMBOLS_FIELD_WIDTH = 24;
/** Symbols apply once typing pauses, so a half-typed ticker does not start a screen. */
const SYMBOLS_DEBOUNCE_MS = 700;
