import { useCallback, useEffect, useRef, useState } from "react";
import { apiClient, type AuthUser } from "../api-client";
import { Button } from "../components/ui/button";
import { Box, Text } from "../ui";
import { useDialogKeyboard } from "../ui/dialog";
import { colors } from "../theme/colors";
import { isPlainKey } from "../utils/keyboard";
import { accountFailureText } from "./failure-text";
import { t } from "../i18n";
import { useAppLanguage } from "../i18n/react";

const RESEND_COOLDOWN_MS = 60_000;
const SENT = "Confirmation link sent. Check your inbox and spam folder.";
const CHECKING = "Check your inbox and spam folder. This page continues automatically.";
type VerificationStatus =
  | { kind: "sent" }
  | { kind: "checking" }
  | { kind: "interrupted" }
  | { kind: "error"; error: unknown };

function verificationStatusText(status: VerificationStatus): string {
  if (status.kind === "sent") return t(SENT);
  if (status.kind === "checking") return t(CHECKING);
  if (status.kind === "interrupted") return t("Connection interrupted. Check again when you're online.");
  return accountFailureText(status.error, t("Couldn't send email. Try again."));
}
/** When this app last sent the link, so reopening the panel inside the cooldown sends no second one. */
let lastSentAt = 0;

function cooldownLeft(now = Date.now()): number {
  return Math.max(0, lastSentAt + RESEND_COOLDOWN_MS - now);
}

/**
 * Shared continuation after email signup in the terminal and browser, and
 * what a press of "verify your email" or a wall's resend opens later on.
 */
export function CloudVerificationPanel({ accountId, onVerified, onContinueFree, sendOnOpen = false }: {
  accountId: string;
  onVerified: (user: AuthUser) => void;
  onContinueFree: () => void;
  /** Opened by a press that asks for the link again: send it once, unless one just went out. */
  sendOnOpen?: boolean;
}) {
  useAppLanguage();
  const [status, setStatus] = useState<VerificationStatus>(() => (
    cooldownLeft() > 0 && sendOnOpen ? { kind: "sent" } : { kind: "checking" }
  ));
  const [sending, setSending] = useState(false);
  const [cooldown, setCooldown] = useState(() => cooldownLeft() > 0);
  const completed = useRef(false);
  const callback = useRef(onVerified);
  callback.current = onVerified;
  const check = useCallback(async () => {
    try {
      const user = await apiClient.getSession();
      if (user?.emailVerified && user.id === accountId && apiClient.getCurrentUser()?.id === accountId && !completed.current) {
        completed.current = true;
        callback.current(user);
      }
    } catch { setStatus({ kind: "interrupted" }); }
  }, [accountId]);
  useEffect(() => {
    void check();
    const timer = setInterval(() => { void check(); }, 5000);
    return () => clearInterval(timer);
  }, [check]);
  useEffect(() => {
    if (!cooldown) return;
    const timer = setTimeout(() => setCooldown(false), cooldownLeft() || RESEND_COOLDOWN_MS);
    return () => clearTimeout(timer);
  }, [cooldown]);
  const resend = useCallback(() => {
    if (sending || cooldown || apiClient.getConfirmedDisplayUser()?.id !== accountId) return;
    setSending(true);
    void apiClient.sendVerification().then(() => {
      lastSentAt = Date.now();
      setCooldown(true); setStatus({ kind: "sent" });
    }).catch((error) => setStatus({ kind: "error", error }))
      .finally(() => setSending(false));
  }, [accountId, cooldown, sending]);
  const sentOnOpen = useRef(false);
  useEffect(() => {
    if (!sendOnOpen || sentOnOpen.current) return;
    sentOnOpen.current = true;
    resend();
  }, [resend, sendOnOpen]);
  // Each button has a key, shown beside its label.
  useDialogKeyboard((event) => {
    if (isPlainKey(event, "enter", "return")) void check();
    else if (isPlainKey(event, "r")) resend();
    else if (isPlainKey(event, "c")) onContinueFree();
    else return;
    event.preventDefault(); event.stopPropagation();
  }, { scope: "cloud-email-verification" });
  return <Box flexDirection="column" gap={1}>
    <Text fg={colors.textDim} wrapText>{verificationStatusText(status)}</Text>
    <Box flexDirection="row" gap={1}>
      <Button label="I've confirmed" displayLabel={t("I've confirmed")} variant="primary" shortcut="Enter" onPress={() => { void check(); }} />
      <Button label={cooldown ? "Email sent" : "Resend email"} displayLabel={t(cooldown ? "Email sent" : "Resend email")} shortcut="r" disabled={sending || cooldown} onPress={resend} />
    </Box>
    <Button label="Keep using Gloom" displayLabel={t("Keep using Gloom")} variant="ghost" shortcut="c" onPress={onContinueFree} />
  </Box>;
}
