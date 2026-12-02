import { MISSING_VALUE } from "../../../utils/format";
import { formatDaysInText } from "../../../utils/day-format";
import type {
  HeadlessBundleResult,
  HeadlessPaneColumn,
  HeadlessPaneContext,
  HeadlessPaneDefinition,
  HeadlessPaneLoadArgs,
  HeadlessPaneRow,
} from "../../../types/plugin";
import { parsePublicTickerKey } from "../../../utils/exchanges";
import { hasFundFactsAbroad, US_FUND_FACTS_ONLY } from "../../../utils/sec";
import type { SecFilingItem } from "../../../types/data-provider";
import type { FundFactsPayload } from "../../../api-client/fund-facts";
import { errorMessage } from "../../../utils/errors";
import { filingStoryNote, loadFilingStories, type FilingStory } from "../insider/filing-stories";
import { logFailure } from "../../../utils/log-failure";
import { emptyOwnershipArchive, exchangeFilingForms, exchangeFilingHistoryLimit, HKEX_FILING_HISTORY_LIMIT, latestFilingRows, localFilingListing, localFilingRows, PRESENTATIONS_FORM } from "./exchange-filings";
import type { ExchangeAnnouncementsPayload, ExchangeAnnouncementsRequest } from "../../../api-client/exchange-announcements";
import { loadSecFilings } from "./client";
import { ETF_FILING_FORMS, filterFilingsByForms, fundSeriesFilings, loadShownSecFilings, SEC_FILING_FETCH_LIMIT } from "./forms";
import { hiddenFilingsMetadata, hiddenFilingsNote } from "../../../utils/sec-filings";
import { buildSecFilingRows, secFilingIssuers, SEC_ACCEPTANCE_NOTE } from "./model";
import { SEC_FILINGS } from "../shared/report-freshness";
import { fetchFundFacts, fundFactEntries, fundFactPublishers, fundFactsEmpty, fundFactsErrorText, fundFactsStaleNote, fundNoteEntries, listNames } from "./fund-facts";
import { limitOption } from "../shared/headless-options";
import { dayCell, textCell, underRowCol } from "../shared/headless-columns";
import { isoDayEntries } from "../shared/day-entries";
import { fundAbroadProfile, venueAbroad, type FundAbroadProfile } from "./fund-abroad";
import { formatExchangeReleaseDate, listingAnnouncementsPage } from "../../../utils/exchange-announcements";
import { companyDataNotes } from "../../../types/company-from";
import {
  analyzeTaxEquivalent, distributionBasis, loadTreasuryTenors, parseTaxRates, TAX_RATE_EXAMPLES, TAX_RATE_OPTIONS, taxEquivalentJson, taxEquivalentSection,
  type TaxEquivalentAnalysis, type TreasuryTenor, type YieldBasis,
} from "../../../market-data/tax-equivalent";

const secFilingDay = dayCell();
const SEC_COLUMNS: HeadlessPaneColumn[] = [
  { key: "filedAt", header: "Filed", format: secFilingDay },
  { key: "acceptanceReported", header: "SEC-reported acceptance" },
  { key: "form", header: "Form" },
  // As the pane: one issuer's filings name it once, in the title; a filer's several issuers name each row's.
  { key: "companyName", header: "Issuer", omitWhenSame: true },
  // A period end reads day first in the text; JSON and CSV keep it in ISO.
  { key: "filing", header: "Filing", textFormat: (value) => typeof value === "string" ? formatDaysInText(value) : MISSING_VALUE },
  { key: "items", header: "Items" },
  { key: "accessionNumber", header: "Accession" },
];

/** Some row has 8-K item codes; a column every row leaves `-` takes no room in the text table (exports keep it). */
const hasItems = (rows: readonly HeadlessPaneRow[]) => rows.some((row) => typeof row.items === "string" && row.items !== "");

/** A current report's press release exhibit, printed only when some row has one; exports keep it with the filing's link. */
const PRESS_RELEASE_COLUMN: HeadlessPaneColumn = { key: "pressReleaseUrl", header: "Press release" };

/** The stories that report a Form 4, under its row, as INS prints them under its lines; JSON has them as `stories`. */
const STORIES_NOTE_COLUMN = underRowCol("storiesNote", "Stories", textCell(""));

function secTextColumns(rows: readonly HeadlessPaneRow[]): HeadlessPaneColumn[] {
  const columns = hasItems(rows) ? SEC_COLUMNS : SEC_COLUMNS.filter((column) => column.key !== "items");
  const withRelease = rows.some((row) => typeof row.pressReleaseUrl === "string" && row.pressReleaseUrl) ? [...columns, PRESS_RELEASE_COLUMN] : columns;
  return rows.some((row) => typeof row.storiesNote === "string" && row.storiesNote) ? [...withRelease, STORIES_NOTE_COLUMN] : withRelease;
}

const INSIDER_FORM = /^4(?:\/A)?$/i;

/**
 * The Form 4 rows with the stories that report them: `stories` on the row, and
 * a note under it that names each (`fn story <id>` opens one). The other rows,
 * and a Form 4 Gloom Cloud could not be asked about, stay as they were, and
 * the report says nothing of it: the stories are a lead, not its data.
 */
async function withFilingStories(
  rows: HeadlessPaneRow[],
  ctx: HeadlessPaneContext,
  dependencies: SecHeadlessDependencies,
): Promise<HeadlessPaneRow[]> {
  const accessions = rows
    .filter((row) => typeof row.form === "string" && INSIDER_FORM.test(row.form.trim()))
    .map((row) => row.accessionNumber)
    .filter((value): value is string => typeof value === "string");
  const load = dependencies.loadFilingStories;
  if (!load || accessions.length === 0) return rows;
  const found = await load(accessions, ctx).catch(logFailure("sec.headless", "Read the stories reporting Form 4s failed", new Map<string, FilingStory[]>()));
  return rows.map((row) => {
    const stories = typeof row.accessionNumber === "string" ? found.get(row.accessionNumber) : undefined;
    if (!stories) return row;
    return { ...row, stories: stories.map((story) => ({ ...story })), ...(stories.length ? { storiesNote: stories.map(filingStoryNote).join("\n") } : {}) };
  });
}

/**
 * A fund's filings as the text report prints them. Filed, Form and what the
 * filing is stay in a narrow table: below 100 columns the acceptance time is
 * left out. Every row is the fund's registrant's (its trust), so no Issuer
 * column repeats it, as the pane's list names a filer only when there are
 * several; exports keep it.
 */
function fundFilingTextColumns(rows: readonly HeadlessPaneRow[]): HeadlessPaneColumn[] {
  const issuers = new Set(rows.map((row) => row.cik));
  return secTextColumns(rows)
    .filter((column) => column.key !== "companyName" || issuers.size > 1)
    .map((column) => column.key === "acceptanceReported" ? { ...column, minTableWidth: 100 } : column);
}

interface SecHeadlessDependencies {
  loadFilings(
    symbol: string,
    limit: number,
    args: HeadlessPaneLoadArgs,
    ctx: HeadlessPaneContext,
  ): Promise<SecFilingItem[]>;
  loadExchange?: (listing: ExchangeAnnouncementsRequest & { limit: number }, ctx: HeadlessPaneContext) => Promise<ExchangeAnnouncementsPayload>;
  /** The stories reporting each Form 4, by accession number (Gloom Cloud's match); none asked when absent. */
  loadFilingStories?(accessions: readonly string[], ctx: HeadlessPaneContext): Promise<Map<string, FilingStory[]>>;
}

const defaultDependencies: SecHeadlessDependencies = {
  loadExchange: (listing, ctx) => ctx.apiClient.getCloudExchangeAnnouncements(listing),
  loadFilings: (symbol, limit, _args, ctx) => loadSecFilings(ctx.marketData, symbol, limit),
  loadFilingStories: (accessions, ctx) => loadFilingStories(accessions, ctx.apiClient),
};

/**
 * The fund filings list's empty text: a fund that files none of the fund
 * forms, such as a grantor trust (IBIT, GLD) filing 10-Ks and 10-Qs, says so
 * and where its filings are.
 */
function fundFilingsEmpty(symbol: string, searched: { count: number; complete: boolean }): string {
  if (searched.count === 0) return `No SEC filings found for ${symbol}.`;
  const forms = "prospectus, shareholder reports, N-CEN, N-PORT";
  const none = searched.complete
    ? `${symbol} files none of the fund forms ETF lists (${forms}).`
    : `None of ${symbol}'s latest ${searched.count} SEC filings is a fund form ETF lists (${forms}).`;
  return `${none} Its other filings: fn SEC ${symbol}.`;
}

function createSecHeadless(dependencies: SecHeadlessDependencies = defaultDependencies): HeadlessPaneDefinition<"rows"> {
  return {
    shape: "rows",
    freshness: { ...SEC_FILINGS, observedKey: "acceptedAt" },
    argument: {
      kind: "ticker",
      placeholder: "ticker",
      description: "Equity ticker, with its exchange for a local listing.",
    },
    options: [
      limitOption({ aliases: ["count", "rows"], description: "Maximum recent filings.", defaultValue: 50, maximum: 200 }),
      {
        key: "form", shot: { reportOnly: "picks the report's rows by form; the pane's Form filter picks a group of forms" },
        description: "Only this SEC form and its amendments, such as 8-K, 10-K or 13D. Use presentations for Taiwan investor conference decks, results for Hong Kong, Japan, Singapore and Vietnam earnings materials, ownership for Singapore ownership disclosures, or qa for China institutional investor survey Q&A transcripts.",
        type: "string", placeholder: "form", example: "--form 8-K",
      },
      {
        key: "all", type: "boolean", defaultValue: false, pluginState: { pluginId: "ticker-research", key: "pricingSupplements" },
        description: "Also list what is left out by default: the pricing supplements and term sheets (424B2, FWP, and a 424B3 filed among them) a bank files for each structured note, and a fund trust's filings for its other funds.",
      },
    ],
    columns: SEC_COLUMNS,
    describe: (args) => `SEC Filings | ${args.symbols[0]}`,
    async load(args, ctx) {
      const symbol = args.symbols[0]!;
      const limit = Number(args.options.limit);
      const form = typeof args.options.form === "string" ? args.options.form.trim() : "";
      const localListing = localFilingListing(symbol);
      const localKind = exchangeFilingForms(localListing?.exchange).find(option => option.kind === form.toLowerCase())?.kind;
      const presentations = localKind === PRESENTATIONS_FORM;
      const load = (count: number) => dependencies.loadFilings(symbol, count, args, ctx);
      // A form filter searches every filing listed for the issuer and keeps the supplements it names; without
      // one, a bank's pricing supplements and a trust's other funds stay out unless --all, as in `filings`.
      const listing = !form || localKind ? localListing : null;
      const localLimit = listing?.exchange === "HKEX" && !localKind && args.options.all !== true
        ? HKEX_FILING_HISTORY_LIMIT
        : Math.min(exchangeFilingHistoryLimit(listing?.exchange, localKind), limit);
      const [us, local] = await Promise.allSettled([
        localKind ? Promise.resolve({ filings: [], hidden: null })
          : loadShownSecFilings(load, limit, { form: form || null, all: args.options.all === true }),
        listing && dependencies.loadExchange ? dependencies.loadExchange({
          ...listing, limit: localLimit, ...(localKind ? { kind: localKind } : {}),
        }, ctx) : Promise.resolve(null),
      ]);
      if (localKind && local.status === "rejected") throw local.reason;
      const exchange = local.status === "fulfilled" ? local.value : null;
      const exchangeRows = exchange ? localFilingRows(exchange, args.options.all === true) : [];
      if (us.status === "rejected" && !exchangeRows.length) throw us.reason;
      const { filings, hidden } = us.status === "fulfilled" ? us.value : { filings: [], hidden: null };
      const hiddenNote = hidden && hiddenFilingsNote(hidden);
      const rows = await withFilingStories(buildSecFilingRows(filings), ctx, dependencies);
      const notes = hiddenNote ? [hiddenNote] : [];
      if (us.status === "rejected") notes.push(`SEC filings unavailable: ${errorMessage(us.reason)}`);
      if (local.status === "rejected" && listing) notes.push(`${listing.publisher} filings unavailable: ${errorMessage(local.reason)}`);
      if (exchange?.coverage) notes.push(exchange.coverage);
      if ((exchangeRows.length || localKind) && listing && exchange) {
        const combined = latestFilingRows(rows, exchangeRows, limit);
        const hasCatalogueDate = presentations || combined.some(row => row.dateBasis === "catalogue");
        const columns: HeadlessPaneColumn[] = [
          { key: "filedAt", header: "Date",
            format: (value, row) => row.source === "SEC EDGAR" ? secFilingDay(value) : String(value ?? ""),
            textFormat: (value, row) => row.source === "SEC EDGAR" ? secFilingDay(value) : formatExchangeReleaseDate(value) },
          { key: "source", header: "Source" }, SEC_COLUMNS[2]!, SEC_COLUMNS[4]!, { key: "url", header: "Document" },
        ];
        const publishers = hasCatalogueDate
          ? [...new Set(combined.map(row => String(row.source)))].join(", ")
          : rows.length ? `SEC EDGAR, ${listing.publisher}` : listing.publisher;
        return { rows: combined, columns, textColumns: columns.slice(0, -1), notes: [...notes, ...companyDataNotes(filings[0]?.companyFrom)],
          freshness: { source: publishers, status: "not-a-feed", basis: hasCatalogueDate ? "filings and catalogue dates" : "filed data", observedKey: "filedAt" },
          ...(localKind && !combined.length ? { empty: presentations
            ? exchange.stale ? "MOPS presentation archive incomplete." : "No investor conference presentations in the past year."
            : localKind === "ownership" ? emptyOwnershipArchive(exchange.stale)
            : localKind === "qa" ? "No institutional investor survey Q&A transcripts in the past year."
            : exchange.stale ? "Exchange results archive incomplete." : "No results or presentations in the exchange archive." } : {}),
          metadata: { symbol, returned: combined.length, exchangePage: exchange.page,
            ...(exchange.dateSource ? { exchangeDateSource: exchange.dateSource } : {}),
            ...(localKind ? { form: localKind, total: exchange.total, retrievedAt: exchange.retrievedAt, stale: exchange.stale ?? false } : {}),
            ...hiddenFilingsMetadata(hidden) } };
      }
      // A listing abroad whose company files nothing with the SEC says where its exchange publishes its announcements.
      const page = !form && filings.length === 0 ? listingAnnouncementsPage(symbol) : null;
      return {
        rows,
        textColumns: secTextColumns(rows),
        ...(notes.length || filings[0]?.companyFrom ? { notes: [...notes, ...companyDataNotes(filings[0]?.companyFrom)] } : {}),
        ...(form ? { empty: `No ${form} filings found for ${symbol}.` }
          : page ? { empty: `${symbol} files no SEC reports. ${page.name}: ${page.url}` } : {}),
        metadata: {
          acceptanceNote: SEC_ACCEPTANCE_NOTE,
          symbol,
          returned: filings.length,
          issuers: secFilingIssuers(filings),
          ...(form ? { form } : {}),
          ...hiddenFilingsMetadata(hidden),
        },
      };
    },
  };
}

export const secHeadless = createSecHeadless();

interface FundHeadlessDependencies extends SecHeadlessDependencies {
  loadFacts(symbol: string, ctx: HeadlessPaneContext): Promise<FundFactsPayload>;
  loadAbroadProfile?(key: string, ctx: HeadlessPaneContext): Promise<FundAbroadProfile | null>;
  /** With `--tax-rate`: the Treasury par curve GC shows, for the muni/Treasury ratio; null when it cannot be read. */
  loadTreasury?(ctx: HeadlessPaneContext): Promise<TreasuryTenor[] | null>;
  /** With `--tax-rate`, for a muni fund whose sponsor publishes no SEC yield: its distribution yield, as `fundamentals` states it. */
  loadDistribution?(symbol: string, ctx: HeadlessPaneContext): Promise<YieldBasis | null>;
}

const defaultFundDependencies = {
  ...defaultDependencies,
  loadFacts: (symbol: string, ctx: HeadlessPaneContext) => fetchFundFacts(symbol, ctx.apiClient),
  loadTreasury: (ctx: HeadlessPaneContext) => loadTreasuryTenors(ctx.apiClient),
  async loadDistribution(symbol: string, ctx: HeadlessPaneContext): Promise<YieldBasis | null> {
    const fundamentals = (await ctx.marketData.getTickerFinancials(symbol, "")).fundamentals;
    return distributionBasis(fundamentals?.dividendYield, fundamentals?.dividendYieldBasis === "trailing" ? "trailing" : "forward");
  },
  async loadAbroadProfile(key: string, ctx: HeadlessPaneContext): Promise<FundAbroadProfile | null> {
    const { symbol, exchange } = parsePublicTickerKey(key);
    return fundAbroadProfile(await ctx.marketData.getTickerFinancials(symbol, exchange));
  },
};

/**
 * ETF for a fund listed abroad (3042:HKEX): what `ticker` says, that the
 * facts cover US-listed funds only, and the fund's page at its issuer where
 * the profile has one. No SEC request: the SEC knows no listing abroad, and
 * its "Unknown ticker" said nothing of the fund.
 */
function fundAbroadResult(symbol: string, venue: string, profile: FundAbroadProfile | null): HeadlessBundleResult {
  const entries = [
    ...profile?.name ? [{ label: "Name", value: profile.name }] : [],
    ...profile?.page ? [{ label: "Issuer page", value: profile.page }] : [],
    ...profile?.descriptionSource
      ? [{ label: "Description from", value: `${profile.descriptionSource.publisher}: ${profile.descriptionSource.url}` }]
      : [],
  ];
  return {
    sections: [
      { title: "Fund facts", rows: [], empty: US_FUND_FACTS_ONLY },
      ...entries.length ? [{ title: "Fund", entries }] : [],
    ],
    complete: true,
    freshness: { source: profile?.page ? "Fund issuer" : "Gloom", status: "not-a-feed", basis: "published fund data" },
    metadata: { symbol, venue, usListedOnly: true, issuerPage: profile?.page ?? null },
  };
}

/**
 * ETF for a Hong Kong spot bitcoin or ether fund's counter (3046:HKEX): its
 * issuer's figures, the NAV in the counter's own currency, and the units per
 * coin. It files nothing with the SEC, so there is no filings section.
 */
function fundAbroadFactsResult(symbol: string, venue: string, facts: FundFactsPayload): HeadlessBundleResult {
  const publishers = fundFactPublishers(facts);
  const stale = fundFactsStaleNote(symbol, facts);
  return {
    // Each line's days read first in the text; JSON and CSV keep them in ISO.
    sections: [{ title: "Fund facts", ...isoDayEntries(fundFactEntries(facts), ["url"]) }],
    complete: true,
    ...(stale ? { notes: [stale] } : {}),
    freshness: {
      source: listNames(publishers) || "Fund issuer",
      ...(publishers.length ? { publisher: listNames(publishers) } : {}),
      status: "not-a-feed",
      basis: "published fund data",
      ...(facts.nav?.asOf ? { asOf: facts.nav.asOf } : {}),
    },
    metadata: { symbol, venue, fundFacts: facts },
  };
}

/**
 * ETF: a US-listed fund's facts (fee, NAV, premium or discount, net assets,
 * sponsor, inception, index) as its sponsor publishes them, then its fund
 * filings. Either part can fail or be empty without taking the other with it:
 * signed out, the facts still load and the filings say why they do not.
 */
function createFundHeadless(dependencies: FundHeadlessDependencies = defaultFundDependencies): HeadlessPaneDefinition<"bundle"> {
  return {
    shape: "bundle",
    freshness: { source: "Fund sponsors and SEC EDGAR", status: "not-a-feed", basis: "published fund data" },
    argument: { kind: "ticker", placeholder: "ticker", description: "Fund ticker: US-listed, or Hong Kong's spot bitcoin and ether ETFs (3046:HKEX), which get their issuers' figures. Another fund listed abroad gets its issuer's page.",
      examples: TAX_RATE_EXAMPLES.slice(0, 2) },
    options: [limitOption({ aliases: ["count", "rows"], description: "Maximum recent fund filings.", defaultValue: 50, maximum: 200 }), ...TAX_RATE_OPTIONS],
    discovery: { limitations: ["Fund facts cover the sponsors Gloom collects and Hong Kong's spot bitcoin and ether ETFs; other funds point to their SEC filings or issuer's page."] },
    describe: (args) => `ETF | ${args.symbols[0]}`,
    async load(args, ctx) {
      const symbol = args.symbols[0]!;
      // Checked before anything is read: a state rate without its state is refused, not ignored.
      const rates = parseTaxRates({ taxRate: args.options["tax-rate"], stateRate: args.options["state-rate"], state: args.options.state });
      const abroad = venueAbroad(symbol);
      if (abroad) {
        // --tax-rate reads US tax on a US fund's income: a fund listed abroad says it does not apply rather than drop it.
        const taxed = (result: HeadlessBundleResult): HeadlessBundleResult => {
          if (!rates) return result;
          const tax = analyzeTaxEquivalent({ symbol: symbol.toUpperCase(), bond: null, rates, noBondFigures: "listed-abroad" });
          return { ...result, sections: [...result.sections, taxEquivalentSection(tax)],
            metadata: { ...result.metadata, taxEquivalent: taxEquivalentJson(tax) } };
        };
        // A Hong Kong spot coin fund has its issuer's figures; any other fund abroad, or a server without them, keeps the issuer link.
        const facts = hasFundFactsAbroad(abroad)
          ? await dependencies.loadFacts(symbol, ctx).catch(logFailure("sec.fund-headless", "Read fund facts abroad failed", null))
          : null;
        if (facts?.covered) return taxed(fundAbroadFactsResult(symbol, abroad, facts));
        try {
          const profile = await (dependencies.loadAbroadProfile ?? defaultFundDependencies.loadAbroadProfile)(symbol, ctx);
          return taxed(fundAbroadResult(symbol, abroad, profile));
        } catch (error) {
          return taxed({
            ...fundAbroadResult(symbol, abroad, null),
            complete: false,
            errors: [`Fund profile unavailable: ${errorMessage(error)}`],
          });
        }
      }
      const limit = Number(args.options.limit);
      const treasury = rates ? (dependencies.loadTreasury ?? defaultFundDependencies.loadTreasury)(ctx)
        .catch(logFailure("sec.fund-headless", "Read Treasury curve for tax-equivalent yield failed", null)) : null;
      const [factsResult, filingsResult] = await Promise.allSettled([
        dependencies.loadFacts(symbol, ctx),
        dependencies.loadFilings(symbol, SEC_FILING_FETCH_LIMIT, args, ctx),
      ]);
      if (factsResult.status === "rejected" && filingsResult.status === "rejected") throw filingsResult.reason;
      const facts = factsResult.status === "fulfilled" ? factsResult.value : null;
      const issuerFilings = filingsResult.status === "fulfilled" ? filingsResult.value : [];
      // A trust's list holds every fund it runs; the fund's own series is the view.
      const filings = filterFilingsByForms(fundSeriesFilings(issuerFilings), ETF_FILING_FORMS).slice(0, limit);
      const searchedAll = issuerFilings.length < SEC_FILING_FETCH_LIMIT;
      // An exchange-traded note (VXX) is no fund: its terms from its pricing supplement, and no fund forms to look for.
      const etn = facts?.note ?? null;
      const filingsEmpty = filingsResult.status === "rejected"
        ? `Fund filings unavailable: ${errorMessage(filingsResult.reason)}`
        : etn ? `${symbol} is a note of ${etn.issuer}, which files no fund forms for it. Its issuer's filings: fn SEC ${symbol}.`
        : fundFilingsEmpty(symbol, { count: issuerFilings.length, complete: searchedAll });
      // The filings line already sends a fund without fund forms to SEC; the facts line does not say it twice.
      const filingsPointToSec = filingsResult.status === "fulfilled" && filings.length === 0 && issuerFilings.length > 0;
      const factsSection = facts?.covered
        // Each line's days read first in the text; JSON and CSV keep them in ISO.
        ? { title: "Fund facts", ...isoDayEntries(fundFactEntries(facts), ["url"]) }
        : etn ? { title: "Note terms", ...isoDayEntries(fundNoteEntries(etn), ["url"]) }
        : { title: "Fund facts", rows: [], empty: factsResult.status === "rejected"
          ? fundFactsErrorText(factsResult.reason)
          : fundFactsEmpty(symbol, facts, !filingsPointToSec) };
      const publishers = facts?.covered ? fundFactPublishers(facts) : [];
      const filingRows = buildSecFilingRows(filings);
      // With --tax-rate, the section DVD and fundamentals show, on the sponsor's SEC yield (else the distribution yield).
      let tax: TaxEquivalentAnalysis | null = null;
      if (rates) {
        const bond = facts?.covered ? facts.bond ?? null : null;
        const distribution = bond?.kind === "municipal" && !bond.secYield
          ? await (dependencies.loadDistribution ?? defaultFundDependencies.loadDistribution)(symbol, ctx)
            .catch(logFailure("sec.fund-headless", "Read distribution yield for tax-equivalent yield failed", null))
          : null;
        tax = analyzeTaxEquivalent({
          symbol: symbol.toUpperCase(), bond, rates, distribution, treasury: await treasury,
          ...factsResult.status === "rejected" ? { checkError: `no tax-equivalent yield: ${fundFactsErrorText(factsResult.reason)}` } : {},
          // A stock (fn ETF KO) is not on the SEC's lists of funds, and says so rather than that no bond figures are loaded.
          noBondFigures: facts?.status === "not-a-fund" || facts?.status === "etn" ? "not-a-fund" : null,
        });
      }
      return {
        sections: [
          factsSection,
          ...tax ? [taxEquivalentSection(tax)] : [],
          { title: "Fund filings", columns: SEC_COLUMNS, textColumns: fundFilingTextColumns(filingRows), rows: filingRows, ...(filings.length === 0 ? { empty: filingsEmpty } : {}) },
        ],
        complete: (!!facts?.covered && searchedAll || !!etn) && filingsResult.status === "fulfilled",
        errors: [
          ...(factsResult.status === "rejected" ? [fundFactsErrorText(factsResult.reason)] : []),
          ...(filingsResult.status === "rejected" ? [`Fund filings: ${errorMessage(filingsResult.reason)}`] : []),
        ],
        // A stale NAV says since when; a covered fund without one says why, as the server words it.
        notes: facts ? [fundFactsStaleNote(symbol, facts), facts.covered && !facts.nav ? facts.navReason : null].filter((note): note is string => !!note) : [],
        // The facts' publisher is the source, named the same way for every fund; without facts it is the SEC.
        freshness: {
          source: listNames(publishers) || "SEC EDGAR",
          ...(publishers.length ? { publisher: listNames(publishers) } : {}),
          status: "not-a-feed",
          basis: publishers.length ? "published fund data" : "filed data",
          ...(facts?.nav?.asOf ? { asOf: facts.nav.asOf } : etn ? { asOf: etn.filing.filedAt } : {}),
        },
        metadata: {
          symbol,
          fundFacts: facts,
          acceptanceNote: SEC_ACCEPTANCE_NOTE,
          returned: filings.length,
          forms: [...ETF_FILING_FORMS],
          searchedFilings: issuerFilings.length,
          issuers: secFilingIssuers(filings),
          ...tax ? { taxEquivalent: taxEquivalentJson(tax) } : {},
        },
      };
    },
  };
}

export const fundHeadless = createFundHeadless();
