import { SESSION_COOKIE_NAMES } from "../../api-client/session-cookie";
import { HTTP_PROXY_PATH } from "../../utils/plugin-proxy-hosts";

/** Synthetic layout share id probed by `.github/workflows/verify.yml` after every deploy. */
export const DEPLOY_PROBE_PATH = "/l/00000000000000000000000000000000";

const ALWAYS_ALLOWED_PATHS = new Set([
  "/health",
  "/robots.txt",
  "/.well-known/apple-app-site-association",
  DEPLOY_PROBE_PATH,
]);

const API_PATH = /^\/api(?:\/|$)/;
const SHARE_OPEN_API_PATH = /^\/api\/shares\/[a-zA-Z0-9_-]+\/open\/?$/;
const SESSION_NAMES = new Set<string>(SESSION_COOKIE_NAMES);

/**
 * Social and messaging link-preview fetchers that unfurl share links and root
 * URLs. Checked before `BLOCKED_HTTP_CLIENT` because fetchers such as
 * `LinkedInBot` include `Apache-HttpClient` in their User-Agent string.
 */
const LINK_PREVIEW_AGENT =
  /slackbot|twitterbot|discordbot|telegrambot|linkedinbot|facebookexternalhit|facebot|^whatsapp\/|skypeuripreview|microsoftpreview|embedly|iframely|\(mastodon\/|cardyb|google-pagerenderer|redditbot|pinterestbot|zoombot|vkshare|bitlybot|snap url preview|discourse forum onebox|mattermost-bot|\bapplebot(?!-extended)\b/i;

/**
 * Search engine crawlers kept on HTML and static assets so `/` stays indexed
 * and deep links still expose `x-robots-tag: noindex`. Always blocked on
 * `/api/*` and `/http-proxy`.
 */
const SEARCH_ENGINE_BOT = /\b(?:googlebot|bingbot|duckduckbot|applebot(?!-extended))\b/i;

const BLOCKED_AI_OR_CRAWLER =
  /\b(?:gptbot|oai-searchbot|chatgpt-user|openai-[a-z0-9-]+|claudebot|claude-user|claude-searchbot|claude-web|anthropic-ai|perplexitybot|perplexity-user|google-extended|googleother|applebot-extended|meta-externalagent|meta-externalfetcher|meta-webindexer|amazonbot|bytespider|ccbot|cohere-ai|cohere-training-data-crawler|mistralai-user|duckassistbot|diffbot|youbot|deepseekbot|timpibot|omgili|webz\.io|img2dataset|petalbot|semrushbot|ahrefsbot|mj12bot|dotbot|barkrowler|dataforseobot|blexbot|sogou|yandexbot|baiduspider|bingpreview|icc-crawler|ai2bot|friendlycrawler|pangubot|crawl4ai|firecrawl|jina-reader|exa-crawler|tavily|apify|zyte|scrapingbee|brightdata|browseruse|stagehand|lightpanda)\b/i;

const BLOCKED_HEADLESS_OR_AUTOMATION =
  /\b(?:headlesschrome|headlessfirefox|phantomjs|slimerjs|playwright|puppeteer|selenium|webdriver|chromedriver|geckodriver|htmlunit|jsdom|happy-dom|cypress|nightwatch|testcafe|cloudscraper|nodriver|undetected-chromedriver|curl_cffi)\b|splash\/|zombie\.js/i;

const BLOCKED_HTTP_CLIENT =
  /\b(?:curl|wget|httpie|xh|axios|got|ky|bun|deno|java|ruby|php|hyper|powershell|insomnia|http_request2|httpclient)\/\d|\b(?:curl\/|wget\/|libcurl|aria2|lynx\/|w3m\/|elinks|python-requests|python-urllib|python-httpx|aiohttp|urllib3|scrapy|mechanize|pycurl|node-fetch|undici|superagent|go-http-client|fasthttp|reqwest|ureq|apache-httpclient|okhttp|reactornetty|faraday|httparty|typhoeus|rest-client|guzzlehttp|libwww-perl|lwp-simple|lwp::|restsharp|postmanruntime|windowspowershell|gocolly|httpx|zgrab|masscan|sqlmap|nikto|nuclei)\b/i;

const BLOCKED_GENERIC_BOT =
  /\b(?:crawler|spider|scraper|headless)\b|\b(?!cubot)[a-z0-9_-]*bot\//i;

type RequestGuardDecision =
  | { allowed: true }
  | { allowed: false; reason: "missing-ua" | "bot-on-api" | "blocked-agent" };

function isApiOrProxyPath(pathname: string): boolean {
  return API_PATH.test(pathname) || pathname === HTTP_PROXY_PATH;
}

export function isAuthApiPath(pathname: string): boolean {
  return pathname.startsWith("/api/auth/") || pathname.startsWith("/api/cloud/auth/");
}

/**
 * API paths reached by top-level browser navigations or redirects (website
 * sign-in handoff, OAuth callbacks, shared-pane open links), where browsers
 * send `Sec-Fetch-Site: same-site`, `cross-site`, or `none`.
 */
export function isTopLevelApiPath(pathname: string): boolean {
  return isAuthApiPath(pathname) || SHARE_OPEN_API_PATH.test(pathname);
}

export function isWebSocketUpgrade(request: Request): boolean {
  return request.headers.get("upgrade")?.trim().toLowerCase() === "websocket";
}

function isBlockedAgent(userAgent: string): boolean {
  return (
    BLOCKED_AI_OR_CRAWLER.test(userAgent)
    || BLOCKED_HEADLESS_OR_AUTOMATION.test(userAgent)
    || BLOCKED_HTTP_CLIENT.test(userAgent)
    || BLOCKED_GENERIC_BOT.test(userAgent)
  );
}

export function classifyWorkerRequest(request: Request, url: URL): RequestGuardDecision {
  if (ALWAYS_ALLOWED_PATHS.has(url.pathname)) return { allowed: true };

  const userAgent = request.headers.get("user-agent")?.trim() ?? "";
  if (!userAgent) return { allowed: false, reason: "missing-ua" };

  const apiOrProxy = isApiOrProxyPath(url.pathname);
  if (LINK_PREVIEW_AGENT.test(userAgent)) {
    if (!apiOrProxy || SHARE_OPEN_API_PATH.test(url.pathname)) return { allowed: true };
    return { allowed: false, reason: "bot-on-api" };
  }

  if (SEARCH_ENGINE_BOT.test(userAgent)) {
    return apiOrProxy ? { allowed: false, reason: "bot-on-api" } : { allowed: true };
  }

  if (isBlockedAgent(userAgent)) {
    return { allowed: false, reason: "blocked-agent" };
  }

  return { allowed: true };
}

/**
 * Requires `/api/*` (except top-level navigation routes) and `/http-proxy`
 * requests to originate from the hosted terminal page itself.
 *
 * Modern browsers always attach `Sec-Fetch-Site: same-origin` on same-origin
 * fetch, XHR, EventSource, and WebSocket requests. Older browsers without
 * Fetch Metadata fall back to a same-origin `Referer` (guaranteed by the
 * worker's `strict-origin-when-cross-origin` policy), or a same-origin
 * `Origin` header on WebSocket upgrades and non-GET/HEAD requests.
 */
export function hasSameOriginContext(request: Request, url: URL): boolean {
  const fetchSite = request.headers.get("sec-fetch-site")?.trim().toLowerCase();
  if (fetchSite) return fetchSite === "same-origin";

  const referer = request.headers.get("referer");
  if (referer) {
    try {
      return new URL(referer).origin === url.origin;
    } catch {
      return false;
    }
  }

  const origin = request.headers.get("origin");
  if (origin && (isWebSocketUpgrade(request) || (request.method !== "GET" && request.method !== "HEAD"))) {
    return origin === url.origin;
  }

  return false;
}

/** Whether the request carries a non-empty Gloom session cookie. */
export function hasSessionCookie(request: Request): boolean {
  const header = request.headers.get("cookie");
  if (!header) return false;
  for (const part of header.split(";")) {
    const pair = part.trim();
    const eq = pair.indexOf("=");
    if (eq <= 0) continue;
    const name = pair.slice(0, eq).trim();
    if (SESSION_NAMES.has(name) && pair.slice(eq + 1).trim().length > 0) return true;
  }
  return false;
}
