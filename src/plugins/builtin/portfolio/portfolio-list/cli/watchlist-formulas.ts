import { saveConfig } from "../../../../../data/config/store";
import { splitSymbolWords } from "../../../../../cli/symbol-args";
import { failedRow, type SymbolRow } from "../../../../../cli/symbol-rows";
import { dryRunNote } from "../../../../../cli/helpers";
import type { ConfigContext, MarketContext } from "../../../../../cli/types";
import { cliStyles } from "../../../../../utils/cli-output";
import type { AppConfig } from "../../../../../types/config";
import type { DataProvider } from "../../../../../types/data-provider";
import type { CliCommandContext } from "../../../../../types/plugin";
import type { Watchlist, WatchlistFormula } from "../../../../../types/ticker";
import { formulaSymbolRow, resolveFormulaAdd } from "../../../../../portfolio/formula-rows/add";
import { matchingFormulas, readFormula } from "../../../../../portfolio/formula-rows/spec";
import { addWatchlistFormulas, removeWatchlistFormulas, teamListRefusal, watchlistFormulas, watchlistTakesFormulas } from "../../../../../portfolio/watchlist-formulas";

const LONE_OPERATOR = /^[-+*×/]$/;

/** The help section on a watchlist's ratios and spreads. */
export const FORMULA_HELP = {
  title: "Ratios and spreads",
  lines: [
    "A watchlist also holds a formula of listings as its own row: RSP/SPY, \"CL=F - BZ=F\", or a longer one with numbers and brackets such as \"(2*42*RB=F + 42*HO=F - 3*CL=F)/3\", written as G charts it. Give - spaces on both sides, as BTC-USD and BRK-B are symbols, and quote a formula with spaces, * or brackets. Each listing in it keeps the exchange it was added on.",
    "Last is the formula at the listings' prices and Chg is measured from the formula at their previous closes, blank as a percent where that was zero or below. When one listing is closed or stale while another trades, the row is dated by the older one; when they are of different sessions it shows the last session they share, with no change. Remove, move and ungroup take the same text. Portfolios and team watchlists hold listings only.",
  ],
};

/**
 * The arguments as one formula, when they are: `RSP/SPY`, a quoted `"CL=F - BZ=F"`, or the same typed without quotes, where
 * the lone `-` between two symbols is a minus and not standard input.
 */
export function typedFormula(args: readonly string[]): string | null {
  const text = args.join(" ").trim();
  const one = args.length === 1 || args.slice(1, -1).some((arg) => LONE_OPERATOR.test(arg));
  return one && readFormula(text) ? text : null;
}

type EntryGroups = (entries: string[]) => Promise<string[][]>;

/** Reads a list's entries, by default as the symbols they hold, with its formulas kept whole: the words of `CL=F - BZ=F` are not three symbols. */
export function keepingFormulas(read: EntryGroups = async (entries) => entries.map((entry) => splitSymbolWords([entry]))) {
  return async (entries: string[]): Promise<string[]> => {
    const symbols = entries.filter((entry) => !readFormula(entry));
    const groups = new Map((await read(symbols)).map((group, index) => [symbols[index]!, group] as const));
    return entries.flatMap((entry) => groups.get(entry) ?? [entry]);
  };
}

/** Adds one formula to the list, and gives its key and the config with it; null when the text is a listing's or a company's after all, to add as one. */
export async function addOneFormula(
  ctx: CliCommandContext, { config, store }: MarketContext, lookups: DataProvider, watchlist: Watchlist, text: string, exchange: string | undefined,
): Promise<{ config: AppConfig; key: string } | null> {
  const found = await resolveFormulaAdd(text, { store, dataProvider: lookups, exchange });
  if (!found) return null;
  if (found.kind === "refused") return ctx.fail(`Could not add ${text} to "${watchlist.name}": ${found.message.replace(/\.$/, "")}.`);
  if (!watchlistTakesFormulas(watchlist)) return ctx.fail(teamListRefusal(watchlist.name));
  const { key, formula, notes } = found;
  const next = addWatchlistFormulas(config, watchlist.id, { [key]: formula });
  const changed = next !== config;
  const dryRun = ctx.cliOptions.dryRun;
  if (changed && !dryRun) await saveConfig(next);
  ctx.printResult({
    data: { changed, listing: key, symbol: formula.expression, exchange: null, name: null, watchlist: watchlist.name, legs: formula.legs, ...dryRun ? { dryRun } : {} },
    ...notes.length > 0 ? { warnings: notes } : {},
  }, {
    text: () => changed
      ? `${cliStyles.success(`Added ${key} to "${watchlist.name}".`)}${dryRunNote(dryRun)}`
      : cliStyles.warning(`${key} is already in "${watchlist.name}".`),
  });
  return { config: dryRun ? config : next, key };
}

type FormulaMatch = { key: string; formula: WatchlistFormula } | { status: "not_listed" | "failed"; error: string };

/** The list's formula row the text names, or why there is no one such row; null when the text names none and may be a symbol. */
function heldFormula(watchlist: Watchlist, text: string): FormulaMatch | null {
  const rows = watchlistFormulas(watchlist);
  const keys = matchingFormulas(rows, text);
  if (keys.length > 1) return { status: "failed", error: `${text} is ${keys.length} rows of "${watchlist.name}"; name one with its exchanges: ${keys.join(", ")}.` };
  if (keys[0]) return { key: keys[0], formula: rows[keys[0]]! };
  const reading = readFormula(text);
  return reading && !(reading.kind === "formula" && reading.formula.listingFirst) ? { status: "not_listed", error: `${text} is not in "${watchlist.name}".` } : null;
}

/** The key of the formula row the text names, for `move` and `ungroup`; null when it is a symbol, and a failure when the list has no such row. */
export function requireFormulaKey(ctx: CliCommandContext, watchlist: Watchlist, text: string, usage: string): string | null {
  const held = heldFormula(watchlist, text);
  return held && ("error" in held ? ctx.fail(held.error, usage) : held.key);
}

/** Removes one formula row; false when the text is a symbol. */
export async function removeOneFormula(ctx: CliCommandContext, { config }: ConfigContext, watchlist: Watchlist, text: string): Promise<boolean> {
  const held = heldFormula(watchlist, text);
  if (!held) return false;
  if ("error" in held) return ctx.fail(held.error);
  await saveConfig(removeWatchlistFormulas(config, watchlist.id, [held.key]));
  ctx.printResult({ data: { changed: true, listing: held.key, symbol: held.formula.expression, exchange: null, name: null, watchlist: watchlist.name } }, {
    text: () => cliStyles.success(`Removed ${held.key} from "${watchlist.name}".`),
  });
  return true;
}

/** How `removeSymbols` takes the formulas among its symbols: each named row's key is put in `keys`, for the caller to remove. */
export function formulaRemover(watchlist: Watchlist, keys: string[]): (input: string) => SymbolRow | null {
  return (input) => {
    const held = heldFormula(watchlist, input);
    if (!held) return null;
    if ("error" in held) return failedRow(input, new Error(held.error), held.status);
    if (keys.includes(held.key)) return formulaSymbolRow(input, "not_listed", held.key, held.formula);
    keys.push(held.key);
    return formulaSymbolRow(input, "removed", held.key, held.formula);
  };
}
