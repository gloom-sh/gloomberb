import { buildFirstRunLayout } from "../components/onboarding/first-run-workspace";
import { oldResearchLayout, withResearchWorkspace } from "../layout/research-workspace";
import { starterFingerprint } from "../layout/starter-layout";
import { createDefaultConfig, type SavedLayout } from "../types/config";
import { fnv1aHex, stableStringify } from "../utils/hash";

// Generated from the v0.21.4 buildDesk catalog, with and without the Pro row.
// Freeze these signatures so a change to the catalog cannot turn an old
// installation into a set of edits. New setups record their actual fingerprints.
const oldDesks = new Map([
  ["Equities", ["632440dd"]], ["Options", ["8d79cdc8", "aa296419"]],
  ["Futures", ["d2abf4a0"]], ["Rates", ["3826fd25"]],
  ["FX & Macro", ["6738e890"]], ["Trading", ["a465983a"]],
]);

// The Home of installations before v0.21.8, with the Gloom Trending pane that
// has since been removed.
const OLD_HOME = "f2f39682";

// Ignore only the generated instance IDs, tab timestamps and initial
// company chosen from the portfolio. Preserve splits, bindings and settings.
function deskSignature(tab: SavedLayout) {
  const { instances } = tab.layout;
  const ids = new Map(instances.map((instance, i) => [instance.instanceId, "p" + i]));
  const binding = instances[0]?.binding;
  const company = instances[0]?.paneId === "ticker-research" && binding?.kind === "fixed" ? binding.symbol : null;
  const shape = JSON.parse(JSON.stringify(tab.layout, (key, value) => {
    if (key === "tabAt") return undefined;
    if (typeof value !== "string") return value;
    if (ids.has(value)) return ids.get(value);
    if (company && value === company) return "{company}";
    if (company && key === "id" && value.endsWith("-market-ohlcv-1")) return "{series}";
    return value;
  }));
  return fnv1aHex(stableStringify(shape));
}

const defaults = createDefaultConfig("");
const narrow = { width: 40, height: 24 };
const stock = [...defaults.layouts, ...withResearchWorkspace(defaults, narrow).layouts.slice(1)];

/** Before fingerprints, compare against the factory with its original
 * inputs. A shared pane alone says nothing about whether this is a starter. */
export function untouchedStarter(tab: SavedLayout, layout = tab.layout): boolean {
  if (tab.origin || tab.nameIsDefault === false) return false;
  const fingerprint = starterFingerprint(layout);
  if (layout.starterFingerprint) return fingerprint === layout.starterFingerprint;
  const matches = (entry: SavedLayout) => (tab.nameIsDefault || entry.name === tab.name
    || (tab.name === "Default" && entry.name === "Home"))
    && fingerprint === starterFingerprint(entry.layout);
  if (stock.some(matches)) return true;
  if (fingerprint === OLD_HOME && (tab.nameIsDefault || tab.name === "Home" || tab.name === "Default")) return true;
  if (oldDesks.get(tab.name)?.includes(deskSignature(tab))) return true;

  const [heatmap, list, chart] = layout.instances;
  if (chart?.binding?.kind !== "fixed") return false;
  const symbol = chart.binding.symbol;
  if (chart.instanceId === "ticker-detail:main") {
    if (fingerprint === starterFingerprint(oldResearchLayout(symbol))) return true;
    return [undefined, narrow].some(screen =>
      matches(withResearchWorkspace(defaults, screen, { symbol, tab: "overview" }).layouts[0]!));
  }
  if (heatmap?.instanceId !== "portfolio-list:home-heatmap") return false;
  const options = {
    symbol, portfolioId: String(heatmap.params?.collectionId), watchlistId: String(list?.params?.collectionId),
    hasPane: (id: string) => layout.instances.some(instance => instance.paneId === id),
  };
  // v0.19 put the gauge in a floating window before setup used a stack.
  const gauge = layout.instances.at(-1);
  if (layout.floating.length && (gauge?.instanceId === "fear-greed:home" || gauge?.instanceId === "world-indices:home")) {
    const home = buildFirstRunLayout({ ...options, holdings: true, hasPane: id => id !== gauge.paneId && options.hasPane(id) });
    const fear = gauge.paneId === "fear-greed";
    home.layout.instances.push({ instanceId: gauge.instanceId, paneId: gauge.paneId, binding: { kind: "none" } });
    home.layout.floating.push({ instanceId: gauge.instanceId, x: 9999, y: 9999, width: fear ? 46 : 60, height: fear ? 16 : 12 });
    return matches(home);
  }
  return [false, true].some(compact => [false, true].some(holdings =>
    matches(buildFirstRunLayout({ ...options, compact, holdings }))));
}
