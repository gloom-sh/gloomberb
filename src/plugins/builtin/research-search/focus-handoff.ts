import { useEffect, useSyncExternalStore } from "react";
import { apiClient, type CloudSearchHit } from "../../../api-client";
import { confirmedCloudDisplayScope } from "../../../api-client/plan-access";
import type { PaneTemplateCreateOptions } from "../../../types/plugin";
import { PRIVATE_RESEARCH_SEARCH_PANE_ID, RESEARCH_SEARCH_TEMPLATE_ID } from "./model";

type FocusListener = (hit: CloudSearchHit) => void;

const pendingByPaneId = new Map<string, CloudSearchHit>();
const listenersByPaneId = new Map<string, Set<FocusListener>>();
const privateQueryListeners = new Set<(query: string) => void>();
let pendingPrivateQuery: { scope: string; query: string; expiresAt: number } | null = null;

export function openPrivateResearchSearch(
  openPane: (id: string, options: PaneTemplateCreateOptions) => void,
  query: string,
): void {
  const scope = confirmedCloudDisplayScope();
  if (!scope) return;
  pendingPrivateQuery = { scope, query: query.trim(), expiresAt: Date.now() + 30_000 };
  openPane(RESEARCH_SEARCH_TEMPLATE_ID, { values: { teamSearch: "true" } });
  for (const listener of privateQueryListeners) deliverPrivateQuery(listener);
}

function deliverPrivateQuery(listener: (query: string) => void): void {
  const query = takePrivateResearchQuery();
  if (query !== null) listener(query);
}

export function takePrivateResearchQuery(): string | null {
  const pending = pendingPrivateQuery;
  pendingPrivateQuery = null;
  return pending && pending.expiresAt >= Date.now() && pending.scope === confirmedCloudDisplayScope() ? pending.query : null;
}

const subscribeToUser = (listener: () => void) => apiClient.subscribeCurrentUser(listener);

export function usePrivateResearchScope(): string | null {
  return useSyncExternalStore(subscribeToUser, confirmedCloudDisplayScope, confirmedCloudDisplayScope);
}

export function usePrivateResearchQuery(paneId: string, listener: (query: string) => void): void {
  useEffect(() => {
    if (paneId !== PRIVATE_RESEARCH_SEARCH_PANE_ID) return;
    privateQueryListeners.add(listener);
    deliverPrivateQuery(listener);
    return () => { privateQueryListeners.delete(listener); };
  }, [paneId, listener]);
}

/**
 * Hands a hit to the pane that is about to show it. Opening a document from the
 * command bar creates the pane and names the document in one gesture, but the
 * two cannot be one call: pane creation is async and the hit is far too big to
 * push through pane settings, which are persisted and shared. So the request is
 * parked here until the pane mounts, and delivered directly if it already has.
 */
export function requestDocumentFocus(paneId: string, hit: CloudSearchHit): void {
  const listeners = listenersByPaneId.get(paneId);
  if (listeners && listeners.size > 0) {
    for (const listener of listeners) listener(hit);
    return;
  }
  pendingByPaneId.set(paneId, hit);
}

export function useDocumentFocusRequest(paneId: string, onFocus: FocusListener): void {
  useEffect(() => {
    const listeners = listenersByPaneId.get(paneId) ?? new Set<FocusListener>();
    listeners.add(onFocus);
    listenersByPaneId.set(paneId, listeners);

    const pending = pendingByPaneId.get(paneId);
    if (pending) {
      pendingByPaneId.delete(paneId);
      onFocus(pending);
    }

    return () => {
      listeners.delete(onFocus);
      if (listeners.size === 0) listenersByPaneId.delete(paneId);
    };
  }, [onFocus, paneId]);
}

export function resetDocumentFocusRequests(): void {
  pendingByPaneId.clear();
  listenersByPaneId.clear();
  privateQueryListeners.clear();
  pendingPrivateQuery = null;
}
