import { createContext, useContext, type ReactNode } from "react";
import type { ASKGConversationSummary } from "../../../../api-client/askg";
import { Button, Icon, IconButton } from "../../../../components";
import { NATIVE_CLIP_STYLE } from "../../../../components/ui/clip-style";
import { DESKTOP_LINE_HEIGHT, READER_COLUMN_FONT } from "../../../../components/reader/reader-text";
import { useThemeColors } from "../../../../theme/theme-context";
import { Box, ScrollBox, Text, TextAttributes } from "../../../../ui";
import { useReaderClockZone } from "../../../../components/use-reader-clock-zone";
import { parseInstant, readerDate } from "../../../../utils/utc-time";
import { askgConversationLabel } from "./conversation-store";

/**
 * The Ask tab's frame (see `full-view.ts`): the conversations down a rail on
 * the left that folds away, and beside it one centred column that holds the
 * conversation and the field under it. Desktop only, so it is laid out in
 * CSS from the tokens; the Ask Gloom pane fills it with the same parts it
 * draws in a layout.
 *
 * The tab is a page to read, not a pane: its words are set in the reading
 * face (`--gloom-font-reading`), and what is data in it (a label, a figure,
 * a pane an answer holds) goes back to the app's monospace.
 */

/** True inside the Ask tab, for the parts of a turn that are set differently there. */
const AskFullViewContext = createContext(false);
const AskFullViewProvider = AskFullViewContext.Provider;
export function useAskFullView(): boolean {
  return useContext(AskFullViewContext);
}

/** The column's width in cells, which is what a chart, a table or a pane in it is laid out in. */
export const ASK_COLUMN_CELLS = 104;
/** The rail's width in cells. */
export const ASK_RAIL_CELLS = 30;
/** The window width, in cells, under which the rail would leave the column less than half its width: there it stays folded. */
export const ASK_RAIL_MIN_VIEW_CELLS = ASK_RAIL_CELLS + ASK_COLUMN_CELLS / 2;

/** The centred column: the conversation, a prompt over the field and the field are all this wide. */
const COLUMN_STYLE = {
  width: "100%",
  maxWidth: `calc(${ASK_COLUMN_CELLS} * var(--cell-w))`,
  marginLeft: "auto",
  marginRight: "auto",
  minWidth: 0,
  boxSizing: "border-box",
} as const;

/** The reading face, for the tab's words. */
const ASK_READING_FACE = { fontFamily: "var(--gloom-font-reading)" } as const;
/** The app's face, for what is data inside the tab: labels, figures, panes. */
export const ASK_DATA_FACE = { fontFamily: "var(--gloom-font-mono)" } as const;

/** Reading type, for what was answered; every block, row and control keeps the app's size. */
export const ASK_PROSE_STYLE = { ...ASK_READING_FACE, fontSize: READER_COLUMN_FONT, "--cell-h": `${DESKTOP_LINE_HEIGHT}em` } as const;

/** A heading inside an answer: one size over its prose. */
export const ASK_HEADING_STYLE = {
  fontSize: "var(--gloom-type-heading)",
  fontWeight: "var(--gloom-weight-bold)",
  lineHeight: 1.35,
  paddingTop: "var(--gloom-space-sm)",
} as const;

/** The question, as the title of what answers it. */
export const ASK_QUESTION_STYLE = {
  ...ASK_READING_FACE,
  fontSize: "var(--gloom-type-title)",
  fontWeight: "var(--gloom-weight-bold)",
  "--cell-h": "1.3em",
  width: "100%",
  boxSizing: "border-box",
} as const;

/** A label over a block of the tab: small capitals in the app's face. */
export const ASK_LABEL_STYLE = {
  ...ASK_DATA_FACE,
  fontSize: "var(--gloom-type-caption)",
  letterSpacing: "0.08em",
  textTransform: "uppercase",
} as const;

/** A card of the tab: one hairline, the control radius, the raised surface. */
export const ASK_CARD_STYLE = {
  background: "var(--gloom-surface-raised)",
  boxShadow: "inset 0 0 0 1px var(--gloom-hairline)",
  borderRadius: "var(--gloom-radius-md)",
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

/** When a conversation was last used, on the reader's clock, as the rail groups it. */
export function askRailGroup(
  conversation: Pick<ASKGConversationSummary, "lastMessageAt" | "updatedAt">,
  now = Date.now(),
): string {
  const raw = conversation.lastMessageAt ?? conversation.updatedAt;
  const at = raw ? parseInstant(raw) : Number.NaN;
  if (!Number.isFinite(at)) return "Today";
  const day = readerDate(at), today = readerDate(now);
  const daysAgo = Math.round((Date.parse(today) - Date.parse(day)) / DAY_MS);
  if (daysAgo <= 0) return "Today";
  if (daysAgo === 1) return "Yesterday";
  if (daysAgo <= 7) return "This week";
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
  useReaderClockZone();
  const now = Date.now();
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
          const group = askRailGroup(conversation, now);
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
 * while one is coming in. Filled in the text's own colour while there is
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
  const ink = live ? colors.bg : colors.textMuted;
  return (
    <Box
      flexDirection="row"
      alignItems="center"
      flexShrink={0}
      data-gloom-role="askg-send"
      data-gloom-interactive={live ? "true" : undefined}
      aria-label={running ? "Stop answer" : "Send"}
      aria-disabled={live ? undefined : "true"}
      style={{ ...SEND_STYLE, background: live ? "var(--gloom-text-bright)" : "var(--gloom-hover-fill)", cursor: live ? "pointer" : "default" }}
      onMouseDown={(event: { stopPropagation?: () => void; preventDefault?: () => void }) => {
        // The field keeps the keyboard: the press is the control's alone.
        event.preventDefault?.();
        event.stopPropagation?.();
        if (running) onStop();
        else if (ready) onSend();
      }}
    >
      <Text fg={ink} attributes={TextAttributes.BOLD} selectable={false}>{running ? "Stop" : "Ask"}</Text>
      <Icon name={running ? "stop" : "send"} color={ink} size={12} />
    </Box>
  );
}
const SEND_STYLE = {
  ...ASK_READING_FACE,
  gap: "var(--gloom-space-xs)",
  padding: "var(--gloom-space-xs) var(--gloom-space-md)",
  borderRadius: "var(--gloom-radius-md)",
  boxSizing: "border-box",
} as const;

const HERO_STYLE = { ...COLUMN_STYLE, ...ASK_READING_FACE, paddingTop: "calc(3 * var(--cell-h))", paddingBottom: "var(--gloom-space-lg)", gap: "var(--gloom-space-sm)" } as const;
/**
 * The page's one title. It is the only type in the app above the title size:
 * the tab is the one surface that opens on a title and nothing else.
 */
const HERO_TITLE_STYLE = { display: "block", fontSize: "calc(28px * var(--gloom-font-scale))", lineHeight: 1.15, letterSpacing: "-0.01em" } as const;
const HERO_LINE_STYLE = { display: "block", fontSize: "var(--gloom-type-heading)", lineHeight: 1.5 } as const;
const DOCK_STYLE = { ...COLUMN_STYLE, gap: "var(--gloom-space-sm)", paddingBottom: "var(--gloom-space-sm)" } as const;
const FIELD_FOOT_STYLE = {
  padding: "var(--gloom-space-sm) var(--gloom-space-sm) var(--gloom-space-sm) var(--gloom-space-md)",
  borderTop: "1px solid var(--gloom-hairline)",
  gap: "var(--gloom-space-sm)",
} as const;
const CAPTION_STYLE = { ...NATIVE_CLIP_STYLE, ...ASK_DATA_FACE, width: "100%" } as const;
/** What the first look offers under the field: it scrolls, the title and the field stay. */
const FIRST_LOOK_STYLE = { ...COLUMN_STYLE, ...ASK_READING_FACE, gap: "var(--gloom-space-xl)", paddingTop: "var(--gloom-space-sm)", paddingBottom: "calc(2 * var(--cell-h))" } as const;

function fieldStyle(focused: boolean) {
  return {
    ...ASK_READING_FACE,
    fontSize: "var(--gloom-type-body)",
    background: "var(--gloom-surface-raised)",
    // Drawn inside the box, so the field keeps its size as the ring changes colour.
    boxShadow: `inset 0 0 0 1px ${focused ? "var(--gloom-accent)" : "var(--gloom-control-border)"}`,
    borderRadius: "var(--gloom-radius-lg)",
    overflow: "hidden",
  } as const;
}

/**
 * The frame. With nothing asked yet the tab opens on its title and the field
 * under it, and what the first look offers scrolls under that (`firstLook`);
 * once there is a conversation it takes the room above and the field stays
 * at the foot. The field is the same element either way, so a draft and the
 * keyboard stay in it when the first question goes.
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
  line,
  firstLook,
  conversation,
  prompts,
  field,
  fieldFocused,
  fieldHint,
  send,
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
  /** One sentence under the title. */
  line: string;
  /** What the first look offers under the field: signals, names, questions to start from. */
  firstLook: ReactNode;
  /** The scrolling conversation. */
  conversation: ReactNode;
  /** What waits on an answer over the field: an approval, a result opened, a pane attached. */
  prompts: ReactNode;
  field: ReactNode;
  fieldFocused: boolean;
  /** The keys that send and break a line, in the field's foot on the first look. */
  fieldHint: string;
  /** The control that sends, in the field's foot on the first look; in a conversation the field carries it. */
  send: ReactNode;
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
            <Box flexDirection="column" flexShrink={0} paddingX={2}>
              <Box flexDirection="column" data-gloom-role="askg-hero" style={HERO_STYLE}>
                <Text fg={colors.textBright} attributes={TextAttributes.BOLD} wrapText selectable={false} style={HERO_TITLE_STYLE}>{title}</Text>
                <Text fg={colors.textDim} wrapText selectable={false} style={HERO_LINE_STYLE}>{line}</Text>
              </Box>
            </Box>
          ) : conversation}
          <Box flexDirection="column" flexShrink={0} paddingX={2}>
            <Box flexDirection="column" style={DOCK_STYLE}>
              {prompts}
              <Box flexDirection="column" data-gloom-role="askg-field" style={fieldStyle(fieldFocused)}>
                {field}
                {empty ? (
                  <Box flexDirection="row" alignItems="center" justifyContent="space-between" flexShrink={0} style={FIELD_FOOT_STYLE}>
                    <Text fg={colors.textMuted} selectable={false} style={ASK_DATA_FACE}>{fieldHint}</Text>
                    {send}
                  </Box>
                ) : null}
              </Box>
              {caption ? (
                <Box height={1} flexShrink={0}>
                  <Text fg={captionTone === "warning" ? colors.warning : colors.textMuted} selectable={false} style={CAPTION_STYLE}>{caption}</Text>
                </Box>
              ) : null}
            </Box>
          </Box>
          {empty ? (
            <ScrollBox flexGrow={1} minHeight={0} scrollY focusable={false} paddingX={2}>
              <Box flexDirection="column" data-gloom-role="askg-first-look" style={FIRST_LOOK_STYLE}>
                {firstLook}
              </Box>
            </ScrollBox>
          ) : null}
        </Box>
      </Box>
    </AskFullViewProvider>
  );
}

/** The scrolling part of the frame: the turns in the column, with room under the last one. */
export const ASK_CONVERSATION_COLUMN_STYLE = { ...COLUMN_STYLE, paddingBottom: "var(--gloom-space-xl)" } as const;
