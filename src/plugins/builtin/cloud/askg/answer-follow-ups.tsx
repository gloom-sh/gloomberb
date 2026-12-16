import { DesktopPaneLinkChip, TerminalPaneLinkChip } from "../../../../components/ui";
import { NATIVE_CLIP_STYLE } from "../../../../components/ui/clip-style";
import { useThemeColors } from "../../../../theme/theme-context";
import { Box, Text, TextAttributes, useUiCapabilities } from "../../../../ui";
import { truncateWithEllipsis } from "../../../../utils/text-wrap";

/** The key that asks each question, shown in its chip's square: `1`, `2`, `3`. */
export function followUpKey(index: number): string {
  return String(index + 1);
}

/**
 * When an empty composer has only a suggested follow-up's number typed into it
 * (`1`, `2`, `3`) and no answer is streaming, returns that follow-up for Tab
 * completion. Any other draft stays normal text.
 */
export function followUpCompletionForDraft(
  draft: string,
  followUps: readonly string[],
  running: boolean,
): { key: string; question: string } | null {
  if (running || followUps.length === 0 || !draft) return null;
  const index = followUps.findIndex((_question, idx) => followUpKey(idx) === draft);
  if (index < 0) return null;
  const question = followUps[index];
  return question ? { key: followUpKey(index), question } : null;
}

const HINT_ROW_STYLE = {
  cursor: "pointer",
  borderRadius: "var(--gloom-radius-sm)",
  gap: "var(--gloom-space-xs)",
} as const;
const HINT_TEXT_STYLE = { ...NATIVE_CLIP_STYLE, flex: "1 1 auto" } as const;

/** One-line completion hint above the composer when a follow-up number is typed. */
export function FollowUpCompletionHint({
  question,
  width,
  onAccept,
}: {
  question: string;
  width: number;
  onAccept: () => void;
}) {
  const colors = useThemeColors();
  const { nativePaneChrome } = useUiCapabilities();
  const prefix = "Tab";
  return (
    <Box
      flexDirection="row"
      alignItems="center"
      flexShrink={0}
      height={1}
      paddingX={1}
      backgroundColor={colors.panel}
      data-gloom-role="askg-follow-up-hint"
      data-gloom-interactive="true"
      style={nativePaneChrome ? HINT_ROW_STYLE : undefined}
      onMouseDown={(event: { preventDefault?: () => void; stopPropagation?: () => void }) => {
        event.preventDefault?.();
        event.stopPropagation?.();
        onAccept();
      }}
    >
      <Text fg={colors.warning} attributes={TextAttributes.BOLD} selectable={false}>
        {nativePaneChrome ? prefix : `${prefix} `}
      </Text>
      <Text
        fg={colors.textDim}
        selectable={false}
        style={nativePaneChrome ? HINT_TEXT_STYLE : undefined}
      >
        {nativePaneChrome ? question : truncateWithEllipsis(question, Math.max(8, width - prefix.length - 3))}
      </Text>
    </Box>
  );
}

/**
 * The questions Ask Gloom suggests asking next, under the newest answer: each the chip a pane shared
 * in chat is, its key in the square and the question beside it, one to a line.
 */
export function AnswerFollowUps({
  questions,
  width,
  onAsk,
}: {
  questions: readonly string[];
  width: number;
  onAsk: (question: string) => void;
}) {
  const { nativePaneChrome } = useUiCapabilities();
  if (questions.length === 0) return null;
  if (nativePaneChrome) {
    return (
      <Box
        flexDirection="column"
        paddingTop={1}
        data-gloom-role="askg-follow-ups"
        style={{ alignItems: "flex-start" }}
      >
        {questions.map((question, index) => (
          <DesktopPaneLinkChip
            key={question}
            content={{ title: question, detail: "", icon: followUpKey(index) }}
            variant="line"
            onOpen={() => onAsk(question)}
            tooltip={question}
            role="askg-follow-up-chip"
            linkKey={`follow-up:${followUpKey(index)}`}
          />
        ))}
      </Box>
    );
  }
  return (
    <Box flexDirection="column" paddingTop={1} width={width}>
      {questions.map((question, index) => (
        <Box key={question} flexDirection="row" height={1}>
          <TerminalPaneLinkChip
            content={{ title: question, detail: "", icon: followUpKey(index) }}
            width={width}
            onOpen={() => onAsk(question)}
          />
        </Box>
      ))}
    </Box>
  );
}
