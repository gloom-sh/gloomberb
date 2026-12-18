/** Continue with Google or GitHub, in the browser app. */
import { useCallback, useEffect, useState } from "react";
import { providerSignInUrl } from "../api-client/research-activity";
import { matchesKeyChord, parseKeyChord } from "../app/keybindings";
import { Button } from "../components";
import { Divider } from "../components/ui/display";
import { t } from "../i18n";
import { useAppLanguage } from "../i18n/react";
import { getCurrentPluginTarget } from "../plugins/current-target";
import { useThemeColors } from "../theme/theme-context";
import { Box, Text, useUiCapabilities } from "../ui";
import { useDialogKeyboard } from "../ui/dialog";
import { AUTH_ACTION_HEIGHT } from "./auth-form";
import type { AccountMode } from "./auth-model";

type Provider = "google" | "github";

/** Google first: where both are offered, most people pick it. A field has the keyboard, so each key is a chord. */
const PROVIDERS: ReadonlyArray<{ id: Provider; label: string; key: string }> = [
  { id: "google", label: "Continue with Google", key: "Ctrl+G" },
  { id: "github", label: "Continue with GitHub", key: "Ctrl+I" },
];
const PROVIDER_CHORDS = PROVIDERS.map((provider) => ({ id: provider.id, chord: parseKeyChord(provider.key)! }));

/**
 * Only the browser app can offer it: the sign-in happens on the site, which hands the session back to the
 * page it came from. The desktop app and the terminal sign in by link or QR code instead.
 */
export function offersProviderSignIn(): boolean {
  return getCurrentPluginTarget() === "web" && typeof window !== "undefined";
}

/** Where the site brings the session back to: this app, on the company and tab in the address, and nothing else of it. */
function returnAddress(): string {
  const here = new URL(window.location.href);
  const back = new URL("/", here.origin);
  for (const key of ["ticker", "tab"]) {
    const value = here.searchParams.get(key);
    if (value) back.searchParams.set(key, value);
  }
  return back.href;
}

/**
 * The two buttons over the email form. A press leaves for the site, which signs in with the provider, or makes
 * the account when that email has none, and returns here signed in. An account made with Google or GitHub has
 * no password, so these are its only way in.
 */
export function ProviderSignIn({ mode }: { mode: AccountMode }) {
  useAppLanguage();
  const colors = useThemeColors();
  // As tall as the form's own action under them, and like it without a key chip.
  const { nativePaneChrome: roomy } = useUiCapabilities();
  const [leaving, setLeaving] = useState<Provider | null>(null);

  // The back button can show this page again as it was left, still waiting on the redirect.
  useEffect(() => {
    const onPageShow = (event: PageTransitionEvent) => {
      if (event.persisted) setLeaving(null);
    };
    window.addEventListener("pageshow", onPageShow);
    return () => window.removeEventListener("pageshow", onPageShow);
  }, []);

  const leave = useCallback((provider: Provider) => {
    if (leaving) return;
    setLeaving(provider);
    window.location.assign(providerSignInUrl(provider, mode, returnAddress()));
  }, [leaving, mode]);

  useDialogKeyboard((event) => {
    const match = PROVIDER_CHORDS.find(({ chord }) => matchesKeyChord(chord, event));
    if (!match) return;
    event.preventDefault?.();
    event.stopPropagation?.();
    leave(match.id);
  }, { allowEditable: true });

  return (
    <Box flexDirection="column" gap={1} style={roomy ? { gap: "var(--gloom-space-md)" } : undefined}>
      <Box flexDirection="column" style={{ gap: "var(--gloom-space-sm)", fontSize: roomy ? "var(--gloom-type-body)" : undefined }}>
        {PROVIDERS.map((provider) => (
          <Button
            key={provider.id}
            stopPropagation
            label={provider.label}
            variant="secondary"
            height={roomy ? AUTH_ACTION_HEIGHT : 1}
            shortcut={roomy ? undefined : provider.key}
            disabled={leaving !== null && leaving !== provider.id}
            pending={leaving === provider.id}
            onPress={() => leave(provider.id)}
          />
        ))}
      </Box>
      <Box flexDirection="row" alignItems="center" gap={1}>
        <Box flexGrow={1} flexShrink={1}><Divider height={0} /></Box>
        <Text fg={colors.textMuted}>{t("or")}</Text>
        <Box flexGrow={1} flexShrink={1}><Divider height={0} /></Box>
      </Box>
    </Box>
  );
}
