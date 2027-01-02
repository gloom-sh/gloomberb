import { failWithError } from "../../../../../cli/errors";
import { readFile, stat } from "fs/promises";
import { homedir } from "os";
import { saveConfig } from "../../../../../data/config/store";
import { UnreadableTickerError } from "../../../../../data/ticker-writes";
import { withMarketData } from "../../../../../cli/scoped-context";
import { StagedTickerRepository } from "../../../../../cli/staged-tickers";
import type { MarketContext } from "../../../../../cli/types";
import { mergeSavedSuffixedListings } from "../../../../../portfolio/suffixed-listings";
import { withoutStaleWatchlistSymbols } from "../../../../../portfolio/watchlist-groups";
import { listingFields, savedListingName } from "../../../../../cli/listing-arg";
import { cliStyles, renderStats, renderTable } from "../../../../../utils/cli-output";
import { findNamedCollection } from "../../../../../portfolio/collection-name";
import { portfolioExchange } from "../../../../../portfolio/display-ticker";
import { lookUpFilePositions } from "../positions-import/lookup";
import { createManualPortfolio, isManualPortfolio } from "../../../../../portfolio/mutations";
import {
  MAX_IMPORT_POSITIONS,
  MAX_POSITIONS_FILE_BYTES,
  parsePositionsBytes,
  POSITIONS_EXPORT_BROKERS,
  type PositionsFile,
} from "../../../../../portfolio/positions-import/parse";
import {
  defaultImportPortfolioName,
  holdingComparisons,
  MALFORMED_EXCHANGE_KEPT_REASON,
  malformedKeptLine,
  moreSkippedLine,
  partitionKeptHoldings,
  positionsImportCost,
  positionsImportShares,
  savedHoldingCost,
  positionsImportSource,
  positionsImportStatus,
  PREVIEW_ROWS_SHOWN,
} from "../../../../../portfolio/positions-import/describe";
import {
  applyPositionsImportPlan,
  buildPositionsImportPlan,
  replaceRefusal,
  StalePositionsImportError,
  summarizePositionsImport,
  unmatchedListingKeys,
  type ListingConflict,
  type PositionsImportMode,
  type PositionsImportPlan,
} from "../../../../../portfolio/positions-import/plan";
import type { CliCommandContext } from "../../../../../types/plugin";
import type { Portfolio, TickerRecord } from "../../../../../types/ticker";
import { progressNotice, retryNotice } from "./bulk-symbols";
import { failPortfolioCommand, PortfolioCliError } from "./shared";
import { errorMessage } from "../../../../../utils/errors";
import { PositionsFileError } from "../../../../../portfolio/positions-import/cells";
import { POSITIONS_LAYOUT_NAMES } from "../../../../../portfolio/positions-import/columns";

export const POSITIONS_IMPORT_USAGE = "Usage: gloom portfolio import <file> [--name <portfolio>] [--merge | --replace] [--listing <ISIN>=<listing>] [--dry-run]";

/** What `portfolio import <file>` says in its help. */
export const POSITIONS_IMPORT_HELP = {
  title: "Importing a broker's positions",
  lines: [
    `portfolio import <file> reads holdings exports (CSV or Excel .xlsx) from ${POSITIONS_EXPORT_BROKERS.join(", ")}, and any table with a Symbol (or ISIN) and a Quantity (or Shares). Include a Cost Basis or Avg Cost, Purchase Date, Currency and Exchange when available. It reads French, German, Italian, Spanish and Dutch headers and numbers such as 1.234,56. A Hong Kong or Singapore listing uses its stated market (for example 700 with HKEX becomes 0700:HKG). The limit is ${MAX_IMPORT_POSITIONS.toLocaleString("en-US")} positions. Trade histories, including Robinhood's activity CSV, are not holdings.`,
    "An ISIN lookup checks the symbol, exchange and price currency together. Cost currency alone cannot choose a listing. When several listings remain, or search has the ISIN on other exchanges but not on the file's, the row is skipped and lists what it can be: --listing <ISIN>=<listing> (IE00B4L5Y983=IWDA:AMS) picks one, as it can for any row by its ISIN or symbol. An ISIN the file holds on several listings is a position on each, with a key of its own (IE00B4L5Y983@EUR); its bare ISIN goes only to the one waiting for a choice. A row with only a WKN is skipped.",
    "Each symbol becomes a position of shares at its cost per share; rows of one symbol or ISIN on one listing (several accounts or lots) are added up, dated by the earliest. Totals, footers and account headings are left out. Ended listings, unresolved symbols, cash and money market sweeps, pending activity, options, bonds and CDs, and rows without a ticker are listed as skipped, each with the reason.",
    "The portfolio is named after the broker (or the file) unless --name says otherwise, and is created when it does not exist. One that holds tickers needs --merge (changed holdings become one position each; unchanged lots stay separate) or --replace (holdings the file does not list are removed, with their targets). A replace is refused while any of the file's stock or fund rows could not be imported, and never removes a holding the file names on a skipped row. A position the file gives no cost for keeps the holding's own cost, else it has none.",
    "Re-importing the same date and cost currency preserves purchase FX. Preview a new purchase date, a cost currency change or lots with incompatible rates before importing: these can reset recorded FX.",
    "--dry-run looks every symbol up and prints the same table without saving. In the app, Import Positions… in the PF pane menu shows the same preview before it saves.",
  ],
};

export interface PositionsImportOptions {
  path: string;
  name: string | undefined;
  mode: PositionsImportMode | null;
  /** --listing: the listing to use for a position, by its ISIN or symbol (upper case). */
  listings?: ReadonlyMap<string, string>;
}

function expandHome(path: string): string {
  return path === "~" || path.startsWith("~/") ? `${homedir()}${path.slice(1)}` : path;
}

function tooLarge(path: string): PortfolioCliError {
  return new PortfolioCliError(`${path === "-" ? "Standard input" : path} is too large to be a positions export (over ${MAX_POSITIONS_FILE_BYTES / 1024 / 1024} MB).`);
}

/** The file's bytes, a CSV in whichever encoding or a workbook; refused past the size of any positions export. */
async function readPositionsBytes(path: string, readStdin: () => Promise<Uint8Array>): Promise<Uint8Array> {
  if (path === "-") {
    const bytes = await readStdin();
    if (bytes.length > MAX_POSITIONS_FILE_BYTES) throw tooLarge(path);
    return bytes;
  }
  const resolved = expandHome(path);
  try {
    const info = await stat(resolved);
    if (!info.isFile()) throw new PortfolioCliError(`${path} is not a file.`);
    if (info.size > MAX_POSITIONS_FILE_BYTES) throw tooLarge(path);
    return new Uint8Array(await readFile(resolved));
  } catch (error) {
    if (error instanceof PortfolioCliError) throw error;
    const code = (error as NodeJS.ErrnoException).code;
    throw new PortfolioCliError(code === "ENOENT" ? `No file at ${path}.` : `Could not read ${path}: ${errorMessage(error)}`);
  }
}

/**
 * The positions whose listing is still to choose, each by the key --listing
 * takes and with the listings it can be: `IE00B4L5Y983  IWDA:AMS (Euronext
 * Amsterdam · EUR), …`; one ISIN held on two listings reads `IE00B4L5Y983@EUR`.
 */
function choiceLines(plan: PositionsImportPlan): string[] {
  return plan.choices.filter((choice) => !choice.picked).slice(0, PREVIEW_ROWS_SHOWN).map((choice) =>
    `${choice.key}  ${choice.options.map((option) => `${savedListingName(option.ticker).key} (${option.detail})`).join(", ")}`);
}

/** How to choose one: --listing with the first position's first listing as the example. */
function choiceHint(plan: PositionsImportPlan): string | null {
  const first = plan.choices.find((choice) => !choice.picked);
  return first ? `Choose each one's listing with --listing, as in --listing ${first.key}=${savedListingName(first.options[0]!.ticker).key}:` : null;
}

/** A --listing that several positions answer to and names no one of them: refused, with each one's own key. */
function listingConflictError(conflicts: readonly ListingConflict[]): PortfolioCliError {
  const first = conflicts[0]!;
  const example = `as in --listing ${first.keys[0]}=${first.listing}`;
  return new PortfolioCliError(conflicts.length === 1
    ? `--listing ${first.key} could be any of ${first.keys.length} positions${first.waiting ? " waiting for a listing" : ", none of them waiting for one"}: name one by its own key, ${example}.`
    : `${conflicts.length} --listing keys could each be any of several positions: name one by its own key, ${example}.`,
  conflicts.map((conflict) => `${conflict.key}: ${conflict.keys.join(", ")}`).join("\n"));
}

function importHeadline(plan: PositionsImportPlan, portfolio: Portfolio, created: boolean, dryRun: boolean, path: string): string {
  const summary = summarizePositionsImport(plan);
  const count = `${plan.rows.length} position${plan.rows.length === 1 ? "" : "s"}`;
  const source = `from ${positionsImportSource(plan.layout, path)}`;
  if (plan.rows.every((row) => row.unchanged) && !plan.removed.length) return `No changes to the holdings of "${portfolio.name}".`;
  if (created) return `${dryRun ? "Would create" : "Created"} portfolio "${portfolio.name}" with ${count} ${source}.`;
  if (plan.mode === "replace" && summary.removed > 0) {
    return `${dryRun ? "Would replace" : "Replaced"} the holdings of "${portfolio.name}" with ${count} ${source}, removing ${summary.removed}.`;
  }
  const changed = summary.added + summary.updated;
  return `${dryRun ? "Would import" : "Imported"} ${changed} position${changed === 1 ? "" : "s"} into "${portfolio.name}" ${source} (${summary.added} new, ${summary.updated} updated).`;
}

// A listing conflict can surface during lookup. Stage the usual collection migrations
// until the entire file passes validation, including changes to portfolio targets.
async function stageImportListings(market: MarketContext) {
  const store = new StagedTickerRepository(market.store);
  let config = market.config;
  let migrations: TickerRecord[] = [];
  await mergeSavedSuffixedListings(await store.loadAllTickers(), config, {
    config: async (next) => { config = next; },
    tickers: async (rows) => { migrations = rows; },
  });
  // Lookup can enrich a ticker in place. Keep those edits out of the migration.
  for (const row of migrations) await store.saveTicker(structuredClone(row));
  config = withoutStaleWatchlistSymbols(config, await store.loadAllTickers());
  const commit = async () => {
    if (config !== market.config) await saveConfig(config);
    if (migrations.length) await market.store.saveTickers(migrations, { together: true });
  };
  return { config, store, commit };
}

/**
 * `portfolio import <file>`: a broker's positions export into a manual
 * portfolio, made when it does not exist. Every symbol is looked up first;
 * --dry-run prints what the import would do and saves nothing.
 */
export async function importPositionsFileCommand(
  options: PositionsImportOptions,
  ctx: CliCommandContext,
  readStdin: () => Promise<Uint8Array> = async () => new Uint8Array(await Bun.stdin.arrayBuffer()),
) {
  const dryRun = ctx.cliOptions.dryRun === true;
  let file: PositionsFile;
  try {
    file = parsePositionsBytes(await readPositionsBytes(options.path, readStdin));
  } catch (error) {
    if (error instanceof PositionsFileError) {
      // A list of symbols without shares is what `portfolio add --file` reads.
      const listHint = error.problem === "no-table" ? `To add a list of symbols without shares, run: gloom portfolio add <portfolio> --file ${options.path}\n` : "";
      ctx.fail(`${options.path}: ${error.message}`, `${listHint}${POSITIONS_IMPORT_USAGE}`);
    }
    return failPortfolioCommand(ctx, error, `Failed to read ${options.path}.`);
  }
  await withMarketData(ctx, async (market) => {
    try {
      const { config, store } = await stageImportListings(market);
      const { dataProvider } = market;
      const name = options.name ?? defaultImportPortfolioName(file.layout, options.path);
      const existing = findNamedCollection(config.portfolios, name);
      if (existing && !isManualPortfolio(existing)) {
        throw new PortfolioCliError(`Portfolio "${existing.name}" is broker-managed and cannot be imported into.`, "Name another with --name.");
      }
      const holdings = existing ? (await store.loadAllTickers()).filter((ticker) => ticker.metadata.portfolios.includes(existing.id)) : [];
      if (existing && holdings.length > 0 && !options.mode) {
        throw new PortfolioCliError(
          `Portfolio "${existing.name}" already holds ${holdings.length} ticker${holdings.length === 1 ? "" : "s"}.`,
          `Add --merge to update it with the file's positions, --replace to make it hold only them, or --name to import into a new portfolio.\n${POSITIONS_IMPORT_USAGE}`,
        );
      }
      const created = existing ? null : createManualPortfolio(config, name, config.baseCurrency);
      const portfolio = existing ?? created!.portfolio;

      // Looked up as `portfolio add` looks a list up; listings found are kept in memory until the import is saved.
      const { resolutions, zeroSummaryResolutions, conflicts } = await lookUpFilePositions(
        file.positions,
        { store, dataProvider, listings: options.listings, zeroSummaries: file.ibkrZeroSummaries, skippedGroups: file.ibkrSkippedGroups, skippedRows: file.skipped },
        { onRetry: retryNotice(ctx), onProgress: progressNotice(ctx) },
      );
      if (conflicts.length > 0) throw listingConflictError(conflicts);
      // A portfolio that holds nothing has nothing to replace: the file goes into it either way.
      const mode = options.mode === "replace" && holdings.length > 0 ? "replace" : "merge";
      const plan = buildPositionsImportPlan({
        file, resolutions, zeroSummaryResolutions, portfolio, holdings, mode, watchlists: config.watchlists, baseCurrency: config.baseCurrency,
      });
      if (plan.error) throw new PortfolioCliError(plan.error);
      // A --listing for a key the file never names did nothing: said, so a typo is not mistaken for a choice.
      const unmatched = unmatchedListingKeys(file.positions, options.listings?.keys() ?? [])
        .map((key) => `--listing ${key}=${options.listings!.get(key)} names no position in the file.`);
      const comparisons = [...holdingComparisons(plan.skipped).keys()];
      const comparisonLines = comparisons.flatMap(({ records, differentCurrency, differentSecurityType }) => [
        ...differentCurrency ? ["Currencies differ."] : [],
        ...differentSecurityType ? ["Security types differ."] : [],
        ...records.flatMap(row => [
          [row.key, row.securityType, row.listingCurrency !== row.currency && row.listingCurrency, row.sources.join(", ")].filter(Boolean).join(" · "),
          `  ${row.shares} shares · ${row.lots} ${row.lots === 1 ? "lot" : "lots"} · avg cost ${savedHoldingCost(row)}`,
          `  Watchlists: ${row.watchlists.join(", ") || "none"}`,
        ]),
        `Remove one holding from "${portfolio.name}" by its stored key, then import again. Watchlists stay unchanged.`,
      ]);
      const refuseImport = (message: string, details: string): never => {
        if (comparisons.length) {
          failWithError({
            code: "ambiguous_saved_listing", message, details: [details, ...comparisonLines].join("\n"),
            portfolio: portfolio.name, skipped: plan.skipped,
          });
        }
        throw new PortfolioCliError(message, details);
      };
      const skippedLines = (rows: PositionsImportPlan["skipped"]) => [
        ...rows.slice(0, PREVIEW_ROWS_SHOWN).map((row) => `line ${row.line} ${row.label}: ${row.reason}`),
        ...[moreSkippedLine(rows.length)].filter((line): line is string => !!line),
      ].join("\n");
      if (plan.rows.length === 0) {
        refuseImport(`None of the positions in ${options.path} could be imported.`,
          [skippedLines(plan.skipped), ...unmatched, choiceHint(plan), ...choiceLines(plan)].filter(Boolean).join("\n"));
      }
      const refusal = plan.mode === "replace" ? replaceRefusal(plan, "Use --merge instead") : null;
      if (refusal) {
        refuseImport(
          `Not replacing "${portfolio.name}". ${refusal}`,
          [skippedLines(plan.replaceBlockers), ...unmatched].join("\n"),
        );
      }

      const changes = plan.rows.some((row) => !row.unchanged) || plan.removed.length > 0;
      if (!dryRun) {
        // The app can change the portfolio while the file is looked up: the import is checked against the
        // saved tickers as they are now, and written on them, so a change it does not touch is kept.
        const fresh = await stageImportListings(market);
        const saved = new Map((await fresh.store.loadAllTickers()).map((ticker) => [ticker.metadata.ticker, ticker] as const));
        let applied: ReturnType<typeof applyPositionsImportPlan>;
        try {
          applied = applyPositionsImportPlan(plan, {
            portfolioId: portfolio.id,
            config: created?.config ?? fresh.config,
            holdings: [...saved.values()].filter((ticker) => ticker.metadata.portfolios.includes(portfolio.id)),
            current: (key) => saved.get(key),
          });
        } catch (error) {
          if (!(error instanceof StalePositionsImportError)) throw error;
          throw new PortfolioCliError(
            `The holdings of "${portfolio.name}" changed while the import looked up its positions (${error.named}).`,
            "Nothing was saved. Run the import again.",
          );
        }
        await fresh.commit();
        if (changes) {
          // Where a damaged listing is left out, the others are saved, and need their portfolio.
          const leftOut = await market.store.saveTickers(applied.tickers).then(() => null, (error: unknown) => {
            if (error instanceof UnreadableTickerError) return error;
            throw error;
          });
          const nextConfig = applied.config ?? created?.config;
          if (nextConfig) await saveConfig(nextConfig);
          if (leftOut) throw new PortfolioCliError(leftOut.message, "The other positions were imported.");
        }
      }

      const positions = plan.rows.map((row) => ({
        ...listingFields(savedListingName(row.ticker)),
        symbols: row.symbols,
        shares: row.shares,
        avgCost: row.avgCost,
        currency: row.currency,
        dateAcquired: row.dateAcquired,
        status: row.heldShares === null ? "new" : "updated",
        unchanged: row.unchanged,
        costFxAction: row.costFxAction,
        costFxRate: row.costFx?.rate ?? null,
        costFxCurrency: row.costFx?.currency ?? null,
        lotsCombined: !row.unchanged && row.heldLots > 1,
        heldShares: row.heldShares,
        heldLots: row.heldLots,
        costKept: row.keptCost,
        lines: row.lines,
        ...!row.unchanged && row.heldLots > 1
          ? { notes: [...row.notes, `its ${row.heldLots} lots become one position`] }
          : row.notes.length > 0 ? { notes: row.notes } : {},
      }));
      const removed = plan.removed.map((ticker) => listingFields(savedListingName(ticker)));
      const { skipped: keptSkipped, malformed: keptMalformed } = partitionKeptHoldings(plan.kept);
      const kept = plan.kept.map((ticker) => ({
        ...listingFields(savedListingName(ticker)),
        ...(portfolioExchange(ticker.metadata) === null ? { reason: MALFORMED_EXCHANGE_KEPT_REASON } : {}),
      }));
      const withoutCost = plan.rows.filter((row) => row.avgCost === null);
      const dated = plan.rows.some((row) => row.dateAcquired);
      ctx.printResult({
        data: {
          changed: !dryRun && changes,
          dryRun,
          action: created ? "created" : options.mode ?? "merge",
          portfolio: portfolio.name,
          portfolioId: portfolio.id,
          format: POSITIONS_LAYOUT_NAMES[plan.layout],
          layout: plan.layout,
          positions,
          skipped: plan.skipped,
          choices: plan.choices.filter((choice) => !choice.picked).map((choice) => ({
            line: choice.line,
            label: choice.label,
            reason: choice.reason,
            listings: choice.options.map((option) => ({ ...listingFields(savedListingName(option.ticker)), detail: option.detail })),
          })),
          removed,
          ...(plan.mode === "replace" ? { kept } : {}),
        },
        ...unmatched.length > 0 || withoutCost.length > 0
          ? {
            warnings: [
              ...unmatched,
              ...withoutCost.length > 0
                ? [`No cost in the file for ${withoutCost.map((row) => savedListingName(row.ticker).key).join(", ")}; set it with portfolio position set.`]
                : [],
            ],
          }
          : {},
      }, {
        text: () => [
          cliStyles.success(importHeadline(plan, portfolio, !!created, dryRun, options.path)),
          "",
          renderTable(
            [
              { header: "Ticker" }, { header: "Name" }, { header: "Shares", align: "right" }, { header: "Avg Cost", align: "right" },
              ...dated ? [{ header: "Bought" }] : [], { header: "Status" },
            ],
            plan.rows.map((row) => {
              const saved = savedListingName(row.ticker);
              return [
                // With the currency's sign, as portfolio show prints a position's cost.
                saved.key, saved.name ?? "", positionsImportShares(row), positionsImportCost(row, { withCurrency: true }),
                ...dated ? [row.dateAcquired ?? ""] : [], positionsImportStatus(row),
              ];
            }),
          ),
          ...plan.rows.flatMap((row) => {
            const key = savedListingName(row.ticker).key;
            if (row.costFxAction === "reset") return [cliStyles.warning(`${key}: clears recorded purchase FX`)];
            if (!row.costFx) return [];
            const rate = `${row.costFx.rate} ${row.costFx.currency} per ${row.currency}`;
            return [row.costFxAction === "blend"
              ? cliStyles.warning(`${key}: combines purchase FX rates at ${rate}`)
              : cliStyles.muted(`${key}: keeps purchase FX at ${rate}`)];
          }),
          ...positions.flatMap((row) => (row.notes ?? []).map((note) => cliStyles.muted(`${row.listing}: ${note}`))),
          ...plan.skipped.length > 0
            ? ["", cliStyles.warning(`Skipped ${plan.skipped.length} row${plan.skipped.length === 1 ? "" : "s"}:`),
              renderTable([{ header: "Line", align: "right" }, { header: "Row" }, { header: "Reason" }],
                plan.skipped.slice(0, PREVIEW_ROWS_SHOWN).map((row) => [String(row.line), row.label, row.reason])),
              ...[moreSkippedLine(plan.skipped.length)].filter((line): line is string => !!line).map((line) => cliStyles.muted(`${line}; --json lists them all.`))]
            : [],
          ...choiceHint(plan) ? ["", cliStyles.warning(choiceHint(plan)!), ...choiceLines(plan).map((line) => cliStyles.muted(line))] : [],
          ...removed.length > 0
            ? ["", cliStyles.warning(`${dryRun ? "Would remove" : "Removed"} ${removed.map((entry) => entry.listing).join(", ")}: not in the file.`)]
            : [],
          ...comparisonLines,
          ...keptSkipped.length > 0
            ? [cliStyles.muted(`${dryRun ? "Would keep" : "Kept"} ${keptSkipped.map((ticker) => savedListingName(ticker).key).join(", ")}: the file lists ${keptSkipped.length === 1 ? "it" : "them"} on a skipped row.`)]
            : [],
          ...keptMalformed.length > 0
            ? [cliStyles.warning(malformedKeptLine(keptMalformed.map((ticker) => savedListingName(ticker).key), dryRun ? "Would keep" : "Kept"))]
            : [],
          dryRun ? cliStyles.muted("Dry run: nothing saved.") : renderStats([["ID", portfolio.id]]),
        ].join("\n"),
      });
    } catch (error) {
      failPortfolioCommand(ctx, error, `Failed to import ${options.path}.`);
    }
  });
}
