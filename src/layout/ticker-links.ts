import { resolveInstrumentForPane } from "../core/state/app/instrument";
import { resolveTickerForPane } from "../core/state/app/layout";
import type { AppState } from "../core/state/app/types";
import { updatePaneInstance } from "../pane-settings";
import { findPaneInstance, TICKER_RESEARCH_PANE_ID, type LayoutConfig, type PaneInstanceConfig } from "../types/config";
import type { PaneDef } from "../types/plugin";
import { followBindingReaches, linkFollower, paneTitleMnemonic, pinFollowingPane } from "./pane-follow";
import { isPaneDetached, isPaneInLayout } from "./pane-manager";
import { canFollowTickerSource, isTickerLinkPeer } from "./ticker-navigation";

interface TickerLinkAction {
  kind: "link" | "unlink";
  sourceInstanceId: string;
  source: { instance: PaneInstanceConfig; def: PaneDef } | null;
  apply: () => LayoutConfig;
}

/** Link edits available from the pane menu, also used by remote control. */
export function tickerLinkActions({
  instance,
  layout,
  panes,
  state,
}: {
  instance: PaneInstanceConfig;
  layout: LayoutConfig;
  panes: ReadonlyMap<string, PaneDef>;
  state: AppState;
}): TickerLinkAction[] {
  if (!isPaneInLayout(layout, instance.instanceId) || isPaneDetached(layout, instance.instanceId)) return [];
  const research = instance.paneId === TICKER_RESEARCH_PANE_ID;
  // A chart that gained a comparison while linked can still be unlinked, but not linked again.
  const followerType = research || !!panes.get(instance.paneId)?.tickerFollower;
  if (!followerType) return [];
  const linkable = research || canFollowTickerSource(instance, panes);

  const sourceInstanceId = instance.binding?.kind === "follow" ? instance.binding.sourceInstanceId : null;
  const sourcePaneId = (id: string) => findPaneInstance(layout, id)?.paneId;
  const withMnemonic = (current: PaneInstanceConfig) => {
    const mnemonic = research ? null : paneTitleMnemonic(current.title);
    return mnemonic ? { ...current, title: mnemonic } : current;
  };
  const unlink = (symbol: string) => {
    const contract = resolveInstrumentForPane(state, instance.instanceId)?.instrument;
    return updatePaneInstance(layout, instance.instanceId, (current) =>
      pinFollowingPane(withMnemonic(current), symbol, contract, {
        sourcePaneId: sourceInstanceId ? sourcePaneId(sourceInstanceId) : undefined,
      }));
  };
  const link = (nextSourceId: string): LayoutConfig => ({
    ...layout,
    instances: layout.instances.map((current) => {
      if (current.instanceId === instance.instanceId) {
        // The stored title drops its ticker ("OMON AAPL" to "OMON"); the header adds the live one.
        return linkFollower(withMnemonic(current), nextSourceId);
      }
      // Ticker Research keeps one follower per source, so Enter on a source row has one target.
      if (
        !research
        || current.paneId !== TICKER_RESEARCH_PANE_ID
        || current.binding?.kind !== "follow"
        || current.binding.sourceInstanceId !== nextSourceId
      ) return current;
      // The pane it displaces follows the source again once this one leaves it.
      return pinFollowingPane(current, resolveTickerForPane(state, current.instanceId), undefined, {
        auto: true,
        sourcePaneId: sourcePaneId(nextSourceId),
      });
    }),
  });

  const actions: TickerLinkAction[] = [];
  // A source in another desktop window is not in this layout to list; the link can still be cut.
  if (sourceInstanceId && !findPaneInstance(layout, sourceInstanceId)) {
    const symbol = resolveTickerForPane(state, instance.instanceId);
    if (symbol) actions.push({ kind: "unlink", sourceInstanceId, source: null, apply: () => unlink(symbol) });
  }
  for (const candidate of layout.instances) {
    const candidateId = candidate.instanceId;
    if (candidateId === instance.instanceId || !isPaneInLayout(layout, candidateId)) continue;
    const def = panes.get(candidate.paneId);
    if (!def) continue;
    const list = def.tickerSource === true;
    const peer = isTickerLinkPeer(candidate, panes);
    if (!list && !peer) continue;
    if (candidateId !== sourceInstanceId && followBindingReaches(layout, candidateId, instance.instanceId)) continue;
    if (peer && !list && !resolveTickerForPane(state, candidateId)) continue;
    const source = { instance: candidate, def };
    if (candidateId !== sourceInstanceId) {
      if (linkable) actions.push({ kind: "link", sourceInstanceId: candidateId, source, apply: () => link(candidateId) });
    } else {
      // Unlink only once a symbol resolves: pinned to nothing, the pane would only be empty.
      const symbol = resolveTickerForPane(state, instance.instanceId);
      if (symbol) actions.push({ kind: "unlink", sourceInstanceId: candidateId, source, apply: () => unlink(symbol) });
    }
  }
  return actions;
}
