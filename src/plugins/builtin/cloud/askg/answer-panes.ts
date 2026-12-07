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
import { functionsByCode, type ASKGSourceCommand } from "./sources";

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

/** An option's values are listed for the model only while they stay a short list. */
const MAX_LISTED_CHOICES = 10;

function argumentKind(kind: string | undefined, none: boolean): ASKGPlaceablePane["arg"] {
  if (none) return "none";
  if (kind === "ticker") return "ticker";
  if (kind === "tickers" || kind === "ticker-list" || kind === "symbol-list") return "tickers";
  return "text";
}

interface AllowedAnswerPane {
  pane: ASKGPlaceablePane;
  rows: number;
  needsArgument: boolean;
}

function buildAllowlist(catalog: PaneFunctionCatalog): AllowedAnswerPane[] {
  const byCode = functionsByCode(catalog);
  return PLACEABLE.flatMap((entry): AllowedAnswerPane[] => {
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
    const arg = argumentKind(argument.kind, takesNoArgument(argument));
    const needsArgument = arg !== "none" && !getHeadlessPaneDefinition(found.template, found.pane)?.argument.optional;
    return [{
      pane: {
        code: entry.code,
        arg,
        shows: entry.shows,
        ...(Object.keys(options).length > 0 ? { options } : {}),
      },
      rows: entry.rows,
      needsArgument,
    }];
  });
}

/** What this app can draw in an answer, for `context.panes`: the listed functions it has, with the option values each takes. */
export function placeablePanes(catalog: PaneFunctionCatalog): ASKGPlaceablePane[] {
  return buildAllowlist(catalog).map(({ pane }) => pane);
}

/** `GP NVDA --range 1Y` as a command: the code, then what it runs on, then `--option value` pairs. */
function parsePaneWords(words: string): { code: string; args: string[]; options: Array<[string, string]> } | null {
  const parts = words.trim().split(/\s+/).filter(Boolean);
  const code = parts.shift()?.toUpperCase();
  if (!code) return null;
  const options: Array<[string, string]> = [];
  const args: string[] = [];
  for (let index = 0; index < parts.length; index++) {
    const part = parts[index]!;
    if (!part.startsWith("--")) {
      args.push(part);
      continue;
    }
    const raw = part.slice(2);
    const eq = raw.indexOf("=");
    const key = eq >= 0 ? raw.slice(0, eq) : raw;
    const inline = eq >= 0 ? raw.slice(eq + 1) : undefined;
    const value = inline ?? parts[index + 1];
    if (!key || value === undefined || value.length === 0 || value.startsWith("--")) return null;
    if (inline === undefined) index += 1;
    options.push([key, value]);
  }
  return { code, args, options };
}

/** A pane an answer placed, as the app draws it. */
export interface ASKGAnswerPane {
  command: ASKGSourceCommand;
  /** Rows it takes in the answer, header and footer included. */
  rows: number;
}

function validateAnswerPane(
  parsed: { code: string; args: string[]; options: Array<[string, string]> },
  allowed: AllowedAnswerPane,
): ASKGAnswerPane | null {
  const { pane: advertised, rows, needsArgument } = allowed;
  if (advertised.arg === "none") {
    if (parsed.args.length > 0) return null;
  } else if (advertised.arg === "ticker") {
    if (parsed.args.length > 1 || parsed.args.some((token) => token.includes(","))) return null;
  }
  // Several tickers are one argument, however the answer set them apart.
  const arg = advertised.arg === "text"
    ? parsed.args.join(" ").trim()
    : parsed.args.join(",").replace(/,+/g, ",").replace(/^,|,$/g, "");
  if (needsArgument && !arg) return null;
  if (parsed.args.length > 0 && !arg) return null;

  const allowedOptions = advertised.options;
  const options: Record<string, string> = {};
  for (const [key, value] of parsed.options) {
    const choices = allowedOptions && Object.hasOwn(allowedOptions, key) ? allowedOptions[key] : undefined;
    if (!choices) return null;
    const wanted = value.toLowerCase();
    const matched = choices.find((choice) => choice.toLowerCase() === wanted);
    if (!matched) return null;
    options[key] = matched;
  }
  return { command: { code: parsed.code, arg, options }, rows };
}

/**
 * Reads the words of a pane tag as the pane to draw: only a function in the
 * advertised allowlist, on an argument it takes, with only the options and
 * values advertised for it. Anything else is null, and draws nothing.
 */
export function createAnswerPaneReader(catalog: PaneFunctionCatalog | null): (words: string) => ASKGAnswerPane | null {
  const allowedByCode = new Map(
    (catalog ? buildAllowlist(catalog) : []).map((entry) => [entry.pane.code, entry] as const),
  );
  const read = new Map<string, ASKGAnswerPane | null>();
  return (words) => {
    const cached = read.get(words);
    if (cached !== undefined) return cached;
    const parsed = parsePaneWords(words);
    const allowed = parsed ? allowedByCode.get(parsed.code) : undefined;
    const pane = parsed && allowed ? validateAnswerPane(parsed, allowed) : null;
    read.set(words, pane);
    return pane;
  };
}
