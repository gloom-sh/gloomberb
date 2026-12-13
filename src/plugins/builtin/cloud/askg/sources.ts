import type { PaneFunctionCatalog } from "../../../../cli/pane-functions/catalog";
import { paneFunctionCode } from "../../../../cli/pane-functions/catalog";
import {
  findCapabilityOption,
  getHeadlessPaneDefinition,
  getPaneFunctionCapability,
  optionChoices,
  optionFlag,
  paneFunctionArgument,
  takesNoArgument,
} from "../../../../cli/pane-functions/capabilities";
import type { PaneDef, PaneTemplateDef } from "../../../../types/plugin";
import { stableStringify } from "../../../../utils/hash";
import { isSourceRef, type ASKGToolRow, type ASKGTurn } from "./model";
import { withoutBlockTags } from "./placed-blocks";
import type { JsonValue } from "./protocol";
import { resolveRemoteToolBinding } from "./manifest";

/**
 * Where a figure in an answer came from, as the person can open it: the function, what it was run on
 * and the options it was run with.
 */
export interface ASKGSourceCommand {
  /** The function's code as typed: `HP`. */
  code: string;
  /** Ticker, tickers (comma separated) or text, as the function takes it; empty for none. */
  arg: string;
  /** The function's own option keys and their values. */
  options: Record<string, string>;
}

/** `HP NVDA --range 6M`: the words `gloom fn` takes for it. */
export function formatSourceCommand(command: ASKGSourceCommand): string {
  const options = Object.entries(command.options).map(([key, value]) => (
    `${optionFlag(key)} ${/\s/.test(value) ? JSON.stringify(value) : value}`
  ));
  return [command.code, command.arg, ...options].filter(Boolean).join(" ");
}

function text(value: JsonValue | undefined): string {
  if (typeof value === "string") return value.trim();
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return "";
}

function symbols(value: JsonValue | undefined): string[] {
  if (Array.isArray(value)) return value.map(text).filter(Boolean);
  const one = text(value);
  return one ? one.split(",").map((entry) => entry.trim()).filter(Boolean) : [];
}

/** A symbol on the venue the call named, as the app writes a listing: `SAN:EPA`. */
function listing(symbol: string, exchange: JsonValue | undefined): string {
  const venue = text(exchange);
  return venue && !symbol.includes(":") ? `${symbol}:${venue}` : symbol;
}

function command(code: string, arg = "", options: Record<string, string | undefined> = {}): ASKGSourceCommand {
  const kept: Record<string, string> = {};
  for (const [key, value] of Object.entries(options)) if (value) kept[key] = value;
  return { code, arg, options: kept };
}

/** A function run on the call's one ticker; none when the call named no ticker. */
function onTicker(code: string, key = "symbol", options?: (args: Record<string, JsonValue>) => Record<string, string | undefined>) {
  return (args: Record<string, JsonValue>): ASKGSourceCommand | null => {
    const symbol = text(args[key]);
    return symbol ? command(code, listing(symbol.toUpperCase(), args.exchange), options?.(args)) : null;
  };
}

/**
 * HP's window for a call that named no dates: the range whose bars are the
 * call's (5-minute bars are a day, hourly ones a week) and that holds as many
 * daily bars as it asked for.
 */
function historyRange(interval: string, points: number): string {
  if (/^\d+min$/.test(interval)) return "1D";
  if (/^\d+h$/.test(interval)) return "1W";
  if (interval === "1week") return "5Y";
  if (interval === "1month") return "ALL";
  if (points <= 23) return "1M";
  if (points <= 66) return "3M";
  if (points <= 130) return "6M";
  return points <= 260 ? "1Y" : "5Y";
}

const SCREENER_LISTS: Record<string, string> = { gainers: "gainers", losers: "losers", "most-active": "actives" };
const NEWS_FEEDS: Record<string, string> = { latest: "N", top: "TOP", breaking: "FIRST" };

type ServerToolSource = (args: Record<string, JsonValue>) => ASKGSourceCommand | null;

/**
 * The function that shows what each tool the platform runs reads. A tool
 * missing here, or a call these cannot place (a free-text search), has no
 * pane to open, and its source says so rather than pointing near it.
 */
const SERVER_TOOL_SOURCES: Record<string, ServerToolSource> = {
  "market.quotes": (args) => {
    const listed = symbols(args.symbols).map((symbol) => listing(symbol.toUpperCase(), args.exchange));
    return listed.length > 0 ? command("QQ", listed.join(",")) : null;
  },
  "market.history": (args) => {
    const symbol = text(args.symbol);
    if (!symbol) return null;
    const from = text(args.startDate);
    const to = text(args.endDate);
    const points = typeof args.limit === "number" ? args.limit : 120;
    return command("HP", listing(symbol.toUpperCase(), args.exchange), from
      ? { from, to }
      : { range: historyRange(text(args.interval) || "1day", points) });
  },
  "market.screener": (args) => {
    const list = SCREENER_LISTS[text(args.category)];
    return list ? command("MOST", "", { list }) : null;
  },
  "company.profile": onTicker("T"),
  "company.statements": onTicker("FA", "symbol", (args) => ({ period: text(args.period) === "quarterly" ? "quarterly" : undefined })),
  "company.financials": onTicker("FA"),
  "company.holders": onTicker("HDS"),
  "company.analyst_research": onTicker("ANR"),
  "company.corporate_actions": onTicker("EVT"),
  "market.options_chain": onTicker("OMON", "symbol", (args) => ({ expiration: text(args.expiration) || undefined })),
  "sec.filings": onTicker("SEC", "ticker"),
  "sec.insider_transactions": onTicker("INS", "ticker"),
  "sec.thirteenf_holders": onTicker("HDS", "ticker"),
  "macro.calendar": () => command("ECO"),
  "macro.series": (args) => {
    const series = text(args.seriesId).toUpperCase();
    return series ? command("G", `FRED:${series}`) : null;
  },
  "macro.yield_curve": () => command("GC"),
  "congress.house_trades": (args) => command("CG", text(args.ticker).toUpperCase(), { chamber: "house" }),
  "congress.senate_trades": (args) => command("CG", text(args.ticker).toUpperCase(), { chamber: "senate" }),
  "market.short_interest": onTicker("SI"),
  "market.options_flow": onTicker("FLOW"),
  "news.stories": (args) => {
    // A search or a topic reads stories no feed pane lists as such.
    if (text(args.query) || symbols(args.topics).length > 0) return null;
    const tickers = symbols(args.tickers);
    if (tickers.length === 1) return command("CN", tickers[0]!.toUpperCase());
    if (tickers.length > 1) return null;
    const feed = NEWS_FEEDS[text(args.feed) || "latest"];
    return feed ? command(feed) : null;
  },
  "social.ticker_posts": onTicker("BUZZ", "ticker"),
  "equity.diagnostic": onTicker("DIAG"),
  "company.hiring": onTicker("JOBS", "ticker"),
  "hiring.momentum": onTicker("HIRE"),
  "apps.attention": onTicker("APPS"),
  "company.supply_chain": onTicker("SPLC"),
  "company.revenue_breakdown": onTicker("SEG"),
  "company.debt_maturities": onTicker("DDIS"),
  "company.awards": onTicker("AWARDS"),
  "company.disclosures": onTicker("DISC"),
  "market.disclosures": (args) => command("DISC", text(args.symbol).toUpperCase()),
  "market.catalysts": (args) => command("CATL", text(args.symbol).toUpperCase()),
  "catalysts.event": (args) => command("CATL", text(args.symbol).toUpperCase()),
  "search.documents": (args) => {
    const query = text(args.query);
    return query ? command("SRCH", query) : null;
  },
  "hk.ccass": (args) => {
    const sym = text(args.symbol) || text(args.code);
    if (sym) return command("CCASS", listing(sym.toUpperCase(), sym.includes(":") || sym.includes(".") ? undefined : "HKEX"));
    const participant = text(args.participantId) || text(args.id);
    if (participant) return command("CCASSM", participant.toUpperCase());
    if (args.depositsOnly === true) return command("CCASSM", "deposits");
    if (text(args.view) === "concentration") return command("CCASSM", "conc");
    return command("CCASSM", "big");
  },
  "altdata.store_footprints": (args) => {
    const entity = text(args.entity) || symbols(args.entities)[0] || text(args.symbol);
    return command("STORES", entity, { country: text(args.country).toUpperCase() || undefined });
  },
  "altdata.query_series": (args) => {
    const entity = symbols(args.entities)[0] || text(args.entity) || text(args.symbol);
    return command("AKPI", entity, { country: text(args.geography).toUpperCase() || undefined });
  },
  "altdata.utilization_pulse": (args) => command("AKPI", "", { country: text(args.geography).toUpperCase() || undefined }),
  "altdata.ecommerce_velocity": (args) => {
    const entity = symbols(args.entities)[0] || text(args.entity) || text(args.symbol);
    return command("AKPI", entity);
  },
  "altdata.asia_filings_search": (args) => {
    const cats = symbols(args.categories);
    if (cats.includes("local_news")) return command("N");
    const entity = symbols(args.entities)[0] || text(args.symbol);
    return command("DISC", entity);
  },
};

/**
 * Server tools whose pane is the same whatever the call asked (each takes
 * only a row limit), so a call stored without its arguments still opens it:
 * a transcript from before the platform kept them, or a frame that left out
 * arguments too large to send. Every other tool's arguments say what it read
 * (a ticker, a search, a chamber), and without them it opens nothing rather
 * than a pane near what it read, like a bare news feed for a search.
 */
const SERVER_TOOLS_WITHOUT_ARGS: ReadonlySet<string> = new Set([
  "macro.calendar",
  "macro.yield_curve",
  "altdata.store_footprints",
  "altdata.utilization_pulse",
]);

/** The function a tool the platform ran shows its data in, or null when none does. */
function serverToolCommand(name: string, args: Record<string, JsonValue>): ASKGSourceCommand | null {
  return SERVER_TOOL_SOURCES[name]?.(args) ?? null;
}

export interface CatalogFunction {
  template?: PaneTemplateDef;
  pane: PaneDef;
}

/**
 * Functions by the names this client advertises them under: a template's
 * shortcut (or id) lowercased, else the pane's id (manifest.ts). Built once
 * per catalog, since every source of every answer asks.
 */
function functionsByToolName(catalog: PaneFunctionCatalog): Map<string, CatalogFunction> {
  const byName = new Map<string, CatalogFunction>();
  const templated = new Set<string>();
  for (const template of catalog.paneTemplates.values()) {
    const pane = catalog.panes.get(template.paneId);
    if (!pane) continue;
    templated.add(pane.id);
    const name = (template.shortcut?.prefix ?? template.id).toLowerCase();
    if (!byName.has(name)) byName.set(name, { template, pane });
  }
  for (const pane of catalog.panes.values()) {
    if (!templated.has(pane.id) && !byName.has(pane.id)) byName.set(pane.id, { pane });
  }
  return byName;
}

/** Functions by every code the app opens them by, upper case. */
export function functionsByCode(catalog: PaneFunctionCatalog): Map<string, CatalogFunction> {
  const byCode = new Map<string, CatalogFunction>();
  for (const template of catalog.paneTemplates.values()) {
    const pane = catalog.panes.get(template.paneId);
    if (!pane) continue;
    for (const code of [template.shortcut?.prefix, ...template.shortcut?.aliases ?? []]) {
      const key = code?.trim().toUpperCase();
      if (key && !byCode.has(key)) byCode.set(key, { template, pane });
    }
  }
  return byCode;
}

/** Arguments a client tool takes as its function's argument; every other one is an option. */
const ARGUMENT_KEYS = new Set(["symbol", "symbols", "text"]);

function clientToolCommand(catalog: PaneFunctionCatalog, found: CatalogFunction, args: Record<string, JsonValue>): ASKGSourceCommand | null {
  const { template, pane } = found;
  const headless = getHeadlessPaneDefinition(template, pane);
  if (!headless) return null;
  const arg = headless.argument.kind === "ticker"
    ? text(args.symbol)
    // A call made while the function took one ticker (FA before it read several) named it as `symbol`.
    : headless.argument.kind === "tickers" || headless.argument.kind === "symbol-list"
      ? symbols(args.symbols ?? args.symbol).join(",")
      : headless.argument.kind === "free-text"
        ? text(args.text)
        : "";
  const options: Record<string, string> = {};
  for (const [key, value] of Object.entries(args)) {
    if (ARGUMENT_KEYS.has(key)) continue;
    const option = headless.options.find((entry) => entry.key === key);
    // The app ran no call with an option its function lacks.
    if (!option) return null;
    // Only what the pane draws: `--limit` cuts the rows a report reads, not what the pane shows.
    if (option.shot?.reportOnly) continue;
    const typed = text(value);
    if (typed) options[key] = typed;
  }
  return { code: paneFunctionCode(template, pane, catalog), arg, options };
}

/**
 * Whether the app opens this command as written: a function it has, an
 * argument it takes and only options it declares, with a value it lists. A
 * command that fails here is never drawn as a link.
 */
function checkCommand(found: CatalogFunction | undefined, source: ASKGSourceCommand): boolean {
  if (!found) return false;
  if (source.arg && takesNoArgument(paneFunctionArgument(found.template, found.pane))) return false;
  const capability = getPaneFunctionCapability(found.template, found.pane);
  return Object.entries(source.options).every(([key, value]) => {
    const option = findCapabilityOption(capability, key);
    if (!option) return false;
    const choices = optionChoices(option);
    if (option.type !== "enum" || choices.length === 0) return true;
    const wanted = value.toLowerCase();
    return choices.some((choice) => choice.toLowerCase() === wanted)
      || (option.values ?? []).some((entry) => entry.aliases?.some((alias) => alias.toLowerCase() === wanted));
  });
}

/** What a read opens, and what it is called, or why it opens nothing. */
export type ASKGSourceTarget =
  | { kind: "pane"; command: ASKGSourceCommand; label: string; icon: string }
  | { kind: "none" };

/** Named as a chip in chat names the pane a share of it holds, so the two read the same. */
function paneTarget(found: CatalogFunction, command: ASKGSourceCommand): ASKGSourceTarget {
  return { kind: "pane", command, label: found.pane.name, icon: found.pane.icon ?? "" };
}

export interface ASKGSourceResolver {
  target(row: ASKGToolRow): ASKGSourceTarget;
}

/**
 * Turns the calls behind an answer into the commands that show their data.
 * A call this client ran is its own function by name, with its argument and
 * options; a call the platform ran goes through the table above. Either is
 * checked against the functions this app has, so a link is only ever one the
 * app opens.
 */
export function createSourceResolver(catalog: PaneFunctionCatalog | null): ASKGSourceResolver {
  const byToolName = catalog ? functionsByToolName(catalog) : new Map<string, CatalogFunction>();
  const byCode = catalog ? functionsByCode(catalog) : new Map<string, CatalogFunction>();
  const none: ASKGSourceTarget = { kind: "none" };
  const cache = new WeakMap<ASKGToolRow, ASKGSourceTarget>();
  const resolve = (row: ASKGToolRow): ASKGSourceTarget => {
    if (!catalog || row.writeTier !== "read") return none;
    // A call without its arguments cannot say what it read.
    if (row.args === undefined && !(row.origin === "server" && SERVER_TOOLS_WITHOUT_ARGS.has(row.name))) return none;
    const args = row.args ?? {};
    if (row.origin === "server") {
      const source = serverToolCommand(row.name, args);
      const found = source ? byCode.get(source.code) : undefined;
      if (!source || !found || !checkCommand(found, source)) return none;
      return paneTarget(found, source);
    }
    // An app action or app state (`app.get_resource`) is no function.
    if (resolveRemoteToolBinding(row.name)) return none;
    const found = byToolName.get(row.name);
    const source = found ? clientToolCommand(catalog, found, args) : null;
    if (!found || !source || !checkCommand(found, source)) return none;
    return paneTarget(found, source);
  };
  return {
    target(row) {
      const cached = cache.get(row);
      if (cached) return cached;
      const target = resolve(row);
      cache.set(row, target);
      return target;
    },
  };
}

// --- Citations --------------------------------------------------------------

/**
 * `[3]`, `[3][5]` or `[3, 5]` after a figure, never a link's label (`[3](…)`)
 * or a picture. Numbers past three digits are not sources.
 */
const CITATION_RE = /(?<![!\\])\[(\d{1,3}(?:\s*,\s*\d{1,3})*)\](?!\()/g;

function citationRefs(group: string): number[] {
  return group.split(",").map((entry) => Number(entry.trim())).filter(isSourceRef);
}

/** The source numbers an answer cites, in the order it first cites each. */
function citedRefs(answer: string): number[] {
  const refs: number[] = [];
  for (const match of withoutCode(withoutWrittenSourceLinks(answer)).matchAll(CITATION_RE)) {
    for (const ref of citationRefs(match[1]!)) if (!refs.includes(ref)) refs.push(ref);
  }
  return refs;
}

/** Code spans blanked to spaces of the same length, so a citation inside one is not read. */
function withoutCode(answer: string): string {
  return answer.replace(/`[^`\n]*`/g, (span) => " ".repeat(span.length));
}

/** The href a citation link carries; MarkdownText hands it back on a click. */
export const SOURCE_LINK_SCHEME = "gloom-source:";
/** The href of a citation whose source opens nothing: drawn as its source's number, never pressed. */
export const CITED_LINK_SCHEME = "gloom-cited:";

/** A source link in the answer's own text, `[ 9 ](gloom-source:2)`, outside code. */
const WRITTEN_SOURCE_LINK_RE = /(?<![!\\])\[((?:\\.|[^[\]\\])*)\]\(gloom-(?:source|cited):([^)\s]*)\)/g;

/**
 * The answer with each source link it wrote itself turned back into the citation of the source it
 * opens (`[ 9 ](gloom-source:2)` is `[2]`), or into its label when it opens none.
 */
function withoutWrittenSourceLinks(answer: string): string {
  if (!answer.includes(SOURCE_LINK_SCHEME) && !answer.includes(CITED_LINK_SCHEME)) return answer;
  let result = "";
  let cursor = 0;
  for (const match of withoutCode(answer).matchAll(WRITTEN_SOURCE_LINK_RE)) {
    const index = match.index!;
    const ref = Number(match[2]);
    result += answer.slice(cursor, index);
    result += isSourceRef(ref) ? `[${ref}]` : answer.slice(index + 1, index + 1 + match[1]!.length);
    cursor = index + match[0].length;
  }
  return result + answer.slice(cursor);
}

export function sourceRefFromHref(href: string): number | null {
  if (!href.startsWith(SOURCE_LINK_SCHEME)) return null;
  const ref = Number(href.slice(SOURCE_LINK_SCHEME.length));
  return isSourceRef(ref) ? ref : null;
}

/** What may stand between two citations that read as one: nothing, spaces, or a comma. */
const CITATION_JOIN_RE = /^[ \t]*(?:,[ \t]*)?$/;

/**
 * The answer with each citation written by `write`, as the numbers of the
 * sources it cites. Two numbers of one source are one, and a citation right
 * after another that already shows every number it would is left out with
 * what joined them, so `[3][4]` of one source reads `[3]`.
 */
function rewriteCitations(
  answer: string,
  numberOf: (ref: number) => number,
  write: (numbers: readonly number[]) => string,
): string {
  let result = "";
  let cursor = 0;
  // The numbers the citations just before this one show, while they run on.
  let shown: number[] = [];
  for (const match of withoutCode(answer).matchAll(CITATION_RE)) {
    const refs = citationRefs(match[1]!);
    if (refs.length === 0) continue;
    const index = match.index!;
    const between = answer.slice(cursor, index);
    if (cursor === 0 || !CITATION_JOIN_RE.test(between)) shown = [];
    const numbers = [...new Set(refs.map(numberOf))].filter((number) => !shown.includes(number));
    if (numbers.length > 0) {
      result += between + write(numbers);
      shown.push(...numbers);
    }
    cursor = index + match[0].length;
  }
  return result + answer.slice(cursor);
}

/** The number each cited read shows as: the number of the source it opens. */
function citationNumbers(sources: readonly ASKGAnswerSource[]): (ref: number) => number {
  const numbers = new Map<number, number>();
  for (const source of sources) {
    if (source.ref === null) continue;
    for (const ref of source.cites) numbers.set(ref, source.ref);
  }
  return (ref) => numbers.get(ref) ?? ref;
}

/**
 * The answer with each citation of a source written as a link, which the pane
 * draws as the square of that source's chip, as wide as the `[3]` it stands
 * for: `[ 3 ](gloom-source:3)` when the source opens a pane, and
 * `[ 3 ](gloom-cited:3)`, a square that is not pressed, when it opens
 * nothing. A citation of no source at all stays text. Each shows the number
 * of its source's chip, once.
 */
export function linkCitations(written: string, sources: readonly ASKGAnswerSource[]): string {
  const answer = withoutWrittenSourceLinks(written);
  if (sources.length === 0) return answer;
  const listed = new Set(sources.flatMap((source) => (source.ref !== null ? [source.ref] : [])));
  const openable = new Set(sources.flatMap((source) => (
    source.ref !== null && source.target.kind === "pane" ? [source.ref] : []
  )));
  return rewriteCitations(answer, citationNumbers(sources), (numbers) => (
    numbers.some((number) => listed.has(number))
      ? numbers.map((number) => (
        listed.has(number)
          ? `[ ${number} ](${openable.has(number) ? SOURCE_LINK_SCHEME : CITED_LINK_SCHEME}${number})`
          : `\\[${number}\\]`
      )).join("")
      : `[${numbers.join(", ")}]`
  ));
}

/** One source under an answer: the number it is cited by, and what it opens. */
export interface ASKGAnswerSource {
  /**
   * The number its chip and its citations show; null for a read an answer
   * from an older server could not cite.
   */
  ref: number | null;
  /**
   * The numbers the answer cites it by, as the server numbered its reads:
   * several when several reads open the same pane, as reads of two sections
   * of one transcript do.
   */
  cites: readonly number[];
  /** The call that read it; null when the answer cites a number no call carries. */
  row: ASKGToolRow | null;
  target: ASKGSourceTarget;
}

/** A read that came back with data, worth listing when the answer cites none. */
function readSomething(row: ASKGToolRow): boolean {
  return row.writeTier === "read" && (row.status === "ok" || row.status === "partial");
}

/**
 * What makes two sources one chip: the words their pane opens with, or for a
 * read no pane shows, the same tool asked the same thing. A number no read
 * carries, or a read that cannot say what it asked, is only ever itself.
 */
function sourceKey(ref: number | null, row: ASKGToolRow | null, target: ASKGSourceTarget): string {
  if (target.kind === "pane") return `pane:${formatSourceCommand(target.command)}`;
  if (row?.writeTier === "read" && row.args !== undefined) {
    return `read:${row.origin}:${row.name}:${stableStringify(row.args)}`;
  }
  return row ? `call:${row.toolCallId}` : `ref:${ref}`;
}

/**
 * The sources each answer of a conversation lists, one per pane they open.
 * A cited number is looked up among every call of the conversation up to its
 * turn (numbers run on across it, so a follow-up can cite what an earlier
 * turn read). An answer that cites nothing lists the reads its own turn made,
 * so an answer from an older server, or one that forgot to cite, still opens
 * what it read.
 *
 * Sources are numbered across the conversation in the order the answers cite
 * them, so the numbers run 1, 2, 3 with no gaps, and a source keeps its number
 * in every answer that cites it again. Reads that open the same pane share
 * the number of the first one cited.
 */
export function answerSourcesByTurn(
  turns: readonly ASKGTurn[],
  resolver: ASKGSourceResolver,
): ASKGAnswerSource[][] {
  const byRef = new Map<number, ASKGToolRow>();
  const numbers = new Map<string, number>();
  const numberOf = (key: string): number => {
    let number = numbers.get(key);
    if (number === undefined) {
      number = numbers.size + 1;
      numbers.set(key, number);
    }
    return number;
  };
  return turns.map((turn) => {
    for (const row of turn.tools) if (row.ref !== undefined && !byRef.has(row.ref)) byRef.set(row.ref, row);
    const refs = citedRefs(turn.answer);
    const read: Array<{ ref: number | null; row: ASKGToolRow | null; target: ASKGSourceTarget }> = refs.length > 0
      ? refs.map((ref) => {
        const row = byRef.get(ref) ?? null;
        return { ref, row, target: row ? resolver.target(row) : { kind: "none" } };
      })
      : turn.tools
        .filter((row) => readSomething(row) && resolver.target(row).kind === "pane")
        .map((row) => ({ ref: row.ref ?? null, row, target: resolver.target(row) }));
    const sources = new Map<string, ASKGAnswerSource & { cites: number[] }>();
    for (const { ref, row, target } of read) {
      const key = sourceKey(ref, row, target);
      const kept = sources.get(key);
      if (kept) {
        if (ref !== null) kept.cites.push(ref);
        continue;
      }
      sources.set(key, { ref: ref === null ? null : numberOf(key), cites: ref === null ? [] : [ref], row, target });
    }
    return [...sources.values()];
  });
}

/**
 * True when an answer gives figures and its turn ran no call to take them
 * from. Only said of a turn the server numbered the reads of: an older
 * server's answer, or a stored one, may have read what it no longer shows,
 * and a turn that ran an app action had a reason to answer without data.
 */
export function answerReadNothing(turn: ASKGTurn): boolean {
  return turn.numbered === true
    && /\d/.test(turn.answer)
    && citedRefs(turn.answer).length === 0
    && !turn.tools.some((row) => row.status !== "denied" && row.status !== "cancelled");
}

/**
 * An answer as it is shared: its text, its citations numbered as its chips
 * are, then each source on a line of its own with the link that opens it for
 * whoever reads it (`[2] HP NVDA --range 6M <link>`), or what it read when no
 * pane shows it. Chat draws the links as the chips they open.
 */
export function answerWithSourceLinks(
  answer: string,
  sources: readonly ASKGAnswerSource[],
  line: (source: ASKGAnswerSource) => { label: string; url: string | null },
): string {
  const text = answerText(answer, sources);
  const lines = sources.map((source) => {
    const { label, url } = line(source);
    return url ? `${label} ${url}` : label;
  });
  return lines.length > 0 ? `${text}\n\n${lines.join("\n")}` : text;
}

export function answerText(answer: string, sources: readonly ASKGAnswerSource[]): string {
  return rewriteCitations(
    withoutWrittenSourceLinks(withoutBlockTags(answer)),
    citationNumbers(sources),
    (numbers) => `[${numbers.join(", ")}]`,
  ).trim();
}
