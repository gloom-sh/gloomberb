import { fnv1aHex, stableStringify } from "../utils/hash";
import { createBlankLayout, type AppConfig, type SavedLayout } from "../types/config";
import { asOpened } from "./signed-out-workspace";
import { untouchedStarter } from "./starter-layouts";
import { matchLegacyTabs } from "../data/config/store/legacy-tabs";
import { isLayoutConfig } from "../data/config/layout";
import { createSavedLayoutId } from "../layout/pane-layout-move";
import { withoutTransientPanes } from "../layout/pane-manager/transient";
import { isRecord } from "../utils/guards";
import { sanitizeUnknown } from "./sanitize";

/** What a saved layout mirrors from the live session rather than from the workspace the user arranged. */
const SESSION_SAVED_LAYOUT_KEYS = ["paneState", "focusedPaneId", "activePanel"] as const;

/** Together these are the workspace: the tabs, the one showing, and its arrangement. */
const LAYOUT_SYNC_KEYS = ["layout", "layouts", "activeLayoutIndex"] as const;

export function collectLayoutPayload(config: Pick<AppConfig, typeof LAYOUT_SYNC_KEYS[number]>) {
  const clean = (layout: AppConfig["layout"]) => {
    if (!layout?.starterFingerprint) return layout;
    const { starterFingerprint: _, ...rest } = layout;
    return rest;
  };
  const layout = clean(withoutTransientPanes(config.layout));
  return sanitizeUnknown({
    layout,
    layouts: config.layouts.map((entry, index) => withoutSessionLayoutState(
      index === config.activeLayoutIndex ? { ...entry, layout }
        : entry?.layout?.starterFingerprint ? { ...entry, layout: clean(entry.layout) } : entry,
    )),
    activeLayoutIndex: config.activeLayoutIndex,
  }) as Record<string, unknown>;
}

function withoutSessionLayoutState(savedLayout: SavedLayout): SavedLayout {
  if (!isRecord(savedLayout)) return savedLayout;
  if (!SESSION_SAVED_LAYOUT_KEYS.some((key) => key in savedLayout)) return savedLayout;
  const { paneState: _paneState, focusedPaneId: _focusedPaneId, activePanel: _activePanel, ...rest } = savedLayout;
  return rest;
}

/** A dock tree with no stack's shown tab: like stacking order, it follows whichever pane was focused last. */
function withoutShownTabs(node: unknown): unknown {
  if (!isRecord(node) || node.kind !== "split") return node;
  const { tabs, ...rest } = node;
  return {
    ...rest,
    first: withoutShownTabs(node.first),
    second: withoutShownTabs(node.second),
    ...(tabs === undefined ? {} : { tabs: true }),
  };
}

/** A layout as the user arranged it. */
function arrangedLayout(layout: unknown): unknown {
  if (!isRecord(layout)) return layout;
  const windows = [
    ...(Array.isArray(layout.floating) ? layout.floating : []),
    ...(Array.isArray(layout.detached) ? layout.detached : []),
  ].map((entry) => {
    if (!isRecord(entry)) return entry;
    const { zIndex: _zIndex, ...rest } = entry;
    return rest;
  });
  const instanceId = (entry: unknown) => (isRecord(entry) ? String(entry.instanceId) : "");
  // These bytes cross devices. Locale collation (notably Czech "ch") varies.
  windows.sort((left, right) => {
    const a = instanceId(left), b = instanceId(right);
    return a < b ? -1 : a > b ? 1 : 0;
  });
  return { ...layout, dockRoot: withoutShownTabs(layout.dockRoot), floating: windows, detached: [] };
}

// Pulled and last synced payloads are compared on every sync and never change.
const layoutIntents = new WeakMap<object, string | null>();

/**
 * A key for the workspace a payload describes, equal for two copies that only differ in what reflects
 * one device, so a real edit can be told from them.
 */
export function layoutIntent(payload: unknown): string | null {
  if (!isRecord(payload) || !Array.isArray(payload.layouts)) return null;
  if (!LAYOUT_SYNC_KEYS.every((key) => key in payload)) return null;
  const cached = layoutIntents.get(payload);
  if (cached !== undefined) return cached;
  const intent = stableStringify(sanitizeUnknown({
    layout: arrangedLayout(payload.layout),
    layouts: payload.layouts.map((entry) => (
      isRecord(entry)
        ? { ...withoutSessionLayoutState(entry as unknown as SavedLayout), layout: arrangedLayout(entry.layout) }
        : entry
    )),
    activeLayoutIndex: payload.activeLayoutIndex,
  }));
  const key = `${fnv1aHex(intent)}:${intent.length}`;
  layoutIntents.set(payload, key);
  return key;
}

type Workspace = Pick<AppConfig, typeof LAYOUT_SYNC_KEYS[number]> & {
  layoutEditedAt?: number;
  /** Each date is bound to the corresponding saved id and arranged content. */
  layoutEditTimes?: unknown[];
  layoutDeletions?: TabVersion[];
};

interface TabVersion {
  firstIntent?: string;
  firstEditedAt?: number | null;
  deletionId?: string;
  editedAt?: number | null;
  id: string;
  intent: string;
}

function versions(value: unknown): TabVersion[] {
  return Array.isArray(value) ? value.filter(entry =>
    isRecord(entry) && typeof entry.id === "string" && typeof entry.intent === "string") : [];
}

function validDock(node: unknown): boolean {
  if (!isRecord(node)) return false;
  if (node.kind === "pane") return typeof node.instanceId === "string";
  return node.kind === "split" && validDock(node.first) && validDock(node.second);
}

function validLayout(value: unknown): boolean {
  const validEntry = (entry: unknown) => isRecord(entry) && typeof entry.instanceId === "string";
  return isLayoutConfig(value) && (value.dockRoot === null || validDock(value.dockRoot))
    && value.instances.every(entry => validEntry(entry) && typeof entry.paneId === "string")
    && value.floating.every(validEntry)
    && (value.detached === undefined || (Array.isArray(value.detached) && value.detached.every(validEntry)));
}

/** A broken row is not evidence that the tabs around it were deleted. */
function workspace(value: unknown): Workspace | null {
  if (!isRecord(value) || !Array.isArray(value.layouts) || !validLayout(value.layout)
    || typeof value.activeLayoutIndex !== "number" || !Number.isInteger(value.activeLayoutIndex)
    || !value.layouts[value.activeLayoutIndex]) return null;
  const ids = new Set<string>();
  for (const entry of value.layouts) {
    if (!isRecord(entry) || typeof entry.name !== "string" || !validLayout(entry.layout)) return null;
    if (entry.id !== undefined && typeof entry.id !== "string") return null;
    if (entry.id && ids.has(entry.id)) return null;
    if (entry.id) ids.add(entry.id);
  }
  const layouts = (value.layouts as SavedLayout[]).map(withoutSessionLayoutState);
  const activeLayoutIndex = value.activeLayoutIndex;
  return {
    layouts, activeLayoutIndex, layout: layouts[activeLayoutIndex]!.layout,
    ...(typeof value.layoutEditedAt === "number" && Number.isFinite(value.layoutEditedAt) && { layoutEditedAt: value.layoutEditedAt }),
    ...(Array.isArray(value.layoutDeletions) && { layoutDeletions: versions(value.layoutDeletions) }),
    ...(Array.isArray(value.layoutEditTimes) && { layoutEditTimes: value.layoutEditTimes }),
  };
}

function tabIntent(tab: SavedLayout): string {
  const value = stableStringify({ ...tab, layout: arrangedLayout(tab.layout) });
  return `${fnv1aHex(value)}:${value.length}`;
}

interface Stamp {
  /** A legacy workspace date must stay distinguishable when another client relays it. */
  workspaceTime?: boolean;
  repair?: boolean;
  intent: string;
  editedAt: number | null;
}

function validStamp(value: unknown): value is Stamp {
  return isRecord(value) && typeof value.intent === "string" && (value.editedAt === null || Number.isFinite(value.editedAt));
}

interface LayoutMemo extends Stamp {
  tabs?: Stamp[];
  /** Durable tabs whose upload may have succeeded without a response. */
  pending?: TabVersion[];
  /** Canonical copy before the device materialized windows and restored focus. */
  synced?: Workspace;
  /** Until a push succeeds, a retry must compare against the pull we already applied. */
  pulled?: Workspace;
}

function readMemo(value: unknown): LayoutMemo | null {
  if (!isRecord(value) || typeof value.intent !== "string") return null;
  return {
    intent: value.intent,
    editedAt: typeof value.editedAt === "number" && Number.isFinite(value.editedAt) ? value.editedAt : null,
    pending: value.pending ? versions(value.pending) : undefined,
    tabs: Array.isArray(value.tabs) ? value.tabs.filter(validStamp) : undefined,
    synced: workspace(value.synced) ?? undefined,
    pulled: workspace(value.pulled) ?? undefined,
  };
}

function stamps(copy: Workspace, previous: LayoutMemo | null, time: number | null): Stamp[] {
  const prior = new Map(previous?.tabs?.map(stamp => [stamp.intent, stamp]));
  return copy.layouts.map(tab => {
    const intent = tabIntent(tab);
    return prior.get(intent) ?? { intent, editedAt: time };
  });
}

/** An edit first seen on launch has no known date. Only a competing edit to that same tab can beat it. */
export function noteLayoutEdit(config: AppConfig, baseline: unknown, value: unknown, launch: boolean): LayoutMemo | null {
  const local = workspace(collectLayoutPayload(config));
  const intent = layoutIntent(local);
  const memo = readMemo(value);
  if (!local || !intent) return null;
  const saving = launch && isRecord(value) && isRecord(value.saving) ? value.saving : null;
  // Only a matching file proves the interrupted write reached disk. The
  // previous baseline remains authoritative if it did not.
  const recovered = saving?.intent === intent ? workspace(saving.pulled) : null;
  if (!recovered && (memo?.intent === intent || (!memo && layoutIntent(baseline) === intent))) return null;
  const editedAt = launch ? null : Date.now();
  const tabs = stamps(local, memo, editedAt);
  // Two browser pages can show different tabs forever. Don't make them
  // rewrite a shared memo on every poll just to record their selection.
  if (!recovered && memo?.tabs?.length === tabs.length && tabs.every((tab, i) => tab.intent === memo.tabs![i]!.intent)) return null;
  const pending = recovered ? [...fingerprints(local, memo?.pending, recovered), ...versions(saving?.deletions)] : memo?.pending;
  return { intent, editedAt, tabs, pulled: recovered ?? memo?.pulled, pending };
}

function tabStamp(copy: Workspace, index: number) {
  const stamp = copy.layoutEditTimes?.[index];
  return validStamp(stamp) && stamp.intent === tabIntent(copy.layouts[index]!) ? stamp : undefined;
}

function editedAt(copy: Workspace, index: number, pushedAt?: string): number | null {
  const stamp = tabStamp(copy, index);
  if (stamp) return stamp.editedAt;
  const pushed = pushedAt ? Date.parse(pushedAt) : NaN;
  return copy.layoutEditedAt ?? (Number.isFinite(pushed) ? pushed : null);
}

function legacyTab(tab: SavedLayout, index: number) {
  return { index, name: tab.name, panes: new Set(tab.layout.instances.map(pane => pane.instanceId)) };
}

type TabKey = number | string;

/** Baseline indices are shared keys. New tabs use their saved id or a key private to that side. */
function tabKeys(
  base: SavedLayout[], copy: SavedLayout[], side: "local" | "remote", peerKeys?: Map<string, TabKey>,
): TabKey[] {
  // An earlier upgrader may already have renamed and rebuilt the tab.
  // Its migration id still identifies our original idless row.
  const byId = new Map(legacyIds(base).map((id, i) => [id, i]));
  const matched = copy.map(tab => tab.id ? byId.get(tab.id) ?? peerKeys?.get(tab.id) : undefined);
  const taken = new Set(matched);
  // A new team revision can replace both the tab name and every pane instance.
  for (const [i, tab] of copy.entries()) {
    const origin = tab.origin;
    if (!origin || matched[i] !== undefined) continue;
    const index = base.findIndex((entry, j) => !taken.has(j) && (!entry.id || !tab.id)
      && entry.origin?.teamId === origin.teamId && entry.origin?.layoutId === origin.layoutId);
    if (index >= 0) {
      matched[i] = index;
      taken.add(index);
    }
  }
  // A desktop window may have given a previously idless tab an id since the last sync.
  const legacy = matchLegacyTabs(
    base.flatMap((tab, i) => taken.has(i) ? [] : [legacyTab(tab, i)]),
    copy.flatMap((tab, i) => matched[i] === undefined ? [legacyTab(tab, i)] : []),
  );
  return copy.map((tab, i) => {
    if (matched[i] !== undefined) return matched[i];
    const match = legacy.get(i)?.key;
    if (match) {
      const [kind, slot] = match.split(":");
      const index = Number(slot);
      const original = base[index];
      // Two empty tabs alone are not evidence of a rename. A new
      // idless addition must not inherit the ID of a deleted blank tab.
      if (original && (!tab.id || !original.id)
        && (tab.name === original.name || (kind === "legacy" && (!original.id || tab.layout.instances.length > 0)))) return index;
    }
    return tab.id ? `id:${tab.id}` : `${side}:${i}`;
  });
}

/** An assigned id and an older build omitting the name marker aren't content edits. */
function sameTab(a: SavedLayout, b: SavedLayout): boolean {
  if (a === b) return true;
  if (a.nameIsDefault !== undefined && b.nameIsDefault !== undefined && a.nameIsDefault !== b.nameIsDefault) return false;
  const content = (tab: SavedLayout) => stableStringify({ ...tab, id: undefined, nameIsDefault: undefined, layout: arrangedLayout(tab.layout) });
  return content(a) === content(b);
}

/** Pair additions one to one after an interrupted push or pull. With no
 * history, prefer an exact copy over a separately customized namesake. */
function reconcileKeys(local: SavedLayout[], remote: SavedLayout[], keys: TabKey[], remoteKeys: TabKey[], firstSync: boolean) {
  const used = new Set(keys);
  return keys.map((key, index) => {
    if (typeof key === "number") return key;
    const tab = local[index]!;
    const available = (entry: SavedLayout, i: number) => !used.has(remoteKeys[i]!)
      && (firstSync || typeof remoteKeys[i] !== "number") && (!tab.id || !entry.id);
    let match = remote.findIndex((entry, i) => available(entry, i) && sameTab(tab, entry));
    // A customized starter can replace its untouched counterpart. Two
    // different customizations are independent additions on first sign-in.
    if (match < 0 && firstSync) {
      match = remote.findIndex((entry, i) => available(entry, i) && entry.name === tab.name
        && (untouchedStarter(tab) || (tab.nameIsDefault !== false && untouchedStarter(entry))));
    }
    if (match < 0) return key;
    const shared = remoteKeys[match]!;
    used.add(shared);
    return shared;
  });
}

interface Row {
  workspaceTime?: boolean;
  repair?: boolean;
  tab: SavedLayout;
  index: number;
  time: number | null;
}

function rows(copy: Workspace, keys: TabKey[], time: (index: number) => number | null): Map<TabKey, Row> {
  return new Map(copy.layouts.map((tab, index) => [keys[index]!, { tab, index, time: time(index) }]));
}

function reordered(keys: TabKey[]) {
  const indexes = keys.filter((key): key is number => typeof key === "number");
  return indexes.some((index, i) => i > 0 && index < indexes[i - 1]!);
}

// Two devices upgrading the same idless cloud copy must agree on its IDs,
// even if either is interrupted before it can republish them. Repeated copies
// of one tab get distinct ordinals. New local tabs always get fresh IDs.
function legacyIds(tabs: SavedLayout[]) {
  const taken = new Set(tabs.map(tab => tab.id));
  return tabs.map(tab => {
    if (tab.id) return tab.id;
    const key = tab.layout.instances[0]?.instanceId ?? tab.name;
    const prefix = "layout:legacy:" + fnv1aHex(key) + ":";
    let i = 0;
    while (taken.has(prefix + i)) i++;
    taken.add(prefix + i);
    return prefix + i;
  });
}

// Absence on its own is ambiguous, including after a current device merges
// an old writer's incomplete list. Record only deletions we actually saw.
function deletions(base: Workspace | null, remote: Workspace | null, layouts: SavedLayout[], localKeys: TabKey[], pending?: TabVersion[]) {
  const removed = new Map((remote?.layoutDeletions ?? []).map(entry => [entry.id, entry]));
  if (base) {
    const ids = legacyIds(base.layouts);
    base.layouts.forEach((tab, i) => {
      const id = ids[i]!;
      if (!localKeys.includes(i) && !removed.has(id)) {
        removed.set(id, { id, deletionId: createSavedLayoutId(), intent: tabIntent({ ...tab, id }) });
      }
    });
  }
  const live = new Set(layouts.map(tab => tab.id));
  for (const entry of pending ?? []) {
    if (!live.has(entry.id) && !removed.has(entry.id)) removed.set(entry.id, {
      id: entry.id, intent: entry.intent, deletionId: entry.deletionId ?? createSavedLayoutId(),
    });
  }
  for (const tab of layouts) if (tab.id) removed.delete(tab.id);
  return [...removed.values()];
}

function chooseTab(
  original: SavedLayout | undefined,
  local: Row | undefined,
  remote: Row | undefined,
  atStart: Row | undefined,
  firstSync: boolean,
  removed: TabVersion | undefined,
  pending: TabVersion | undefined,
): Row | undefined {
  // A lost response can leave the acknowledged copy only in the pending
  // fingerprints. If the cloud has that exact copy, any subsequent change
  // here (including closing the tab) is relative to it.
  if (remote && pending && !pending.deletionId) {
    const intent = tabIntent({ ...remote.tab, id: pending.id });
    // A peer can deliberately return to the same content. Legacy
    // writers strip tab times, leaving only the content to compare.
    const matches = (key?: string, time?: number | null) => key === intent && (remote.workspaceTime || time === remote.time);
    if (matches(pending.intent, pending.editedAt) || matches(pending.firstIntent, pending.firstEditedAt)) original = remote.tab;
  }
  // Another device could only edit our new ID after receiving it.
  if (!original && local && remote && !remote.repair && pending?.intent === tabIntent(local.tab)) original = local.tab;
  const changedHere = local && (!original || !sameTab(local.tab, original));
  const changedThere = remote && (!original || !sameTab(remote.tab, original));
  if (!local) {
    if (remote && pending?.deletionId && pending.intent === tabIntent({ ...remote.tab, id: pending.id })) return;
    return firstSync || changedThere ? remote : undefined;
  }
  if (!remote) {
    if (firstSync && !changedHere) return;
    // An old writer may never have seen this tab. Only an explicit
    // deletion proves the cloud saw it, even for an unacknowledged add.
    if (!removed) return local;
    const intent = tabIntent(local.tab);
    if (!changedHere || removed.intent === intent || (!original && pending?.intent === intent)) return;
    return local;
  }

  const duringPull = !atStart || !sameTab(local.tab, atStart.tab);
  // A subsequent undated edit cannot predate our pending version.
  const earliest = local.time ?? pending?.editedAt;
  const newer = earliest != null && (remote.time === null || earliest > remote.time);
  // Filling a gap in an old writer's list isn't a competing edit.
  const takeLocal = !sameTab(local.tab, remote.tab)
    && ((changedHere && (!changedThere || duringPull || newer || remote.repair)) || (remote.repair && newer));
  const winner = takeLocal ? local : remote;
  // An old writer may have renamed a blank tab during migration. Until
  // an ID is shared, derive it from the winning cloud copy on every device.
  const provisional = !original?.id && winner === remote && local.tab.id?.startsWith("layout:legacy:");
  const id = remote.tab.id ?? (provisional || (firstSync && !changedHere) ? undefined : local.tab.id);
  return id && winner.tab.id !== id ? { ...winner, tab: { ...winner.tab, id } } : winner;
}

export function identifyLocalTabs(tabs: SavedLayout[], lastSynced: unknown) {
  const base = workspace(lastSynced)?.layouts ?? [];
  const ids = legacyIds(base);
  const keys = tabKeys(base, tabs, "local");
  return tabs.map((tab, index) => {
    const key = keys[index]!;
    return !tab.id && typeof key === "number" ? { ...tab, id: ids[key] } : identifiedTab(tab);
  });
}

function identifiedTab(tab: SavedLayout): SavedLayout {
  return tab.id ? tab : { ...tab, id: createSavedLayoutId() };
}

function withSession(tab: SavedLayout, local?: SavedLayout): SavedLayout {
  if (!local) return tab;
  return {
    ...tab,
    ...(tab.nameIsDefault === undefined && local.name === tab.name && { nameIsDefault: local.nameIsDefault }),
    paneState: local.paneState,
    focusedPaneId: local.focusedPaneId,
  };
}

export interface LayoutMergeContext {
  memo?: unknown;
  pushedAt?: string;
  /** The wire copy can have a different selected tab and window placements than the applied config. */
  merged?: { wire: Workspace; pulled?: Workspace; changed: boolean; pendingDeletions?: TabVersion[] };
}

export function mergeLayouts(
  config: AppConfig,
  localPayload: unknown,
  start: AppConfig,
  lastSynced: unknown,
  payload: unknown,
  context: LayoutMergeContext,
): Workspace | null {
  const remote = workspace(payload);
  const rendered = workspace(localPayload);
  if (!rendered || !remote) return null;
  const memo = readMemo(context.memo);
  // Compare the copy we applied before device-specific normalization, keeping our selection.
  const local = memo?.synced && memo.intent === layoutIntent(rendered)
    ? { ...rendered, layouts: memo.synced.layouts } : rendered;
  const baseline = memo?.pulled ?? workspace(lastSynced);
  const base = baseline ?? remote;
  const before = config === start ? local : workspace(collectLayoutPayload(start)) ?? local;
  const remoteKeys = baseline ? tabKeys(base.layouts, remote.layouts, "remote") : remote.layouts.map((_, i) => i);
  // Shared ids take precedence over a resemblance to a starter, even without history.
  const remoteIds = legacyIds(remote.layouts);
  const peerKeys = new Map(remoteIds.map((id, i) => [id, remoteKeys[i]!]));
  const keysFor = (copy: Workspace) => {
    const keys = tabKeys(baseline?.layouts ?? [], copy.layouts, "local", peerKeys);
    return reconcileKeys(copy.layouts, remote.layouts, keys, remoteKeys, !baseline);
  };
  const localKeys = keysFor(local);
  const startKeys = before === local ? localKeys : keysFor(before);
  const now = Date.now();
  const dates = stamps(rendered, memo, memo?.intent === layoutIntent(rendered) ? memo.editedAt : now);
  const here = rows(local, localKeys, i => dates[i]!.editedAt);
  const there = rows(remote, remoteKeys, i => editedAt(remote, i, context.pushedAt));
  for (const row of there.values()) {
    const stamp = tabStamp(remote, row.index);
    row.workspaceTime = !stamp || stamp.workspaceTime === true;
    row.repair = stamp?.repair === true;
  }
  const prior = before === local ? here : rows(before, startKeys, () => null);
  const selected = localKeys[local.activeLayoutIndex]!;
  const switched = selected !== startKeys[before.activeLayoutIndex];
  // The empty workspace shown while an account's first copy loads can already have drawn its default chat.
  // Treat that automatic selection like the untouched tab so it cannot displace the account's active tab.
  const empty = !config.watchlists.length && !config.portfolios.length;
  const starters = local.layouts.map((tab, i) => {
    if (baseline) return false;
    const layout = i === config.activeLayoutIndex ? withoutTransientPanes(config.layout) : config.layouts[i]?.layout ?? tab.layout;
    return untouchedStarter(tab, empty ? asOpened({ ...tab, layout }).layout : layout);
  });
  const order = baseline && reordered(localKeys) && !reordered(remoteKeys)
    ? new Set([...localKeys, ...remoteKeys]) : new Set([...remoteKeys, ...localKeys]);
  const baseIds = legacyIds(base.layouts);
  const pending = new Map(memo?.pending?.map(entry => [entry.id, entry]));
  const removed = new Map(remote.layoutEditTimes?.length === remote.layouts.length
    ? remote.layoutDeletions?.map(entry => [entry.id, entry]) : []);
  // Only a deletion newer than our baseline can remove a local tab.
  // Reintroducing the same copy after seeing its deletion is a restore.
  for (const prior of baseline?.layoutDeletions ?? []) {
    const current = removed.get(prior.id);
    if (current && current.deletionId === prior.deletionId && current.intent === prior.intent) removed.delete(prior.id);
  }
  // An incomplete old snapshot is not a new baseline for omitted tabs.
  // Keep the last known version through interrupted repairs.
  const committed = memo?.pulled ? workspace(lastSynced) : null;
  const winners = new Map<TabKey, Row>();
  for (const key of order) {
    const row = here.get(key);
    const cloud = there.get(key);
    const id = row?.tab.id ?? (cloud ? remoteIds[cloud.index] : typeof key === "number" ? baseIds[key] : undefined);
    const original = typeof key === "number" ? base.layouts[key]
      : id && !removed.has(id) ? committed?.layouts.find(entry => entry.id === id) : undefined;
    const winner = row && starters[row.index] ? cloud : chooseTab(original, row, cloud, prior.get(key), !baseline,
      id ? removed.get(id) : undefined, id ? pending.get(id) : undefined);
    if (winner && !cloud && original && sameTab(winner.tab, original)) winner.repair = true;
    if (winner) winners.set(key, winner);
  }

  // The app always needs one tab, even if the two devices deleted complementary sets.
  if (!winners.size) {
    const tab = { id: createSavedLayoutId(), name: "Default", layout: createBlankLayout() };
    winners.set("empty", { tab, index: 0, time: now });
  }
  const keys = [...winners.keys()];
  const layouts = keys.map(key => {
    const tab = winners.get(key)!.tab;
    const cloud = there.get(key);
    return !tab.id && cloud ? { ...tab, id: remoteIds[cloud.index] } : identifiedTab(tab);
  });
  const layoutDeletions = deletions(baseline, remote, layouts, localKeys, memo?.pending);
  const remoteDeletions = new Set(remote.layoutDeletions?.map(entry => entry.id));
  const pendingDeletions = layoutDeletions.filter(entry => !remoteDeletions.has(entry.id));
  const changed = layouts.length !== remote.layouts.length || layouts.some((tab, i) => tab !== remote.layouts[i])
    || pendingDeletions.length > 0;
  const fromCloud = Math.max(0, keys.indexOf(remoteKeys[remote.activeLayoutIndex]!));
  const shown = keys.indexOf(selected);
  // A fresh install opens on the cloud selection. Otherwise follow the displayed tab through reorders.
  const pristine = !baseline && !switched && local.activeLayoutIndex === 0 && starters.every(Boolean);
  const activeLayoutIndex = shown < 0 || pristine ? fromCloud : shown;
  const wire: Workspace = changed || (!baseline && switched) ? {
    layouts, activeLayoutIndex, layout: layouts[activeLayoutIndex]!.layout,
    layoutEditedAt: memo?.editedAt ?? now,
    layoutDeletions,
    layoutEditTimes: layouts.map((tab, i) => {
      const row = winners.get(keys[i]!)!;
      return { intent: tabIntent(tab), editedAt: row.time,
        ...(row.workspaceTime && { workspaceTime: true }), ...(row.repair && { repair: true }) };
    }),
  } : remote;
  // A concurrent push can reject even a settings-only write. The next pull must know
  // which tabs we just learned from the cloud, so it can honor a subsequent deletion.
  // Only retry our own deletions. Replaying a tombstone received from
  // another device could undo a later restore after a lost response.
  context.merged = {
    wire, changed, pulled: layoutIntent(remote) === layoutIntent(lastSynced) ? undefined : remote,
    pendingDeletions,
  };
  const applied = layouts.map((tab, i) => {
    const source = here.get(keys[i]!);
    const saved = source && config.layouts[source.index];
    if (source && saved && source.tab.id === tab.id && sameTab(source.tab, tab)
      && (tab.nameIsDefault === undefined || tab.nameIsDefault === saved.nameIsDefault)) return saved;
    return withSession(tab, saved);
  });
  // Leave undo history, live focus and transient panes alone on an unrelated refresh.
  if (activeLayoutIndex === config.activeLayoutIndex && applied.length === config.layouts.length
    && applied.every((tab, i) => tab === config.layouts[i])) return null;
  return { layouts: applied, activeLayoutIndex, layout: applied[activeLayoutIndex]!.layout };
}

function fingerprints(copy: Workspace, pending?: TabVersion[], pulled?: Workspace) {
  // A retry can itself lose its acknowledgement. Recognize that upload
  // as well as the first version until a pull sees the tab or a push succeeds.
  const prior = new Map(pending?.filter(tab => !tab.deletionId).map(tab => [tab.id, tab]));
  for (const tab of pulled?.layouts ?? []) if (tab.id) prior.delete(tab.id);
  return copy.layouts.flatMap((tab, i) => {
    if (!tab.id) return [];
    const previous = prior.get(tab.id);
    const firstIntent = previous?.firstIntent ?? previous?.intent;
    const firstEditedAt = previous?.firstIntent ? previous.firstEditedAt : previous?.editedAt;
    const intent = tabIntent(tab);
    const time = editedAt(copy, i);
    return [{ id: tab.id, intent, editedAt: time,
      ...(firstIntent && (firstIntent !== intent || firstEditedAt !== time) && { firstIntent, firstEditedAt }) }];
  });
}

export function rememberCloudLayout(
  merged: LayoutMergeContext["merged"],
  applied: AppConfig,
  memo: { get(): unknown; set(value: unknown): void },
): void {
  if (!merged) return;
  const local = workspace(collectLayoutPayload(applied));
  const intent = layoutIntent(local);
  if (!local || !intent) return;
  const { wire, pulled } = merged;
  memo.set({
    intent, editedAt: wire.layoutEditedAt ?? null, synced: wire, pulled,
    pending: [...fingerprints(wire, readMemo(memo.get())?.pending, pulled), ...(merged.pendingDeletions ?? [])],
    tabs: local.layouts.map((tab, i) => ({ intent: tabIntent(tab), editedAt: editedAt(wire, i) })),
  } satisfies LayoutMemo);
}

export function rememberOutgoingLayout(payload: unknown, config: AppConfig, memo: { get(): unknown; set(value: unknown): void }) {
  const wire = workspace(payload);
  if (wire) {
    const previous = readMemo(memo.get());
    rememberCloudLayout({
      wire, changed: true, pulled: previous?.pulled,
      pendingDeletions: wire.layoutDeletions?.filter(entry => previous?.pending?.some(prior => prior.id === entry.id)),
    }, config, memo);
  }
}

export function commitLayoutMemo(value: unknown) {
  const memo = readMemo(value);
  if (memo?.pulled || memo?.pending) return { memo: { ...memo, pending: undefined, pulled: undefined } };
}

/** Push the merged copy, never the device's choice of active tab or its rendering of detached panes. */
export function withLayoutProvenance(
  payload: Record<string, unknown>, lastSynced: unknown, value: unknown,
): { payload: Record<string, unknown>; needsSave: boolean } {
  const local = workspace(payload);
  if (!local) return { payload, needsSave: false };
  const memo = readMemo(value);
  if (memo?.synced && memo.intent === layoutIntent(local)) return { payload: { ...payload, ...memo.synced }, needsSave: false };
  const baseline = memo?.pulled ?? workspace(lastSynced);
  const time = memo?.editedAt ?? Date.now();
  const dates = stamps(local, memo, time);
  const keys = tabKeys(baseline?.layouts ?? [], local.layouts, "local");
  const layouts = local.layouts.map((tab, index) => {
    const key = keys[index]!;
    if (!baseline || typeof key !== "number") return tab;
    const original = baseline.layouts[key]!;
    if (tab.id !== original.id || !sameTab(tab, original)) return tab;
    dates[index] = tabStamp(baseline, key) ?? { intent: tabIntent(tab), editedAt: editedAt(baseline, key), workspaceTime: true };
    return original;
  });
  if (baseline && baseline.layouts.length === layouts.length && layouts.every((tab, i) => tab === baseline.layouts[i])) {
    return { payload: { ...payload, ...baseline }, needsSave: false };
  }
  return {
    needsSave: true,
    payload: {
      ...payload, layouts, layout: layouts[local.activeLayoutIndex]!.layout,
      layoutDeletions: deletions(baseline, baseline, layouts, keys, memo?.pending),
      layoutEditedAt: time, layoutEditTimes: dates,
    },
  };
}
