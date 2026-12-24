import { saveConfig } from "../../../../../data/config/store";
import { withConfigData } from "../../../../../cli/scoped-context";
import { withCollectionConfigData, withCollectionMarketData } from "../../../../../cli/suffixed-listing-rows";
import { countCollectionTickers, countWatchlistRows } from "../../../../../cli/helpers";
import { windowTextRows } from "../../../../../cli/row-window";
import { exitLeavingReadsBehind } from "../../../../../cli/result";
import { resolveTickerForCli } from "../../../../../cli/ticker-resolution";
import { resolveListTicker } from "../../../../../cli/symbol-rows";
import { takeFlag, takeFlagOption, takeOption } from "../../../../../cli/commands/command-utils";
import { EXCHANGE_OPTION, listingKeys, loadSavedListing, parseListingArg, requireSavedListing, savedListingCandidates, savedListingName, type ListingArg } from "../../../../../cli/listing-arg";
import { cliStyles, renderStats, renderTable } from "../../../../../utils/cli-output";
import { CLI_COMMAND_GROUPS, suggestCliCommand } from "../../../../../cli/help";
import { formatMarketCostWithCurrency, formatMarketPriceWithCurrency, formatMarketQuantity } from "../../../../../market-data/market/format";
import type { FuturesContractTermsPayload } from "../../../../../api-client/futures-curve";
import { futuresQuantityText, isFuturesTicker } from "../../../../../portfolio/futures-positions";
import { defaultOptionContractMultiplier, isOptionTicker, optionContractSizeLabel } from "../../../../../portfolio/position-metrics";
import { loadFuturesEntrySize } from "../../../../../portfolio/futures-terms";
import type { AppConfig } from "../../../../../types/config";
import type { CliCommandContext, CliCommandDef } from "../../../../../types/plugin";
import type { Portfolio, PortfolioCash, TickerRecord } from "../../../../../types/ticker";
import type { TickerRepository } from "../../../../../data/ticker-repository";
import type { ConfigContext, MarketContext } from "../../../../../cli/types";
import { canonicalTickerKey, parsePublicTickerKey } from "../../../../../utils/exchanges";
import {
  addTickerToPortfolio,
  adoptFirstPositionCurrency,
  clearPortfolioCash,
  clearPortfolioTargetWeights,
  createManualPortfolio,
  deleteManualPortfolio,
  hasOpenPortfolioPositions,
  isManualPortfolio,
  positionQuantityLabel,
  removeTickerFromPortfolio,
  resolveManualPositionCurrency,
  hundredthsCostSlip,
  setManualPortfolioPosition,
  LotCostFxMergeError,
  type SetManualPortfolioPositionInput,
  setPortfolioCash,
  setPortfolioTargetWeight,
} from "../../../../../portfolio/mutations";
import { findCollection, renderCollectionOverview, showCollection } from "./render";
import { resolvePortfolioTotalsCurrency } from "../summary/totals";
import {
  CASH_SYMBOL,
  describeTargetSum,
  formatAllocationMoney,
  formatAllocationWeight,
  parseTargetWeight,
} from "../../../../../portfolio/allocation";
import { findCachedPortfolioAccount } from "../cached-account";
import { apiClient } from "../../../../../api-client";
import { importSource, notionalPositions, rankThirteenFLines, type ThirteenFImportLine } from "./import-13f";
import { importedFromText } from "../imported-from";
import { importPositionsFileCommand, POSITIONS_IMPORT_HELP, POSITIONS_IMPORT_USAGE, type PositionsImportOptions } from "./import-positions";
import { savedListingCoinNote } from "../../../../../cli/commands/crypto-hints";
import { findNamedCollection } from "../../../../../portfolio/collection-name";
import { portfolioCashBalances } from "../../../../../portfolio/cash-balances";
import { ambiguousQuantityProblem } from "../../../../../portfolio/position-quantity";
import {
  CLI_COST_FX_WORDING, loadPurchaseDateCostFx, readCostFxRate, readPurchaseDate, resolvePositionCostFx, type CostFxHistoryClient,
} from "../../../../../portfolio/cost-fx";
import { lotCostFxRate, sameCurrency } from "../../../../../portfolio/position-metrics";
import { formatFxRate } from "../../../../../cli/fx-pair";
import { createBaseConverter } from "../../../../../cli/base-converter";
import { currencyUnitLabel, heldCurrencyUnit, minorUnitCode } from "../../../../../utils/currency-units";
import { commandWord } from "../../../../../utils/shell-word";
import { logFailure } from "../../../../../utils/log-failure";
import { isCurrencyCode } from "../../../../../utils/currency-pair";
import { parseTypedNumber, readCurrencyAmount } from "../../../../../utils/decimal-comma";
import { DATE_OPTION_EXAMPLES } from "../../../../../utils/calendar-date";
import {
  failPortfolioCommand,
  isCashArgument,
  listingFields,
  misplacedSymbolList,
  parseAmountArg,
  PortfolioCliError,
  refuseDryRun,
  rejectUnheldSymbol,
  requireManualPortfolio,
  requirePortfolio,
  takeCollectionName,
} from "./shared";
import { splitSymbolWords } from "../../../../../cli/symbol-args";
import { addOneSymbol, addSymbols, allowanceNotice, FILE_OPTION, listAddLookups, lookupsStillWaiting, printSymbolRows, progressNotice, removeSymbols, requireSymbolList, retryNotice, shellWord, SYMBOL_LIST_HELP } from "./bulk-symbols";
import { readNameEntryGroups } from "../../../../../cli/name-entries";
import { keepingFormulas } from "../../../../../portfolio/formula-rows/add";
import { typedFormula } from "./watchlist-formulas";
import { DRIP_DEFAULT_YEARS, DRIP_MAX_YEARS, parseDripYears, parseWithholding } from "../income";
import { readPriceWindow, type PriceWindow } from "../../../../../utils/price-window";
import { errorMessage } from "../../../../../utils/errors";
import { listingLabel } from "./collection-quotes";

const ADD_USAGE = "Usage: gloom portfolio add <portfolio> <symbols...> [--file <path>]";
const CREATE_USAGE = "Usage: gloom portfolio create <name> [--currency <code>]";
const POSITION_USAGE = "Usage: gloom portfolio position set <portfolio> <ticker> <shares|contracts> <avg-cost> [currency] [--date <purchase date> | --cost-fx <rate>]";
const REMOVE_USAGE = "Usage: gloom portfolio remove <portfolio> <symbols...> [--file <path>]";
const CASH_USAGE = "Usage: gloom portfolio cash set <portfolio> <amount> [currency] | portfolio cash clear <portfolio> [currency]";
const TARGET_USAGE = "Usage: gloom portfolio target set <portfolio> <symbol|CASH> <weight%> | target clear <portfolio> [symbol] | target show <portfolio>";
const IMPORT_USAGE = "Usage: gloom portfolio import <file> [--name <portfolio>] [--merge | --replace] [--dry-run] | portfolio import --13f <CIK|fund name> [--top N] [--name <portfolio>] [--notional <amount>] [--replace]";
const IMPORT_DEFAULT_TOP = 10;
const IMPORT_MAX_TOP = 100;
const IMPORT_DEFAULT_NOTIONAL = 100_000;
/** 13F lines read for an import: the largest, so skipped lines still leave enough for --top. */
const IMPORT_13F_ROWS = 200;

async function listCollections(ctx: CliCommandContext) {
  await withConfigData(ctx, async ({ config, store }) => {
    const tickers = await store.loadAllTickers();
    if (ctx.cliOptions.format !== "text") {
      ctx.printResult({
        data: {
          portfolios: config.portfolios.map((portfolio) => ({
            id: portfolio.id,
            name: portfolio.name,
            currency: resolvePortfolioTotalsCurrency(portfolio, config.baseCurrency),
            brokerId: portfolio.brokerId ?? "",
            brokerInstanceId: portfolio.brokerInstanceId ?? "",
            brokerAccountId: portfolio.brokerAccountId ?? "",
            tickerCount: countCollectionTickers(tickers, "portfolios", portfolio.id),
          })),
          watchlists: config.watchlists.map((watchlist) => ({
            id: watchlist.id,
            name: watchlist.name,
            tickerCount: countWatchlistRows(tickers, watchlist),
          })),
        },
      });
      return;
    }
    console.log(renderCollectionOverview(config, tickers));
  });
}

/** What `portfolio create` makes: a name, and the currency it totals in when one was given. */
interface PortfolioCreateArgs {
  name: string;
  currency?: string;
  /** The currency was the name's last word as typed (`Baht2 THB`), not --currency. */
  currencyFromName?: boolean;
}

/** `portfolio create` arguments: the name, and the currency `--currency` gives. */
function parsePortfolioCreateArgs(words: readonly string[], currencyOption?: string): PortfolioCreateArgs | { error: string } {
  if (currencyOption != null) {
    const typed = currencyOption.trim();
    const code = typed.toUpperCase();
    if (!typed) return { error: "--currency takes the currency the portfolio totals in, such as --currency THB." };
    const unit = heldCurrencyUnit(typed);
    if (unit.divisor !== 1) {
      return { error: `--currency ${typed} is a minor unit; a portfolio totals in ${unit.currency}, so give --currency ${unit.currency}.` };
    }
    if (!/^[A-Z]{3}$/.test(code) || !isCurrencyCode(code)) {
      return { error: `--currency ${typed} is not a currency code; use three letters such as THB or EUR.` };
    }
    const name = words.join(" ").trim();
    return name ? { name, currency: code } : { error: CREATE_USAGE };
  }
  const last = words.at(-1)?.trim() ?? "";
  const named = words.length > 1 && /^[A-Z]{3}$/.test(last) && isCurrencyCode(last) ? words.slice(0, -1).join(" ").trim() : "";
  if (named) return { name: named, currency: last, currencyFromName: true };
  const name = words.join(" ").trim();
  return name ? { name } : { error: CREATE_USAGE };
}

async function createPortfolioCommand(args: PortfolioCreateArgs, words: readonly string[], ctx: CliCommandContext) {
  const { name, currency, currencyFromName } = args;
  await withConfigData(ctx, async ({ config }) => {
    try {
      const result = createManualPortfolio(config, name, config.baseCurrency, currency ? { fixedCurrency: currency } : {});
      await saveConfig(result.config);
      const typed = words.join(" ").trim();
      const readAs = currencyFromName ? ` (read ${currency} as its currency; quote "${typed}" to keep it in the name)` : "";
      console.log(cliStyles.success(`Created portfolio "${result.portfolio.name}"${currency ? ` in ${result.portfolio.currency}` : ""}${readAs}.`));
      console.log(renderStats([["ID", result.portfolio.id]]));
    } catch (error) {
      failPortfolioCommand(ctx, error, `Failed to create portfolio "${name}".`);
    }
  });
}

async function deletePortfolioCommand(name: string, ctx: CliCommandContext) {
  await withCollectionConfigData(ctx, async ({ config, store }) => {
    try {
      const portfolio = requireManualPortfolio(config, name);
      const result = deleteManualPortfolio(config, await store.loadAllTickers(), portfolio.id);
      for (const ticker of result.tickers) {
        await store.saveTicker(ticker);
      }
      await saveConfig(result.config);
      console.log(cliStyles.success(`Deleted portfolio "${result.portfolio.name}".`));
      console.log(renderStats([
        ["Cleaned Tickers", String(result.cleanedTickerCount)],
        ["Removed Positions", String(result.removedPositionCount)],
      ]));
    } catch (error) {
      failPortfolioCommand(ctx, error, `Failed to delete portfolio "${name}".`);
    }
  });
}

/** The manual portfolio the leading arguments name and the symbols after it; fails naming the portfolios there are. */
function requirePortfolioArgs(
  config: AppConfig,
  args: readonly string[],
  file: string | undefined,
  verb: "add" | "remove",
  usage: string,
  ctx: CliCommandContext,
): { portfolio: Portfolio; rest: string[] } {
  if (args.length === 0) ctx.fail(usage);
  const match = takeCollectionName(args, config.portfolios);
  if (!match) {
    // A pasted list in the place of the name is a list, not a portfolio that is missing.
    const pasted = misplacedSymbolList(args, file, { noun: "portfolio", verb, collections: config.portfolios, usage });
    if (pasted) ctx.fail(pasted.message, pasted.details);
  }
  try {
    // A name nothing matches is reported as typed: its first argument, never the symbols glued on.
    return { portfolio: requireManualPortfolio(config, match?.collection.id ?? args[0]!), rest: match?.rest ?? [] };
  } catch (error) {
    return failPortfolioCommand(ctx, error, `Portfolio "${args[0]}" was not found.`);
  }
}

/** Why add and remove refuse a symbol before it is looked up: bare CASH is the cash line, and a ratio or a spread is no holding. */
function unheldRefusal(portfolio: Portfolio, exchange: string | undefined) {
  return (input: string): Error | null => {
    try {
      rejectUnheldSymbol(input, exchange, portfolio.name);
      return null;
    } catch (error) {
      return error instanceof Error ? error : new Error(String(error));
    }
  };
}

async function addTickerToPortfolioCommand(
  portfolio: Portfolio, symbol: string, notes: readonly string[], exchange: string | undefined, ctx: CliCommandContext, market: MarketContext,
) {
  // A bare symbol is stored on the listing `quote` reads it as, as `watchlist add` does; bare CASH is the cash line.
  await addOneSymbol(ctx, market, {
    symbol,
    exchange,
    collection: { kind: "portfolio", id: portfolio.id, name: portfolio.name },
    notes,
    retry: (key) => `gloom portfolio add ${shellWord(portfolio.name)} ${key}`,
    reject: unheldRefusal(portfolio, exchange),
    add: (ticker) => addTickerToPortfolio(ticker, portfolio.id),
    member: (ticker) => ticker.metadata.portfolios.includes(portfolio.id),
  });
}

/** Adds the symbols; true when a lookup that gave up is still waiting for room in the signed-out allowance. */
async function addToPortfolioCommand(args: string[], file: string | undefined, exchange: string | undefined, ctx: CliCommandContext): Promise<boolean> {
  return withCollectionMarketData(ctx, async (market) => {
    const { portfolio, rest } = requirePortfolioArgs(market.config, args, file, "add", ADD_USAGE, ctx);
    // Reading the names and looking the symbols up share their answers, so nothing is asked twice.
    const lookups = await listAddLookups(market.dataProvider, { onWait: allowanceNotice(ctx) });
    const formula = file == null ? typedFormula(rest) : null;
    const refusal = formula && unheldRefusal(portfolio, exchange)(formula);
    if (refusal) ctx.fail(refusal.message);
    const list = await requireSymbolList(ctx, rest, file, ADD_USAGE, keepingFormulas((entries) => readNameEntryGroups(entries, lookups)));
    if (list.single) {
      await addTickerToPortfolioCommand(portfolio, list.single, list.notes, exchange, ctx, market);
      return lookupsStillWaiting(lookups);
    }
    const retry = (key: string) => `gloom portfolio add ${shellWord(portfolio.name)} ${key}`;
    const dryRun = ctx.cliOptions.dryRun;
    const rows = await addSymbols({
      symbols: list.symbols,
      exchange,
      store: market.store,
      dataProvider: lookups,
      reject: unheldRefusal(portfolio, exchange),
      suggest: true,
      dryRun,
      onRetry: retryNotice(ctx),
      onProgress: progressNotice(ctx),
      retry,
      add: (ticker) => addTickerToPortfolio(ticker, portfolio.id),
      member: (ticker) => ticker.metadata.portfolios.includes(portfolio.id),
    });
    printSymbolRows(ctx, rows, { verb: "add", collection: { kind: "portfolio", name: portfolio.name }, repeated: list.repeated, notes: list.notes, retry, dryRun });
    return lookupsStillWaiting(lookups);
  });
}

/** A target or a removal drops the symbol's target with it, so none outlives its holding. */
function withoutTarget(config: AppConfig, portfolio: Portfolio, symbol: string): AppConfig | null {
  const { config: next, removed } = clearPortfolioTargetWeights(config, portfolio.id, symbol);
  return removed.length > 0 ? next : null;
}

async function removeTickerFromPortfolioCommand(
  portfolio: Portfolio, symbol: string, notes: readonly string[], exchange: string | undefined, ctx: CliCommandContext, { config, store }: ConfigContext,
) {
  // SAN:EPA and SAN --exchange EPA name the stored listing, which a bare SAN may hold under another venue.
  // GARAN.IS is the row of GARAN:BIST, else a row still saved under that key (a broker's).
  const { listing, ticker } = await requireSavedListing(symbol, exchange, ctx, store, (row) => row.metadata.portfolios.includes(portfolio.id));
  try {
    if (!ticker) ctx.fail(`Ticker "${listing.key}" was not found in your local data.`);
    const saved = savedListingName(ticker);
    const result = removeTickerFromPortfolio(ticker, portfolio.id);
    if (!result.changed) ctx.fail(`${saved.key} is not in "${portfolio.name}".`);
    await store.saveTicker(result.ticker);
    const nextConfig = withoutTarget(config, portfolio, ticker.metadata.ticker);
    if (nextConfig) await saveConfig(nextConfig);
    ctx.printResult({
      data: {
        changed: true,
        ...listingFields(saved),
        portfolio: portfolio.name,
        removedPositions: result.removedPositionCount,
        removedTarget: nextConfig != null,
      },
      ...notes.length > 0 ? { warnings: [...notes] } : {},
    }, {
      text: () => [
        cliStyles.success(`Removed ${saved.label} from "${portfolio.name}".`),
        renderStats([
          ["Removed Positions", String(result.removedPositionCount)],
          ...(nextConfig ? [["Removed Target", "yes"] as [string, string]] : []),
        ]),
      ].join("\n"),
    });
  } catch (error) {
    failPortfolioCommand(ctx, error, `Failed to remove ${symbol} from "${portfolio.name}".`);
  }
}

async function removeFromPortfolioCommand(args: string[], file: string | undefined, exchange: string | undefined, ctx: CliCommandContext) {
  await withCollectionConfigData(ctx, async (context) => {
    const { portfolio, rest } = requirePortfolioArgs(context.config, args, file, "remove", REMOVE_USAGE, ctx);
    const list = await requireSymbolList(ctx, rest, file, REMOVE_USAGE, async (entries) => {
      const out: string[] = [];
      for (const entry of entries) {
        const trimmed = entry.trim();
        if (/\s/.test(trimmed) && (await context.store.loadTicker(trimmed) || await context.store.loadTicker(trimmed.toUpperCase()))) {
          out.push(trimmed);
        } else {
          out.push(...splitSymbolWords([entry]));
        }
      }
      return out;
    });
    if (list.single) {
      await removeTickerFromPortfolioCommand(portfolio, list.single, list.notes, exchange, ctx, context);
      return;
    }
    // Targets go with their holdings, all in one config write.
    let nextConfig = context.config;
    const rows = await removeSymbols({
      symbols: list.symbols,
      exchange,
      store: context.store,
      reject: unheldRefusal(portfolio, exchange),
      holds: (ticker) => ticker.metadata.portfolios.includes(portfolio.id),
      remove: (ticker) => {
        const result = removeTickerFromPortfolio(ticker, portfolio.id);
        const withoutTargets = result.changed ? withoutTarget(nextConfig, portfolio, ticker.metadata.ticker) : null;
        if (withoutTargets) nextConfig = withoutTargets;
        return { ...result, extra: { removedPositions: result.removedPositionCount, removedTarget: withoutTargets != null } };
      },
    });
    if (nextConfig !== context.config) await saveConfig(nextConfig);
    printSymbolRows(ctx, rows, { verb: "remove", collection: { kind: "portfolio", name: portfolio.name }, repeated: list.repeated, notes: list.notes });
  });
}

async function setPositionCommand(
  portfolioName: string,
  symbol: string,
  sharesValue: string,
  avgCostValue: string,
  rawCurrency: string | undefined,
  exchange: string | undefined,
  ctx: CliCommandContext,
  /** `--date` (an ISO day) and `--cost-fx`, read already; the client reads the date's FX closes. */
  cost: { date?: string; costFx?: number; history?: CostFxHistoryClient } = {},
  futuresTerms?: (symbol: string) => Promise<FuturesContractTermsPayload | null>,
) {
  await withCollectionMarketData(ctx, async ({ config, store, dataProvider }) => {
    try {
      const portfolio = requireManualPortfolio(config, portfolioName);
      rejectUnheldSymbol(symbol, exchange, portfolio.name);
      // Read before the symbol is looked up, so a bad number never reaches the network: a size typed
      // for a continuous future (GC=F) counts contracts. Zero is refused once the listing is known.
      const shares = parseAmountArg(sharesValue, positionQuantityLabel({ metadata: { ticker: symbol, assetCategory: undefined } }));
      const avgCost = parseAmountArg(avgCostValue, "Average cost");
      // The notes say which listing a bare symbol went to, and that a bare coin ticker is not the coin, as `portfolio add` does.
      // A bare symbol that reads as a future in a book of listings on another venue keeps the book's venue, or asks.
      const { ticker, notes } = await resolveListTicker(symbol, {
        store, dataProvider, exchange, member: (row) => row.metadata.portfolios.includes(portfolio.id),
      });
      // `1.250` and `1.000` ask which was meant, as `1,250` did above: a dot before three digits is as often thousands.
      const lots = ambiguousQuantityProblem(sharesValue, ticker, { listing: savedListingName(ticker).key });
      if (lots) throw new PortfolioCliError(lots);
      // Futures and listed options are held in contracts: a future uses its exchange terms, a standard OCC option 100 shares.
      const future = isFuturesTicker(ticker);
      const option = !future && isOptionTicker(ticker);
      const optionMultiplier = option ? defaultOptionContractMultiplier(ticker) : null;
      const size = await loadFuturesEntrySize(ticker, futuresTerms);
      const currency = resolveManualPositionCurrency(rawCurrency, ticker, portfolio, config.baseCurrency, size?.currency);
      // A cost about a hundred times the last price of a line quoted in pence is pence typed with no unit: asked, never stored.
      // Only a currency quoted in a hundredth (GBP as GBp) can be slipped so; the rest set the position without a quote.
      if (!rawCurrency?.trim() && !future && minorUnitCode(currency)) {
        const quote = await dataProvider.getQuote(ticker.metadata.ticker, ticker.metadata.exchange ?? "")
          .catch(logFailure("portfolio-list.position-set", "Reading the last price to check a cost's unit failed", null));
        const slip = hundredthsCostSlip(avgCost, currency, quote);
        if (slip && quote) {
          const retry = (unit: string) => ["gloom", "portfolio", "position", "set", portfolio.name, symbol, sharesValue, avgCostValue, unit,
            ...exchange ? ["--exchange", exchange] : [], ...cost.date ? ["--date", cost.date] : [],
            ...cost.costFx != null ? ["--cost-fx", String(cost.costFx)] : []].map(commandWord).join(" ");
          const listing = savedListingName(ticker).key;
          const options = { assetCategory: ticker.metadata.assetCategory };
          throw new PortfolioCliError(
            `${avgCostValue} is ${Math.round(slip.times)} times ${listing}'s last price, `
              + `${formatMarketPriceWithCurrency(quote.price, currency, options)}, and ${listing} trades in ${currencyUnitLabel(slip.minor)}: give the cost's currency.`,
            [
              `${formatMarketCostWithCurrency(avgCost, slip.minor, options)} (${formatMarketCostWithCurrency(avgCost / 100, currency, options)}) a share: ${retry(slip.minor)}`,
              `${formatMarketCostWithCurrency(avgCost, currency, options)} a share: ${retry(currency)}`,
            ].join("\n"),
          );
        }
      }
      // The first position of an empty manual portfolio sets its currency; the cost converts into the currency
      // `portfolio show` values the portfolio in once it is set, which is the base currency when that is not USD.
      const firstPosition = !hasOpenPortfolioPositions(portfolio.id, await store.loadAllTickers());
      const adopted = firstPosition ? adoptFirstPositionCurrency(config, portfolio.id, currency) : null;
      const valued = adopted ?? config;
      const portfolioCurrency = resolvePortfolioTotalsCurrency(
        valued.portfolios.find((entry) => entry.id === portfolio.id) ?? portfolio, valued.baseCurrency);
      const toPortfolio = createBaseConverter(dataProvider, heldCurrencyUnit(portfolioCurrency).currency);
      const costFx = await resolvePositionCostFx({
        date: cost.date, costFx: cost.costFx, history: cost.history ?? apiClient,
        currency, portfolioCurrency, listing: savedListingName(ticker).key, wording: CLI_COST_FX_WORDING,
        // Today's rate, in the units the lot is held in: what a typed rate is checked against.
        todaysRate: async () => (await toPortfolio(1, heldCurrencyUnit(currency).currency))
          / heldCurrencyUnit(currency).divisor * heldCurrencyUnit(portfolioCurrency).divisor,
      });
      const result = setPositionKeepingLotRates(ticker, portfolio.id, {
        shares,
        avgCost,
        currency,
        ...(size ? { multiplier: size.multiplier } : {}),
        ...(cost.date ? { dateAcquired: cost.date } : {}),
        ...(costFx ? { costFx: costFx.costFx } : {}),
      }, `${portfolioCurrency} per ${currency}`);
      const lot = result.ticker.metadata.positions.find((position) => position.portfolio === portfolio.id);
      const multiplier = lot?.multiplier;
      if (future && !multiplier) {
        notes.push(`No contract size is known for ${savedListingName(result.ticker).label}, so its value and P&L are not shown.`);
      }
      await store.saveTicker(result.ticker);
      if (adopted) await saveConfig(adopted);
      // Said, never silent: a book named "LatAm Book USD" otherwise totals in BRL from its first PETR4 lot on.
      const currencyNote = adopted && portfolioCurrency !== portfolio.currency
        ? firstPositionCurrencyNote(portfolio, portfolioCurrency) : null;
      if (currencyNote?.warning) notes.push(currencyNote.text);
      const saved = savedListingName(result.ticker);
      const quantity = formatMarketQuantity(shares, { assetCategory: result.ticker.metadata.assetCategory });
      // A cost in another currency converts at the rate it was bought at when the lot has one, else at the close of the
      // purchase date it kept, as portfolio show reads it, else at today's, and says so.
      const foreign = !sameCurrency(currency, portfolioCurrency);
      const storedRate = lot ? lotCostFxRate(lot, currency, portfolioCurrency) : null;
      const dated = foreign && storedRate === null && lot?.dateAcquired
        ? (await loadPurchaseDateCostFx([result.ticker], { into: portfolioCurrency, history: cost.history ?? apiClient, portfolioId: portfolio.id }))
          .values().next().value ?? null
        : null;
      const boughtRate = storedRate ?? dated?.rate ?? null;
      const rateDate = storedRate !== null ? lot?.costFxDate ?? null : dated?.date ?? null;
      const rateSource = storedRate !== null ? lot?.costFxSource ?? "saved" : dated ? "close" : null;
      // The purchase date shows where it was given or sets the rate; a lot in the portfolio's currency otherwise prints as it did.
      const purchaseDate = lot?.dateAcquired && (cost.date || foreign) ? lot.dateAcquired : null;
      ctx.printResult({
        data: {
          changed: true, ...listingFields(saved), portfolio: portfolio.name, shares, avgCost, currency,
          ...(future ? { contractMultiplier: multiplier ?? null, contractSize: size?.size ?? null }
            : option ? { contractMultiplier: multiplier ?? optionMultiplier ?? null,
              contractSize: (multiplier ?? optionMultiplier) != null ? optionContractSizeLabel((multiplier ?? optionMultiplier)!) : null }
            : {}),
          ...(purchaseDate ? { dateAcquired: purchaseDate } : {}),
          ...(foreign ? {
            costFxRate: boughtRate, costFxCurrency: portfolioCurrency, costFxDate: rateDate, costFxSource: rateSource,
            costFxFromCurrency: currency, costFxToCurrency: portfolioCurrency,
            costFxAppliedRate: boughtRate, costFxAppliedRateExact: boughtRate === null ? null : String(boughtRate),
          } : {}),
          ...(currencyNote ? { totalsCurrency: portfolioCurrency } : {}),
        },
        warnings: notes.length > 0 ? notes : undefined,
      }, {
        text: () => [
          cliStyles.success(`Set position for ${saved.label} in "${portfolio.name}".`),
          renderStats([
            future
              ? ["Contracts", futuresQuantityText(quantity, size ?? (multiplier ? { size: formatMarketQuantity(multiplier) } : null))]
              : option
                ? ["Contracts", futuresQuantityText(quantity, (multiplier ?? optionMultiplier) ? { size: optionContractSizeLabel((multiplier ?? optionMultiplier)!) } : null)]
                : ["Shares", quantity],
            ["Average Cost", formatMarketCostWithCurrency(avgCost, currency, { assetCategory: result.ticker.metadata.assetCategory })],
            ["Currency", currency],
            ...(purchaseDate ? [["Purchase Date", purchaseDate] as [string, string]] : []),
            ...(boughtRate !== null
              ? [["Cost FX", `${formatFxRate(boughtRate)} ${portfolioCurrency} per ${currency}${rateDate ? ` (${rateDate} close)` : ""}`] as [string, string]]
              : []),
          ]),
          ...(foreign && boughtRate === null
            ? [cliStyles.muted(lot?.dateAcquired
              ? `Cost converted at today's rate into ${portfolioCurrency}: the FX close of the purchase date could not be read.`
              : `Cost converted at today's rate into ${portfolioCurrency}; add --date or --cost-fx to use the rate when bought.`)]
            : []),
          ...(currencyNote && !currencyNote.warning ? [cliStyles.muted(currencyNote.text)] : []),
        ].join("\n"),
      });
    } catch (error) {
      failPortfolioCommand(ctx, error, `Failed to set position for ${symbol} in "${portfolioName}".`);
    }
  });
}

/**
 * What the first position of a book that follows its holdings' currency says
 * when it moves the book off the one it had: a line, `"LatAm Book USD" now
 * totals in BRL, its first position's currency.`, and a warning only when
 * the book holds cash or targets already, which were set beside its old
 * totals: `..., its cash and targets included. To keep USD, recreate it with
 * --currency USD.`
 */
function firstPositionCurrencyNote(portfolio: Portfolio, adopted: string): { text: string; warning: boolean } {
  const note = `"${portfolio.name}" now totals in ${adopted}, its first position's currency`;
  const held = [
    portfolioCashBalances(portfolio).some((balance) => balance.amount !== 0) ? "cash" : null,
    Object.keys(portfolio.targetWeights ?? {}).length > 0 ? "targets" : null,
  ].filter((part): part is string => part !== null);
  if (held.length === 0) return { text: `${note}.`, warning: false };
  const was = portfolio.currency;
  return { text: `${note}, its ${held.join(" and ")} included. To keep ${was}, recreate it with --currency ${was}.`, warning: true };
}

/**
 * Sets the position, saying how to go on when the lots it replaces were
 * bought at FX rates one position cannot keep: give the whole position's rate.
 */
function setPositionKeepingLotRates(ticker: TickerRecord, portfolioId: string, input: SetManualPortfolioPositionInput, pair: string) {
  try {
    return setManualPortfolioPosition(ticker, portfolioId, input);
  } catch (error) {
    if (error instanceof LotCostFxMergeError) {
      throw new PortfolioCliError(error.message, `Give the rate the whole position was bought at: --cost-fx <${pair}>, or its purchase --date.`);
    }
    throw error;
  }
}

/** `--date`: the day the position was bought, as an ISO day, no later than today (UTC). */
function parsePurchaseDate(value: string, ctx: CliCommandContext): string {
  try {
    return readPurchaseDate(value, CLI_COST_FX_WORDING);
  } catch (error) {
    return ctx.fail(errorMessage(error), POSITION_USAGE);
  }
}

/** `--cost-fx`: one unit of the position's currency in the portfolio's when it was bought, a positive number (32,15 reads as 32.15). */
function parseCostFx(value: string, ctx: CliCommandContext): number {
  try {
    return readCostFxRate(value, CLI_COST_FX_WORDING);
  } catch (error) {
    return ctx.fail(errorMessage(error), POSITION_USAGE);
  }
}

const CURRENCY_CODE = /^[A-Za-z]{3}$/;

/**
 * `<portfolio...> <amount> [currency]`: a portfolio name may have spaces, the
 * amount and currency do not. The words before an amount and a code that name
 * a portfolio make those the amount and currency, even when the amount is
 * malformed, so its error says so rather than that no portfolio has the name.
 */
function parseCashArgs(rest: string[], portfolios: readonly Portfolio[]): { name: string; amount: string; currency?: string } | null {
  const last = rest.at(-1);
  const beforeLast = rest.at(-2);
  const withCurrency = rest.length >= 3 && last && beforeLast && CURRENCY_CODE.test(last)
    ? { name: rest.slice(0, -2).join(" "), amount: beforeLast, currency: last.toUpperCase() }
    : null;
  // An amount that reads two ways is still the amount here, so its error names both readings.
  if (withCurrency && (findNamedCollection(portfolios, withCurrency.name) || parseTypedNumber(withCurrency.amount).kind !== "invalid")) {
    return withCurrency;
  }
  if (rest.length >= 2 && last) return { name: rest.slice(0, -1).join(" "), amount: last };
  return null;
}

/** Balances as a confirmation lists them: HK$39,000.00 and $1,200.00. */
function cashBalancesText(balances: readonly PortfolioCash[]): string {
  const amounts = balances.map((balance) => formatAllocationMoney(balance.amount, balance.currency));
  return amounts.length <= 1 ? amounts.join("") : `${amounts.slice(0, -1).join(", ")} and ${amounts.at(-1)!}`;
}

/** The line that says what cash a portfolio holds after a change, once it holds more than one currency's; else null. */
function cashHeldNote(portfolio: Portfolio, balances: readonly PortfolioCash[], totalsCurrency: string): string | null {
  if (balances.length < 2) return null;
  return `"${portfolio.name}" holds cash in ${balances.length} currencies, ${cashBalancesText(balances)}; reports convert each into ${totalsCurrency}.`;
}

async function setCashCommand(rest: string[], ctx: CliCommandContext) {
  await withConfigData(ctx, async ({ config, persistence }) => {
    const parsed = parseCashArgs(rest, config.portfolios);
    if (!parsed?.name) ctx.fail(CASH_USAGE);
    try {
      const portfolio = requirePortfolio(config, parsed.name);
      const totalsCurrency = resolvePortfolioTotalsCurrency(portfolio, config.baseCurrency);
      // An amount of a currency reads by its units: 500,000 USD is half a million, 1,234 KWD could be either.
      const currency = parsed.currency ?? totalsCurrency;
      const amount = parseAmountArg(parsed.amount, "Cash amount", currency);
      const { config: next, replaced, balances } = setPortfolioCash(config, portfolio.id, { amount, currency });
      await saveConfig(next);
      // Only this currency's balance changes: a portfolio holds one per currency, and the others stay.
      const replacing = replaced ? `, replacing ${formatAllocationMoney(replaced.amount, replaced.currency)}` : "";
      const which = balances.length > 1 ? `${currency} cash` : "cash";
      console.log(cliStyles.success(`Set ${which} in "${portfolio.name}" to ${formatAllocationMoney(amount, currency)}${replacing}.`));
      const held = cashHeldNote(portfolio, balances, totalsCurrency);
      if (held) console.log(cliStyles.muted(held));
      const account = findCachedPortfolioAccount(config, portfolio, persistence.resources);
      if (account && Number.isFinite(account.totalCashValue)) {
        console.log(cliStyles.warning(
          `The broker account reports its own cash, ${formatAllocationMoney(account.totalCashValue, account.currency || currency)}; reports show that balance instead.`,
        ));
      }
    } catch (error) {
      failPortfolioCommand(ctx, error, `Failed to set cash in "${parsed.name}".`);
    }
  });
}

/**
 * `<portfolio...> [currency]`: a last word that is a currency code, after
 * words that name a portfolio, is the currency to clear; otherwise every word
 * is the name (a portfolio called "Baht THB").
 */
function parseCashClearArgs(rest: string[], portfolios: readonly Portfolio[]): { name: string; currency?: string } {
  const last = rest.at(-1);
  if (rest.length >= 2 && last && CURRENCY_CODE.test(last)) {
    const name = rest.slice(0, -1).join(" ");
    if (findNamedCollection(portfolios, name)) return { name, currency: last.toUpperCase() };
  }
  return { name: rest.join(" ") };
}

async function clearCashCommand(rest: string[], ctx: CliCommandContext) {
  await withConfigData(ctx, async ({ config }) => {
    const { name, currency } = parseCashClearArgs(rest, config.portfolios);
    try {
      const portfolio = requirePortfolio(config, name);
      const totalsCurrency = resolvePortfolioTotalsCurrency(portfolio, config.baseCurrency);
      const result = clearPortfolioCash(config, portfolio.id, currency);
      if (result.removed.length === 0) {
        const held = result.balances.length > 0 ? ` It holds ${result.balances.map((balance) => balance.currency).join(" and ")}.` : "";
        console.log(cliStyles.warning(currency
          ? `"${portfolio.name}" has no ${currency} cash recorded.${held}`
          : `"${portfolio.name}" has no cash recorded.`));
        return;
      }
      await saveConfig(result.config);
      // One currency of several names it and what stays; all of it names each balance that went once there were several.
      if (currency) {
        const left = result.balances.length > 0 ? `; ${cashBalancesText(result.balances)} ${result.balances.length === 1 ? "stays" : "stay"}` : "";
        const what = result.balances.length > 0 ? `${currency} cash` : "cash";
        console.log(cliStyles.success(`Cleared the ${what} in "${portfolio.name}" (${cashBalancesText(result.removed)})${left}.`));
      } else {
        console.log(cliStyles.success(result.removed.length > 1
          ? `Cleared the cash in "${portfolio.name}": ${cashBalancesText(result.removed)}.`
          : `Cleared the cash in "${portfolio.name}".`));
      }
      const held = cashHeldNote(portfolio, result.balances, totalsCurrency);
      if (held) console.log(cliStyles.muted(held));
    } catch (error) {
      failPortfolioCommand(ctx, error, `Failed to clear the cash in "${name}".`);
    }
  });
}

/** The note under a target change when the targets do not add up to the whole portfolio, else null. */
function targetSumNote(config: AppConfig, portfolioId: string, tickers: readonly TickerRecord[]): string | null {
  const portfolio = config.portfolios.find((entry) => entry.id === portfolioId);
  const listed = new Set([CASH_SYMBOL, ...tickers.filter((ticker) => ticker.metadata.portfolios.includes(portfolioId)).map((ticker) => ticker.metadata.ticker)]);
  let sum: number | null = null;
  for (const [symbol, weight] of Object.entries(portfolio?.targetWeights ?? {})) {
    if (listed.has(symbol)) sum = (sum ?? 0) + weight;
  }
  // A book that holds a short is weighed, and targeted, against its gross exposure.
  const short = tickers.some((ticker) => ticker.metadata.positions.some((position) => position.portfolio === portfolioId && position.shares < 0));
  const note = describeTargetSum(sum, short ? "gross" : "total");
  return note ? cliStyles.muted(note) : null;
}

/**
 * The portfolio's own row for a listing, without a search when it is already
 * listed. A named exchange (SAN:EPA, or SAN --exchange EPA) matches only a row
 * on that venue, whatever key the row is saved under: a bare SAN row is one
 * listing, Paris or New York, never both. A bare SAN takes the row saved under
 * that key, else any row of the symbol.
 */
async function findListedTicker(store: TickerRepository, portfolio: Portfolio, symbol: string, exchange?: string): Promise<TickerRecord | null> {
  const listed = (await store.loadAllTickers()).filter((ticker) => ticker.metadata.portfolios.includes(portfolio.id));
  const savedAs = (ticker: TickerRecord, key: string) => ticker.metadata.ticker.toUpperCase() === key;
  const listedAs = (listing: ListingArg) => {
    if (!listing.exchange) {
      const sameSymbol = listed.filter((ticker) => parsePublicTickerKey(ticker.metadata.ticker).symbol === listing.symbol);
      return sameSymbol.find((ticker) => savedAs(ticker, listing.symbol)) ?? sameSymbol[0] ?? null;
    }
    // 7203:TSE is the row on any venue TSE names.
    const keys = listingKeys(listing);
    const onVenue = listed.filter((ticker) => keys.includes(canonicalTickerKey(ticker.metadata.ticker, ticker.metadata.exchange)));
    // The key as saved (VTI:XMEX), else the same listing under another spelling of its venue (VTI:BMV).
    return onVenue.find((ticker) => keys.some((key) => savedAs(ticker, key))) ?? onVenue[0] ?? null;
  };
  // GARAN.IS is the row of GARAN:BIST, else a row the portfolio still holds under that key (a broker's).
  for (const listing of [parseListingArg(symbol, exchange, { listingSuffix: true }), ...savedListingCandidates(symbol, exchange)]) {
    const row = listedAs(listing);
    if (row) return row;
  }
  return null;
}

/** What a target command reports for the cash line, in the fields a listing has. */
const CASH_LISTING = { key: CASH_SYMBOL, symbol: CASH_SYMBOL, exchange: "", name: null };

async function setTargetCommand(rest: string[], exchange: string | undefined, ctx: CliCommandContext) {
  const rawWeight = rest.at(-1);
  const symbol = rest.at(-2);
  const name = rest.slice(0, -2).join(" ");
  if (!name || !symbol || !rawWeight) ctx.fail(TARGET_USAGE);
  await withCollectionMarketData(ctx, async ({ config, store, dataProvider }) => {
    try {
      const portfolio = requirePortfolio(config, name);
      const weight = parseTargetWeight(rawWeight);
      if (isCashArgument(symbol, exchange)) {
        const next = setPortfolioTargetWeight(config, portfolio.id, CASH_SYMBOL, weight);
        await saveConfig(next);
        const note = targetSumNote(next, portfolio.id, await store.loadAllTickers());
        ctx.printResult({
          data: { changed: true, ...listingFields(CASH_LISTING), portfolio: portfolio.name, targetWeight: weight },
        }, {
          text: () => [cliStyles.success(`Set the cash target in "${portfolio.name}" to ${formatAllocationWeight(weight)}.`), note].filter(Boolean).join("\n"),
        });
        return;
      }
      let ticker = await findListedTicker(store, portfolio, symbol, exchange);
      let added = false;
      let notes: string[] = [];
      if (ticker) {
        // A bare coin ticker the portfolio holds as a fund says so here too.
        const listing = parseListingArg(symbol, exchange);
        const coinNote = listing.exchange ? null : savedListingCoinNote(listing.symbol, ticker);
        if (coinNote) notes = [coinNote];
      } else {
        const { ticker: resolved, notes: resolvedNotes } = await resolveListTicker(symbol, {
          store, dataProvider, exchange, member: (row) => row.metadata.portfolios.includes(portfolio.id),
        });
        notes = resolvedNotes;
        if (!resolved.metadata.portfolios.includes(portfolio.id)) {
          if (!isManualPortfolio(portfolio)) {
            throw new PortfolioCliError(
              `${savedListingName(resolved).label} is not in "${portfolio.name}".`,
              "A broker portfolio lists what the broker holds; set targets on its holdings.",
            );
          }
          const membership = addTickerToPortfolio(resolved, portfolio.id);
          await store.saveTicker(membership.ticker);
          added = true;
          ticker = membership.ticker;
        } else {
          ticker = resolved;
        }
      }
      const next = setPortfolioTargetWeight(config, portfolio.id, ticker.metadata.ticker, weight);
      await saveConfig(next);
      const saved = savedListingName(ticker);
      const note = targetSumNote(next, portfolio.id, await store.loadAllTickers());
      ctx.printResult({
        data: { changed: true, ...listingFields(saved), portfolio: portfolio.name, targetWeight: weight, added },
        warnings: notes.length > 0 ? notes : undefined,
      }, {
        text: () => [
          added ? cliStyles.success(`Added ${saved.label} to "${portfolio.name}".`) : null,
          cliStyles.success(`Set the target for ${saved.label} in "${portfolio.name}" to ${formatAllocationWeight(weight)}.`),
          note,
        ].filter(Boolean).join("\n"),
      });
    } catch (error) {
      failPortfolioCommand(ctx, error, `Failed to set the target for ${symbol} in "${name}".`);
    }
  });
}

async function clearTargetCommand(rest: string[], exchange: string | undefined, ctx: CliCommandContext) {
  if (rest.length === 0) ctx.fail(TARGET_USAGE);
  await withCollectionConfigData(ctx, async ({ config, store }) => {
    try {
      // The whole argument naming a portfolio clears every target; otherwise the last word is the symbol.
      const whole = findNamedCollection(config.portfolios, rest.join(" ")) != null;
      const portfolio = requirePortfolio(config, whole ? rest.join(" ") : rest.slice(0, -1).join(" "));
      const rawSymbol = whole ? undefined : rest.at(-1);
      const cash = rawSymbol != null && isCashArgument(rawSymbol, exchange);
      const listing = rawSymbol == null || cash ? null : parseListingArg(rawSymbol, exchange, { listingSuffix: true });
      // The row the listing is: the portfolio's own, else any saved one; a target is kept under that row's key.
      const ticker = listing ? await findListedTicker(store, portfolio, rawSymbol!, exchange) ?? await loadSavedListing(store, listing) : null;
      const saved = ticker ? savedListingName(ticker) : null;
      const symbol = cash ? CASH_SYMBOL : ticker?.metadata.ticker ?? listing?.key;
      const { config: next, removed } = clearPortfolioTargetWeights(config, portfolio.id, symbol);
      const fields = cash ? listingFields(CASH_LISTING) : saved ? listingFields(saved) : listing ? listingFields({ ...listing, name: null }) : {};
      const named = saved?.label ?? listing?.key ?? CASH_SYMBOL;
      const data = { changed: removed.length > 0, ...fields, portfolio: portfolio.name, removedTargets: removed.length };
      if (removed.length === 0) {
        ctx.printResult({ data }, { text: () => cliStyles.warning(symbol ? `"${portfolio.name}" has no target for ${named}.` : `"${portfolio.name}" has no targets.`) });
        return;
      }
      await saveConfig(next);
      ctx.printResult({ data }, {
        text: () => cliStyles.success(
          symbol
            ? `Cleared the ${cash ? "cash target" : `target for ${named}`} in "${portfolio.name}".`
            : `Cleared ${removed.length} target${removed.length === 1 ? "" : "s"} in "${portfolio.name}".`,
        ),
      });
    } catch (error) {
      failPortfolioCommand(ctx, error, `Failed to clear targets in "${rest.join(" ")}".`);
    }
  });
}

async function showTargetsCommand(name: string, ctx: CliCommandContext) {
  await withConfigData(ctx, async ({ config, store }) => {
    try {
      const portfolio = requirePortfolio(config, name);
      const tickers = await store.loadAllTickers();
      const bySymbol = new Map(tickers.map((ticker) => [ticker.metadata.ticker, ticker]));
      const rows = Object.entries(portfolio.targetWeights ?? {})
        .sort(([left], [right]) => (left === CASH_SYMBOL ? 1 : right === CASH_SYMBOL ? -1 : left.localeCompare(right)))
        .map(([symbol, targetWeight]) => {
          const ticker = bySymbol.get(symbol);
          return {
            symbol,
            name: symbol === CASH_SYMBOL ? "Cash" : ticker?.metadata.name ?? null,
            targetWeight,
            listed: symbol === CASH_SYMBOL || !!ticker?.metadata.portfolios.includes(portfolio.id),
          };
        });
      if (ctx.cliOptions.format !== "text") {
        ctx.printResult({ data: rows, metadata: { portfolioId: portfolio.id, portfolioName: portfolio.name } });
        return;
      }
      console.log(cliStyles.bold(`${portfolio.name} targets`));
      if (rows.length === 0) {
        console.log(cliStyles.muted(`No targets. Set one with: gloom portfolio target set "${portfolio.name}" <symbol|CASH> <weight%>`));
        return;
      }
      console.log("");
      const window = windowTextRows(rows, ctx.cliOptions);
      console.log(renderTable(
        [{ header: "Ticker" }, { header: "Name" }, { header: "Target", align: "right" }],
        // A saved row reads as its listing (SAN:NYSE); a target whose row is not saved keeps its key.
        window.rows.map((row) => {
          const saved = row.symbol === CASH_SYMBOL ? undefined : bySymbol.get(row.symbol);
          return [
            saved ? listingLabel(saved) : row.symbol,
            row.listed ? row.name ?? "" : cliStyles.muted("not in this portfolio"),
            formatAllocationWeight(row.targetWeight),
          ];
        }),
      ));
      if (window.note) console.log(cliStyles.muted(window.note));
      const note = targetSumNote(config, portfolio.id, tickers);
      if (note) console.log(note);
    } catch (error) {
      failPortfolioCommand(ctx, error, `Failed to show targets for "${name}".`);
    }
  });
}

interface ThirteenFImportOptions {
  query: string;
  top: number;
  name: string | undefined;
  notional: number;
  replace: boolean;
}

/** An import option's value; a flag given without one fails rather than reading as left out. */
function takeImportValue(args: string[], flag: string, ctx: CliCommandContext): string | undefined {
  if (!args.some((arg) => arg === flag || arg.startsWith(`${flag}=`))) return undefined;
  const value = takeOption(args, flag)?.trim();
  if (!value || value.startsWith("--")) ctx.fail(`${flag} needs a value.`, IMPORT_USAGE);
  return value;
}

function parseImportOptions(args: string[], ctx: CliCommandContext): ThirteenFImportOptions {
  const query = takeImportValue(args, "--13f", ctx);
  const top = takeImportValue(args, "--top", ctx);
  const name = takeImportValue(args, "--name", ctx);
  const notional = takeImportValue(args, "--notional", ctx);
  const replace = takeFlag(args, "--replace");
  if (takeFlag(args, "--merge")) ctx.fail("--merge is an option of portfolio import <file>; a 13F import fills an empty portfolio or replaces one with --replace.", IMPORT_USAGE);
  if (!query) ctx.fail("portfolio import needs a manager: --13f <CIK|fund name>.", IMPORT_USAGE);
  if (args.length > 0) {
    ctx.fail(`portfolio import takes its manager and portfolio as options; got ${args.join(" ")}.`, `Quote a name with spaces, as in --13f "Berkshire Hathaway".\n${IMPORT_USAGE}`);
  }
  const count = top == null ? IMPORT_DEFAULT_TOP : Number(top);
  if (!Number.isInteger(count) || count < 1 || count > IMPORT_MAX_TOP) ctx.fail(`--top must be a whole number from 1 to ${IMPORT_MAX_TOP}.`);
  let amount = IMPORT_DEFAULT_NOTIONAL;
  try {
    // The notional is in USD, so 250,000 is a quarter million.
    if (notional != null) amount = readCurrencyAmount(notional, "--notional", "USD");
  } catch (error) {
    ctx.fail(errorMessage(error));
  }
  if (!Number.isFinite(amount) || amount <= 0) ctx.fail("--notional must be an amount above zero, such as --notional 250000.");
  return { query, top: count, name: name || undefined, notional: amount, replace };
}

/** `portfolio import <file>`: the file, the portfolio to fill and how; a 13F's options are refused. */
function parsePositionsImportOptions(args: string[], ctx: CliCommandContext): PositionsImportOptions {
  const name = takeImportValue(args, "--name", ctx);
  // --listing IE00B4L5Y983=IWDA:AMS, as often as there are positions to choose for.
  const listings = new Map<string, string>();
  for (let listing = takeImportValue(args, "--listing", ctx); listing; listing = takeImportValue(args, "--listing", ctx)) {
    const match = /^([^=\s]+)=(\S+)$/.exec(listing);
    if (!match) ctx.fail(`--listing needs an ISIN or symbol and the listing to use, as in --listing IE00B4L5Y983=IWDA:AMS; got ${listing}.`, POSITIONS_IMPORT_USAGE);
    listings.set(match![1]!.toUpperCase(), match![2]!.toUpperCase());
  }
  const merge = takeFlag(args, "--merge");
  const replace = takeFlag(args, "--replace");
  if (merge && replace) ctx.fail("Give --merge or --replace, not both.", POSITIONS_IMPORT_USAGE);
  const thirteenF = args.find((arg) => /^--(?:top|notional)(?:=|$)/.test(arg));
  if (thirteenF) ctx.fail(`${thirteenF.split("=")[0]} is an option of portfolio import --13f.`, IMPORT_USAGE);
  const flag = args.find((arg) => arg.startsWith("--"));
  if (flag) ctx.fail(`Unknown option ${flag.split("=")[0]} for portfolio import.`, POSITIONS_IMPORT_USAGE);
  if (args.length === 0) ctx.fail("portfolio import needs a positions file (CSV), or a manager with --13f <CIK|fund name>.", IMPORT_USAGE);
  if (args.length > 1) {
    ctx.fail(`portfolio import reads one file; got ${args.join(" ")}.`, `Quote a path with spaces, and name the portfolio with --name.\n${POSITIONS_IMPORT_USAGE}`);
  }
  return { path: args[0]!, name: name || undefined, mode: merge ? "merge" : replace ? "replace" : null, ...listings.size > 0 ? { listings } : {} };
}

/**
 * A manual portfolio from a manager's latest 13F: its largest common-stock
 * lines that resolve to a listing, weighted by reported value, as a notional
 * the user can see. An existing portfolio of that name is filled only when it
 * is empty, or replaced with --replace; never overwritten silently.
 */
async function importThirteenFCommand(options: ThirteenFImportOptions, ctx: CliCommandContext) {
  // The manager's holdings as `fn 13F <manager>` reports them, through the 13F function of the plugins that are on.
  const thirteenF = ctx.plugins.flatMap((plugin) => plugin.paneTemplates ?? []).find((template) => template.shortcut?.prefix === "13F")?.headless;
  if (!thirteenF) ctx.fail("13F filings are not available: the Ownership & Insiders plugin is off.", "Turn it on with gloom plugin enable ownership.");
  await withCollectionMarketData(ctx, async ({ config, store, dataProvider }) => {
    try {
      const report = await thirteenF.load(
        { rawArgument: options.query, argument: options.query, symbols: [], options: { view: "holdings", limit: IMPORT_13F_ROWS } },
        { marketData: dataProvider, apiClient, config, signal: new AbortController().signal },
      );
      const source = importSource(report.metadata);
      const rows = "rows" in report && Array.isArray(report.rows) ? report.rows : [];
      if (!source) throw new PortfolioCliError(`No dated 13F holdings report found for "${options.query}".`);
      const detail = { cik: source.cik, name: source.name };
      const name = options.name ?? `${detail.name} 13F`;
      const existing = findNamedCollection(config.portfolios, name);
      if (existing && !isManualPortfolio(existing)) {
        throw new PortfolioCliError(`Portfolio "${existing.name}" is broker-managed and cannot be imported into.`, "Name another with --name.");
      }
      const members = existing ? (await store.loadAllTickers()).filter((ticker) => ticker.metadata.portfolios.includes(existing.id)) : [];
      if (existing && members.length > 0 && !options.replace) {
        throw new PortfolioCliError(
          `Portfolio "${existing.name}" already exists with ${members.length} ticker${members.length === 1 ? "" : "s"}.`,
          `Add --replace to replace them with this 13F, or --name to import into a new portfolio.\n${IMPORT_USAGE}`,
        );
      }

      // The largest lines first; a line that cannot be a position, or whose ticker does not resolve, gives way to the next.
      const picked: Array<{ line: ThirteenFImportLine; ticker: TickerRecord }> = [];
      const skipped: Array<{ label: string; reason: string }> = [];
      for (const line of rankThirteenFLines(rows)) {
        if (picked.length >= options.top) break;
        const label = line.ticker || line.issuer;
        if (line.skip) { skipped.push({ label, reason: line.skip }); continue; }
        try {
          const ticker = await resolveTickerForCli(line.ticker, store, dataProvider);
          const same = picked.find((entry) => entry.ticker.metadata.ticker === ticker.metadata.ticker);
          if (same) { skipped.push({ label, reason: `same listing as ${same.line.ticker}` }); continue; }
          picked.push({ line, ticker });
        } catch (error) {
          skipped.push({ label, reason: `ticker did not resolve (${errorMessage(error)})` });
        }
      }
      if (picked.length === 0) {
        throw new PortfolioCliError(`None of ${detail.name}'s 13F lines could be imported.`, skipped.map((entry) => `${entry.label}: ${entry.reason}`).join("\n"));
      }
      const reported = report.metadata?.currentReportedValue;
      const filingValue = typeof reported === "number" && Number.isFinite(reported) ? reported : null;
      const positions = notionalPositions(picked.map((entry) => entry.line), options.notional, filingValue);

      let nextConfig = config;
      let portfolio: Portfolio;
      if (existing) {
        portfolio = existing;
        for (const member of members) {
          const removed = removeTickerFromPortfolio(member, existing.id);
          if (removed.changed) await store.saveTicker(removed.ticker);
        }
        nextConfig = clearPortfolioTargetWeights(nextConfig, existing.id).config;
      } else {
        const created = createManualPortfolio(nextConfig, name, "USD");
        nextConfig = created.config;
        portfolio = created.portfolio;
      }
      // The 13F's own weights, by the listing each line became: what PORT --since filed buys at the filing-date close.
      const weights: Record<string, number> = {};
      for (const [index, position] of positions.entries()) {
        const resolved = picked[index]!.ticker;
        weights[resolved.metadata.ticker] = (weights[resolved.metadata.ticker] ?? 0) + position.weight;
        // Reread: replacing the old positions may have saved this listing since it resolved.
        const ticker = await store.loadTicker(resolved.metadata.ticker) ?? resolved;
        const result = setManualPortfolioPosition(ticker, portfolio.id, { shares: position.shares, avgCost: position.avgCost, currency: "USD" });
        await store.saveTicker(result.ticker);
      }
      nextConfig = adoptFirstPositionCurrency(nextConfig, portfolio.id, "USD") ?? nextConfig;
      nextConfig = { ...nextConfig, portfolios: nextConfig.portfolios.map((entry) => entry.id === portfolio.id ? { ...entry, importedFrom: { ...source, weights } } : entry) };
      await saveConfig(nextConfig);

      const importedShare = filingValue ? picked.reduce((sum, entry) => sum + entry.line.value, 0) / filingValue : null;
      const action = !existing ? "created" : members.length > 0 ? "replaced" : "filled";
      const lines = positions.map((position, index) => ({ ...position, ...listingFields(savedListingName(picked[index]!.ticker)) }));
      ctx.printResult({
        data: {
          changed: true, action, portfolio: portfolio.name, portfolioId: portfolio.id, importedFrom: source,
          notional: options.notional, currency: "USD", importedShareOfFiling: importedShare,
          removedTickers: members.length, positions: lines, skipped,
        },
      }, {
        text: () => [
          cliStyles.success(`${action === "created" ? "Created portfolio" : action === "replaced" ? `Replaced the ${members.length} ticker${members.length === 1 ? "" : "s"} in` : "Filled the empty portfolio"} "${portfolio.name}" with the top ${positions.length} positions of ${detail.name}'s 13F (CIK ${detail.cik}).`),
          importedFromText({ importedFrom: source }),
          `Shares are a ${formatAllocationMoney(options.notional, "USD", { whole: true })} notional at the filing's quarter-end prices${importedShare != null ? `; these lines are ${formatAllocationWeight(importedShare * 100)} of its reported value` : ""}.`,
          "",
          renderTable(
            [{ header: "Ticker" }, { header: "Name" }, { header: "Weight", align: "right" }, { header: "13F %", align: "right" }, { header: "Shares", align: "right" }, { header: "Cost", align: "right" }],
            lines.map((line) => [line.listing, line.name ?? line.issuer, formatAllocationWeight(line.weight * 100), formatAllocationWeight(line.filingWeight == null ? null : line.filingWeight * 100), formatMarketQuantity(line.shares), formatMarketCostWithCurrency(line.avgCost, "USD")]),
          ),
          ...(skipped.length ? ["", cliStyles.warning(`Skipped: ${skipped.map((entry) => `${entry.label} (${entry.reason})`).join("; ")}`)] : []),
          renderStats([["ID", portfolio.id]]),
        ].filter((line) => line != null).join("\n"),
      });
    } catch (error) {
      failPortfolioCommand(ctx, error, `Failed to import the 13F of "${options.query}".`);
    }
  });
}

const IMPORT_FLAGS = new Set(["--13f", "--top", "--name", "--notional", "--replace", "--merge"]);

/** The actions `portfolio` takes; any other first word names a portfolio to show. */
const KNOWN_ACTIONS = new Set(["list", "show", "create", "delete", "rm", "add", "remove", "position", "cash", "target", "targets", "import"]);
/** The subcommands as help lists them, for a word that is none of them. */
const LISTED_ACTIONS = ["list", "show", "create", "delete", "add", "remove", "position", "cash", "target", "import"];

/** `portfolio rebalance Main`: no collection is named "rebalance Main", so the first word was meant as a subcommand. */
function unknownPortfolioAction(args: readonly string[], config: AppConfig): { message: string; details: string } | null {
  const [word = "", ...rest] = args;
  const near = suggestCliCommand(word, LISTED_ACTIONS);
  // One word close to no subcommand is a collection's name mistyped, which the generic answer lists.
  if (rest.length === 0 && !near) return null;
  const named = rest.length > 0 ? findCollection(config, rest.join(" ")) : null;
  const book = named?.kind === "portfolio" ? shellWord(named.name) : "<portfolio>";
  return {
    message: `"${word}" is not a portfolio subcommand, and no portfolio or watchlist is named "${args.join(" ")}".`,
    details: [
      near ? `Did you mean: gloom portfolio ${[near, ...rest].map(shellWord).join(" ")}` : `Subcommands: ${LISTED_ACTIONS.join(", ")}`,
      `Weights, drift and the trades that rebalance a book: gloom portfolio show ${book}`,
      `Set a target weight: gloom portfolio target set ${book} <symbol|CASH> <weight%>`,
    ].join("\n"),
  };
}

/** How `portfolio show` prices a book, said in its help. */
const VALUE_HELP = {
  title: "Value",
  lines: [
    "show prices each holding at its latest print, pre-market and after hours included, as brokers do, and says so under the title. As of (UTC) is when each row's price is from.",
    "--close prices the book at the regular close instead: Value is Last times the shares, P&L, weights and the total follow, and the day's move from the close before is printed under the table. A future is priced at its exchange settlement, dated by its session, as quote states it.",
    "A short is a negative position: its value, cost and P&L are negative, and the Exposure line under the table adds up the longs, the shorts, net and gross.",
    "A future is held in contracts: Qty reads 1,000 × 100 oz, and Value is the contracts times the contract size times the price. A future whose contract size is unknown is not valued.",
    "--from <date> [--to <date>] prints the P&L between two closes instead: each holding from the close before --from to its last close on or before --to (today when left out), as RETURN measures the same dates, on the holdings held now. A short gains when the price falls; a future counts its contracts at their size, between settlements. A holding in another currency earns its move at the end's FX rate, and the FX line is the currency's move on its start value. Contribution is each P&L over the book's value at the start (gross when it holds a short).",
  ],
};

/** What `portfolio position set` takes, in its help. */
const POSITION_HELP = {
  title: "Positions",
  lines: [
    "position set replaces the portfolio's lots of the symbol with one: a negative size is a short, and 0 is refused (portfolio remove drops the symbol).",
    "Several lots set as one keep their earliest purchase date and their cost FX rates weighted by cost; lots bought at rates one position cannot keep (some at today's rate) are refused until --cost-fx or --date gives the position's own.",
    "A future's size is in contracts, at a price per unit of its contract (GC=F: per troy ounce); the contract size is read from its terms, as quote shows them.",
    "The cost is in the currency named after it (GBp or GBX for pence, gbp for pounds), else the listing's. A holding in another currency than the portfolio's (a US stock in a TRY portfolio) can be entered at its cost in the portfolio's currency (position set Lira BRK-B 10 20310 TRY), so P&L is in what was paid.",
    "Entered at its cost in its own currency, its P&L converts the cost at today's rate unless --date gives the purchase date, whose daily FX close is used, or --cost-fx gives the rate paid (portfolio currency per unit of the holding's: 32.15 TRY per USD); then the P&L carries the currency's move since. portfolio show names the holdings whose cost converts at today's rate.",
    "cash set sets the portfolio's cash in one currency, its own unless named, and keeps its cash in other currencies: HKD and USD can sit side by side, each converted into the portfolio's currency. It names the balance of that currency it replaced. cash clear <portfolio> <currency> clears one currency, cash clear <portfolio> all of it.",
  ],
};

/** What `portfolio show` says a portfolio pays, in its help. */
const INCOME_HELP = {
  title: "Income",
  lines: [
    "Income is a year of trailing dividends on the shares held: what each share or fund paid per share over the past twelve months, as DVD reads it, times the shares, in the portfolio's currency. Yield is that over the holding's value; on the TOTAL row it is over invested holdings, or gross exposure if the book holds a short. Cash is excluded.",
    `--drip projects reinvested dividends for --years (1 to ${DRIP_MAX_YEARS}, default ${DRIP_DEFAULT_YEARS}), net of --withholding percent (default 0): today's dividends, prices and exchange rates held flat, reinvested once a year.`,
  ],
};

const AMOUNTS_HELP = {
  title: "Amounts",
  lines: [
    "Numbers take either decimal mark: 1.234,5, 1234,5 and 1,234.5 are 1234.5, and 18,50 is 18.5.",
    "Cash and --notional are amounts of a currency (cash in the portfolio's unless named, --notional in USD), so 500,000 and 1.234 are thousands, a third decimal being below a cent. In a currency with three decimals (KWD, BHD, OMR) they could be either, and the command asks which.",
    "Average cost reads a lone dot as a decimal point (123.456). Shares and contracts ask which a lone dot or comma before three digits meant (1.000, 1,234), thousands or a decimal, and name both readings to type.",
  ],
};

/** Actions that change a portfolio without a preview, so --dry-run would change it anyway. add previews. */
const MUTATING_ACTIONS = new Set(["create", "delete", "rm", "remove", "position", "cash", "import"]);

export const portfolioCliCommand: CliCommandDef = {
  name: "portfolio",
  description: "Show holdings, value, weights and P&L; manage manual portfolios, cash and targets",
  help: {
    group: CLI_COMMAND_GROUPS.portfolios,
    usage: [
      "portfolio [list]",
      "portfolio show <name> [--close] [--explain] [--drip [--years 1-5] [--withholding <pct>]]",
      "portfolio show <name> --from <date> [--to <date>] [--real]",
      "portfolio create <name> [--currency <code>]",
      "portfolio delete <name>",
      "portfolio add <portfolio> <symbols...> [--file <path>]",
      "portfolio remove <portfolio> <symbols...> [--file <path>]",
      "portfolio position set <portfolio> <symbol> <shares|contracts> <avg-cost> [currency] [--date <purchase date> | --cost-fx <rate>]",
      "portfolio cash set <portfolio> <amount> [currency]",
      "portfolio cash clear <portfolio> [currency]",
      "portfolio target set <portfolio> <symbol|CASH> <weight%>",
      "portfolio target clear <portfolio> [symbol|CASH]",
      "portfolio target show <portfolio>",
      "portfolio import <file> [--name <portfolio>] [--merge | --replace] [--listing <ISIN>=<listing>] [--dry-run]",
      "portfolio import --13f <CIK|fund name> [--top N] [--name <portfolio>] [--notional <amount>] [--replace]",
    ],
    options: [
      EXCHANGE_OPTION,
      FILE_OPTION,
      { flags: "--close", description: "show: value the book at the regular close (futures at the settlement), not the latest print" },
      { flags: "--from <date>", description: "show: P&L and contribution by position from the close before this date (a year or a date)" },
      { flags: "--to <date>", description: "show --from: to the last close on or before this date (default today)" },
      { flags: "--real", description: "show --from: the total's return after the portfolio currency's consumer prices too (USD and TRY), and the CPI months it used" },
      { flags: "--drip", description: "show: project the shares and income reinvested dividends add, year by year" },
      { flags: "--years <1-5>", description: `show --drip: how many years to project (default ${DRIP_DEFAULT_YEARS})` },
      { flags: "--withholding <pct>", description: "show --drip: tax withheld from each dividend, in percent (default 0)" },
      { flags: "--13f <CIK|name>", description: "portfolio import: the 13F manager whose latest filing to import" },
      { flags: "--top <n>", description: `portfolio import: how many of its largest common-stock lines (default ${IMPORT_DEFAULT_TOP}, at most ${IMPORT_MAX_TOP})` },
      { flags: "--name <portfolio>", description: "portfolio import: the portfolio to create or fill (default: the broker's name for a file, the manager's name and 13F for --13f)" },
      { flags: "--notional <amount>", description: "portfolio import: the USD total the shares add up to at the filing's prices (default 100,000)" },
      { flags: "--merge", description: "portfolio import <file>: update a portfolio that holds tickers with the file's positions, keeping the rest" },
      { flags: "--listing <ISIN=listing>", description: "portfolio import <file>: the listing to use for a position the file names by that ISIN or symbol, or by the key the output gives it (IE00B4L5Y983=IWDA:AMS); repeat it for each" },
      { flags: "--replace", description: "portfolio import: replace the positions of an existing portfolio of that name (a file's: remove holdings it does not list)" },
      { flags: "--currency <code>", description: "portfolio create: the currency the portfolio totals in, whatever the base currency (a name's last word in capitals, such as THB, is read as one too)" },
      { flags: "--date <purchase date>", description: `position set: the day it was bought, as ${DATE_OPTION_EXAMPLES}; a holding in another currency converts its cost at that day's FX close` },
      { flags: "--cost-fx <rate>", description: "position set: the rate a holding in another currency was bought at, in the portfolio's currency per unit of the holding's (32.15 TRY per USD)" },
      { flags: "--explain", description: "portfolio show: follow the report with what its terms mean (Weight, Target, Drift, Trade; Contribution with --from); gloom catalog glossary lists every term" },
    ],
    examples: [
      "portfolio show Research",
      "portfolio create Baht --currency THB",
      "portfolio add Research ASML",
      "portfolio add Research ASML:AMS",
      "portfolio add Research --file holdings.csv",
      "portfolio add Research --file holdings.csv --dry-run",
      "portfolio position set Research ASML 10 800 EUR",
      "portfolio position set Hedge GC=F -10 4216.30",
      "portfolio position set Lira BRK-B 10 20310 TRY",
      "portfolio position set Lira BRK-B 10 410 USD --date 2024-03-01",
      "portfolio position set Lira KO 40 62.50 USD --cost-fx 32.15",
      "portfolio cash set Research 25000 USD",
      "portfolio cash set Research 195000 HKD",
      "portfolio cash clear Research HKD",
      "portfolio target set Research ASML 12.5%",
      "portfolio target set Research CASH 10",
      "portfolio show Research --close",
      "portfolio show Research --csv",
      "portfolio show Research --explain",
      "portfolio show Research --drip --years 3 --withholding 15",
      "portfolio show Research --from 2026-10-26 --to 2026-10-30",
      "portfolio import Portfolio_Positions.csv --dry-run",
      "portfolio import ~/Downloads/positions.csv --name Research --merge",
      "portfolio import Portfolio.csv --listing IE00B4L5Y983=IWDA:AMS",
      "portfolio import --13f 0001067983 --top 10",
    ],
    sections: [VALUE_HELP, POSITION_HELP, INCOME_HELP, AMOUNTS_HELP, SYMBOL_LIST_HELP, POSITIONS_IMPORT_HELP],
  },
  execute: async (rawArgs, ctx) => {
    const args = [...rawArgs];
    const action = args[0];
    if (action === "import") {
      const rest = args.slice(1);
      // A 13F names its manager with --13f; anything else is a broker's positions file.
      if (!rest.some((arg) => arg === "--13f" || arg.startsWith("--13f="))) {
        await importPositionsFileCommand(parsePositionsImportOptions(rest, ctx), ctx);
        return;
      }
      if (ctx.cliOptions.dryRun) ctx.fail("portfolio import --13f has no --dry-run; it creates or fills the portfolio when it runs.");
      await importThirteenFCommand(parseImportOptions(rest, ctx), ctx);
      return;
    }
    const flagText = (name: string) => {
      const { given, value } = takeFlagOption(args, name);
      return given ? value ?? "" : undefined;
    };
    const exchange = takeOption(args, "--exchange");
    const explain = takeFlag(args, "--explain");
    const close = takeFlag(args, "--close");
    const dripFlag = takeFlag(args, "--drip");
    const yearsText = flagText("--years");
    const withholdingText = flagText("--withholding");
    const real = takeFlag(args, "--real");
    const fromText = flagText("--from");
    const toText = flagText("--to");
    // A bare name shows the portfolio, as `show` does.
    const shows = action === "show" || (action != null && !KNOWN_ACTIONS.has(action));
    const periodUsage = "Usage: gloom portfolio show <name> --from <date> [--to <date>] [--real]";
    if (real && !shows) ctx.fail(`--real is an option of portfolio show --from, not portfolio ${action ?? "list"}.`, periodUsage);
    if (real && fromText === undefined) ctx.fail("--real deflates the return between two dates by consumer prices; add --from <date>.", periodUsage);
    if ((fromText !== undefined || toText !== undefined) && !shows) ctx.fail(`${fromText !== undefined ? "--from" : "--to"} is an option of portfolio show, not portfolio ${action ?? "list"}.`, periodUsage);
    let period: PriceWindow | undefined;
    try {
      period = readPriceWindow(fromText, toText) ?? undefined;
    } catch (error) {
      ctx.fail(errorMessage(error), periodUsage);
    }
    if (period && (close || dripFlag)) ctx.fail(`--from measures P&L between two closes; it does not take ${close ? "--close" : "--drip"}.`, periodUsage);
    if (explain && !shows) {
      ctx.fail(
        `--explain is an option of portfolio show, not portfolio ${action ?? "list"}.`,
        "Run gloom portfolio show <name> --explain, or gloom catalog glossary for every term.",
      );
    }
    if (close && !shows) ctx.fail(`--close is an option of portfolio show, not portfolio ${action ?? "list"}.`, "Usage: gloom portfolio show <name> --close");
    const dripUsage = "Usage: gloom portfolio show <name> --drip [--years 1-5] [--withholding <pct>]";
    if ((dripFlag || yearsText !== undefined || withholdingText !== undefined) && !shows) {
      ctx.fail(`${dripFlag ? "--drip" : yearsText !== undefined ? "--years" : "--withholding"} is an option of portfolio show, not portfolio ${action ?? "list"}.`, dripUsage);
    }
    if ((yearsText !== undefined || withholdingText !== undefined) && !dripFlag) ctx.fail(`${yearsText !== undefined ? "--years" : "--withholding"} sets the --drip projection; add --drip.`, dripUsage);
    let drip: { years: number; withholding: number } | undefined;
    try {
      drip = dripFlag ? { years: parseDripYears(yearsText), withholding: parseWithholding(withholdingText) } : undefined;
    } catch (error) {
      ctx.fail(errorMessage(error), dripUsage);
    }
    const basis = close ? "regular-close" as const : "latest-print" as const;
    // A position's purchase date and the rate its cost was bought at, read before anything is looked up.
    const dateText = flagText("--date");
    const costFxText = flagText("--cost-fx");
    if ((dateText !== undefined || costFxText !== undefined) && action !== "position") {
      ctx.fail(`${dateText !== undefined ? "--date" : "--cost-fx"} is an option of portfolio position set, not portfolio ${action ?? "list"}.`, POSITION_USAGE);
    }
    const currencyText = flagText("--currency");
    if (currencyText !== undefined && action !== "create") {
      ctx.fail(`--currency is an option of portfolio create, not portfolio ${action ?? "list"}.`, CREATE_USAGE);
    }
    const purchaseDate = dateText != null ? parsePurchaseDate(dateText, ctx) : undefined;
    const costFx = costFxText != null ? parseCostFx(costFxText, ctx) : undefined;
    const file = flagText("--file");
    if (file != null && action !== "add" && action !== "remove") ctx.fail(`--file is an option of portfolio add and remove, not portfolio ${action ?? "list"}.`, ADD_USAGE);
    // The import's options are declared for the command; on another action one would become part of a name or symbol.
    const importOnly = args.find((arg) => IMPORT_FLAGS.has(arg.split("=")[0]!));
    if (importOnly) ctx.fail(`${importOnly.split("=")[0]} is an option of portfolio import, not portfolio ${action}.`, IMPORT_USAGE);
    const mutating = MUTATING_ACTIONS.has(action ?? "") || ((action === "target" || action === "targets") && (args[1] === "set" || args[1] === "clear"));
    if (mutating) refuseDryRun(ctx, "portfolio", action!);

    if (!action || action === "list") {
      await listCollections(ctx);
      return;
    }

    if (action === "show") {
      const name = args.slice(1).join(" ");
      if (!name) ctx.fail("Usage: gloom portfolio show <name> [--close] [--explain] [--drip] [--from <date> [--to <date>]]");
      const shown = await showCollection(name, ctx, { explain, basis, drip, ...(period ? { period } : {}), ...(real ? { real } : {}) });
      if (shown.readsLeftBehind) exitLeavingReadsBehind();
      return;
    }

    if (action === "create") {
      const created = parsePortfolioCreateArgs(args.slice(1), currencyText);
      if ("error" in created) return ctx.fail(created.error, created.error === CREATE_USAGE ? undefined : CREATE_USAGE);
      await createPortfolioCommand(created, args.slice(1), ctx);
      return;
    }

    if (action === "delete" || action === "rm") {
      const name = args.slice(1).join(" ");
      if (!name) ctx.fail("Usage: gloom portfolio delete <name>");
      await deletePortfolioCommand(name, ctx);
      return;
    }

    if (action === "add") {
      // A lookup that gave up may still be waiting for the allowance; the report is out, so it exits without it.
      if (await addToPortfolioCommand(args.slice(1), file, exchange, ctx)) exitLeavingReadsBehind();
      return;
    }

    if (action === "remove") {
      await removeFromPortfolioCommand(args.slice(1), file, exchange, ctx);
      return;
    }

    if (action === "position") {
      const subaction = args[1];
      if (subaction !== "set") ctx.fail(POSITION_USAGE);
      const [, , ...rest] = args;
      const currency = rest[4];
      if (rest.length < 4) ctx.fail(POSITION_USAGE);
      await setPositionCommand(rest[0]!, rest[1]!, rest[2]!, rest[3]!, currency, exchange, ctx, { date: purchaseDate, costFx });
      return;
    }

    if (action === "cash") {
      const [, subaction, ...rest] = args;
      if (subaction === "set") {
        await setCashCommand(rest, ctx);
        return;
      }
      if (subaction === "clear" && rest.length > 0) {
        await clearCashCommand(rest, ctx);
        return;
      }
      ctx.fail(CASH_USAGE);
    }

    if (action === "target" || action === "targets") {
      const [, subaction, ...rest] = args;
      if (subaction === "set") {
        await setTargetCommand(rest, exchange, ctx);
        return;
      }
      if (subaction === "clear") {
        await clearTargetCommand(rest, exchange, ctx);
        return;
      }
      if ((subaction === "show" || subaction === "list") && rest.length > 0) {
        await showTargetsCommand(rest.join(" "), ctx);
        return;
      }
      ctx.fail(TARGET_USAGE);
    }

    // A first word that names nothing, before the rest, was meant as a subcommand (`portfolio rebalance Main`).
    const onMissing = (config: AppConfig) => {
      const reply = unknownPortfolioAction(args, config);
      if (reply) ctx.fail(reply.message, reply.details);
    };
    const shown = await showCollection(args.join(" "), ctx, { explain, basis, drip, ...(period ? { period } : {}), onMissing });
    if (shown.readsLeftBehind) exitLeavingReadsBehind();
  },
};
