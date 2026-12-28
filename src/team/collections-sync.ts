import { logFailure } from "../utils/log-failure";
import { useEffect, useRef, useSyncExternalStore } from "react";
import {
  apiClient,
  type TeamCollection,
  type TeamCollectionEvent,
  type TeamCollectionItem,
} from "../api-client";
import { getVerifiedCloudSession, subscribeVerifiedCloudSession } from "../api-client/verified-session";
import type { AppTickerRepositoryPort } from "../core/app-service-ports";
import type { AppAction, AppState } from "../core/state/app/types";
import { useAppDispatch, useAppGetState, useAppSelector } from "../state/app/context";
import { UnreadRows } from "../sync/unread-rows";
import { debugLog } from "../utils/debug-log";
import {
  applyMembership,
  blankTickerRecord,
  diffMembership,
  localMembership,
  parseCollectionRef,
  reconcileConfigCollections,
  teamCollectionLocalId,
} from "./collections";
import { teamStore } from "./store";
import { errorMessage } from "../utils/errors";

export interface TeamCollectionsHost {
  dispatch: (action: AppAction) => void;
  getState: () => AppState;
  persistConfig: (config: AppState["config"]) => void;
  tickerRepository: AppTickerRepositoryPort;
}

type TeamCollectionsClient = Pick<typeof apiClient,
  "listTeamCollections" | "getTeamCollection" | "putTeamCollectionItem" | "removeTeamCollectionItem"
>;

const OUTBOUND_DEBOUNCE_MS = 400;
const teamsLog = debugLog.createLogger("teams");

export function createTeamCollectionsSync(
  { dispatch, getState, persistConfig, tickerRepository }: TeamCollectionsHost,
  signal: AbortSignal,
  client: TeamCollectionsClient = apiClient,
) {
  const known = new Map<string, Map<string, TeamCollectionItem>>();
  const knownCollections = new Map<string, TeamCollection>();
  let applying = false;
  const isCurrent = () => !signal.aborted;
  // A stored row missing after startup is neither a team removal nor safe to replace on pull.
  const unreadRows = () => UnreadRows.in(tickerRepository, () => getState().tickers.keys());

  const applyItem = async (
    unread: UnreadRows, collection: TeamCollection, symbol: string, exchange: string, item: TeamCollectionItem | null,
  ) => {
    if (!isCurrent() || unread.has(symbol)) return;
    const localId = teamCollectionLocalId(collection.teamId, collection.id);
    let ticker = getState().tickers.get(symbol) ?? (await tickerRepository.loadTicker(symbol));
    if (!isCurrent()) return;
    if (!ticker) {
      if (!item) return;
      ticker = await tickerRepository.createTicker(blankTickerRecord(symbol, exchange, collection.currency ?? "USD").metadata);
      if (!isCurrent()) return;
    }
    const next = applyMembership(ticker, localId, collection.kind, item, collection.currency ?? "USD");
    if (!next) return;
    await tickerRepository.saveTicker(next);
    if (isCurrent()) dispatch({ type: "UPDATE_TICKER", ticker: next });
  };

  const applyCollections = async (teamIds: string[], collections: TeamCollection[]) => {
    if (!isCurrent()) return;
    applying = true;
    try {
      const unread = await unreadRows();
      if (!isCurrent()) return;
      const state = getState();
      const nextConfig = reconcileConfigCollections(state.config, teamIds, collections);
      if (nextConfig !== state.config) {
        dispatch({ type: "SET_CONFIG", config: nextConfig });
        persistConfig(nextConfig);
      }
      // Collections that disappeared upstream release their local members.
      for (const [localId, previous] of knownCollections) {
        if (collections.some((entry) => teamCollectionLocalId(entry.teamId, entry.id) === localId)) continue;
        if (!teamIds.includes(previous.teamId)) continue;
        for (const [symbol] of localMembership(getState().tickers, localId, previous.kind)) {
          await applyItem(unread, previous, symbol, "", null);
          if (!isCurrent()) return;
        }
        knownCollections.delete(localId);
        known.delete(localId);
      }
      for (const collection of collections) {
        const localId = teamCollectionLocalId(collection.teamId, collection.id);
        knownCollections.set(localId, collection);
        const detail = await client.getTeamCollection(collection.teamId, collection.id, signal).catch(logFailure("team.collections-sync", "Loading a team collection failed", null));
        if (!isCurrent()) return;
        if (!detail) continue;
        const items = new Map(detail.items.map((item) => [item.symbol, item]));
        known.set(localId, items);
        for (const item of detail.items) {
          await applyItem(unread, collection, item.symbol, item.exchange, item);
          if (!isCurrent()) return;
        }
        for (const [symbol] of localMembership(getState().tickers, localId, collection.kind)) {
          if (!items.has(symbol)) await applyItem(unread, collection, symbol, "", null);
          if (!isCurrent()) return;
        }
      }
    } finally {
      applying = false;
    }
  };

  const pullCollections = async (requestedTeamIds: readonly string[]) => {
    if (!isCurrent()) return;
    const lists = await Promise.all(requestedTeamIds.map((teamId) => client.listTeamCollections(teamId, signal).catch(logFailure("team.collections-sync", "Listing team collections failed", null))));
    // A team whose list failed is left out of this refresh, not read as an empty list:
    // its collections, members and config entries stay as they were until a refresh succeeds.
    const teamIds: string[] = [];
    const collections: TeamCollection[] = [];
    requestedTeamIds.forEach((teamId, index) => {
      const list = lists[index];
      if (!list) return;
      teamIds.push(teamId);
      collections.push(...list);
    });
    await applyCollections(teamIds, collections);
  };

  const applyEvent = async (event: TeamCollectionEvent) => {
    if (!isCurrent()) return;
    if (event.change === "created" || event.change === "updated") {
      knownCollections.set(teamCollectionLocalId(event.teamId, event.collection.id), event.collection);
      const all = [...knownCollections.values()].filter((entry) => entry.teamId === event.teamId);
      applying = true;
      try {
        const state = getState();
        const nextConfig = reconcileConfigCollections(state.config, [event.teamId], all);
        if (nextConfig !== state.config) {
          dispatch({ type: "SET_CONFIG", config: nextConfig });
          persistConfig(nextConfig);
        }
      } finally {
        applying = false;
      }
      if (event.change === "created") known.set(teamCollectionLocalId(event.teamId, event.collection.id), new Map());
      return;
    }
    if (event.change === "deleted") {
      const localId = teamCollectionLocalId(event.teamId, event.collectionId);
      const previous = knownCollections.get(localId);
      if (!previous) return;
      const remaining = [...knownCollections.values()].filter((entry) => entry.teamId === event.teamId && entry.id !== event.collectionId);
      await applyCollections([event.teamId], remaining);
      return;
    }
    const localId = teamCollectionLocalId(event.teamId, event.collectionId);
    const collection = knownCollections.get(localId);
    if (!collection) return;
    const items = known.get(localId) ?? new Map<string, TeamCollectionItem>();
    known.set(localId, items);
    applying = true;
    try {
      const unread = await unreadRows();
      if (!isCurrent()) return;
      if (event.change === "item-removed") {
        items.delete(event.item.symbol);
        await applyItem(unread, collection, event.item.symbol, event.item.exchange, null);
      } else {
        items.set(event.item.symbol, event.item);
        await applyItem(unread, collection, event.item.symbol, event.item.exchange, event.item);
      }
    } finally {
      applying = false;
    }
  };

  const pushOutbound = async () => {
    if (applying || !isCurrent() || !known.size) return;
    const unread = await unreadRows();
    if (applying || !isCurrent()) return;
    for (const [localId, collection] of knownCollections) {
      const ref = parseCollectionRef(localId);
      if (ref.scope !== "team") continue;
      const items = known.get(localId);
      if (!items) continue;
      const local = localMembership(getState().tickers, localId, collection.kind);
      const diff = diffMembership(local, items);
      for (const entry of diff.add) {
        if (unread.has(entry.symbol)) continue;
        const ticker = local.get(entry.symbol)?.ticker;
        if (!isCurrent()) return;
        try {
          const item = await client.putTeamCollectionItem(collection.teamId, collection.id, {
            symbol: entry.symbol,
            exchange: ticker?.metadata.exchange ?? null,
            // A holding's purchase date and the rate its cost was bought at go with its count.
            ...(collection.kind === "portfolio" ? { quantity: entry.quantity, ...entry.terms } : {}),
          }, signal);
          if (isCurrent()) items.set(item.symbol, item);
        } catch (error) {
          teamsLog.error("Could not add to a team collection", { symbol: entry.symbol, error: errorMessage(error) });
        }
      }
      for (const symbol of diff.remove) {
        if (unread.has(symbol)) continue;
        if (!isCurrent()) return;
        const item = items.get(symbol);
        try {
          await client.removeTeamCollectionItem(collection.teamId, collection.id, symbol, item?.exchange ?? "", signal);
          if (isCurrent()) items.delete(symbol);
        } catch (error) {
          teamsLog.error("Could not remove from a team collection", { symbol, error: errorMessage(error) });
        }
      }
    }
  };

  return { pullCollections, applyEvent, pushOutbound };
}

/** Keeps team watchlists and paper portfolios in step with the server at the item level. */
export function useTeamCollectionsSync({ persistConfig, tickerRepository, enabled }: Omit<TeamCollectionsHost, "dispatch" | "getState"> & { enabled: boolean }): void {
  const dispatch = useAppDispatch();
  const getState = useAppGetState();
  const tickers = useAppSelector((state) => state.tickers);
  const session = useSyncExternalStore(subscribeVerifiedCloudSession, getVerifiedCloudSession);
  const syncRef = useRef<ReturnType<typeof createTeamCollectionsSync> | null>(null);
  useEffect(() => {
    if (!enabled || !session) return;
    const lifetime = new AbortController();
    const sync = createTeamCollectionsSync(
      { dispatch, getState, persistConfig, tickerRepository },
      AbortSignal.any([session.signal, lifetime.signal]),
    );
    syncRef.current = sync;
    let teamKey: string;
    const refresh = () => {
      const teamIds = teamStore.getSnapshot().teams.map(({ id }) => id);
      teamKey = teamIds.join(",");
      sync.pullCollections(teamIds).catch(logFailure("team.collections-sync", "Refreshing team collections failed"));
    };
    refresh();
    const unsubscribeUser = apiClient.subscribeCurrentUser(refresh);
    const unsubscribeTeams = teamStore.subscribe(() => {
      if (teamStore.getSnapshot().teams.map(({ id }) => id).join(",") !== teamKey) refresh();
    });
    const unsubscribeEvents = apiClient.subscribeCloudEvent("collection.updated", (data) => {
      sync.applyEvent(data as TeamCollectionEvent).catch(logFailure("team.collections-sync", "Applying a team collection event failed"));
    });
    return () => {
      lifetime.abort();
      syncRef.current = null;
      unsubscribeUser();
      unsubscribeTeams();
      unsubscribeEvents();
    };
  }, [dispatch, enabled, getState, persistConfig, session, tickerRepository]);

  useEffect(() => {
    const sync = syncRef.current;
    if (!sync) return;
    const timer = setTimeout(() => {
      sync.pushOutbound().catch(logFailure("team.collections-sync", "Sending team collection edits failed"));
    }, OUTBOUND_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [dispatch, enabled, getState, persistConfig, session, tickerRepository, tickers]);
}
