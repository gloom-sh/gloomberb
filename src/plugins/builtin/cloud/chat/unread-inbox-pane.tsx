import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import {
  DataTableView,
  EmptyState,
  usePaneFooter,
  type DataTableCell,
  type DataTableColumn,
} from "../../../../components";
import {
  getNotificationLog,
  markNotificationLogRead,
  parseNoticeRef,
  subscribeNotificationLog,
  type MissedNoticeKind,
  type NotificationLogEntry,
} from "../../../../notifications/notification-log";
import {
  syncConfigActiveLayoutState,
  useAppDispatch,
  useAppStateRef,
  useOptionalPaneInstanceId,
} from "../../../../state/app/context";
import { scheduleConfigSave } from "../../../../state/config-save-scheduler";
import { colors } from "../../../../theme/colors";
import type { PaneProps } from "../../../../types/plugin";
import { findPaneInstance } from "../../../../types/config";
import { Box, Text, TextAttributes, useUiCapabilities } from "../../../../ui";
import { formatFeedTime } from "../../../../utils/datetime-format";
import { displayWidth, truncateToDisplayWidth } from "../../../../utils/format";
import { usePluginAppActions, usePluginPaneState } from "../../../runtime";
import { useOpenFiredAlert } from "../../app/alerts/targets";
import { LIVE_SCAN_TEMPLATE_ID } from "../../shared/scanner-capture";
import { SignInWall } from "../../../cloud-ui";
import { openTeamPane } from "../../../../team/pane-request";
import { teamStore } from "../../../../team/store";
import { chatController, type ChatController } from "./controller";
import { applyUnreadInboxItemToConfig } from "./pane-state";
import { buildUnreadListRows, type UnreadInboxItem, type UnreadListRow } from "./unread-inbox";
import { chatTextWithImages } from "./attachments/model";
import { isManagedBot } from "./ghost-user";
import { ChatBotIcon } from "./message/person-icons";
import { CHAT_PERSON_ICON_WIDTH } from "./people";
import { useAppLanguage } from "../../../../i18n/react";
import { displayCell, localizeScopedColumns, scopedHint, scopedText } from "../../../../i18n/scoped-display";

type UnreadController = Pick<ChatController, "getSnapshot" | "listUnreadInbox" | "subscribe" | "trackUnreadPeople" | "markAllChannelsRead">;

interface UnreadInboxPaneProps extends PaneProps {
  controller?: UnreadController;
}

const COLUMNS: DataTableColumn[] = [
  { id: "from", label: "From", width: 18, align: "left" },
  { id: "unread", label: "Unread", width: 6, align: "right" },
  { id: "message", label: "Message", width: 24, align: "left", flexGrow: 1 },
  { id: "time", label: "Time UTC", clockLabel: "Time", width: 10, align: "right" },
];

const NOTICE_LABELS: Record<MissedNoticeKind, string> = {
  price: "Price alert",
  catalyst: "Catalyst",
  econ: "Economic release",
  team: "Team",
  scan: "Live scan",
};

function chatCell(
  item: UnreadInboxItem,
  column: DataTableColumn,
  now: number,
  rowState: { selected: boolean },
  nativePaneChrome: boolean,
): DataTableCell {
  switch (column.id) {
    case "from":
      return { text: item.title };
    case "unread":
      // A mention of you reads like the status bar's count.
      return item.mentionsYou
        ? { text: String(item.unreadCount), value: item.unreadCount, color: colors.positive, attributes: TextAttributes.BOLD }
        : { text: String(item.unreadCount), value: item.unreadCount };
    case "time":
      return item.preview
        ? { text: formatFeedTime(item.preview.createdAt, now, ""), value: item.preview.createdAt, color: colors.textDim }
        : { text: "" };
    default: {
      const preview = item.preview;
      if (!preview) return { text: "" };
      const name = preview.user.username ? `@${preview.user.username}` : "";
      const text = chatTextWithImages(preview.content, preview.attachments?.length ?? 0).replace(/\s+/g, " ").trim();
      if (!isManagedBot(preview.user)) return { text: `${name ? `${name}: ` : ""}${text}` };
      // A managed assistant's name carries the same icon as in the transcript.
      const ink = rowState.selected ? colors.selectedText : colors.text;
      // The icon stands where the colon would. The table gives the terminal its resolved width to clip
      // to; the desktop clips the preview with CSS.
      const latest = nativePaneChrome ? ` ${text}` : truncateToDisplayWidth(` ${text}`, Math.max(0, column.width - displayWidth(name) - CHAT_PERSON_ICON_WIDTH));
      return {
        // Exports, reports and screen readers read the text, which names the bot in words.
        text: `${name ? `${name} ` : ""}[Bot]: ${text}`,
        content: (
          <Box flexDirection="row" height={1} width={nativePaneChrome ? "100%" : column.width} overflow="hidden">
            {name ? <Text fg={ink}>{name}</Text> : null}
            <ChatBotIcon selectedColor={rowState.selected ? colors.selectedText : undefined} />
            <Text
              fg={ink}
              style={nativePaneChrome ? { flex: "1 1 0", minWidth: 0, display: "block", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "pre" } : undefined}
            >
              {latest}
            </Text>
          </Box>
        ),
      };
    }
  }
}

/** A missed notice counts one in Unread until it is opened or marked read; a read one stays as history, dimmed. */
function noticeCell(
  notice: NotificationLogEntry,
  column: DataTableColumn,
  now: number,
  language: ReturnType<typeof useAppLanguage>,
): DataTableCell {
  const tone = notice.read ? colors.textDim : undefined;
  switch (column.id) {
    case "from": {
      const kind = parseNoticeRef(notice.refId)?.kind;
      if (notice.title != null || !kind) return { text: notice.title ?? "", color: tone };
      return { ...displayCell(NOTICE_LABELS[kind], scopedText("notifications:", NOTICE_LABELS[kind], language)), color: tone };
    }
    case "unread":
      return notice.read ? { text: "", value: 0 } : { text: "1", value: 1 };
    case "time":
      return { text: formatFeedTime(notice.at, now, ""), value: new Date(notice.at).toISOString(), color: colors.textDim };
    default:
      return { text: notice.body.replace(/\s+/g, " ").trim(), color: tone };
  }
}

/**
 * Mark all read: the missed notices, and each unread channel the way opening
 * it in Chat reads it. Team cards stay pending; an invite is answered in TEAM.
 */
function markAllUnreadRead(controller: Pick<ChatController, "markAllChannelsRead">): void {
  markNotificationLogRead();
  controller.markAllChannelsRead();
}

function readInbox(controller: UnreadController) {
  const snapshot = controller.getSnapshot();
  return {
    items: controller.listUnreadInbox(),
    composerScope: snapshot.composerScope,
    user: snapshot.user,
    hasSavedSession: snapshot.hasSavedSession,
  };
}

export function UnreadInboxPane({
  width,
  height,
  focused = false,
  controller = chatController,
}: UnreadInboxPaneProps) {
  const language = useAppLanguage();
  const dispatch = useAppDispatch();
  const { nativePaneChrome } = useUiCapabilities();
  const stateRef = useAppStateRef();
  const inboxInstanceId = useOptionalPaneInstanceId();
  const { createPaneFromTemplate, showPane } = usePluginAppActions();
  const [inbox, setInbox] = useState(() => readInbox(controller));
  const notices = useSyncExternalStore(subscribeNotificationLog, getNotificationLog, getNotificationLog);
  const [selectedKey, setSelectedKey] = usePluginPaneState<string | null>("selectedRow", null);

  // Counts and messages follow the chat's own socket and refreshes; the list asks for nothing.
  useEffect(() => {
    setInbox(readInbox(controller));
    return controller.subscribe(() => setInbox(readInbox(controller)));
  }, [controller]);
  // What a muted DM or group holds for you; the status bar and the badge keep it too, when they are there.
  useEffect(() => controller.trackUnreadPeople(), [controller]);

  const rows = useMemo(() => buildUnreadListRows(inbox.items, notices), [inbox.items, notices]);
  const columns = useMemo(() => localizeScopedColumns("notifications:", COLUMNS, language), [language]);
  const anyUnread = inbox.items.length > 0 || notices.some((notice) => !notice.read);

  const openChatItem = useCallback((item: UnreadInboxItem) => {
    if (!inbox.composerScope || inbox.composerScope !== controller.getSnapshot().composerScope) return;
    const currentState = stateRef.current;
    const messageId = item.preview?.id ?? null;
    const { config, chatInstanceId } = applyUnreadInboxItemToConfig(
      currentState.config,
      { channelId: item.channelId, messageId, paneTitle: item.title },
      inboxInstanceId,
      currentState.focusedPaneId,
    );
    const syncedConfig = syncConfigActiveLayoutState(
      config,
      currentState.paneState,
      currentState.focusedPaneId,
    );
    dispatch({ type: "SET_CONFIG", config: syncedConfig });
    scheduleConfigSave(syncedConfig);
    if (chatInstanceId) {
      dispatch({ type: "FOCUS_PANE", paneId: chatInstanceId });
      return;
    }
    createPaneFromTemplate("new-chat-pane", {
      arg: item.channelId,
      ...(messageId ? { values: { messageId } } : {}),
    });
  }, [controller, createPaneFromTemplate, dispatch, inbox.composerScope, inboxInstanceId, stateRef]);

  const openFiredAlert = useOpenFiredAlert();
  // A notice opens where its toast did: the alert's listing with its rule selected in ALRT, the catalyst, ECO, the team card's place.
  const openNotice = useCallback((notice: NotificationLogEntry) => {
    if (!getNotificationLog().includes(notice)) return;
    const ref = parseNoticeRef(notice.refId);
    if (!ref) return;
    markNotificationLogRead([notice.id]);
    if (ref.kind === "price") {
      openFiredAlert(ref.id);
      return;
    }
    if (ref.kind === "catalyst") {
      createPaneFromTemplate("catalysts-pane", { values: { event: ref.id } });
      return;
    }
    if (ref.kind === "econ") {
      showPane("econ-calendar");
      return;
    }
    if (ref.kind === "scan") {
      // The scanner that alerted, when it is still in the layout; otherwise the one SCAN opens.
      if (findPaneInstance(stateRef.current.config.layout, ref.id)) dispatch({ type: "FOCUS_PANE", paneId: ref.id });
      else createPaneFromTemplate(LIVE_SCAN_TEMPLATE_ID);
      return;
    }
    const card = teamStore.getSnapshot().notifications.find((entry) => entry.id === ref.id) ?? null;
    const action = card ? teamStore.notificationAction(card) : null;
    if (action) action.onClick();
    else openTeamPane(createPaneFromTemplate, card ? { teamId: card.data.team.id } : {});
  }, [createPaneFromTemplate, dispatch, openFiredAlert, showPane, stateRef]);

  const openRow = useCallback((row: UnreadListRow) => {
    if (row.kind === "chat") openChatItem(row.item);
    else openNotice(row.notice);
  }, [openChatItem, openNotice]);

  const markAllRead = useCallback(() => {
    if (inbox.composerScope !== controller.getSnapshot().composerScope || notices !== getNotificationLog()) return;
    markAllUnreadRead(controller);
  }, [controller, inbox.composerScope, notices]);
  usePaneFooter("unread-inbox", () => ({
    hints: anyUnread
      ? [{
          id: "mark-all-read",
          key: "m",
          label: scopedHint("notifications:", "Mark all read", "ark all read", language),
          title: scopedText("notifications:", "Mark all read", language),
          onPress: markAllRead,
        }]
      : [],
  }), [anyUnread, language, markAllRead]);

  if (!inbox.user && !inbox.hasSavedSession) {
    return <SignInWall placement="chat-unread-signin" action="see your unread chat" width={width} height={height} />;
  }
  if (inbox.user && !inbox.user.emailVerified) {
    return <SignInWall placement="chat-unread-signin" action="see your unread chat" needsVerification width={width} height={height} />;
  }

  const now = Date.now();
  const selected = rows.find((row) => row.key === selectedKey) ?? rows[0] ?? null;
  return (
    <Box width={width} height={height} flexDirection="column" overflow="hidden">
      {rows.length === 0 ? (
        <EmptyState title={scopedText("notifications:", "Nothing unread.", language)} />
      ) : (
        <DataTableView<UnreadListRow>
          focused={focused}
          columns={columns}
          items={rows}
          rootWidth={width}
          rootHeight={height}
          getItemKey={(row) => row.key}
          emptyStateTitle={scopedText("notifications:", "Nothing unread.", language)}
          sortColumnId={null}
          sortDirection="asc"
          selection={{
            kind: "id",
            selectedId: selected?.key ?? null,
            getId: (row) => row.key,
            onChange: setSelectedKey,
          }}
          selectedTextOverridesCellColor
          onActivate={openRow}
          renderCell={(row, column, _index, rowState) => (row.kind === "chat"
            ? chatCell(row.item, column, now, rowState, !!nativePaneChrome)
            : noticeCell(row.notice, column, now, language))}
        />
      )}
    </Box>
  );
}
