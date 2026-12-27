import { newsLabel } from "./news-labels";
import { useCallback, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { matchesNavigationKey, useKeybindings } from "../../../../../app/keybindings";
import { confirmDialog } from "../../../../../components";
import { Button } from "../../../../../components/ui/button";
import { Checkbox } from "../../../../../components/ui/checkbox";
import { TextField } from "../../../../../components/ui/fields";
import { DialogFrame, FORM_DIALOG_WIDTH, fitDialogWidth } from "../../../../../components/ui/frame";
import { ListView, listCursorMove, stepListCursor, type ListViewItem } from "../../../../../components/ui/list-view";
import { SelectButton, type SelectControl } from "../../../../../components/ui/select-button";
import { getLanguage, t, tf } from "../../../../../i18n";
import { useAppLanguage } from "../../../../../i18n/react";
import { getSharedNewsService } from "../../../../../news/hooks";
import { useViewport } from "../../../../../react/input";
import { AppContext } from "../../../../../state/app/context";
import { useThemeColors } from "../../../../../theme/theme-context";
import type { AppNotificationRequest, PluginConfigState } from "../../../../../types/plugin";
import { Box, Text, TextAttributes, useUiCapabilities, type InputRenderable } from "../../../../../ui";
import { useDialog, useDialogKeyboard, type DialogApi, type PromptContext } from "../../../../../ui/dialog";
import { errorMessage } from "../../../../../utils/errors";
import { clipToDisplayWidth, displayWidth } from "../../../../../utils/format";
import { isPlainKey } from "../../../../../utils/keyboard";
import { logFailure } from "../../../../../utils/log-failure";
import { localizedUiError } from "../../../../../utils/ui-error-text";
import {
  addUserNewsFeed,
  deleteUserNewsFeed,
  listManagedNewsFeeds,
  loadNewsFeedSettings,
  NEWS_FEED_CATEGORIES,
  setNewsFeedEnabled,
  updateUserNewsFeed,
  type ManagedNewsFeed,
} from "./feed-config";
import type { RssFeedConfig } from "./rss/parser";

const TERMINAL_DIALOG_CHROME = 6;
const MAX_CONTENT_WIDTH = FORM_DIALOG_WIDTH;
const MIN_CONTENT_WIDTH = 44;
const CHECKBOX_PREFIX = 6;
const DETAIL_GAP = 2;

export interface ManageNewsFeedsRequest {
  configState: PluginConfigState;
  notify?: (notification: AppNotificationRequest) => void;
}

type FeedEditorFieldId = "url" | "name" | "category" | "save" | "cancel";
const EDITOR_FIELDS: readonly FeedEditorFieldId[] = ["url", "name", "category", "save", "cancel"];

type ManageFeedRow =
  | { id: string; kind: "heading"; label: string; disabled: true }
  | { id: string; kind: "feed"; entry: ManagedNewsFeed; disabled: false };

function manageFeedsWidth(viewportWidth: number | undefined): number {
  const available = (viewportWidth ?? MAX_CONTENT_WIDTH + 10) - 10;
  return Math.max(MIN_CONTENT_WIDTH, Math.min(MAX_CONTENT_WIDTH, Math.floor(available)));
}

function isSpaceKey(event: { name?: string; sequence?: string; ctrl?: boolean; meta?: boolean; alt?: boolean }): boolean {
  if (event.ctrl || event.meta || event.alt) return false;
  return event.name === "space" || event.sequence === " ";
}

function categoryLabel(category: string | undefined): string {
  const value = (category ?? "general").toLowerCase();
  const option = NEWS_FEED_CATEGORIES.find((item) => item.value === value);
  return option ? newsLabel(option.label) : value;
}

function buildManageRows(feeds: readonly ManagedNewsFeed[]): ManageFeedRow[] {
  const userFeeds = feeds.filter((entry) => entry.kind === "user");
  const defaultFeeds = feeds.filter((entry) => entry.kind === "default");
  const rows: ManageFeedRow[] = [];
  if (userFeeds.length > 0) {
    rows.push({ id: "__heading:custom", kind: "heading", label: t("Custom Feeds"), disabled: true });
    for (const entry of userFeeds) {
      rows.push({ id: entry.id, kind: "feed", entry, disabled: false });
    }
  }
  if (defaultFeeds.length > 0) {
    rows.push({ id: "__heading:default", kind: "heading", label: t("Default Feeds"), disabled: true });
    for (const entry of defaultFeeds) {
      rows.push({ id: entry.id, kind: "feed", entry, disabled: false });
    }
  }
  return rows;
}

const noopSubscribe = () => () => {};

function useObservedNewsPluginConfig(): unknown {
  const context = useContext(AppContext);
  const subscribe = context && "subscribe" in context ? context.subscribe : noopSubscribe;
  const read = () => {
    if (!context) return null;
    const state = "getState" in context ? context.getState() : context.state;
    return state.config.pluginConfig.news ?? null;
  };
  return useSyncExternalStore(subscribe, read, read);
}

interface FeedEditorDialogProps extends PromptContext<RssFeedConfig | undefined> {
  mode: "add" | "edit";
  initial?: RssFeedConfig;
  width: number;
  onSave: (values: { url: string; name: string; category: string }) => Promise<RssFeedConfig>;
}

function FeedEditorDialog({
  dialogId,
  dismiss,
  resolve,
  mode,
  initial,
  width,
  onSave,
}: FeedEditorDialogProps) {
  useAppLanguage();
  const colors = useThemeColors();
  const { nativePaneChrome } = useUiCapabilities();
  const bindings = useKeybindings();
  const [url, setUrl] = useState(initial?.url ?? "");
  const [name, setName] = useState(initial?.name ?? "");
  const [category, setCategory] = useState(initial?.category ?? "general");
  const [activeField, setActiveField] = useState<FeedEditorFieldId>("url");
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const urlRef = useRef<InputRenderable | null>(null);
  const nameRef = useRef<InputRenderable | null>(null);
  const categoryRef = useRef<SelectControl | null>(null);
  const savingRef = useRef(false);

  const stepField = useCallback((delta: 1 | -1) => {
    setActiveField((current) => {
      const index = EDITOR_FIELDS.indexOf(current);
      const next = (index + delta + EDITOR_FIELDS.length) % EDITOR_FIELDS.length;
      return EDITOR_FIELDS[next]!;
    });
  }, []);

  const submit = useCallback(async () => {
    if (savingRef.current) return;
    savingRef.current = true;
    setSaving(true);
    setError(null);
    try {
      const saved = await onSave({ url: url.trim(), name: name.trim(), category });
      resolve(saved);
    } catch (err) {
      savingRef.current = false;
      setSaving(false);
      setError(errorMessage(err, t("Could not save news feed.")));
    }
  }, [category, name, onSave, resolve, url]);

  const runSubmit = useCallback(() => {
    void submit().catch(logFailure("news.manage-feeds", "Save news feed failed"));
  }, [submit]);

  useEffect(() => {
    if (activeField === "url") urlRef.current?.focus?.();
    else if (activeField === "name") nameRef.current?.focus?.();
  }, [activeField]);

  useDialogKeyboard((event) => {
    if (event.name === "escape") {
      event.preventDefault?.();
      event.stopPropagation?.();
      dismiss();
      return;
    }
    if (event.ctrl && event.name === "s") {
      event.preventDefault?.();
      event.stopPropagation?.();
      runSubmit();
      return;
    }
    if (event.name === "tab" && !event.ctrl && !event.meta && !event.alt) {
      event.preventDefault?.();
      event.stopPropagation?.();
      stepField(event.shift ? -1 : 1);
      return;
    }
    const isTextActive = activeField === "url" || activeField === "name";
    if (!isTextActive && (matchesNavigationKey(bindings, "down", event) || matchesNavigationKey(bindings, "up", event))) {
      event.preventDefault?.();
      event.stopPropagation?.();
      stepField(matchesNavigationKey(bindings, "down", event) ? 1 : -1);
      return;
    }
    if (isTextActive && (event.name === "down" || event.name === "up") && !event.ctrl && !event.meta && !event.alt) {
      event.preventDefault?.();
      event.stopPropagation?.();
      stepField(event.name === "down" ? 1 : -1);
      return;
    }
    if (!isTextActive && (event.name === "enter" || event.name === "return" || isSpaceKey(event))) {
      event.preventDefault?.();
      event.stopPropagation?.();
      if (activeField === "category") categoryRef.current?.open();
      else if (activeField === "save") runSubmit();
      else if (activeField === "cancel") dismiss();
    }
  }, { scope: dialogId, allowEditable: true });

  const title = mode === "edit" ? t("Edit News Feed") : t("Add News Feed");
  const submitLabel = saving ? t("Saving...") : mode === "edit" ? t("Save") : t("Add Feed");
  const fieldWidth = nativePaneChrome ? undefined : width;

  return (
    <Box width={nativePaneChrome ? fitDialogWidth(FORM_DIALOG_WIDTH) : width} flexDirection="column">
      <DialogFrame
        title={title}
        footer={nativePaneChrome ? undefined : t("Tab next field · Ctrl+S save · Esc cancel")}
        desktopFooter={null}
        onClose={dismiss}
      >
        <Box flexDirection="column" gap={1}>
          <TextField
            label={t("Feed URL")}
            inputRef={urlRef}
            value={url}
            placeholder="https://example.com/rss"
            active={activeField === "url"}
            focused={activeField === "url"}
            width={fieldWidth}
            size={nativePaneChrome ? "comfortable" : "default"}
            onChange={(value) => {
              setUrl(value);
              if (error) setError(null);
            }}
            onSubmit={() => setActiveField("name")}
            onMouseDown={() => setActiveField("url")}
          />
          <TextField
            label={t("Feed Name")}
            inputRef={nameRef}
            value={name}
            placeholder={t("My Feed")}
            active={activeField === "name"}
            focused={activeField === "name"}
            width={fieldWidth}
            size={nativePaneChrome ? "comfortable" : "default"}
            onChange={(value) => {
              setName(value);
              if (error) setError(null);
            }}
            onSubmit={() => {
              if (mode === "edit") runSubmit();
              else setActiveField("category");
            }}
            onMouseDown={() => setActiveField("name")}
          />
          <SelectButton
            label={t("Category")}
            title="Category"
            variant="form"
            value={category}
            options={NEWS_FEED_CATEGORIES.map(({ value, label }) => ({
              value,
              get label() { return newsLabel(label); },
              translate: false,
            }))}
            emphasized={activeField === "category"}
            width={fieldWidth}
            controlRef={categoryRef}
            onFocus={() => setActiveField("category")}
            onChange={(value) => {
              setCategory(value);
              setActiveField("save");
            }}
          />
          {error ? <Text fg={colors.negative} wrapText>{localizedUiError(error)}</Text> : null}
          <Box flexDirection="row" gap={1} alignItems="center">
            <Button
              label={submitLabel}
              variant="primary"
              active={activeField === "save"}
              disabled={saving}
              onPress={runSubmit}
            />
            <Button
              label={t("Cancel")}
              variant="secondary"
              active={activeField === "cancel"}
              disabled={saving}
              onPress={dismiss}
            />
          </Box>
        </Box>
      </DialogFrame>
    </Box>
  );
}

interface ManageNewsFeedsDialogProps extends PromptContext<void> {
  configState: PluginConfigState;
  notify?: (notification: AppNotificationRequest) => void;
  width: number;
}

function DeleteFeedMessage({ name, url }: Pick<RssFeedConfig, "name" | "url">) {
  useAppLanguage();
  const colors = useThemeColors();
  return <Text fg={colors.text} wrapText>{tf("Delete \"{name}\" ({url})?", { name, url })}</Text>;
}

function ManageNewsFeedsDialog({
  dialogId,
  dismiss,
  configState,
  notify,
  width: openedWidth,
}: ManageNewsFeedsDialogProps) {
  const language = useAppLanguage();
  const colors = useThemeColors();
  const { nativePaneChrome } = useUiCapabilities();
  const bindings = useKeybindings();
  const dialog = useDialog();
  const viewport = useViewport();
  const appNewsConfig = useObservedNewsPluginConfig();
  const [revision, setRevision] = useState(0);
  const [selectedFeedId, setSelectedFeedId] = useState<string | null>(null);
  const [statusError, setStatusError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);

  const fit = manageFeedsWidth(viewport.width);
  const width = nativePaneChrome ? fit : Math.min(openedWidth, fit);

  const settings = useMemo(() => {
    void appNewsConfig;
    void revision;
    return loadNewsFeedSettings(configState);
  }, [appNewsConfig, configState, revision]);

  const feeds = useMemo(() => listManagedNewsFeeds(settings), [settings]);
  const rows = useMemo(() => buildManageRows(feeds), [feeds, language]);

  const selectedIndex = useMemo(() => {
    if (selectedFeedId) {
      const found = rows.findIndex((row) => row.kind === "feed" && row.id === selectedFeedId);
      if (found >= 0) return found;
    }
    return rows.findIndex((row) => row.kind === "feed");
  }, [rows, selectedFeedId]);

  const selectedRow = selectedIndex >= 0 ? rows[selectedIndex] : undefined;
  const selectedFeed = selectedRow?.kind === "feed" ? selectedRow.entry : null;
  const selectedUserFeed = selectedFeed?.kind === "user" ? selectedFeed : null;

  const selectRowIndex = useCallback((index: number) => {
    const row = rows[index];
    if (row?.kind === "feed") setSelectedFeedId(row.id);
  }, [rows]);

  const enabledCount = feeds.filter((entry) => entry.enabled).length;
  const userFeedCount = settings.userFeeds.length;
  const defaultFeedCount = feeds.length - userFeedCount;

  const afterMutation = useCallback(() => {
    setRevision((value) => value + 1);
    getSharedNewsService()?.reloadFeed("latest");
  }, []);

  const runMutation = useCallback(async (action: () => Promise<void>) => {
    if (busyRef.current || settings.error) return;
    busyRef.current = true;
    setBusy(true);
    setStatusError(null);
    try {
      await action();
      afterMutation();
    } catch (err) {
      setStatusError(errorMessage(err, t("Could not update news feeds.")));
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }, [afterMutation, settings.error]);

  const toggleFeed = useCallback((entry: ManagedNewsFeed) => {
    setSelectedFeedId(entry.id);
    void runMutation(async () => {
      await setNewsFeedEnabled(configState, entry.id, !entry.enabled);
    }).catch(logFailure("news.manage-feeds", "Toggle news feed failed"));
  }, [configState, runMutation]);

  const openEditor = useCallback(async (mode: "add" | "edit", initial?: RssFeedConfig) => {
    if (busyRef.current || settings.error) return;
    const editorWidth = Math.min(width, MAX_CONTENT_WIDTH);
    const saved = await dialog.prompt<RssFeedConfig | undefined>({
      closeOnClickOutside: false,
      style: { width: editorWidth + TERMINAL_DIALOG_CHROME },
      content: (context) => (
        <FeedEditorDialog
          {...context}
          mode={mode}
          initial={initial}
          width={editorWidth}
          onSave={async (values) => {
            const result = mode === "edit" && initial
              ? await updateUserNewsFeed(configState, initial.id, values)
              : await addUserNewsFeed(configState, values);
            afterMutation();
            return result;
          }}
        />
      ),
    });
    if (!saved) return;
    setSelectedFeedId(saved.id);
    setStatusError(null);
    notify?.({
      body: mode === "edit"
        ? tf("Updated news feed: {name}", { name: saved.name })
        : tf("Added news feed: {name}", { name: saved.name }),
      type: "success",
    });
  }, [afterMutation, configState, dialog, notify, settings.error, width]);

  const confirmDelete = useCallback(async (entry: ManagedNewsFeed) => {
    if (entry.kind !== "user" || busyRef.current || settings.error) return;
    const confirmed = await confirmDialog(dialog, {
      title: "Delete News Feed",
      body: <DeleteFeedMessage name={entry.feed.name} url={entry.feed.url} />,
      confirmLabel: "Delete",
      confirmVariant: "danger",
    });
    if (!confirmed) return;

    const currentIdx = rows.findIndex((row) => row.kind === "feed" && row.id === entry.id);
    const neighborIndex = currentIdx >= 0
      ? (() => {
        const nextIdx = stepListCursor(rows, currentIdx, 1);
        if (nextIdx !== currentIdx && rows[nextIdx]?.kind === "feed") return nextIdx;
        const prevIdx = stepListCursor(rows, currentIdx, -1);
        return prevIdx !== currentIdx && rows[prevIdx]?.kind === "feed" ? prevIdx : -1;
      })()
      : -1;
    const neighborId = neighborIndex >= 0 && rows[neighborIndex]?.kind === "feed" ? rows[neighborIndex].id : null;

    await runMutation(async () => {
      const removed = await deleteUserNewsFeed(configState, entry.id);
      if (removed) {
        setSelectedFeedId(neighborId);
        notify?.({ body: tf("Deleted news feed: {name}", { name: entry.feed.name }), type: "success" });
      }
    });
  }, [configState, dialog, notify, rows, runMutation, settings.error]);

  const maxVisibleRows = nativePaneChrome
    ? Math.min(Math.max(rows.length, 4), 12)
    : Math.max(4, Math.min(rows.length, viewport.height - 14));
  const scrollable = rows.length > maxVisibleRows;
  const pageSize = Math.max(1, maxVisibleRows - 1);

  useDialogKeyboard((event) => {
    event.stopPropagation?.();
    const move = listCursorMove(event, pageSize, bindings);
    if (move) {
      event.preventDefault?.();
      const next = move(rows, selectedIndex);
      selectRowIndex(next);
      return;
    }
    if (event.name === "escape") {
      event.preventDefault?.();
      dismiss();
      return;
    }
    if (event.name === "enter" || event.name === "return" || isSpaceKey(event)) {
      event.preventDefault?.();
      if (selectedFeed) toggleFeed(selectedFeed);
      return;
    }
    if (isPlainKey(event, "a")) {
      event.preventDefault?.();
      void openEditor("add").catch(logFailure("news.manage-feeds", "Open add news feed dialog failed"));
      return;
    }
    if (isPlainKey(event, "e")) {
      event.preventDefault?.();
      if (selectedUserFeed) {
        void openEditor("edit", selectedUserFeed.feed).catch(logFailure("news.manage-feeds", "Open edit news feed dialog failed"));
      }
      return;
    }
    if (isPlainKey(event, "d", "backspace", "delete")) {
      event.preventDefault?.();
      if (selectedUserFeed) {
        void confirmDelete(selectedUserFeed).catch(logFailure("news.manage-feeds", "Delete news feed failed"));
      }
    }
  }, { scope: dialogId });

  const listItems: ListViewItem[] = useMemo(() => rows.map((row) => (
    row.kind === "heading"
      ? { id: row.id, label: row.label, kind: "heading", disabled: true }
      : {
        id: row.id,
        label: row.entry.feed.name,
        description: row.entry.feed.url,
        detail: categoryLabel(row.entry.feed.category),
        checked: row.entry.enabled,
      }
  )), [rows]);

  const subtitle = feeds.length > 0
    ? tf("{enabled} of {total} feeds enabled", { enabled: enabledCount, total: feeds.length })
    : t("No custom RSS feeds");
  const terminalFooter = selectedUserFeed
    ? t("Space toggle · a add · e edit · d delete · Esc close")
    : feeds.length > 0
      ? t("Space toggle · a add · Esc close")
      : t("a add · Esc close");

  return (
    <Box width={nativePaneChrome ? fitDialogWidth(FORM_DIALOG_WIDTH) : width} flexDirection="column">
      <DialogFrame
        title={t("Manage News Feeds")}
        subtitle={subtitle}
        footer={nativePaneChrome ? undefined : terminalFooter}
        // The dialog translates these. Chinese "select" (选定) is what Enter does; the arrows only move, which is "choose" (选择).
        desktopFooter={feeds.length > 0 ? { keys: [{ key: "Space", label: "toggle" }, { key: "↑↓", label: getLanguage() === "zh-CN" ? "choose" : "select" }] } : undefined}
        onClose={dismiss}
      >
        <Box flexDirection="column" gap={1}>
          {settings.error ? (
            <Text fg={colors.negative} wrapText>{localizedUiError(settings.error)}</Text>
          ) : null}
          {userFeedCount === 0 && !settings.error ? (
            <Text fg={colors.textDim} wrapText>
              {nativePaneChrome
                ? defaultFeedCount > 0
                  ? t("No custom RSS feeds added yet. Add one below or toggle the default feeds.")
                  : t("No custom RSS feeds added yet. Add one below.")
                : t("No custom RSS feeds yet. Press a to add one.")}
            </Text>
          ) : null}

          {listItems.length > 0 ? (
            <ListView
              items={listItems}
              selectedIndex={selectedIndex}
              height={scrollable ? maxVisibleRows : undefined}
              scrollable={scrollable}
              showSelectedDescription={false}
              checkboxRows
              getRowBackgroundColor={(item) => (item.kind === "heading" ? "transparent" : undefined)}
              remoteLabel={t("News Feeds")}
              remoteScope="manage-news-feeds"
              remoteItemKind="toggle"
              onSelect={selectRowIndex}
              onActivate={(_, index) => {
                const row = rows[index];
                if (row?.kind === "feed") toggleFeed(row.entry);
              }}
              renderRow={(item, state, index) => {
                const row = rows[index];
                if (!row || row.kind === "heading") {
                  return (
                    <Box width="100%" paddingX={nativePaneChrome ? 1 : 0}>
                      <Text fg={colors.textDim} attributes={TextAttributes.BOLD}>{item.label}</Text>
                    </Box>
                  );
                }
                const entry = row.entry;
                const category = categoryLabel(entry.feed.category);
                if (nativePaneChrome) {
                  return (
                    <Box
                      flexDirection="row"
                      alignItems="center"
                      width="100%"
                      minWidth={0}
                      gap={2}
                      paddingX={1}
                    >
                      <Box flexShrink={0}>
                        <Checkbox
                          label={entry.feed.name}
                          checked={entry.enabled}
                          active={state.selected}
                          disabled={!!settings.error || busy}
                          variant="desktop"
                          onChange={() => toggleFeed(entry)}
                        />
                      </Box>
                      <Text
                        fg={colors.textMuted}
                        style={{ flexGrow: 1, flexShrink: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}
                      >
                        {entry.feed.url}
                      </Text>
                      <Text fg={colors.textDim} style={{ flexShrink: 0 }}>
                        {category}
                      </Text>
                    </Box>
                  );
                }

                const detailWidth = displayWidth(category);
                const maxNameWidth = Math.max(8, width - CHECKBOX_PREFIX - DETAIL_GAP - detailWidth);
                const fittedName = clipToDisplayWidth(entry.feed.name, maxNameWidth);
                return (
                  <Box
                    flexDirection="row"
                    justifyContent="space-between"
                    width="100%"
                    onMouseDown={(event?: { stopPropagation?: () => void; preventDefault?: () => void }) => {
                      event?.stopPropagation?.();
                      event?.preventDefault?.();
                      toggleFeed(entry);
                    }}
                  >
                    <Checkbox
                      label={entry.feed.name}
                      displayLabel={fittedName}
                      checked={entry.enabled}
                      active={state.selected}
                      disabled={!!settings.error || busy}
                      onChange={() => toggleFeed(entry)}
                    />
                    <Text fg={colors.textMuted}>{category}</Text>
                  </Box>
                );
              }}
            />
          ) : null}

          {!nativePaneChrome && selectedFeed ? (
            <Box flexDirection="row" justifyContent="space-between">
              <Text fg={colors.textDim}>
                {clipToDisplayWidth(selectedFeed.feed.url, Math.max(12, width - 10))}
              </Text>
              <Text fg={colors.textMuted}>
                {selectedFeed.kind === "user" ? t("Custom") : t("Default")}
              </Text>
            </Box>
          ) : null}

          {statusError ? <Text fg={colors.negative} wrapText>{localizedUiError(statusError)}</Text> : null}

          {nativePaneChrome ? (
            <Box flexDirection="row" gap={1} alignItems="center">
              <Button
                label={t("Add Feed")}
                shortcut="a"
                variant="primary"
                disabled={!!settings.error || busy}
                onPress={() => { void openEditor("add").catch(logFailure("news.manage-feeds", "Open add news feed dialog failed")); }}
              />
              <Button
                label={t("Edit")}
                shortcut="e"
                variant="secondary"
                disabled={!selectedUserFeed || !!settings.error || busy}
                onPress={() => {
                  if (selectedUserFeed) {
                    void openEditor("edit", selectedUserFeed.feed).catch(logFailure("news.manage-feeds", "Open edit news feed dialog failed"));
                  }
                }}
              />
              <Button
                label={t("Delete")}
                shortcut="d"
                variant="danger"
                disabled={!selectedUserFeed || !!settings.error || busy}
                onPress={() => {
                  if (selectedUserFeed) {
                    void confirmDelete(selectedUserFeed).catch(logFailure("news.manage-feeds", "Delete news feed failed"));
                  }
                }}
              />
              <Box flexGrow={1} />
              <Button label={t("Done")} variant="ghost" onPress={dismiss} />
            </Box>
          ) : null}
        </Box>
      </DialogFrame>
    </Box>
  );
}

/** Opens the Manage News Feeds dialog and resolves once closed. */
function openManageNewsFeedsDialog(
  dialog: DialogApi,
  request: ManageNewsFeedsRequest,
  options: { viewportWidth?: number } = {},
): Promise<void> {
  const width = manageFeedsWidth(options.viewportWidth);
  return dialog
    .prompt<void>({
      closeOnClickOutside: false,
      style: { width: width + TERMINAL_DIALOG_CHROME },
      content: (context) => (
        <ManageNewsFeedsDialog
          {...context}
          configState={request.configState}
          notify={request.notify}
          width={width}
        />
      ),
    })
    .then(() => {}, logFailure("news.manage-feeds", "Manage news feeds dialog failed"));
}

const dialogRequestListeners = new Set<(request: ManageNewsFeedsRequest) => void>();

/** Returns false when no dialog host is mounted. */
export function requestManageNewsFeedsDialog(request: ManageNewsFeedsRequest): boolean {
  if (dialogRequestListeners.size === 0) return false;
  for (const listener of dialogRequestListeners) listener(request);
  return true;
}

export function ManageNewsFeedsDialogHost() {
  const dialog = useDialog();
  const viewport = useViewport();
  const viewportWidthRef = useRef(viewport.width);
  viewportWidthRef.current = viewport.width;
  const openRef = useRef(false);

  useEffect(() => {
    const listener = (request: ManageNewsFeedsRequest) => {
      if (openRef.current) return;
      openRef.current = true;
      void openManageNewsFeedsDialog(dialog, request, { viewportWidth: viewportWidthRef.current })
        .catch(logFailure("news.manage-feeds", "Manage news feeds dialog failed"))
        .finally(() => {
          openRef.current = false;
        });
    };
    dialogRequestListeners.add(listener);
    return () => {
      dialogRequestListeners.delete(listener);
    };
  }, [dialog]);

  return null;
}
