import { useEffect, useState } from "react";
import { Spinner, Prose } from "../../../../components";
import { quoteBlockStyle, terminalAccentTint } from "../../../../components/ui/quote";
import { useThemeColors } from "../../../../theme/theme-context";
import { Box, Text, TextAttributes, useUiCapabilities } from "../../../../ui";
import { ASK_PROSE_STYLE, ASK_QUESTION_STYLE, useAskFullView } from "./full-view-layout";
import type { ASKGTurn } from "./model";

/**
 * The question as it was asked, set apart from the answer under it as a quote is: a rule down its left
 * edge in the accent and a faint band of it. The Ask tab sets it to the right on a surface of its own,
 * as the reader's side of the conversation.
 */
export function TurnQuestion({ text, width }: { text: string; width: number }) {
  const colors = useThemeColors();
  const { nativePaneChrome } = useUiCapabilities();
  const fullView = useAskFullView();
  if (!text.trim()) return null;
  if (fullView) {
    return (
      <Box flexDirection="row" justifyContent="flex-end" width="100%">
        <Box data-gloom-role="askg-question" data-gloom-selectable="true" style={ASK_QUESTION_STYLE}>
          <Prose text={text} width={width} color={colors.textBright} figures={false} />
        </Box>
      </Box>
    );
  }
  if (nativePaneChrome) {
    return (
      <Box data-gloom-role="askg-question" data-gloom-selectable="true" style={quoteBlockStyle()}>
        <Prose text={text} width={width} color={colors.textBright} figures={false} />
      </Box>
    );
  }
  // The rule takes the first column and a space keeps the text off it.
  return (
    <Box
      width={width}
      border={["left"]}
      borderStyle="heavy"
      borderColor={colors.borderFocused}
      backgroundColor={terminalAccentTint(colors)}
      paddingLeft={1}
      paddingRight={1}
    >
      <Prose text={text} width={Math.max(10, width - 3)} color={colors.textBright} figures={false} />
    </Box>
  );
}

/** Whole seconds since `since`, counted up once a second while mounted. */
function useSecondsSince(since: number): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, []);
  return Math.max(0, Math.floor((now - since) / 1_000));
}

/**
 * An answer still coming in: what Gloom said it is checking and what it has
 * found so far, then the spinner with what it is doing now and how long it
 * has been at it. Once the answer is being written its own lines are enough,
 * so only the spinner stays.
 */
export function TurnProgress({ turn, width }: { turn: ASKGTurn; width: number }) {
  const colors = useThemeColors();
  const fullView = useAskFullView();
  const seconds = useSecondsSince(turn.startedAt);
  if (turn.status !== "streaming") return null;
  if (turn.tools.some((row) => row.status === "awaiting-confirmation")) return null;
  const writing = turn.answer.trim().length > 0;
  const notes = writing ? [] : turn.progress?.notes ?? [];
  // What the model is turning over says more than "thinking"; without it, the plain word.
  const label = writing ? "Gloom is writing…" : turn.progress?.thinking ?? "Gloom is thinking…";
  return (
    <Box flexDirection="column" paddingTop={1} gap={1} data-gloom-role="askg-progress">
      {notes.map((note) => (
        <Box key={note.id} flexDirection="column" data-gloom-role="askg-progress-note" style={fullView ? ASK_PROSE_STYLE : undefined}>
          {note.headline ? <Text fg={colors.textBright} attributes={TextAttributes.BOLD}>{note.headline}</Text> : null}
          <Prose text={note.body} width={width} color={note.stage === "opening" ? colors.textDim : colors.text} figures={note.stage === "finding"} />
        </Box>
      ))}
      <Box flexDirection="row" gap={2}>
        <Spinner label={label} emphasized />
        {seconds > 0 ? <Text fg={colors.textDim}>{`${seconds} s`}</Text> : null}
      </Box>
    </Box>
  );
}
