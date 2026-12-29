import { createElement, useState, type ReactElement } from "react";
import type { ChatReaction } from "../../../../../api-client";
import { matchesNavigationKey, useKeybindings } from "../../../../../app/keybindings";
import { Button, IconButton, Popover } from "../../../../../components/ui";
import { t } from "../../../../../i18n";
import { useShortcut } from "../../../../../react/input";
import { useThemeColors } from "../../../../../theme/theme-context";
import { Box, Text } from "../../../../../ui";
import { CHAT_EMOTE_SIZE, chatEmoteImage, chatEmoteOf, type ChatEmote } from "../emotes";
import { reactedByText, reactionPickerChoices } from "../reactions";

/**
 * Desktop and web only: the emotes are real pictures there, and the picker is
 * a grid of them. The terminal shows an emote's name and picks from a list.
 */

/** An emote in a line of text or on a control. Its name is the alternative text, so a copied message keeps it. */
export function ChatEmotePicture({ emote, named = false }: { emote: ChatEmote; named?: boolean }): ReactElement {
  return createElement("img", {
    src: chatEmoteImage(emote),
    // On a control the control has the name.
    alt: named ? `:${emote}:` : "",
    title: named ? `:${emote}:` : undefined,
    width: CHAT_EMOTE_SIZE,
    height: CHAT_EMOTE_SIZE,
    draggable: false,
    "data-gloom-role": "chat-emote",
    style: { display: "inline-block", flexShrink: 0, verticalAlign: "text-bottom", imageRendering: "pixelated" },
  });
}

/** An emoji or an emote on a control. */
export function ChatEmojiGlyph({ emoji }: { emoji: string }) {
  const emote = chatEmoteOf(emoji);
  return emote ? <ChatEmotePicture emote={emote} /> : <>{emoji}</>;
}

const PICKER_COLUMNS = 6;
const PICKER_CELL_PX = { width: 30, height: 26 } as const;

/** The grid itself: arrows move, Enter picks, and the line under it names what is marked and who reacted with it. */
function EmojiGrid({
  choices,
  currentUserId,
  onPick,
}: {
  choices: readonly ChatReaction[];
  currentUserId: string | null;
  onPick: (emoji: string) => void;
}) {
  const navigation = useKeybindings();
  const colors = useThemeColors();
  const [marked, setMarked] = useState(0);
  const last = choices.length - 1;
  useShortcut((event) => {
    const move = (by: number) => setMarked((at) => (at + by < 0 || at + by > last ? at : at + by));
    const key = event.name;
    if (matchesNavigationKey(navigation, "down", event, { defaultMatches: key === "down" || key === "j" })) move(PICKER_COLUMNS);
    else if (matchesNavigationKey(navigation, "up", event, { defaultMatches: key === "up" || key === "k" })) move(-PICKER_COLUMNS);
    else if (key === "left" || key === "h") move(-1);
    else if (key === "right" || key === "l") move(1);
    else if (key === "home") setMarked(0);
    else if (key === "end") setMarked(last);
    else if (key === "return" || key === "enter" || key === "space") onPick(choices[marked]!.emoji);
    else return;
    event.preventDefault();
    event.stopPropagation();
  }, { phase: "capture", allowEditable: true });

  const choice = choices[Math.min(marked, last)]!;
  const who = choice.count > 0 ? reactedByText(choice, currentUserId) : "";
  const name = chatEmoteOf(choice.emoji) ? choice.emoji : "";
  return (
    <Box flexDirection="column" data-gloom-role="chat-emoji-grid">
      <Box style={{ display: "grid", gridTemplateColumns: `repeat(${PICKER_COLUMNS}, ${PICKER_CELL_PX.width}px)`, gap: 2 }}>
        {choices.map((entry, index) => (
          <Box
            key={entry.emoji}
            onMouseOver={() => setMarked(index)}
            style={{
              height: PICKER_CELL_PX.height,
              alignItems: "center",
              justifyContent: "center",
              borderRadius: "var(--gloom-radius-md)",
              background: index === marked ? colors.selected : undefined,
              // Yours, as its chip under the message shows it.
              boxShadow: entry.me ? `inset 0 0 0 1px ${colors.borderFocused}` : undefined,
            }}
          >
            <Button label={entry.emoji} variant="plain" flush stopPropagation height="100%" selected={entry.me} onPress={() => onPick(entry.emoji)}>
              <Box alignItems="center" justifyContent="center" style={{ width: PICKER_CELL_PX.width, height: PICKER_CELL_PX.height }}>
                <ChatEmojiGlyph emoji={entry.emoji} />
              </Box>
            </Button>
          </Box>
        ))}
      </Box>
      <Text fg={colors.textDim} style={{ paddingTop: 4, maxWidth: PICKER_COLUMNS * (PICKER_CELL_PX.width + 2) }}>
        {[name, who].filter(Boolean).join("  ") || " "}
      </Text>
    </Box>
  );
}

/** The grid in a popover beside its trigger. */
export function DesktopEmojiPicker({
  open,
  onOpenChange,
  trigger,
  label,
  choices,
  currentUserId = null,
  onPick,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  trigger: ReactElement;
  label: string;
  choices: readonly ChatReaction[];
  currentUserId?: string | null;
  onPick: (emoji: string) => void;
}) {
  return (
    <Popover open={open} onOpenChange={onOpenChange} trigger={trigger} placement="bottom-end" minWidth={0} label={label}>
      <EmojiGrid
        choices={choices}
        currentUserId={currentUserId}
        onPick={(emoji) => {
          onOpenChange(false);
          onPick(emoji);
        }}
      />
    </Popover>
  );
}

/** The composer's button for an emoji: what is picked goes in at the cursor. */
export function DesktopComposerEmojiButton({ onPick }: { onPick: (emoji: string) => void }) {
  const [open, setOpen] = useState(false);
  const trigger = (
    <IconButton icon="react" label="Add Emoji" size={14} hasPopup="menu" expanded={open} onPress={() => setOpen(!open)} />
  );
  if (!open) return trigger;
  return (
    <DesktopEmojiPicker
      open
      onOpenChange={setOpen}
      trigger={trigger}
      label={t("Add Emoji")}
      choices={reactionPickerChoices({ reactions: [] })}
      onPick={onPick}
    />
  );
}
