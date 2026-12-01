/**
 * The dialog that connects a signed-in broker, plus the request bridge that
 * lets the Brokers pane and onboarding open it. Those run outside the React
 * tree or in the desktop view, which is also where the browser hand-off has to
 * happen, so the broker adapter never opens it. The Brokers pane's add flow and
 * New Portfolio's form show the same step in place, built from the pieces
 * exported here.
 */
import { useEffect, useRef, useState } from "react";
import { apiClient } from "../../api-client";
import { SignInCodePanel } from "../../components/sign-in-code-panel";
import { Button } from "../../components/ui/button";
import { DialogActions } from "../../components/ui/dialog-actions";
import { FORM_DIALOG_WIDTH, DialogFrame } from "../../components/ui/frame";
import { textPromptDialog } from "../../components/ui/text-prompt-dialog";
import { t, tf } from "../../i18n";
import { useAppLanguage } from "../../i18n/react";
import { useShortcut, useViewport } from "../../react/input";
import { colors } from "../../theme/colors";
import { useThemeColors } from "../../theme/theme-context";
import { Box, Text, useUiCapabilities } from "../../ui";
import { useDialog, useDialogKeyboard, useOptionalDialog, type DialogApi, type PromptContext } from "../../ui/dialog";
import { clickOutsideWhileClean } from "../../ui/dialog-stack";
import { isPlainKey } from "../../utils/keyboard";
import { logFailure } from "../../utils/log-failure";
import { wrapTextLines } from "../../utils/text-wrap";
import { promptDeviceSignIn } from "../../account/device-signin-dialog";
import type { BrokerReplacePrompt, SignedInBroker } from "./client";
import {
  BrokerSignInController,
  runBrokerSignIn,
  type BrokerSignInOptions,
  type BrokerSignInOutcome,
  type BrokerSignInSnapshot,
} from "./sign-in";

function brokerSignInStatus(snapshot: BrokerSignInSnapshot, broker: SignedInBroker): { text: string; color: string } {
  switch (snapshot.phase) {
    case "connected":
      return { text: t("Connected"), color: colors.positive };
    case "error":
    case "signed-out":
      return { text: snapshot.error ?? t("Something went wrong."), color: colors.negative };
    case "waiting":
      return snapshot.error
        ? { text: t(snapshot.error), color: colors.warning }
        : { text: tf("Waiting for {broker}...", { broker: broker.name }), color: colors.textDim };
    case "finishing":
      return snapshot.error
        ? { text: t(snapshot.error), color: colors.warning }
        : { text: tf("Finishing the {broker} sign-in...", { broker: broker.name }), color: colors.textDim };
    default:
      return { text: t("Contacting Gloom..."), color: colors.textDim };
  }
}

/** What every connect surface says under its title: the browser does the rest. */
export const BROKER_CONNECT_SUBTITLE = "Continue in your browser.";

/** The key every connect surface takes for a fresh link, as the desktop shows it. */
export const BROKER_CONNECT_NEW_LINK = { key: "r", label: "new link" };

/**
 * Under the panel: the broker's own note, or what connecting a single-connection
 * broker does to other apps. When the broker will ask to replace the Gloom
 * connection it already lists (`replace`, as Gloom says), the note says to
 * choose that before the user gets there; `may` when Gloom cannot tell.
 */
function brokerSignInNote(broker: SignedInBroker, replace: BrokerReplacePrompt | null = null): string | null {
  if (replace && broker.capabilities.singleConnection) {
    return replace === "will"
      ? tf("{broker} will ask to replace your existing Gloom connection. Choose to replace it.", { broker: broker.name })
      : tf("{broker} may ask to replace your existing Gloom connection. If it does, choose to replace it.", { broker: broker.name });
  }
  return broker.capabilities.signupNote
    ?? (broker.capabilities.singleConnection
      ? tf("Other AI apps linked to {broker} get disconnected. Connect them to Gloom instead.", { broker: broker.name })
      : null);
}

/**
 * One attempt at connecting `broker`, with a controller of its own: started on
 * mount, cancelled on unmount. A session Gloom refused ends it at once as
 * "signed-out", for a new Gloom sign-in and a fresh attempt; "connected" waits
 * a beat so it is seen, and `finish` skips the wait.
 */
export function useBrokerSignInAttempt(
  broker: SignedInBroker,
  write: boolean,
  onOutcome: (outcome: "connected" | "signed-out") => void,
  options: BrokerSignInOptions = {},
): { snapshot: BrokerSignInSnapshot; restart(): void; finish(): void; submitAddress(address: string): void } {
  const controllerRef = useRef<BrokerSignInController | null>(null);
  if (!controllerRef.current) controllerRef.current = new BrokerSignInController(broker, write, {}, options);
  const controller = controllerRef.current;
  const [snapshot, setSnapshot] = useState(controller.getSnapshot());
  const onOutcomeRef = useRef(onOutcome);
  onOutcomeRef.current = onOutcome;

  useEffect(() => {
    const unsubscribe = controller.subscribe(setSnapshot);
    controller.start();
    return () => {
      unsubscribe();
      controller.cancel();
    };
  }, [controller]);

  useEffect(() => {
    if (snapshot.phase === "signed-out") {
      onOutcomeRef.current("signed-out");
      return;
    }
    if (snapshot.phase !== "connected") return;
    const closeTimer = setTimeout(() => onOutcomeRef.current("connected"), 900);
    return () => clearTimeout(closeTimer);
  }, [snapshot.phase]);

  return {
    snapshot,
    restart: () => {
      // Not while Gloom finishes an answer already in: that would drop it.
      if (snapshot.phase !== "connected" && snapshot.phase !== "finishing") controller.start();
    },
    finish: () => {
      if (snapshot.phase === "connected") onOutcomeRef.current("connected");
    },
    submitAddress: (address) => controller.submitAddress(address),
  };
}

/** Gloom's device sign-in, stacked over whatever asked for it. True once signed in. */
export async function promptGloomSignIn(dialog: DialogApi): Promise<boolean> {
  return !!await promptDeviceSignIn(dialog);
}

/**
 * Rows the dialog's own lines take around the connect view: the terminal's
 * margins, border and padding (7), title, subtitle and key line with the
 * blank rows between them, and the desktop's frame, title block and Cancel.
 */
const TERMINAL_DIALOG_ROWS = 12;
const DESKTOP_DIALOG_ROWS = 10;
/** Columns the terminal's full dialog takes from the window: margins (4), border (2) and padding (4). */
const TERMINAL_DIALOG_INSET = 10;
/** Cells the desktop dialog's padding takes from its width. */
const DESKTOP_DIALOG_INSET = 4;

function BrokerSignInDialog({
  resolve,
  dismiss,
  broker,
  write,
  renew,
  replace,
  onCleanChange,
}: PromptContext<BrokerSignInOutcome> & {
  broker: SignedInBroker;
  write: boolean;
  renew: boolean;
  replace: BrokerReplacePrompt | null;
  /** A click outside closes it only while no link is out: never while the broker may be connecting through one. */
  onCleanChange?: (clean: boolean) => void;
}) {
  useAppLanguage();
  const { nativePaneChrome } = useUiCapabilities();
  const { width: termWidth, height: termHeight } = useViewport();
  // Close after a beat so "Connected" is visible; enter skips the wait. Signed
  // out closes at once, for the host to sign in to Gloom.
  const { snapshot, restart, finish, submitAddress } = useBrokerSignInAttempt(broker, write, resolve, { renew });
  const pending = snapshot.phase === "waiting" || snapshot.phase === "finishing" || snapshot.phase === "connected";
  useEffect(() => onCleanChange?.(!pending), [onCleanChange, pending]);

  useDialogKeyboard((event) => {
    event.stopPropagation();
    if (event.name === "enter" || event.name === "return") {
      finish();
    } else if (isPlainKey(event, "r")) {
      restart();
    } else if (event.name === "escape") {
      dismiss();
    }
  });

  const title = tf("Connect {broker}", { broker: broker.name });
  const subtitle = t(BROKER_CONNECT_SUBTITLE);

  // The desktop frames it as New Portfolio frames its connect step: as wide,
  // with Cancel at the foot and the key for a new link beside it.
  if (nativePaneChrome) {
    return (
      <Box width={FORM_DIALOG_WIDTH} maxWidth="calc(100vw - 72px)" flexDirection="column">
        <DialogFrame title={title} subtitle={subtitle} onClose={dismiss} desktopFooter={null}>
          <BrokerConnectView
            broker={broker}
            snapshot={snapshot}
            height={Math.max(4, termHeight - DESKTOP_DIALOG_ROWS)}
            width={FORM_DIALOG_WIDTH - DESKTOP_DIALOG_INSET}
            replace={replace}
            onPasteAddress={submitAddress}
          />
          <Box style={{ marginTop: "var(--gloom-space-md)" }}>
            <DialogActions alignEnd hints={{ keys: [BROKER_CONNECT_NEW_LINK] }}>
              <Button label="Cancel" variant="secondary" desktopShortcut="Esc" onPress={dismiss} />
            </DialogActions>
          </Box>
        </DialogFrame>
      </Box>
    );
  }

  // The kit's frame, as every other dialog: its close button is a mouse's way out.
  return (
    <DialogFrame title={title} subtitle={subtitle} footer={t("r for a new link · esc to cancel")} onClose={dismiss}>
      <Box flexDirection="column" alignItems="center">
        <BrokerConnectView
          broker={broker}
          snapshot={snapshot}
          height={Math.max(4, termHeight - TERMINAL_DIALOG_ROWS)}
          width={Math.max(10, termWidth - TERMINAL_DIALOG_INSET)}
          replace={replace}
          onPasteAddress={submitAddress}
        />
      </Box>
    </DialogFrame>
  );
}

/**
 * On the desktop a connect's note, under the panel, is set to a reading
 * measure rather than the width of the dialog or pane. The terminal wraps it
 * to the width it has, since every row it takes is one the QR code may need.
 */
const NOTE_MEASURE = 56;

/** Rows the paste button takes under the panel: a blank row, then the button. */
const PASTE_ROWS = 2;

/**
 * Asks for the address the browser ended on, for a broker that comes back to
 * this device when the browser could not reach it. Resolves undefined when
 * dismissed.
 */
function promptSignInAddress(dialog: DialogApi, broker: SignedInBroker): Promise<string | undefined> {
  return textPromptDialog(dialog, {
    size: "large",
    title: tf("Finish the {broker} sign-in", { broker: broker.name }),
    body: [
      tf("After you allow Gloom, {broker} sends your browser back to Gloom on this device.", { broker: broker.name }),
      "If the browser is on another device, or its page did not load, copy the address it ended on and paste it here.",
    ],
    placeholder: "http://localhost:…/callback?code=…",
    confirmLabel: "Finish",
    footer: t("enter to finish · esc to cancel"),
    logSource: "broker-signin",
    logMessage: "The sign-in address prompt failed",
  });
}

/**
 * One attempt at connecting a signed-in broker as the user sees it: the link,
 * QR code and status, with the broker's note wrapped under them. The connect
 * dialog, Add Broker's step in the Brokers pane and New Portfolio's show it.
 */
export function BrokerConnectView({
  broker,
  snapshot,
  height,
  width,
  browserKey = true,
  replace = null,
  onPasteAddress,
}: {
  broker: SignedInBroker;
  snapshot: BrokerSignInSnapshot;
  /** Terminal rows for the panel and the note. */
  height: number;
  /** Terminal columns the note wraps to. */
  width: number;
  /** Whether `b` opens the link now. */
  browserKey?: boolean;
  /** Whether the broker will or may ask to replace the Gloom connection it lists: the note says to choose that. */
  replace?: BrokerReplacePrompt | null;
  /**
   * Takes the address the browser ended on, for a broker that comes back to
   * this device: `p` and a button ask for it while the link is out.
   */
  onPasteAddress?: (address: string) => void;
}) {
  useAppLanguage();
  const colors = useThemeColors();
  const dialog = useOptionalDialog();
  const desktop = useUiCapabilities().nativePaneChrome === true;
  const note = brokerSignInNote(broker, replace);
  const noteLines = note ? wrapTextLines(note, Math.max(10, desktop ? Math.min(width, NOTE_MEASURE) : width)) : [];
  const canPaste = snapshot.paste && !!onPasteAddress && !!dialog;
  // The note and the paste button go under the panel, which gets the rows left.
  const noteRows = (note ? 1 + noteLines.length : 0) + (canPaste ? PASTE_ROWS : 0);
  const askForAddress = () => {
    if (!dialog || !onPasteAddress) return;
    promptSignInAddress(dialog, broker)
      .then((address) => {
        if (address) onPasteAddress(address);
      })
      .catch(logFailure("broker-signin", "Pasting the sign-in address failed"));
  };
  useShortcut((event) => {
    if (!isPlainKey(event, "p")) return;
    event.preventDefault();
    event.stopPropagation();
    askForAddress();
  }, { scope: "broker-signin:paste", phase: "before", enabled: browserKey && canPaste });

  return (
    <Box flexDirection="column" alignItems="center">
      <SignInCodePanel
        url={snapshot.connectUrl}
        code={snapshot.code}
        status={brokerSignInStatus(snapshot, broker)}
        height={Math.max(4, height - noteRows)}
        shortcutScope="broker-signin:browser"
        browserKey={browserKey}
      />
      {canPaste && (
        <Box marginTop={1} height={desktop ? undefined : 1}>
          <Button label="Paste the address the browser ended on" shortcut="p" variant="secondary" onPress={askForAddress} />
        </Box>
      )}
      {note && (desktop
        ? (
          <Box marginTop={1} maxWidth={NOTE_MEASURE}>
            <Text fg={colors.textMuted} wrapText style={{ textAlign: "center" }}>{note}</Text>
          </Box>
        )
        : (
          <>
            <Box height={1} />
            {noteLines.map((line, index) => (
              <Box key={index} height={1}>
                <Text fg={colors.textMuted}>{line}</Text>
              </Box>
            ))}
          </>
        ))}
    </Box>
  );
}

export interface BrokerSignInRequest {
  broker: SignedInBroker;
  /** Ask for trading as well as reading. Defaults to whether the broker takes orders. */
  write?: boolean;
  /** Sign in again although the broker is connected. */
  renew?: boolean;
  /** Whether the broker will or may ask to replace the Gloom connection it lists, as Gloom says. */
  replace?: BrokerReplacePrompt | null;
  resolve: (connected: boolean) => void;
}

const requestListeners = new Set<(request: BrokerSignInRequest) => void>();

/**
 * Connects a signed-in broker, signing in to Gloom first when needed.
 * Resolves true once the broker is connected, false when the user cancels or
 * no dialog host is mounted. A broker that is already connected is done at
 * once unless `renew` asks for a new sign-in.
 */
export function requestBrokerSignIn(
  broker: SignedInBroker,
  options: { write?: boolean; renew?: boolean; replace?: BrokerReplacePrompt | null } = {},
): Promise<boolean> {
  if (requestListeners.size === 0) return Promise.resolve(false);
  return new Promise((resolve) => {
    const write = options.write ?? Boolean(broker.capabilities.orders);
    for (const listener of requestListeners) listener({ broker, write, renew: options.renew, replace: options.replace, resolve });
  });
}

export function BrokerSignInDialogHost() {
  const dialog = useDialog();
  const openRef = useRef(false);

  useEffect(() => {
    const listener = (request: BrokerSignInRequest) => {
      if (openRef.current) {
        request.resolve(false);
        return;
      }
      openRef.current = true;
      // The broker connection belongs to the Gloom account, so there must be one.
      void runBrokerSignIn(request.broker, request.write, {
        isSignedIn: () => apiClient.isSignedIn(),
        signInToGloom: () => promptGloomSignIn(dialog),
        connectBroker: async (broker, write, renew) => {
          const { closeOnClickOutside, setClean } = clickOutsideWhileClean();
          return await dialog.prompt<BrokerSignInOutcome>({
            size: "full",
            closeOnClickOutside,
            content: (context: unknown) => (
              <BrokerSignInDialog
                {...(context as PromptContext<BrokerSignInOutcome>)}
                broker={broker}
                write={write}
                renew={renew}
                replace={request.replace ?? null}
                onCleanChange={setClean}
              />
            ),
          }) ?? "cancelled";
        },
      }, { renew: request.renew })
        .then(request.resolve, () => request.resolve(false))
        .finally(() => {
          openRef.current = false;
        });
    };
    requestListeners.add(listener);
    return () => {
      requestListeners.delete(listener);
    };
  }, [dialog]);

  return null;
}
