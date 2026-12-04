import { logFailure } from "../../../utils/log-failure";
import type { CliCommandDef } from "../../../types/plugin";
import type { SecFilingItem } from "../../../types/data-provider";
import { type CompanyFrom, companyDataNotes } from "../../../types/company-from";
import { withMarketData } from "../../context";
import { isoDate, parsePositiveInt, takeOption, takeFlag, requireOneArg } from "../command-utils";
import { apiClient } from "../../../api-client";
import { type ExchangeAnnouncementsPayload, exchangeReleaseDate } from "../../../api-client/exchange-announcements";
import { formatExchangeReleaseDate, isRoutineReturn, listingAnnouncementsPage, listsExchangeAnnouncements, type ExchangeAnnouncementsPage, exchangeAnnouncementsPublisher } from "../../../utils/exchange-announcements";
import { rowsFreshness } from "../../freshness";
import { SEC_FILING_ROWS } from "../../../plugins/builtin/shared/report-freshness";
import { listingVenues, requireCliListing, loadBareVenues, loadListingQuote, listingIdentity, loadForListing, listingChoiceNotes, listingHeading, listingTitle, type ListingIdentity } from "../../listing-arg";
import { areDifferentCompanies, SecRegistrantMismatchError, secRegistrantMismatchMessage } from "../../../sources/sec-registrant";
import { isUsListingExchange } from "../../../utils/exchanges";
import { secFilingItemCodes, nonUsSecListingVenue, noSecReportsNotice } from "../../../utils/sec";
import type { MarketContext } from "../../types";
import { loadShownSecFilings } from "../../../plugins/builtin/filings/sec/forms";
import { currentReportItemsLabel, form4TradeText, type HiddenFilings, hiddenFilingsNote, hiddenFilingsMetadata } from "../../../utils/sec-filings";
import { listingMetadata } from "./shared";
import { errorMessage } from "../../../utils/errors";

function filingRows(filings: SecFilingItem[]) {
  return filings.map((filing) => ({
    form: filing.form,
    filingDate: isoDate(filing.filingDate).slice(0, 10),
    companyName: filing.companyName ?? "",
    accessionNumber: filing.accessionNumber,
    url: filing.primaryDocumentUrl ?? filing.filingUrl,
    // A current report's press release exhibit, where its index names one: the figures, not the cover page.
    pressReleaseUrl: filing.pressReleaseUrl ?? "",
    items: secFilingItemCodes(filing.items) ?? "",
    // A current report's items by number and name: the results 8-K reads apart from another filed that day.
    itemsLabel: currentReportItemsLabel(filing.items) ?? "",
    // A Form 4's trade: whose shares, which way, how many and at what price.
    trade: form4TradeText(filing) ?? "",
  }));
}

/** The filings as JSON gives them, with a current report's items named beside their codes. */
function filingsWithItemLabels(filings: SecFilingItem[]) {
  return filings.map((filing) => {
    const itemsLabel = currentReportItemsLabel(filing.items);
    return itemsLabel ? { ...filing, itemsLabel } : filing;
  });
}

// Exports keep the columns they had and add the items after them: codes, then their names.
const FILING_COLUMNS = [
  { key: "filingDate", header: "Date" },
  { key: "form", header: "Form" },
  { key: "companyName", header: "Company", maxWidth: 24 },
  { key: "url", header: "URL", optional: true },
  { key: "items", header: "Items" },
  { key: "itemsLabel", header: "Item names" },
  { key: "pressReleaseUrl", header: "Press release URL" },
  { key: "trade", header: "Trade" },
];

// The text table names the items before the URL, which a narrow terminal drops first. A current report's
// URL is its press release where it has one, the page its figures are on; exports keep both links.
const FILING_TEXT_COLUMNS = [
  { key: "filingDate", header: "Date" },
  { key: "form", header: "Form" },
  { key: "companyName", header: "Company", maxWidth: 24 },
  // A current report's items; a Form 4's trade, which its filer's name alone does not say.
  { key: "itemsLabel", header: "Items", format: (value: unknown, row: Record<string, unknown>) => String(value || row.trade || "") },
  { key: "url", header: "URL", optional: true,
    format: (value: unknown, row: Record<string, unknown>) => String(row.pressReleaseUrl || (value ?? "")) },
];

/** The US listing the SEC files a symbol under, from the symbol's venues: NYSE for SAN's Banco Santander. */
async function registrantUsExchange(market: MarketContext, symbol: string, registrantName: string): Promise<string | null> {
  const venues = (await listingVenues(symbol, market).catch(logFailure("cli.commands-market", "Read listing venues for filings failed", [])))
    .filter((venue) => !nonUsSecListingVenue(symbol, venue.exchange) && !areDifferentCompanies(venue.name, registrantName));
  return (venues.find((venue) => isUsListingExchange(venue.exchange)) ?? venues[0])?.exchange ?? null;
}

/** ASX and HKEX announcements as `filings` lists them for a listing that files nothing with the SEC. */
const ANNOUNCEMENT_COLUMNS = [
  { key: "date", header: "Released", format: formatExchangeReleaseDate },
  { key: "headline", header: "Headline", maxWidth: 60 },
  { key: "type", header: "Type", maxWidth: 36 },
  { key: "priceSensitive", header: "Price sensitive", format: (value: unknown) => value === true ? "yes" : "" },
  { key: "url", header: "URL", optional: true },
];

/** The source line of an exchange's announcements: "ASX company announcements", "HKEXnews announcements". */
const exchangeAnnouncementsFreshness = (publisher: string) => ({
  source: publisher === "ASX" ? "ASX company announcements" : `${publisher} announcements`,
  status: "not-a-feed", basis: "exchange announcements", oldest: null,
} as const);

function announcementRows(payload: ExchangeAnnouncementsPayload, all: boolean) {
  return payload.announcements.filter((item) => all || !isRoutineReturn(item)).map((item) => ({
    date: exchangeReleaseDate(item),
    headline: item.headline,
    type: item.types.join("; "),
    priceSensitive: item.priceSensitive,
    url: item.url,
    ...(item.publisher ? { source: item.publisher } : {}),
    ...(item.dateBasis ? { dateBasis: item.dateBasis } : {}),
  }));
}

export async function runFilings(rawArgs: string[], ctx: Parameters<CliCommandDef["execute"]>[1]) {
  const args = [...rawArgs];
  // Filings come newest first, so --tail asks for the same first n as --limit.
  const count = parsePositiveInt(takeOption(args, "--count"), ctx.cliOptions.tail ?? ctx.cliOptions.limit ?? 15, "Count", ctx);
  const exchangeOption = takeOption(args, "--exchange");
  const form = takeOption(args, "--form")?.trim() || null;
  // As in fn SEC: a bank's pricing supplements and a trust's other funds stay out unless --all, and the list
  // says how many it left out.
  const all = takeFlag(args, "--all");
  const raw = requireOneArg(args, "filings <symbol> [--count <n>] [--form <form>] [--all]", "symbol", ctx);
  await withMarketData(ctx, async (market) => {
    // NST.AX is NST:ASX, as quote, valuation and the pane functions read it: the SEC is asked by venue.
    const listing = await requireCliListing(raw, exchangeOption, market, ctx, { venueSuffix: true });
    const venues = loadBareVenues(listing, market);
    const { symbol, exchange } = listing.request;
    // A listing outside the US sends its company to the lookup, which needs its quote first.
    const quotePromise = loadListingQuote(market.dataProvider, listing);
    const identity = nonUsSecListingVenue(symbol, exchange) ? listingIdentity(listing, await quotePromise) : null;
    // Where a listing abroad publishes its announcements, whatever the SEC holds for it.
    const page = identity ? listingAnnouncementsPage(identity.symbol, identity.exchange) : null;
    const pageLine = page ? `${page.name}: ${page.url}` : null;
    try {
      const context = identity?.name ? { listingName: identity.name } : undefined;
      const load = (rows: number) => market.dataProvider.getSecFilings(symbol, rows, exchange, context);
      let hidden: HiddenFilings | null = null;
      const [filings, quote] = await Promise.all([
        // What fn SEC shows: a form filter searches every filing listed for the issuer; without one, what fn SEC
        // leaves out by default stays out unless --all.
        loadForListing(listing, market, ctx, () => loadShownSecFilings(load, count, { form, all }).then((shown) => {
          hidden = shown.hidden;
          return shown.filings;
        }),
        (found) => found.length === 0, { command: form ? `filings --form ${form}` : "filings", noun: "SEC filings", quote: quotePromise }),
        quotePromise,
      ]);
      const hiddenNote = hidden ? hiddenFilingsNote(hidden) : null;
      const resolved = identity ?? listingIdentity(listing, quote);
      const choice = await listingChoiceNotes(listing, market, quote, venues);
      // A company on ASX that files nothing with the SEC lists its ASX announcements instead.
      if (identity && filings.length === 0 && !form && listsExchangeAnnouncements(identity.exchange)) {
        await printExchangeAnnouncements(ctx, { resolved, count, choice, page: page!, all });
        return;
      }
      ctx.printResult({
        data: filingsWithItemLabels(filings),
        metadata: {
          ...listingMetadata(resolved), ...(form ? { form } : {}),
          ...(page ? { announcementsPage: page.url } : {}),
          ...hiddenFilingsMetadata(hidden),
        },
        freshness: rowsFreshness(filingRows(filings), SEC_FILING_ROWS),
        ...(choice.length > 0 ? { warnings: choice } : {}),
      }, {
        heading: listingHeading(resolved),
        rows: filingRows,
        columns: FILING_COLUMNS,
        textColumns: FILING_TEXT_COLUMNS,
        // A listing abroad is looked up by its company: none found means the company files nothing with the SEC,
        // and the page its own exchange publishes its announcements on is where to read them.
        empty: [form ? `No ${form} filings found for ${listingTitle(resolved)}.`
          : identity ? noSecReportsNotice(resolved)
          : `No SEC filings found for ${listingTitle(resolved)}.`, pageLine].filter(Boolean).join("\n"),
        ...filingsFootnote(pageLine, filings[0]?.companyFrom, hiddenNote),
      });
    } catch (error) {
      if (!(error instanceof SecRegistrantMismatchError)) throw error;
      // Another company's filings never show under this listing; say whose they were.
      const message = secRegistrantMismatchMessage(
        error.listing, error.registrantName, await registrantUsExchange(market, error.listing.symbol, error.registrantName),
      );
      const resolved = identity ?? listingIdentity(listing, await quotePromise);
      ctx.printResult({
        data: [] as SecFilingItem[],
        metadata: { ...listingMetadata(resolved), secRegistrant: error.registrantName, ...(page ? { announcementsPage: page.url } : {}) },
        warnings: ctx.cliOptions.format === "text" ? undefined : [message],
      }, { rows: filingRows, columns: FILING_COLUMNS, textColumns: FILING_TEXT_COLUMNS, empty: [message, pageLine].filter(Boolean).join("\n") });
    }
  });
}

/**
 * The lines `filings` prints under its rows and CSV writes as notes: how
 * many pricing supplements it left out, an ASX listing's announcements page,
 * and whose filings a foreign line shows when they are its company's home
 * line's.
 */
function filingsFootnote(
  pageLine: string | null | undefined,
  companyFrom: CompanyFrom | undefined,
  hiddenNote: string | null = null,
): { footnote?: string; exportNotes?: string[] } {
  const lines = [...(hiddenNote ? [hiddenNote] : []), ...(pageLine ? [pageLine] : []), ...companyDataNotes(companyFrom)];
  return lines.length ? { footnote: lines.join("\n"), exportNotes: lines } : {};
}

/**
 * `filings` for a company on ASX that files nothing with the SEC: its latest
 * ASX announcements from Gloom Cloud, newest first, under the line saying it
 * files no SEC reports, with its ASX announcements page. A failed read still
 * ends on that page, with the reason.
 */
async function printExchangeAnnouncements(
  ctx: Parameters<CliCommandDef["execute"]>[1],
  input: { resolved: ListingIdentity; count: number; choice: string[]; page: ExchangeAnnouncementsPage; all: boolean },
): Promise<void> {
  const { resolved, count, choice, page, all } = input;
  const publisher = exchangeAnnouncementsPublisher(resolved.exchange) ?? resolved.exchange;
  const notice = noSecReportsNotice(resolved);
  let payload: ExchangeAnnouncementsPayload | null = null;
  let failure: string | null = null;
  try {
    // HKEX's routine returns are left out after the read, so its list is asked for whole: a buyback files one a day.
    const limit = publisher === "HKEXnews" && !all ? 100 : Math.min(count, 50);
    payload = await apiClient.getCloudExchangeAnnouncements({ symbol: resolved.symbol, exchange: resolved.exchange, limit });
  } catch (error) {
    failure = `${publisher} announcements unavailable: ${errorMessage(error)}`;
  }
  const listed = payload ? announcementRows(payload, all) : [];
  const rows = listed.slice(0, count);
  const publishers = [...new Set(rows.map((row) => row.source ?? publisher))];
  const source = publishers.join(", ") || publisher;
  const sourcePage = payload?.page || page.url;
  const pageName = source !== publisher && sourcePage !== page.url ? "Source catalogue" : page.name;
  const pageLine = `${pageName}: ${sourcePage}`;
  const routine = payload && !all ? payload.announcements.filter(isRoutineReturn).length : 0;
  const routineNote = routine > 0
    ? `Left out ${routine} routine ${routine === 1 ? "return" : "returns"} (next day disclosure and monthly returns) of the latest ${payload!.announcements.length}; --all lists them.`
    : null;
  const warnings = [
    ...choice,
    ...payload?.stale ? [`${source} could not be reached; these are the documents Gloom Cloud read last.`] : [],
    ...failure ? [failure] : [],
  ];
  // Only ASX flags price-sensitive announcements; the column is left out where the exchange flags none.
  const columns = rows.some((row) => typeof row.priceSensitive === "boolean")
    ? ANNOUNCEMENT_COLUMNS : ANNOUNCEMENT_COLUMNS.filter((column) => column.key !== "priceSensitive");
  const notes = [...routineNote ? [routineNote] : [], ...source !== publisher && payload?.coverage ? [payload.coverage] : [], pageLine];
  ctx.printResult({
    data: rows,
    metadata: {
      ...listingMetadata(resolved), secFilings: 0, announcementsPage: payload?.page || page.url,
      ...(payload ? { announcementsTotal: payload.total, announcementsRetrievedAt: payload.retrievedAt } : {}),
      ...(routine > 0 ? { routineReturnsHidden: routine } : {}),
    },
    freshness: rowsFreshness(rows, { ...exchangeAnnouncementsFreshness(source), observedKey: "date" }),
    ...(warnings.length > 0 ? { warnings } : {}),
  }, {
    heading: listingHeading(resolved),
    ...(rows.length > 0 ? { summary: () => `${notice} Its latest ${source} ${source === publisher ? "announcements" : "documents"}:` } : {}),
    rows: () => rows,
    columns,
    empty: `${failure ? notice : `${notice} ${publisher} lists no announcements for it.`}\n${notes.join("\n")}`,
    footnote: notes.join("\n"),
    exportNotes: [notice, ...notes],
    exportIdentity: { symbolOrSeries: `${resolved.symbol}:${resolved.exchange}` },
  });
}
