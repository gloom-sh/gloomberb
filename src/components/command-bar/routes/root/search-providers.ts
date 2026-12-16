import { useEffect, useMemo, useRef, useState } from "react";
import type { PluginRegistry } from "../../../../plugins/registry";
import type {
  CommandBarResultDef,
  CommandBarSearchContext,
  CommandBarSearchProvider,
} from "../../../../types/plugin";
import type { ResultItem } from "../../list/model";
import { logFailure } from "../../../../utils/log-failure";

const DEFAULT_MIN_QUERY_LENGTH = 3;
const DEFAULT_DEBOUNCE_MS = 300;
/** The corpus answers in well under a second; past this a provider is stuck, not slow. */
const DEFAULT_PROVIDER_TIMEOUT_MS = 8_000;
const PROVIDER_ROW_PREFIX = "search-provider:";

/** A row a plugin search provider contributed, as opposed to one the bar resolved itself. */
export function isProviderResultItem(item: Pick<ResultItem, "id">): boolean {
  return item.id.startsWith(PROVIDER_ROW_PREFIX);
}

/**
 * Whether a provider answers the text in the bar: free text, or text a code
 * claimed that the provider asked to keep hearing.
 */
function answersQuery(provider: CommandBarSearchProvider, claimedShortcut: string | null): boolean {
  if (!claimedShortcut) return true;
  return provider.shortcuts?.some((code) => code.trim().toUpperCase() === claimedShortcut) ?? false;
}

export function meetsMinQueryLength(provider: CommandBarSearchProvider, trimmedQuery: string): boolean {
  const min = provider.minQueryLength ?? DEFAULT_MIN_QUERY_LENGTH;
  if (trimmedQuery.length >= min) return true;
  // Two Han characters (e.g. 财报, 并购) carry a full topic term equivalent to three Latin letters.
  return min === DEFAULT_MIN_QUERY_LENGTH && trimmedQuery.length === 2 && /\p{Script=Han}/u.test(trimmedQuery);
}

function sortByPriority(providers: readonly CommandBarSearchProvider[]): CommandBarSearchProvider[] {
  return [...providers].sort((left, right) => (left.priority ?? 0) - (right.priority ?? 0));
}

export function getAvailableCommandBarSearchProviders(
  pluginRegistry: Pick<PluginRegistry, "commandBarSearchProviders" | "getCommandBarSearchProviderPluginId">,
  disabledPlugins: readonly string[],
): CommandBarSearchProvider[] {
  const disabledPluginIds = new Set(disabledPlugins);
  return [...pluginRegistry.commandBarSearchProviders.values()].filter((provider) => {
    const pluginId = pluginRegistry.getCommandBarSearchProviderPluginId(provider.id);
    return !pluginId || !disabledPluginIds.has(pluginId);
  });
}

/** Turns one provider row into a list row. */
function toProviderResultItem(
  provider: CommandBarSearchProvider,
  result: CommandBarResultDef,
  onExecuted: () => void,
): ResultItem {
  return {
    id: `${PROVIDER_ROW_PREFIX}${provider.id}:${result.id}`,
    label: result.label,
    detail: result.detail ?? "",
    category: result.category ?? provider.category,
    kind: "action",
    lines: result.lines,
    badge: result.badge,
    name: result.name,
    right: result.right,
    searchText: [result.label, result.detail ?? "", result.name ?? "", ...(result.keywords ?? [])].join(" "),
    disabled: result.disabled,
    action: async () => {
      if (result.disabled) return;
      await result.execute();
      onExecuted();
    },
  };
}

interface ProviderResults {
  /** The exact query these rows answer; anything else on screen is stale. */
  query: string;
  items: ResultItem[];
}

interface UseCommandBarSearchProvidersOptions {
  providers: readonly CommandBarSearchProvider[];
  query: string;
  /** False while a route is open or the venue list owns the query. */
  enabled: boolean;
  /**
   * The code that claimed the query (`CHAT`), upper case, or null for free
   * text. Only providers that list it among their `shortcuts` still answer.
   */
  claimedShortcut?: string | null;
  context: CommandBarSearchContext;
  onExecuted: () => void;
}

/**
 * Rows from providers that answer from memory (`match`), worked out as the bar
 * renders so they land with the keystroke instead of a frame behind it. A
 * provider that throws contributes nothing.
 */
function useProviderMatchItems({
  providers,
  query,
  enabled,
  claimedShortcut,
  context,
  onExecutedRef,
}: {
  providers: readonly CommandBarSearchProvider[];
  query: string;
  enabled: boolean;
  claimedShortcut: string | null;
  context: CommandBarSearchContext;
  onExecutedRef: { current: () => void };
}): ResultItem[] {
  return useMemo(() => {
    if (!enabled) return [];
    const trimmed = query.trim();
    return sortByPriority(providers).flatMap((provider) => {
      if (!provider.match || !answersQuery(provider, claimedShortcut) || !meetsMinQueryLength(provider, trimmed)) {
        return [];
      }
      let results: CommandBarResultDef[];
      try {
        results = provider.match(trimmed, context);
      } catch (error) {
        return logFailure("command-bar.search-providers", "Match command bar search provider failed", [])(error);
      }
      return results.map((result) => toProviderResultItem(provider, result, () => onExecutedRef.current()));
    });
  }, [claimedShortcut, context, enabled, onExecutedRef, providers, query]);
}

/**
 * Runs plugin search providers for the root list. Each provider debounces and
 * aborts on its own, answers are memoized for the life of the bar, and rows are
 * only ever added to the static list: a provider that fails, hangs, or answers
 * late leaves what the command bar already resolved exactly as it was. Every
 * provider settles: one that has not answered within its `timeoutMs` is
 * aborted and counts as empty, so the bar never keeps searching for it.
 * Providers that answer from memory skip all of that and come back as
 * `providerMatchItems`, for the bar to rank with its own matches.
 */
export function useCommandBarSearchProviders({
  providers,
  query,
  enabled,
  claimedShortcut = null,
  context,
  onExecuted,
}: UseCommandBarSearchProvidersOptions): {
  providerResultItems: ResultItem[];
  providerMatchItems: ResultItem[];
  providerSearching: boolean;
} {
  const [resultsByProvider, setResultsByProvider] = useState<Record<string, ProviderResults>>({});
  const [loadingProviderIds, setLoadingProviderIds] = useState<readonly string[]>([]);
  const cacheRef = useRef(new Map<string, CommandBarResultDef[]>());
  const timersRef = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  const abortsRef = useRef(new Map<string, AbortController>());
  /**
   * Query each provider has already been asked for. Rendered state lags a tick
   * behind, so reading it instead would let a re-render start a second request
   * for text that is already in flight.
   */
  const handledQueriesRef = useRef(new Map<string, string>());
  /** Read at request time only: selecting a ticker is not a new question. */
  const contextRef = useRef(context);
  contextRef.current = context;
  const onExecutedRef = useRef(onExecuted);
  onExecutedRef.current = onExecuted;

  useEffect(() => {
    const trimmed = query.trim();
    const cancel = (providerId: string) => {
      const timer = timersRef.current.get(providerId);
      if (timer) {
        clearTimeout(timer);
        timersRef.current.delete(providerId);
      }
      abortsRef.current.get(providerId)?.abort();
      abortsRef.current.delete(providerId);
      handledQueriesRef.current.delete(providerId);
    };
    const setLoading = (providerId: string, loading: boolean) => {
      setLoadingProviderIds((current) => {
        const isLoading = current.includes(providerId);
        if (loading === isLoading) return current;
        return loading ? [...current, providerId] : current.filter((id) => id !== providerId);
      });
    };
    const publish = (provider: CommandBarSearchProvider, forQuery: string, results: CommandBarResultDef[]) => {
      setResultsByProvider((current) => ({
        ...current,
        [provider.id]: {
          query: forQuery,
          items: results.map((result) => toProviderResultItem(
            provider,
            result,
            () => onExecutedRef.current(),
          )),
        },
      }));
    };

    const activeProviderIds = new Set(providers.map((provider) => provider.id));
    for (const providerId of [...handledQueriesRef.current.keys()]) {
      if (!activeProviderIds.has(providerId)) cancel(providerId);
    }

    for (const provider of providers) {
      if (
        !enabled
        || provider.match
        || !answersQuery(provider, claimedShortcut)
        || !meetsMinQueryLength(provider, trimmed)
      ) {
        cancel(provider.id);
        setLoading(provider.id, false);
        continue;
      }
      if (handledQueriesRef.current.get(provider.id) === trimmed) continue;

      cancel(provider.id);
      handledQueriesRef.current.set(provider.id, trimmed);

      const cached = cacheRef.current.get(`${provider.id}\n${trimmed}`);
      if (cached) {
        setLoading(provider.id, false);
        publish(provider, trimmed, cached);
        continue;
      }

      setLoading(provider.id, true);
      timersRef.current.set(provider.id, setTimeout(() => {
        timersRef.current.delete(provider.id);
        const controller = new AbortController();
        abortsRef.current.set(provider.id, controller);
        void (async () => {
          let deadline: ReturnType<typeof setTimeout> | undefined;
          // Ends the wait on the deadline, and on an abort, so a provider that
          // ignores its signal does not hold the request for the full deadline.
          const timedOut = new Promise<null>((resolve) => {
            deadline = setTimeout(() => resolve(null), provider.timeoutMs ?? DEFAULT_PROVIDER_TIMEOUT_MS);
            controller.signal.addEventListener("abort", () => resolve(null), { once: true });
          });
          try {
            const results = await Promise.race([
              provider.provide(trimmed, contextRef.current, controller.signal),
              timedOut,
            ]);
            if (controller.signal.aborted) return;
            if (!results) {
              // A provider that never answers is a provider with nothing to
              // say: the bar stops searching for it, and what it sends later is
              // dropped. Nothing is memoized, so a later visit to the text asks again.
              controller.abort();
              publish(provider, trimmed, []);
              return;
            }
            cacheRef.current.set(`${provider.id}\n${trimmed}`, results);
            publish(provider, trimmed, results);
          } catch {
            // A provider is an extra, never a precondition: its failure leaves
            // the rows the command bar resolved locally untouched.
            if (controller.signal.aborted) return;
            publish(provider, trimmed, []);
          } finally {
            clearTimeout(deadline);
            if (abortsRef.current.get(provider.id) === controller) {
              abortsRef.current.delete(provider.id);
              setLoading(provider.id, false);
            }
          }
        })();
      }, provider.debounceMs ?? DEFAULT_DEBOUNCE_MS));
    }
  }, [claimedShortcut, enabled, providers, query]);

  useEffect(() => () => {
    for (const timer of timersRef.current.values()) clearTimeout(timer);
    timersRef.current.clear();
    for (const controller of abortsRef.current.values()) controller.abort();
    abortsRef.current.clear();
  }, []);

  const providerResultItems = useMemo(() => {
    const trimmed = query.trim();
    if (!enabled) return [];
    return sortByPriority(providers).flatMap((provider) => {
      if (provider.match || !answersQuery(provider, claimedShortcut)) return [];
      const results = resultsByProvider[provider.id];
      return results?.query === trimmed ? results.items : [];
    });
  }, [claimedShortcut, enabled, providers, query, resultsByProvider]);

  const providerMatchItems = useProviderMatchItems({
    providers,
    query,
    enabled,
    claimedShortcut,
    context,
    onExecutedRef,
  });

  const providerSearching = enabled && providers.some((provider) => loadingProviderIds.includes(provider.id));

  return { providerResultItems, providerMatchItems, providerSearching };
}
