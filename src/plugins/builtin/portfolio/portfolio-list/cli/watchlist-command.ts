import { failWithError } from "../../../../../cli/errors";
import { saveConfig } from "../../../../../data/config/store";
import { exitLeavingReadsBehind } from "../../../../../cli/result";
import { withConfigData } from "../../../../../cli/scoped-context";
import { withCollectionConfigData, withCollectionMarketData } from "../../../../../cli/suffixed-listing-rows";
import { countWatchlistRows, findWatchlist } from "../../../../../cli/helpers";
import { windowTextRows } from "../../../../../cli/row-window";
import { takeFlag, takeFlagOption, takeOption } from "../../../../../cli/commands/command-utils";
import { EXCHANGE_OPTION, loadSavedListingOf, requireSavedListing, savedListingCandidates, savedListingName } from "../../../../../cli/listing-arg";
import {
  cliStyles,
  renderSection,
  renderStats,
  renderTable,
} from "../../../../../utils/cli-output";
import type { AppConfig } from "../../../../../types/config";
import type { CliCommandContext, CliCommandDef } from "../../../../../types/plugin";
import type { TickerRecord, Watchlist } from "../../../../../types/ticker";
import type { ConfigContext, MarketContext } from "../../../../../cli/types";
import {
  addTickerToWatchlist,
  createManualWatchlist,
  deleteWatchlist as deleteWatchlistConfig,
  removeTickerFromWatchlist as removeWatchlistMembership,
} from "../../../../../portfolio/mutations";
import {
  parseWatchlistGroupName,
  setWatchlistGroup,
  watchlistGroupOf,
  watchlistGroups,
  watchlistTakesGroups,
  withoutWatchlistSymbols,
} from "../../../../../portfolio/watchlist-groups";
import { placeWatchlistRows, setWatchlistOrder, withJoinedWatchlistRows, type WatchlistRowPlace } from "../../../../../portfolio/watchlist-order";
import { collectionAddCommand, showCollection } from "./render";
import { listingFields, misplacedSymbolList, refuseDryRun, takeCollectionName } from "./shared";
import { addOneSymbol, addSymbols, allowanceNotice, FILE_OPTION, listAddLookups, lookupsStillWaiting, printSymbolRows, progressNotice, removeSymbols, requireSymbolList, retryNotice, shellWord, SYMBOL_LIST_HELP } from "./bulk-symbols";
import { readNameEntryGroups } from "../../../../../cli/name-entries";
import { formulaAdder, keepingFormulas } from "../../../../../portfolio/formula-rows/add";
import { addWatchlistFormulas, formulaRefusal, removeWatchlistFormulas, watchlistFormulas } from "../../../../../portfolio/watchlist-formulas";
import { addOneFormula, FORMULA_HELP, formulaRemover, removeOneFormula, requireFormulaKey, typedFormula } from "./watchlist-formulas";
import { CLI_COMMAND_GROUPS } from "../../../../../cli/help";
import { errorMessage } from "../../../../../utils/errors";

const ADD_USAGE = "Usage: gloom watchlist add <watchlist> <symbols...> [--file <path>] [--group <name>]";
const REMOVE_USAGE = "Usage: gloom watchlist remove <watchlist> <symbols...> [--file <path>]";
const MOVE_USAGE = "Usage: gloom watchlist move <watchlist> <symbols...> --group <name> | --before <symbol> | --after <symbol> | --first | --last";
const RESET_ORDER_USAGE = "Usage: gloom watchlist reset-order <watchlist>";
const UNGROUP_USAGE = "Usage: gloom watchlist ungroup <watchlist> <symbols...> | --group <name>";

const GROUPS_HELP = {
  title: "Groups",
  lines: [
    "A watchlist's tickers can sit in named groups (Energy, Tech, Index funds), which PF shows under headers that collapse, and watchlist show in a Group column; the rest show under Ungrouped. A ticker is in one group of a list at most, and a ticker on two lists can be in a different group on each.",
    "add --group puts the symbols added, and those already in the list, in the group, made when new. move --group puts symbols of the list in it. ungroup takes symbols out of their group, and ungroup --group takes every symbol out of that group. A group with no symbols left goes. Names are matched in any case.",
  ],
};

const ORDER_HELP = {
  title: "Order",
  lines: [
    "A watchlist's tickers are alphabetical until you move one: move --before, --after, --first and --last put symbols where you want them, as dragging a row does in PF, and watchlist show then lists them in that order. A symbol added later goes to the end. In a list with groups a symbol moves inside its own group. One moved to another group goes to the end of it. reset-order makes the list alphabetical again.",
  ],
};

const GROUP_OPTION = {
  flags: "--group <name>",
  description: "add, move: put the symbols in this group of the watchlist, made when new; ungroup: take every symbol out of it",
};

const PLACE_OPTIONS = [
  { flags: "--before <symbol>", description: "move: put the symbols just before this one of the watchlist" },
  { flags: "--after <symbol>", description: "move: put the symbols just after this one of the watchlist" },
  { flags: "--first", description: "move: put the symbols at the top of the watchlist, or of their group" },
  { flags: "--last", description: "move: put the symbols at the end of the watchlist, or of their group" },
];

/** Actions that change a watchlist without a preview, so --dry-run would change it anyway. add previews. */
const MUTATING_ACTIONS = new Set(["create", "delete", "rm", "remove", "move", "ungroup", "reset-order"]);

/** The watchlist the leading arguments name and the symbols after it; fails naming the watchlists there are. */
function requireWatchlistArgs(
  config: AppConfig,
  args: readonly string[],
  file: string | undefined,
  verb: "add" | "remove" | "move" | "ungroup" | "reset-order",
  usage: string,
  ctx: CliCommandContext,
): { watchlist: Watchlist; rest: string[] } {
  if (args.length === 0) ctx.fail(usage);
  const match = takeCollectionName(args, config.watchlists);
  if (!match) {
    // A pasted list in the place of the name is a list, not a watchlist that is missing.
    const pasted = verb === "add" || verb === "remove"
      ? misplacedSymbolList(args, file, { noun: "watchlist", verb, collections: config.watchlists, usage })
      : null;
    if (pasted) ctx.fail(pasted.message, pasted.details);
    // The watchlist goes first: `watchlist add USDJPY=X USDCHF=X` read USDJPY=X as its name, so the form is said too.
    ctx.fail(
      `Watchlist "${args[0]}" was not found.`,
      [config.watchlists.length > 0 ? `Watchlists: ${config.watchlists.map((entry) => entry.name).join(", ")}` : "", usage].filter(Boolean).join("\n"),
    );
  }
  return { watchlist: match.collection, rest: match.rest };
}

async function createWatchlist(name: string, ctx: CliCommandContext) {
  await withConfigData(ctx, async ({ config }) => {
    const trimmedName = name.trim();
    if (!trimmedName) ctx.fail("Usage: gloom watchlist create <name>");

    const watchlist = createManualWatchlist(trimmedName);
    const { id } = watchlist;
    const duplicate = config.watchlists.some((watchlist) =>
      watchlist.id === id || watchlist.name.toLowerCase() === trimmedName.toLowerCase()
    );
    if (duplicate) ctx.fail(`Watchlist "${trimmedName}" already exists.`);

    const nextConfig = {
      ...config,
      watchlists: [...config.watchlists, watchlist],
    };
    await saveConfig(nextConfig);
    console.log(cliStyles.success(`Created watchlist "${trimmedName}".`));
    console.log(renderStats([["ID", id]]));
  });
}

async function deleteWatchlist(name: string, ctx: CliCommandContext) {
  await withCollectionConfigData(ctx, async ({ config, store }) => {
    const watchlist = findWatchlist(config, name);
    if (!watchlist) ctx.fail(`Watchlist "${name}" was not found.`);

    const result = deleteWatchlistConfig(config, await store.loadAllTickers(), watchlist.id);
    for (const ticker of result.tickers) {
      await store.saveTicker(ticker);
    }

    await saveConfig(result.config);
    console.log(cliStyles.success(`Deleted watchlist "${watchlist.name}".`));
    console.log(renderStats([["Cleaned Tickers", String(result.tickers.length)]]));
  });
}

/** The group `--group` names, checked before anything is looked up; a team list takes none. */
function requireGroupName(watchlist: Watchlist, group: string | undefined, usage: string, ctx: CliCommandContext): string | null {
  if (group == null) return null;
  if (!watchlistTakesGroups(watchlist)) ctx.fail(`"${watchlist.name}" is a team watchlist; only your own watchlists have groups.`);
  if (!group.trim()) ctx.fail("--group needs a group name.", usage);
  try {
    return parseWatchlistGroupName(group);
  } catch (error) {
    return ctx.fail(errorMessage(error), usage);
  }
}

/**
 * Puts the rows an add stored or found in the list at the end of one the user put in order, and into its group, and
 * says the group on standard error beside the add's own lines.
 */
async function placeAdded(ctx: CliCommandContext, { config, store }: ConfigContext, watchlist: Watchlist, keys: readonly string[], group: string | null) {
  if (keys.length === 0 || ctx.cliOptions.dryRun) return;
  const ordered = watchlist.order ? withJoinedWatchlistRows(config, watchlist.id, await store.loadAllTickers(), keys) : config;
  const result = group == null ? { config: ordered, moved: [], group } : setWatchlistGroup(ordered, watchlist.id, keys, group);
  if (result.config !== config) await saveConfig(result.config);
  if (result.moved.length > 0 && !ctx.cliOptions.quiet) {
    console.error(cliStyles.muted(`Put ${result.moved.length === 1 ? result.moved[0] : `${result.moved.length} tickers`} in group "${result.group}".`));
  }
}

async function addTickerToWatchlistCommand(
  watchlist: Watchlist, symbol: string, notes: readonly string[], exchange: string | undefined, ctx: CliCommandContext, market: MarketContext,
  group: string | null,
) {
  const added: string[] = [];
  // A bare symbol is stored on the listing `quote` reads it as, and the notes say which; a match a list would leave for a choice fails.
  await addOneSymbol(ctx, market, {
    symbol,
    exchange,
    collection: { kind: "watchlist", id: watchlist.id, name: watchlist.name },
    notes,
    retry: (key) => `gloom watchlist add ${shellWord(watchlist.name)} ${key}`,
    add: (ticker) => {
      const result = addTickerToWatchlist(ticker, watchlist.id);
      added.push(result.ticker.metadata.ticker);
      return result;
    },
    member: (ticker) => ticker.metadata.watchlists.includes(watchlist.id),
  });
  await placeAdded(ctx, market, watchlist, added, group);
}

/** Adds the symbols; true when a lookup that gave up is still waiting for room in the signed-out allowance. */
async function addToWatchlistCommand(args: string[], file: string | undefined, exchange: string | undefined, rawGroup: string | undefined, ctx: CliCommandContext): Promise<boolean> {
  return withCollectionMarketData(ctx, async (market) => {
    const { watchlist, rest } = requireWatchlistArgs(market.config, args, file, "add", ADD_USAGE, ctx);
    const group = requireGroupName(watchlist, rawGroup, ADD_USAGE, ctx);
    // Reading the names and looking the symbols up share their answers, so nothing is asked twice.
    const lookups = await listAddLookups(market.dataProvider, { onWait: allowanceNotice(ctx) });
    const formula = file == null ? typedFormula(rest) : null;
    const addedFormula = formula ? await addOneFormula(ctx, market, lookups, watchlist, formula, exchange) : null;
    if (addedFormula) {
      await placeAdded(ctx, { ...market, config: addedFormula.config }, watchlist, [addedFormula.key], group);
      return lookupsStillWaiting(lookups);
    }
    const list = await requireSymbolList(ctx, rest, file, ADD_USAGE, keepingFormulas((entries) => readNameEntryGroups(entries, lookups)));
    if (list.single) {
      await addTickerToWatchlistCommand(watchlist, list.single, list.notes, exchange, ctx, market, group);
      return lookupsStillWaiting(lookups);
    }
    const retry = (key: string) => `gloom watchlist add ${shellWord(watchlist.name)} ${key}`;
    const dryRun = ctx.cliOptions.dryRun;
    // The rows added, or found already in the list, which `--group` puts in its group.
    const added: string[] = [];
    const formulas = formulaAdder({ store: market.store, dataProvider: lookups, exchange }, watchlistFormulas(watchlist),
      formulaRefusal(market.config, { kind: "watchlist", id: watchlist.id }));
    const rows = await addSymbols({
      symbols: list.symbols,
      other: formulas.add,
      exchange,
      store: market.store,
      dataProvider: lookups,
      onRetry: retryNotice(ctx),
      onProgress: progressNotice(ctx),
      retry,
      suggest: true,
      dryRun,
      add: (ticker) => {
        const result = addTickerToWatchlist(ticker, watchlist.id);
        added.push(result.ticker.metadata.ticker);
        return result;
      },
      member: (ticker) => ticker.metadata.watchlists.includes(watchlist.id),
    });
    let { config } = market;
    if (Object.keys(formulas.rows).length > 0 && !dryRun) {
      // In a list the user put in order the tickers join its end as typed, then the formulas.
      const tickers = await market.store.loadAllTickers();
      config = addWatchlistFormulas(withJoinedWatchlistRows(config, watchlist.id, tickers, added), watchlist.id, formulas.rows, tickers);
      await saveConfig(config);
    }
    printSymbolRows(ctx, rows, { verb: "add", collection: { kind: "watchlist", name: watchlist.name }, repeated: list.repeated, notes: list.notes, retry, dryRun });
    await placeAdded(ctx, { ...market, config }, watchlist, [...added, ...formulas.keys], group);
    return lookupsStillWaiting(lookups);
  });
}

/**
 * The saved rows of the list the symbols name, by key, as `remove` reads a
 * symbol (SAN:EPA, `--exchange`, GARAN.IS); fails naming every symbol that is
 * not in the list, before anything changes.
 */
async function requireListedKeys(
  symbols: readonly string[], exchange: string | undefined, store: ConfigContext["store"], watchlist: Watchlist, usage: string, ctx: CliCommandContext,
): Promise<string[]> {
  const held = (ticker: TickerRecord) => ticker.metadata.watchlists.includes(watchlist.id);
  const keys: string[] = [];
  const missing: string[] = [];
  for (const input of symbols) {
    const formula = requireFormulaKey(ctx, watchlist, input, usage);
    if (formula) {
      keys.push(formula);
      continue;
    }
    let listings;
    try {
      listings = savedListingCandidates(input, exchange, { ownExchangeWins: true });
    } catch (error) {
      return ctx.fail(errorMessage(error), usage);
    }
    const saved = listings[0]!.symbol ? await loadSavedListingOf(store, listings, held) : null;
    if (saved && held(saved.ticker)) keys.push(saved.ticker.metadata.ticker);
    else missing.push(saved?.ticker.metadata.ticker ?? (listings[0]!.key || input.trim()));
  }
  if (missing.length > 0) failWithError({ code: "not_listed", message: `Not in "${watchlist.name}": ${missing.join(", ")}.`, details: usage });
  return keys;
}

/** The rows the arguments after a list's name are, one formula or any number of symbols and formulas (`requireListedKeys`). */
async function requireTypedKeys(
  args: string[], exchange: string | undefined, store: ConfigContext["store"], watchlist: Watchlist, usage: string, ctx: CliCommandContext,
): Promise<string[]> {
  const formula = typedFormula(args);
  const symbols = formula ? [formula] : (await requireSymbolList(ctx, args, undefined, usage, keepingFormulas())).symbols;
  return requireListedKeys(symbols, exchange, store, watchlist, usage, ctx);
}

/**
 * `watchlist move <list> <symbols...> --group <name>` puts the symbols in the
 * group; `watchlist ungroup <list> <symbols...>` takes them out of theirs, and
 * `watchlist ungroup <list> --group <name>` every symbol out of that group.
 */
async function groupWatchlistSymbols(
  action: "move" | "ungroup", args: string[], exchange: string | undefined, rawGroup: string | undefined, ctx: CliCommandContext,
) {
  const usage = action === "move" ? MOVE_USAGE : UNGROUP_USAGE;
  await withCollectionConfigData(ctx, async ({ config, store }) => {
    const { watchlist, rest } = requireWatchlistArgs(config, args, undefined, action, usage, ctx);
    if (action === "move" && rawGroup == null) ctx.fail("watchlist move needs where to: --group <name>, --before <symbol>, --after <symbol>, --first or --last.", usage);
    const group = requireGroupName(watchlist, rawGroup, usage, ctx);
    let keys: string[];
    if (rest.length === 0) {
      // `ungroup --group Energy` empties the group, which then goes.
      const named = action === "ungroup" && group != null
        ? watchlistGroups(watchlist).find((entry) => entry.name.toLocaleLowerCase() === group.toLocaleLowerCase())
        : null;
      if (action === "ungroup" && group != null && !named) ctx.fail(`"${watchlist.name}" has no group "${group}".`, usage);
      if (!named) ctx.fail(usage);
      keys = [...named.symbols];
    } else {
      keys = await requireTypedKeys(rest, exchange, store, watchlist, usage, ctx);
    }
    const result = setWatchlistGroup(config, watchlist.id, keys, action === "move" ? group : null);
    if (result.moved.length > 0) await saveConfig(result.config);
    const data = { watchlist: watchlist.name, group: result.group, symbols: keys, moved: result.moved };
    const named = (symbols: readonly string[]) => symbols.join(", ");
    ctx.printResult({ data }, {
      text: () => result.moved.length === 0
        ? cliStyles.warning(result.group == null
          ? `${named(keys)} ${keys.length === 1 ? "is" : "are"} in no group of "${watchlist.name}".`
          : `${named(keys)} ${keys.length === 1 ? "is" : "are"} already in group "${result.group}" of "${watchlist.name}".`)
        : cliStyles.success(result.group == null
          ? `Took ${named(result.moved)} out of ${result.moved.length === 1 ? "its group" : "their groups"} in "${watchlist.name}".`
          : `Moved ${named(result.moved)} to group "${result.group}" of "${watchlist.name}".`),
    });
  });
}

/** Where `move` was told to put the symbols, its anchor as typed. */
type TypedPlace = { side: "before" | "after"; symbol: string } | "first" | "last";

/**
 * `watchlist move <list> <symbols...> --before <symbol>` (or `--after`, `--first`, `--last`) puts the symbols there, in
 * the order typed, as dragging a row does in PF: inside the group they are in.
 */
async function orderWatchlistSymbols(
  args: string[], exchange: string | undefined, to: TypedPlace, ctx: CliCommandContext,
) {
  await withCollectionConfigData(ctx, async ({ config, store }) => {
    const { watchlist, rest } = requireWatchlistArgs(config, args, undefined, "move", MOVE_USAGE, ctx);
    if (!watchlistTakesGroups(watchlist)) ctx.fail(`"${watchlist.name}" is a team watchlist; only your own watchlists can be put in order.`);
    if (rest.length === 0 || (typeof to === "object" && !to.symbol.trim())) ctx.fail(MOVE_USAGE);
    const keys = await requireTypedKeys(rest, exchange, store, watchlist, MOVE_USAGE, ctx);
    let place: WatchlistRowPlace;
    let where: string;
    if (typeof to === "object") {
      const [anchor] = await requireListedKeys([to.symbol], undefined, store, watchlist, MOVE_USAGE, ctx);
      if (keys.includes(anchor!)) ctx.fail(`${anchor} cannot be moved ${to.side} itself.`, MOVE_USAGE);
      const group = watchlistGroupOf(watchlist, anchor!);
      const apart = keys.filter((key) => watchlistGroupOf(watchlist, key) !== group);
      if (apart.length > 0) {
        ctx.fail(`${apart.join(", ")} and ${anchor} are in different groups of "${watchlist.name}".`, "Put them in one group first: gloom watchlist move <watchlist> <symbols...> --group <name>");
      }
      place = { anchor: anchor!, side: to.side };
      where = `${to.side} ${anchor} in "${watchlist.name}"`;
    } else {
      place = to;
      const within = !watchlist.groups ? "" : keys.length === 1 ? "its group in " : "their groups in ";
      where = `to the ${to === "first" ? "top" : "end"} of ${within}"${watchlist.name}"`;
    }
    const next = placeWatchlistRows(config, watchlist.id, await store.loadAllTickers(), keys, place);
    if (next !== config) await saveConfig(next);
    const order = next.watchlists.find((entry) => entry.id === watchlist.id)?.order ?? [];
    ctx.printResult({ data: { watchlist: watchlist.name, symbols: keys, changed: next !== config, order } }, {
      text: () => next === config
        ? cliStyles.warning(`${keys.join(", ")} ${keys.length === 1 ? "is" : "are"} already there in "${watchlist.name}".`)
        : cliStyles.success(`Moved ${keys.join(", ")} ${where}.`),
    });
  });
}

/** `watchlist reset-order <list>`: alphabetical again, as before any row was moved. */
async function resetWatchlistOrder(args: string[], ctx: CliCommandContext) {
  await withCollectionConfigData(ctx, async ({ config }) => {
    const { watchlist, rest } = requireWatchlistArgs(config, args, undefined, "reset-order", RESET_ORDER_USAGE, ctx);
    if (rest.length > 0) ctx.fail(RESET_ORDER_USAGE);
    if (watchlist.order) await saveConfig(setWatchlistOrder(config, watchlist.id, null));
    ctx.printResult({ data: { watchlist: watchlist.name, changed: !!watchlist.order } }, {
      text: () => watchlist.order
        ? cliStyles.success(`"${watchlist.name}" is alphabetical again.`)
        : cliStyles.warning(`"${watchlist.name}" is already alphabetical.`),
    });
  });
}

/** Rows that left the list leave its groups and order too: added back later, they start in no group, at the end. */
async function withoutPlaces(config: AppConfig, watchlist: Watchlist, keys: readonly string[]) {
  const next = withoutWatchlistSymbols(config, watchlist.id, keys);
  if (next !== config) await saveConfig(next);
}

async function removeTickerFromWatchlist(
  watchlist: Watchlist, symbol: string, notes: readonly string[], exchange: string | undefined, ctx: CliCommandContext, { store, config }: ConfigContext,
) {
  // SAN:EPA and SAN --exchange EPA name the stored listing, which a bare SAN may hold under another venue.
  // GARAN.IS is the row of GARAN:BIST, else a row still saved under that key (a broker's).
  const { listing, ticker } = await requireSavedListing(symbol, exchange, ctx, store, (row) => row.metadata.watchlists.includes(watchlist.id));
  if (!ticker) ctx.fail(`Ticker "${listing.key}" was not found in your local data.`);
  const saved = savedListingName(ticker, true);
  const result = removeWatchlistMembership(ticker, watchlist.id);
  if (!result.changed) failWithError({ code: "not_listed", message: `${saved.key} is not in "${watchlist.name}".` });

  await store.saveTicker(result.ticker);
  await withoutPlaces(config, watchlist, [ticker.metadata.ticker]);
  ctx.printResult({ data: { changed: true, ...listingFields(saved), watchlist: watchlist.name }, ...notes.length > 0 ? { warnings: [...notes] } : {} }, {
    text: () => cliStyles.success(`Removed ${saved.label} from "${watchlist.name}".`),
  });
}

async function removeFromWatchlistCommand(args: string[], file: string | undefined, exchange: string | undefined, ctx: CliCommandContext) {
  await withCollectionConfigData(ctx, async (context) => {
    const { watchlist, rest } = requireWatchlistArgs(context.config, args, file, "remove", REMOVE_USAGE, ctx);
    const formula = file == null ? typedFormula(rest) ?? (rest.length === 1 ? rest[0]! : null) : null;
    if (formula && await removeOneFormula(ctx, context, watchlist, formula)) return;
    const list = await requireSymbolList(ctx, rest, file, REMOVE_USAGE, keepingFormulas());
    if (list.single) {
      await removeTickerFromWatchlist(watchlist, list.single, list.notes, exchange, ctx, context);
      return;
    }
    const removed: string[] = [];
    const formulas: string[] = [];
    const rows = await removeSymbols({
      symbols: list.symbols,
      other: formulaRemover(watchlist, formulas),
      exchange,
      store: context.store,
      holds: (ticker) => ticker.metadata.watchlists.includes(watchlist.id),
      remove: (ticker) => {
        const result = removeWatchlistMembership(ticker, watchlist.id);
        if (result.changed) removed.push(ticker.metadata.ticker);
        return result;
      },
    });
    const config = removeWatchlistFormulas(context.config, watchlist.id, formulas);
    if (config !== context.config) await saveConfig(config);
    await withoutPlaces(config, watchlist, removed);
    printSymbolRows(ctx, rows, { verb: "remove", collection: { kind: "watchlist", name: watchlist.name }, repeated: list.repeated, notes: list.notes });
  });
}

async function listWatchlists(ctx: CliCommandContext) {
  await withConfigData(ctx, async ({ config, store }) => {
    const tickers = await store.loadAllTickers();
    const rows = config.watchlists.map((watchlist) => ({
      id: watchlist.id,
      name: watchlist.name,
      tickerCount: countWatchlistRows(tickers, watchlist),
    }));

    if (ctx.cliOptions.format !== "text") {
      ctx.printResult({ data: rows }, {
        columns: [
          { key: "name", header: "Watchlist" },
          { key: "id", header: "ID" },
          { key: "tickerCount", header: "Tickers", align: "right" },
        ],
      });
      return;
    }

    console.log(renderSection("Watchlists"));
    if (config.watchlists.length === 0) {
      console.log(cliStyles.muted("No watchlists configured."));
      return;
    }

    const window = windowTextRows(rows, ctx.cliOptions);
    console.log(renderTable(
      [
        { header: "Watchlist" },
        { header: "ID", shrink: false },
        { header: "Tickers", align: "right" },
      ],
      window.rows.map((watchlist) => [
        watchlist.name,
        watchlist.id,
        String(watchlist.tickerCount),
      ]),
    ));
    if (window.note) console.log(cliStyles.muted(window.note));
    // Nothing in any of them: the command that fills one, as `alerts` names the one that adds an alert.
    if (rows.every((watchlist) => watchlist.tickerCount === 0)) {
      console.log(cliStyles.muted(`\nNo tickers yet. Add some with ${collectionAddCommand("watchlist", rows[0]!.name)}.`));
    }
  });
}

export const watchlistCliCommand: CliCommandDef = {
  name: "watchlist",
  aliases: ["watchlists"],
  description: "Show watchlist quotes, add or remove symbols, ratios and spreads, group them and put them in order",
  help: {
    group: CLI_COMMAND_GROUPS.portfolios,
    usage: [
      "watchlist [list]",
      "watchlist show <name>",
      "watchlist create <name>",
      "watchlist delete <name>",
      "watchlist add <watchlist> <symbols...> [--file <path>] [--group <name>]",
      "watchlist remove <watchlist> <symbols...> [--file <path>]",
      "watchlist move <watchlist> <symbols...> --group <name>",
      "watchlist move <watchlist> <symbols...> --before <symbol> | --after <symbol> | --first | --last",
      "watchlist reset-order <watchlist>",
      "watchlist ungroup <watchlist> <symbols...>",
      "watchlist ungroup <watchlist> --group <name>",
    ],
    options: [EXCHANGE_OPTION, FILE_OPTION, GROUP_OPTION, ...PLACE_OPTIONS],
    examples: [
      "watchlist show Growth",
      "watchlist create Growth",
      "watchlist add Growth NVDA",
      "watchlist add Growth SAN:EPA",
      "watchlist add Energy hyperliquid:xyz:BRENTOIL",
      "watchlist add Growth NVDA AMD,AVGO",
      "watchlist add Growth RSP/SPY",
      "watchlist add Energy \"CL=F - BZ=F\"",
      "watchlist add Growth --file holdings.csv",
      "watchlist add Growth --file holdings.csv --dry-run",
      "watchlist show Growth --csv",
      "watchlist add Funds VTSAX FXAIX --group \"Index funds\"",
      "watchlist move Growth XOM CVX --group Energy",
      "watchlist ungroup Growth XOM",
      "watchlist move Growth NVDA --first",
      "watchlist move Growth AMD --after NVDA",
    ],
    sections: [SYMBOL_LIST_HELP, FORMULA_HELP, GROUPS_HELP, ORDER_HELP],
  },
  execute: async (rawArgs, ctx) => {
    const args = [...rawArgs];
    const exchange = takeOption(args, "--exchange");
    const fileFlag = takeFlagOption(args, "--file");
    const file = fileFlag.given ? fileFlag.value ?? "" : undefined;
    const groupFlag = takeFlagOption(args, "--group");
    const group = groupFlag.given ? groupFlag.value ?? "" : undefined;
    const places = (["before", "after", "first", "last"] as const).flatMap((name): TypedPlace[] => {
      if (name === "first" || name === "last") return takeFlag(args, `--${name}`) ? [name] : [];
      const flag = takeFlagOption(args, `--${name}`);
      return flag.given ? [{ side: name, symbol: flag.value ?? "" }] : [];
    });
    const action = args[0];
    if (places.length > 0 && (places.length > 1 || group != null || action !== "move")) {
      ctx.fail("watchlist move takes one of --group, --before, --after, --first and --last; no other action takes the last four.", MOVE_USAGE);
    }
    if (group != null && action !== "add" && action !== "move" && action !== "ungroup") {
      ctx.fail(`--group is an option of watchlist add, move and ungroup, not watchlist ${action ?? "list"}.`, MOVE_USAGE);
    }
    if (file != null && action !== "add" && action !== "remove") ctx.fail(`--file is an option of watchlist add and remove, not watchlist ${action ?? "list"}.`, ADD_USAGE);
    if (MUTATING_ACTIONS.has(action ?? "")) refuseDryRun(ctx, "watchlist", action!);

    if (!action || action === "list") {
      await listWatchlists(ctx);
      return;
    }

    if (action === "show") {
      const name = args.slice(1).join(" ");
      if (!name) ctx.fail("Usage: gloom watchlist show <name>");
      await showCollection(name, ctx);
      return;
    }

    if (action === "create") {
      const name = args.slice(1).join(" ");
      if (!name) ctx.fail("Usage: gloom watchlist create <name>");
      await createWatchlist(name, ctx);
      return;
    }

    if (action === "delete" || action === "rm") {
      const name = args.slice(1).join(" ");
      if (!name) ctx.fail("Usage: gloom watchlist delete <name>");
      await deleteWatchlist(name, ctx);
      return;
    }

    if (action === "add") {
      // A lookup that gave up may still be waiting for the allowance; the report is out, so it exits without it.
      if (await addToWatchlistCommand(args.slice(1), file, exchange, group, ctx)) exitLeavingReadsBehind();
      return;
    }

    if (action === "move" && places[0]) {
      await orderWatchlistSymbols(args.slice(1), exchange, places[0], ctx);
      return;
    }

    if (action === "reset-order") {
      await resetWatchlistOrder(args.slice(1), ctx);
      return;
    }

    if (action === "move" || action === "ungroup") {
      await groupWatchlistSymbols(action, args.slice(1), exchange, group, ctx);
      return;
    }

    if (action === "remove") {
      await removeFromWatchlistCommand(args.slice(1), file, exchange, ctx);
      return;
    }

    if (action === "import") {
      // A list of symbols is what add reads; say how, with the user's own list and file.
      const rest = args.slice(1);
      const path = /\.\w+$/.test(rest.at(-1) ?? "") ? rest.at(-1)! : null;
      const name = (path ? rest.slice(0, -1) : rest).join(" ") || "<watchlist>";
      ctx.fail(
        `watchlist has no import. To add the symbols in ${path ?? "a file"}, run: gloom watchlist add ${/\s/.test(name) ? `"${name}"` : name} --file ${path ?? "<path>"}`,
        ADD_USAGE,
      );
    }

    await showCollection(args.join(" "), ctx);
  },
};
