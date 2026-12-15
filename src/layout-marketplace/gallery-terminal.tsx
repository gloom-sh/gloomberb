import { useCallback, useEffect, useMemo, useRef } from "react";
import { matchesNavigationKey, useKeybindings } from "../app/keybindings";
import { useSearchFocusUp } from "../components/input-search-bar";
import { Box, Text, TextAttributes, type InputRenderable } from "../ui";
import { InputSearchBar } from "../components";
import { ListView, type ListViewItem } from "../components/ui/list-view";
import { pageCursorTarget } from "../components/ui/page-cursor";
import { useShortcut, useViewport } from "../react/input";
import { useThemeColors } from "../theme/theme-context";
import { truncateToDisplayWidth } from "../utils/format";
import { isPlainKey } from "../utils/keyboard";
import { t, tf } from "../i18n";
import type { GallerySearchState, LayoutGalleryController } from "./gallery";
import {
  describeArrangement,
  formatPublishedAt,
  summarizeLayoutPanes,
  type GalleryEntry,
} from "./model";
import { linkedLayoutMarker } from "./linked";

const DETAILS_WIDTH = 42;

interface GalleryRow extends ListViewItem {
  entry: GalleryEntry | null;
  action?: () => void;
}

function discoverStatusRow(controller: LayoutGalleryController): GalleryRow | null {
  if (!controller.signedIn) {
    return {
      id: "discover:login",
      label: "Log in to browse community layouts",
      detail: "Open login",
      entry: null,
      action: controller.requestSignIn,
    };
  }
  switch (controller.discover.state.status) {
    case "idle":
    case "loading":
      return { id: "discover:loading", label: "Loading community layouts…", disabled: true, entry: null };
    case "error":
      return {
        id: "discover:retry",
        label: "Retry Discover",
        detail: controller.discover.state.error,
        entry: null,
        action: controller.discover.refresh,
      };
    default:
      return controller.community.length === 0
        ? { id: "discover:empty", label: "No community layouts yet", disabled: true, entry: null }
        : null;
  }
}

export function LayoutGalleryTerminal({
  controller,
  search,
  dialogOpen,
  focused,
  width,
  height,
}: {
  controller: LayoutGalleryController;
  /** Search focus lives with the gallery, whose `/` key focuses it. */
  search: GallerySearchState;
  dialogOpen: boolean;
  focused: boolean;
  width?: number;
  height?: number;
}) {
  const colors = useThemeColors();
  const viewport = useViewport();
  const paneWidth = width ?? viewport.width;
  const paneHeight = height ?? viewport.height;
  const detailsWidth = Math.min(DETAILS_WIDTH, Math.max(28, Math.floor(paneWidth * 0.42)));
  const inputRef = useRef<InputRenderable | null>(null);
  const searchFocused = search.active;
  const {
    activate: activateLayout,
    community,
    install: installLayout,
    owned,
    select,
    selectedId,
    teamSections,
    teamLayouts,
  } = controller;
  const discoverStatus = discoverStatusRow(controller);

  const rows = useMemo<GalleryRow[]>(() => {
    const built: GalleryRow[] = [
      {
        id: "heading:owned",
        label: tf("YOUR LAYOUTS ({count})", { count: String(owned.length) }),
        disabled: true,
        entry: null,
      },
      ...owned.map((entry): GalleryRow => ({
        id: entry.id,
        label: `${entry.team ? `${entry.team.shortName}· ` : ""}${entry.displayName ?? entry.name}${linkedLayoutMarker(entry.linked ?? null)}${entry.active ? " ●" : ""}`,
        right: entry.linked
          ? `r${entry.revision ?? "?"}${entry.linked.updateAvailable ? ` → r${entry.linked.updateAvailable}` : ""}`
          : describeArrangement(entry.layout),
        current: entry.active,
        entry,
      })),
      ...teamSections.flatMap(({ team, entries }): GalleryRow[] => [
        {
          id: `heading:team:${team.id}`,
          label: tf("{team} ({count})", { team: `${team.shortName}· ${team.name.toUpperCase()}`, count: String(entries.length) }),
          disabled: true,
          entry: null,
        },
        ...(teamLayouts.state.status === "error" && entries.length === 0
          ? [{ id: `team:${team.id}:retry`, label: "Retry", detail: teamLayouts.state.error, entry: null, action: teamLayouts.refresh }]
          : teamLayouts.state.status === "loading" && entries.length === 0
            ? [{ id: `team:${team.id}:loading`, label: "Loading team layouts…", disabled: true, entry: null }]
            : entries.length === 0
              ? [{ id: `team:${team.id}:empty`, label: "No team layouts yet.", disabled: true, entry: null }]
              : entries.map((entry): GalleryRow => ({
                  id: entry.id,
                  label: `${entry.displayName ?? entry.name}${entry.index !== null ? " (open)" : ""}`,
                  detail: entry.author ?? "",
                  right: `r${entry.revision ?? 1} · ${formatPublishedAt(entry.publishedAt ?? "")}`,
                  entry,
                }))),
      ]),
      {
        id: "heading:discover",
        label: tf("DISCOVER ({count})", { count: String(community.length) }),
        disabled: true,
        entry: null,
      },
    ];
    if (discoverStatus) built.push(discoverStatus);
    for (const entry of community) {
      built.push({
        id: entry.id,
        label: entry.displayName ?? entry.name,
        detail: entry.author ?? "",
        right: describeArrangement(entry.layout),
        entry,
      });
    }
    return built;
  }, [community, discoverStatus, owned, teamLayouts.refresh, teamLayouts.state, teamSections]);

  const selectableRows = useMemo(() => rows.filter((row) => row.entry || row.action), [rows]);

  // The cursor is the gallery's selection, so it follows a layout moved with
  // Shift+J/K and a new search puts it on the best match. With none it rests on
  // the layout in use.
  const searching = controller.query.trim().length > 0;
  const selectedRow = selectableRows.find((row) => row.id === selectedId)
    ?? (searching ? undefined : selectableRows.find((row) => row.entry?.kind === "owned" && row.entry.active))
    ?? selectableRows[0]
    ?? null;
  const selectedIndex = selectedRow ? rows.indexOf(selectedRow) : -1;
  const selectedEntry = selectedRow?.entry ?? null;
  const cursorPosition = selectedRow ? selectableRows.indexOf(selectedRow) : -1;
  // The gallery's keys act on its selection, so it names the row under the cursor.
  useEffect(() => {
    const id = selectedRow?.id ?? null;
    if (id !== selectedId) select(id);
  }, [select, selectedId, selectedRow?.id]);

  const moveTo = useCallback((position: number) => {
    const next = selectableRows[Math.max(0, Math.min(selectableRows.length - 1, position))];
    if (next) select(next.id);
  }, [select, selectableRows]);

  const focusSearch = search.focus;
  const blurSearch = search.blur;

  // The details panel is always on screen here, so Enter runs the action it shows
  // instead of stepping through a separate detail state. Entry keys (Enter on a
  // layout, o, a, e, c, d, t, g, x, Shift+J/K, n, p, /) and Esc are the
  // gallery's; this list adds moving the cursor and the status rows (log in,
  // retry).
  const activate = useCallback((row: GalleryRow | null) => {
    if (!row) return;
    if (row.action) {
      row.action();
      return;
    }
    if (!row.entry) return;
    if (row.entry.kind === "community" || row.entry.kind === "team") installLayout(row.entry);
    else activateLayout(row.entry);
  }, [activateLayout, installLayout]);

  const bindings = useKeybindings();
  const isSearchUp = useSearchFocusUp();
  const bodyHeight = Math.max(4, paneHeight - 1);
  // A page is the rows the list shows, section headings among them, as in every list (`pageCursorTarget`).
  const pageTo = useCallback((direction: -1 | 1) => {
    const from = selectedIndex < 0 ? 0 : selectedIndex;
    const next = rows[pageCursorTarget((index) => !!(rows[index]?.entry || rows[index]?.action), rows.length, from, direction, bodyHeight - 1)];
    if (next && (next.entry || next.action)) select(next.id);
  }, [bodyHeight, rows, select, selectedIndex]);
  // Unscoped on purpose: a scoped handler would outrank the pane menu opened
  // over the gallery, and j/k/Enter belong to that menu while it is open.
  useShortcut((event) => {
    if (dialogOpen || event.targetEditable || searchFocused) return;

    const run = (action: () => void) => {
      event.preventDefault();
      event.stopPropagation();
      action();
    };
    if (matchesNavigationKey(bindings, "down", event)) run(() => moveTo(cursorPosition + 1));
    else if (matchesNavigationKey(bindings, "up", event)) {
      run(() => {
        if (cursorPosition <= 0 && isSearchUp(event)) focusSearch();
        else moveTo(cursorPosition - 1);
      });
    } else if (isPlainKey(event, "home")) run(() => moveTo(0));
    else if (isPlainKey(event, "end")) run(() => moveTo(selectableRows.length - 1));
    else if (isPlainKey(event, "pageup")) run(() => pageTo(-1));
    else if (isPlainKey(event, "pagedown")) run(() => pageTo(1));
    else if (isPlainKey(event, "enter", "return") && selectedRow?.action) run(() => activate(selectedRow));
  }, { allowEditable: true, enabled: focused && !dialogOpen, phase: "before" });

  return (
    <Box flexGrow={1} flexDirection="column" backgroundColor={colors.bg}>
      <InputSearchBar
        value={controller.query}
        focused={focused && !dialogOpen}
        active={searchFocused}
        width={paneWidth}
        focusToken={search.focusToken}
        inputRef={inputRef}
        placeholder={t("Search layouts and panes")}
        debounceMs={80}
        onFocus={focusSearch}
        onBlur={blurSearch}
        onNavigateDown={blurSearch}
        onQueryChange={controller.setQuery}
      />

      <Box flexDirection="row" flexGrow={1}>
        <Box flexGrow={1} flexDirection="column" paddingX={1}>
          <ListView
            items={rows}
            selectedIndex={selectedIndex}
            height={bodyHeight}
            scrollable
            onSelect={(index) => {
              const row = rows[index];
              if (row?.entry || row?.action) select(row.id);
            }}
            onActivate={(_item, index) => activate(rows[index] ?? null)}
            renderRow={(item, state) => {
              const row = item as GalleryRow;
              if (!row.entry && !row.action) {
                return (
                  <Text fg={colors.textMuted} attributes={TextAttributes.BOLD}>{item.label}</Text>
                );
              }
              return (
                <Box flexDirection="row" justifyContent="space-between" width="100%">
                  <Text fg={state.selected ? colors.selectedText : colors.text}>
                    {`${state.selected ? "\u25b8 " : "  "}${item.label}`}
                  </Text>
                  <Text fg={colors.textMuted}>{item.right ?? item.detail ?? ""}</Text>
                </Box>
              );
            }}
            remoteRole="layout-gallery-list"
            remoteLabel={t("Layouts")}
          />
        </Box>

        <Box
          width={detailsWidth}
          flexDirection="column"
          paddingX={1}
          border
          borderStyle="single"
          borderColor={colors.border}
        >
          {selectedEntry ? (
            <LayoutDetails
              controller={controller}
              entry={selectedEntry}
              width={detailsWidth}
              height={bodyHeight}
            />
          ) : selectedRow?.action ? (
            <Box flexDirection="column" gap={1}>
              <Text fg={colors.textBright} attributes={TextAttributes.BOLD}>{selectedRow.label}</Text>
              {selectedRow.detail && <Text fg={colors.textMuted}>{selectedRow.detail}</Text>}
            </Box>
          ) : (
            <Text fg={colors.textDim}>{t("No layout selected.")}</Text>
          )}
        </Box>
      </Box>
    </Box>
  );
}

function LayoutDetails({
  controller,
  entry,
  width,
  height,
}: {
  controller: LayoutGalleryController;
  entry: GalleryEntry;
  width: number;
  height: number;
}) {
  const colors = useThemeColors();
  const allPanes = summarizeLayoutPanes(entry.layout, controller.panes);
  const missing = allPanes.filter((pane) => pane.missing);
  // Leave room for the title block and the optional warning.
  const paneBudget = Math.max(3, height - 8);
  const overflow = Math.max(0, allPanes.length - paneBudget);
  const panes = overflow > 0 ? allPanes.slice(0, paneBudget - 1) : allPanes;

  return (
    <Box flexDirection="column">
      <Text fg={colors.textBright} attributes={TextAttributes.BOLD}>{entry.displayName ?? entry.name}</Text>
      {entry.team && (
        <Text fg={colors.textMuted}>
          {`${entry.team.shortName}· ${entry.team.name}${entry.revision ? ` · r${entry.revision}` : ""}`}
        </Text>
      )}
      {entry.author && (
        <Text fg={colors.textMuted}>
          {entry.publishedAt
            ? `${entry.author} · ${formatPublishedAt(entry.publishedAt)}`
            : entry.author}
        </Text>
      )}
      {entry.linked && (
        <Text fg={entry.linked.updateAvailable ? colors.warning : entry.linked.dirty ? colors.text : colors.textDim}>
          {entry.linked.updateAvailable
            ? tf("Team has r{revision}. g to pull.", { revision: String(entry.linked.updateAvailable) })
            : entry.linked.dirty
              ? t("Edited since the last publish. t to publish.")
              : t("In sync with the team.")}
        </Text>
      )}
      <Text fg={colors.textDim}>{describeArrangement(entry.layout)}</Text>
      <Box height={1} />
      {panes.map((pane) => {
        const trailing = pane.missing ? t("unavailable") : pane.paneId;
        const label = pane.symbol ? `${pane.name} · ${pane.symbol}` : pane.name;
        return (
          <Box key={pane.instanceId} height={1} flexDirection="row" justifyContent="space-between">
            <Text fg={pane.missing ? colors.textMuted : colors.text}>
              {truncateToDisplayWidth(label, Math.max(4, width - 5 - trailing.length))}
            </Text>
            <Text fg={colors.textMuted}>{trailing}</Text>
          </Box>
        );
      })}
      {overflow > 0 && (
        <Text fg={colors.textMuted}>
          {tf("+{count} more panes", { count: String(allPanes.length - panes.length) })}
        </Text>
      )}
      {missing.length > 0 && (
        <>
          <Box height={1} />
          <Text fg={colors.warning}>
            {missing.length === 1
              ? t("1 pane type is not installed here.")
              : tf("{count} pane types are not installed here.", { count: String(missing.length) })}
          </Text>
        </>
      )}
    </Box>
  );
}
