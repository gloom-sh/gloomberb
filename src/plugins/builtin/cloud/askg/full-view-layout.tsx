import { t, tf } from "../../../../i18n";
import { createContext, useContext, useEffect, useRef, type ReactNode } from "react";
import { formatChordForHost, parseKeyChord, primaryModifierFor } from "../../../../app/keybindings";
import type { ASKGConversationSummary } from "../../../../api-client/askg";
import { Icon, IconButton, InputSearchBar, PaneSidebar } from "../../../../components";
import { NATIVE_CLIP_STYLE } from "../../../../components/ui/clip-style";
import { DESKTOP_LINE_HEIGHT, READER_COLUMN_FONT } from "../../../../components/reader/reader-text";
import { useThemeColors } from "../../../../theme/theme-context";
import { Box, ScrollBox, Text, TextAttributes, type InputRenderable } from "../../../../ui";
import { useReaderClockZone } from "../../../../components/use-reader-clock-zone";
import { parseInstant, readerDate } from "../../../../utils/utc-time";
import { askgConversationLabel, askgConversationListStore } from "./conversation-store";
import type { ASKGConversationListItem } from "./live-runs";
import { runStatusDisplay } from "./sidebar";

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

// On a Mac, leave Control+N to the editor's next-line command.
export const ASK_NEW_CONVERSATION = parseKeyChord(primaryModifierFor("platform") === "cmd" ? "Cmd+N" : "Ctrl+N")!;
const newConversationKey = formatChordForHost(ASK_NEW_CONVERSATION, "platform");

/** True inside the Ask tab, for the parts of a turn that are set differently there. */
const AskFullViewContext = createContext(false);
const AskFullViewProvider = AskFullViewContext.Provider;
export function useAskFullView(): boolean {
  return useContext(AskFullViewContext);
}

/** The column's width in cells, which is what a chart, a table or a pane in it is laid out in. */
export const ASK_COLUMN_CELLS = 104;
/** The rail's width in cells until someone drags it, and the least it is drawn at. */
const ASK_RAIL_CELLS = 30;
const ASK_RAIL_MIN_CELLS = 22;
/** The rail always leaves the column half its width; a window too narrow for both keeps it folded. */
const ASK_COLUMN_MIN_CELLS = ASK_COLUMN_CELLS / 2;
export const ASK_RAIL_MIN_VIEW_CELLS = ASK_RAIL_MIN_CELLS + ASK_COLUMN_MIN_CELLS;

/** How far the rail may be dragged in a window `viewCells` wide. */
function askRailRange(viewCells: number): { min: number; max: number } {
  return { min: ASK_RAIL_MIN_CELLS, max: Math.max(ASK_RAIL_MIN_CELLS, Math.min(Math.floor(viewCells / 2), viewCells - ASK_COLUMN_MIN_CELLS)) };
}

/** The rail's width in this window: as it was dragged, within what the window can spare. */
export function askRailWidth(viewCells: number, dragged: number | null): number {
  const { min, max } = askRailRange(viewCells);
  return Math.min(max, Math.max(min, Math.round(dragged ?? ASK_RAIL_CELLS)));
}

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
export const ASK_READING_FACE = { fontFamily: "var(--gloom-font-reading)" } as const;
/** The app's face, for what is data inside the tab: labels, figures, panes. */
export const ASK_DATA_FACE = { fontFamily: "var(--gloom-font-mono)" } as const;

/** A line of the tab's prose against its own size: a little more air than a reader's column, which is narrower. */
const ASK_LINE_HEIGHT = DESKTOP_LINE_HEIGHT + 0.1;

/** Reading type, for what was answered; every block, row and control keeps the app's size. */
export const ASK_PROSE_STYLE = { ...ASK_READING_FACE, fontSize: READER_COLUMN_FONT, "--cell-h": `${ASK_LINE_HEIGHT}em` } as const;

/** The space over a list item of an answer, so each point reads as one. */
export const ASK_LIST_GAP = "var(--gloom-space-sm)";

/** A heading inside an answer: one size over its prose. */
export const ASK_HEADING_STYLE = {
  fontSize: "var(--gloom-type-heading)",
  fontWeight: "var(--gloom-weight-bold)",
  lineHeight: 1.35,
  paddingTop: "var(--gloom-space-sm)",
} as const;

/** The question, as the title of what answers it. */
const ASK_QUESTION_STYLE = {
  ...ASK_READING_FACE,
  fontSize: "var(--gloom-type-title)",
  fontWeight: "var(--gloom-weight-bold)",
  "--cell-h": "1.3em",
  width: "100%",
  boxSizing: "border-box",
} as const;
/** A question of a few lines: a heading, not a title. */
const ASK_QUESTION_MEDIUM_STYLE = { ...ASK_QUESTION_STYLE, fontSize: "var(--gloom-type-heading)", "--cell-h": "1.45em" } as const;
/** A question written out at length is read, not glanced at: the prose's own size and weight, set apart by a rule. */
const ASK_QUESTION_LONG_STYLE = {
  ...ASK_PROSE_STYLE,
  width: "100%",
  boxSizing: "border-box",
  borderLeft: "2px solid var(--gloom-hairline)",
  paddingLeft: "var(--gloom-space-md)",
} as const;
/** The most characters a title holds: about two lines of the column. */
const QUESTION_TITLE_CHARACTERS = 110;
/** The most a heading holds: about four. */
const QUESTION_HEADING_CHARACTERS = 280;

/** How a question is set, by how much of it there is: a title, a heading, or prose. */
export function askQuestionStyle(text: string) {
  const words = text.trim();
  const paragraphs = words.split(/\n\s*\n/).length;
  if (words.length <= QUESTION_TITLE_CHARACTERS && paragraphs === 1) return ASK_QUESTION_STYLE;
  if (words.length <= QUESTION_HEADING_CHARACTERS && paragraphs <= 2) return ASK_QUESTION_MEDIUM_STYLE;
  return ASK_QUESTION_LONG_STYLE;
}

function sameWords(text: string): string {
  return text.replace(/\s+/g, " ").trim().toLowerCase();
}

/**
 * A conversation's title is the opening of its first question until someone
 * renames it. While it is, the strip does not say it: the question is on the
 * page, as the title of its answer.
 */
export function askTitleRepeatsQuestion(title: string | null, question: string | undefined): boolean {
  if (!title || !question) return false;
  const opening = sameWords(title).replace(/(\u2026|\.\.\.)$/, "").trim();
  return opening.length > 0 && sameWords(question).startsWith(opening);
}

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
  ...ASK_READING_FACE,
  padding: "var(--gloom-space-sm)",
  gap: "var(--gloom-space-xs)",
  boxSizing: "border-box",
} as const;
/** The search and the new conversation, on one line. */
const RAIL_HEAD_STYLE = { gap: "var(--gloom-space-xs)" } as const;
const RAIL_SEARCH_STYLE = {
  flex: "1 1 auto",
  minWidth: 0,
  gap: "var(--gloom-space-xs)",
  padding: "var(--gloom-space-xs) var(--gloom-space-sm)",
  borderRadius: "var(--gloom-radius-md)",
  boxSizing: "border-box",
  cursor: "text",
} as const;
const RAIL_ROW_STYLE = {
  borderRadius: "var(--gloom-radius-md)",
  padding: "var(--gloom-space-xs) var(--gloom-space-sm)",
  gap: "var(--gloom-space-xs)",
  cursor: "pointer",
  boxSizing: "border-box",
} as const;
const RAIL_LABEL_STYLE = { ...NATIVE_CLIP_STYLE, flex: "1 1 auto" } as const;
const RAIL_STATUS_STYLE = { flexShrink: 0, fontSize: "var(--gloom-type-caption)" } as const;
const RAIL_HEADING_STYLE = { padding: "var(--gloom-space-sm) var(--gloom-space-sm) var(--gloom-space-xs)" } as const;
/**
 * The rail's foot: what Gloom knows about the person, under a rule of its
 * own. The rule runs the rail's whole width, so the foot reaches past the
 * rail's inset on three sides and puts the same inset back inside, with its
 * words on the line the rows' words are on.
 */
const RAIL_FOOT_STYLE = {
  cursor: "pointer",
  boxSizing: "border-box",
  borderTop: "1px solid var(--gloom-hairline)",
  margin: "0 calc(-1 * var(--gloom-space-sm)) calc(-1 * var(--gloom-space-sm))",
  padding: "var(--gloom-space-md) var(--gloom-space-lg)",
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

/** How long the pointer stays on a row before its conversation is read ahead. */
const RAIL_REST_MS = 60;

/**
 * The conversations, newest first under the day they were last used, with a
 * new one started from the top. A row opens on a press and offers its delete
 * under the pointer; while the list has the keyboard, `cursorId` is the row it is on.
 */
export function AskRail({
  width,
  viewWidth,
  conversations,
  openId,
  cursorId,
  note,
  profile,
  focused,
  searchQuery,
  searchFocused,
  searchFocusToken,
  onSearchChange,
  onSearchFocus,
  onSearchBlur,
  onSearchNavigateDown,
  onEditProfile,
  onNew,
  onOpen,
  onRest,
  onDelete,
  onPress,
  onResized,
}: {
  /** In cells: the rail's own (`askRailWidth`), and the window's it is dragged in. */
  width: number;
  viewWidth: number;
  conversations: readonly ASKGConversationListItem[];
  openId: string | null;
  cursorId: string | null;
  /** The list could not be read, or is being read for the first time. */
  note: string | null;
  /** What the person wrote about how they invest; empty when nothing. */
  profile: string;
  focused: boolean;
  searchQuery: string;
  searchFocused: boolean;
  searchFocusToken: number;
  onSearchChange: (query: string) => void;
  onSearchFocus: () => void;
  onSearchBlur: () => void;
  onSearchNavigateDown: () => void;
  onEditProfile: () => void;
  onNew: () => void;
  onOpen: (conversationId: string) => void;
  /** The pointer came to rest on a row: the one most likely opened next. */
  onRest: (conversationId: string) => void;
  onDelete: (conversationId: string) => void;
  /** A press anywhere on the rail, before what it lands on acts. */
  onPress: () => void;
  /** A drag of its edge settled. */
  onResized: () => void;
}) {
  const colors = useThemeColors();
  useReaderClockZone();
  const searchInputRef = useRef<InputRenderable | null>(null);
  const now = Date.now();
  let lastGroup: string | null = null;
  // A pointer crossing the list on its way elsewhere rests on nothing.
  const restTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const rest = (conversationId: string | null) => {
    if (restTimer.current) clearTimeout(restTimer.current);
    restTimer.current = conversationId ? setTimeout(() => onRest(conversationId), RAIL_REST_MS) : null;
  };
  useEffect(() => () => {
    if (restTimer.current) clearTimeout(restTimer.current);
  }, []);
  return (
    <PaneSidebar
      width={width}
      height={1}
      focused={false}
      resize={{
        ...askRailRange(viewWidth),
        onResize: (next) => askgConversationListStore.setRailWidth(next),
        onResizeEnd: (next) => {
          askgConversationListStore.setRailWidth(next, true);
          onResized();
        },
      }}
    >
    <Box
      flexDirection="column"
      width="100%"
      height="100%"
      data-gloom-role="askg-rail"
      style={RAIL_STYLE}
      onMouseDown={onPress}
    >
      <Box flexDirection="row" alignItems="center" flexShrink={0} style={RAIL_HEAD_STYLE}>
        <Box
          flexDirection="row"
          alignItems="center"
          data-gloom-role="askg-rail-search"
          style={{
            ...RAIL_SEARCH_STYLE,
            background: searchFocused ? "var(--gloom-surface-raised)" : "var(--gloom-hover-fill)",
            boxShadow: searchFocused ? "inset 0 0 0 1px var(--gloom-control-border)" : undefined,
          }}
          onMouseDown={onSearchFocus}
        >
          <Icon name="search" size={12} color={searchFocused ? colors.text : colors.textMuted} />
          <InputSearchBar
            appearance="plain"
            value={searchQuery}
            focused={focused}
            active={searchFocused}
            width="100%"
            focusToken={searchFocusToken}
            inputRef={searchInputRef}
            placeholder={t("Search")}
            debounceMs={0}
            onFocus={onSearchFocus}
            onBlur={onSearchBlur}
            onQueryChange={onSearchChange}
            onNavigateDown={onSearchNavigateDown}
            onSubmit={onSearchNavigateDown}
          />
        </Box>
        <IconButton icon="edit" size={14} label="New conversation" shortcut={newConversationKey} onPress={onNew} />
      </Box>
      <ScrollBox flexGrow={1} minHeight={0} scrollY focusable={false}>
        {conversations.map((conversation) => {
          const group = askRailGroup(conversation, now);
          const heading = group === lastGroup ? null : group;
          lastGroup = group;
          const open = conversation.id === openId;
          const cursor = conversation.id === cursorId;
          const label = askgConversationLabel(conversation);
          const badge = runStatusDisplay(conversation.runStatus, cursor, false);
          return (
            <Box key={conversation.id} flexDirection="column" flexShrink={0}>
              {heading ? (
                <Box style={RAIL_HEADING_STYLE}>
                  <Text fg={colors.textMuted} selectable={false}>{t(heading)}</Text>
                </Box>
              ) : null}
              <Box
                flexDirection="row"
                alignItems="center"
                data-gloom-role="askg-rail-row"
                data-gloom-interactive="true"
                data-gloom-reveal-scope="true"
                data-active={open ? "true" : undefined}
                data-run-status={conversation.runStatus}
                backgroundColor={cursor ? colors.selected : open ? "var(--gloom-hover-fill)" : undefined}
                hoverBackgroundColor={cursor ? undefined : "var(--gloom-hover-fill)"}
                style={RAIL_ROW_STYLE}
                onMouseDown={() => onOpen(conversation.id)}
                onMouseOver={() => rest(conversation.id)}
                onMouseOut={() => rest(null)}
              >
                <Text
                  fg={cursor ? colors.selectedText : open ? colors.textBright : colors.text}
                  attributes={open ? TextAttributes.BOLD : TextAttributes.NONE}
                  selectable={false}
                  style={RAIL_LABEL_STYLE}
                >
                  {label}
                </Text>
                {badge ? (
                  <Text fg={badge.color} selectable={false} style={RAIL_STATUS_STYLE}>
                    {badge.text}
                  </Text>
                ) : null}
                <Box flexShrink={0} data-gloom-reveal="hover">
                  <IconButton icon="close" label={tf("Delete {label}", { label })} onPress={() => onDelete(conversation.id)} />
                </Box>
              </Box>
            </Box>
          );
        })}
        {note ? (
          <Box style={RAIL_HEADING_STYLE}>
            <Text fg={colors.textMuted} selectable={false}>{t(note)}</Text>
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
        <Text fg={colors.text} selectable={false}>{t("About you")}</Text>
        <Text fg={colors.textMuted} selectable={false} style={RAIL_FOOT_DETAIL_STYLE}>
          {profile || t("Markets, style, horizon")}
        </Text>
      </Box>
    </Box>
    </PaneSidebar>
  );
}

const STRIP_STYLE = { padding: "var(--gloom-space-sm) var(--gloom-space-md)", gap: "var(--gloom-space-sm)" } as const;
const STRIP_TITLE_STYLE = { ...NATIVE_CLIP_STYLE, flex: "0 1 auto" } as const;

/**
 * The line over the column: the rail's fold, a new conversation while the rail is away, what the open one is called,
 * and at its far end what Ask sends, which is there whatever the page shows.
 */
function AskStrip({
  railShown,
  railFits,
  title,
  onToggleRail,
  onNew,
  onExplain,
}: {
  railShown: boolean;
  railFits: boolean;
  title: string | null;
  onToggleRail: () => void;
  onNew: () => void;
  onExplain: () => void;
}) {
  const colors = useThemeColors();
  return (
    <Box flexDirection="row" alignItems="center" flexShrink={0} data-gloom-role="askg-strip" style={STRIP_STYLE}>
      {railFits ? (
        <IconButton icon="sidebar" size={14} label={railShown ? "Hide conversations" : "Show conversations"} onPress={onToggleRail} />
      ) : null}
      {railShown ? null : <IconButton icon="edit" size={14} label="New conversation" shortcut={newConversationKey} onPress={onNew} />}
      {title ? <Text fg={colors.textDim} selectable={false} style={STRIP_TITLE_STYLE}>{title}</Text> : null}
      <Box flexGrow={1} />
      <IconButton icon="info" size={14} label="What Ask sends" hasPopup="dialog" onPress={onExplain} />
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
      alignItems="center"
      justifyContent="center"
      flexShrink={0}
      data-gloom-role="askg-send"
      data-gloom-interactive={live ? "true" : undefined}
      aria-label={t(running ? "Stop answer" : "Send")}
      title={t(running ? "Stop answer" : "Send")}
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
      <Icon name={running ? "stop" : "send"} color={ink} size={14} />
    </Box>
  );
}
/** As tall as the field's line and its room allow, and square: the arrow says what it does. */
const SEND_STYLE = {
  width: "calc(28px * var(--gloom-font-scale))",
  height: "calc(28px * var(--gloom-font-scale))",
  borderRadius: "var(--gloom-radius-md)",
  boxSizing: "border-box",
} as const;

const HERO_STYLE = { ...COLUMN_STYLE, ...ASK_READING_FACE, paddingTop: "calc(3 * var(--cell-h))", paddingBottom: "var(--gloom-space-lg)" } as const;
/**
 * The field's type, which its composer reads (`WebMessageComposer`, bare): a
 * line and the room above and under it. A conversation's is the prose's
 * size; the first look's is a step up, on a page that has nothing else to
 * read yet. Either is one line tall until the question is longer.
 */
const FIELD_TYPE = {
  "--gloom-field-type": "var(--gloom-type-body)",
  "--gloom-field-line": "calc(22px * var(--gloom-font-scale))",
  "--gloom-field-pad": "var(--gloom-space-sm)",
} as const;
const FIRST_LOOK_FIELD_TYPE = {
  "--gloom-field-type": "var(--gloom-type-heading)",
  "--gloom-field-line": "calc(24px * var(--gloom-font-scale))",
  "--gloom-field-pad": "var(--gloom-space-md)",
} as const;
/** The field's height for a question of `lines` lines, in the type above. */
export function askFieldHeight(lines: number): string {
  return `calc(${Math.max(1, lines)} * var(--gloom-field-line) + 2 * var(--gloom-field-pad))`;
}
/**
 * The page's one title. It is the only type in the app above the title size:
 * the tab is the one surface that opens on a title and nothing else.
 */
const HERO_TITLE_STYLE = { display: "block", fontSize: "calc(28px * var(--gloom-font-scale))", lineHeight: 1.15, letterSpacing: "-0.01em" } as const;
const DOCK_STYLE = { ...COLUMN_STYLE, gap: "var(--gloom-space-sm)", paddingBottom: "var(--gloom-space-sm)" } as const;
const CAPTION_STYLE = { ...NATIVE_CLIP_STYLE, ...ASK_DATA_FACE, width: "100%" } as const;
/** What the first look offers under the field: it scrolls, the title and the field stay. */
const FIRST_LOOK_STYLE = { ...COLUMN_STYLE, ...ASK_READING_FACE, gap: "var(--gloom-space-xl)", paddingTop: "var(--gloom-space-sm)", paddingBottom: "calc(2 * var(--cell-h))" } as const;

function fieldStyle(focused: boolean, firstLook: boolean) {
  return {
    ...ASK_READING_FACE,
    ...(firstLook ? FIRST_LOOK_FIELD_TYPE : FIELD_TYPE),
    fontSize: "var(--gloom-field-type)",
    background: "var(--gloom-surface-raised)",
    // Drawn inside the box, so the field keeps its size as the ring changes colour.
    boxShadow: `inset 0 0 0 1px ${focused ? "color-mix(in srgb, var(--gloom-accent) 45%, var(--gloom-control-border))" : "var(--gloom-control-border)"}`,
    borderRadius: "var(--gloom-radius-lg)",
    overflow: "hidden",
  } as const;
}

/**
 * The frame. With nothing asked yet the tab opens on its title and the field
 * under it, and what the first look offers scrolls under that (`firstLook`);
 * once there is a conversation it takes the room above and the field stays
 * at the foot. The field is the same element either way, so a draft and the
 * keyboard stay in it when the first question goes; it carries its own
 * control, which sends or stops.
 */
export function AskFullViewFrame({
  rail,
  railShown,
  railFits,
  conversationTitle,
  onToggleRail,
  onNew,
  onExplain,
  empty,
  title,
  firstLook,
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
  /** What the open conversation is called, when that is more than its first question says (`askTitleRepeatsQuestion`). */
  conversationTitle: string | null;
  onToggleRail: () => void;
  onNew: () => void;
  /** Opens what Ask sends (data-explained.tsx). */
  onExplain: () => void;
  /** Nothing has been asked in the conversation on screen. */
  empty: boolean;
  /** The page's title, and all the first look says of itself. */
  title: string;
  /** What the first look offers under the field: signals, names, questions to start from. */
  firstLook: ReactNode;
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
          <AskStrip railShown={railShown} railFits={railFits} title={conversationTitle} onToggleRail={onToggleRail} onNew={onNew} onExplain={onExplain} />
          {empty ? (
            <Box flexDirection="column" flexShrink={0} paddingX={2}>
              <Box flexDirection="column" data-gloom-role="askg-hero" style={HERO_STYLE}>
                <Text fg={colors.textBright} attributes={TextAttributes.BOLD} wrapText selectable={false} style={HERO_TITLE_STYLE}>{title}</Text>
              </Box>
            </Box>
          ) : conversation}
          <Box flexDirection="column" flexShrink={0} paddingX={2}>
            <Box flexDirection="column" style={DOCK_STYLE}>
              {prompts}
              <Box flexDirection="column" data-gloom-role="askg-field" style={fieldStyle(fieldFocused, empty)}>
                {field}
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
