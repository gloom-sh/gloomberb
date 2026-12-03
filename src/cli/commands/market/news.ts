import { logFailure } from "../../../utils/log-failure";
import type { CliCommandDef } from "../../../types/plugin";
import type { NewsFeed, NewsQuery, NewsArticle } from "../../../news/types";
import { routineNoticeFields, listedRowHeadline, newsSummaryLine } from "../../../news/news-model";
import { shortStoryId } from "../../../news/story-id";
import { withMarketData } from "../../context";
import { isoDate, takeOption } from "../command-utils";
import { cliArrow, cliStyles } from "../../../utils/cli-output";
import { isFuturesInstrument } from "../../../market-data/futures-contract";
import { type PriceWindow, priceWindowText } from "../../../utils/price-window";
import { futuresBoardContract, bareFuturesCode } from "../../../market-data/futures-board";
import { commodityNamedIn, commoditySearchName } from "../../../market-data/commodity-names";
import { newsEmptyMessage } from "../news-hints";
import { centralBankInNews, centralBankShortNamed } from "../../../utils/central-banks";
import { commodityNewsRoute, closestStoriesReason, newsSearchHeading, noStoriesMessage, type MetalNewsRoute, searchNewsStories, metalNewsHeading, noMetalStoriesMessage, newsSearchText, newsSearchTextProblem, searchCentralBankStories, centralBankNewsReason, searchClosestNewsStories, metalNewsRoute, newestFirst, newsFallbackText, isTypedNewsWord, metalCodeNewsRoute, commonWordCandidate, wordMeansMore, quotedSearchCommand } from "../news-search";
import { formatUtcTime } from "../../../utils/utc-time";
import { rowsFreshness } from "../../freshness";
import { cloudNewsFreshness, cloudRealtimeAccess } from "../../../plugins/builtin/shared/report-freshness";
import { resolveCliListing, loadListingQuote, listingIdentity, requireCliListing, loadForListing, listingTitle, listingHeading, listingReadNotes, coinListingNotes } from "../../listing-arg";
import { isRoundTheClockCoin } from "../../../utils/crypto-pair";
import { isUsListingExchange } from "../../../utils/exchanges";
import type { MarketContext } from "../../types";
import { errorMessage } from "../../quote-answer";
import { dateWindowOption, listingMetadata } from "./shared";

const VALID_NEWS_FEEDS = new Set<NewsFeed>(["latest", "top", "breaking", "ticker", "sector", "topic"]);

function parseNewsFeed(value: string | undefined): NewsQuery["feed"] | undefined {
  return value && VALID_NEWS_FEEDS.has(value as NewsFeed) ? value as NewsQuery["feed"] : undefined;
}

function newsRows(articles: NewsArticle[]) {
  return articles.map((article) => ({
    id: article.id,
    title: article.title,
    // Whole, as exports write it; the text table's line under the row (newsRowNote) runs it together.
    summary: article.summary ?? null,
    source: article.source,
    // Its first publication; the service's other times for it kept beside it, as sent.
    publishedAt: isoDate(article.publishedAt),
    lastPublishedAt: article.times?.lastPublishedAt ?? null,
    firstSeenAt: article.times?.firstSeenAt ?? null,
    lastSeenAt: article.times?.lastSeenAt ?? null,
    topic: article.topic,
    tickers: article.tickers.join(","),
    url: article.url,
    importance: article.importance,
    breaking: article.isBreaking,
    // A row standing for a company's routine notices (a buy-back's daily ones): how many, since when.
    ...routineNoticeFields(article),
  }));
}

const NEWS_COLUMNS = [
  // UTC with the zone named, as every CLI time prints, rather than the host zone unlabeled.
  {
    key: "publishedAt",
    header: "Published",
    format: (value: unknown) => typeof value === "string" ? formatUtcTime(value) : "",
  },
  { key: "source", header: "Source" },
  // "Transaction in own shares (8 notices since 30 Oct)" for a folded row; exports keep the title and the count apart.
  { key: "title", header: "Title", format: listedRowHeadline },
  { key: "tickers", header: "Tickers" },
  // The short id `fn news-story-pane` opens the story by; exports keep the whole id.
  { key: "id", header: "ID", format: (value: unknown) => typeof value === "string" ? shortStoryId(value) : "" },
  { key: "url", header: "URL", optional: true },
];

/**
 * CSV's columns: the text table's, the story's latest publication and when the service first and last saw it,
 * and how many routine notices a folded row stands for and since when.
 */
const NEWS_EXPORT_COLUMNS = [
  ...NEWS_COLUMNS,
  { key: "lastPublishedAt", header: "Last published" },
  { key: "firstSeenAt", header: "First seen" },
  { key: "lastSeenAt", header: "Last seen" },
  { key: "routineNotices", header: "Routine notices" },
  { key: "routineSince", header: "Routine since" },
];

/**
 * A story's summary under its row, on one line, cut to the width (`rowNote`): the figure a headline leaves out.
 * None for a summary that only repeats the headline; exports keep the summary whole.
 */
const newsRowNote = (row: Record<string, unknown>) => typeof row.summary === "string"
  ? newsSummaryLine({ title: String(row.title ?? ""), summary: row.summary }) : null;

/**
 * Stories matching text, printed as a symbol's news is, under a line saying
 * what they match. A text naming a commodity that matched nothing says so and
 * offers its future's news when that has stories; `commodity: false` for the
 * future's own news, which is that route. A search that failed (`failure`,
 * its message) says so, with `empty`, the lookup's own answer, rather than
 * that no story matches.
 */
async function printNewsSearch(
  text: string,
  articles: NewsArticle[],
  { reason, empty, commodity = true, failure, ticker = null, closest = false, listing }: {
    reason?: string;
    empty?: string;
    commodity?: boolean;
    failure?: string;
    /** The listing a coin pair's search stands in for. */
    ticker?: string | null;
    /** No story has every word: these are the ones with the most. */
    closest?: boolean;
    /** The listing the typed word also names, and how to read its news: a bank's short name ahead of a listing abroad. */
    listing?: { key: string; note: string };
  },
  ctx: Parameters<CliCommandDef["execute"]>[1],
) {
  const searched = failure === undefined;
  const named = searched && commodity && articles.length === 0 && commodityNamedIn(text) !== null;
  const route = named ? await commodityNewsRoute(text) : null;
  const closestReason = closest && articles.length > 0 ? closestStoriesReason(text) : null;
  ctx.printResult({
    data: articles,
    ...(searched ? {} : { warnings: [`Searching stories for "${text}" failed: ${failure}`] }),
    metadata: { ticker, search: text, feed: null, ...(closestReason ? { match: "closest" } : {}), ...(route ? { futuresNews: route.command } : {}),
      ...(listing ? { listing: listing.key } : {}) },
    freshness: rowsFreshness(newsRows(articles), cloudNewsFreshness(await cloudRealtimeAccess())),
  }, {
    heading: newsSearchHeading(text, [reason, closestReason].filter(Boolean).join("  ·  ") || undefined),
    rows: newsRows,
    columns: NEWS_EXPORT_COLUMNS,
    textColumns: NEWS_COLUMNS,
    rowNote: newsRowNote,
    empty: named ? noStoriesMessage(text, route) : empty ?? (searched ? noStoriesMessage(text, null) : "No stories to show."),
    ...(listing ? { footnote: listing.note } : {}),
  });
}

/** The ticker a metal's name is in capitals, when one answers to exactly that: GOLD, Gold.com Inc., for "gold". */
async function tickerOfWord(word: string, market: MarketContext): Promise<{ symbol: string; name: string | null } | null> {
  const symbol = word.toUpperCase();
  const listing = await resolveCliListing(symbol, null, market).catch(() => {
    // Intentional ignore: a word no listing answers to offers no ticker under the metal's news.
    return null;
  });
  if (!listing || listing.symbol.toUpperCase() !== symbol) return null;
  const quote = await loadListingQuote(market.dataProvider, listing);
  const identity = listingIdentity(listing, quote);
  return quote !== null || identity.name != null ? { symbol: listing.symbol, name: identity.name ?? null } : null;
}

/**
 * A metal's market news: the stories tagged METALS that mention
 * it, for its future, its board code or its name. Under them, the ticker its
 * name is in capitals, whose company news `news GOLD` keeps.
 */
async function printMetalNews(route: MetalNewsRoute, limit: number, ctx: Parameters<CliCommandDef["execute"]>[1], market?: MarketContext) {
  const search = searchNewsStories(route.metal, limit, [route.topic]).then((found) => ({ found, failure: undefined }), (error: unknown) => {
    logFailure("cli.commands-market", `Search ${route.topic} news failed`)(error);
    return { found: [] as NewsArticle[], failure: errorMessage(error) ?? "no answer" };
  });
  const word = route.word;
  const ticker = word
    ? await (market ? tickerOfWord(word, market) : withMarketData(ctx, (context) => tickerOfWord(word, context)))
      .catch(logFailure("cli.commands-market", "Read the ticker a metal's name is failed", null))
    : null;
  const { found, failure } = await search;
  const companyNews = ticker ? `gloom news ${ticker.symbol}` : null;
  ctx.printResult({
    data: found,
    ...(failure === undefined ? {} : { warnings: [`Searching ${route.label.toLowerCase()} stories for "${route.metal}" failed: ${failure}`] }),
    metadata: { ticker: null, search: route.metal, topics: [route.topic], feed: null, ...(companyNews ? { companyNews } : {}) },
    freshness: rowsFreshness(newsRows(found), cloudNewsFreshness(await cloudRealtimeAccess())),
  }, {
    heading: metalNewsHeading(route),
    rows: newsRows,
    columns: NEWS_EXPORT_COLUMNS,
    textColumns: NEWS_COLUMNS,
    rowNote: newsRowNote,
    empty: failure === undefined ? noMetalStoriesMessage(route) : "No stories to show.",
    ...(ticker ? { footnote: `${word} ${cliArrow("→")} ${route.metal}'s market news. For ${ticker.name ?? ticker.symbol} (ticker ${ticker.symbol}), try: ${companyNews}` } : {}),
  });
}

export const NEWS_WINDOW_USAGE = "news [symbol] --from <year|date> [--to <year|date>]";

/** A window's days as the instants a story's time is read against: its first day from midnight UTC to its last day's end. */
function newsWindowBounds(window: PriceWindow): { since: Date; until: Date } {
  return { since: new Date(`${window.from}T00:00:00.000Z`), until: new Date(`${window.to}T23:59:59.999Z`) };
}

/**
 * The stories dated inside the window, as their rows print them. The service
 * reads the window by when it last saw each story, which can fall a day after
 * the story's last report, and another source may not read it at all.
 */
function inNewsWindow(articles: NewsArticle[], { since, until }: { since: Date; until: Date }): NewsArticle[] {
  return articles.filter((article) => {
    const at = new Date(article.publishedAt as Date | string | number).getTime();
    return at >= since.getTime() && at <= until.getTime();
  });
}

export async function runNews(rawArgs: string[], ctx: Parameters<CliCommandDef["execute"]>[1]) {
  const args = [...rawArgs];
  const feed = parseNewsFeed(takeOption(args, "--feed"));
  const exchangeOption = takeOption(args, "--exchange");
  // --from 2026-11-09 --to 2026-11-13: the stories published on those days, as history takes the dates.
  const typedWindow = dateWindowOption(args, NEWS_WINDOW_USAGE, ctx);
  const window = typedWindow?.window ?? null;
  const bounds = window ? newsWindowBounds(window) : null;
  // Top and breaking rank what matters in the last day, so a past week has none of them.
  if (window && (feed === "top" || feed === "breaking")) {
    ctx.fail(`--feed ${feed} ranks the stories of the last day, so it takes no ${typedWindow!.fromFlag}. Those days' stories: gloom news ${typedWindow!.fromFlag} ${window.from}${window.from === window.to ? "" : ` ${typedWindow!.fromFlag === "--start" ? "--end" : "--to"} ${window.to}`}`,
      `Usage: gloom ${NEWS_WINDOW_USAGE}`);
  }
  // Stories come newest first, so the newest n are the first n either way.
  const limit = ctx.cliOptions.tail ?? ctx.cliOptions.limit ?? 20;
  const text = newsSearchText(args);
  if (text != null) {
    if (typedWindow) {
      ctx.fail(`${typedWindow.fromFlag} goes with a symbol or the market feed, not with text to search stories for: a search reads its best matches, not a window of days.`,
        `Usage: gloom ${NEWS_WINDOW_USAGE}`);
    }
    if (exchangeOption || feed) ctx.fail(`${exchangeOption ? "--exchange" : "--feed"} goes with a symbol, not with text to search stories for.`, "Usage: gloom news <query>");
    const problem = newsSearchTextProblem(text);
    if (problem) ctx.fail(problem);
    // "copom selic", "Bank of Mexico": the bank's latest decision stories, under every name it is reported by.
    const bank = centralBankInNews(text);
    if (bank) {
      await printNewsSearch(text, await searchCentralBankStories(bank, limit, text), { reason: centralBankNewsReason(bank), commodity: false }, ctx);
      return;
    }
    const answer = await searchClosestNewsStories(text, limit);
    await printNewsSearch(text, answer.found, { closest: answer.closest }, ctx);
    return;
  }
  // A metal's future or name is its market's news, not a company's: GOLD in capitals stays Gold.com's.
  // That news is a search, so a window of days reads the listing's own.
  const metal = args.length === 1 && !exchangeOption && !feed && !window ? metalNewsRoute(args[0]!) : null;
  if (metal) {
    await printMetalNews(metal, limit, ctx);
    return;
  }
  if (exchangeOption && !args[0]) ctx.fail("--exchange needs a symbol: gloom news <symbol> --exchange <code>");
  await withMarketData(ctx, async (market) => {
    const listing = args[0] ? await requireCliListing(args[0], exchangeOption, market, ctx) : null;
    const quoteLoad = listing ? loadListingQuote(market.dataProvider, listing) : Promise.resolve(null);
    // A bank's short name typed on its own (ECB, FED, RBI) is the bank's stories ahead of a listing outside the US
    // that trades under it (ECB S.A. on the WSE, "No news" on 7 Nov 2026), which its venue still reaches (ECB:WSE).
    // A US listing (RBA, RB Global) keeps the name.
    const shortBank = listing && !listing.exchange && !feed && !window && args.length === 1 ? centralBankShortNamed(args[0]!) : null;
    if (shortBank) {
      const quote = await quoteLoad;
      const identity = listingIdentity(listing!, quote);
      if (!isUsListingExchange(identity.exchange)) {
        const resolved = quote !== null || identity.name != null;
        const key = identity.exchange ? `${listing!.symbol}:${identity.exchange}` : null;
        const typed = args[0]!.trim();
        const stories = await searchCentralBankStories(shortBank, limit, typed).then((found) => ({ found, failure: undefined }), (error: unknown) => {
          logFailure("cli.commands-market", "Search a central bank's stories failed")(error);
          return { found: [], failure: errorMessage(error) ?? "no answer" };
        });
        await printNewsSearch(typed, stories.found, {
          reason: centralBankNewsReason(shortBank), commodity: false, failure: stories.failure,
          ...(resolved && key ? { listing: { key, note: `${typed} is also ${identity.name ?? listing!.symbol} (${identity.exchange}): gloom news ${key}` } } : {}),
        }, ctx);
        return;
      }
    }
    // A coin pair's feed searches for the coin when no story is filed under the pair, by the name its quote gives.
    const coin = !!listing && !feed && isRoundTheClockCoin(listing.request.symbol, listing.request.exchange);
    const loadNews = async () => market.dataProvider.getNews({
      feed: feed ?? (listing ? "ticker" : "latest"),
      // Still set for news plugins that read the deprecated scope.
      scope: listing ? "ticker" : "global",
      ticker: listing?.request.symbol,
      exchange: listing?.request.exchange || undefined,
      limit,
      ...(bounds ?? {}),
      ...(coin ? { listingName: (await quoteLoad)?.name || listing!.saved?.metadata.name || undefined } : {}),
    }).then((found) => bounds ? inNewsWindow(found, bounds) : found);
    const [articles, quote] = await Promise.all([
      listing ? loadForListing(listing, market, ctx, loadNews, (found) => found.length === 0) : loadNews(),
      quoteLoad,
    ]);
    const searchedFor = listing ? articles[0]?.searchedFor : undefined;
    // A future's feed already searched its commodity's stories when none are filed under it (the pane reads the same
    // way): they print as they did when this command searched them, newest first under "the commodity KC=F trades".
    const searchedFuture = listing && searchedFor && !listing.exchange && !feed && isFuturesInstrument(listing.symbol, quote?.instrumentType)
      ? futuresBoardContract(listing.symbol) ?? bareFuturesCode(args[0]) : null;
    if (searchedFuture && commoditySearchName(searchedFuture) === searchedFor) {
      await printNewsSearch(searchedFor, newestFirst(articles), { reason: `the commodity ${searchedFuture.symbol} trades`, commodity: false }, ctx);
      return;
    }
    if (listing && searchedFor) {
      await printNewsSearch(searchedFor, articles, { reason: `no stories filed under ${listing.symbol}`, ticker: listing.key }, ctx);
      return;
    }
    const identity = listing ? listingIdentity(listing, quote) : null;
    const resolved = quote !== null || identity?.name != null;
    // A window of days with no story in it says so: the searches below read the newest stories, not those days'.
    // A venue search found for a name ("spin-off": ^SPUSSOUN:NYSE) is no venue the user typed.
    const unfiled = !!listing && (!listing.exchange || listing.venueFromSearch === true) && !exchangeOption && !feed && !window && articles.length === 0;
    // A future's news is its commodity's: news is filed under company tickers, so KC=F (or a bare code
    // no security keeps, CT) searches the stories of coffee, which the service matches to KC=F's links too.
    const future = unfiled && isFuturesInstrument(listing!.symbol, quote?.instrumentType)
      ? futuresBoardContract(listing!.symbol) ?? bareFuturesCode(args[0]) : null;
    const commodity = future ? commoditySearchName(future) : null;
    // A bare word no listing answers to is text, and so is a futures board code (TTF), which resolves
    // to its future: the stories that mention the word are the news.
    const word = commodity ?? (unfiled ? newsFallbackText(args[0]!) : null);
    const futuresCode = !!word && !!bareFuturesCode(word) && isFuturesInstrument(listing!.symbol, quote?.instrumentType);
    // A word typed as a word ("corn", not CORN; "spin-off", hyphened) that a ticker answers to but no story is filed
    // under: the stories that mention the word, said to be that (Teucrium Corn Fund had none on 5 Nov 2026; corn's
    // market had plenty; the S&P spin-off index has none, spin-offs have plenty). A hyphened code that is the listing
    // itself (btc-usd for BTC-USD) is that symbol, typed in lower case.
    const typedWord = !!word && isTypedNewsWord(word, listing?.symbol);
    const reason = commodity ? `the commodity ${future!.symbol} trades`
      : !resolved ? "no ticker by that name" : futuresCode ? "a futures code, not a ticker"
        : typedWord ? `no stories filed under ${listing!.symbol}${identity?.name ? ` (${identity.name})` : ""}` : null;
    const emptyMessage = (searched: boolean) => listing && identity
      ? newsEmptyMessage(searched && word ? word : listing.symbol, listingTitle(identity), quote, resolved, searched)
      : undefined;
    // A metal's board code no listing answers to (GC, SI) is the metal's market news.
    const metalCode = !resolved && unfiled && !exchangeOption ? metalCodeNewsRoute(args[0]!) : null;
    if (metalCode) {
      await printMetalNews(metalCode, limit, ctx, market);
      return;
    }
    if (word && reason) {
      // A central bank's name no ticker answers to ("banxico") is its decision stories, under every name it goes by.
      const bank = !resolved && !commodity ? centralBankInNews(word) : null;
      // The lookup that found no ticker already answered; a search that fails leaves that answer.
      const search = await (bank ? searchCentralBankStories(bank, limit, word) : searchNewsStories(word, limit)).then((found) => ({ found, failure: undefined }), (error: unknown) => {
        logFailure("cli.commands-market", "Search news stories failed")(error);
        return { found: [], failure: errorMessage(error) ?? "no answer" };
      });
      const searched = search.failure === undefined;
      await printNewsSearch(word, search.found, { reason: bank ? `${reason}; ${centralBankNewsReason(bank)}` : reason,
        empty: emptyMessage(searched && !commodity), commodity: !commodity, failure: search.failure }, ctx);
      return;
    }
    // A window says which days it read, in its heading and when none of its stories came back.
    const days = window ? `${window.from === window.to ? window.from : priceWindowText(window)} (UTC)` : null;
    const windowEmpty = window && days && (!listing || resolved)
      ? `No ${identity ? `stories for ${listingTitle(identity)}` : "market stories"} ${window.from === window.to ? "on" : "from"} ${days}.`
      : null;
    const empty = windowEmpty ?? emptyMessage(false);
    const heading = identity ? listingHeading(identity) : days ? cliStyles.bold("Market stories") : null;
    // A bare coin ticker read as another listing (ETH, the Grayscale fund) says where the coin is, as `quote` does.
    const read = listing ? [...listingReadNotes(listing), ...coinListingNotes(listing, quote)] : [];
    // A word that is also the company's name ("gold" for Gold.com Inc., "peso" for PesoRama on the TSX Venture)
    // says once which ticker it found and how to search the stories that mention it instead, when those stories
    // are mostly about something else. The word is bare, so a listing abroad is one the lookup found, not one typed.
    const typed = args[0]?.trim() ?? "";
    const wordHint = listing && resolved && !feed && !exchangeOption && !window && commonWordCandidate(typed, identity?.name)
      && wordMeansMore(await searchNewsStories(typed, 20).catch(logFailure("cli.commands-market", "Search news stories for a ticker word failed", [])), listing.symbol,
        listing.exchange ? `${listing.symbol}:${listing.exchange}` : listing.symbol)
      ? `${typed} ${cliArrow("→")} ${identity?.name ?? listing.symbol} (ticker ${listing.symbol}). For stories that mention ${typed.toLowerCase()}, try: ${quotedSearchCommand(typed.toLowerCase())}`
      : null;
    ctx.printResult({
      data: articles,
      ...(read.length > 0 ? { warnings: read } : {}),
      metadata: { ticker: listing?.key ?? null, ...(identity ? listingMetadata(identity) : {}), feed: feed ?? null,
        ...(window ? { from: window.from, to: window.to } : {}), ...(wordHint ? { textSearch: quotedSearchCommand(typed.toLowerCase()) } : {}) },
      freshness: rowsFreshness(newsRows(articles), cloudNewsFreshness(await cloudRealtimeAccess())),
    }, {
      ...(heading ? { heading: days ? `${heading}${cliStyles.muted(`  ·  ${days}`)}` : heading } : {}),
      rows: newsRows,
      columns: NEWS_EXPORT_COLUMNS,
    textColumns: NEWS_COLUMNS,
      rowNote: newsRowNote,
      ...(empty ? { empty } : {}),
      ...(wordHint ? { footnote: wordHint } : {}),
    });
  });
}
