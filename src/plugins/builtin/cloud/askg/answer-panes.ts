import type { PaneFunctionCatalog } from "../../../../cli/pane-functions/catalog";
import {
  findCapabilityOption,
  getHeadlessPaneDefinition,
  getPaneFunctionCapability,
  optionChoices,
  paneFunctionArgument,
  takesNoArgument,
} from "../../../../cli/pane-functions/capabilities";
import type { ASKGPlaceablePane } from "./protocol";
import { checkCommand, functionsByCode, type ASKGSourceCommand } from "./sources";

/**
 * The panes an answer can hold.
 *
 * With the `panes` capability an answer shows a chart, a company's
 * statements or a list of quotes as the pane that shows it in a layout,
 * named in a tag where it belongs:
 *
 *   Revenue more than doubled in two years [3].
 *   [[pane:FA NVDA --period annual]]
 *
 * The words are the ones `gloom fn` takes: a function's code, what it runs
 * on, its options. Only the functions listed here are drawn, and only as the
 * app would open them; the list goes to the server with each question
 * (`context.panes`), with the option values this build's functions take, so
 * the model is told what this app draws and nothing it does not.
 */

interface Placeable {
  code: string;
  /** What it shows, in the words the model reads. Letters, digits and plain punctuation only. */
  shows: string;
  /** The options an answer may set, by the name it writes them under. */
  options?: readonly string[];
  /** Rows the pane takes in an answer, header and footer included. */
  rows: number;
}

const PLACEABLE: readonly Placeable[] = [
  { code: "GP", shows: "price chart", options: ["range"], rows: 18 },
  { code: "QQ", shows: "live quote cards for up to four names", rows: 12 },
  { code: "HP", shows: "table of daily prices", options: ["range"], rows: 14 },
  { code: "FA", shows: "financial statements and ratios", options: ["statement", "period"], rows: 18 },
  { code: "EE", shows: "earnings estimates and reported results", options: ["view"], rows: 16 },
  { code: "ERN", shows: "earnings calendar for the names given", rows: 14 },
  { code: "ANR", shows: "analyst ratings and price targets", rows: 16 },
  { code: "HDS", shows: "largest holders", rows: 16 },
  { code: "INS", shows: "insider trades", rows: 16 },
  { code: "SI", shows: "short interest", rows: 16 },
  { code: "SEG", shows: "revenue by product, segment or region", options: ["view"], rows: 16 },
  { code: "EVT", shows: "dividends, splits and other corporate events", rows: 14 },
  { code: "CN", shows: "company news", rows: 14 },
  { code: "SEC", shows: "SEC filings", rows: 14 },
  { code: "OMON", shows: "option chain", rows: 18 },
  { code: "MOST", shows: "market movers", options: ["list"], rows: 16 },
  { code: "ECO", shows: "economic calendar", rows: 16 },
  { code: "GC", shows: "government yield curves", rows: 18 },
];
const PLACEABLE_BY_CODE = new Map(PLACEABLE.map((entry) => [entry.code, entry]));

/** An option's values are listed for the model only while they stay a short list. */
const MAX_LISTED_CHOICES = 10;

function argumentKind(kind: string | undefined, none: boolean): ASKGPlaceablePane["arg"] {
  if (none) return "none";
  if (kind === "ticker") return "ticker";
  if (kind === "tickers" || kind === "ticker-list" || kind === "symbol-list") return "tickers";
  return "text";
}

/** What this app can draw in an answer, for `context.panes`: the listed functions it has, with the option values each takes. */
export function placeablePanes(catalog: PaneFunctionCatalog): ASKGPlaceablePane[] {
  const byCode = functionsByCode(catalog);
  return PLACEABLE.flatMap((entry): ASKGPlaceablePane[] => {
    const found = byCode.get(entry.code);
    if (!found) return [];
    const argument = paneFunctionArgument(found.template, found.pane);
    const capability = getPaneFunctionCapability(found.template, found.pane);
    const options: Record<string, string[]> = {};
    for (const key of entry.options ?? []) {
      const option = findCapabilityOption(capability, key);
      const choices = option ? optionChoices(option) : [];
      if (option?.type === "enum" && choices.length > 0 && choices.length <= MAX_LISTED_CHOICES) options[key] = choices;
    }
    return [{
      code: entry.code,
      arg: argumentKind(argument.kind, takesNoArgument(argument)),
      shows: entry.shows,
      ...(Object.keys(options).length > 0 ? { options } : {}),
    }];
  });
}

/** `GP NVDA --range 1Y` as a command: the code, then what it runs on, then `--option value` pairs. */
function parsePaneWords(words: string): ASKGSourceCommand | null {
  const parts = words.trim().split(/\s+/).filter(Boolean);
  const code = parts.shift()?.toUpperCase();
  if (!code) return null;
  const options: Record<string, string> = {};
  const args: string[] = [];
  for (let index = 0; index < parts.length; index++) {
    const part = parts[index]!;
    if (!part.startsWith("--")) {
      args.push(part);
      continue;
    }
    const [key, inline] = part.slice(2).split("=", 2);
    const value = inline ?? parts[index + 1];
    if (!key || value === undefined || value.startsWith("--")) return null;
    if (inline === undefined) index += 1;
    options[key] = value;
  }
  // Several tickers are one argument, however the answer set them apart.
  return { code, arg: args.join(",").replace(/,+/g, ","), options };
}

/** A pane an answer placed, as the app draws it. */
export interface ASKGAnswerPane {
  command: ASKGSourceCommand;
  /** Rows it takes in the answer, header and footer included. */
  rows: number;
}

/**
 * Reads the words of a pane tag as the pane to draw: a listed function this
 * app has, on an argument it takes, with only options and values it
 * declares. Anything else is null, and draws nothing.
 */
export function createAnswerPaneReader(catalog: PaneFunctionCatalog | null): (words: string) => ASKGAnswerPane | null {
  const byCode = catalog ? functionsByCode(catalog) : new Map();
  const read = new Map<string, ASKGAnswerPane | null>();
  return (words) => {
    const cached = read.get(words);
    if (cached !== undefined) return cached;
    const command = parsePaneWords(words);
    const listed = command ? PLACEABLE_BY_CODE.get(command.code) : undefined;
    const found = command ? byCode.get(command.code) : undefined;
    const needsArgument = found
      ? !takesNoArgument(paneFunctionArgument(found.template, found.pane)) && !getHeadlessPaneDefinition(found.template, found.pane)?.argument.optional
      : false;
    const pane = command && listed && found && checkCommand(found, command) && (!needsArgument || command.arg)
      ? { command, rows: listed.rows }
      : null;
    read.set(words, pane);
    return pane;
  };
}
