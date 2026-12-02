import { matchOptionChoice, optionChoiceNames } from "../../utils/option-choice";
import type {
  HeadlessPaneArgumentDef,
  HeadlessPaneDefinition,
  HeadlessPaneOptionDef,
  HeadlessPaneReference,
  PaneDef,
  PaneSettingsContext,
  PaneTemplateDef,
} from "../../types/plugin";
import { spreadsheetOptionHint } from "../spreadsheet-hint";
import { suggestCliOption } from "../help";

export type PaneFunctionReadiness = "ready" | "partial" | "live-dom" | "unsupported";
type PaneFunctionScreenshotReadiness = PaneFunctionReadiness;
type PaneFunctionTickerCardinality = "none" | "one" | "one-or-more" | "two-or-more" | "one-or-two";
/** A headless option, or a rendered view's, which may name its value, show an example and check what is typed. */
export type PaneFunctionOptionDef = HeadlessPaneOptionDef;
export type NormalizedPaneFunctionOptions = Record<string, string | number | boolean>;

export interface PaneFunctionCapability {
  id: string;
  botSafe: boolean;
  tickerCardinality: PaneFunctionTickerCardinality;
  aliases: string[];
  /** Words that are no code but ask for this function's data: `fn` and `catalog` answer them with it. */
  suggestFor?: string[];
  /** Words that open the function on one argument (`VX`: CTM VIX), or with options set (`PDUFA`: CATL --type pdufa). */
  opens?: ReadonlyArray<{ words: readonly string[]; argument: string; options?: Readonly<Record<string, string>> }>;
  intents: string[];
  outputKind: string;
  reportReadiness: PaneFunctionReadiness;
  screenshotReadiness: PaneFunctionScreenshotReadiness;
  dataRequirements: string[];
  limitations: string[];
  /** Lists the catalog prints under the options (EQS's sector and industry names). */
  reference?: HeadlessPaneReference[];
  options: PaneFunctionOptionDef[];
  /** A rendered view that refuses any option it does not declare (PaneDef.reportOptionsOnly), as a headless report does. */
  strictOptions?: boolean;
  /**
   * A rendered view's own settings, by key (its settings dialog's fields):
   * `fn` takes one of them as a flag beside the declared options, and refuses
   * any other flag rather than set a setting no pane reads.
   */
  settingKeys?: string[];
}

const NON_DATA_PANE_IDS = new Set([
  "account-management",
  "brokers",
  "changelog",
  "chat",
  "connections",
  "data-catalog",
  "debug",
  "help",
  "ibkr-trading",
  "layout-marketplace",
  "local-agent-workspace",
  "macro-tv",
  "plugin-marketplace",
  "roadmap",
  "world-venue-map",
]);

const RENDERED_VIEW_LIMITATION =
  "Reports contain only values exposed by the rendered view and may omit clipped or off-screen data.";

function fallbackCapability(
  template: PaneTemplateDef | undefined,
  pane: PaneDef,
): PaneFunctionCapability {
  const dataPane = isDataPaneForDomFallback(pane);
  return {
    id: template?.id ?? pane.id,
    botSafe: false,
    tickerCardinality: "none",
    aliases: [],
    intents: [],
    outputKind: dataPane ? "rendered-view" : "pane",
    reportReadiness: dataPane ? "live-dom" : "unsupported",
    screenshotReadiness: "live-dom",
    dataRequirements: [...(pane.reportRequirements ?? [])],
    limitations: [dataPane
      ? RENDERED_VIEW_LIMITATION
      : "This pane is an interactive surface and does not expose a data report."],
    options: [...(pane.reportOptions ?? [])],
    ...pane.reportOptionsOnly ? { strictOptions: true } : { settingKeys: paneSettingKeys(pane) },
  };
}

/**
 * The keys of a pane's settings dialog. A dialog built from the pane's
 * current settings is asked with none, which is how a new pane opens; one
 * that needs more of the app than that names none.
 */
function paneSettingKeys(pane: Pick<PaneDef, "settings">): string[] {
  const { settings } = pane;
  if (!settings) return [];
  if (typeof settings !== "function") return settings.fields.map(({ key }) => key);
  try {
    return settings({ settings: {}, paneState: {}, activeTicker: null, activeCollectionId: null } as unknown as PaneSettingsContext)
      ?.fields.map(({ key }) => key) ?? [];
  } catch {
    // Intentional ignore: a settings dialog that needs the running app names no flags fn can take.
    return [];
  }
}

/**
 * Pane state any rendered view opens with, typed as `--state.<key> value`
 * (or `--state key=value`): the raw form of what a pane keeps, named as such.
 */
function isRawPaneStateKey(key: string): boolean {
  return key === "state" || key.startsWith("state.");
}

export function isDataPaneForDomFallback(pane: Pick<PaneDef, "id">): boolean {
  return !NON_DATA_PANE_IDS.has(pane.id);
}

function optionToken(value: string): string {
  return value.trim().toLowerCase().replace(/[\s_.-]+/g, "");
}

/**
 * An option as an error names it, the way it is typed on the command line:
 * `--as-of` for the `asOf` the parser reads `--as-of` (or `--asOf`) into.
 */
export function optionFlag(key: string): string {
  return `--${key.replace(/([a-z0-9])([A-Z])/g, "$1-$2").toLowerCase()}`;
}

// Choices longer than this move from the flag into its description, where they can wrap.
export const MAX_INLINE_CHOICES = 24;

export function optionChoices(option: PaneFunctionOptionDef): string[] {
  return option.values?.map(({ value }) => String(value)) ?? [];
}

export function optionValueAliasNote(option: PaneFunctionOptionDef): string | undefined {
  if (!option.showValueAliases) return undefined;
  const aliases = option.values?.flatMap(({ value, aliases }) => aliases?.length ? [`${value} (${aliases.join(", ")})`] : []);
  return aliases?.length ? `Aliases: ${aliases.join("; ")}.` : undefined;
}

/** `--commodity <oil|gas>`: an option as the catalog and errors write it, its choices inline when they are short. */
export function optionFlags(option: PaneFunctionOptionDef): string {
  const choices = optionChoices(option).join("|");
  const value = choices && choices.length <= MAX_INLINE_CHOICES ? choices : option.values?.length ? "value" : option.placeholder ?? option.type;
  return `${optionFlag(option.key)} <${value}>`;
}

/** The option values a typed word is, by value or alias: `gas` is JODI's `--commodity gas`. */
function optionValueOf(options: readonly PaneFunctionOptionDef[], typed: string): string | null {
  for (const option of options) {
    const value = matchOptionChoice(option.values ?? [], typed);
    if (value) return `${optionFlag(option.key)} ${value.value}`;
  }
  return null;
}

/** Options that name an underlying listing, which a ticker typed after the function is meant for. */
const LISTING_OPTION_KEYS = new Set(["symbol", "ticker", "underlying"]);

/** `--symbol NEM` for a word that reads as a ticker (NEM, BHP:ASX, 7203.T), when the function takes one as an option. */
function listingOptionOf(options: readonly PaneFunctionOptionDef[], typed: string): string | null {
  const word = typed.trim();
  if (!/^[A-Za-z0-9^][A-Za-z0-9.:=^&-]{0,23}$/.test(word) || !/[A-Za-z]/.test(word)) return null;
  const option = options.find(({ key, type }) => type === "string" && LISTING_OPTION_KEYS.has(optionToken(key)));
  return option ? `${optionFlag(option.key)} ${word}` : null;
}

/** An option in use, as typed after the function: its own example, else a choice that is not the default. */
function optionExample(option: PaneFunctionOptionDef): string {
  if (option.example) return option.example;
  if (option.type === "boolean") return optionFlag(option.key);
  const choice = option.values?.find(({ value }) => value !== option.defaultValue);
  if (choice) return `${optionFlag(option.key)} ${choice.value}`;
  return `${optionFlag(option.key)} <${option.placeholder ?? option.type}>`;
}

/** Options a no-argument error lists before it points at the catalog for the rest. */
const LISTED_OPTIONS = 6;

/**
 * What a function that takes no argument answers one with: its options and a
 * command to run. A word that is one of an option's values runs as that option
 * (`fn JODI gas` is `fn JODI --commodity gas`), and a ticker runs as the option that takes one
 * (`fn OVME NEM` is `fn OVME --symbol NEM`); anything else gets an option's example.
 */
export function noArgumentMessage(
  options: readonly PaneFunctionOptionDef[],
  code: string,
  typed: string,
  command: "fn" | "shot" = "fn",
): string {
  const head = `${code} does not accept an argument.`;
  if (options.length === 0) return `${head} Run: gloom ${command} ${code}`;
  const asOption = optionValueOf(options, typed) ?? listingOptionOf(options, typed);
  const listed = options.slice(0, LISTED_OPTIONS).map(optionFlags).join(", ");
  const more = options.length > LISTED_OPTIONS ? ` and ${options.length - LISTED_OPTIONS} more (gloom catalog ${code})` : "";
  const run = asOption ? `Run: gloom ${command} ${code} ${asOption}` : `Example: gloom ${command} ${code} ${optionExample(options[0]!)}`;
  return `${head} Options: ${listed}${more}. ${run}`;
}

function headlessTickerCardinality(argument: HeadlessPaneArgumentDef): PaneFunctionTickerCardinality {
  switch (argument.kind) {
    case "ticker":
      return "one";
    case "tickers":
    case "symbol-list":
      return argument.maximum === 2 && (argument.minimum ?? 1) === 1
        ? "one-or-two"
        : (argument.minimum ?? 1) >= 2 ? "two-or-more" : "one-or-more";
    case "none":
    case "free-text":
      return "none";
    default: {
      const _exhaustive: never = argument.kind;
      return _exhaustive;
    }
  }
}

export function getHeadlessPaneDefinition(
  template: PaneTemplateDef | undefined,
  pane: PaneDef,
): HeadlessPaneDefinition | undefined {
  return template?.headless ?? pane.headless;
}

/** What a function takes after its code: its kind and the name the catalog gives it. */
export interface PaneFunctionArgument {
  kind?: string;
  placeholder?: string;
}

/**
 * The argument a function takes, as the catalog writes it and `fn` checks it:
 * the `headless` model's, else the template shortcut's, else the one a
 * rendered view declares (`reportArgument`).
 */
export function paneFunctionArgument(template: PaneTemplateDef | undefined, pane: PaneDef): PaneFunctionArgument {
  const headless = getHeadlessPaneDefinition(template, pane);
  return {
    kind: headless?.argument.kind ?? template?.shortcut?.argKind ?? pane.reportArgument?.kind,
    placeholder: headless?.argument.placeholder ?? template?.shortcut?.argPlaceholder ?? pane.reportArgument?.placeholder,
  };
}

/** A function the catalog lists with no argument, which refuses one as CBR does. */
export function takesNoArgument({ kind, placeholder }: PaneFunctionArgument): boolean {
  return !placeholder && (!kind || kind === "none");
}

/** `gloom catalog tsa`, the query quoted when it has spaces. */
function catalogCommand(rawArg: string): string {
  const arg = rawArg.trim();
  return ["gloom catalog", arg && /\s/.test(arg) ? JSON.stringify(arg) : arg].filter(Boolean).join(" ");
}

/** `gloom shot CAT santander`, the argument quoted when it has spaces. */
function shotCommand(token: string, rawArg: string): string {
  const arg = rawArg.trim();
  return ["gloom shot", token, arg && /\s/.test(arg) ? JSON.stringify(arg) : arg].filter(Boolean).join(" ");
}

/**
 * What a function with no report says instead, and the command that does what
 * it can from the terminal: the catalog's search for CAT, the command guide
 * for HELP, a picture for a pane `shot` draws. `fn CAT` says it, and so does a
 * bare `cat`, which points there rather than at a `gloom fn CAT` that has
 * nothing to run. Null for a function with a report.
 */
export function noReportPointer(
  paneId: string,
  capability: Pick<PaneFunctionCapability, "reportReadiness" | "screenshotReadiness">,
  token: string,
  rawArg: string,
): { message: string; command: string | null } | null {
  if (capability.reportReadiness !== "unsupported") return null;
  // HELP is what a newcomer tries first: send them to the command guide and the function list.
  if (paneId === "help") {
    return { message: "HELP is an in-app pane, so it has no report. For the commands run `gloom help`; for the functions run `gloom catalog`.", command: "gloom help" };
  }
  // The data catalog's search is `gloom catalog`'s, which lists the functions and series a word finds and what it cannot.
  if (paneId === "data-catalog") {
    const command = catalogCommand(rawArg);
    return { message: `${token} is the in-app data catalog, so it has no report. Search it from the terminal with \`${command}\`.`, command };
  }
  // A pane `shot` can draw is still one command away.
  if (capability.screenshotReadiness !== "unsupported") {
    const command = shotCommand(token, rawArg);
    return { message: `${token} is an interactive pane with no data report; run \`${command}\` to see it.`, command };
  }
  return { message: `${token} is an interactive pane and does not expose a data report.`, command: null };
}

export function getPaneFunctionCapability(
  template: PaneTemplateDef | undefined,
  pane: PaneDef,
): PaneFunctionCapability {
  const fallback = fallbackCapability(template, pane);
  const headless = getHeadlessPaneDefinition(template, pane);
  if (!headless) return fallback;
  return {
    ...fallback,
    aliases: template?.keywords ?? [],
    intents: template ? [template.description] : [],
    limitations: [],
    ...headless.discovery,
    botSafe: true,
    tickerCardinality: headlessTickerCardinality(headless.argument),
    outputKind: headless.shape,
    reportReadiness: "ready",
    options: [...headless.options],
  };
}

/** The option a key names, by its own name or an alias, in any spelling (`min-pct`, `minPct`). */
export function findCapabilityOption(
  capability: PaneFunctionCapability,
  rawKey: string,
): PaneFunctionOptionDef | undefined {
  const token = optionToken(rawKey);
  return capability.options.find((option) => (
    optionToken(option.key) === token
    || option.aliases?.some((alias) => optionToken(alias) === token)
  ));
}

/** Whether the function has an option of its own under this name or an alias. */
export function capabilityHasOption(capability: PaneFunctionCapability, key: string): boolean {
  return findCapabilityOption(capability, key) !== undefined;
}

function normalizeEnumValue(option: PaneFunctionOptionDef, rawValue: string, argument: string | null): string {
  const match = matchOptionChoice(option.values ?? [], rawValue);
  if (match) return match.value;
  const hint = option.invalidValueHint?.(rawValue, argument);
  throw new Error(
    [`Invalid ${optionFlag(option.key)} value "${rawValue}".`, hint, `Use one of: ${optionChoiceNames(option.values ?? [])}.`,
      optionValueAliasNote(option)].filter(Boolean).join(" "),
  );
}

function normalizeOptionValue(
  option: PaneFunctionOptionDef,
  rawValue: string | true,
  argument: string | null = null,
): string | number | boolean {
  if (option.type === "boolean") {
    if (rawValue === true) return true;
    if (/^true$/i.test(rawValue)) return true;
    if (/^false$/i.test(rawValue)) return false;
    throw new Error(`Invalid ${optionFlag(option.key)} value "${rawValue}". Use true or false.`);
  }
  if (rawValue === true) throw new Error(`${optionFlag(option.key)} requires a value.`);
  if (option.normalize) return option.normalize(rawValue);
  if (option.type === "enum") return normalizeEnumValue(option, rawValue, argument);
  if (option.type === "integer") {
    const value = Number(rawValue);
    if (!Number.isInteger(value)) throw new Error(`${optionFlag(option.key)} must be an integer.`);
    if (option.minimum != null && value < option.minimum) {
      throw new Error(`${optionFlag(option.key)} must be at least ${option.minimum}.`);
    }
    if (option.maximum != null && value > option.maximum) {
      throw new Error(`${optionFlag(option.key)} must be at most ${option.maximum}.`);
    }
    return value;
  }
  return rawValue;
}

/** A function's argument and options as they were typed (`^HSI,^TNX --range 1Y`), for a pointer to name the command. */
function typedFunctionArgs(argument: string | null | undefined, options: Record<string, string | true>): string[] {
  return [
    ...argument?.trim() ? [argument.trim()] : [],
    ...Object.entries(options).flatMap(([key, value]) => value === true ? [optionFlag(key)] : [optionFlag(key), value]),
  ];
}

/**
 * Why a function refuses a flag: the option it is closest to, when one is a
 * slip away (`--expirtion` for `--expiration`), then the options it takes,
 * and for a function drawn from its pane (`paneState`) how to set the state
 * that pane keeps.
 */
function unsupportedOptionMessage(capability: PaneFunctionCapability, rawKey: string, code: string, hint: string | null, paneState = false): string {
  const flag = optionFlag(rawKey);
  const supported = capability.options.map(({ key }) => optionFlag(key));
  // An alias is a name the option answers to, so a slip from it names the option.
  const named = new Map(capability.options.flatMap((option) => [option.key, ...option.aliases ?? []]
    .map((name) => [optionFlag(name), optionFlag(option.key)] as const)));
  const near = suggestCliOption(flag, named.keys());
  return [
    `${code} does not support ${flag}.`,
    near ? `Did you mean ${named.get(near)}?` : null,
    supported.length ? `Supported options: ${supported.join(", ")}.` : "It has no options.",
    paneState ? "Pane state can be set with --state.<key> value." : null,
    hint,
  ].filter(Boolean).join(" ");
}

export function normalizeCapabilityOptions(
  capability: PaneFunctionCapability,
  options: Record<string, string | true>,
  /**
   * `code` is what the user types for the function (`CDX`), which an error names; the capability id stands in when
   * there is none. `argument` is what the function was given (`RMS.AX`), which an option's pointer names.
   */
  settings: {
    strict?: boolean;
    code?: string;
    argument?: string | null;
    /**
     * `fn`: a rendered view takes its declared options, its own settings and
     * raw pane state, and refuses any other flag as a report refuses one,
     * instead of setting a pane setting nothing reads.
     */
    strictRendered?: boolean;
  } = {},
): NormalizedPaneFunctionOptions {
  if (!capability.botSafe && !capability.strictOptions && !settings.strictRendered) {
    // A rendered view takes any pane setting; the options it declares are checked.
    return Object.fromEntries(Object.entries(options).map(([key, value]) => {
      const option = findCapabilityOption(capability, key);
      return option ? [option.key, normalizeOptionValue(option, value, settings.argument)] : [key, value];
    }));
  }
  const rendered = !capability.botSafe && !capability.strictOptions;

  const normalized: Record<string, string | number | boolean> = {};
  // A rendered view's options have no defaults to report: its pane opens on its own.
  for (const option of rendered ? [] : capability.options) {
    if (option.defaultValue !== undefined) normalized[option.key] = option.defaultValue;
  }
  // Each option typed, by its key, as the user wrote it (`--window` for RETURN's --range).
  const typed = new Map<string, string>();
  for (const [rawKey, rawValue] of Object.entries(options)) {
    const option = findCapabilityOption(capability, rawKey);
    if (option) {
      // An alias typed beside the option's own name (`--expiry` and `--expiration`) is one option given twice.
      const earlier = typed.get(option.key);
      if (earlier !== undefined) {
        const own = optionToken(option.key);
        const alias = [earlier, rawKey].find((key) => optionToken(key) !== own);
        throw new Error([earlier, rawKey].every((key) => optionToken(key) !== own)
          ? `${optionFlag(earlier)} and ${optionFlag(rawKey)} are both ${optionFlag(option.key)}; give one of them.`
          : `${optionFlag(alias ?? rawKey)} is ${optionFlag(option.key)}; give one of them.`);
      }
      typed.set(option.key, rawKey);
    }
    if (!option) {
      const kept = rendered ? isRawPaneStateKey(rawKey) || capability.settingKeys?.includes(rawKey) === true : settings.strict === false;
      if (kept) {
        normalized[rawKey] = rawValue;
        continue;
      }
      throw new Error(unsupportedOptionMessage(capability, rawKey, settings.code ?? capability.id,
        spreadsheetOptionHint(optionFlag(rawKey), `fn ${settings.code ?? capability.id}`, typedFunctionArgs(settings.argument, options)), rendered));
    }
    normalized[option.key] = normalizeOptionValue(option, rawValue, settings.argument);
  }
  for (const [key, rawKey] of typed) {
    const replaced = findCapabilityOption(capability, key)?.replaces?.find((other) => typed.has(other));
    if (replaced) throw new Error(`${optionFlag(rawKey)} replaces ${optionFlag(typed.get(replaced)!)}; give one of them.`);
  }
  return normalized;
}

export function capabilityPaneSettings(
  capability: PaneFunctionCapability,
  options: NormalizedPaneFunctionOptions,
): Record<string, unknown> {
  const settings: Record<string, unknown> = {};
  for (const option of capability.options) {
    // An option read from pane state sets no setting, unless it also names one.
    if (option.pluginState && !option.settingKey) continue;
    const value = options[option.key];
    if (value !== undefined) settings[option.settingKey ?? option.key] = value;
  }
  return settings;
}

export function capabilityPluginState(
  capability: PaneFunctionCapability,
  options: NormalizedPaneFunctionOptions,
): Record<string, Record<string, unknown>> {
  const pluginState: Record<string, Record<string, unknown>> = {};
  for (const option of capability.options) {
    if (!option.pluginState) continue;
    const value = options[option.key];
    if (value === undefined) continue;
    const plugin = pluginState[option.pluginState.pluginId] ?? {};
    plugin[option.pluginState.key ?? option.key] = value;
    pluginState[option.pluginState.pluginId] = plugin;
  }
  return pluginState;
}
