import { memo } from "react";
import { Box } from "../../../../../ui";
import { accentRuleOverlayStyle } from "../../../../../components/ui/quote";
import { useThemeColors } from "../../../../../theme/theme-context";
import { useAppLanguage } from "../../../../../i18n/react";
import { DesktopChatMessageImages, type ChatPreviewScope } from "../attachments/desktop";
import { chatAuthorName } from "../ghost-user";
import { ChatMessageActions, ChatMessageHeader, chatHeaderFitsEveryIcon, type ChatMessageActionIconProps } from "./header";
import { canReactToMessage } from "../reactions";
import { DesktopChatReactions, DesktopReactionAction } from "./reactions";
import { DesktopChatMessageText } from "./inline-tokens";
import { DesktopChatPaneChip } from "./pane-chip";
import { chatAnnouncementBg, chatHighlightBg } from "./render-state";
import { ChatMessageReplyQuote, useChatMessageModel } from "./shared";
import type { ChatMessageBaseProps } from "./types";

const DESKTOP_MESSAGE_RIGHT_PADDING = 2;

/**
 * The list's width for a desktop row, or undefined when the row draws the same
 * at any width: it only fits its author's icons by it. A row handed a width
 * draws again at every step of a resize.
 */
export function desktopChatMessageWidth(
  props: Pick<ChatMessageBaseProps, "msg" | "privateGroupBot">,
  contentWidth: number,
): number | undefined {
  return chatHeaderFitsEveryIcon(props, contentWidth - DESKTOP_MESSAGE_RIGHT_PADDING) ? undefined : contentWidth;
}

export const DesktopChatMessage = memo(function DesktopChatMessage({
  msg,
  privateGroupBot,
  index,
  messages,
  selectedIdx,
  hoveredIdx,
  highlighted,
  actionKeysShown = false,
  canSend,
  contentWidth,
  catalog,
  userByUsername,
  openTicker,
  onUserHover,
  onUserHoverEnd,
  onUserActivate,
  onUserContextMenu,
  beginReplyTo,
  beginEditMessage,
  jumpToMessage,
  latestEditableMessageId,
  retryMessage,
  onImageLoadError,
  previewScope,
  registerMessageElement,
  reactionsEnabled = false,
  currentUserId = null,
  toggleReaction,
  openReactionPicker,
  reactionPickerMessageId = null,
  closeReactionPicker,
  openPaneLink,
}: ChatMessageBaseProps & {
  previewScope?: ChatPreviewScope;
  registerMessageElement: (messageId: string, node: unknown | null) => void;
  /** The list's width in cells, so a narrow pane keeps its actions in the row before its icons. */
  contentWidth?: number;
}) {
  useAppLanguage();
  const themeColors = useThemeColors();
  const canReact = reactionsEnabled && canReactToMessage(msg) && !!toggleReaction;
  const { state, paneLinks, content, quotedAuthorIsBot } = useChatMessageModel(
    { msg, index, messages, selectedIdx, hoveredIdx, highlighted, canSend, latestEditableMessageId, userByUsername },
    { host: "desktop", canReact },
  );
  const reactionPickerOpen = canReact && reactionPickerMessageId === msg.id;
  const reactAction = canReact && toggleReaction ? (icon: ChatMessageActionIconProps) => (
    <DesktopReactionAction
      msg={msg}
      currentUserId={currentUserId}
      open={reactionPickerOpen}
      icon={icon}
      onOpenChange={(open) => {
        if (open) openReactionPicker?.(index);
        else closeReactionPicker?.();
      }}
      onToggle={toggleReaction}
    />
  ) : undefined;
  const actionProps = { state, index, beginReplyTo, beginEditMessage, retryMessage, reactAction, reactionPickerOpen, actionKeysShown };
  // A grouped message floats its actions over its first row, inside the row's right padding.
  const floatingActions = state.grouped ? <ChatMessageActions floating floatRight={DESKTOP_MESSAGE_RIGHT_PADDING} {...actionProps} /> : null;
  // A share link sent with one picture, such as a pasted screenshot: the
  // picture is the chip's thumbnail rather than a second copy below it.
  const chipPreview = paneLinks.length === 1 && paneLinks[0]!.kind === "share"
    && msg.attachments?.length === 1 && !msg.attachmentReview
    ? msg.attachments[0]!
    : null;
  const attachments = chipPreview ? [] : msg.attachments ?? [];
  const dimmed = state.isSending || msg.clientStatus === "failed";
  // An image-only message has no text row; its images start where the text would.
  const showBody = content.length > 0 || (attachments.length === 0 && paneLinks.length === 0);
  const showChips = paneLinks.length > 0;
  const showImages = attachments.length > 0 || !!msg.attachmentReview;
  const rowProps = {
    width: "100%",
    paddingRight: DESKTOP_MESSAGE_RIGHT_PADDING,
    backgroundColor: state.bgColor,
    "data-gloom-role": "chat-message-row",
    "data-selected": state.isSelected ? "true" : "false",
    style: { minWidth: 0 },
  };

  return (
    <Box
      key={msg.id}
      ref={(node: unknown | null) => registerMessageElement(msg.id, node)}
      width="100%"
      flexDirection="column"
      data-gloom-role="chat-message"
      data-gloom-chat-message-id={msg.id}
      data-selected={state.isSelected ? "true" : "false"}
      data-hovered={state.isHovered ? "true" : "false"}
      data-highlighted={state.isHighlighted ? "true" : "false"}
      data-announcement={state.isAnnouncement ? "true" : undefined}
      style={{
        "--chat-highlight-bg": chatHighlightBg(themeColors),
        minWidth: 0,
        ...(state.isAnnouncement ? { position: "relative", "--chat-highlight-rest": chatAnnouncementBg("desktop") } : {}),
      }}
    >
      <ChatMessageReplyQuote
        msg={msg}
        state={state}
        quotedAuthorIsBot={quotedAuthorIsBot}
        rowProps={rowProps}
        jumpToMessage={jumpToMessage}
        host="desktop"
      />
      {!state.grouped && (
        <ChatMessageHeader
          msg={msg}
          privateGroupBot={privateGroupBot}
          rowProps={rowProps}
          fitWidth={contentWidth === undefined ? undefined : contentWidth - DESKTOP_MESSAGE_RIGHT_PADDING}
          onUserHover={onUserHover}
          onUserHoverEnd={onUserHoverEnd}
          onUserActivate={onUserActivate}
          onUserContextMenu={onUserContextMenu}
          {...actionProps}
        />
      )}
      {showBody && (
        <Box
          {...rowProps}
          paddingLeft={3}
          flexDirection="row"
          position={state.grouped ? "relative" : undefined}
          style={{ minWidth: 0, alignItems: "flex-start" }}
        >
          <Box flexGrow={1} data-gloom-role="chat-message-body" data-gloom-selectable="true" style={{ minWidth: 0 }}>
            <DesktopChatMessageText
              text={content}
              catalog={catalog}
              textColor={state.bodyColor}
              mutedColor={state.bodyMutedColor}
              openTicker={openTicker}
              openPaneLink={openPaneLink}
              userByUsername={userByUsername}
              onUserHover={onUserHover}
              onUserHoverEnd={onUserHoverEnd}
              onUserActivate={onUserActivate}
              onUserContextMenu={onUserContextMenu}
            />
          </Box>
          {floatingActions}
        </Box>
      )}
      {showChips && (
        <Box
          {...rowProps}
          paddingLeft={3}
          flexDirection="row"
          position={state.grouped && !showBody ? "relative" : undefined}
          style={{ minWidth: 0, alignItems: "flex-start" }}
        >
          <Box data-gloom-role="chat-pane-chips" style={{ minWidth: 0, flex: "1 1 auto", alignItems: "flex-start" }}>
            {paneLinks.map((link) => (
              <DesktopChatPaneChip
                key={link.kind === "share" ? link.id : link.link.kind}
                link={link}
                preview={chipPreview}
                dimmed={dimmed}
                onOpen={openPaneLink}
                onPreviewError={onImageLoadError}
              />
            ))}
          </Box>
          {!showBody && floatingActions}
        </Box>
      )}
      {showImages && (
        <Box
          {...rowProps}
          paddingLeft={3}
          flexDirection="row"
          position={state.grouped && !showBody && !showChips ? "relative" : undefined}
          style={{ minWidth: 0, alignItems: "flex-start" }}
        >
          <DesktopChatMessageImages
            attachments={attachments}
            caption={msg.content}
            author={chatAuthorName(msg.user)}
            review={msg.attachmentReview}
            dimmed={dimmed}
            onLoadError={onImageLoadError}
            previewScope={previewScope}
          />
          {!showBody && !showChips && floatingActions}
        </Box>
      )}
      {(msg.reactions?.length ?? 0) > 0 && (
        <Box {...rowProps} paddingLeft={3} flexDirection="row" style={{ minWidth: 0 }}>
          <DesktopChatReactions
            msg={msg}
            currentUserId={currentUserId}
            canReact={canReact}
            onToggle={toggleReaction ?? (() => {})}
          />
        </Box>
      )}
      {/* Last, so it draws over the rows' backgrounds. */}
      {state.isAnnouncement && <Box data-gloom-role="chat-announcement-rule" style={accentRuleOverlayStyle()} />}
    </Box>
  );
});
