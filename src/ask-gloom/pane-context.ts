import { resolveSharedTickerForPane } from "../core/state/app/instrument";
import { logFailure } from "../utils/log-failure";
import { isRecord } from "../utils/guards";
import type { ResolvedPane } from "../layout/pane-manager";
import type { PluginRegistry } from "../plugins/registry";
import { panePersonalData } from "../shares/personal-pane";
import { portablePaneInstance, portablePaneState, withoutMapHomeArea } from "../shares/portable-layout";
import { resolveTickerForPane, type AppState } from "../state/app/context";
import { isLocalOnlyInstance, isLocalOnlyPortfolio, localOnlyScope, type LocalOnlyScope } from "../sync/local-only";
import type { LayoutConfig } from "../types/config";
import type { PaneSharePrivateFields } from "../types/plugin";
import type { AskGloomPaneAttachment } from "./pane-request";

/** A handful of the pane's own settings is enough to say how it is set up. */
const MAX_ARGS = 8;
const MAX_ARG_KEY_LENGTH = 32;
const MAX_ARG_VALUE_LENGTH = 48;
/** Layout and view bookkeeping, not what the pane shows. */
const BOOKKEEPING_KEYS = [
  /scroll|width|height|offset|index|expanded|collapsed|focus|hover|sidebar|column|sort|order|version|draft/i,
  // The cursor's position, but not the symbol it is on.
  /^cursor(?!Symbol)/,
  // Timestamps such as `updatedAt`.
  /[a-z]At$/,
];

type ArgSource = Readonly<Record<string, unknown>> | undefined;

function isPrivate(fields: PaneSharePrivateFields | undefined, key: string): boolean {
  return fields === true || (Array.isArray(fields) && fields.includes(key));
}

function scalarArgs(source: ArgSource, privateFields: PaneSharePrivateFields | undefined): Array<[string, string]> {
  if (!source || privateFields === true) return [];
  return Object.entries(source).flatMap(([key, value]): Array<[string, string]> => {
    if (key.length > MAX_ARG_KEY_LENGTH || BOOKKEEPING_KEYS.some((pattern) => pattern.test(key)) || isPrivate(privateFields, key)) return [];
    if (typeof value === "number" && Number.isFinite(value)) return [[key, String(value)]];
    if (typeof value !== "string") return [];
    const trimmed = value.trim();
    return trimmed && trimmed.length <= MAX_ARG_VALUE_LENGTH ? [[key, trimmed]] : [];
  });
}

/**
 * The function code a pane is opened by: the one its title starts with when
 * that opens this pane (a chart opened with `GP` stays `GP`), else the first
 * template that opens it.
 */
export function functionCode(registry: Pick<PluginRegistry, "paneTemplates">, paneType: string, title: string): string | null {
  const prefixes = [...registry.paneTemplates.values()]
    .filter((template) => template.paneId === paneType && template.shortcut?.prefix)
    .map((template) => template.shortcut!.prefix.toUpperCase());
  const token = title.trim().split(/\s+/)[0]?.toUpperCase() ?? "";
  if (token && prefixes.includes(token)) return token;
  return prefixes[0] ?? null;
}

/**
 * A pane named by its function and what it shows, such as `DES AAPL`: its
 * title, led by its function code unless the title already starts with it.
 */
export function paneFunctionLabel(pane: { title: string; code: string | null; paneType: string }): string {
  const title = pane.title.trim() || pane.paneType;
  if (!pane.code) return title;
  return title.split(/\s+/)[0]?.toUpperCase() === pane.code ? title : `${pane.code} ${title}`;
}

export interface PaneAttachmentSource {
  registry: Pick<PluginRegistry, "paneTemplates" | "brokers" | "getPanePluginId" | "getBrokerPluginId">;
  pane: Pick<ResolvedPane, "instance" | "def">;
  state: AppState;
  /** The layout the pane is in, as the share path reads it for `personalData`. */
  layout: LayoutConfig;
  /** What the header calls it. */
  title: string;
  /** The tab each of its tab strips has open, outermost first. */
  activeTabs?: readonly string[];
  visibleText: string | null;
}

/**
 * What a pane's own rewrite for sharing makes of one part of it; null when it
 * throws, so that part is left out rather than sent as it is.
 */
function prepared<T>(prepare: () => T, failure: string): T | null {
  try {
    return prepare();
  } catch (error) {
    logFailure("ask-gloom.pane-context", failure)(error);
    return null;
  }
}

function referencesLocalOnlyBroker(value: unknown, scope: LocalOnlyScope): boolean {
  if (typeof value === "string") {
    return isLocalOnlyInstance({ id: value }, scope) || isLocalOnlyPortfolio({ id: value }, scope);
  }
  if (Array.isArray(value)) return value.some((entry) => referencesLocalOnlyBroker(entry, scope));
  return isRecord(value) && Object.values(value).some((entry) => referencesLocalOnlyBroker(entry, scope));
}

/**
 * What Ask Gloom is told about a pane: its function and arguments as the
 * user set them, and its text as drawn. Its arguments go the way a share of
 * the pane does: through its `prepare` and `prepareState`, then without the
 * fields named in `portableShare.private`. A rewrite that throws leaves out
 * the arguments it rewrites, and the rest of the pane still goes.
 */
export function buildAskGloomPaneAttachment({
  registry,
  pane,
  state,
  layout,
  title,
  activeTabs = [],
  visibleText,
}: PaneAttachmentSource): AskGloomPaneAttachment | null {
  const { instance } = pane;
  const scope = localOnlyScope(state.config);
  if (scope && (referencesLocalOnlyBroker(instance.params, scope) || referencesLocalOnlyBroker(instance.settings, scope))) return null;
  const symbol = resolveTickerForPane(state, instance.instanceId);
  const sharedSymbol = resolveSharedTickerForPane(state, instance.instanceId);
  const setup = prepared(
    () => portablePaneInstance(pane.def, instance, { tickers: state.tickers, config: state.config }),
    "Preparing the pane's setup for Ask Gloom failed",
  );
  const paneState = prepared(
    () => portablePaneState(pane.def, state.paneState[instance.instanceId]),
    "Preparing the pane's state for Ask Gloom failed",
  );
  const privateFields = pane.def.portableShare?.private;
  const args: Record<string, string> = {};
  const tabs = activeTabs.map((tab) => tab.trim()).filter(Boolean);
  if (tabs.length > 0) args.tab = tabs.join(" > ").slice(0, MAX_ARG_VALUE_LENGTH);
  for (const [key, value] of [
    ...scalarArgs(setup?.params, privateFields?.params),
    ...scalarArgs(setup?.settings, privateFields?.settings),
    ...scalarArgs(paneState ?? undefined, privateFields?.state),
  ]) {
    if (Object.keys(args).length >= MAX_ARGS) break;
    if (key in args || value === symbol || value === sharedSymbol) continue;
    args[key] = value;
  }
  const portableTitle = withoutMapHomeArea({ ...instance, title }, state.config).title ?? "";
  return {
    paneId: instance.instanceId,
    paneType: instance.paneId,
    title: portableTitle,
    code: functionCode(registry, instance.paneId, portableTitle),
    symbol: sharedSymbol,
    args,
    visibleText,
    personal: showsPersonalData({ registry, state, layout, pane }),
  };
}

/**
 * Whatever the pane shows as personal data, as sharing its picture reads it.
 * A pane that cannot be read for it counts as personal: its contents then wait for a yes.
 */
function showsPersonalData(source: Parameters<typeof panePersonalData>[0]): boolean {
  try {
    return panePersonalData(source) !== null;
  } catch (error) {
    logFailure("ask-gloom.pane-context", "Checking pane personal data failed")(error);
    return true;
  }
}
