import { logFailure } from "../utils/log-failure";
import { apiClient, type PaidCloudPlan } from "./index";
import { ApiRequestError } from "./errors";
import { getCurrentPluginTarget } from "../plugins/current-target";
import type { DesktopDeepLinkBridge } from "../types/desktop-deeplink";
import { browserDoNotTrack } from "../telemetry/crash-reports-dom";
import { currentTelemetryConfig } from "../telemetry/live-config";
import { usageTelemetryAllowed } from "../telemetry/usage-counts";

export type ResearchActivity =
  | "workspace_opened"
  | "research_viewed"
  // A ticker research (DES) tab someone stayed on. Keep in sync with the server's list.
  | "research_tab_viewed"
  | "signal_viewed"
  | "signal_evidence"
  | "signal_asked"
  | "signal_upgrade"
  | "signal_research"
  | "ticker_saved"
  | "pro_feature_used"
  | "upgrade_intent"
  | "wall_viewed"
  | "wall_cta_clicked"
  | AuthDialogActivity
  // First-run funnel, one per step reached. Keep in sync with the server's list.
  | "onboarding_started"
  | "onboarding_position_added"
  | "onboarding_research_opened"
  | "onboarding_account_viewed"
  | "onboarding_signed_in"
  | "onboarding_pro_viewed"
  | "onboarding_completed"
  | "onboarding_skipped";

type AuthDialogActivity =
  | "auth_dialog_opened"
  | "auth_dialog_submitted"
  | "auth_dialog_refused"
  | "auth_dialog_closed_without_submit";

export type ResearchFeature =
  | "overview"
  | "chart"
  | "financials"
  | "news"
  | "transcripts"
  | "search"
  | "research";
const sent = new Set<string>();
let anonymousId: string | undefined;
let attribution: Record<string, string> = {};
const WALL_EVENTS_SESSION_KEY = "gloomberb.wall.views";

// The desktop app also keeps a copy of these two on disk (electrobun/view/view-ids.ts).
export const ATTRIBUTION_STORAGE_KEY = "gloomberb.web.attribution";
export const ANONYMOUS_ID_STORAGE_KEY = "gloomberb.web.anonymous-id";
const HANDOFF_ID_KEY = "_gloom";
const ATTRIBUTION_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
/** Another device's clock may run slightly ahead; a touch from a minute in the future is still fresh. */
const CLOCK_SKEW_MS = 5 * 60 * 1000;
const ANONYMOUS_ID = /^[a-f0-9-]{36}$/;
/** The server accepts a tab id or an upgrade placement only in this shape. */
const ACTIVITY_ID = /^[a-z0-9][a-z0-9-]{0,39}$/;
const CAMPAIGN_KEYS = [
  "utm_source",
  "utm_medium",
  "utm_campaign",
  "utm_content",
  "utm_term",
  "twclid",
] as const;
const FIRST_TOUCH_KEYS = [
  "first_touch_at",
  "first_touch_landing_page",
  "first_touch_referrer",
  ...CAMPAIGN_KEYS.map((key) => `first_touch_${key}` as const),
] as const;

interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

function cleanValue(value: unknown, maxLength = 300): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, maxLength) : undefined;
}

function maxLengthFor(key: string): number {
  return key.includes("referrer") || key.includes("landing") ? 500 : key.endsWith("_at") ? 40 : 300;
}

function isFresh(at: string | undefined, now: number): boolean {
  const age = now - Date.parse(at ?? "");
  return Number.isFinite(age) && age >= -CLOCK_SKEW_MS && age < ATTRIBUTION_WINDOW_MS;
}

function cleanUrlValue(value: unknown): string | undefined {
  const cleaned = cleanValue(value, 500);
  if (!cleaned) return undefined;
  try {
    new URL(cleaned);
    return cleaned;
  } catch {
    // Intentional ignore: Malformed attribution URLs are excluded from the payload.
    return undefined;
  }
}

/** A referrer only counts when it is another site; our own pages are not a source. */
function externalReferrer(referrer: string | undefined, href: string): string | undefined {
  const value = cleanUrlValue(referrer);
  if (!value) return undefined;
  return new URL(value).origin === new URL(href).origin ? undefined : value;
}

/** `gloomberb://cloud/success` has no meaningful pathname on its own; keep the host. */
function landingPageOf(url: URL): string {
  return url.protocol === "http:" || url.protocol === "https:" ? url.pathname : `${url.host}${url.pathname}`;
}

/** The stored touches that are still inside their windows; nothing is invented here. */
function readStoredAttribution(stored: string | null, now = Date.now()): Record<string, string> {
  let saved: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(stored ?? "{}");
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) saved = parsed as Record<string, unknown>;
  } catch {
    // Intentional ignore: Corrupt optional attribution is treated as absent.
  }

  const next: Record<string, string> = {};
  if (isFresh(cleanValue(saved.first_touch_at, 40), now)) {
    for (const key of FIRST_TOUCH_KEYS) {
      const value = cleanValue(saved[key], maxLengthFor(key));
      if (value) next[key] = value;
    }
  }
  if (isFresh(cleanValue(saved.last_touch_at, 40), now)) {
    next.last_touch_at = cleanValue(saved.last_touch_at, 40)!;
    for (const key of CAMPAIGN_KEYS) {
      const value = cleanValue(saved[key]);
      if (value) next[key] = value;
    }
  }
  return next;
}

/**
 * The website forwards the first touch it recorded when it sends a visitor to
 * term.gloom.sh or into the desktop app, so the earliest touch survives the
 * hop. It is only trusted when it is well formed and still inside the window.
 */
function incomingFirstTouch(url: URL, now: number): Record<string, string> | null {
  const at = cleanValue(url.searchParams.get("first_touch_at"), 40);
  if (!at || !isFresh(at, now)) return null;
  const touch: Record<string, string> = { first_touch_at: at };
  for (const key of FIRST_TOUCH_KEYS) {
    if (key === "first_touch_at") continue;
    const raw = url.searchParams.get(key);
    const value = key === "first_touch_referrer" ? cleanUrlValue(raw) : cleanValue(raw, maxLengthFor(key));
    if (value) touch[key] = value;
  }
  return touch;
}

/** Whether a URL carries anything the website hands over: an id, a campaign, or a first touch. */
function carriesHandoff(href: string): boolean {
  try {
    const params = new URL(href).searchParams;
    return (
      params.has(HANDOFF_ID_KEY) ||
      CAMPAIGN_KEYS.some((key) => params.has(key)) ||
      FIRST_TOUCH_KEYS.some((key) => params.has(key))
    );
  } catch {
    // Intentional ignore: Malformed links carry no usable attribution handoff.
    return false;
  }
}

/**
 * Merges what this page load reveals into the stored attribution. The first
 * touch (landing page, external referrer, and any campaign on it) is written
 * once and kept for 30 days so a signup on a later visit still knows how the
 * visitor originally arrived; a first touch forwarded by the website wins over
 * inventing one here. Campaign fields track the most recent click: a new
 * campaign replaces the old click id instead of inheriting it. Both parts
 * expire independently.
 */
function resolveBrowserAttribution({
  href,
  now = Date.now(),
  referrer,
  stored,
}: {
  href: string;
  now?: number;
  referrer?: string;
  stored: string | null;
}): Record<string, string> {
  const url = new URL(href);
  const next = readStoredAttribution(stored, now);

  const campaign: Partial<Record<(typeof CAMPAIGN_KEYS)[number], string>> = {};
  for (const key of CAMPAIGN_KEYS) {
    const value = cleanValue(url.searchParams.get(key));
    if (value) campaign[key] = value;
  }
  const capturedAt = new Date(now).toISOString();
  if (Object.keys(campaign).length > 0) {
    for (const key of CAMPAIGN_KEYS) delete next[key];
    next.last_touch_at = capturedAt;
    Object.assign(next, campaign);
  }

  if (!next.first_touch_at) {
    const forwarded = incomingFirstTouch(url, now);
    if (forwarded) Object.assign(next, forwarded);
  }
  if (!next.first_touch_at) {
    next.first_touch_at = capturedAt;
    next.first_touch_landing_page = landingPageOf(url);
    const source = externalReferrer(referrer, href);
    if (source) next.first_touch_referrer = source;
    for (const key of CAMPAIGN_KEYS) {
      const value = campaign[key];
      if (value) next[`first_touch_${key}`] = value;
    }
  }

  return next;
}

function readHandoffId(url: URL): string | undefined {
  const value = url.searchParams.get(HANDOFF_ID_KEY);
  return value && ANONYMOUS_ID.test(value) ? value : undefined;
}

function stripHandoffParams(url: URL): void {
  url.searchParams.delete(HANDOFF_ID_KEY);
  for (const key of FIRST_TOUCH_KEYS) url.searchParams.delete(key);
}

/** Hosted web analytics only. Native local use never creates an identifier. */
export function initializeBrowserResearchActivity(): void {
  try {
    if (!researchTelemetryAllowed()) return;
    const url = new URL(location.href);
    const incoming = readHandoffId(url);
    const stored = localStorage.getItem(ANONYMOUS_ID_STORAGE_KEY);
    anonymousId =
      [incoming, stored].find(
        (value) => value && ANONYMOUS_ID.test(value),
      ) ?? crypto.randomUUID();
    localStorage.setItem(ANONYMOUS_ID_STORAGE_KEY, anonymousId);
    attribution = resolveBrowserAttribution({
      href: url.href,
      referrer: document.referrer,
      stored: localStorage.getItem(ATTRIBUTION_STORAGE_KEY),
    });
    localStorage.setItem(ATTRIBUTION_STORAGE_KEY, JSON.stringify(attribution));
    stripHandoffParams(url);
    history.replaceState(history.state, "", url.href);
  } catch {
    // Intentional ignore: Private browsing may deny optional attribution storage.
  }
}

/**
 * The desktop app never mints an identifier or invents a touch of its own. It
 * only continues what the website handed over in a gloomberb:// link, so a
 * visitor who read gloom.sh, installed the app, and signed up inside it is one
 * person in analytics instead of two.
 */
export function initializeDesktopResearchActivity(storage: StorageLike = localStorage): void {
  try {
    if (!researchTelemetryAllowed()) return;
    const stored = storage.getItem(ANONYMOUS_ID_STORAGE_KEY);
    anonymousId = stored && ANONYMOUS_ID.test(stored) ? stored : undefined;
    attribution = readStoredAttribution(storage.getItem(ATTRIBUTION_STORAGE_KEY));
  } catch {
    // Intentional ignore: A read-only profile may deny optional attribution storage.
  }
}

function adoptDesktopHandoff(href: string, storage: StorageLike = localStorage, now = Date.now()): boolean {
  if (!researchTelemetryAllowed()) return false;
  if (!carriesHandoff(href)) return false;
  try {
    const url = new URL(href);
    const incoming = readHandoffId(url);
    if (incoming) {
      anonymousId = incoming;
      storage.setItem(ANONYMOUS_ID_STORAGE_KEY, incoming);
    }
    attribution = resolveBrowserAttribution({
      href,
      now,
      stored: storage.getItem(ATTRIBUTION_STORAGE_KEY),
    });
    storage.setItem(ATTRIBUTION_STORAGE_KEY, JSON.stringify(attribution));
    return true;
  } catch {
    // Intentional ignore: Optional attribution storage may be unavailable; the deep link still opens.
    return false;
  }
}

/**
 * Wraps the deep-link bridge so every link the app receives is inspected for a
 * website handoff before the app acts on it. Wrapping, rather than subscribing
 * separately, matters: the bridge flushes links queued during startup to the
 * first subscriber only, and that subscriber must stay the app.
 */
export function observeDesktopDeepLinks(
  bridge: DesktopDeepLinkBridge,
  storage: StorageLike = localStorage,
): DesktopDeepLinkBridge {
  return {
    subscribe(listener) {
      return bridge.subscribe((deeplink) => {
        adoptDesktopHandoff(deeplink.url, storage);
        listener(deeplink);
      });
    },
  };
}

/** The visitor's anonymous id, for a checkout opened before there is an account; none when it may not be used. */
export function researchVisitorId(): string | undefined {
  return researchTelemetryAllowed() ? anonymousId : undefined;
}

/** What the server stores against the account: stored touches plus the product marker. */
function attributionPayload(): Record<string, string> | undefined {
  const target = getCurrentPluginTarget();
  if (target === "web") return { product: "gloomberb", ...attribution };
  if (target === "desktop" && Object.keys(attribution).length > 0) return { product: "gloomberb", ...attribution };
  return undefined;
}

export interface ResearchActivityDetails {
  /** The desks picked at "What do you trade most?", on the milestone that ends the first run. */
  desks?: readonly string[];
  /**
   * Which prompt raised an `upgrade_intent` (a pane footer, a wall, the
   * command bar), as a short id like a tab id. Never the prompt's text.
   */
  placement?: string;
  /** The sign-in wall action, never the button copy. */
  cta?: "login" | "signup";
}

const reportResearchActivityFailure = logFailure("cloud-telemetry", "Research activity failed");

/**
 * Counts milestones once per feature/tab/placement, session and account, never
 * their content. Wall views require an account or an identified web visitor;
 * other native milestones can retain an identifier handed over by the website.
 */
export function recordResearchActivity(
  event: ResearchActivity,
  feature?: ResearchFeature,
  tab?: string,
  details?: ResearchActivityDetails,
): void {
  void sendResearchActivity(event, feature, tab, details).catch(reportResearchActivityFailure);
}

async function sendResearchActivity(
  event: ResearchActivity,
  feature: ResearchFeature | undefined,
  tab: string | undefined,
  { desks, placement: rawPlacement, cta }: ResearchActivityDetails = {},
): Promise<void> {
  if (!researchTelemetryAllowed()) return;
  const target = getCurrentPluginTarget();
  const user = apiClient.getCurrentUser();
  const wallEvent = event === "wall_viewed" || event === "wall_cta_clicked";
  if (wallEvent && (interactiveActivityBlocked() || (!user && target !== "web"))) return;
  if (!user && !anonymousId) return;
  if (!user && target !== "web" && target !== "desktop") return;
  // The server refuses the whole event over a malformed id, so one is dropped instead.
  const placement = rawPlacement && ACTIVITY_ID.test(rawPlacement) ? rawPlacement : undefined;
  if (wallEvent && !placement) return;
  if (event === "wall_cta_clicked" && cta !== "login" && cta !== "signup") return;
  const identity = user?.id ?? (wallEvent ? anonymousId : "guest");
  const key = `${identity}:${event}:${feature ?? ""}:${tab ?? ""}:${placement ?? ""}${event === "wall_cta_clicked" ? `:${cta}` : ""}`;
  if (sent.has(key) || (wallEvent && wallSessionViews().has(key))) return;
  sent.add(key);
  try {
    if (event !== "workspace_opened") recordResearchActivity("workspace_opened");
    await apiClient.recordResearchActivity({
      event,
      eventId: crypto.randomUUID(),
      surface: target === "desktop" ? "desktop" : target,
      anonymousId: target === "web" || target === "desktop" ? anonymousId : undefined,
      attribution: attributionPayload(),
      feature,
      tab,
      desks,
      placement,
      ...(event === "wall_cta_clicked" ? { cta } : {}),
    });
    if (!wallEvent) return;
    const views = wallSessionViews();
    views.add(key);
    try { sessionStorage.setItem(WALL_EVENTS_SESSION_KEY, JSON.stringify([...views])); } catch { /* Intentional ignore: Native sessions retain wall views in the in-memory set. */ }
  } catch (error) {
    sent.delete(key);
    throw error;
  }
}

/** Counts a ticker research tab by its id, once per session like every milestone. */
export function recordResearchTabView(tabId: string, fromExternalPlugin: boolean): void {
  const tab = !fromExternalPlugin && ACTIVITY_ID.test(tabId) ? tabId : "plugin";
  recordResearchActivity("research_tab_viewed", undefined, tab);
}

/** Ties the visitor to the account right after sign-up or sign-in. */
export function identifyResearchUser(): void {
  try {
    recordResearchActivity("workspace_opened");
  } catch (error) {
    logFailure("cloud-telemetry", "Research identity reporting failed")(error);
    /* Analytics never blocks sign-in. */
  }
}

/** Research milestones, attribution and exposures share the Usage off switch. */
function researchTelemetryAllowed(): boolean {
  return usageTelemetryAllowed(currentTelemetryConfig(undefined)) && !browserDoNotTrack();
}

function interactiveActivityBlocked(): boolean {
  return !researchTelemetryAllowed() || (typeof navigator !== "undefined" && navigator.webdriver === true);
}

function wallSessionViews(): Set<string> {
  try {
    const saved: unknown = JSON.parse(sessionStorage.getItem(WALL_EVENTS_SESSION_KEY) ?? "[]");
    if (Array.isArray(saved)) return new Set(saved.filter((value): value is string => typeof value === "string"));
  } catch { /* Intentional ignore: Native sessions retain wall views in the in-memory set. */ }
  return new Set();
}

/** Counts a visible wall once per eligible placement and session. */
export function recordWallViewed(placement: string): void {
  recordResearchActivity("wall_viewed", undefined, undefined, { placement });
}

/** Counts each sign-in action once per eligible placement and session. */
export function recordWallCtaClicked(placement: string, cta: "login" | "signup"): void {
  recordResearchActivity("wall_cta_clicked", undefined, undefined, { placement, cta });
}

const AUTH_DIALOG_ERROR_CODES = new Set([
  "EMAIL_NOT_VERIFIED",
  "EMAIL_PASSWORD_DISABLED",
  "EMAIL_PASSWORD_SIGN_UP_DISABLED",
  "FAILED_TO_CREATE_SESSION",
  "FAILED_TO_CREATE_USER",
  "INVALID_EMAIL",
  "INVALID_EMAIL_OR_PASSWORD",
  "INVALID_PASSWORD",
  "INVALID_USERNAME",
  "PASSWORD_TOO_LONG",
  "PASSWORD_TOO_SHORT",
  "TOO_MANY_REQUESTS",
  "TOO_MANY_SIGN_IN_ATTEMPTS",
  "USER_ALREADY_EXISTS",
  "USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL",
  "USERNAME_IS_ALREADY_TAKEN",
  "VALIDATION_ERROR",
]);

const reportAuthDialogActivityFailure = logFailure("cloud-telemetry", "Auth dialog activity failed");

export function createAuthDialogActivity(placement: string) {
  try {
    const visitorId = anonymousId;
    if (getCurrentPluginTarget() !== "web" || !visitorId || interactiveActivityBlocked()) return;
    const dialogId = crypto.randomUUID();
    return (event: AuthDialogActivity, cta: "login" | "signup", error?: unknown): void => {
      try {
        if (interactiveActivityBlocked()) return;
        let errorCode: string | undefined;
        if (event === "auth_dialog_refused") {
          if (!(error instanceof ApiRequestError)) return;
          const { status } = error;
          if (status === undefined || !Number.isInteger(status) || status < 400 || status > 599) return;
          const code = error.details?.code ?? error.code;
          errorCode = typeof code === "string" && AUTH_DIALOG_ERROR_CODES.has(code) ? code : `HTTP_${status}`;
        }
        void apiClient.recordResearchActivity({
          event,
          eventId: crypto.randomUUID(),
          surface: "web",
          anonymousId: visitorId,
          placement: ACTIVITY_ID.test(placement) ? placement : "other",
          cta,
          dialogId,
          errorCode,
        }).catch(reportAuthDialogActivityFailure);
      } catch (error) {
        reportAuthDialogActivityFailure(error);
      }
    };
  } catch (error) {
    reportAuthDialogActivityFailure(error);
  }
}

/** The public Cloud page for `plan`, the one the press was about: its price and its trial, never the other plan's. */
export function researchUpgradeUrl(returnTo?: string, plan: PaidCloudPlan = "pro"): string {
  const url = new URL(`https://gloom.sh/cloud?upgrade=${plan}`);
  if (returnTo) url.searchParams.set("returnTo", returnTo);
  return withVisitorHandoff(url);
}

/**
 * The site page that signs someone in with Google or GitHub and brings the session back to the browser app,
 * on `returnTo`. `mode` says which form the press came from; either way it signs in, or makes the account when
 * that email has none.
 */
export function providerSignInUrl(provider: "google" | "github", mode: "login" | "signup", returnTo?: string): string {
  const url = new URL("https://gloom.sh/cloud/continue");
  url.searchParams.set("provider", provider);
  url.searchParams.set("mode", mode);
  if (returnTo) url.searchParams.set("returnTo", returnTo);
  return withVisitorHandoff(url);
}

/** Adds what lets the site count the visit as the same visitor's, unless telemetry is off. */
function withVisitorHandoff(url: URL): string {
  if (!researchTelemetryAllowed()) return url.href;
  if (anonymousId) url.searchParams.set(HANDOFF_ID_KEY, anonymousId);
  for (const [key, value] of Object.entries(attribution)) {
    if (/^(utm_(source|medium|campaign|content|term)|twclid)$/.test(key))
      url.searchParams.set(key, value);
  }
  return url.href;
}
