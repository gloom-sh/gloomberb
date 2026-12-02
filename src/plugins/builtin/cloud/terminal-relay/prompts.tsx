import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { Box, Text, useUiHost } from "../../../../ui";
import { Button } from "../../../../components/ui/button";
import { DialogActions } from "../../../../components/ui/dialog-actions";
import { DialogFrame } from "../../../../components/ui/frame";
import { t, tf } from "../../../../i18n";
import { RemoteUiScope } from "../../../../remote/semantic-tree";
import { useThemeColors } from "../../../../theme/theme-context";
import { type DialogApi, type PromptContext, useDialogKeyboard } from "../../../../ui/dialog";
import type { AssistantDecision } from "./grants";
import { CONFIRM_WINDOW_MS, type ApprovalAnswer, type ConfirmationAnswer, type RelayCaller, type RelayPrompts } from "./engine";
import { RELAY_PROMPT_SCOPE } from "./policy";
import { APPROVAL_KEYS, CONFIRMATION_KEYS, KEY_GRACE_MS, relayPromptKeyAnswer } from "./prompt-keys";
import type { CallSummary } from "./summary";
import { logFailure } from "../../../../utils/log-failure";

const WIDTH = 56;

/** A fixed width in the terminal; on the desktop and the web, up to it, so a phone fits. */
function usePromptWidth(): { width: number | string; maxWidth?: number } {
  return useUiHost().kind === "opentui" ? { width: WIDTH } : { width: "100%", maxWidth: WIDTH };
}

/**
 * Whole seconds left of the answer window, counted from when the prompt
 * opened (the engine starts its timer then). Only the desktop and the web
 * count down; the terminal names the window once in its footer line.
 */
function useSecondsLeft(windowMs: number, live: boolean): number {
  const [openedAt] = useState(() => Date.now());
  const [now, setNow] = useState(openedAt);
  useEffect(() => {
    if (!live) return;
    const timer = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, [live]);
  return Math.max(0, Math.ceil((windowMs - (now - openedAt)) / 1_000));
}

function useCloseOnAbort(signal: AbortSignal, close: () => void) {
  useEffect(() => {
    if (signal.aborted) {
      close();
      return;
    }
    signal.addEventListener("abort", close, { once: true });
    return () => signal.removeEventListener("abort", close);
  }, [close, signal]);
}

interface PromptProps {
  caller: RelayCaller;
  signal: AbortSignal;
  /** How long after opening keys are ignored; tests pass 0. */
  keyGraceMs?: number;
}

function RelayPromptFrame<A extends string>({
  title,
  footer,
  signal,
  keyGraceMs = KEY_GRACE_MS,
  keys,
  onAnswer,
  onDeny,
  actions,
  actionHints,
  children,
}: {
  title: string;
  footer: string;
  signal: AbortSignal;
  keyGraceMs?: number;
  /** The keys that answer it besides Esc, `n` and `d`, which deny (relayPromptKeyAnswer). */
  keys: Readonly<Record<string, A>>;
  onAnswer: (answer: A) => void;
  onDeny: () => void;
  actions: ReactNode;
  actionHints?: { note: string };
  children: ReactNode;
}) {
  const size = usePromptWidth();
  const openedAt = useRef(Date.now());
  useCloseOnAbort(signal, onDeny);
  useDialogKeyboard((event) => {
    event.stopPropagation();
    event.preventDefault();
    const answer = relayPromptKeyAnswer(keys, event, Date.now() - openedAt.current, keyGraceMs);
    if (answer === "deny") onDeny();
    else if (answer !== null) onAnswer(answer as A);
  }, { allowEditable: true });

  return (
    <RemoteUiScope scope={RELAY_PROMPT_SCOPE}>
      <DialogFrame title={title} footer={footer} desktopFooter={null}>
        <Box flexDirection="column" {...size}>
          {children}
          <Box height={1} />
          <DialogActions wrap hints={actionHints}>{actions}</DialogActions>
        </Box>
      </DialogFrame>
    </RemoteUiScope>
  );
}

/** First time an assistant asks to drive this terminal. */
function AssistantApprovalDialog({
  resolve,
  caller,
  signal,
  keyGraceMs = KEY_GRACE_MS,
}: PromptContext<AssistantDecision> & PromptProps) {
  const colors = useThemeColors();
  const deny = useCallback(() => resolve("deny"), [resolve]);
  return (
    <RelayPromptFrame
      title={tf("{name} wants to control this terminal", { name: caller.name })}
      footer={t("S this session · A always · N or Esc deny")}
      signal={signal}
      keyGraceMs={keyGraceMs}
      keys={APPROVAL_KEYS}
      onAnswer={resolve}
      onDeny={deny}
      actions={(
        <>
          <Button label={t("Allow for this session")} variant="primary" desktopShortcut="s" onPress={() => resolve("session")} />
          <Button label={t("Always allow")} variant="secondary" desktopShortcut="a" onPress={() => resolve("always")} />
          <Button label={t("Deny")} variant="secondary" desktopShortcut="n" onPress={deny} />
        </>
      )}
    >
      <Text fg={colors.text} wrapText>
        {t("It connected through Gloom Cloud with Terminal control. It can read what is on screen, open and arrange panes and switch layouts.")}
      </Text>
      <Box height={1} />
      <Text fg={colors.textDim} wrapText>
        {t("Orders, transfers, messages and plugin actions still ask you each time. Revoke it any time in Account Management, Agents.")}
      </Text>
    </RelayPromptFrame>
  );
}

/** Every call that can reach an outside service; its keys are CONFIRMATION_KEYS. */
function CallConfirmationDialog({
  resolve,
  caller,
  summary,
  signal,
  keyGraceMs = KEY_GRACE_MS,
}: PromptContext<ConfirmationAnswer> & PromptProps & { summary: CallSummary }) {
  const colors = useThemeColors();
  const terminal = useUiHost().kind === "opentui";
  const secondsLeft = useSecondsLeft(CONFIRM_WINDOW_MS, !terminal);
  const deny = useCallback(() => resolve("deny"), [resolve]);
  const labelWidth = Math.max(0, ...summary.lines.map((line) => line.label.length)) + 2;

  return (
    <RelayPromptFrame
      title={tf("{name} asks to run an action", { name: caller.name })}
      footer={tf("Y allow · N or Esc deny · denied after {seconds} s", { seconds: Math.round(CONFIRM_WINDOW_MS / 1_000) })}
      signal={signal}
      keyGraceMs={keyGraceMs}
      keys={CONFIRMATION_KEYS}
      onAnswer={resolve}
      onDeny={deny}
      actionHints={{ note: tf("Denied in {seconds} s", { seconds: secondsLeft }) }}
      actions={(
        <>
          <Button label={t("Allow")} variant="primary" desktopShortcut="y" onPress={() => resolve("allow")} />
          <Button label={t("Deny")} variant="secondary" desktopShortcut="n" onPress={deny} />
        </>
      )}
    >
      <Text fg={colors.textBright} wrapText>{summary.title}</Text>
      <Box height={1} />
      {summary.lines.map((line, index) => (
        <Box key={`${line.label}:${index}`} flexDirection="row">
          <Box width={labelWidth} flexShrink={0}>
            <Text fg={colors.textDim}>{line.label}</Text>
          </Box>
          <Text fg={colors.text} wrapText>{line.value}</Text>
        </Box>
      ))}
    </RelayPromptFrame>
  );
}

async function promptRelay<T extends string>(
  dialog: DialogApi,
  errorLabel: string,
  content: (context: PromptContext<T>) => ReactNode,
): Promise<T | "deny"> {
  const answer = await dialog.prompt<T>({
    closeOnClickOutside: false,
    closeOnEscape: true,
    content,
  }).catch(logFailure("cloud.terminal-relay.prompts", errorLabel));
  return answer ?? "deny";
}

/** The engine's prompts, drawn with the app's dialog host. */
export function dialogRelayPrompts(dialog: DialogApi): RelayPrompts {
  return {
    askApproval: (caller, signal): Promise<ApprovalAnswer> => promptRelay<AssistantDecision>(
      dialog,
      "The agent approval prompt failed",
      (context) => <AssistantApprovalDialog {...context} caller={caller} signal={signal} />,
    ),
    askConfirmation: (caller, summary, signal): Promise<ConfirmationAnswer> => promptRelay<ConfirmationAnswer>(
      dialog,
      "The call confirmation prompt failed",
      (context) => <CallConfirmationDialog {...context} caller={caller} summary={summary} signal={signal} />,
    ),
  };
}
