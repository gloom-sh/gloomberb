import type { ReactNode } from "react";
import { Box, Text, TextAttributes, type TextareaRenderable } from "../../../../../ui";
import { getMessageComposerBlockHeight, MessageComposer, Button, Icon, ListView, terminalButtonColumns } from "../../../../../components/ui";
import { colors } from "../../../../../theme/colors";
import { t } from "../../../../../i18n";
import { displayWidth } from "../../../../../utils/format";
import { ClippedText } from "../../../../../components/ui/display";
import { NATIVE_CLIP_STYLE } from "../../../../../components/ui/clip-style";
import type { ChatMessage } from "../../../../../api-client";
import { InlineAuthActions } from "../../../../cloud-ui";
import { COMPOSER_ACTION_WIDTH } from "../layout";
import { isManagedBot } from "../ghost-user";
import { ChatBotIcon } from "../message/person-icons";
import type { ChatDraftAttachment } from "../controller/attachments";
import { DesktopChatAttachButton, DesktopChatAttachmentStrip } from "../attachments/desktop";
import { TerminalChatAttachmentRows } from "../attachments/terminal";
import type { TransferFile } from "../attachments/transfer";
import { DesktopComposerEmojiButton } from "../message/emotes";
import { DesktopComposerPaneChips, TerminalComposerPaneChips } from "../message/pane-chip";
import type { ComposerShareLink } from "../pane-links/composer";
import type { ChatMessagePaneLink } from "../pane-links/model";

const DESKTOP_CHAT_INPUT_TOP_MARGIN_PX = 6;
/** A reply's or an edit's preview gives way to Cancel after it, cut in CSS. */
const PREVIEW_CLIP_STYLE = { ...NATIVE_CLIP_STYLE, flex: "0 1 auto" } as const;

function deskPromptRows(nativePaneChrome: boolean | undefined): number {
  return nativePaneChrome ? 2 : 1;
}

/** In a narrow split the button carries the plan name on its own. */
function DeskPostingPrompt({ contentWidth, nativePaneChrome, upgradeToPost }: {
  contentWidth: number;
  nativePaneChrome: boolean | undefined;
  upgradeToPost: () => Promise<void>;
}) {
  const note = t("Posting requires Pro");
  const action = t("Upgrade");
  const fullAction = t("Upgrade to Pro");
  // Allow two cells for the lock, gaps and the button inset.
  const showNote = contentWidth >= displayWidth(note) + terminalButtonColumns({ label: action }) + 6;
  const label = !showNote && contentWidth >= terminalButtonColumns({ label: fullAction }) ? fullAction : action;
  const showLock = contentWidth >= terminalButtonColumns({ label }) + 4;
  return (
    <Box
      width={contentWidth + 2}
      height={deskPromptRows(nativePaneChrome)}
      paddingX={1}
      flexDirection="row"
      alignItems="center"
      justifyContent={showNote ? "space-between" : "center"}
      gap={1}
      backgroundColor={nativePaneChrome ? colors.panel : undefined}
      style={nativePaneChrome ? { borderTop: `1px solid ${colors.border}` } : undefined}
    >
      {showLock && (
        <Box flexDirection="row" alignItems="center" gap={1}>
          <Icon name="lock" color={nativePaneChrome ? "var(--gloom-locked)" : colors.textDim} />
          {showNote && <Text fg={colors.textDim}>{note}</Text>}
        </Box>
      )}
      <Button label={label} title={fullAction} variant="primary" onPress={upgradeToPost} />
    </Box>
  );
}

/** Email verification and saved login prompts have a separate action row. */
function chatAuthPromptRows(nativePaneChrome: boolean | undefined): number {
  return nativePaneChrome ? 4 : 3;
}

interface MutableRef<T> {
  current: T;
}

interface ChatComposerAreaProps {
  /** The first-chat handle prompt, drawn above everything else once you can send. */
  handlePrompt?: ReactNode;
  upgradeToPost: (() => Promise<void>) | null;
  canSend: boolean;
  cancelEditMessage: () => void;
  clearReplyTarget: () => void;
  commitLocalDraft: (draft: string) => void;
  composerHeight: number;
  composerWidth: number;
  contentWidth: number;
  focused: boolean;
  focusComposer: () => void;
  inputFocused: boolean;
  inputPlaceholder: string;
  inputRef: MutableRef<TextareaRenderable | null>;
  inputValueRef: MutableRef<string>;
  nativePaneChrome: boolean | undefined;
  editingMessage: ChatMessage | null;
  editingPreview: string;
  replyPreview: string;
  replyTo: ChatMessage | null;
  sendMessage: () => void;
  /** People after @, functions after a backtick, or emotes after a colon: one list at a time. */
  suggestions: ChatComposerSuggestion[];
  mentionSelectedIndex: number;
  onMentionCursorChange: () => void;
  onMentionSelect: (index?: number) => boolean;
  /** Desktop and web: an emoji or emote picked from the composer's button. */
  onInsertEmoji: (emoji: string) => void;
  user: { id: string; username: string; emailVerified: boolean } | null;
  /** Images waiting for the next message. */
  draftAttachments: ChatDraftAttachment[];
  /** The server takes images and nothing (an edit) rules them out. */
  canAttach: boolean;
  onAttachFiles: (files: TransferFile[]) => void;
  onRemoveAttachment: (localId: string) => void;
  onRetryAttachment: (localId: string) => void;
  /** Share links pasted into the field, waiting as the chips the message will show. */
  draftLinks: readonly ComposerShareLink[];
  onOpenDraftLink: (link: ChatMessagePaneLink) => void;
  /** Takes out the chip at this place in `draftLinks`. */
  onRemoveDraftLink: (index: number) => void;
  /** Filled by the desktop attach button, so the pane menu can open its picker. */
  attachPickerRef: { current: (() => void) | null };
}

/** A row of the list over the composer: a handle, a function's code with its name at the end, or an emote with its picture. */
interface ChatComposerSuggestion {
  id: string;
  label: string;
  detail?: string;
  leading?: ReactNode;
}

function ChatMentionSuggestions({
  contentWidth,
  onSelect,
  selectedIndex,
  suggestions,
}: {
  contentWidth: number;
  onSelect: (index?: number) => boolean;
  selectedIndex: number;
  suggestions: ChatComposerSuggestion[];
}) {
  if (suggestions.length === 0) return null;
  const width = Math.max(18, Math.min(contentWidth, 44));
  return (
    <Box width={width}>
      <ListView
        items={suggestions}
        selectedIndex={selectedIndex}
        height={suggestions.length}
        rowGap={0}
        surface="framed"
        bgColor={colors.panel}
        onActivate={(_, index) => { onSelect(index); }}
      />
    </Box>
  );
}

export function ChatComposerArea({
  handlePrompt,
  upgradeToPost,
  canSend,
  cancelEditMessage,
  clearReplyTarget,
  commitLocalDraft,
  composerHeight,
  composerWidth,
  contentWidth,
  focused,
  focusComposer,
  inputFocused,
  inputPlaceholder,
  inputRef,
  inputValueRef,
  nativePaneChrome,
  editingMessage,
  editingPreview,
  replyPreview,
  replyTo,
  sendMessage,
  suggestions,
  mentionSelectedIndex,
  onMentionCursorChange,
  onMentionSelect,
  onInsertEmoji,
  user,
  draftAttachments,
  canAttach,
  onAttachFiles,
  onRemoveAttachment,
  onRetryAttachment,
  draftLinks,
  onOpenDraftLink,
  onRemoveDraftLink,
  attachPickerRef,
}: ChatComposerAreaProps) {
  if (upgradeToPost) {
    return <DeskPostingPrompt contentWidth={contentWidth} nativePaneChrome={nativePaneChrome} upgradeToPost={upgradeToPost} />;
  }
  if (!canSend) {
    const prompt = user ? t("Verify your email to send messages.") : t("Saved login found. Log in again to send.");
    return (
      // Inset like the transcript above it, so the prompt lines up with the messages.
      <Box width={contentWidth + 2} paddingX={1} height={chatAuthPromptRows(nativePaneChrome)} flexDirection="column">
        <ClippedText fg={colors.positive} text={prompt} width={contentWidth} />
        <Box marginTop={1} flexDirection="row">
          <InlineAuthActions showSignup={false} needsVerification={!!user} placement="chat-composer" />
        </Box>
      </Box>
    );
  }

  return (
    <>
      {nativePaneChrome && (
        <Box
          width={composerWidth}
          style={{
            flex: `0 0 ${DESKTOP_CHAT_INPUT_TOP_MARGIN_PX}px`,
            height: DESKTOP_CHAT_INPUT_TOP_MARGIN_PX,
            minHeight: DESKTOP_CHAT_INPUT_TOP_MARGIN_PX,
          }}
        />
      )}

      {handlePrompt}

      {editingMessage && (
        <Box height={1} width={contentWidth} flexDirection="row">
          <Text fg={colors.textMuted}>{` ${t("editing")} `}</Text>
          <Text fg={colors.textDim} style={nativePaneChrome ? PREVIEW_CLIP_STYLE : undefined}>{editingPreview ? `: ${editingPreview}` : ""}</Text>
          <Box flexGrow={1} />
          <Button stopPropagation
            label={t("Cancel")}
            width={COMPOSER_ACTION_WIDTH}
            onPress={cancelEditMessage}
          />
        </Box>
      )}

      {!editingMessage && replyTo && (
        <Box height={1} width={contentWidth} flexDirection="row">
          <Text fg={colors.textMuted}>{` ${t("replying to")} `}</Text>
          <Text fg={colors.positive} attributes={TextAttributes.BOLD}>{`@${replyTo.user.username}`}</Text>
          {isManagedBot(replyTo.user) && <ChatBotIcon />}
          {/* The bot's icon stands where the colon would. */}
          <Text fg={colors.textDim} style={nativePaneChrome ? PREVIEW_CLIP_STYLE : undefined}>{replyPreview ? `${isManagedBot(replyTo.user) ? " " : ": "}${replyPreview}` : ""}</Text>
          <Box flexGrow={1} />
          <Button stopPropagation
            label={t("Cancel")}
            width={COMPOSER_ACTION_WIDTH}
            onPress={clearReplyTarget}
          />
        </Box>
      )}

      <ChatMentionSuggestions
        contentWidth={contentWidth}
        onSelect={onMentionSelect}
        selectedIndex={mentionSelectedIndex}
        suggestions={suggestions}
      />

      {!editingMessage && draftAttachments.length > 0 && (nativePaneChrome ? (
        <DesktopChatAttachmentStrip
          attachments={draftAttachments}
          onRemove={onRemoveAttachment}
          onRetry={onRetryAttachment}
        />
      ) : (
        <TerminalChatAttachmentRows
          attachments={draftAttachments}
          width={contentWidth}
          onRemove={onRemoveAttachment}
          onRetry={onRetryAttachment}
        />
      ))}

      {draftLinks.length > 0 && (nativePaneChrome ? (
        <DesktopComposerPaneChips links={draftLinks} onOpen={onOpenDraftLink} onRemove={onRemoveDraftLink} />
      ) : (
        <TerminalComposerPaneChips links={draftLinks} width={contentWidth} onOpen={onOpenDraftLink} onRemove={onRemoveDraftLink} />
      ))}

      <MessageComposer
        inputRef={inputRef}
        initialValue={inputValueRef.current}
        focused={inputFocused && focused}
        placeholder={inputPlaceholder}
        terminalPrefix=" > "
        width={composerWidth}
        height={composerHeight}
        onFocusRequest={focusComposer}
        onInput={commitLocalDraft}
        onCursorChange={onMentionCursorChange}
        keyBindings={[
          { name: "return", action: "submit" },
          { name: "linefeed", action: "submit" },
          { name: "return", shift: true, action: "newline" },
          { name: "linefeed", shift: true, action: "newline" },
          { name: "return", meta: true, action: "submit" },
          { name: "linefeed", meta: true, action: "submit" },
        ]}
        onSubmit={() => {
          if (onMentionSelect()) return;
          sendMessage();
        }}
        wrapText
        accessory={nativePaneChrome ? (
          <>
            <DesktopComposerEmojiButton onPick={onInsertEmoji} />
            {canAttach && (
              <DesktopChatAttachButton
                onFiles={onAttachFiles}
                pickerRef={attachPickerRef}
              />
            )}
          </>
        ) : undefined}
      />
    </>
  );
}

export function getChatComposerAreaHeight({
  canSend,
  deskLocked,
  composerHeight,
  editingMessage,
  nativePaneChrome,
  replyTo,
  mentionSuggestionCount,
  draftAttachmentCount = 0,
  draftLinkRows = 0,
  promptRows = 0,
}: {
  canSend: boolean;
  deskLocked: boolean;
  composerHeight: number;
  editingMessage: ChatMessage | null;
  nativePaneChrome: boolean | undefined;
  replyTo: ChatMessage | null;
  mentionSuggestionCount?: number;
  /** The terminal draws a row per waiting image; the desktop strip sizes itself. */
  draftAttachmentCount?: number;
  /** The terminal rows the waiting share links' cards take, which an edit shows too; the desktop strip sizes itself. */
  draftLinkRows?: number;
  /** Terminal rows the handle prompt above the composer takes. */
  promptRows?: number;
}) {
  if (deskLocked) return deskPromptRows(nativePaneChrome);
  if (!canSend) return chatAuthPromptRows(nativePaneChrome);
  return promptRows + getMessageComposerBlockHeight({ height: composerHeight, nativePaneChrome })
    + (editingMessage || replyTo ? 1 : 0)
    + Math.max(0, mentionSuggestionCount ?? 0)
    + (!nativePaneChrome && !editingMessage ? draftAttachmentCount : 0)
    // The waiting share links' cards, each as tall as what it says.
    + (!nativePaneChrome ? draftLinkRows : 0);
}
