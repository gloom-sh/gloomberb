import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { matchesNavigationKey, useKeybindings } from "../../../../../app/keybindings";
import {
  Button,
  DataTableView,
  DialogFrame,
  FieldLabel,
  Notice,
  SectionHeading,
  SegmentedControl,
  Spinner,
  type DataTableCell,
  type DataTableColumn,
} from "../../../../../components";
import { DialogActions } from "../../../../../components/ui/dialog-actions";
import { fitDialogWidth } from "../../../../../components/ui/frame";
import { t, tf } from "../../../../../i18n";
import { formatMarketQuantity } from "../../../../../market-data/market/format";
import {
  holdingComparisons,
  morePositionsLine,
  moreSkippedLine,
  partitionKeptHoldings,
  PREVIEW_ROWS_SHOWN,
  positionsImportCost,
  positionsImportShares,
  savedHoldingCost,
  positionsImportShowsCurrency,
  positionsImportStatus,
} from "../../../../../portfolio/positions-import/describe";
import type { PositionsFile } from "../../../../../portfolio/positions-import/parse";
import {
  buildPositionsImportPlan,
  replaceRefusal,
  summarizePositionsImport,
  type PositionsImportChoice,
  type PositionsImportMode,
  type PositionsImportPlan,
  type PositionsImportRow,
} from "../../../../../portfolio/positions-import/plan";
import { useViewport } from "../../../../../react/input";
import { useThemeColors } from "../../../../../theme/theme-context";
import type { Portfolio, TickerRecord } from "../../../../../types/ticker";
import { Box, ScrollBox, Text, useUiCapabilities, type ScrollBoxRenderable } from "../../../../../ui";
import { useDialogKeyboard, type PromptContext } from "../../../../../ui/dialog";
import { errorMessage } from "../../../../../utils/errors";
import { logFailure } from "../../../../../utils/log-failure";
import { canonicalExchange, displayTickerKey } from "../../../../../utils/exchanges";
import { portfolioExchange } from "../../../../../portfolio/display-ticker";
import { isPlainKey } from "../../../../../utils/keyboard";
import { wrapTextLines } from "../../../../../utils/text-wrap";
import type { PositionSymbolLookup } from "./lookup";
import { displayWidth, MISSING_VALUE } from "../../../../../utils/format";
import type { SavedHolding, SkippedFileRow } from "../../../../../portfolio/positions-import/rows";

const chooseFailed = logFailure("portfolio-list.positions-import", "Choose listings failed");

/** The body's width in cells: the positions table's six columns and a name that reads. */
export const POSITIONS_IMPORT_DIALOG_COLUMNS = 88;
/** Border and padding the terminal dialog draws around its content. */
const TERMINAL_DIALOG_INSET = 6;
/** The terminal body's scrollbar and the gap before it. */
const TERMINAL_SCROLLBAR_COLUMNS = 2;
/** Rows the terminal dialog spends outside the scrolling body: frame, title, subtitle, key line, buttons. */
const TERMINAL_CHROME_ROWS = 4 + 3 + 2 + 2;
const DESKTOP_MAX_HEIGHT = "calc(100vh - 50px)";

/** Where the positions go: a new portfolio, or the existing one merged into or replaced. */
export type PositionsImportTarget = "new" | PositionsImportMode;

export interface PositionsImportPreview {
  file: PositionsFile;
  /** Where the positions come from, after "from": "the Fidelity positions export", "holdings.csv". */
  source: string;
  /** The portfolio a new import makes. */
  newPortfolio: Portfolio;
  watchlists: { id: string; name: string }[];
  /** A manual portfolio the import can merge into or replace, with what it holds; null offers only a new one. */
  existing: { portfolio: Portfolio; displayName: string; holdings: TickerRecord[] } | null;
  initialTarget: PositionsImportTarget;
  baseCurrency: string;
}

/** What a replace asks before it saves. */
export interface PositionsImportConfirmation {
  title: string;
  body: string[];
  confirmLabel: string;
}

export interface PositionsImportDialogProps extends PromptContext<boolean> {
  preview: PositionsImportPreview;
  lookUp: () => Promise<PositionSymbolLookup>;
  /** Asks before a replace removes what the portfolio holds; true goes ahead. */
  confirm: (request: PositionsImportConfirmation) => Promise<boolean>;
  /** Saves the plan; a throw is shown in the dialog, which stays open. */
  commit: (plan: PositionsImportPlan, lookup: PositionSymbolLookup, target: PositionsImportTarget) => Promise<void>;
  /** Asks which listing a position is: one of its options, null to skip it, undefined to stop asking. */
  pickListing: (choice: PositionsImportChoice) => Promise<TickerRecord | null | undefined>;
}

type PositionColumn = DataTableColumn & { id: "ticker" | "name" | "shares" | "cost" | "currency" | "bought" | "status" };
type HoldingColumn = DataTableColumn & { id: "key" | "shares" | "lots" | "cost" | "source" | "watchlists" };
type SkippedColumn = DataTableColumn & { id: "line" | "row" | "reason" };
type ChoiceColumn = DataTableColumn & { id: "line" | "row" | "name" | "shares" | "listing" };

function positionsCount(count: number): string {
  return count === 1 ? t("1 position") : tf("{count} positions", { count });
}

/** The line over the table: what the import does, as `portfolio import` heads its table. */
function planHeadline(plan: PositionsImportPlan, target: PositionsImportTarget, portfolioName: string): string {
  const summary = summarizePositionsImport(plan);
  const count = positionsCount(plan.rows.length);
  if (target === "new") return tf("Creates portfolio \"{name}\" with {count}.", { name: portfolioName, count });
  if (target === "replace" && summary.removed > 0) {
    return tf("Replaces the holdings of \"{name}\" with {count}, removing {removed}.", { name: portfolioName, count, removed: summary.removed });
  }
  if (summary.updated === 0 && summary.added === 0) return t("All positions already match the file.");
  if (summary.updated === 0 && summary.added === plan.rows.length) return tf("Adds {count} to \"{name}\".", { name: portfolioName, count });
  if (summary.added === 0 && summary.updated === plan.rows.length) return tf("Updates {count} in \"{name}\".", { name: portfolioName, count });
  return tf("Imports {count} into \"{name}\": {added} new, {updated} updated.", {
    name: portfolioName, count: positionsCount(summary.added + summary.updated), added: summary.added, updated: summary.updated,
  });
}

function tableRows(count: number): number {
  return count + 1;
}

function tickerList(tickers: readonly TickerRecord[]): string {
  return tickers.map((ticker) => ticker.metadata.ticker).join(", ");
}

function removedLine(tickers: readonly TickerRecord[]): string {
  return tf("Removes {tickers}: not in the file.", { tickers: tickerList(tickers) });
}

/** A replace leaves these as they are: skipped rows or holdings whose saved exchange cannot be read. */
function keptLines(tickers: readonly TickerRecord[]): string[] {
  const { skipped, malformed } = partitionKeptHoldings(tickers);
  const lines: string[] = [];
  if (skipped.length > 0) {
    lines.push(skipped.length === 1
      ? tf("Keeps {ticker}: the file lists it on a skipped row.", { ticker: tickerList(skipped) })
      : tf("Keeps {tickers}: the file lists them on a skipped row.", { tickers: tickerList(skipped) }));
  }
  if (malformed.length > 0) {
    lines.push(malformed.length === 1
      ? tf("Keeps {ticker}: its saved exchange can't be read, so the import can't tell whether the file lists it. Remove it by hand if you no longer hold it.", { ticker: tickerList(malformed) })
      : tf("Keeps {tickers}: their saved exchanges can't be read, so the import can't tell whether the file lists them. Remove them by hand if you no longer hold them.", { tickers: tickerList(malformed) }));
  }
  return lines;
}

function lotWarnings(plan: PositionsImportPlan): string[] {
  const warnings: string[] = [];
  for (const row of plan.rows) {
    if (row.unchanged) continue;
    const ticker = row.ticker.metadata.ticker;
    if (row.heldLots > 1) warnings.push(tf("{ticker} combines {count} lots into one position.", { ticker, count: row.heldLots }));
    if (row.costFxAction === "reset") warnings.push(tf("{ticker} clears recorded purchase FX.", { ticker }));
    if (row.costFx) {
      const terms = { ticker, rate: String(row.costFx.rate), into: row.costFx.currency, from: row.currency };
      warnings.push(row.costFxAction === "blend"
        ? tf("{ticker} combines purchase FX rates at {rate} {into} per {from}.", terms)
        : tf("{ticker} keeps purchase FX at {rate} {into} per {from}.", terms));
    }
  }
  return warnings;
}

/** The second step of a replace: what the portfolio holds after it, and what it loses. */
function replaceConfirmation(plan: PositionsImportPlan, portfolioName: string, heldCount: number, warnings: string[]): PositionsImportConfirmation {
  const held = heldCount === 1 ? t("1 ticker") : tf("{count} tickers", { count: heldCount });
  return {
    title: tf("Replace {name}?", { name: portfolioName }),
    body: [
      tf("\"{name}\" holds {held}. After the replace it holds the file's {count}.", { name: portfolioName, held, count: positionsCount(plan.rows.length) }),
      ...plan.removed.length > 0 ? [removedLine(plan.removed)] : [],
      ...warnings,
      ...keptLines(plan.kept),
    ],
    confirmLabel: t("Replace"),
  };
}

/**
 * The preview of a positions import: what each of the file's positions becomes, what is left out and
 * why, and, for a portfolio that exists, whether the file merges into it or replaces it.
 */
export function PositionsImportDialog({ resolve, dialogId, preview, lookUp, confirm, commit, pickListing }: PositionsImportDialogProps) {
  const colors = useThemeColors();
  const { nativePaneChrome: desktop } = useUiCapabilities();
  const viewport = useViewport();
  const scrollRef = useRef<ScrollBoxRenderable | null>(null);
  const [lookup, setLookup] = useState<PositionSymbolLookup | null>(null);
  const [lookupError, setLookupError] = useState<string | null>(null);
  const [target, setTarget] = useState<PositionsImportTarget>(preview.initialTarget);
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  // The listings chosen for positions that trade in several places, by their lookup key; null skips one.
  const [picks, setPicks] = useState<ReadonlyMap<string, TickerRecord | null>>(() => new Map());
  const [choosing, setChoosing] = useState(false);

  useEffect(() => {
    let live = true;
    lookUp().then(
      (result) => { if (live) setLookup(result); },
      (error: unknown) => { if (live) setLookupError(errorMessage(error, t("Could not complete that action."))); },
    );
    return () => { live = false; };
  }, [lookUp]);

  const portfolio = target === "new" || !preview.existing ? preview.newPortfolio : preview.existing.portfolio;
  const portfolioName = target === "new" || !preview.existing ? portfolio.name : preview.existing.displayName;
  const plan = useMemo(() => lookup ? buildPositionsImportPlan({
    file: preview.file,
    resolutions: lookup.resolutions,
    zeroSummaryResolutions: lookup.zeroSummaryResolutions,
    portfolio,
    watchlists: preview.watchlists,
    holdings: target === "new" ? [] : preview.existing?.holdings ?? [],
    mode: target === "replace" ? "replace" : "merge",
    baseCurrency: preview.baseCurrency,
    picks,
  }) : null, [lookup, picks, portfolio, preview, target]);
  const heldCount = preview.existing?.holdings.length ?? 0;
  const refusal = plan?.error ?? (plan && target === "replace" ? replaceRefusal(plan) : null);
  const ready = !!plan && plan.rows.length > 0 && !refusal && !busy && !confirming && !choosing;
  const unchosen = plan?.choices.filter((choice) => choice.picked === undefined).length ?? 0;

  // Asks for each listing not chosen yet, or for every one again once all are; Esc in one stops there.
  const chooseListings = useCallback(async () => {
    if (!plan || plan.choices.length === 0 || busy || confirming || choosing) return;
    const open = plan.choices.filter((choice) => choice.picked === undefined);
    setChoosing(true);
    setSaveError(null);
    try {
      let next = picks;
      for (const choice of open.length > 0 ? open : plan.choices) {
        const picked = await pickListing(choice);
        if (picked === undefined) break;
        next = new Map(next).set(choice.key, picked);
        setPicks(next);
      }
    } catch (error) {
      setSaveError(errorMessage(error, t("Could not complete that action.")));
    } finally {
      setChoosing(false);
    }
  }, [busy, choosing, confirming, pickListing, picks, plan]);

  const submit = useCallback(async () => {
    if (!plan || !lookup || !ready) return;
    setSaveError(null);
    const warnings = lotWarnings(plan);
    if (target === "replace" || plan.rows.some((row) => !row.unchanged && (row.heldLots > 1 || row.costFxAction === "reset"))) {
      setConfirming(true);
      let sure = false;
      try {
        sure = await confirm(target === "replace" ? replaceConfirmation(plan, portfolioName, heldCount, warnings) : {
          title: tf("Update holdings in {name}?", { name: portfolioName }),
          body: warnings,
          confirmLabel: t("Apply"),
        });
      } catch (error) {
        setSaveError(errorMessage(error, t("Could not complete that action.")));
      } finally {
        setConfirming(false);
      }
      if (!sure) return;
    }
    setBusy(true);
    try {
      await commit(plan, lookup, target);
      resolve(true);
    } catch (error) {
      setSaveError(errorMessage(error, t("Could not complete that action.")));
      setBusy(false);
    }
  }, [commit, confirm, heldCount, lookup, plan, portfolioName, ready, resolve, target]);

  const scrollBy = useCallback((rows: number) => {
    const box = scrollRef.current;
    if (box) box.scrollTo(Math.max(0, box.scrollTop + rows));
  }, []);

  const bindings = useKeybindings();
  useDialogKeyboard((event) => {
    // The replace's confirm and the listing choice answer their own keys.
    if (confirming || choosing) return;
    if (event.name === "escape") {
      event.preventDefault();
      event.stopPropagation();
      if (!busy) resolve(false);
      return;
    }
    if (event.name === "enter" || event.name === "return") {
      event.preventDefault();
      event.stopPropagation();
      void submit();
      return;
    }
    if (isPlainKey(event, "c") && plan && plan.choices.length > 0) {
      event.preventDefault();
      event.stopPropagation();
      chooseListings().catch(chooseFailed);
      return;
    }
    const page = Math.max(1, (scrollRef.current?.viewport?.height ?? 10) - 1);
    const rows = matchesNavigationKey(bindings, "down", event, { allowEditable: true }) ? 1
      : matchesNavigationKey(bindings, "up", event, { allowEditable: true }) ? -1
        : isPlainKey(event, "pagedown") ? page
          : isPlainKey(event, "pageup") ? -page
            : 0;
    if (!rows) return;
    event.preventDefault();
    event.stopPropagation();
    scrollBy(rows);
  }, { allowEditable: true });

  const dated = !!plan?.rows.some((row) => row.dateAcquired);
  // As PF shows the currency column: once a row is in another currency than the portfolio totals in.
  const existingId = preview.existing?.portfolio.id;
  const totalsCurrency = target !== "new" && preview.existing?.holdings.some((ticker) => ticker.metadata.positions.some((position) => position.portfolio === existingId))
    ? portfolio.currency ?? preview.baseCurrency
    : null;
  const priced = !!plan && positionsImportShowsCurrency(plan.rows, totalsCurrency);
  const positionColumns = useMemo<PositionColumn[]>(() => [
    { id: "ticker", label: t("Ticker"), width: 13, align: "left" },
    { id: "name", label: t("Name"), width: 14, align: "left", flexGrow: 1 },
    { id: "shares", label: t("Shares"), width: 10, align: "right" },
    { id: "cost", label: t("Avg Cost"), width: 14, align: "right" },
    ...priced ? [{ id: "currency" as const, label: t("Ccy"), width: 4, align: "left" as const }] : [],
    ...dated ? [{ id: "bought" as const, label: t("Bought"), width: 11, align: "left" as const }] : [],
    { id: "status", label: t("Status"), width: 11, align: "left" },
  ], [dated, priced]);
  const choiceColumns = useMemo<ChoiceColumn[]>(() => [
    { id: "line", label: t("Line"), width: 5, align: "right" },
    { id: "row", label: t("Row"), width: 13, align: "left" },
    { id: "name", label: t("Name"), width: 14, align: "left", flexGrow: 1 },
    { id: "shares", label: t("Shares"), width: 10, align: "right" },
    { id: "listing", label: t("Listing"), width: 13, align: "left" },
  ], []);
  const skippedColumns = useMemo<SkippedColumn[]>(() => [
    { id: "line", label: t("Line"), width: 5, align: "right" },
    { id: "row", label: t("Row"), width: 24, align: "left" },
    { id: "reason", label: t("Reason"), width: 20, align: "left", flexGrow: 1 },
  ], []);

  const renderPosition = useCallback((row: PositionsImportRow, column: PositionColumn): DataTableCell => {
    switch (column.id) {
      // The venue says which listing the symbol went to: ASML.AS is ASML on AMS, not the NASDAQ line.
      case "ticker": {
        const exchange = portfolioExchange(row.ticker.metadata);
        return { text: row.ticker.metadata.ticker, note: (exchange ? canonicalExchange(exchange) : "") || undefined, color: colors.textBright };
      }
      case "name": return { text: row.ticker.metadata.name ?? "", color: colors.text };
      case "shares": return { text: positionsImportShares(row), color: colors.text, value: row.shares };
      case "cost": return { text: positionsImportCost(row), color: row.avgCost === null ? colors.textMuted : colors.text, value: row.avgCost };
      case "currency": return { text: row.currency, color: colors.textDim };
      case "bought": return { text: row.dateAcquired ?? "", color: colors.textDim };
      case "status": {
        const text = row.unchanged ? t("No change")
          : row.heldLots > 1 ? tf("{count} lots → 1", { count: row.heldLots }) : positionsImportStatus(row);
        return { text, color: row.heldShares === null ? colors.positive : colors.textDim };
      }
    }
  }, [colors]);
  const renderChoice = useCallback((choice: PositionsImportChoice, column: ChoiceColumn): DataTableCell => {
    switch (column.id) {
      case "line": return { text: String(choice.line), color: colors.textMuted, value: choice.line };
      // One ISIN on two listings: a cut keeps the end that tells the two apart (@EUR).
      case "row": return { text: choice.label, keepEnd: choice.label.includes("@") ? choice.label.slice(choice.label.indexOf("@")) : undefined, color: colors.textBright };
      case "name": return { text: choice.description ?? "", color: colors.text };
      case "shares": return { text: formatMarketQuantity(choice.shares), color: colors.text, value: choice.shares };
      case "listing":
        if (choice.picked) {
          // The venue is the choice: it stays in the text, where a fitted column keeps it, not in a note it can drop.
          const rawExchange = portfolioExchange(choice.picked.metadata);
          const venue = rawExchange ? canonicalExchange(rawExchange) : "";
          const ticker = displayTickerKey(choice.picked.metadata.ticker);
          return venue && !ticker.includes(":")
            ? { text: `${ticker} ${venue}`, keepEnd: ` ${venue}`, color: colors.positive }
            : { text: ticker, color: colors.positive };
        }
        return { text: choice.picked === null ? t("skipped") : tf("{count} to choose", { count: choice.options.length }), color: choice.picked === null ? colors.textMuted : colors.warning };
    }
  }, [colors]);
  const holdingColumns = useMemo<HoldingColumn[]>(() => [
    { id: "key", label: t("Stored key"), width: 14, align: "left" },
    { id: "shares", label: t("Shares"), width: 8, align: "right" },
    { id: "lots", label: t("Lots"), width: 5, align: "right" },
    { id: "cost", label: t("Avg Cost"), width: 13, align: "right" },
    { id: "source", label: t("Source"), width: 9, align: "left" },
    { id: "watchlists", label: t("Watchlists"), width: 11, flexGrow: 1, align: "left" },
  ], []);
  const renderHolding = useCallback((row: SavedHolding, column: HoldingColumn): DataTableCell => {
    switch (column.id) {
      case "key": return { text: row.key, color: colors.textBright };
      case "shares": return { text: formatMarketQuantity(row.shares), color: colors.text, value: row.shares };
      case "lots": return { text: String(row.lots), color: colors.text, value: row.lots };
      case "cost": return { text: savedHoldingCost(row), color: colors.text, value: row.avgCost };
      case "source": return { text: row.sources.map(source => source === "manual" ? t("Manual") : source).join(", "), color: colors.text };
      case "watchlists": return { text: row.watchlists.join(", ") || MISSING_VALUE, color: colors.text };
    }
  }, [colors]);
  const renderSkipped = useCallback((row: SkippedFileRow, column: SkippedColumn): DataTableCell => {
    switch (column.id) {
      case "line": return { text: String(row.line), color: colors.textMuted, value: row.line };
      case "row": return { text: row.label, color: colors.text };
      case "reason": return { text: row.reason, color: colors.textDim };
    }
  }, [colors]);

  const contentWidth = desktop
    ? POSITIONS_IMPORT_DIALOG_COLUMNS
    : Math.max(20, Math.min(POSITIONS_IMPORT_DIALOG_COLUMNS, viewport.width - 2 - TERMINAL_DIALOG_INSET));
  // The terminal's scrollbar takes the body's last column; the tables stop short of it.
  const tableWidth = desktop ? contentWidth : contentWidth - TERMINAL_SCROLLBAR_COLUMNS;
  const withoutCost = plan?.rows.filter((row) => row.avgCost === null).map((row) => row.ticker.metadata.ticker) ?? [];
  const notices = plan ? [
    ...withoutCost.length > 0
      ? [tf("No cost in the file for {tickers}: set it with Set Portfolio Position after the import.", { tickers: withoutCost.join(", ") })]
      : [],
    ...lotWarnings(plan),
    ...plan.rows.flatMap((row) => row.notes.map((note) => `${row.ticker.metadata.ticker}: ${note}`)),
    ...plan.removed.length > 0 && !refusal ? [removedLine(plan.removed)] : [],
    ...(!refusal ? keptLines(plan.kept) : []),
  ] : [];
  // A refused import says why instead of what it would do.
  const headline = plan && plan.rows.length > 0 && !refusal ? planHeadline(plan, target, portfolioName) : null;
  // With listings still to choose, nothing to import yet is not a failure.
  const status = lookupError ?? (plan && !plan.error && plan.rows.length === 0 && unchosen === 0 ? t("None of the file's positions can be imported.") : refusal);
  const symbolCount = preview.file.positions.length;
  // Each table lists its first rows: a long one is drawn whole, row by row, and the rest are counted.
  const shownPositions = plan ? plan.rows.slice(0, PREVIEW_ROWS_SHOWN) : [];
  const morePositions = plan ? morePositionsLine(plan.rows.length) : null;
  const comparisons = [...holdingComparisons(plan?.skipped ?? [])].map(([{ records, differentCurrency, differentSecurityType }, lines]) => {
    const flags = [
      ...differentCurrency ? [t("Currencies differ")] : [],
      ...differentSecurityType ? [t("Security types differ")] : [],
    ];
    // Keep long watchlist names and large positions readable even when the table has to truncate them.
    const details = records.flatMap(row => {
      const extra = holdingColumns.flatMap(column => {
        const text = renderHolding(row, column).text;
        return column.id !== "key" && text && displayWidth(text) > column.width ? [`${column.label} ${text}`] : [];
      });
      if (differentSecurityType && row.securityType) extra.push(row.securityType);
      if (differentCurrency && row.listingCurrency && row.listingCurrency !== row.currency) extra.push(row.listingCurrency);
      return extra.length || displayWidth(row.key) > holdingColumns[0]!.width ? [[row.key, ...extra].join(" · ")] : [];
    });
    return {
      title: tf("Skipped line {line} · Multiple holdings", { line: lines.join(", ") }), records,
      warning: flags.join(" · "), details,
    };
  });
  const nextStep = t("Select one portfolio row and choose Remove. Check the stored key, then confirm and import again.");
  const skippedRows = plan ? plan.skipped.filter((row) => !row.comparison && row.kind !== "choose" && row.kind !== "skipChoice") : [];
  const shownSkipped = skippedRows.slice(0, PREVIEW_ROWS_SHOWN);
  const moreSkipped = plan ? moreSkippedLine(skippedRows.length) : null;
  const choices = plan?.choices ?? [];
  // A single option is a listing the import found but could not verify.
  const unconfirmed = choices.filter((choice) => choice.picked === undefined && choice.options.length === 1).length;
  const ambiguous = unchosen - unconfirmed;
  const choiceNote = [
    ambiguous === 1 ? t("1 position trades in several places and the file does not say where: choose its listing, or skip it.")
      : ambiguous > 1 ? tf("{count} positions trade in several places and the file does not say where: choose each one's listing, or skip it.", { count: ambiguous }) : null,
    unconfirmed === 1 ? t("The listing found for 1 position needs checking: confirm it, or skip it.")
      : unconfirmed > 1 ? tf("The listings found for {count} positions need checking: confirm each one, or skip it.", { count: unconfirmed }) : null,
  ].filter(Boolean).join(" ");
  const chooseLabel = unchosen > 0 ? t("Choose listings...") : t("Change listings...");

  const body = (
    <Box flexDirection="column">
      {!plan && !lookupError && (
        <Spinner label={symbolCount === 1 ? t("Looking up 1 symbol...") : tf("Looking up {count} symbols...", { count: symbolCount })} />
      )}
      {headline && <Text fg={colors.text} wrapText>{headline}</Text>}
      {status && <Notice tone="negative">{status}</Notice>}
      {plan && plan.rows.length > 0 && (
        <Box flexDirection="column" height={desktop ? undefined : tableRows(shownPositions.length)} marginTop={1}>
          <DataTableView<PositionsImportRow, PositionColumn>
            columns={positionColumns}
            items={shownPositions}
            selection={{ kind: "none" }}
            rootWidth={tableWidth}
            rootHeight={tableRows(shownPositions.length)}
            horizontalPadding={0}
            virtualize={false}
            fitRows
            sortColumnId={null}
            sortDirection="asc"
            getItemKey={(row) => row.ticker.metadata.ticker}
            renderCell={renderPosition}
            emptyStateTitle="Nothing to import"
          />
        </Box>
      )}
      {morePositions && <Text fg={colors.textMuted}>{morePositions}</Text>}
      {notices.length > 0 && (
        <Box flexDirection="column" marginTop={1}>
          {notices.map((notice) => <Notice key={notice}>{notice}</Notice>)}
        </Box>
      )}
      {choices.length > 0 && (
        <Box flexDirection="column" marginTop={1}>
          <SectionHeading title={t("Choose a listing")} />
          {choiceNote && <Text fg={colors.textDim} wrapText>{choiceNote}</Text>}
          <Box flexDirection="column" height={desktop ? undefined : tableRows(choices.length)}>
            <DataTableView<PositionsImportChoice, ChoiceColumn>
              columns={choiceColumns}
              items={choices}
              selection={{ kind: "none" }}
              rootWidth={tableWidth}
              rootHeight={tableRows(choices.length)}
              horizontalPadding={0}
              virtualize={false}
              fitRows
              sortColumnId={null}
              sortDirection="asc"
              getItemKey={(choice) => choice.key}
              renderCell={renderChoice}
              emptyStateTitle="Nothing to choose"
            />
          </Box>
          <Box flexDirection="row" marginTop={desktop ? undefined : 1} style={desktop ? { marginTop: "var(--gloom-space-sm)" } : undefined}>
            <Button
              label={chooseLabel}
              variant="secondary"
              desktopShortcut="C"
              disabled={busy || confirming}
              pending={choosing}
              onPress={() => { chooseListings().catch(chooseFailed); }}
            />
          </Box>
        </Box>
      )}
      {comparisons.map(({ title, records, warning, details }) => (
        <Box key={title} flexDirection="column" marginTop={1}>
          <SectionHeading title={title} />
          <Box flexDirection="column" height={desktop ? undefined : tableRows(records.length)}>
            <DataTableView<SavedHolding, HoldingColumn>
              columns={holdingColumns}
              items={records}
              selection={{ kind: "none" }}
              rootWidth={tableWidth}
              rootHeight={tableRows(records.length)}
              horizontalPadding={0}
              virtualize={false}
              fitRows
              sortColumnId={null}
              sortDirection="asc"
              getItemKey={(row) => row.key}
              renderCell={renderHolding}
              emptyStateTitle="Nothing skipped"
            />
          </Box>
          {warning && <Notice>{warning}</Notice>}
          {details.map(line => <Text key={line} fg={colors.text} wrapText>{line}</Text>)}
        </Box>
      ))}
      {comparisons.length > 0 && <Notice>{nextStep}</Notice>}
      {skippedRows.length > 0 && (
        <Box flexDirection="column" marginTop={1}>
          <SectionHeading title={t("Skipped")} />
          <Box flexDirection="column" height={desktop ? undefined : tableRows(shownSkipped.length)}>
            <DataTableView<SkippedFileRow, SkippedColumn>
              columns={skippedColumns}
              items={shownSkipped}
              selection={{ kind: "none" }}
              rootWidth={tableWidth}
              rootHeight={tableRows(shownSkipped.length)}
              horizontalPadding={0}
              virtualize={false}
              fitRows
              sortColumnId={null}
              sortDirection="asc"
              getItemKey={(row) => `${row.line}:${row.label}`}
              renderCell={renderSkipped}
              emptyStateTitle="Nothing skipped"
            />
          </Box>
          {moreSkipped && <Text fg={colors.textMuted}>{moreSkipped}</Text>}
        </Box>
      )}
    </Box>
  );

  const targetControl = preview.existing ? (
    <Box flexDirection="column" marginBottom={1}>
      <Box height={1}><FieldLabel label={t("Import into")} active={!desktop} /></Box>
      <SegmentedControl
        accessibleLabel={t("Import into")}
        value={target}
        focused={!busy}
        shortcutScope={dialogId}
        allowEditable
        onChange={(next) => { if (!busy) setTarget(next as PositionsImportTarget); }}
        options={[
          { value: "new", label: tf("New portfolio \"{name}\"", { name: preview.newPortfolio.name }) },
          // An empty portfolio has nothing to merge with or replace: the file goes into it.
          ...preview.existing.holdings.length === 0
            ? [{ value: "merge", label: preview.existing.displayName }]
            : [
              { value: "merge", label: tf("Merge into {name}", { name: preview.existing.displayName }) },
              { value: "replace", label: tf("Replace {name}", { name: preview.existing.displayName }) },
            ],
        ]}
      />
    </Box>
  ) : null;

  const importLabel = target === "replace" && plan && plan.rows.length > 0
    ? tf("Replace {held} with {count}", { held: heldCount, count: plan.rows.length })
    : plan && plan.rows.length > 0 ? tf("Import {count}", { count: positionsCount(plan.rows.length) }) : t("Import");
  const actions = (
    <DialogActions alignEnd hints={preview.existing ? { keys: [{ key: "←→", label: t("Target") }] } : undefined}>
      <Button label={t("Cancel")} variant="secondary" desktopShortcut="Esc" disabled={busy} onPress={() => resolve(false)} />
      <Button label={importLabel} variant="primary" desktopShortcut="Enter" disabled={!ready} pending={busy} onPress={() => { void submit(); }} />
    </DialogActions>
  );
  const subtitle = tf("From {source}", { source: preview.source });

  if (desktop) {
    return (
      <Box flexDirection="column" maxHeight={DESKTOP_MAX_HEIGHT} style={{ width: fitDialogWidth(POSITIONS_IMPORT_DIALOG_COLUMNS) }}>
        <DialogFrame title="Import Positions" subtitle={subtitle} desktopFooter={null} onClose={() => { if (!busy) resolve(false); }} shrinkable>
          {targetControl}
          <ScrollBox ref={scrollRef} scrollY style={{ overflowX: "hidden" }}>{body}</ScrollBox>
          {saveError && <Box style={{ marginTop: "var(--gloom-space-sm)" }}><Notice tone="negative">{saveError}</Notice></Box>}
          <Box style={{ marginTop: "var(--gloom-space-md)" }}>{actions}</Box>
        </DialogFrame>
      </Box>
    );
  }

  const noticeRows = notices.reduce((sum, notice) => sum + wrapTextLines(notice, contentWidth).length, 0);
  const bodyRows = (plan || lookupError ? 0 : 1)
    + (headline ? wrapTextLines(headline, contentWidth).length : 0)
    + (status ? wrapTextLines(status, contentWidth).length : 0)
    + (plan && plan.rows.length > 0 ? 1 + tableRows(shownPositions.length) + (morePositions ? 1 : 0) : 0)
    + (noticeRows > 0 ? 1 + noticeRows : 0)
    + (choices.length > 0 ? 2 + (choiceNote ? wrapTextLines(choiceNote, contentWidth).length : 0) + tableRows(choices.length) + 2 : 0)
    + comparisons.reduce((sum, { records, warning, details }) =>
      sum + 2 + tableRows(records.length) + (warning ? wrapTextLines(warning, contentWidth).length : 0)
        + details.reduce((rows, line) => rows + wrapTextLines(line, contentWidth).length, 0), 0)
    + (comparisons.length ? wrapTextLines(nextStep, contentWidth).length : 0)
    + (skippedRows.length > 0 ? 2 + tableRows(shownSkipped.length) + (moreSkipped ? 1 : 0) : 0);
  const fixedRows = TERMINAL_CHROME_ROWS + (targetControl ? 3 : 0) + (saveError ? 1 + wrapTextLines(saveError, contentWidth).length : 0);
  const shownRows = Math.max(1, Math.min(bodyRows, viewport.height - 2 - fixedRows));
  const keyLine = [
    ...preview.existing ? [t("←→ target")] : [],
    ...bodyRows > shownRows ? [t("↑↓ scroll")] : [],
    ...choices.length > 0 ? [t("c choose listing")] : [],
    target === "replace" ? t("Enter replace") : t("Enter import"),
    t("Esc cancel"),
  ].join(" · ");
  return (
    <DialogFrame title="Import Positions" subtitle={subtitle} footer={keyLine}>
      <Box flexDirection="column" width={contentWidth}>
        {targetControl}
        <ScrollBox ref={scrollRef} height={shownRows} scrollY focusable={false}>{body}</ScrollBox>
        {saveError && (
          <>
            <Box height={1} />
            <Notice tone="negative">{saveError}</Notice>
          </>
        )}
        <Box height={1} />
        {actions}
      </Box>
    </DialogFrame>
  );
}
