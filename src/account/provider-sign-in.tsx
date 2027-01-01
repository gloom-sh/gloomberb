/** Continue with Google or GitHub, in the browser app. */
import { useCallback, useEffect, useRef, useState } from "react";
import { apiClient, type AuthUser, type PaidCloudPlan } from "../api-client";
import { providerSignInUrl } from "../api-client/research-activity";
import { matchesKeyChord, parseKeyChord, type KeyChordEventLike } from "../app/keybindings";
import { Button } from "../components";
import { Divider } from "../components/ui/display";
import { t } from "../i18n";
import { useAppLanguage } from "../i18n/react";
import { getCurrentPluginTarget } from "../plugins/current-target";
import type { PluginTarget } from "../types/plugin";
import { useThemeColors } from "../theme/theme-context";
import { Box, Text, useUiCapabilities } from "../ui";
import { useDialogKeyboard } from "../ui/dialog";
import { AUTH_ACTION_HEIGHT } from "./auth-form";
import type { AccountMode } from "./auth-model";
import { markHeardFromDue } from "./heard-from";

type Provider = "google" | "github";

/** Google first: where both are offered, most people pick it. A field has the keyboard, so each key is a chord. */
const PROVIDERS: ReadonlyArray<{ id: Provider; label: string; key: string }> = [
  { id: "google", label: "Continue with Google", key: "Ctrl+G" },
  { id: "github", label: "Continue with GitHub", key: "Ctrl+I" },
];
const PROVIDER_CHORDS = PROVIDERS.map((provider) => ({ id: provider.id, chord: parseKeyChord(provider.key)! }));

/** The provider a key press picks: Ctrl and its letter, nothing else held, so typing in a field never does. */
export function providerForKey(event: KeyChordEventLike): Provider | null {
  return PROVIDER_CHORDS.find(({ chord }) => matchesKeyChord(chord, event))?.id ?? null;
}

/**
 * Only the browser app can offer it: the sign-in happens on the site, which hands the session back to the
 * page it came from. The desktop app and the terminal sign in through the browser by link or QR code instead.
 * Never over a plan: its sign-up goes on to a checkout, which a trip through a provider's page would drop.
 */
export function offersProviderSignIn(
  plan?: PaidCloudPlan,
  target: PluginTarget = getCurrentPluginTarget(),
  inPage: boolean = typeof window !== "undefined",
): boolean {
  return !plan && target === "web" && inPage;
}

/** Where the site brings the session back to: this app, on the company and tab in the address, and nothing else of it. */
export function providerReturnAddress(href: string): string {
  const here = new URL(href);
  const back = new URL("/", here.origin);
  for (const key of ["ticker", "tab"]) {
    const value = here.searchParams.get(key);
    if (value) back.searchParams.set(key, value);
  }
  return back.href;
}

/** Says this tab left for a provider's page, for the app that loads when the site brings it back. */
const LEFT_FOR_PROVIDER_KEY = "gloomberb.provider-sign-in";
/** A provider's page takes minutes at most: an older mark is a tab that came back some other way. */
const LEFT_FOR_PROVIDER_MAX_AGE_MS = 30 * 60_000;
/** How long a pressed button waits for the page to go before it can be pressed again. */
const LEAVE_GRACE_MS = 10_000;

type MarkStore = Pick<Storage, "getItem" | "setItem" | "removeItem">;

function markStore(): MarkStore | null {
  try {
    return typeof sessionStorage === "undefined" ? null : sessionStorage;
  } catch {
    return null;
  }
}

export function noteLeftForProvider(now: number = Date.now(), store: MarkStore | null = markStore()): void {
  try {
    store?.setItem(LEFT_FOR_PROVIDER_KEY, String(now));
  } catch {
    /* Intentional ignore: browser storage may be blocked. */
  }
}

/** Whether this tab is just back from a provider's page. The mark goes with the read. */
export function takeProviderReturn(now: number = Date.now(), store: MarkStore | null = markStore()): boolean {
  try {
    const raw = store?.getItem(LEFT_FOR_PROVIDER_KEY) ?? null;
    store?.removeItem(LEFT_FOR_PROVIDER_KEY);
    if (raw === null) return false;
    const age = now - Number(raw);
    return age >= 0 && age <= LEFT_FOR_PROVIDER_MAX_AGE_MS;
  } catch {
    return false;
  }
}

/** Set by the site on the way back when the email has an account with a password, which no provider button opens. */
const REFUSED_PARAM = "provider_refused";

/** Whether the site brought this page back from such a refusal. Taken off the address with the read. */
export function takeProviderRefusal(page: Window | undefined = typeof window === "undefined" ? undefined : window): boolean {
  if (!page) return false;
  const url = new URL(page.location.href);
  if (!url.searchParams.has(REFUSED_PARAM)) return false;
  url.searchParams.delete(REFUSED_PARAM);
  page.history.replaceState(page.history.state, "", url.href);
  return true;
}

/** Why the Log in form opens by itself: a provider's page was left, or refused an email that has a password. */
export type LogInDue = "returned" | "refused";
let logInDue: LogInDue | null = null;

/**
 * The app is back from a provider's page: the dialog the press was made in is gone, so what it does once an
 * account is in happens here. Where it heard about Gloom is only ever asked of an account not asked before.
 * Back with nobody signed in, the form is due again, on Log in.
 */
export function resumeProviderSignIn(
  user: Pick<AuthUser, "id"> | null,
  returned: boolean = takeProviderReturn(),
  refused: boolean = takeProviderRefusal(),
): void {
  if (user) {
    if (returned) markHeardFromDue(user.id);
  } else if (refused) logInDue = "refused";
  else if (returned) logInDue = "returned";
}

/** Why the Log in form is due after a provider's page, if it is. The mark goes with the read. */
export function takeLogInDue(): LogInDue | null {
  const due = logInDue;
  logInDue = null;
  return due;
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
  const releaseNavigationFenceRef = useRef<(() => void) | null>(null);

  const releaseNavigationFence = useCallback(() => {
    const release = releaseNavigationFenceRef.current;
    releaseNavigationFenceRef.current = null;
    release?.();
  }, []);

  // The back button can show this page again as it was left, still waiting on the redirect.
  useEffect(() => {
    const onPageShow = (event: PageTransitionEvent) => {
      if (!event.persisted) return;
      setLeaving(null);
      takeProviderReturn();
      releaseNavigationFence();
    };
    window.addEventListener("pageshow", onPageShow);
    return () => window.removeEventListener("pageshow", onPageShow);
  }, [releaseNavigationFence]);

  // A navigation that was called off (a leave-page prompt answered no, a page that never loaded) leaves
  // this one as it was: the buttons come back.
  useEffect(() => {
    if (!leaving) return;
    const timer = setTimeout(() => {
      setLeaving(null);
      releaseNavigationFence();
    }, LEAVE_GRACE_MS);
    return () => clearTimeout(timer);
  }, [leaving, releaseNavigationFence]);

  const leave = useCallback((provider: Provider) => {
    if (leaving) return;
    setLeaving(provider);
    noteLeftForProvider();
    releaseNavigationFence();
    releaseNavigationFenceRef.current = apiClient.noteExternalAuthNavigation();
    try {
      window.location.assign(providerSignInUrl(provider, mode, providerReturnAddress(window.location.href)));
    } catch (error) {
      setLeaving(null);
      releaseNavigationFence();
      throw error;
    }
  }, [leaving, mode, releaseNavigationFence]);

  useDialogKeyboard((event) => {
    const provider = providerForKey(event);
    if (!provider) return;
    event.preventDefault?.();
    event.stopPropagation?.();
    leave(provider);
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
