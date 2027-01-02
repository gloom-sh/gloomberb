import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import {
  Box,
  Text,
  useNativeRenderer,
  useUiCapabilities,
  type BoxRenderable,
  type InputRenderable,
} from "../../../../ui";
import { InlineQuickAddRow, ListView, MenuPopover, type ListViewItem } from "../../../../components/ui";
import { usePaneMenuItems } from "../../../../components";
import { getRenderableCellRect } from "../../../../components/chart/native/surface/visibility";
import { t, tf } from "../../../../i18n";
import { useAppLanguage } from "../../../../i18n/react";
import { useShortcut } from "../../../../react/input";
import { isPlainKey } from "../../../../utils/keyboard";
import { useAppInputCapture } from "../../../../state/app/input-capture";
import { useOptionalPaneInstanceId } from "../../../../state/app/context";
import { colors } from "../../../../theme/colors";
import type { ChartSpec } from "../../../../time-series/types";
import { getSharedRegistry } from "../../../registry";
import { MAX_CHART_COMPOSER_SERIES } from "./chart-spec";
import { appendCatalogSuggestion } from "./presets";
import { chartText } from "../../../../components/chart/chart-text";
import { chartMessage, chartWords, seriesDisplayName } from "./series-display";
import type { SeriesCatalogInstrument, SeriesCatalogSuggestion } from "./series-catalog";
import { useSeriesCatalogSuggestions } from "./use-series-catalog";
import { clampIndex } from "../../../../utils/math";
import { errorMessage } from "../../../../utils/errors";

const RETRY_SEARCH_ID = "\u0000retry-search";
const MAX_VISIBLE_SUGGESTIONS = 4;
const CHART_TOOLBAR_HEIGHT = 1;
const MINIMUM_CHART_HEIGHT = 4;
const QUICK_ADD_ROW_HEIGHT = 1;
const IDLE_QUICK_ADD_WIDTH = 14;
/** A pair's price row (`USDC-USD · Price (OHLCV)`) and its `Chart bars` fit whole. */
const ACTIVE_QUICK_ADD_WIDTH = 40;

interface ClosestElementLike {
  closest(selector: string): {
    getAttribute(name: string): string | null;
  } | null;
}

/** Blurs the field itself rather than going through the imperative handle, which only reaches the element it still owns. */
function releaseQuickAddFocus(quickAddId: string): void {
  const active = (globalThis as {
    document?: { activeElement?: { blur?: () => void } | null };
  }).document?.activeElement;
  if (!active || !isChartQuickAddMouseTarget(active, quickAddId)) return;
  active.blur?.();
}

function isChartQuickAddMouseTarget(target: unknown, quickAddId: string): boolean {
  if (!target || typeof target !== "object") return false;
  const candidate = target as Partial<ClosestElementLike> & {
    parentElement?: Partial<ClosestElementLike> | null;
  };
  const element = typeof candidate.closest === "function" ? candidate : candidate.parentElement;
  if (!element || typeof element.closest !== "function") return false;
  const root = element.closest("[data-gloom-chart-quick-add]");
  return root?.getAttribute("data-gloom-chart-quick-add") === quickAddId;
}

function defaultCatalogInstrument(spec: ChartSpec): SeriesCatalogInstrument {
  const security = spec.series.find((series) => series.source.kind === "security");
  const instrument = security?.source.kind === "security" ? security.source.instrument : undefined;
  const symbol = instrument?.symbol ?? "AAPL";
  const registry = getSharedRegistry();
  const saved = typeof registry?.getTicker === "function"
    ? registry.getTicker(symbol)
    : undefined;
  return {
    symbol,
    ...(instrument?.exchange
      ? { exchange: instrument.exchange }
      : saved?.metadata.exchange
        ? { exchange: saved.metadata.exchange }
        : {}),
    ...(saved?.metadata.name ? { name: saved.metadata.name } : {}),
  };
}

export function ChartSeriesQuickAdd({
  compact = false,
  spec,
  setSpec,
  focused,
  width,
  height,
  shortcutEnabled,
  shortcutBlocked,
  onActivatePane,
  onActiveChange,
  onWidthChange,
}: {
  spec: ChartSpec;
  setSpec: (spec: ChartSpec) => void;
  focused: boolean;
  width: number;
  height: number;
  shortcutEnabled: boolean;
  shortcutBlocked: boolean;
  onActivatePane: () => void;
  onActiveChange?: (active: boolean) => void;
  compact?: boolean;
  onWidthChange?: (width: number) => void;
}) {
  const domRenderer = useUiCapabilities().nativePaneChrome === true;
  const nativeRenderer = useNativeRenderer();
  const paneId = useOptionalPaneInstanceId();
  const quickAddId = useId();
  const inputRef = useRef<InputRenderable | null>(null);
  const drawerRef = useRef<BoxRenderable | null>(null);
  const commitLockRef = useRef(false);
  const blurTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const language = useAppLanguage();
  const [active, setActive] = useState(false);
  const [inputFocused, setInputFocused] = useState(false);
  const [query, setQuery] = useState("");
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const defaultInstrument = useMemo(() => defaultCatalogInstrument(spec), [spec]);
  const { suggestions, loading, error: searchError, retry } = useSeriesCatalogSuggestions({
    query,
    defaultInstrument,
    enabled: active,
  });
  const controlWidth = active
    ? Math.max(8, Math.min(ACTIVE_QUICK_ADD_WIDTH, width))
    : compact ? 4 : Math.max(8, Math.min(IDLE_QUICK_ADD_WIDTH, width));
  const drawerStatus = error
    ?? (loading && suggestions.length === 0
      ? t("Searching instruments...")
      : active && !searchError && query.trim().length > 0 && suggestions.length === 0
          ? t("No matching security or metric.")
          : null);
  const maximumDrawerHeight = Math.max(
    0,
    Math.min(
      MAX_VISIBLE_SUGGESTIONS,
      height - CHART_TOOLBAR_HEIGHT - MINIMUM_CHART_HEIGHT - QUICK_ADD_ROW_HEIGHT,
    ),
  );
  const drawerHeight = active
    ? Math.min(maximumDrawerHeight, drawerStatus ? 1 : suggestions.length + (searchError ? 1 : 0))
    : 0;
  const nativeSurfaceManager = nativeRenderer.nativeSurfaceManager;
  useAppInputCapture(inputFocused && focused);

  useEffect(() => {
    // Only terminal hosts draw kitty images the drawer has to cut out.
    if (!nativeSurfaceManager) return;
    const occluderId = `${quickAddId}:drawer`;
    if (domRenderer || drawerHeight <= 0 || !paneId || !drawerRef.current) {
      nativeSurfaceManager.removeLocalOccluder(occluderId);
      return;
    }

    const drawer = drawerRef.current as BoxRenderable & { onLifecyclePass?: (() => void) | null };
    const previousLifecyclePass = drawer.onLifecyclePass;
    const syncOccluder = () => {
      if (
        typeof drawer.x !== "number"
        || typeof drawer.y !== "number"
        || typeof drawer.width !== "number"
        || typeof drawer.height !== "number"
      ) {
        return;
      }
      nativeSurfaceManager.upsertLocalOccluder({
        id: occluderId,
        paneId,
        rect: getRenderableCellRect(drawer as Parameters<typeof getRenderableCellRect>[0]),
      });
    };
    const lifecyclePass = () => {
      previousLifecyclePass?.();
      syncOccluder();
    };
    drawer.onLifecyclePass = lifecyclePass;
    nativeRenderer.registerLifecyclePass(drawer);
    syncOccluder();
    const mountTimer = setTimeout(syncOccluder, 0);

    return () => {
      clearTimeout(mountTimer);
      nativeRenderer.unregisterLifecyclePass(drawer);
      if (drawer.onLifecyclePass === lifecyclePass) drawer.onLifecyclePass = previousLifecyclePass;
      nativeSurfaceManager.removeLocalOccluder(occluderId);
    };
  }, [domRenderer, drawerHeight, nativeRenderer, nativeSurfaceManager, paneId, quickAddId]);

  useEffect(() => {
    onActiveChange?.(inputFocused && focused);
  }, [focused, inputFocused, onActiveChange]);

  useEffect(() => {
    onWidthChange?.(controlWidth);
  }, [controlWidth, onWidthChange]);

  useEffect(() => {
    setSelectedIndex(0);
  }, [query]);

  // Plugin catalogs land after the securities: only pull a stranded cursor
  // back into range, so a row the user already moved to stays selected.
  // -1 is the retry row when a lookup failed. Suggestions retain their indices
  // when that row arrives, so an in-flight failure cannot change what Enter adds.
  const clampSelection = useCallback((index: number) => suggestions.length
    ? Math.min(suggestions.length - 1, Math.max(searchError ? -1 : 0, index))
    : -1, [searchError, suggestions.length]);
  useEffect(() => {
    setSelectedIndex(clampSelection);
  }, [clampSelection]);

  useEffect(() => {
    if (focused || !active) return;
    setActive(false);
    setInputFocused(false);
    inputRef.current?.blur?.();
  }, [active, focused]);

  useEffect(() => {
    if (!domRenderer) return;

    // Watch regardless of what state believes: the field can hold the document
    // focus after the state that tracks it has already moved on.
    const handleOutsideMouseDown = (event: globalThis.MouseEvent) => {
      if (isChartQuickAddMouseTarget(event.target, quickAddId)) return;
      releaseQuickAddFocus(quickAddId);
    };

    document.addEventListener("mousedown", handleOutsideMouseDown, true);
    return () => document.removeEventListener("mousedown", handleOutsideMouseDown, true);
  }, [domRenderer, quickAddId]);

  const cancelPendingBlur = useCallback(() => {
    if (blurTimerRef.current === null) return;
    clearTimeout(blurTimerRef.current);
    blurTimerRef.current = null;
  }, []);

  useEffect(() => cancelPendingBlur, [cancelPendingBlur]);

  // Writing the field programmatically comes back through onChange, which is
  // otherwise indistinguishable from a keystroke and re-arms what just closed.
  const clearingRef = useRef(false);
  const clearInput = useCallback(() => {
    clearingRef.current = true;
    setQuery("");
    inputRef.current?.editBuffer.setText?.("");
    inputRef.current?.setCursorOffset?.(0);
    queueMicrotask(() => {
      clearingRef.current = false;
    });
  }, []);

  const focusInput = useCallback(() => {
    cancelPendingBlur();
    onActivatePane();
    setActive(true);
    setInputFocused(true);
    onActiveChange?.(true);
    setError(null);
    queueMicrotask(() => inputRef.current?.focus?.());
  }, [cancelPendingBlur, onActivatePane, onActiveChange]);

  const commitSuggestion = useCallback((suggestion: SeriesCatalogSuggestion | undefined) => {
    if (!suggestion || commitLockRef.current) return;
    cancelPendingBlur();
    if (spec.series.length >= MAX_CHART_COMPOSER_SERIES) {
      setError(tf("Charts support up to {count} base series.", { count: MAX_CHART_COMPOSER_SERIES }));
      return;
    }
    let next: ChartSpec;
    try {
      next = appendCatalogSuggestion(spec, suggestion).spec;
    } catch (cause) {
      setError(chartMessage(errorMessage(cause)));
      return;
    }
    commitLockRef.current = true;
    queueMicrotask(() => {
      commitLockRef.current = false;
    });
    setSpec(next);
    clearInput();
    setSelectedIndex(0);
    setError(null);
    setActive(false);
    setInputFocused(false);
    onActiveChange?.(false);
    queueMicrotask(() => inputRef.current?.blur?.());
  }, [cancelPendingBlur, clearInput, onActiveChange, setSpec, spec]);

  const retrySearch = useCallback(() => {
    cancelPendingBlur();
    setInputFocused(true);
    queueMicrotask(() => inputRef.current?.focus?.());
    void retry();
  }, [cancelPendingBlur, retry]);
  const submit = useCallback(() => {
    if (selectedIndex < 0 && searchError) retrySearch();
    else commitSuggestion(suggestions[clampIndex(selectedIndex, suggestions.length, -1)]);
  }, [commitSuggestion, retrySearch, searchError, selectedIndex, suggestions]);
  const cancel = useCallback(() => {
    cancelPendingBlur();
    inputRef.current?.blur?.();
    clearInput();
    setActive(false);
    setInputFocused(false);
    onActiveChange?.(false);
    setError(null);
  }, [cancelPendingBlur, clearInput, onActiveChange]);

  useShortcut((event) => {
    if (!focused) return;
    if (!active) {
      if (isPlainKey(event, "n") && event.targetEditable !== true) {
        event.preventDefault?.();
        event.stopPropagation?.();
        focusInput();
      }
      return;
    }
    if (event.name === "escape") {
      event.preventDefault?.();
      event.stopPropagation?.();
      cancel();
    } else if (event.name === "up") {
      event.preventDefault?.();
      event.stopPropagation?.();
      setSelectedIndex((current) => clampSelection(current - 1));
    } else if (event.name === "down") {
      event.preventDefault?.();
      event.stopPropagation?.();
      setSelectedIndex((current) => clampSelection(current + 1));
    }
  }, {
    phase: "before",
    allowEditable: true,
    enabled: focused && !shortcutBlocked && (shortcutEnabled || active),
  });

  // The legend row shows only its placeholder, so the pane menu is where `n` shows.
  usePaneMenuItems(`chart-series-quick-add:${quickAddId}`, () => (
    shortcutEnabled && !active
      ? [{ id: "add-series", label: t("Add Series"), accelerator: "n", onSelect: focusInput }]
      : null
  ), [active, focusInput, language, shortcutEnabled]);

  const desktop = domRenderer;
  const quickAddRow = (
      <InlineQuickAddRow
        value={query}
        active={inputFocused}
        paneFocused={focused}
        width={controlWidth}
        rowWidth={controlWidth}
        placeholder={compact && !active ? "" : t("add series")}
        inputRef={inputRef}
        minInputWidth={compact && !active ? 0 : Math.max(4, controlWidth - 4)}
        maxInputWidth={Math.max(4, controlWidth - 4)}
        onFocusRequest={focusInput}
        onChange={(value) => {
          setQuery(value);
          setError(null);
          if (clearingRef.current) return;
          if (!active) setActive(true);
          if (!inputFocused) setInputFocused(true);
        }}
        onSubmit={submit}
        onFocus={() => {
          cancelPendingBlur();
          setInputFocused(true);
        }}
        onBlur={() => {
          setInputFocused(false);
          onActiveChange?.(false);
          cancelPendingBlur();
          blurTimerRef.current = setTimeout(() => {
            blurTimerRef.current = null;
            clearInput();
            setSelectedIndex(0);
            setError(null);
            setActive(false);
          }, 0);
        }}
        onCancel={cancel}
      />
  );

  const items = useMemo<ListViewItem[]>(() => [
    ...(searchError ? [{ id: RETRY_SEARCH_ID, label: chartMessage(searchError), detail: chartText("Retry"), color: colors.negative }] : []),
    ...suggestions.map((suggestion) => ({
      id: suggestion.id, label: seriesDisplayName(suggestion.label, language), description: chartWords(suggestion.description), detail: chartWords(suggestion.detail),
    })),
  ], [language, searchError, suggestions]);
  const selectedItemIndex = selectedIndex + (searchError ? 1 : 0);
  const activateItem = (id: string) => {
    if (id === RETRY_SEARCH_ID) retrySearch();
    else commitSuggestion(suggestions.find((suggestion) => suggestion.id === id));
  };

  return (
    <Box
      position="relative"
      width={controlWidth}
      height={1}
      flexShrink={0}
      overflow="visible"
      backgroundColor={colors.panel}
      zIndex={30}
      title={compact && !active ? t("Add Series") : undefined}
      data-gloom-role="chart-series-quick-add"
      data-gloom-chart-quick-add={quickAddId}
      data-gloom-focus-scope="chart-series-quick-add"
    >
      {desktop ? (
        // Desktop suggestions are the kit menu in the kit popover, like every
        // other dropdown; the input keeps focus and drives the highlight.
        <MenuPopover
          open={drawerHeight > 0}
          onOpenChange={(open) => { if (!open) cancel(); }}
          trigger={quickAddRow}
          focusOnOpen={false}
          label={t("Chart series suggestions")}
          minWidth={controlWidth * 8}
          closeOnSelect={false}
          highlightedId={items[selectedItemIndex]?.id ?? null}
          onHighlight={(id) => setSelectedIndex(id === RETRY_SEARCH_ID ? -1 : Math.max(0, suggestions.findIndex((suggestion) => suggestion.id === id)))}
          items={drawerStatus
            ? [{ id: "\u0000status", kind: "heading", label: drawerStatus }]
            : items.map((suggestion) => ({
              id: suggestion.id,
              label: suggestion.label,
              description: suggestion.description,
              hint: suggestion.detail,
            }))}
          onSelect={activateItem}
        />
      ) : quickAddRow}
      {!desktop && drawerHeight > 0 ? (
        <Box
          ref={drawerRef}
          position="absolute"
          left={0}
          top={1}
          width={controlWidth}
          height={drawerHeight}
          overflow="hidden"
          backgroundColor={colors.panel}
          zIndex={31}
          onMouseDown={(event: {
            preventDefault?: () => void;
            stopPropagation?: () => void;
          }) => {
            cancelPendingBlur();
            event.preventDefault?.();
            event.stopPropagation?.();
          }}
        >
          {drawerStatus ? (
            <Box
              width={controlWidth}
              height={1}
              paddingX={1}
              overflow="hidden"
              backgroundColor={colors.panel}
            >
              <Text fg={error ? colors.warning : colors.textDim}>{drawerStatus}</Text>
            </Box>
          ) : (
            <ListView
              items={items}
              selectedIndex={clampIndex(selectedItemIndex, items.length, -1)}
              height={drawerHeight}
              surface="plain"
              bgColor={colors.panel}
              scrollable={items.length > drawerHeight}
              // A scrollbar would take the rows' last column, where a press must add the row like the rest of it.
              scrollbar={false}
              rowGap={0}
              selectOnHover
              onSelect={(index) => setSelectedIndex(index - (searchError ? 1 : 0))}
              onActivate={(item) => activateItem(item.id)}
              remoteLabel="Chart series suggestions"
            />
          )}
        </Box>
      ) : null}
    </Box>
  );
}
