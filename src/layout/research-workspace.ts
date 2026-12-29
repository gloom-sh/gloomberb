import { markStarter } from "./starter-layout";
import { CHART_COMPOSER_PANE_ID, TICKER_RESEARCH_PANE_ID, type AppConfig, type DockLayoutNode, type LayoutConfig, type SavedLayout } from "../types/config";
import { buildDockStack } from "./pane-manager/dock-stack";
import { getDockedPaneIds } from "./pane-manager/dock-tree";
import { holdsPaneGrid } from "./pane-manager/gridlock";

const STARTER_RESEARCH_PANE_ID = "ticker-detail:main";
const STARTER_RESEARCH_CHART_ID = "chart-composer:research";
const STARTER_RESEARCH_NEWS_ID = "ticker-news:research";
const STARTER_WORLD_INDICES_ID = "world-indices:main";
const STARTER_SECTORS_ID = "sectors:main";
const STARTER_ECON_CALENDAR_ID = "econ-calendar:main";

function column(first: string, second: string, ratio = 0.5): DockLayoutNode {
  return {
    kind: "split",
    axis: "vertical",
    ratio,
    first: { kind: "pane", instanceId: first },
    second: { kind: "pane", instanceId: second },
  };
}

/** The window in grid cells, for the first-visit workspace to fit. */
export type WorkspaceScreen = { width: number; height: number };

/** Without a screen to fit, the grid. */
function holdsGrid(screen: WorkspaceScreen | undefined): boolean {
  return !screen || holdsPaneGrid(screen);
}

const RESEARCH_TABS = [
  STARTER_RESEARCH_PANE_ID,
  STARTER_RESEARCH_CHART_ID,
  STARTER_RESEARCH_NEWS_ID,
  STARTER_WORLD_INDICES_ID,
  STARTER_SECTORS_ID,
  STARTER_ECON_CALENDAR_ID,
];

/** World Indices over Sectors: the sectors are eleven rows, the indices three times that. */
const SIDE_COLUMN_RATIO = 0.62;
/** What the side column was split at before v0.21.8: a saved layout of it is still the starter. */
const OLD_SIDE_COLUMN_RATIO = 0.5;

function researchGrid(sideRatio = SIDE_COLUMN_RATIO): DockLayoutNode {
  return {
    kind: "split",
    axis: "horizontal",
    ratio: 0.3,
    first: column(STARTER_WORLD_INDICES_ID, STARTER_SECTORS_ID, sideRatio),
    second: {
      kind: "split",
      axis: "horizontal",
      ratio: 0.57,
      first: column(STARTER_RESEARCH_PANE_ID, STARTER_RESEARCH_NEWS_ID),
      second: column(STARTER_RESEARCH_CHART_ID, STARTER_ECON_CALENDAR_ID),
    },
  };
}

function matchesGrid(node: DockLayoutNode, grid: DockLayoutNode): boolean {
  if (node.kind === "pane") return grid.kind === "pane" && node.instanceId === grid.instanceId;
  return grid.kind === "split" && !node.tabs && node.axis === grid.axis && node.ratio === grid.ratio
    && matchesGrid(node.first, grid.first) && matchesGrid(node.second, grid.second);
}

/** Draw the original three columns as tabs when each side would have fewer than
 * 30 cells. A resize never writes to the saved dock or changes a custom split. */
export function fitResearchGrid(layout: LayoutConfig, width: number, focus: string | null, previous: string | null): LayoutConfig {
  const root = layout.dockRoot;
  if (width >= 100 || !root || ![SIDE_COLUMN_RATIO, OLD_SIDE_COLUMN_RATIO].some((ratio) => matchesGrid(root, researchGrid(ratio)))) return layout;
  const active = focus && RESEARCH_TABS.includes(focus) ? focus : previous;
  return { ...layout, dockRoot: buildDockStack(RESEARCH_TABS, active) };
}

/** The first-visit workspace: six panes, with one company down the middle. */
function createResearchLayout(symbol: string, screen?: WorkspaceScreen, sideRatio?: number): LayoutConfig {
  const follow = { kind: "follow" as const, sourceInstanceId: STARTER_RESEARCH_PANE_ID };
  const dockRoot = holdsGrid(screen) ? researchGrid(sideRatio) : buildDockStack(RESEARCH_TABS, STARTER_RESEARCH_PANE_ID);
  return {
    dockRoot,
    instances: [
      { instanceId: STARTER_WORLD_INDICES_ID, paneId: "world-indices", binding: { kind: "none" } },
      { instanceId: STARTER_SECTORS_ID, paneId: "sectors", binding: { kind: "none" } },
      {
        instanceId: STARTER_RESEARCH_PANE_ID,
        paneId: TICKER_RESEARCH_PANE_ID,
        binding: { kind: "fixed", symbol },
        settings: { hideTabs: false },
      },
      { instanceId: STARTER_RESEARCH_NEWS_ID, paneId: "ticker-news", binding: follow },
      { instanceId: STARTER_RESEARCH_CHART_ID, paneId: CHART_COMPOSER_PANE_ID, binding: follow },
      { instanceId: STARTER_ECON_CALENDAR_ID, paneId: "econ-calendar", binding: { kind: "none" } },
    ],
    floating: [],
    detached: [],
  };
}

/** The first-visit workspace as versions before v0.21.8 laid it out, to know an untouched one by. */
export const oldResearchLayout = (symbol: string) => createResearchLayout(symbol, undefined, OLD_SIDE_COLUMN_RATIO);

/** A starter tab's panes as one stack, in the order its layout lists them, the focused one (or the first) in front. */
function asOneStack(saved: SavedLayout): SavedLayout {
  return { ...saved, layout: { ...saved.layout, dockRoot: buildDockStack(getDockedPaneIds(saved.layout), saved.focusedPaneId) } };
}

export function withResearchWorkspace(config: AppConfig, screen?: WorkspaceScreen, entry = { symbol: "NVDA", tab: "overview" }): AppConfig {
  // A first visit starts with a research workspace around one company.
  const research: SavedLayout = {
    name: "Research",
    nameIsDefault: true,
    layout: markStarter(createResearchLayout(entry.symbol, screen)),
    paneState: { [STARTER_RESEARCH_PANE_ID]: { activeTabId: entry.tab } },
    focusedPaneId: STARTER_RESEARCH_PANE_ID,
  };
  // The tabs beside it fit the screen the same way: a phone gets each as one stack.
  const rest = config.layouts.slice(1);
  return { ...config, layout: research.layout, layouts: [research, ...holdsGrid(screen) ? rest : rest.map(asOneStack)] };
}
