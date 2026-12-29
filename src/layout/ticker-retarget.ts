import {
  findPaneInstance,
  TICKER_RESEARCH_PANE_ID,
  type LayoutConfig,
  type PaneBinding,
  type PaneInstanceConfig,
} from "../types/config";
import type { BrokerContractRef, TickerListingRef } from "../types/instrument";
import type { PaneDef } from "../types/plugin";
import { tickerInstrumentLabel } from "../tickers/instrument-label";
import { awaitsTicker, pinnedTitle, userUnlinkedFrom } from "./pane-follow";
import { isPaneInLayout } from "./pane-manager";
import { isTickerLinkPeer } from "./ticker-navigation";

/*
 * Ticker search (the backtick, or a click on the ticker in a pane's header) changes what the focused
 * pane shows rather than opening another pane, whenever that pane shows one ticker: Ticker Research, or a pane flagged `tickerFollower` (OMON, G of one security, FA).
 */

/** The pane whose ticker search changes when `paneId` has the focus, or null to open a pane instead. */
export function resolveTickerRetargetPane(
  layout: LayoutConfig,
  paneId: string | null | undefined,
  panes: ReadonlyMap<string, PaneDef>,
): PaneInstanceConfig | null {
  const focused = paneId ? findPaneInstance(layout, paneId) : undefined;
  if (!focused || !isPaneInLayout(layout, focused.instanceId) || !isTickerLinkPeer(focused, panes)) return null;
  let root = focused;
  const seen = new Set([root.instanceId]);
  while (root.binding?.kind === "follow") {
    const source = findPaneInstance(layout, root.binding.sourceInstanceId);
    if (!source || seen.has(source.instanceId) || !isTickerLinkPeer(source, panes)) break;
    seen.add(source.instanceId);
    root = source;
  }
  // Unbound, a pane that is not waiting for a ticker shows something else (INS alone is the market's buying).
  const unbound = !root.binding || root.binding.kind === "none";
  return unbound && !awaitsTicker(root) ? null : root;
}

export interface TickerRetargetSelection {
  instrument?: BrokerContractRef | null;
  listing?: TickerListingRef;
}

/**
 * The layout with `target` (from `resolveTickerRetargetPane`) pinned on `symbol`. A saved row's key need not
 * read as its listing (VOD on LSE, `VOD:LSE:LSE`), so `listingKey` names it for what the pane draws of it.
 */
export function retargetTickerPane(
  layout: LayoutConfig,
  target: PaneInstanceConfig,
  symbol: string,
  options: TickerRetargetSelection & { previous: string | null; paneDef?: PaneDef; listingKey?: string },
): LayoutConfig {
  const { instrument, listing, previous, paneDef, listingKey = symbol } = options;
  const binding: PaneBinding = {
    kind: "fixed",
    symbol,
    // Only a broker contract is kept, as `pinFollowingPane` keeps it: a public pick's `null` would
    // stop `T AAPL` finding this pane again, since reuse tells null and unspecified contracts apart.
    ...(instrument ? { instrument } : {}),
    ...(listing ? { listing } : {}),
  };
  const research = target.paneId === TICKER_RESEARCH_PANE_ID;
  const title = research ? tickerInstrumentLabel(symbol, instrument) : pinnedTitle(target, symbol);
  const unlinkedFrom = userUnlinkedFrom(target, layout);
  const pinned: PaneInstanceConfig = { ...target, binding, ...(title ? { title } : {}), ...(unlinkedFrom ? { unlinkedFrom } : {}) };
  const next = paneDef?.retargetTicker?.(pinned, listingKey, previous) ?? pinned;
  return {
    ...layout,
    instances: layout.instances.map((instance) => (instance.instanceId === target.instanceId ? next : instance)),
  };
}
