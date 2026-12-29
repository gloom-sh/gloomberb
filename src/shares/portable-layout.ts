import type { PaneRuntimeState } from "../core/state/app/types";
import { foldPaneLayout } from "../data/config/store/fold-panes";
import { swapDefaultPortfolioAgeColumn } from "../data/config/store/portfolio-as-of-column";
import { publicTickerBindingSymbol, sharedTickerKey } from "../tickers/selection";
import { pinFollowingPane } from "../layout/pane-follow";
import {
  CURRENT_CONFIG_VERSION,
  type AppConfig,
  type DockLayoutNode,
  type LayoutConfig,
  type PaneBinding,
  type PaneInstanceConfig,
} from "../types/config";
import type {
  PaneDef,
  PaneSharePrivateFields,
} from "../types/plugin";
import type { TickerRecord } from "../types/ticker";
import { isRecord } from "../utils/guards";
import { buildDockStack, isDockStack } from "../layout/pane-manager/dock-stack";
import { getDockedInstanceIds } from "../layout/pane-manager/dock-tree";
import { withoutTransientPanes } from "../layout/pane-manager/transient";

const MAX_LAYOUT_BYTES = 128 * 1024;
// Pane runtime state doubles as a cache (news panes keep six figures of bytes of
// article backlog), so bulky fields drop out of the share rather than failing
// the whole publish.
const MAX_PANE_STATE_FIELD_BYTES = 16 * 1024;
const MAX_INSTANCES = 40;
const MAX_DOCK_DEPTH = 20;
const MAX_ID_LENGTH = 160;
const MAX_PANE_ID_LENGTH = 120;
const MAX_SYMBOL_LENGTH = 64;
const MAX_NAME_LENGTH = 80;
const MAX_TITLE_LENGTH = 200;
const MAX_AUTHOR_LENGTH = 100;
const MAX_COORDINATE = 100_000;
const MAX_JSON_DEPTH = 12;
const MAX_JSON_KEYS = 512;
const MAX_JSON_ARRAY_ITEMS = 5_000;
const MAX_JSON_STRING_LENGTH = 16_384;
const WIRE_ID = /^p[1-9][0-9]*$/;
const MARKETPLACE_ID = /^[a-f0-9]{32}$/i;

const PRIVATE_FIELD_NAMES = new Set([
  "account",
  "accountid",
  "accounts",
  "accesstoken",
  "accessurl",
  "alerts",
  "apikey",
  "apisecret",
  "attachments",
  "authorization",
  "bankroll",
  "brokeraccountid",
  "brokeraccounts",
  "brokerid",
  "brokerinstanceid",
  "channelid",
  "clientid",
  "collectionid",
  "collectionsorts",
  "cookie",
  "costbasis",
  "credential",
  "credentials",
  "currentvalue",
  "datadir",
  "directory",
  "draft",
  "email",
  "filepath",
  "holdings",
  "localpath",
  "messages",
  "oauth",
  "password",
  "portfolio",
  "portfolioanalytics",
  "portfolioid",
  "portfolios",
  "positions",
  "privatekey",
  "prompt",
  "publicemail",
  "queryid",
  "refreshtoken",
  "secret",
  "session",
  "sessiontoken",
  "setuptoken",
  "shares",
  "targetmessageid",
  "token",
  "transcript",
  "userid",
  "visiblecollectionids",
  "watchlist",
  "watchlists",
]);

type LayoutMarketplaceSchemaVersion = 1 | 2;
type JsonPrimitive = string | number | boolean | null;
type JsonValue = JsonPrimitive | JsonValue[] | { [key: string]: JsonValue };

export interface LayoutMarketplaceAuthor {
  username: string | null;
  displayName: string;
}

/** Internal normalized form. V1 responses are upgraded with an empty paneState map. */
export interface LayoutMarketplacePayload {
  schemaVersion: LayoutMarketplaceSchemaVersion;
  sourceConfigVersion: number;
  layout: LayoutConfig;
  paneState: Record<string, PaneRuntimeState>;
}

export interface LayoutMarketplaceEntry extends LayoutMarketplacePayload {
  id: string;
  name: string;
  author: LayoutMarketplaceAuthor;
  publishedAt: string;
}

function exactKeys(value: Record<string, unknown>, required: string[], optional: string[] = []): boolean {
  const allowed = new Set([...required, ...optional]);
  return required.every((key) => Object.prototype.hasOwnProperty.call(value, key))
    && Object.keys(value).every((key) => allowed.has(key));
}

function boundedString(value: unknown, max: number): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= max;
}

function boundedNumber(value: unknown, min: number, max: number): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= min && value <= max;
}

function encodedSize(value: unknown): number {
  try {
    return new TextEncoder().encode(JSON.stringify(value)).byteLength;
  } catch {
    // Intentional ignore: Unserializable layouts fail the payload size validator.
    return Number.POSITIVE_INFINITY;
  }
}

function normalizedKey(key: string): string {
  return key.replace(/[^a-z0-9]/gi, "").toLowerCase();
}

function isPrivateMarketplaceField(key: string): boolean {
  const normalized = normalizedKey(key);
  return PRIVATE_FIELD_NAMES.has(normalized)
    || normalized.endsWith("password")
    || normalized.endsWith("secret")
    || normalized.endsWith("token")
    || normalized.endsWith("credential")
    || normalized.endsWith("cookie");
}

const SCOPED_COLLECTION_FIELDS = new Set(["collectionid", "visiblecollectionids"]);

/** Collection references are private because a personal id says nothing to anyone else and a broker id must not travel. */
function isTeamScopedCollectionField(key: string, value: unknown): boolean {
  if (!SCOPED_COLLECTION_FIELDS.has(normalizedKey(key))) return false;
  const values = Array.isArray(value) ? value : [value];
  return values.length > 0 && values.every((entry) => typeof entry === "string" && /^team:[^:]+:[^:]+$/.test(entry));
}

function parseJson(value: unknown, depth = 0): JsonValue | undefined {
  if (value === null || typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
  if (typeof value === "string") return value.length <= MAX_JSON_STRING_LENGTH ? value : undefined;
  if (depth >= MAX_JSON_DEPTH) return undefined;
  if (Array.isArray(value)) {
    if (value.length > MAX_JSON_ARRAY_ITEMS) return undefined;
    const parsed = value.map((entry) => parseJson(entry, depth + 1));
    return parsed.some((entry) => entry === undefined) ? undefined : parsed as JsonValue[];
  }
  if (!isRecord(value)) return undefined;
  const entries = Object.entries(value);
  if (entries.length > MAX_JSON_KEYS) return undefined;
  const parsed: Record<string, JsonValue> = {};
  for (const [key, entry] of entries) {
    if (isPrivateMarketplaceField(key) && !isTeamScopedCollectionField(key, entry)) return undefined;
    const next = parseJson(entry, depth + 1);
    if (next === undefined) return undefined;
    parsed[key] = next;
  }
  return parsed;
}

function sanitizeJson(value: unknown, depth = 0): JsonValue | undefined {
  if (value === null || typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
  if (typeof value === "string") return value.length <= MAX_JSON_STRING_LENGTH ? value : undefined;
  if (depth >= MAX_JSON_DEPTH) return undefined;
  if (Array.isArray(value)) {
    if (value.length > MAX_JSON_ARRAY_ITEMS) return undefined;
    const sanitized = value.map((entry) => sanitizeJson(entry, depth + 1));
    return sanitized.some((entry) => entry === undefined) ? undefined : sanitized as JsonValue[];
  }
  if (!isRecord(value)) return undefined;
  const entries = Object.entries(value);
  if (entries.length > MAX_JSON_KEYS) return undefined;
  const sanitized: Record<string, JsonValue> = {};
  for (const [key, entry] of entries) {
    if (isPrivateMarketplaceField(key) && !isTeamScopedCollectionField(key, entry)) continue;
    const next = sanitizeJson(entry, depth + 1);
    if (next !== undefined) sanitized[key] = next;
  }
  return sanitized;
}

function parseRecord(value: unknown): Record<string, JsonValue> | null {
  if (!isRecord(value)) return null;
  const parsed = parseJson(value);
  return parsed && !Array.isArray(parsed) && typeof parsed === "object"
    ? parsed as Record<string, JsonValue>
    : null;
}

function sanitizeRecord(
  value: Record<string, unknown> | undefined,
  privateFields: PaneSharePrivateFields | undefined,
): Record<string, JsonValue> | undefined {
  if (!value || privateFields === true) return undefined;
  const excluded = new Set(privateFields ?? []);
  const sanitized: Record<string, JsonValue> = {};
  for (const [key, entry] of Object.entries(value)) {
    if ((excluded.has(key) || isPrivateMarketplaceField(key)) && !isTeamScopedCollectionField(key, entry)) continue;
    const next = sanitizeJson(entry);
    if (next !== undefined) sanitized[key] = next;
  }
  return Object.keys(sanitized).length > 0 ? sanitized : undefined;
}

function parseBinding(value: unknown): PaneBinding | null {
  if (!isRecord(value) || !boundedString(value.kind, 16)) return null;
  if (value.kind === "none" && exactKeys(value, ["kind"])) return { kind: "none" };
  if (value.kind === "fixed" && exactKeys(value, ["kind", "symbol"]) && boundedString(value.symbol, MAX_SYMBOL_LENGTH)) {
    const symbol = value.symbol.trim().toUpperCase();
    return symbol ? { kind: "fixed", symbol } : null;
  }
  if (
    value.kind === "follow"
    && exactKeys(value, ["kind", "sourceInstanceId"])
    && boundedString(value.sourceInstanceId, MAX_ID_LENGTH)
  ) {
    return { kind: "follow", sourceInstanceId: value.sourceInstanceId };
  }
  return null;
}

function parseDockNode(
  value: unknown,
  schemaVersion: LayoutMarketplaceSchemaVersion,
  depth = 0,
): DockLayoutNode | null | undefined {
  if (value === null) return null;
  if (depth > MAX_DOCK_DEPTH || !isRecord(value) || !boundedString(value.kind, 16)) return undefined;
  if (
    value.kind === "pane"
    && exactKeys(value, ["kind", "instanceId"])
    && boundedString(value.instanceId, MAX_ID_LENGTH)
    && (schemaVersion === 1 || WIRE_ID.test(value.instanceId))
  ) {
    return { kind: "pane", instanceId: value.instanceId };
  }
  if (
    value.kind === "split"
    && exactKeys(value, ["kind", "axis", "ratio", "first", "second"])
    && (value.axis === "horizontal" || value.axis === "vertical")
    && boundedNumber(value.ratio, 0, 1)
  ) {
    const first = parseDockNode(value.first, schemaVersion, depth + 1);
    const second = parseDockNode(value.second, schemaVersion, depth + 1);
    if (!first || !second) return undefined;
    return {
      kind: "split",
      axis: value.axis,
      ratio: value.ratio,
      first,
      second,
    };
  }
  return undefined;
}

function collectDockedIds(node: DockLayoutNode | null, ids: string[]): boolean {
  if (!node) return true;
  if (node.kind === "pane") {
    if (ids.includes(node.instanceId)) return false;
    ids.push(node.instanceId);
    return true;
  }
  return collectDockedIds(node.first, ids) && collectDockedIds(node.second, ids);
}

function hasFollowCycle(instances: LayoutConfig["instances"]): boolean {
  const follows = new Map(instances.flatMap((instance) => (
    instance.binding?.kind === "follow"
      ? [[instance.instanceId, instance.binding.sourceInstanceId] as const]
      : []
  )));
  for (const start of follows.keys()) {
    const visited = new Set<string>();
    let current: string | undefined = start;
    while (current && follows.has(current)) {
      if (visited.has(current)) return true;
      visited.add(current);
      current = follows.get(current);
    }
  }
  return false;
}

function parseLayout(value: unknown, schemaVersion: LayoutMarketplaceSchemaVersion): LayoutConfig | null {
  if (!isRecord(value) || !exactKeys(value, ["dockRoot", "instances", "floating", "detached"])) return null;
  if (!Array.isArray(value.instances) || value.instances.length === 0 || value.instances.length > MAX_INSTANCES) return null;
  if (!Array.isArray(value.floating) || !Array.isArray(value.detached)) return null;

  const dockRoot = parseDockNode(value.dockRoot, schemaVersion);
  if (dockRoot === undefined) return null;

  const instanceIds = new Set<string>();
  const instances: LayoutConfig["instances"] = [];
  for (const raw of value.instances) {
    const optional = schemaVersion === 1
      ? ["binding"]
      : ["title", "binding", "params", "settings"];
    if (
      !isRecord(raw)
      || !exactKeys(raw, ["instanceId", "paneId"], optional)
      || !boundedString(raw.instanceId, MAX_ID_LENGTH)
      || (schemaVersion === 2 && !WIRE_ID.test(raw.instanceId))
      || !boundedString(raw.paneId, MAX_PANE_ID_LENGTH)
      || instanceIds.has(raw.instanceId)
    ) return null;
    const binding = raw.binding === undefined ? undefined : parseBinding(raw.binding);
    if (raw.binding !== undefined && !binding) return null;
    const title = raw.title === undefined ? undefined : raw.title;
    if (title !== undefined && (!boundedString(title, MAX_TITLE_LENGTH) || title !== title.trim())) return null;
    const params = raw.params === undefined ? undefined : parseRecord(raw.params);
    if (raw.params !== undefined && (!params || Object.values(params).some((entry) => typeof entry !== "string"))) return null;
    const settings = raw.settings === undefined ? undefined : parseRecord(raw.settings);
    if (raw.settings !== undefined && !settings) return null;
    instanceIds.add(raw.instanceId);
    instances.push({
      instanceId: raw.instanceId,
      paneId: raw.paneId,
      ...(typeof title === "string" ? { title } : {}),
      ...(binding ? { binding } : {}),
      ...(params ? { params: params as Record<string, string> } : {}),
      ...(settings ? { settings } : {}),
    });
  }

  const parsePlacement = (
    raw: unknown,
    detached: boolean,
  ): LayoutConfig["floating"][number] | LayoutConfig["detached"][number] | null => {
    if (!isRecord(raw)) return null;
    const optional = detached ? [] : ["zIndex"];
    if (!exactKeys(raw, ["instanceId", "x", "y", "width", "height"], optional)) return null;
    if (
      !boundedString(raw.instanceId, MAX_ID_LENGTH)
      || (schemaVersion === 2 && !WIRE_ID.test(raw.instanceId))
      || !boundedNumber(raw.x, 0, MAX_COORDINATE)
      || !boundedNumber(raw.y, 0, MAX_COORDINATE)
      || !boundedNumber(raw.width, 1, MAX_COORDINATE)
      || !boundedNumber(raw.height, 1, MAX_COORDINATE)
    ) return null;
    if (!detached && raw.zIndex !== undefined && !boundedNumber(raw.zIndex, -MAX_COORDINATE, MAX_COORDINATE)) return null;
    return {
      instanceId: raw.instanceId,
      x: Math.round(raw.x),
      y: Math.round(raw.y),
      width: Math.round(raw.width),
      height: Math.round(raw.height),
      ...(!detached && typeof raw.zIndex === "number" ? { zIndex: Math.round(raw.zIndex) } : {}),
    };
  };

  const floating: LayoutConfig["floating"] = [];
  for (const raw of value.floating) {
    const placement = parsePlacement(raw, false);
    if (!placement) return null;
    floating.push(placement);
  }
  const detached: LayoutConfig["detached"] = [];
  for (const raw of value.detached) {
    const placement = parsePlacement(raw, true);
    if (!placement) return null;
    detached.push(placement);
  }

  const dockedIds: string[] = [];
  if (!collectDockedIds(dockRoot, dockedIds)) return null;
  const placedIds = [...dockedIds, ...floating.map((entry) => entry.instanceId), ...detached.map((entry) => entry.instanceId)];
  if (new Set(placedIds).size !== placedIds.length) return null;
  if (placedIds.some((id) => !instanceIds.has(id)) || placedIds.length !== instanceIds.size) return null;
  for (const instance of instances) {
    if (instance.binding?.kind === "follow" && !instanceIds.has(instance.binding.sourceInstanceId)) return null;
  }
  if (hasFollowCycle(instances)) return null;

  return { dockRoot, instances, floating, detached };
}

function parsePaneState(
  value: unknown,
  instanceIds: Set<string>,
): Record<string, PaneRuntimeState> | null {
  if (!isRecord(value) || Object.keys(value).some((id) => !instanceIds.has(id))) return null;
  const parsed: Record<string, PaneRuntimeState> = {};
  for (const [id, state] of Object.entries(value)) {
    const next = parseRecord(state);
    if (!next) return null;
    parsed[id] = next as PaneRuntimeState;
  }
  return parsed;
}

export function parseMarketplaceLayoutPayload(value: unknown): LayoutMarketplacePayload | null {
  if (!isRecord(value) || (value.schemaVersion !== 1 && value.schemaVersion !== 2)) return null;
  const schemaVersion = value.schemaVersion;
  const required = schemaVersion === 2
    ? ["schemaVersion", "sourceConfigVersion", "layout", "paneState"]
    : ["schemaVersion", "sourceConfigVersion", "layout"];
  if (
    !exactKeys(value, required)
    || !Number.isSafeInteger(value.sourceConfigVersion)
    || (value.sourceConfigVersion as number) < 1
    || encodedSize(value) > MAX_LAYOUT_BYTES
  ) return null;
  const layout = parseLayout(value.layout, schemaVersion);
  if (!layout) return null;
  const paneState = schemaVersion === 2
    ? parsePaneState(value.paneState, new Set(layout.instances.map((instance) => instance.instanceId)))
    : {};
  return paneState
    ? {
        schemaVersion,
        sourceConfigVersion: value.sourceConfigVersion as number,
        layout,
        paneState,
      }
    : null;
}

function mapDockNode(node: DockLayoutNode | null, ids: ReadonlyMap<string, string>): DockLayoutNode | null {
  if (!node) return null;
  if (node.kind === "pane") return { kind: "pane", instanceId: ids.get(node.instanceId) ?? node.instanceId };
  return {
    ...node,
    first: mapDockNode(node.first, ids)!,
    second: mapDockNode(node.second, ids)!,
  };
}

/**
 * A stack of tabs travels as its panes side by side, the form every app and the gallery accept, with
 * its tabs in the state of its first pane under this key: an app that knows stacks puts them back together, and an older one shows them side by side and ignores the key.
 */
export const SHARED_STACK_STATE_KEY = "dockStack";

interface SharedStack {
  /** The stack's panes in tab order. */
  tabs: string[];
  /** The one it shows. */
  shown: string;
}

/** Panes side by side, as even as a split tree goes, as shallow as it goes too: a long stack stays within the depth a share allows. */
function sideBySide(ids: readonly string[]): DockLayoutNode {
  if (ids.length === 1) return { kind: "pane", instanceId: ids[0]! };
  const half = Math.ceil(ids.length / 2);
  return {
    kind: "split",
    axis: "horizontal",
    ratio: half / ids.length,
    first: sideBySide(ids.slice(0, half)),
    second: sideBySide(ids.slice(half)),
  };
}

/** `node` with every stack laid out side by side, the stacks it had added to `stacks`. */
function withStacksSideBySide(node: DockLayoutNode | null, stacks: SharedStack[]): DockLayoutNode | null {
  if (!node || node.kind === "pane") return node;
  if (isDockStack(node)) {
    const tabs = getDockedInstanceIds(node);
    stacks.push({ tabs, shown: tabs.includes(node.tabs.active) ? node.tabs.active : tabs[0]! });
    return sideBySide(tabs);
  }
  return {
    kind: "split",
    axis: node.axis,
    ratio: node.ratio,
    first: withStacksSideBySide(node.first, stacks)!,
    second: withStacksSideBySide(node.second, stacks)!,
  };
}

function parseSharedStack(value: unknown): SharedStack | null {
  if (!isRecord(value) || !Array.isArray(value.tabs) || typeof value.shown !== "string") return null;
  const tabs = value.tabs.filter((id): id is string => typeof id === "string");
  return tabs.length === value.tabs.length ? { tabs, shown: value.shown } : null;
}

/**
 * `node` with the panes of `stack` stacked again, where they still fill one
 * part of the tree on their own; as it is otherwise.
 */
function restack(node: DockLayoutNode | null, stack: SharedStack): DockLayoutNode | null {
  const want = new Set(stack.tabs);
  let done = false;
  const visit = (current: DockLayoutNode): { node: DockLayoutNode; ids: string[] } => {
    if (current.kind === "pane") return { node: current, ids: [current.instanceId] };
    const first = visit(current.first);
    const second = visit(current.second);
    const ids = [...first.ids, ...second.ids];
    if (!done && ids.length === want.size && ids.every((id) => want.has(id))) {
      done = true;
      return { node: buildDockStack(stack.tabs, stack.shown)!, ids };
    }
    return {
      node: first.node === current.first && second.node === current.second ? current : { ...current, first: first.node, second: second.node },
      ids,
    };
  };
  return node && want.size > 1 ? visit(node).node : node;
}

function mapBinding(binding: PaneBinding | undefined, ids: ReadonlyMap<string, string>): PaneBinding | undefined {
  return binding?.kind === "follow"
    ? { kind: "follow", sourceInstanceId: ids.get(binding.sourceInstanceId) ?? binding.sourceInstanceId }
    : binding ? structuredClone(binding) : undefined;
}

/**
 * A fixed binding carries the sender's broker contract and listing, neither of which the wire format accepts: its key
 * names the listing they do. Without the saved rows the key goes as it is, as it did in layouts already published.
 */
function publishableBinding(binding: PaneBinding | undefined, ids: ReadonlyMap<string, string>, tickers?: ReadonlyMap<string, TickerRecord>): PaneBinding | undefined {
  if (binding?.kind !== "fixed") return mapBinding(binding, ids);
  const key = binding.symbol.trim().toUpperCase();
  const symbol = publicTickerBindingSymbol(binding, tickers) ?? (tickers ? sharedTickerKey(key, tickers, binding) : key);
  return symbol ? { kind: "fixed", symbol } : { kind: "none" };
}

/** The pane with each key of its ticker list named for the receiver (`sharedTickerKey`), as `updateTickerListPane` keeps one. */
function withSharedTickerKeys(pane: PaneInstanceConfig, tickers?: ReadonlyMap<string, TickerRecord>): PaneInstanceConfig {
  const { settings, binding } = pane;
  if (!settings || !tickers?.size) return pane;
  const { symbol, symbols, symbolsText } = settings;
  const shared = (key: string) => {
    const typed = key.trim().toUpperCase();
    const bound = binding?.kind === "fixed" && binding.symbol.trim().toUpperCase() === typed ? binding : undefined;
    const named = sharedTickerKey(typed, tickers, bound);
    return named === typed ? key : named;
  };
  return { ...pane, settings: {
    ...settings,
    // A venue beside it (`exchange`) already says which listing it is.
    ...(typeof symbol === "string" && !settings.exchange ? { symbol: shared(symbol) } : {}),
    ...(Array.isArray(symbols) ? { symbols: symbols.map((entry) => (typeof entry === "string" ? shared(entry) : entry)) } : {}),
    ...(typeof symbolsText === "string" ? { symbolsText: symbolsText.replace(/[^\s,;]+/g, shared) } : {}),
  } };
}

/**
 * A pane's state as it leaves the device, in a share and in what Ask Gloom is told about the pane:
 * rewritten by the pane's `prepareState` (ERN's Names drops one of the person's lists).
 */
export function portablePaneState(
  def: Pick<PaneDef, "portableShare"> | undefined,
  state: Readonly<Record<string, unknown>> | undefined,
): Readonly<Record<string, unknown>> | undefined {
  return state && def?.portableShare?.prepareState ? def.portableShare.prepareState(state) : state;
}

export interface PublishableLayoutContext {
  /** Local ticker records, so panes can pin listings the receiver cannot look up. */
  tickers?: ReadonlyMap<string, TickerRecord>;
  /** The moment the shared pane's layout tab has its crosshair pinned at. */
  pinnedTime?: number | null;
  config?: Pick<AppConfig, "pluginConfig">;
}

const NO_TICKERS: ReadonlyMap<string, TickerRecord> = new Map();

export function withoutMapHomeArea(
  pane: PaneInstanceConfig,
  config: PublishableLayoutContext["config"],
): PaneInstanceConfig {
  if (pane.paneId !== "world-venue-map") return pane;
  const homeArea = config?.pluginConfig["market-overview"]?.mapHomeArea;
  if (typeof homeArea !== "string" || !homeArea.trim()) return pane;

  const home = homeArea.trim().toLowerCase();
  const suffix = ` · ${home}`;
  const title = pane.title?.trim();
  const shortened = title?.toLowerCase().endsWith(suffix) ? title.slice(0, -suffix.length) : pane.title;
  const place = pane.settings?.place;
  if (typeof place !== "string" || place.trim().toLowerCase() !== home) {
    return shortened === pane.title ? pane : { ...pane, title: shortened };
  }
  const { place: _place, ...settings } = pane.settings!;
  return { ...pane, settings, ...(shortened === undefined ? {} : { title: shortened }) };
}

/**
 * A pane's setup as it leaves the device, in a share and in what Ask Gloom is told about the pane:
 * rewritten by the host and then by the pane's `prepare`, when available, with its tickers named for the reader.
 */
export function portablePaneInstance(
  def: Pick<PaneDef, "portableShare"> | undefined,
  instance: PaneInstanceConfig,
  context: PublishableLayoutContext = {},
): PaneInstanceConfig {
  const portable = withoutMapHomeArea(instance, context.config);
  return withSharedTickerKeys(def?.portableShare?.prepare?.(portable, {
    tickers: context.tickers ?? NO_TICKERS,
    ...(context.pinnedTime != null ? { pinnedTime: context.pinnedTime } : {}),
  }) ?? portable, context.tickers);
}

function publishableLayout(
  publicLayout: LayoutConfig,
  paneState: Record<string, PaneRuntimeState>,
  panes: ReadonlyMap<string, PaneDef>,
  context: PublishableLayoutContext = {},
  /** Its bindings already name their listings for the receiver. */
  named = false,
): LayoutMarketplacePayload {
  const ids = new Map(publicLayout.instances.map((instance, index) => [instance.instanceId, `p${index + 1}`]));
  const projectedState: Record<string, PaneRuntimeState> = {};
  const instances = publicLayout.instances.map((sourceInstance) => {
    const instanceId = ids.get(sourceInstance.instanceId)!;
    const def = panes.get(sourceInstance.paneId);
    // Every publish runs it, a gallery layout with no ticker records too, so
    // what a pane drops on the way out (a chart's held moment) never leaves.
    const instance = portablePaneInstance(def, sourceInstance, context);
    const privacy = def?.portableShare?.private;
    // A pane from a plugin this terminal lacks arrived already scrubbed by
    // whoever published it; keep its config through the generic filter so
    // publishing from here never drops a teammate's pane.
    const params = sanitizeRecord(instance.params, privacy?.params);
    const settings = sanitizeRecord(instance.settings, privacy?.settings);
    const state = sanitizeRecord(portablePaneState(def, paneState[sourceInstance.instanceId]), privacy?.state);
    if (state) projectedState[instanceId] = state as PaneRuntimeState;
    const title = !privacy?.title ? instance.title?.trim() : undefined;
    return {
      instanceId,
      paneId: instance.paneId,
      ...(title ? { title } : {}),
      ...(instance.binding ? { binding: publishableBinding(instance.binding, ids, named ? undefined : context.tickers) } : {}),
      ...(params ? { params: params as Record<string, string> } : {}),
      ...(settings ? { settings } : {}),
    };
  });
  const stacks: SharedStack[] = [];
  const dockRoot = mapDockNode(withStacksSideBySide(publicLayout.dockRoot, stacks), ids);
  for (const stack of stacks) {
    const tabs = stack.tabs.map((id) => ids.get(id) ?? id);
    projectedState[tabs[0]!] = {
      ...projectedState[tabs[0]!],
      [SHARED_STACK_STATE_KEY]: { tabs, shown: ids.get(stack.shown) ?? stack.shown },
    } as PaneRuntimeState;
  }
  const projected: LayoutConfig = {
    dockRoot,
    instances,
    floating: publicLayout.floating.map(({ instanceId, x, y, width, height, zIndex }) => ({
      instanceId: ids.get(instanceId) ?? instanceId,
      x,
      y,
      width,
      height,
      ...(zIndex === undefined ? {} : { zIndex }),
    })),
    detached: publicLayout.detached.map(({ instanceId, x, y, width, height }) => ({
      instanceId: ids.get(instanceId) ?? instanceId,
      x,
      y,
      width,
      height,
    })),
  };
  let publishableState = Object.fromEntries(
    Object.entries(projectedState).flatMap(([id, state]) => {
      const trimmed = withoutCacheFields(state);
      return Object.keys(trimmed).length > 0 ? [[id, trimmed] as const] : [];
    }),
  );
  let parsed = parsePublishablePayload(projected, publishableState);
  while (!parsed && Object.keys(publishableState).length > 0) {
    publishableState = withoutLargestState(publishableState);
    parsed = parsePublishablePayload(projected, publishableState);
  }
  if (!parsed) throw new Error("This layout cannot be published safely.");
  return parsed;
}

function parsePublishablePayload(
  layout: LayoutConfig,
  paneState: Record<string, PaneRuntimeState>,
): LayoutMarketplacePayload | null {
  return parseMarketplaceLayoutPayload({
    schemaVersion: 2,
    sourceConfigVersion: CURRENT_CONFIG_VERSION,
    layout,
    paneState,
  });
}

function withoutOversizedEntries(value: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(value).filter(([, entry]) => encodedSize(entry) <= MAX_PANE_STATE_FIELD_BYTES),
  );
}

/**
 * Plugin pane state nests every key of a plugin under one `pluginState` field,
 * so an article backlog cached there would otherwise take the pane's selection
 * and open item with it. Oversized keys drop individually instead.
 */
function withoutCacheFields(state: PaneRuntimeState): PaneRuntimeState {
  const trimmed = withoutOversizedEntries(state);
  const pluginState = state.pluginState;
  if (isRecord(pluginState) && !("pluginState" in trimmed)) {
    const plugins = Object.fromEntries(Object.entries(pluginState).flatMap(([pluginId, keys]) => {
      if (!isRecord(keys)) return [];
      const kept = withoutOversizedEntries(keys);
      return Object.keys(kept).length > 0 ? [[pluginId, kept] as const] : [];
    }));
    if (Object.keys(plugins).length > 0) trimmed.pluginState = plugins;
  }
  return trimmed as PaneRuntimeState;
}

function withoutLargestState(
  paneState: Record<string, PaneRuntimeState>,
): Record<string, PaneRuntimeState> {
  const largest = Object.entries(paneState)
    .reduce((worst, entry) => (encodedSize(entry[1]) > encodedSize(worst[1]) ? entry : worst));
  return Object.fromEntries(Object.entries(paneState).filter(([id]) => id !== largest[0]));
}

export function publishableMarketplaceLayout(
  layout: LayoutConfig,
  paneState: Record<string, PaneRuntimeState>,
  panes: ReadonlyMap<string, PaneDef>,
  context: PublishableLayoutContext = {},
): LayoutMarketplacePayload {
  return publishableLayout(withoutTransientPanes(layout), paneState, panes, context);
}

export function publishableMarketplacePane(
  pane: LayoutConfig["instances"][number],
  paneState: PaneRuntimeState,
  panes: ReadonlyMap<string, PaneDef>,
  resolvedTicker?: string | null,
  context: PublishableLayoutContext = {},
): LayoutMarketplacePayload {
  const def = panes.get(pane.paneId);
  if (!def) throw new Error("This pane is unavailable.");
  // A shared follower travels pinned on what it shows, retitled "OMON MSFT" if it was linked. `resolvedTicker` names
  // the listing its source shows (`resolveSharedTickerForPane`), which the row saved under that key need not be.
  const follows = pane.binding?.kind === "follow";
  const instance = follows ? pinFollowingPane(pane, resolvedTicker) : pane;
  const size = def.defaultFloatingSize ?? { width: 80, height: 24 };
  return publishableLayout({
    dockRoot: null,
    instances: [instance],
    floating: [{
      instanceId: pane.instanceId,
      x: 0,
      y: 0,
      width: size.width,
      height: size.height,
    }],
    detached: [],
  }, { [pane.instanceId]: paneState }, panes, context, follows);
}

export function materializeMarketplaceLayout(
  payload: Pick<LayoutMarketplacePayload, "layout" | "paneState">,
  createId: (paneId: string, index: number) => string = (paneId) => (
    `${paneId.slice(0, 80)}:shared-${crypto.randomUUID().replaceAll("-", "").slice(0, 20)}`
  ),
): { layout: LayoutConfig; paneState: Record<string, PaneRuntimeState> } {
  // A layout or pane shared before SIV and SOVR folded into SI and CDX still
  // names the old panes, and one shared before AS OF UTC still has a portfolio
  // pane on the old default columns. It opens the way a saved layout migrates.
  const folded = foldPaneLayout(swapDefaultPortfolioAgeColumn(payload.layout));
  const source = {
    layout: folded.layout,
    paneState: Object.fromEntries(Object.entries(payload.paneState).flatMap(([id, state]) => (
      folded.removed.has(id) ? [] : [[folded.idMap.get(id) ?? id, state]]
    ))),
  };
  const ids = new Map(source.layout.instances.map((instance, index) => [
    instance.instanceId,
    createId(instance.paneId, index),
  ]));
  if (new Set(ids.values()).size !== ids.size) throw new Error("Could not create unique pane ids for this layout.");
  // The stacks travel side by side, their tabs noted in their first pane's state.
  let dockRoot = mapDockNode(source.layout.dockRoot, ids);
  for (const [id, state] of Object.entries(source.paneState)) {
    const stack = parseSharedStack(state?.[SHARED_STACK_STATE_KEY]);
    if (!stack) continue;
    const tabs = stack.tabs.map((tab) => ids.get(folded.idMap.get(tab) ?? tab)).filter((tab): tab is string => !!tab);
    const shown = ids.get(folded.idMap.get(stack.shown) ?? stack.shown);
    if (tabs.length > 1 && tabs.length === new Set(tabs).size) dockRoot = restack(dockRoot, { tabs, shown: shown ?? tabs[0]! });
    const { [SHARED_STACK_STATE_KEY]: _stack, ...rest } = state;
    source.paneState[id] = rest as PaneRuntimeState;
  }
  const layout: LayoutConfig = {
    dockRoot,
    instances: source.layout.instances.map((instance) => ({
      ...structuredClone(instance),
      instanceId: ids.get(instance.instanceId)!,
      ...(instance.binding ? { binding: mapBinding(instance.binding, ids) } : {}),
    })),
    floating: source.layout.floating.map((entry) => ({
      ...entry,
      instanceId: ids.get(entry.instanceId) ?? entry.instanceId,
    })),
    detached: source.layout.detached.map((entry) => ({
      ...entry,
      instanceId: ids.get(entry.instanceId) ?? entry.instanceId,
    })),
  };
  const paneState = Object.fromEntries(Object.entries(source.paneState).flatMap(([id, state]) => {
    const materializedId = ids.get(id);
    return materializedId ? [[materializedId, structuredClone(state)]] : [];
  }));
  return { layout, paneState };
}

export function parseMarketplaceLayoutEntry(value: unknown): LayoutMarketplaceEntry | null {
  if (!isRecord(value) || (value.schemaVersion !== 1 && value.schemaVersion !== 2)) return null;
  const required = ["id", "name", "schemaVersion", "sourceConfigVersion", "layout", "author", "publishedAt"];
  const optional = value.schemaVersion === 2 ? ["paneState"] : [];
  if (
    !exactKeys(value, required, optional)
    || typeof value.id !== "string"
    || !MARKETPLACE_ID.test(value.id)
    || !boundedString(value.name, MAX_NAME_LENGTH)
    || !isRecord(value.author)
    || !exactKeys(value.author, ["username", "displayName"])
    || !(value.author.username === null || boundedString(value.author.username, MAX_AUTHOR_LENGTH))
    || !boundedString(value.author.displayName, MAX_AUTHOR_LENGTH)
    || !boundedString(value.publishedAt, 64)
    || Number.isNaN(Date.parse(value.publishedAt))
  ) return null;
  const payload = parseMarketplaceLayoutPayload({
    schemaVersion: value.schemaVersion,
    sourceConfigVersion: value.sourceConfigVersion,
    layout: value.layout,
    ...(value.schemaVersion === 2 ? { paneState: value.paneState } : {}),
  });
  if (!payload) return null;
  return {
    id: value.id,
    name: value.name,
    ...payload,
    author: {
      username: value.author.username as string | null,
      displayName: value.author.displayName,
    },
    publishedAt: value.publishedAt,
  };
}

export function parseMarketplaceLayoutList(value: unknown): LayoutMarketplaceEntry[] | null {
  if (!isRecord(value) || !exactKeys(value, ["items"]) || !Array.isArray(value.items) || value.items.length > 50) return null;
  const items = value.items.map(parseMarketplaceLayoutEntry);
  return items.every((item): item is LayoutMarketplaceEntry => item !== null) ? items : null;
}

export function isMarketplaceLayoutId(value: string): boolean {
  return MARKETPLACE_ID.test(value);
}
