import { buildSplitAroundNode, getDockedInstanceIds } from "../../../layout/pane-manager/dock-tree";
import { normalizeDockNode } from "../../../layout/pane-manager/dock-normalization";
import type { DockLayoutNode } from "../../../types/config";
import { applyProfileEdits, diffProfile, sameProfileJson, type ApplyProfileEditsOptions, type ProfileJson } from "../../profile-merge";
import { starterFingerprint } from "../../../layout/starter-layout";
import { isLayoutConfig } from "../layout";
import { matchLegacyTabs, type LegacyTab } from "./legacy-tabs";

type JsonObject = { [key: string]: ProfileJson };
type TreeChange = { before: ProfileJson; after: ProfileJson };
type WorkspaceKey = string | null;

function isObject(value: ProfileJson | undefined): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** The tree describes geometry, but dock membership is an independent edit per pane. */
function projectLayout(layout: ProfileJson, projectTree: (tree: ProfileJson) => ProfileJson): ProfileJson {
  if (!isObject(layout) || !Array.isArray(layout.instances) || !("dockRoot" in layout)) return layout;
  const tree = layout.dockRoot!;
  return { ...layout, dockRoot: { tree: projectTree(tree), members: getDockedInstanceIds(tree as unknown as DockLayoutNode | null) } };
}

/** The pane each stack of tabs shows, taken from the stack in `shown` that shows a pane this one still has. */
function withShownTabs(tree: ProfileJson, shown: ProfileJson): ProfileJson {
  const visible = new Set<ProfileJson>();
  const collect = (node: ProfileJson | undefined): void => {
    if (!isObject(node)) return;
    if (isObject(node.tabs)) visible.add(node.tabs.active!);
    collect(node.first);
    collect(node.second);
  };
  collect(shown);
  const show = (node: ProfileJson, stack?: ProfileJson): ProfileJson => {
    if (!isObject(node) || node.kind !== "split") return node;
    const tabs = !isObject(node.tabs) ? undefined : stack ?? {
      active: getDockedInstanceIds(node as unknown as DockLayoutNode).find((id) => visible.has(id)) ?? node.tabs.active!,
    };
    return { ...node, first: show(node.first!, tabs), second: show(node.second!, tabs), ...(tabs && { tabs }) };
  };
  return show(tree);
}

type RestoreOptions = ApplyProfileEditsOptions & SharedConfigDiffOptions;

/** A closed sibling changes every path in the promoted subtree. Compare all three trees in the surviving dock. */
function mergeTree(tree: ProfileJson, change: TreeChange, members: Set<string>, options: RestoreOptions): ProfileJson {
  if (sameProfileJson(tree, change.before)) return change.after;
  if (sameProfileJson(tree, change.after)) return tree;
  // Copies open side by side show each stack as they like: over the same splits, the change lands whole.
  const take = options.conflicts === "take";
  if ((options.ownView || take) && sameProfileJson(withShownTabs(tree, change.before), change.before)) {
    return take ? change.after : withShownTabs(change.after, tree);
  }
  const surviving = (root: ProfileJson) => normalizeDockNode(root as unknown as DockLayoutNode | null, members, new Set()) as unknown as ProfileJson;
  return applyProfileEdits(surviving(tree), diffProfile(surviving(change.before), surviving(change.after)), options);
}

/** Keep explicit window placements and surviving splits. Only a dock member lost from the tree needs a new split. */
function restoreLayout(layout: ProfileJson, change: TreeChange | undefined, options: RestoreOptions): ProfileJson {
  if (!isObject(layout) || !Array.isArray(layout.instances) || !isObject(layout.dockRoot) || !Array.isArray(layout.dockRoot.members)) return layout;
  const available = new Set(layout.instances.flatMap((entry) => isObject(entry) ? [entry.instanceId] : []));
  const restored = { ...layout };
  for (const key of ["detached", "floating"]) {
    const entries = layout[key];
    if (Array.isArray(entries)) restored[key] = entries.filter((entry) => isObject(entry) && available.delete(entry.instanceId));
  }
  const members = new Set(layout.dockRoot.members.filter((id): id is string => typeof id === "string" && available.has(id)));
  const tree = change ? mergeTree(layout.dockRoot.tree!, change, members, options) : layout.dockRoot.tree;
  const placed = new Set<string>();
  let root = normalizeDockNode(tree as unknown as DockLayoutNode | null, members, placed);
  for (const id of members) {
    if (!placed.has(id)) root = root ? buildSplitAroundNode(root, id, "right") : { kind: "pane", instanceId: id };
  }
  return { ...restored, dockRoot: root as unknown as ProfileJson };
}

function selectedTab(config: JsonObject) {
  if (!Array.isArray(config.layouts) || typeof config.activeLayoutIndex !== "number") return undefined;
  const tab = config.layouts[config.activeLayoutIndex];
  return isObject(tab) ? tab : undefined;
}

function mirrorsSelectedTab(config: ProfileJson): boolean {
  return isObject(config) && config.layout !== undefined && sameProfileJson(config.layout, selectedTab(config)?.layout);
}

function legacyTabs(config: ProfileJson): LegacyTab[] {
  if (!isObject(config) || !Array.isArray(config.layouts)) return [];
  return config.layouts.flatMap((tab, index) => {
    if (!isObject(tab) || typeof tab.id === "string") return [];
    const instances = isObject(tab.layout) && Array.isArray(tab.layout.instances) ? tab.layout.instances : [];
    const panes = new Set(instances.flatMap((entry) => isObject(entry) && typeof entry.instanceId === "string" ? [entry.instanceId] : []));
    return [{ index, name: String(tab.name), panes }];
  });
}

/** Selection uses the row's merge key. Uncertain replacements carry a whole candidate per writer, not editable pane fields. */
function projectConfig(config: ProfileJson, baseTabs: LegacyTab[], side: "base" | "incoming" | "local", projectTree = (_key: WorkspaceKey, tree: ProfileJson) => tree): ProfileJson {
  if (!isObject(config)) return config;
  const result = { ...config };
  if (config.layout !== undefined) result.layout = projectLayout(config.layout, (tree) => projectTree(null, tree));
  if (Array.isArray(config.layouts)) {
    const legacy = side === "base" ? undefined : matchLegacyTabs(baseTabs, legacyTabs(config));
    result.layouts = config.layouts.map((tab, index) => {
      if (!isObject(tab)) return tab;
      const match = legacy?.get(index);
      const id = typeof tab.id === "string" ? `id:${tab.id}` : match?.key ?? `legacy:${index}`;
      if (match?.whole) return { id, [side]: tab };
      const projected = { ...tab };
      if (tab.layout !== undefined) projected.layout = projectLayout(tab.layout, (tree) => projectTree(id, tree));
      return { id, tab: projected };
    });
    const selected = selectedTab(result);
    if (selected) result.activeLayoutIndex = selected.id!;
  }
  return result;
}

function restoreConfig(config: ProfileJson, trees: Map<WorkspaceKey, TreeChange>, mirror: boolean, options: RestoreOptions): ProfileJson {
  if (!isObject(config)) return config;
  const result = { ...config };
  if (Array.isArray(config.layouts)) {
    if (typeof config.activeLayoutIndex === "string") {
      result.activeLayoutIndex = Math.max(0, config.layouts.findIndex((tab) => isObject(tab) && tab.id === config.activeLayoutIndex));
    }
    result.layouts = config.layouts.map((entry) => {
      if (!isObject(entry) || typeof entry.id !== "string") return entry;
      if (entry.local !== undefined) return entry.local;
      if (entry.incoming !== undefined) return entry.incoming;
      const tab = entry.tab!;
      return isObject(tab) && tab.layout !== undefined ? { ...tab, layout: restoreLayout(tab.layout, trees.get(entry.id), options) } : tab;
    });
  }
  if (config.layout !== undefined) {
    const selectedLayout = mirror ? selectedTab(result)?.layout : undefined;
    result.layout = selectedLayout ?? restoreLayout(config.layout, trees.get(null), options);
  }
  return result;
}

function paneIds({ layout }: JsonObject): Set<ProfileJson | undefined> {
  const instances = isObject(layout) && Array.isArray(layout.instances) ? layout.instances : [];
  return new Set(instances.flatMap((entry) => isObject(entry) ? [entry.instanceId] : []));
}

/** The pane state `base` has, without the panes `next` closed and with the ones it opened. A pane without state is on its defaults. */
function withPriorPaneState(base: JsonObject, next: JsonObject): ProfileJson | undefined {
  const [before, after] = [paneIds(base), paneIds(next)];
  const entries = (tab: JsonObject) => isObject(tab.paneState) ? Object.entries(tab.paneState) : [];
  const states = [
    ...entries(base).filter(([id]) => after.has(id) || !before.has(id)),
    ...entries(next).filter(([id]) => after.has(id) && !before.has(id)),
  ];
  return states.length > 0 || isObject(base.paneState) ? Object.fromEntries(states) : undefined;
}

/** `next` with the focus, pane state and window order `base` has for each pane in both: only panes new to it bring theirs. */
function withPriorView(base: JsonObject, next: JsonObject): JsonObject {
  const { focusedPaneId: _focused, paneState: _state, ...tab } = next;
  if (base.focusedPaneId !== undefined) tab.focusedPaneId = base.focusedPaneId;
  const paneState = withPriorPaneState(base, next);
  if (paneState !== undefined) tab.paneState = paneState;
  const { layout } = tab;
  const prior = isObject(base.layout) ? base.layout.floating : undefined;
  if (isObject(layout) && Array.isArray(layout.floating) && Array.isArray(prior)) {
    tab.layout = {
      ...layout,
      floating: layout.floating.map((entry) => {
        const was = isObject(entry) ? prior.find((other) => isObject(other) && other.instanceId === entry.instanceId) : undefined;
        if (!isObject(entry) || !isObject(was)) return entry;
        const { zIndex: _order, ...rest } = entry;
        return was.zIndex === undefined ? rest : { ...rest, zIndex: was.zIndex };
      }),
    };
  }
  return tab;
}

/** Leaves out of a projected change which layout is open and how each one was last looked at. */
function withoutViewEdits(base: ProfileJson, next: ProfileJson, trees: Map<WorkspaceKey, TreeChange>): ProfileJson {
  if (!isObject(base) || !isObject(next) || !Array.isArray(base.layouts) || !Array.isArray(next.layouts)) return next;
  const prior = new Map(base.layouts.flatMap((entry) => isObject(entry) && isObject(entry.tab) ? [[entry.id, entry.tab] as const] : []));
  const layouts = next.layouts.map((entry) => {
    const before = isObject(entry) ? prior.get(entry.id) : undefined;
    return before && isObject(entry) && isObject(entry.tab) ? { ...entry, tab: withPriorView(before, entry.tab) } : entry;
  });
  const { layout: _mirror, ...rest } = next;
  // The open layout is the copy of its tab, which each side makes from its own selection.
  trees.delete(null);
  for (const [key, change] of trees) {
    const after = withShownTabs(change.after, change.before);
    if (sameProfileJson(after, change.before)) trees.delete(key);
    else trees.set(key, { ...change, after });
  }
  return {
    ...rest,
    ...(base.layout !== undefined && { layout: base.layout }),
    layouts,
    ...(layouts.some((entry) => isObject(entry) && entry.id === base.activeLayoutIndex) && { activeLayoutIndex: base.activeLayoutIndex! }),
  };
}

/** A deletion can arrive while a pane edit is still waiting for its save.
 * Retain the edited row in either direction, ignoring each page's view. */
function keepEditedTabs(base: ProfileJson, local: ProfileJson, incoming: ProfileJson, merged: ProfileJson, trees: Map<WorkspaceKey, TreeChange>): ProfileJson {
  if (!isObject(base) || !isObject(local) || !isObject(incoming) || !isObject(merged)
    || !Array.isArray(base.layouts) || !Array.isArray(local.layouts) || !Array.isArray(incoming.layouts)
    || !Array.isArray(merged.layouts)) return merged;
  const kept = new Set(merged.layouts.map(entry => isObject(entry) && entry.id));
  const layouts = [...merged.layouts];
  for (const original of base.layouts) {
    if (!isObject(original) || !isObject(original.tab) || typeof original.id !== "string" || kept.has(original.id)) continue;
    const matches = (entry: ProfileJson) => isObject(entry) && entry.id === original.id;
    const other = local.layouts.find(matches) ?? incoming.layouts.find(matches);
    if (!isObject(other) || !isObject(other.tab)) continue;
    const before = original.tab;
    const tab = withPriorView(before, other.tab);
    const dock = isObject(tab.layout) && tab.layout.dockRoot;
    const prior = isObject(before.layout) && before.layout.dockRoot;
    // Two first visits may have different starters (link, window size).
    // Compare each to the one it opened, before the account assigned IDs.
    if (!tab.id && tab.nameIsDefault && isObject(tab.layout) && isObject(dock)) {
      const raw = { ...tab.layout, dockRoot: dock.tree };
      if (isLayoutConfig(raw) && raw.starterFingerprint === starterFingerprint(raw)) continue;
    }
    const layout = isObject(tab.layout) && isObject(dock) && isObject(prior) && dock.tree && prior.tree
      ? { ...tab.layout, dockRoot: { ...dock, tree: withShownTabs(dock.tree, prior.tree) } }
      : tab.layout;
    if (trees.has(original.id) || before.name !== tab.name || !sameProfileJson(before.layout, layout)) layouts.push(other);
  }
  if (layouts.length === merged.layouts.length) return merged;
  // A deletion normally selects a neighbour. The edited tab is still open.
  const selected = layouts.some(entry => isObject(entry) && entry.id === local.activeLayoutIndex);
  return { ...merged, layouts, ...(selected && { activeLayoutIndex: local.activeLayoutIndex! }) };
}

export interface SharedConfigDiffOptions {
  /**
   * The copies are open side by side, each with a view of its own: which layout is open, its focus, window order
   * and pane state stay out of the change. Otherwise they are part of the config like the rest.
   */
  ownView?: boolean;
  /** A layout deleted in one copy stays while another holds an edit to it that is not saved yet. */
  keepEdited?: boolean;
}

/** Replay the same config delta on a stale save and on the live app before either normalizes away unreachable panes. */
export function diffSharedConfig(before: ProfileJson, after: ProfileJson, { ownView = false, keepEdited = false }: SharedConfigDiffOptions = {}) {
  const baseTabs = legacyTabs(before);
  const original = new Map<WorkspaceKey, ProfileJson>();
  const trees = new Map<WorkspaceKey, TreeChange>();
  const base = projectConfig(before, baseTabs, "base", (key, tree) => {
    original.set(key, tree);
    return tree;
  });
  const incoming = projectConfig(after, baseTabs, "incoming", (key, tree) => {
    const prior = original.get(key);
    if (prior === undefined) return tree;
    if (!sameProfileJson(prior, tree)) trees.set(key, { before: prior, after: tree });
    return prior;
  });
  const mirrored = mirrorsSelectedTab(before) && mirrorsSelectedTab(after);
  const next = ownView && mirrored ? withoutViewEdits(base, incoming, trees) : incoming;
  const changes = diffProfile(base, next);
  const tabOrder = changes.find(({ kind, path: [root, child] }) =>
    kind === "order" && !child && root && "key" in root && root.key === "layouts");
  const edits = tabOrder ? [tabOrder, ...changes.filter((change) => change !== tabOrder)] : changes;
  const workspaceEdit = trees.size > 0 || edits.some(({ path: [root] }) =>
    !root || ("key" in root && ["layout", "layouts", "activeLayoutIndex"].includes(root.key)));
  const mirror = workspaceEdit && mirrored;
  return {
    count: edits.length + trees.size,
    /** `conflicts` says who keeps a value both sides changed: `config` by default. */
    apply<T extends ProfileJson>(config: T, options?: ApplyProfileEditsOptions): T {
      if (!workspaceEdit) return applyProfileEdits(config, edits, options);
      const projected = projectConfig(config, baseTabs, "local");
      const changed = applyProfileEdits(projected, edits, options);
      const merged = keepEdited ? keepEditedTabs(base, projected, incoming, changed, trees) : changed;
      if (merged === projected && !trees.size) return config;
      const restored = restoreConfig(merged, trees, mirror && mirrorsSelectedTab(config), { ...options, ownView });
      return merged === projected && sameProfileJson(restored, config) ? config : restored as T;
    },
  };
}
