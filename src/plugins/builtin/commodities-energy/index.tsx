import { useCallback, useEffect, useState, type ComponentType } from "react";
import { NestedPaneTabs, PaneFooterScope, usePaneTabs } from "../../../components";
import { usePaneInstance, usePaneSettingValue, usePaneTitle } from "../../../state/app/context";
import { Box } from "../../../ui";
import type { PaneProps, PaneReportOptionDef, PaneSettingsContext, PaneTemplateContext, PaneTemplateCreateOptions, PaneTemplateDef, PaneTemplateInstanceConfig } from "../../../types/plugin";
import { withPluginStateNamespace } from "../../runtime/context";
import { useCommandTab, withCommandTab } from "../shared/command-tab";
import { commodityBalancesModule } from "../commodity-balances";
import { CommodityBalancesPane } from "../commodity-balances/pane";
import { cotModule } from "../cot";
import { CotPane } from "../cot/pane";
import { doeModule } from "../doe";
import { DoePane } from "../doe/pane";
import { FuturesPane, futuresModule } from "../futures";
import { FuturesCurvePane } from "../futures-curve/pane";
import { futuresCurveModule } from "../futures-curve";
import { curveTitle, normalizeCurveRoot, paneCurveRoot } from "../futures-curve/model";
import { JodiPane } from "../jodi/pane";
import { jodiModule } from "../jodi";
import type { PluginModule } from "../plugin-module";
import { COMMODITIES_ENERGY_PANE_ID, COMMODITIES_VIEW_STATE } from "./view-state";
import { RemoteUiShownScope } from "../../../remote/semantic-tree";

const COMMODITIES_ENERGY_TITLE = "Commodities & Energy";
const TAB_STATE_KEY = "commodities-energy:tab";

/**
 * The window's title: the curve it shows, by its root ("Curve \u00b7 BZ"), as a
 * workspace on one item names that item (Ticker Research its ticker), so two
 * curves are told apart; the workspace's own name on its boards.
 */
function workspaceTitle(tab: string | undefined, pane: Parameters<typeof paneCurveRoot>[0]): string {
  const root = tab === "curve" ? normalizeCurveRoot(paneCurveRoot(pane)) : null;
  return root ? curveTitle(root) : COMMODITIES_ENERGY_TITLE;
}

const TABS = [
  { value: "markets", label: "Markets" },
  { value: "curve", label: "Curve" },
  { value: "positioning", label: "Positioning" },
  { value: "inventories", label: "Inventories" },
  { value: "crops", label: "Crops" },
  { value: "balances", label: "Oil & Gas" },
] as const;
type WorkspaceTab = typeof TABS[number]["value"];

/** Where a tab FUT's --tab does not take lives: the curve and the oil and gas balances are functions of their own. */
const TAB_ELSEWHERE: Readonly<Record<string, string>> = {
  curve: "The curve is its own function: gloom fn CTM <root>.",
  balances: "Oil and gas balances: gloom fn JODI.",
  oilgas: "Oil and gas balances: gloom fn JODI.",
};

/**
 * FUT's report and shot open the workspace on one of its boards (`fn FUT --tab
 * inventories`): written to the tab's pane state, which the workspace opens
 * on, and to its setting, which sizes a shot and titles the window.
 */
const TAB_REPORT_OPTION: PaneReportOptionDef = {
  key: "tab",
  type: "enum",
  description: "Futures markets, EIA inventories, COT positioning or USDA crop balances. Crop reports list all crops unless one is named (FUT corn --tab crops).",
  values: [{ value: "markets" }, { value: "inventories" }, { value: "positioning" }, { value: "crops" }],
  example: "--tab inventories",
  exampleWithoutArgument: true,
  settingKey: "workspaceTab",
  pluginState: { pluginId: COMMODITIES_VIEW_STATE.workspace, key: TAB_STATE_KEY },
  invalidValueHint: (value) => TAB_ELSEWHERE[value.trim().toLowerCase().replace(/[^a-z]/g, "")] ?? null,
};

const CURVE_SURFACE = withPluginStateNamespace(COMMODITIES_VIEW_STATE.curve, FuturesCurvePane);
const COT_SURFACE = withPluginStateNamespace(COMMODITIES_VIEW_STATE.cot, CotPane);
const DOE_SURFACE = withPluginStateNamespace(COMMODITIES_VIEW_STATE.doe, DoePane);
const CROP_SURFACE = withPluginStateNamespace(COMMODITIES_VIEW_STATE.crops, CommodityBalancesPane);
const JODI_SURFACE = withPluginStateNamespace(COMMODITIES_VIEW_STATE.balances, JodiPane);

const SURFACES = {
  markets: FuturesPane,
  curve: CURVE_SURFACE,
  positioning: COT_SURFACE,
  inventories: DOE_SURFACE,
  crops: CROP_SURFACE,
  balances: JODI_SURFACE,
} satisfies Record<WorkspaceTab, ComponentType<PaneProps>>;

/** One workspace tab from one of the previous pane templates. */
function workspaceTemplate(
  template: PaneTemplateDef,
  tab: WorkspaceTab,
  options: { browse?: boolean; label?: string; description?: string; keywords?: string[] } = {},
): PaneTemplateDef {
  const routed = withCommandTab(template, tab);
  const createInstance = routed.createInstance;
  return {
    ...routed,
    paneId: COMMODITIES_ENERGY_PANE_ID,
    ...(options.label ? { label: options.label } : {}),
    ...(options.description ? { description: options.description } : {}),
    ...(options.keywords ? { keywords: [...new Set([...(routed.keywords ?? []), ...options.keywords])] } : {}),
    ...(routed.shortcut ? {
      shortcut: {
        ...routed.shortcut,
        ...(options.browse === false ? { showInBrowse: false } : {}),
      },
    } : {}),
    createInstance: (context: PaneTemplateContext, createOptions?: PaneTemplateCreateOptions) => {
      const requested = createInstance?.(context, createOptions);
      const existing = reusableWorkspace(context);
      // One window for every tab, titled by the tab it opens on: the old functions' titles (CFTC Positioning) would outlive their tab.
      const reuse = (instance: PaneTemplateInstanceConfig | null) => {
        if (!instance) return null;
        const commanded = createOptions?.arg?.trim() ? commandedInstance(tab, instance) : instance;
        return { ...commanded, instanceId: existing?.instanceId ?? commanded.instanceId,
          title: workspaceTitle(tab, mergedInstance(existing, commanded)) };
      };
      return requested instanceof Promise ? requested.then(reuse) : reuse(requested ?? {});
    },
  };
}

/**
 * A root the command names (`CTM VX`) is the curve's root: written over the one
 * the Markets board's search or pick left in the setting, which the body reads
 * before the command's params, so the window never draws XAZ under `CTM VX`.
 * Only a root the curve lists is written: a bare `CTM`, or one naming no root,
 * keeps the root the window shows.
 */
function commandedInstance(tab: WorkspaceTab, instance: PaneTemplateInstanceConfig): PaneTemplateInstanceConfig {
  const root = tab === "curve" ? normalizeCurveRoot(instance.params?.root) : null;
  return root ? { ...instance, settings: { ...instance.settings, root } } : instance;
}

/** The workspace as the command leaves it, the reused window's settings and params under the command's, which the title reads as the body does. */
function mergedInstance(existing: ReturnType<typeof reusableWorkspace>, instance: PaneTemplateInstanceConfig) {
  return {
    params: { ...existing?.params, ...instance.params },
    settings: { ...existing?.settings, ...instance.settings },
  };
}

function reusableWorkspace(context: PaneTemplateContext) {
  return context.layout.instances.find((instance) => instance.instanceId === context.focusedPaneId
    && instance.paneId === COMMODITIES_ENERGY_PANE_ID)
    ?? context.layout.instances.find((instance) => instance.paneId === COMMODITIES_ENERGY_PANE_ID);
}

function templateFor(module: PluginModule, id: string): PaneTemplateDef {
  const template = module.paneTemplates?.find((candidate) => candidate.id === id);
  if (!template) throw new Error(`Missing commodities workspace template: ${id}`);
  return template;
}

const futuresTemplate = templateFor(futuresModule, "futures-pane");
const curveTemplate = templateFor(futuresCurveModule, "futures-curve-pane");
const cotTemplate = templateFor(cotModule, "cot-cot");
const doeTemplate = templateFor(doeModule, "doe-pane");
const gasTemplate = templateFor(doeModule, "doe-gas-pane");
const cropsTemplate = templateFor(commodityBalancesModule, "commodity-balances-pane");
const jodiTemplate = templateFor(jodiModule, "jodi-pane");

const workspaceTemplates = [
  workspaceTemplate(futuresTemplate, "markets", {
    label: "Commodities & Energy",
    description: "Futures markets, curves, positioning, inventories, crop balances, and oil and gas balances.",
    keywords: ["commodities", "energy", "futures", "crude", "oil", "gas", "agriculture", "crops", "CFTC", "EIA", "balances"],
  }),
  workspaceTemplate(curveTemplate, "curve", { browse: false }),
  workspaceTemplate(cotTemplate, "positioning", { browse: false }),
  workspaceTemplate(doeTemplate, "inventories", { browse: false }),
  workspaceTemplate(gasTemplate, "inventories", { browse: false }),
  workspaceTemplate(cropsTemplate, "crops", { browse: false }),
  workspaceTemplate(jodiTemplate, "balances", { browse: false }),
];

/** Each tab's own function, the first template that opens it (FUT, CTM, COT, DOE, PSD, JODI): its `?` explains that tab. */
const TAB_FUNCTIONS = new Map<WorkspaceTab, string>();
for (const [template, tab] of [[futuresTemplate, "markets"], [curveTemplate, "curve"], [cotTemplate, "positioning"],
  [doeTemplate, "inventories"], [cropsTemplate, "crops"], [jodiTemplate, "balances"]] as const) {
  const prefix = template.shortcut?.prefix;
  if (prefix && !TAB_FUNCTIONS.has(tab)) TAB_FUNCTIONS.set(tab, prefix);
}

/** The tab a saved workspace shows: its last one, else the one it was opened on. */
function savedTab(pane: { settings?: Record<string, unknown>; params?: Record<string, string> }): WorkspaceTab {
  return (pane.settings?.workspaceTab ?? pane.params?.tab ?? "markets") as WorkspaceTab;
}

function activeSettings(context: PaneSettingsContext) {
  const selectedTab = savedTab({ settings: context.settings, params: context.pane.params });
  const pane = selectedTab === "markets" ? futuresModule.panes?.[0]
    : selectedTab === "curve" ? futuresCurveModule.panes?.[0]
      : null;
  if (!pane?.settings) return null;
  return typeof pane.settings === "function" ? pane.settings(context) : pane.settings;
}

function CommoditiesEnergyPane(props: PaneProps) {
  const [tab, setTab] = useCommandTab(
    COMMODITIES_ENERGY_PANE_ID,
    TAB_STATE_KEY,
    TABS.map(({ value }) => value),
    "markets",
  );
  const [settingsTab, setSettingsTab] = usePaneSettingValue<WorkspaceTab>("workspaceTab", "markets");
  const pane = usePaneInstance();
  usePaneTitle(workspaceTitle(tab, pane));
  const [mounted, setMounted] = useState<Set<WorkspaceTab>>(() => new Set([tab]));
  useEffect(() => {
    setMounted((current) => current.has(tab) ? current : new Set([...current, tab]));
    if (settingsTab !== tab) setSettingsTab(tab);
  }, [setSettingsTab, settingsTab, tab]);
  const onSelect = useCallback((value: string) => {
    const next = TABS.some((entry) => entry.value === value) ? value as WorkspaceTab : "markets";
    setTab(next);
    setSettingsTab(next);
  }, [setSettingsTab, setTab]);
  const { strip, rows } = usePaneTabs({ tabs: [...TABS], activeValue: tab, onSelect, focused: props.focused, dense: true });
  const bodyHeight = Math.max(1, props.height - rows);

  return (
    <Box width={props.width} height={props.height} flexDirection="column" overflow="hidden">
      {strip}
      {TABS.map(({ value }) => {
        if (!mounted.has(value)) return null;
        const Surface = SURFACES[value];
        const active = value === tab;
        return (
          <Box key={value} visible={active} height={bodyHeight} flexGrow={1} flexBasis={0} overflow="hidden">
            <RemoteUiShownScope shown={active}><PaneFooterScope active={active}>
              <NestedPaneTabs>
                <Surface {...props} height={bodyHeight} focused={props.focused && active} />
              </NestedPaneTabs>
            </PaneFooterScope></RemoteUiShownScope>
          </Box>
        );
      })}
    </Box>
  );
}

export const commoditiesEnergyModule: PluginModule = {
  panes: [{
    id: COMMODITIES_ENERGY_PANE_ID,
    name: "Commodities & Energy",
    icon: "C",
    component: CommoditiesEnergyPane,
    defaultPosition: "right",
    defaultMode: "floating",
    defaultFloatingSize: { width: 110, height: 32 },
    tableExport: true,
    reportOptions: [TAB_REPORT_OPTION],
    reportOptionsOnly: true,
    // The Markets tab is FUT's fixed board, every row of which a shot shows; the other tabs keep their height.
    shotFitsRows: (pane) => savedTab(pane) === "markets",
    settings: activeSettings,
    instanceTitle: (pane) => workspaceTitle(savedTab(pane), pane),
    helpFunction: (pane) => TAB_FUNCTIONS.get(savedTab(pane)) ?? null,
  }],
  paneTemplates: workspaceTemplates,
};
