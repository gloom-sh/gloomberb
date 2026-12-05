import { createContext, useContext, type ReactNode } from "react";
import type { ASKGConversationSummary } from "../../../../api-client/askg";
import { Button, IconButton } from "../../../../components";
import { NATIVE_CLIP_STYLE } from "../../../../components/ui/clip-style";
import { DESKTOP_LINE_HEIGHT, READER_COLUMN_FONT } from "../../../../components/reader/reader-text";
import { useThemeColors } from "../../../../theme/theme-context";
import { Box, ScrollBox, Text, TextAttributes } from "../../../../ui";
import { askgConversationLabel } from "./conversation-store";

/**
 * The Ask tab's frame (see `full-view.ts`): the conversations down a rail on
 * the left that folds away, and beside it one centred column that holds the
 * conversation and the field under it. Desktop only, so it is laid out in
 * CSS from the tokens; the Ask Gloom pane fills it with the same parts it
 * draws in a layout.
 */

/** True inside the Ask tab, for the parts of a turn that are set differently there. */
const AskFullViewContext = createContext(false);
const AskFullViewProvider = AskFullViewContext.Provider;
export function useAskFullView(): boolean {
  return useContext(AskFullViewContext);
}

/** The column's width in cells, which is what a chart or a table in it is laid out in. */
export const ASK_COLUMN_CELLS = 80;
/** The rail's width in cells. */
export const ASK_RAIL_CELLS = 30;
/** The window width, in cells, under which the rail would leave the column less than half its width: there it stays folded. */
export const ASK_RAIL_MIN_VIEW_CELLS = ASK_RAIL_CELLS + ASK_COLUMN_CELLS / 2;
/**
 * Characters of reading type per cell of the column, at most: a table written
 * in an answer is laid out in characters of that type, which are wider than a cell.
 */
export const ASK_READING_CHARACTERS_PER_CELL = 0.94;

/** The centred column: the conversation, a prompt over the field and the field are all this wide. */
const COLUMN_STYLE = {
  width: "100%",
  maxWidth: `calc(${ASK_COLUMN_CELLS} * var(--cell-w))`,
  marginLeft: "auto",
  marginRight: "auto",
  minWidth: 0,
  boxSizing: "border-box",
} as const;

/** Reading type, for what was asked and what was answered; every block, row and control keeps the app's. */
export const ASK_PROSE_STYLE = { fontSize: READER_COLUMN_FONT, "--cell-h": `${DESKTOP_LINE_HEIGHT}em` } as const;

/** The question, set to the right as the reader's own words. */
export const ASK_QUESTION_STYLE = {
  ...ASK_PROSE_STYLE,
  maxWidth: "85%",
  background: "var(--gloom-surface-raised)",
  borderRadius: "var(--gloom-radius-lg)",
  padding: "var(--gloom-space-sm) var(--gloom-space-md)",
  boxSizing: "border-box",
} as const;

const RAIL_STYLE = {
  background: "var(--gloom-panel)",
  borderRight: "1px solid var(--gloom-hairline)",
  padding: "var(--gloom-space-sm)",
  gap: "var(--gloom-space-sm)",
  boxSizing: "border-box",
} as const;
const RAIL_ROW_STYLE = {
  borderRadius: "var(--gloom-radius-md)",
  padding: "var(--gloom-space-xs) var(--gloom-space-sm)",
  gap: "var(--gloom-space-xs)",
  cursor: "pointer",
  boxSizing: "border-box",
} as const;
const RAIL_LABEL_STYLE = { ...NATIVE_CLIP_STYLE, flex: "1 1 auto" } as const;
const RAIL_HEADING_STYLE = { padding: "var(--gloom-space-sm) var(--gloom-space-sm) var(--gloom-space-xs)" } as const;
/** The rail's foot: what Gloom knows about the person, under a rule of its own. */
const RAIL_FOOT_STYLE = {
  ...RAIL_ROW_STYLE,
  borderTop: "1px solid var(--gloom-hairline)",
  borderRadius: 0,
  paddingTop: "var(--gloom-space-sm)",
  gap: 0,
} as const;
const RAIL_FOOT_DETAIL_STYLE = { ...NATIVE_CLIP_STYLE, width: "100%" } as const;

const DAY_MS = 86_400_000;

/** When a conversation was last used, as the rail groups it. */
function railGroup(conversation: ASKGConversationSummary, startOfToday: number): string {
  const at = Date.parse(conversation.lastMessageAt ?? conversation.updatedAt);
  if (!Number.isFinite(at) || at >= startOfToday) return "Today";
  if (at >= startOfToday - DAY_MS) return "Yesterday";
  if (at >= startOfToday - 7 * DAY_MS) return "This week";
  return "Earlier";
}

/**
 * The conversations, newest first under the day they were last used, with a
 * new one started from the top. A row opens on a press and offers its delete
 * under the pointer; while the list has the keyboard, `cursorId` is the row it is on.
 */
export function AskRail({
  conversations,
  openId,
  cursorId,
  note,
  profile,
  onEditProfile,
  onNew,
  onOpen,
  onDelete,
  onPress,
}: {
  conversations: readonly ASKGConversationSummary[];
  openId: string | null;
  cursorId: string | null;
  /** The list could not be read, or is being read for the first time. */
  note: string | null;
  /** What the person wrote about how they invest; empty when nothing. */
  profile: string;
  onEditProfile: () => void;
  onNew: () => void;
  onOpen: (conversationId: string) => void;
  onDelete: (conversationId: string) => void;
  /** A press anywhere on the rail, before what it lands on acts. */
  onPress: () => void;
}) {
  const colors = useThemeColors();
  const today = new Date();
  const startOfToday = new Date(today.getFullYear(), today.getMonth(), today.getDate()).getTime();
  let lastGroup: string | null = null;
  return (
    <Box
      flexDirection="column"
      flexShrink={0}
      width={ASK_RAIL_CELLS}
      height="100%"
      data-gloom-role="askg-rail"
      style={RAIL_STYLE}
      onMouseDown={onPress}
    >
      <Button label="New conversation" variant="secondary" height={1.5} onPress={onNew} />
      <ScrollBox flexGrow={1} minHeight={0} scrollY focusable={false}>
        {conversations.map((conversation) => {
          const group = railGroup(conversation, startOfToday);
          const heading = group === lastGroup ? null : group;
          lastGroup = group;
          const open = conversation.id === openId;
          const cursor = conversation.id === cursorId;
          const label = askgConversationLabel(conversation);
          return (
            <Box key={conversation.id} flexDirection="column" flexShrink={0}>
              {heading ? (
                <Box style={RAIL_HEADING_STYLE}>
                  <Text fg={colors.textMuted} selectable={false}>{heading}</Text>
                </Box>
              ) : null}
              <Box
                flexDirection="row"
                alignItems="center"
                data-gloom-role="askg-rail-row"
                data-gloom-interactive="true"
                data-gloom-reveal-scope="true"
                data-active={open ? "true" : undefined}
                backgroundColor={cursor ? colors.selected : open ? "var(--gloom-hover-fill)" : undefined}
                hoverBackgroundColor={cursor ? undefined : "var(--gloom-hover-fill)"}
                style={RAIL_ROW_STYLE}
                onMouseDown={() => onOpen(conversation.id)}
              >
                <Text
                  fg={cursor ? colors.selectedText : open ? colors.textBright : colors.text}
                  attributes={open ? TextAttributes.BOLD : TextAttributes.NONE}
                  selectable={false}
                  style={RAIL_LABEL_STYLE}
                >
                  {label}
                </Text>
                <Box flexShrink={0} data-gloom-reveal="hover">
                  <IconButton icon="close" label={`Delete ${label}`} onPress={() => onDelete(conversation.id)} />
                </Box>
              </Box>
            </Box>
          );
        })}
        {note ? (
          <Box style={RAIL_HEADING_STYLE}>
            <Text fg={colors.textMuted} selectable={false}>{note}</Text>
          </Box>
        ) : null}
      </ScrollBox>
      <Box
        flexDirection="column"
        flexShrink={0}
        data-gloom-role="askg-rail-profile"
        data-gloom-interactive="true"
        hoverBackgroundColor="var(--gloom-hover-fill)"
        style={RAIL_FOOT_STYLE}
        onMouseDown={onEditProfile}
      >
        <Text fg={colors.text} selectable={false}>About you</Text>
        <Text fg={colors.textMuted} selectable={false} style={RAIL_FOOT_DETAIL_STYLE}>
          {profile || "Markets, style, horizon"}
        </Text>
      </Box>
    </Box>
  );
}

const STRIP_STYLE = { padding: "var(--gloom-space-sm) var(--gloom-space-md)", gap: "var(--gloom-space-sm)" } as const;
const STRIP_TITLE_STYLE = { ...NATIVE_CLIP_STYLE, flex: "0 1 auto" } as const;

/** The line over the column: the rail's fold, a new conversation while the rail is away, and what the open one is called. */
function AskStrip({
  railShown,
  railFits,
  title,
  onToggleRail,
  onNew,
}: {
  railShown: boolean;
  railFits: boolean;
  title: string | null;
  onToggleRail: () => void;
  onNew: () => void;
}) {
  const colors = useThemeColors();
  return (
    <Box flexDirection="row" alignItems="center" flexShrink={0} data-gloom-role="askg-strip" style={STRIP_STYLE}>
      {railFits ? (
        <IconButton icon="sidebar" size={14} label={railShown ? "Hide conversations" : "Show conversations"} onPress={onToggleRail} />
      ) : null}
      {railShown ? null : <IconButton icon="edit" size={14} label="New conversation" onPress={onNew} />}
      {title ? <Text fg={colors.textDim} selectable={false} style={STRIP_TITLE_STYLE}>{title}</Text> : null}
    </Box>
  );
}

/**
 * The field's one control: it sends what is written, and stops an answer
 * while one is coming in. A disc in the text's own colour while there is
 * something to act on, so it is the first thing the eye finds in the field.
 */
export function AskSendControl({
  running,
  ready,
  onSend,
  onStop,
}: {
  running: boolean;
  /** Something is written. */
  ready: boolean;
  onSend: () => void;
  onStop: () => void;
}) {
  const colors = useThemeColors();
  const live = running || ready;
  return (
    <Box
      alignItems="center"
      justifyContent="center"
      data-gloom-role="askg-send"
      style={{ ...SEND_STYLE, background: live ? "var(--gloom-text-bright)" : "var(--gloom-hover-fill)" }}
    >
      {running
        ? <IconButton icon="stop" label="Stop answer" color={colors.bg} onPress={onStop} />
        : <IconButton icon="send" label="Send" color={ready ? colors.bg : undefined} disabled={!ready} onPress={onSend} />}
    </Box>
  );
}
const SEND_STYLE = { width: "calc(1.5 * var(--cell-h))", height: "calc(1.5 * var(--cell-h))", borderRadius: "var(--gloom-radius-full)" } as const;

const TITLE_STYLE = {
  display: "block",
  fontSize: "var(--gloom-type-title)",
  lineHeight: 1.25,
  textAlign: "center",
  marginBottom: "var(--gloom-space-xl)",
} as const;
const STARTERS_STYLE = { ...COLUMN_STYLE, gap: "var(--gloom-space-sm)", paddingTop: "var(--gloom-space-sm)" } as const;
const DOCK_STYLE = { ...COLUMN_STYLE, gap: "var(--gloom-space-sm)", paddingBottom: "var(--gloom-space-sm)" } as const;
const CAPTION_STYLE = { ...NATIVE_CLIP_STYLE, width: "100%", textAlign: "center" } as const;

function fieldStyle(focused: boolean) {
  return {
    background: "var(--gloom-surface-raised)",
    // Drawn inside the box, so the field keeps its size as the ring changes colour.
    boxShadow: `inset 0 0 0 1px ${focused ? "var(--gloom-accent)" : "var(--gloom-control-border)"}`,
    borderRadius: "var(--gloom-radius-lg)",
    overflow: "hidden",
  } as const;
}

/**
 * The frame. With nothing asked yet the field sits in the middle of the
 * window under `title`, the questions to start from under it; once there is
 * a conversation it takes the room above and the field stays at the foot.
 * The field is the same element either way, so a draft and the keyboard
 * stay in it when the first question goes.
 */
export function AskFullViewFrame({
  rail,
  railShown,
  railFits,
  conversationTitle,
  onToggleRail,
  onNew,
  empty,
  title,
  starters,
  conversation,
  prompts,
  field,
  fieldFocused,
  caption,
  captionTone,
  onPressColumn,
}: {
  /** The rail, drawn while `railShown`. */
  rail: ReactNode;
  railShown: boolean;
  /** The window is wide enough for the rail beside the column. */
  railFits: boolean;
  conversationTitle: string | null;
  onToggleRail: () => void;
  onNew: () => void;
  /** Nothing has been asked in the conversation on screen. */
  empty: boolean;
  title: string;
  starters: ReactNode;
  /** The scrolling conversation. */
  conversation: ReactNode;
  /** What waits on an answer over the field: an approval, a result opened, a pane attached. */
  prompts: ReactNode;
  field: ReactNode;
  fieldFocused: boolean;
  /** One quiet line under the field. */
  caption: string | null;
  captionTone: "muted" | "warning";
  onPressColumn: () => void;
}) {
  const colors = useThemeColors();
  return (
    <AskFullViewProvider value>
      <Box flexDirection="row" width="100%" height="100%" overflow="hidden" data-gloom-role="askg-full-view">
        {railShown ? rail : null}
        <Box flexDirection="column" flexGrow={1} flexShrink={1} minWidth={0} height="100%" onMouseDown={onPressColumn}>
          <AskStrip railShown={railShown} railFits={railFits} title={conversationTitle} onToggleRail={onToggleRail} onNew={onNew} />
          {empty ? (
            <Box flexDirection="column" flexGrow={2} flexShrink={1} minHeight={0} justifyContent="flex-end" paddingX={2}>
              <Box flexDirection="column" style={COLUMN_STYLE}>
                <Text fg={colors.textBright} attributes={TextAttributes.BOLD} wrapText selectable={false} style={TITLE_STYLE}>{title}</Text>
              </Box>
            </Box>
          ) : conversation}
          <Box flexDirection="column" flexShrink={0} paddingX={2}>
            <Box flexDirection="column" style={DOCK_STYLE}>
              {prompts}
              <Box flexDirection="column" data-gloom-role="askg-field" style={fieldStyle(fieldFocused)}>
                {field}
              </Box>
              <Box height={1} flexShrink={0}>
                {caption ? (
                  <Text fg={captionTone === "warning" ? colors.warning : colors.textMuted} selectable={false} style={CAPTION_STYLE}>{caption}</Text>
                ) : null}
              </Box>
            </Box>
          </Box>
          {empty ? (
            <Box flexDirection="column" flexGrow={3} flexShrink={1} minHeight={0} paddingX={2}>
              <Box flexDirection="column" alignItems="center" style={STARTERS_STYLE}>
                {starters}
              </Box>
            </Box>
          ) : null}
        </Box>
      </Box>
    </AskFullViewProvider>
  );
}

/** The scrolling part of the frame: the turns in the column, with room under the last one. */
export const ASK_CONVERSATION_COLUMN_STYLE = { ...COLUMN_STYLE, paddingBottom: "var(--gloom-space-xl)" } as const;
