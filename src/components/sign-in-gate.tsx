/** Mandatory sign-in for the hosted browser terminal. */
import { useEffect, useState } from "react";
import { apiClient } from "../api-client";
import { t } from "../i18n";
import { useAppLanguage } from "../i18n/react";
import { matchesKeyChord, parseKeyChord } from "../app/keybindings";
import { AUTH_FIELD_WIDTH, AuthForm, authFormTitle } from "../account/auth-form";
import { markHeardFromDue } from "../account/heard-from";
import type { AccountMode } from "../account/auth-model";
import {
  DeviceSignInPanel,
  isDeviceSignInRetryKey,
  useDeviceSignIn,
} from "../account/device-signin-dialog";
import { useShortcut, useViewport } from "../react/input";
import { countAccountFormOpening } from "../telemetry/usage-counts";
import { useThemeColors } from "../theme/theme-context";
import { Box, Text, useUiCapabilities } from "../ui";
import { isPlainKey } from "../utils/keyboard";
import { Button } from "./ui";
import { DialogFrame, fitDialogWidth, modalSurfaceStyle } from "./ui/frame";

/** One scope for every surface inside the gate. */
const GATE_SCOPE = "sign-in-gate";

/** Switches the email form to QR sign-in; a field has the keyboard, so it is a chord. */
const SHOW_QR_KEY = "Ctrl+G";
const SHOW_QR_CHORD = parseKeyChord(SHOW_QR_KEY)!;

/** Swallows whatever the gate's own surfaces did not handle, so the workspace behind the scrim never sees a keystroke. */
function HoldAppInput() {
  useShortcut((event) => {
    event.stopPropagation();
  }, { scope: GATE_SCOPE, phase: "before", allowEditable: true });
  return null;
}

/** QR device sign-in: the terminal shows a code, and a phone that already has the Gloom app approves it. */
function GateQrPanel({ height, onUseEmail }: { height: number; onUseEmail: () => void }) {
  const { snapshot, retry } = useDeviceSignIn();

  useShortcut((event) => {
    if (isPlainKey(event, "escape")) {
      event.preventDefault();
      event.stopPropagation();
      onUseEmail();
      return;
    }
    if (!isDeviceSignInRetryKey(event, snapshot)) return;
    event.preventDefault();
    event.stopPropagation();
    retry();
  }, { scope: GATE_SCOPE, phase: "before", allowEditable: true });

  return <DeviceSignInPanel snapshot={snapshot} height={height} shortcutScope={GATE_SCOPE} />;
}

/** The email form, plus the chord that swaps it for QR sign-in. */
function GateEmailSignIn({
  onModeChange,
  onSubmit,
  onShowQr,
}: {
  onModeChange: (mode: AccountMode) => void;
  onSubmit: (mode: AccountMode) => void;
  onShowQr: () => void;
}) {
  // Where the form's other ways on are plain links, this one is too.
  const { nativePaneChrome: roomy } = useUiCapabilities();
  useShortcut((event) => {
    if (!matchesKeyChord(SHOW_QR_CHORD, event)) return;
    event.preventDefault();
    event.stopPropagation();
    onShowQr();
  }, { scope: GATE_SCOPE, phase: "before", allowEditable: true });

  return (
    // The gate is no dialog, so the form's width is set here.
    <Box flexDirection="column" style={roomy ? { width: fitDialogWidth(AUTH_FIELD_WIDTH) } : undefined}>
      <AuthForm
        initialMode="signup"
        shortcutScope={GATE_SCOPE}
        onModeChange={onModeChange}
        onSubmit={onSubmit}
        // The session closes the gate before the form's continuation can run.
        onSessionEstablished={(user) => {
          if (apiClient.getCurrentUser()?.id === user.id) markHeardFromDue(user.id);
        }}
        footer={(
          <Box flexDirection="row">
            <Button
              label={t("Scan with the Gloom app")}
              variant={roomy ? "plain" : "ghost"}
              flush={roomy}
              shortcut={roomy ? undefined : SHOW_QR_KEY}
              onPress={onShowQr}
            />
          </Box>
        )}
      />
    </Box>
  );
}

export function SignInGate() {
  useAppLanguage();
  const colors = useThemeColors();
  const viewport = useViewport();
  const [showQr, setShowQr] = useState(false);
  const [mode, setMode] = useState<AccountMode>("signup");
  // One opening for as long as the gate is up, the code and back included.
  const [countStep] = useState(() => countAccountFormOpening());
  useEffect(() => countStep("signup"), [countStep]);

  const title = showQr ? t("Scan with the Gloom app") : authFormTitle(mode);
  const subtitle = showQr
    ? t("Approve the code from a phone that is already signed in.")
    : mode === "signup"
      ? t("Layouts, watchlists and portfolios sync to your account.")
      : null;

  return (
    <Box
      position="absolute"
      left={0}
      zIndex={9_998}
      alignItems="center"
      justifyContent="center"
      style={{
        top: 0,
        width: "100%",
        height: "100%",
        padding: 24,
        backgroundColor: `color-mix(in srgb, ${colors.bg} 82%, transparent)`,
        boxSizing: "border-box",
      }}
      data-gloom-role="sign-in-gate"
    >
      <Box flexDirection="column" style={modalSurfaceStyle(colors, { padding: 0 })}>
        <DialogFrame title={title}>
          <Box flexDirection="column" gap={1}>
            {subtitle ? <Text fg={colors.textMuted} wrapText>{subtitle}</Text> : null}
            {showQr ? (
              <>
                <GateQrPanel height={Math.max(4, viewport.height - 16)} onUseEmail={() => setShowQr(false)} />
                <Box flexDirection="row">
                  <Button
                    label={t("Use email instead")}
                    variant="ghost"
                    shortcut="Esc"
                    onPress={() => setShowQr(false)}
                  />
                </Box>
              </>
            ) : (
              <GateEmailSignIn
                onModeChange={(nextMode) => {
                  setMode(nextMode);
                  countStep(nextMode);
                }}
                onSubmit={(attemptedMode) => { if (attemptedMode === "signup") countStep("submit"); }}
                onShowQr={() => {
                  setShowQr(true);
                  countStep("browser");
                }}
              />
            )}
          </Box>
        </DialogFrame>
      </Box>
      <HoldAppInput key={showQr ? "qr" : "email"} />
    </Box>
  );
}
