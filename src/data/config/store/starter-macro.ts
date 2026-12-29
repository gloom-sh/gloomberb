import { markStarter, starterFingerprint } from "../../../layout/starter-layout";
import { isRecord } from "../../../utils/guards";
import { isLayoutConfig } from "../layout";
import { foldFixedIncomePaneLayout } from "./fold-panes";

// v0.21.9 shipped Macro after the fixed-income migration had already run.
// Only its original grid and phone stack qualify. Never recreate a closed pane.
const LEGACY_MACRO = new Set(["e6cde875", "6484e021"]);
// The same starters after the v27 fold. Their old name signature still expects credit-conditions.
const FOLDED_MACRO = new Set(["6cffcb40", "ac604994"]);

export function repairStarterMacro(saved: Record<string, unknown>): Record<string, unknown> {
  if (!Array.isArray(saved.layouts)) return saved;
  const layouts = saved.layouts.map((entry) => {
    if (!isRecord(entry) || entry.name !== "Macro" || entry.nameIsDefault === false || entry.origin) return entry;
    if (!isLayoutConfig(entry.layout)) return entry;
    const fingerprint = starterFingerprint(entry.layout);
    if (entry.layout.starterFingerprint && entry.layout.starterFingerprint !== fingerprint) return entry;
    if (entry.nameIsDefault === undefined && FOLDED_MACRO.has(fingerprint)) return { ...entry, nameIsDefault: true };
    if (!LEGACY_MACRO.has(fingerprint)) return entry;
    const { layout } = foldFixedIncomePaneLayout(entry.layout);
    return { ...entry, nameIsDefault: true, layout: entry.layout.starterFingerprint ? markStarter(layout) : layout };
  });
  return { ...saved, layouts };
}
