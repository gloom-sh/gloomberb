import type { PaneTemplateDef } from "../../types/plugin";
import { acceptsFunctionArg, paneTemplateFunctionArg } from "../../components/command-bar/pane-templates/function-arg";

/**
 * What a `gloomberb://` link asks for, read from the link alone. Any web page
 * can open one, so nothing here runs anything: desktop-deeplink.ts carries
 * the action out, asking first for one that changes something.
 */

type CloudDeepLinkRoute = {
  kind: "cloud-alerts" | "cloud-emails" | "cloud-roundup" | "cloud-success" | "cloud-teams";
  week: string | null;
};

type CollectionDeepLinkKind = "collection" | "portfolio" | "watchlist";
type AlertDeepLinkCondition = "above" | "below" | "crosses";
type NewsDeepLinkKind = "breaking" | "feed" | "ticker" | "top";
const SHARE_ID = /^[a-f0-9]{32}$/;

export type DesktopDeepLinkAction =
  | { type: "open-account-management"; route: CloudDeepLinkRoute; message: string }
  | { type: "open-ticker"; symbol: string; tabId: string | null; message: string }
  | { type: "open-function"; code: string; arg: string | null; message: string }
  | { type: "open-collection"; kind: CollectionDeepLinkKind; collectionId: string; message: string }
  | {
      type: "create-alert";
      values: { symbol: string; condition: AlertDeepLinkCondition; price: string };
      message: string;
    }
  | { type: "open-chat-channel"; channelId: string; messageId: string | null; message: string }
  | { type: "open-chat-dm"; participants: string; message: string }
  | { type: "open-news"; kind: NewsDeepLinkKind; symbol: string | null; message: string }
  | { type: "open-share"; id: string; message: string }
  | { type: "open-layout"; id: string; message: string }
  | { type: "unsupported"; message: string };

interface ParsedGloomUrl {
  url: URL;
  host: string;
  segments: string[];
}

function weekSuffix(week: string | null): string {
  return week ? ` for ${week}` : "";
}

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    // Intentional ignore: a segment that is not valid percent-encoding is read as written.
    return value;
  }
}

function splitPathSegments(pathname: string): string[] {
  return pathname
    .split("/")
    .map((segment) => safeDecode(segment).trim())
    .filter(Boolean);
}

function parseGloomUrl(rawUrl: string): ParsedGloomUrl | null {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch { /* Intentional ignore: Malformed external deep links are rejected as non-matches. */ return null; }
  if (url.protocol !== "gloomberb:") return null;

  const host = url.hostname.trim().toLowerCase();
  if (host) {
    return { url, host, segments: splitPathSegments(url.pathname) };
  }

  const segments = splitPathSegments(url.pathname);
  const opaqueHost = segments.shift()?.toLowerCase();
  return opaqueHost ? { url, host: opaqueHost, segments } : null;
}

function param(url: URL, ...names: string[]): string | null {
  for (const name of names) {
    const value = url.searchParams.get(name)?.trim();
    if (value) return value;
  }
  return null;
}

function normalizeSymbol(value: string | null | undefined): string | null {
  const trimmed = value?.trim().replace(/^\$/, "");
  if (!trimmed) return null;
  return trimmed.toUpperCase();
}

function normalizeAlertCondition(value: string | null): AlertDeepLinkCondition | null {
  switch (value?.trim().toLowerCase()) {
    case ">":
    case "above":
    case "over":
    case "gt":
      return "above";
    case "<":
    case "below":
    case "under":
    case "lt":
      return "below";
    case "x":
    case "cross":
    case "crosses":
      return "crosses";
    default:
      return null;
  }
}

function normalizePrice(value: string | null): string | null {
  const trimmed = value?.trim().replace(/^\$/, "");
  if (!trimmed) return null;
  const price = Number.parseFloat(trimmed);
  return Number.isFinite(price) && price > 0 ? String(price) : null;
}

function tickerMessage(symbol: string, tabId: string | null): string {
  return tabId ? `Opened ${symbol} ${tabId} tab.` : `Opened ${symbol}.`;
}

function collectionMessage(kind: CollectionDeepLinkKind, collectionId: string): string {
  const label = kind === "watchlist" ? "watchlist" : kind === "portfolio" ? "portfolio" : "collection";
  return `Opened ${label} ${collectionId}.`;
}

function parseCloudDeepLink(parsed: ParsedGloomUrl): DesktopDeepLinkAction {
  const route = parsed.segments[0] ?? "";
  const week = parsed.url.searchParams.get("week");
  if (route === "roundup") {
    return {
      type: "open-account-management",
      route: { kind: "cloud-roundup", week },
      message: `Opened weekly roundup settings${weekSuffix(week)}.`,
    };
  }
  if (route === "alerts") {
    return {
      type: "open-account-management",
      route: { kind: "cloud-alerts", week },
      message: `Opened portfolio alert settings${weekSuffix(week)}.`,
    };
  }
  if (route === "emails") {
    return {
      type: "open-account-management",
      route: { kind: "cloud-emails", week: null },
      message: "Opened email settings.",
    };
  }
  if (route === "teams") {
    return {
      type: "open-account-management",
      route: { kind: "cloud-teams", week: null },
      message: "Opened teams.",
    };
  }
  if (route === "success") {
    return {
      type: "open-account-management",
      route: { kind: "cloud-success", week: null },
      message: "Pro is active.",
    };
  }
  return { type: "unsupported", message: "Unsupported Gloom cloud link." };
}

/** The link `parseTickerDeepLink` reads: a listing, on a research tab when one is named. */
export function tickerDeepLink(symbol: string, tabId?: string | null): string {
  const link = `gloomberb://ticker/${encodeURIComponent(symbol)}`;
  return tabId ? `${link}?tab=${encodeURIComponent(tabId)}` : link;
}

function parseTickerDeepLink(parsed: ParsedGloomUrl): DesktopDeepLinkAction {
  const symbol = normalizeSymbol(parsed.segments[0] ?? param(parsed.url, "symbol", "ticker"));
  if (!symbol) return { type: "unsupported", message: "Ticker links need a symbol." };
  const tabId = param(parsed.url, "tab");
  return { type: "open-ticker", symbol, tabId, message: tickerMessage(symbol, tabId) };
}

/** A function's code as the command bar writes it: ERN, PERP, 13F. */
const FUNCTION_CODE = /^[A-Z0-9]{1,12}$/;
/**
 * One argument, one word: a symbol or a comma list of them (NVDA, BRK.B,
 * 7203:TSE, BTC-USD, ES=F, ^GSPC, AAPL,MSFT). No spaces, so a link names one
 * function and what it opens on, never a second command.
 */
const FUNCTION_ARG = /^[A-Z0-9^$][A-Z0-9.:=/!^$,_-]{0,63}$/;

function parseFunctionDeepLink(parsed: ParsedGloomUrl): DesktopDeepLinkAction {
  const code = (parsed.segments[0] ?? param(parsed.url, "code"))?.trim().toUpperCase() ?? "";
  if (!FUNCTION_CODE.test(code)) return { type: "unsupported", message: "Function links need a function code." };
  const rawArg = param(parsed.url, "arg");
  const arg = rawArg ? rawArg.toUpperCase().replace(/^\$/, "") : null;
  if (rawArg !== null && (!arg || !FUNCTION_ARG.test(arg))) {
    return { type: "unsupported", message: "Function links take one symbol or a list of symbols." };
  }
  return { type: "open-function", code, arg, message: arg ? `Opened ${code} ${arg}.` : `Opened ${code}.` };
}

function parseCollectionDeepLink(parsed: ParsedGloomUrl, kind: CollectionDeepLinkKind): DesktopDeepLinkAction {
  const collectionId = parsed.segments[0] ?? param(parsed.url, "id", "collection");
  if (!collectionId) return { type: "unsupported", message: "Collection links need an id." };
  return {
    type: "open-collection",
    kind,
    collectionId,
    message: collectionMessage(kind, collectionId),
  };
}

function parseAlertDeepLink(parsed: ParsedGloomUrl): DesktopDeepLinkAction {
  if ((parsed.segments[0] ?? "new") !== "new") {
    return { type: "unsupported", message: "Unsupported Gloom alert link." };
  }
  const symbol = normalizeSymbol(param(parsed.url, "symbol", "ticker"));
  const condition = normalizeAlertCondition(param(parsed.url, "condition", "side", "trigger"));
  const price = normalizePrice(param(parsed.url, "price", "target"));
  if (!symbol || !condition || !price) {
    return { type: "unsupported", message: "Alert links need symbol, condition, and price." };
  }
  return {
    type: "create-alert",
    values: { symbol, condition, price },
    message: `Created ${symbol} ${condition} ${price} alert.`,
  };
}

function parseChatDeepLink(parsed: ParsedGloomUrl): DesktopDeepLinkAction {
  const route = parsed.segments[0] ?? "default";
  if (route === "channel") {
    const channelId = parsed.segments[1] ?? param(parsed.url, "id", "channel");
    if (!channelId) return { type: "unsupported", message: "Chat channel links need a channel id." };
    const messageId = param(parsed.url, "message", "messageId");
    return { type: "open-chat-channel", channelId, messageId, message: `Opened chat ${channelId}.` };
  }
  if (route === "dm") {
    const participants = param(parsed.url, "users", "participants", "user") ?? parsed.segments.slice(1).join(",");
    if (!participants.trim()) return { type: "unsupported", message: "DM links need at least one username." };
    return { type: "open-chat-dm", participants, message: "Opened DM." };
  }
  if (route === "default") {
    return { type: "open-chat-channel", channelId: "", messageId: null, message: "Opened chat." };
  }
  return { type: "open-chat-channel", channelId: route, messageId: null, message: `Opened chat ${route}.` };
}

function parseNewsDeepLink(parsed: ParsedGloomUrl): DesktopDeepLinkAction {
  const ticker = normalizeSymbol(param(parsed.url, "ticker", "symbol") ?? (parsed.segments[0] === "ticker" ? parsed.segments[1] : null));
  if (ticker) return { type: "open-news", kind: "ticker", symbol: ticker, message: `Opened ${ticker} news.` };

  const route = parsed.segments[0] ?? "top";
  if (route === "breaking") {
    return { type: "open-news", kind: "breaking", symbol: null, message: "Opened breaking news." };
  }
  if (route === "feed") {
    return { type: "open-news", kind: "feed", symbol: null, message: "Opened news feed." };
  }
  if (route === "top") {
    return { type: "open-news", kind: "top", symbol: null, message: "Opened top news." };
  }
  return { type: "unsupported", message: "Unsupported Gloom news link." };
}

function parseLayoutDeepLink(parsed: ParsedGloomUrl): DesktopDeepLinkAction {
  const id = parsed.segments[0] ?? param(parsed.url, "id", "layout");
  return id && SHARE_ID.test(id)
    ? { type: "open-layout", id, message: "Added shared layout." }
    : { type: "unsupported", message: "Layout links need a valid id." };
}

function parseShareDeepLink(parsed: ParsedGloomUrl): DesktopDeepLinkAction {
  const id = parsed.segments[0] ?? param(parsed.url, "id", "share");
  return id && SHARE_ID.test(id)
    ? { type: "open-share", id, message: "Opened shared pane." }
    : { type: "unsupported", message: "Share links need a valid id." };
}

export function resolveDesktopDeepLinkAction(rawUrl: string): DesktopDeepLinkAction {
  const parsed = parseGloomUrl(rawUrl);
  if (!parsed) return { type: "unsupported", message: "Unsupported Gloom link." };

  switch (parsed.host) {
    case "cloud":
      return parseCloudDeepLink(parsed);
    case "ticker":
      return parseTickerDeepLink(parsed);
    case "fn":
      return parseFunctionDeepLink(parsed);
    case "portfolio":
      return parseCollectionDeepLink(parsed, "portfolio");
    case "watchlist":
      return parseCollectionDeepLink(parsed, "watchlist");
    case "collection":
      return parseCollectionDeepLink(parsed, "collection");
    case "alert":
      return parseAlertDeepLink(parsed);
    case "chat":
      return parseChatDeepLink(parsed);
    case "news":
      return parseNewsDeepLink(parsed);
    case "share":
      return parseShareDeepLink(parsed);
    case "layout":
      return parseLayoutDeepLink(parsed);
    default:
      return { type: "unsupported", message: "Unsupported Gloom link." };
  }
}

/** How a function link opens (functionLinkPlan). */
type FunctionLinkPlan =
  | { kind: "run"; query: string }
  | { kind: "ask"; query: string }
  | { kind: "unknown" };

/**
 * Whether a function link runs at once, waits for a click on a toast that
 * says what it runs, or names no pane. A ticker, a list of them or a value
 * the function names runs at once, as a ticker link does. Free text waits:
 * ASKG asks its argument as it opens and THESIS starts one, so a page that
 * opens a link must not put words to the person's assistant. A code that
 * opens no pane (settings, sign out) is never run.
 */
export function functionLinkPlan(
  templates: Iterable<PaneTemplateDef>,
  action: Extract<DesktopDeepLinkAction, { type: "open-function" }>,
): FunctionLinkPlan {
  const matching = [...templates].filter(({ shortcut }) => (
    shortcut?.prefix.toUpperCase() === action.code
    || shortcut?.aliases?.some((alias) => alias.toUpperCase() === action.code)
  ));
  if (matching.length === 0) return { kind: "unknown" };
  const { arg } = action;
  const query = arg ? `${action.code} ${arg}` : action.code;
  if (arg && !matching.every((template) => acceptsFunctionArg(paneTemplateFunctionArg(template), arg))) {
    return { kind: "ask", query };
  }
  return { kind: "run", query };
}
