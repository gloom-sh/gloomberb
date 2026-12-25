import { collectionDisplayNameById } from "../../../i18n/workspace-names";
import { resolveCollectionForPane, resolveTickerForPane, type AppState } from "../../../state/app/context";
import { getLanguage, t, tcStrict, tf } from "../../../i18n";
import {
  findPaneInstance,
  TICKER_RESEARCH_PANE_ID,
  type PaneInstanceConfig,
} from "../../../types/config";
import type { PaneDef } from "../../../types/plugin";
import { isUnlinkedFollower, paneTitleMnemonic, TITLE_TICKER } from "../../../layout/pane-follow";
import { canFollowTickerSource, isTickerLinkPeer } from "../../../layout/ticker-navigation";
import { listingSuffixVenue } from "../../../sources/listing-symbols";
import { withoutCryptoVenueCode } from "../../../utils/crypto-pair";
import { LINK_GLYPH } from "./link-note";
import { getCollectionEntries, getPortfolioPaneSettings, resolveScopedCollectionEntries } from "../../../plugins/builtin/portfolio/portfolio-list/settings";
import { displayListingKeys, displayTickerKey, parsePublicTickerKey } from "../../../utils/exchanges";

/** A ticker as a title names it: by its venue's own code, and a coin by its pair alone (USDT-USD, never USDT-USD:CCC). */
function titleTickerKey(key: string): string {
  const display = withoutCryptoVenueCode(displayTickerKey(key));
  const { symbol, exchange } = parsePublicTickerKey(display);
  const listing = exchange && symbol.includes(".") ? listingSuffixVenue(symbol, exchange) : null;
  return listing && listing.exchange === exchange ? `${listing.symbol}:${exchange}` : display;
}

/**
 * Where `symbol` stands in a pane's title as a word of its own ("OMON SPY", "Chart: NVDA  \u29c9
 * Linked to DES"), so the header can draw it as a control. Null when the title does not name it.
 */
export function findTitleTicker(title: string, symbol: string): { start: number; end: number } | null {
  // The binding keeps the listing key (SPCX:XNAS), while the title shows SPCX:NASDAQ.
  // Custom titles can still name the stored key verbatim.
  const label = titleTickerKey(symbol);
  return findTitleWord(title, label) ?? (label !== symbol ? findTitleWord(title, symbol) : null);
}

function findTitleWord(title: string, symbol: string): { start: number; end: number } | null {
  if (!symbol) return null;
  for (let start = title.indexOf(symbol); start >= 0; start = title.indexOf(symbol, start + 1)) {
    const end = start + symbol.length;
    if ((start === 0 || /\s/.test(title[start - 1]!)) && (end === title.length || /[\s,]/.test(title[end]!))) {
      return { start, end };
    }
  }
  return null;
}

/**
 * A board's title as the app wrote it, its listing keys joined by " · " and
 * the rest counted ("0700:XHKG · XYZ:XNYS", "AAPL · MSFT +3").
 */
const KEY_LIST_TITLE = /^[^\s·]+(?: · [^\s·]+)*(?: \+\d+)?$/;
const CHART_TITLE_PREFIXES = new Set(["G", "GP", "GIP", "CMP", "GF", "GE"]);

/** A registered series' name inside a generated chart title; every other part stays as written. */
function chartTitlePart(label: string): string {
  if (getLanguage() !== "zh-CN") return label;
  const direct = tcStrict("series:", label);
  if (direct !== label) return direct;
  for (const separator of [" · ", " "]) {
    for (let index = label.indexOf(separator); index >= 0; index = label.indexOf(separator, index + 1)) {
      const end = index + separator.length;
      const tail = label.slice(end);
      const translated = tcStrict("series:", tail);
      if (translated !== tail) return `${label.slice(0, end)}${translated}`;
    }
  }
  return label;
}

/**
 * Titles the app generated for panes that persist an explicit English title.
 * Custom titles (a free-form name or a headline) do not match and stay verbatim.
 */
function displayGeneratedTitle(paneId: string, title: string): string | null {
  if (getLanguage() !== "zh-CN") return null;
  if (paneId === "fixed-income") {
    if (title === "Fixed Income") return t("Fixed Income");
    if (!title.startsWith("Fixed Income ")) return null;
    const symbol = title.slice("Fixed Income ".length).trim();
    return symbol && TITLE_TICKER.test(symbol) ? `${t("Fixed Income")} ${titleTickerKey(symbol)}` : null;
  }
  if (paneId === "data-catalog") {
    if (title === "Data Catalog") return t("Data Catalog");
    const catalog = /^Catalog · (.+)$/.exec(title);
    return catalog ? `${t("Catalog")} · ${catalog[1]}` : null;
  }
  if (paneId === "chart-composer") {
    if (title === "Custom Chart") return t("Custom Chart");
    const prefix = paneTitleMnemonic(title);
    if (!prefix || !CHART_TITLE_PREFIXES.has(prefix)) return null;
    const rest = title.slice(prefix.length).trim();
    const count = / \+\d+$/.exec(rest)?.[0] ?? "";
    const named = count ? rest.slice(0, -count.length) : rest;
    if (!named) return null;
    const translated = named.split(" · ").map(chartTitlePart).join(" · ");
    return translated === named ? null : `${prefix} ${translated}${count}`;
  }
  return null;
}

/**
 * A title a template wrote, its command and the ticker keys it opened on ("FA 9992:XHKG", "RV
 * 9992:XHKG,PLTR"), with each key by its venue's code ("FA 9992:HKEX"), and a board's list of keys the same way: a Quote Monitor saved as "0700:XHKG · XYZ:XNYS" reads "0700:HKEX · XYZ:NYSE", as its cards do.
 */
function displayStoredTitle(title: string): string {
  if (KEY_LIST_TITLE.test(title)) return displayListingKeys(title);
  const mnemonic = paneTitleMnemonic(title);
  if (!mnemonic) return title;
  // Keys and the separators between them as written ("AAPL, MSFT" keeps its space).
  const parts = title.slice(mnemonic.length).split(/(\s*,\s*)/);
  const keys = parts.filter((_, index) => index % 2 === 0).map((key) => key.trim());
  if (!keys[0] || !keys.every((key) => TITLE_TICKER.test(key))) return title;
  return `${title.slice(0, mnemonic.length)}${parts.map((part, index) => index % 2 === 0 ? part.replace(part.trim(), titleTickerKey(part.trim())) : part).join("")}`;
}

/** The title without the link suffix. */
export function getBasePaneDisplayTitle(
  state: Pick<AppState, "config" | "paneState">,
  instance: PaneInstanceConfig,
  paneDef: PaneDef,
  panes?: ReadonlyMap<string, PaneDef>,
): string {
  // CCASSM saves its default title when reusing the scanner across tabs.
  if (instance.paneId === "ccass-market" && instance.title === paneDef.name) return t(paneDef.name);
  if (instance.paneId === "chat") {
    const channelId = typeof instance.settings?.channelId === "string" && instance.settings.channelId.trim()
      ? instance.settings.channelId.trim()
      : "everyone";
    const title = typeof instance.title === "string" ? instance.title.trim() : "";
    const displayTitle = title && !title.startsWith("dm:") && !title.startsWith("group:") ? title : undefined;
    if (channelId.startsWith("dm:")) return displayTitle ?? "DM";
    if (channelId.startsWith("group:")) return displayTitle ?? "Group";
    return displayTitle ?? `#${channelId}`;
  }

  if (instance.paneId === TICKER_RESEARCH_PANE_ID) {
    const ticker = resolveTickerForPane(state as AppState, instance.instanceId);
    if (ticker) return titleTickerKey(ticker);
    const collectionId = resolveCollectionForPane(state as AppState, instance.instanceId);
    return collectionDisplayNameById(state.config, collectionId)
      ?? instance.title
      ?? t(paneDef.name);
  }

  // A linked pane stores only its command ("OPX") and shows the ticker its source has selected.
  const mnemonic = instance.binding?.kind === "follow" && panes && canFollowTickerSource(instance, panes)
    ? paneTitleMnemonic(instance.title)
    : null;
  if (mnemonic) {
    const ticker = resolveTickerForPane(state as AppState, instance.instanceId);
    return ticker ? `${mnemonic} ${titleTickerKey(ticker)}` : mnemonic;
  }

  // ERN, EVTS, NI and a story opened by id store the default name as an explicit title, including in saved layouts.
  if ((instance.paneId === "earnings-calendar" || instance.paneId === "news-industry" || instance.paneId === "news-story")
    && instance.title === paneDef.name) return t(paneDef.name);
  if (instance.title) return displayGeneratedTitle(instance.paneId, instance.title) ?? displayStoredTitle(instance.title);

  if (instance.paneId === "portfolio-list") {
    const collectionId = resolveCollectionForPane(state as AppState, instance.instanceId);
    return collectionDisplayNameById(state.config, collectionId)
      ?? t(paneDef.name);
  }

  // A source pane owns the cursor symbol; echoing it in its own title would just repeat the row.
  if (paneDef.tickerSource) return t(paneDef.name);

  const ticker = resolveTickerForPane(state as AppState, instance.instanceId);
  return ticker ? `${t(paneDef.name)}: ${titleTickerKey(ticker)}` : t(paneDef.name);
}

/** A Portfolio pane of several lists shows each as a tab, the active one marked, so its title need not name it again. */
function showsListTabs(state: Pick<AppState, "config">, instance: PaneInstanceConfig): boolean {
  if (instance.paneId !== "portfolio-list" || instance.title) return false;
  return resolveScopedCollectionEntries(getCollectionEntries(state.config), getPortfolioPaneSettings(instance.settings)).length > 1;
}

export function getPaneDisplayTitle(
  state: Pick<AppState, "config" | "paneState">,
  instance: PaneInstanceConfig,
  paneDef: PaneDef,
  panes?: ReadonlyMap<string, PaneDef>,
): string {
  if (showsListTabs(state, instance)) return t(paneDef.name);
  const title = getBasePaneDisplayTitle(state, instance, paneDef, panes);
  if (!panes) return title;
  const research = instance.paneId === TICKER_RESEARCH_PANE_ID;
  if (!research && !canFollowTickerSource(instance, panes)) return title;
  // A pane its link left (an unlink, its source closed, or another research pane took it) says
  // so where it named the source, until it follows a pane again.
  if (isUnlinkedFollower(instance)) return `${title}  ${LINK_GLYPH} ${t("Unlinked")}`;
  if (instance.binding?.kind !== "follow") return title;

  const source = findPaneInstance(state.config.layout, instance.binding.sourceInstanceId);
  const sourceDef = source ? panes.get(source.paneId) : null;
  if (!source || !sourceDef) return title;
  // Name the list, scanner, or single-ticker pane this one follows. A follow pointed at anything
  // else (a desk's OMON following a comparison chart) reads as it always has.
  if (!sourceDef.tickerSource && !isTickerLinkPeer(source, panes)) return title;
  const sourceTitle = getTickerLinkSourceTitle(state, source, sourceDef, panes, "title");
  return `${title}  ${LINK_GLYPH} ${tf("Linked to {source}", { source: sourceTitle })}`;
}

/**
 * How a follower names the pane it follows. A list or scanner goes by its title. A single-ticker
 * pane shows the follower's own symbol, so a title names only its command ("OMON SPY  ⧉ Linked to
 * OVDV"), and a menu row keeps the symbol to tell two of them apart ("Link to OVDV SPY"). Ticker
 * Research's title is only its symbol, which would read as a ticker, so it goes by its name
 * ("Link to Ticker Research AAPL").
 */
export function getTickerLinkSourceTitle(
  state: Pick<AppState, "config" | "paneState">,
  source: PaneInstanceConfig,
  sourceDef: PaneDef,
  panes: ReadonlyMap<string, PaneDef>,
  place: "menu" | "title",
): string {
  const title = getBasePaneDisplayTitle(state, source, sourceDef, panes);
  if (sourceDef.tickerSource) return title;
  const research = source.paneId === TICKER_RESEARCH_PANE_ID;
  const kind = research ? t("Ticker Research") : paneTitleMnemonic(title);
  if (!kind) return title;
  if (place === "title") return kind;
  const symbol = research ? resolveTickerForPane(state as AppState, source.instanceId) : null;
  return symbol ? `${kind} ${symbol}` : title;
}
