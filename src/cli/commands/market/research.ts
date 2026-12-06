import { splitShareTerms } from "../../../market-data/split-terms";
import { demergerSuccessor, priceAdjustments, publishedEps, adjustedForText, adjustmentsAfter, publishedDividend, priceAdjustment, withPriceAdjustmentKinds } from "../../../market-data/price-adjustments";
import { logFailure } from "../../../utils/log-failure";
import type { CliCommandDef } from "../../../types/plugin";
import type { EarningsEvent } from "../../../types/data-provider";
import { companyDataNotes } from "../../../types/company-from";
import type { AnalystResearchData, Quote, DemergerAction, CorporateActionsData, HolderData } from "../../../types/financials";
import { MISSING_VALUE, formatNumber, formatCurrency, formatDistributionAmount, formatCompact } from "../../../utils/format";
import { withMarketData, withCliServices } from "../../context";
import { isoDate, takeOption, takeFlag, requireOneArg } from "../command-utils";
import { formatFractionPercentCell, formatCountCell } from "../../helpers";
import { renderStats, cliStyles } from "../../../utils/cli-output";
import { buildAnalystOverview, ratingReason, formatRatingReason, analystUpside, analystReferenceMetadata } from "../../../plugins/builtin/equities/research/analyst-model";
import { loadAnalystResearch, hasAnalystCoverage, noAnalystCoverageText } from "../../../plugins/builtin/equities/research/client";
import { apiClient } from "../../../api-client";
import { declaredDividends, declaredDividendCash } from "../../../utils/declared-dividends";
import { exportRowsTable, reportFooterLines } from "../../report-tables";
import { fail, NO_DATA_CODE } from "../../errors";
import { readerClockZone } from "../../../utils/utc-time";
import { localReportTiming } from "../../../utils/report-timing";
import { isFiniteNumber } from "../../../utils/guards";
import { rowsFreshness } from "../../freshness";
import { SEC_FILING_ROWS, SEC_FILINGS, REPORTED_DATA } from "../../../plugins/builtin/shared/report-freshness";
import { unconfirmedAdjustedEps, quarterLabel, displayEarningsEpsBasis, earningsActionForReport, earningsDetailParts, estimateEarningsEpsBasis, epsBasisName, isProvisionalActual, earningsDateStatus } from "../../../plugins/builtin/shared/earnings-report";
import { type ResolvedEarningsEvent, withResolvedEarnings, calendarEventOf, newYorkDay, listingDay, resolveListingEvents, resolveCalendarEvent } from "../../../plugins/builtin/shared/earnings-calendar";
import { type CliListing, type ListingIdentity, loadListingQuote, listingIdentity, loadForListing, listingHeading, listingTitle, requireCliListing, loadBareVenues, isMovedSymbolFailure, listingChoiceNotes, MAX_CHOICE_LOOKUPS, listingReadNotes } from "../../listing-arg";
import { earningsDateLabel, earningsCalendarFailure, undatedListingNote, earningsChoiceNote } from "../../earnings-calendar";
import { classifyInstrumentType } from "../../../tickers/instrument-kind";
import { isIndianEtfListing, fundCorporateActions, INCOMPLETE_DISTRIBUTIONS } from "../../../market-data/fund-actions";
import { nonUsSecListingVenue, noSecReportsNotice } from "../../../utils/sec";
import type { MarketContext } from "../../types";
import { windowRows } from "../../row-window";
import { sharedReportDate, holderValueBasis, nonUsHolderCaveat, holderShareBasisNote, holderShareBasisMarker, holderListFacts, holderListPeriod, moneyColumnHeader } from "../../../plugins/builtin/filings/holders/report-header";
import { holderValueCurrency, formatPercentHeld } from "../../../plugins/builtin/filings/holders/format";
import { holderReportRows, unvaluedHoldersNote, holderReportColumns, holderReportNotices, holderReportUnits, holderReportDates, holderStakesReported, holderPercentBasisNotes } from "../../../plugins/builtin/filings/holders/report-rows";
import { fetchBeneficialOwners } from "../../../plugins/builtin/filings/holders/beneficial-client";
import { noHoldersAnswer } from "../../../plugins/builtin/filings/holders/fund-holders";
import { centralBankEventsMessage } from "../../central-bank-events";
import { classSharesToday, classSharesAsOf } from "../../../plugins/builtin/filings/holders/client";
import { indexHolderTicker, HOLDER_ROWS_MAX, loadIndexedHolders, withIndexedHolders, indexedHolderUnits, indexedHoldersPartialNote } from "../../../plugins/builtin/filings/holders/index-holders";
import { loadParsedInsiderFilings, INSIDER_REPORT_FILINGS } from "../../../plugins/builtin/filings/insider/client";
import { loadHomeInsiderReportsNote, insiderEmptyNotice } from "../../../plugins/builtin/filings/insider/issuer";
import { buildInsiderSummary } from "../../../plugins/builtin/filings/insider/model";
import { type HolderForm, beneficialRouteForm, buildBeneficialReportRows, beneficialCoverageNotices, beneficialReportLegend, beneficialListComplete, beneficialListFacts, BENEFICIAL_REPORT_COLUMNS, beneficialListUnreadable, parseHolderForm, HOLDER_FORMS } from "../../../plugins/builtin/filings/holders/beneficial-report";
import { listingMetadata, normalizeSymbols, readSymbols } from "./shared";

/** The summary over the ratings: the upside from Last, and the price and time it is measured from, as `fn ANR` gives them. */
function analystSummary(data: AnalystResearchData, quote: Quote | null): string {
  const s = buildAnalystOverview(data, quote);
  const entries: Array<[string, string]> = [
    ["Average Target", s.averageFormatted],
    ["Upside", s.upsideFormatted],
    ["Upside vs", s.upside == null ? MISSING_VALUE : s.referenceFormatted],
    ["Low / Median / High", s.hasRange ? s.rangeFormatted : MISSING_VALUE],
    ["Rating", s.ratingFormatted],
    ["Analysts", s.analysts == null ? MISSING_VALUE : String(s.analysts)],
    ["Mix", s.mixFormatted],
  ];
  const populated = entries.filter(([, value]) => value !== MISSING_VALUE);
  return populated.length > 0 ? renderStats(populated) : "";
}

function analystRows(data: AnalystResearchData) {
  return data.ratings.map((rating) => ({
    date: rating.date,
    firm: rating.firm,
    action: rating.action ?? "",
    current: rating.current ?? "",
    prior: rating.prior ?? "",
    target: rating.currentPriceTarget ?? null,
    ...(ratingReason(rating) ? { reason: rating.reason } : {}),
  }));
}

/** The reason coverage of an action gave, under its row with the article. */
function analystRowNote(row: { reason?: AnalystResearchData["ratings"][number]["reason"] }): string | null {
  return formatRatingReason(row.reason);
}

/** Provider values carry binary floating-point noise such as 0.26940000000000003. */
function cleanDecimal(value: number | undefined): string {
  return value == null || !Number.isFinite(value) ? "" : String(Number(value.toFixed(6)));
}

/** "commercial vehicles business into TMCV:NSE (Tata Motors Limited), 1 share per share, listed 2025-11-12". */
function demergerDetail(event: DemergerAction): string {
  return [`${event.business ? `${event.business} business ` : ""}into ${demergerSuccessor(event)}`,
    event.ratio ? `${cleanDecimal(event.ratio)} share per share` : null,
    event.successor.listedOn ? `listed ${event.successor.listedOn}` : "not yet listed"].filter(Boolean).join(", ");
}

function corporateActionRows(data: CorporateActionsData) {
  const currency = /^[A-Z]{3}$/.test(data.currency ?? "") ? data.currency! : null;
  // EPS is in the reporting currency, which can differ from the listing's dividends (Tencent: CNY vs HKD).
  // An upcoming estimate carries no unit of its own; it shares the one every reported quarter states.
  const reportedCurrencies = new Set(data.earnings.map((event) => event.currency?.trim()).filter(Boolean));
  const earningsCurrency = reportedCurrencies.size === 1 ? [...reportedCurrencies][0] : undefined;
  // To the cent, as ERN and EE show it; a consensus average carries more digits.
  const eps = (value: number | undefined, unit: string | undefined) => (
    value == null || !Number.isFinite(value) ? MISSING_VALUE
      : !unit ? formatNumber(value, 2)
        : /^[A-Z]{3}$/.test(unit) ? formatCurrency(value, unit, 2) : `${formatNumber(value, 2)} ${unit}`
  );
  // CTVA's 6665:1000 of 2026-10-01 is the VYLR spin-off's price adjustment: the history's EPS and dividends before it
  // say they are adjusted for it, as any factor in no share terms says it adjusts them. A figure the company published
  // (a release's EPS, a dividend its own forms state) is as published, whatever its date.
  const adjustments = priceAdjustments(data.splits, data.demergers);
  const amount = (value: number) => (currency ? formatDistributionAmount(value, currency) : cleanDecimal(value));
  return [
    ...data.earnings.map((event) => {
      const unit = event.currency?.trim() || (unconfirmedAdjustedEps(event) ? undefined : earningsCurrency);
      const quarter = quarterLabel(event.fiscalPeriod);
      const basis = displayEarningsEpsBasis(event);
      const { difference, surprisePercent, surpriseNotMeaningful } = earningsActionForReport(event);
      // History rows are keyed by fiscal quarter end, upcoming ones by announcement date.
      const note = [event.dateType === "fiscal-period-end" ? "period end" : null, quarter === MISSING_VALUE ? null : quarter].filter(Boolean).join(", ");
      const adjustedFor = (event.epsActual == null && event.epsEstimate == null) || publishedEps(event) ? ""
        : adjustedForText(adjustmentsAfter(adjustments, event.date));
      return {
        type: "earnings",
        date: event.date,
        // The basis, beat, date status and analysts are the words EE uses for the same row.
        detail: [event.epsActual == null ? `est ${eps(event.epsEstimate, unit)}` : `eps ${eps(event.epsActual, unit)}`,
          ...earningsDetailParts(event)].join(", ") + (note ? ` (${note})` : "")
          + (adjustedFor ? `, EPS ${adjustedFor}` : ""),
        epsActual: event.epsActual,
        ...(event.streetEps ? { streetEps: event.streetEps, gaapEps: event.gaapEps } : {}),
        epsEstimate: event.epsEstimate,
        ...(difference == null ? {} : { difference }),
        ...(surprisePercent == null ? {} : { surprisePercent }),
        ...(surpriseNotMeaningful ? { surpriseNotMeaningful } : {}),
        epsBasis: event.epsActual == null ? undefined : epsBasisName(basis),
        epsEstimateBasis: estimateEarningsEpsBasis(event),
        ...(isProvisionalActual(event) ? { epsProvisional: true } : {}),
        epsAnalysts: event.epsAnalysts,
        dateStatus: earningsDateStatus(event.dateStatus) ?? undefined,
        fiscalPeriod: event.fiscalPeriod,
      };
    }),
    // As the history states it, labelled where a later price adjustment changed it; a published row stands as published.
    ...data.dividends.map((event) => {
      const adjustedFor = publishedDividend(event) ? "" : adjustedForText(adjustmentsAfter(adjustments, event.exDate));
      return { type: "dividend", date: event.exDate, detail: [amount(event.amount), adjustedFor].filter(Boolean).join(", ") };
    }),
    // Declared and unpaid, at its ex-date beside the paid rows, never one of them.
    ...declaredDividends(data).map((event) => {
      const cash = declaredDividendCash(event, currency);
      return {
        type: "dividend",
        date: event.exDate,
        detail: `declared ${event.special ? "special " : ""}${currency || event.cashEstimate ? cash.amount : cleanDecimal(event.amount)}${cash.estimate ? `, ${cash.estimate}` : ""}`
          + (event.payDate ? `, payable ${event.payDate}` : ""),
        ...(event.cashEstimate ? { cashEstimate: event.cashEstimate } : {}),
      };
    }),
    // In share terms where the factor states them (11-for-10, 1 new share for every 10 held), a split whatever its date.
    // One in no share terms on a demerger's ex-date is that spin-off's price adjustment, one row for both; any other in
    // no share terms is a factor, no more.
    ...data.splits.map((event) => {
      const adjustment = priceAdjustment(event, data.demergers ?? []);
      if (adjustment?.demerger) {
        return { type: "spin-off", date: event.date, detail: `${demergerDetail(adjustment.demerger)}; price adjustment ${adjustment.terms}` };
      }
      if (adjustment) return { type: "adjustment", date: event.date, detail: `factor ${adjustment.terms}, in no share terms` };
      return {
        type: "split",
        date: event.date,
        detail: splitShareTerms(event) ?? event.description ?? `${event.toFactor ?? ""}:${event.fromFactor ?? ""}`,
      };
    }),
    // A business demerged out of the listing: its price fell by that business's value on the day, no market move.
    ...(data.demergers ?? []).filter((event) => !adjustments.some((adjustment) => adjustment.demerger === event)).map((event) => ({
      type: "demerger",
      date: event.exDate,
      detail: demergerDetail(event),
    })),
  ].sort((left, right) => right.date.localeCompare(left.date));
}

/** Per-share earnings to the cent, as reported; consensus averages carry more digits. */
function formatEpsCell(value: unknown): string {
  return typeof value === "number" && Number.isFinite(value) ? value.toFixed(2) : "";
}

function earningsRows(events: ResolvedEarningsEvent[]) {
  return events.map((event) => ({
    symbol: event.symbol,
    name: event.name,
    date: isoDate(event.earningsDate).slice(0, 10),
    // Out, announced by the company, or projected from its past reports.
    status: earningsDateLabel(event.dateStatus),
    timing: event.timing,
    // The company's own time when it announced one ("at 21:00 SGT Sat 7 Nov"), else the session on the
    // reader's clock where that is not New York's: "after close, about 05:05 SGT Tue 10 Nov".
    localTiming: localReportTiming(isoDate(event.earningsDate).slice(0, 10),
      event.timing === "AMC" ? "amc" : event.timing === "BMO" ? "bmo" : null, readerClockZone(), event.releaseAt) ?? "",
    epsEstimate: event.epsEstimate,
    epsActual: event.epsActual,
    ...(event.difference == null ? {} : { difference: event.difference }),
    ...(event.surprise == null ? {} : { surprise: event.surprise }),
    ...(event.surpriseNotMeaningful ? { surpriseNotMeaningful: event.surpriseNotMeaningful } : {}),
    revenueEstimate: event.revenueEstimate,
    epsBasis: event.epsActual == null ? undefined : epsBasisName(displayEarningsEpsBasis(event)),
    epsEstimateBasis: estimateEarningsEpsBasis(event),
    ...(event.streetEps ? { streetEps: event.streetEps } : {}),
    ...(event.gaapEps != null ? { gaapEps: event.gaapEps } : {}),
    revenueActual: event.revenueActual,
  }));
}

type Form4Insiders = "available" | "none" | "foreign-private-issuer" | "no-sec-reports";

/** The company's own Form 4 filings as `fn INS` reads them: whether it has any, and its summary of them. */
interface Form4Report {
  status: Form4Insiders;
  /** `fn INS`'s line of the last 90 days' open-market buys and sales in the filings read; null when it has none. */
  summary: string | null;
  /** The Form 4 lines in the filings read, and how many filings that was. */
  lines: number;
  filings: number;
  /** The newest filing's date (YYYY-MM-DD), which dates the report. */
  newestFiled: string | null;
  /** "Canadian insider reports (SEDI) not covered." beside the reason a company from abroad has none. */
  home: string | null;
}

/**
 * The company's Form 4 filings, read as `fn INS` reads its first page (its
 * latest 20 of its own) and summed up as it sums them; null when they could
 * not be read. A listing abroad the SEC lists nothing for files no SEC
 * reports at all, and a company from abroad with none names its home
 * market's insider reports as not covered either.
 */
async function loadForm4Report(market: MarketContext, listing: CliListing): Promise<Form4Report | null> {
  const { symbol, exchange } = listing.request;
  try {
    const { parsed, foreignPrivateIssuer, noFilings } = await loadParsedInsiderFilings(market.dataProvider, symbol, {
      limit: INSIDER_REPORT_FILINGS,
      exchange,
    });
    if (parsed.length > 0) {
      const filed = parsed.map(({ filing }) => new Date(filing.filingDate).getTime()).filter(Number.isFinite);
      return {
        status: "available",
        summary: buildInsiderSummary(parsed, Date.now(), parsed),
        lines: parsed.filter(({ transaction }) => transaction != null).length,
        filings: new Set(parsed.map(({ filing }) => filing.accessionNumber)).size,
        newestFiled: filed.length > 0 ? new Date(Math.max(...filed)).toISOString().slice(0, 10) : null,
        home: null,
      };
    }
    const status: Form4Insiders = noFilings && nonUsSecListingVenue(symbol, exchange) ? "no-sec-reports"
      : foreignPrivateIssuer ? "foreign-private-issuer" : "none";
    const home = await loadHomeInsiderReportsNote(market.dataProvider, listing.key, exchange, foreignPrivateIssuer);
    return { status, summary: null, lines: 0, filings: 0, newestFiled: null, home };
  } catch (error) {
    logFailure("cli.commands-market", "Read insider filings failed")(error);
    return null;
  }
}

/**
 * The insider lines under `insider`'s holders. A company's insiders file
 * Form 4, which 13F holder lists rarely name, so the report leads with
 * `fn INS`'s summary of the Form 4 filings and points to the transactions;
 * a company with none says why, in the words `fn INS` uses. The insider share
 * of the company follows when the holder data reports it.
 */
function insiderSummary(
  data: HolderData,
  listing: Pick<CliListing, "key">,
  identity: ListingIdentity,
  form4: Form4Report | null,
): string {
  const held = data.summary?.insidersPercentHeld;
  const share = held == null || !Number.isFinite(held)
    ? ""
    : `Insiders hold ${formatFractionPercentCell(held)} of shares outstanding.`;
  // The listing as the command read it (CAR:ASX), not the source's spelling of it (CAR.AX), which fn does not take.
  const transactions = form4?.status === "available"
    ? [
      ...form4.summary ? [form4.summary] : [],
      `${form4.lines} Form 4 ${form4.lines === 1 ? "line" : "lines"} in the latest ${form4.filings} ${form4.filings === 1 ? "filing" : "filings"}${form4.newestFiled ? `, newest filed ${form4.newestFiled}` : ""}: gloom fn INS ${listing.key}`,
    ].join("\n")
    : form4?.status === "no-sec-reports" ? [noSecReportsNotice(identity), form4.home].filter(Boolean).join(" ")
    : form4 ? insiderEmptyNotice(form4.status === "foreign-private-issuer", form4.home) : "";
  return [transactions, share].filter(Boolean).join("\n");
}

/** `holders --form 13d|13g|all`: the 13D/13G beneficial owners, joined by name to the 13F holders. */
async function printBeneficialOwners(
  listing: CliListing,
  market: MarketContext,
  form: Exclude<HolderForm, "13f">,
  history: boolean,
  ctx: Parameters<CliCommandDef["execute"]>[1],
) {
  const { symbol, exchange } = listing.request;
  // A listing outside the US sends its company to the lookup, which needs its quote first.
  const quotePromise = loadListingQuote(market.dataProvider, listing);
  const abroad = nonUsSecListingVenue(symbol, exchange) ? listingIdentity(listing, await quotePromise) : null;
  const request = { form: beneficialRouteForm(form), history, listing: { exchange, name: abroad?.name ?? undefined } };
  const [payload, holders, quote, financials] = await Promise.all([
    loadForListing(listing, market, ctx, () => fetchBeneficialOwners(symbol, request), undefined,
      { command: `holders --form ${form}${history ? " --history" : ""}`, noun: "beneficial owners", quote: quotePromise }),
    market.dataProvider.getHolders?.(symbol, exchange).catch(logFailure("cli.commands-market", "Read company holders failed", null)) ?? null,
    quotePromise,
    // Today's share count, which the filed percents are set against.
    market.dataProvider.getTickerFinancials(symbol, exchange).catch(logFailure("cli.commands-market", "Read company financials for holders failed", null)),
  ]);
  const identity = listingIdentity(listing, quote);
  const sharesOutstanding = classSharesToday(financials);
  const rows = buildBeneficialReportRows(payload, { history, holders, sharesOutstanding });
  const notices = beneficialCoverageNotices(payload.coverage);
  const sharesOutstandingAsOf = classSharesAsOf(financials);
  const legend = beneficialReportLegend(rows, sharesOutstanding, sharesOutstandingAsOf);
  ctx.printResult({
    data: rows,
    ...(notices.length ? { warnings: notices } : {}),
    metadata: {
      ...listingMetadata(identity),
      name: identity.name ?? (payload.companyName || null),
      cik: payload.cik || null,
      form,
      history,
      asOf: payload.asOf,
      coverage: payload.coverage,
      complete: beneficialListComplete(payload),
      sharesOutstanding,
      ...(sharesOutstandingAsOf ? { sharesOutstandingAsOf } : {}),
    },
  }, {
    heading: `${listingHeading(identity)}${cliStyles.muted(beneficialListFacts(payload, form, rows.length, history).map((fact) => `  ·  ${fact}`).join(""))}`,
    // Text draws each column as the HDS report does; CSV and JSON keep the raw values.
    textColumns: BENEFICIAL_REPORT_COLUMNS.map((column) => ({ ...column, format: column.textFormat ?? column.format })),
    // A foreign line's owners read from its company's home line say whose.
    ...(legend || payload.companyFrom ? { footnote: [legend, ...companyDataNotes(payload.companyFrom)].filter(Boolean).join("\n") } : {}),
    columns: [
      ...BENEFICIAL_REPORT_COLUMNS.map(({ key, header, align }) => ({ key, header, ...(align ? { align } : {}) })),
      { key: "otherPersons", header: "Other persons" },
      { key: "status", header: "Status" },
      { key: "filerCik", header: "Filer CIK" },
      { key: "accessionNumber", header: "Accession" },
      { key: "filingUrl", header: "URL" },
    ],
    empty: beneficialListUnreadable(payload)
      ? `13D/13G filings for ${listingTitle(identity)} are listed but could not be read.`
      // The SEC knows no company for a listing abroad that files there under no name of its own.
      : abroad && !payload.cik ? noSecReportsNotice(identity)
      : `No 13D/13G filings in the last 4 years for ${listingTitle(identity)}.`,
  });
}

/** Holder rows `holders` and `13f` print without `--limit`, as fn HDS does. */
const HOLDERS_DEFAULT_ROWS = 25;

export async function runHolders(
  rawArgs: string[],
  ctx: Parameters<CliCommandDef["execute"]>[1],
  commandName: string,
  ownerTypes?: Set<string>,
) {
  const args = [...rawArgs];
  const exchangeOption = takeOption(args, "--exchange");
  const formOption = commandName === "holders" ? takeOption(args, "--form") : undefined;
  const history = commandName === "holders" && takeFlag(args, "--history");
  const raw = requireOneArg(args, `${commandName} <symbol>`, "symbol", ctx);
  const form = formOption == null ? "13f" : parseHolderForm(formOption);
  if (!form) ctx.fail(`Unknown form "${formOption}".`, `Use one of ${HOLDER_FORMS.join(", ")}.`);
  if (form === "13f" && history) ctx.fail("--history lists 13D/13G reports.", "Add --form 13d, 13g or all.");
  await withMarketData(ctx, async (market) => {
    const listing = await requireCliListing(raw, exchangeOption, market, ctx);
    if (form !== "13f") return printBeneficialOwners(listing, market, form, history, ctx);
    const insiderCommand = commandName === "insider" && ownerTypes != null;
    const institutional = !ownerTypes?.has("insider");
    const venues = loadBareVenues(listing, market);
    // A US line's institutions are every 13F filer, from the SEC holder index as fn 13F lists them,
    // as many as the limit asks (HDS's 25 by default); elsewhere, or when the index cannot be read, the source's few.
    const indexTicker = institutional ? indexHolderTicker(listing.request.symbol, listing.request.exchange) : null;
    // --tail counts back from the end of the rows loaded, so it loads at least as many as it asks for.
    const tail = ctx.cliOptions.tail;
    const indexLimit = Math.min(ctx.cliOptions.limit ?? Math.max(tail ?? 0, HOLDERS_DEFAULT_ROWS), HOLDER_ROWS_MAX);
    const quoted = loadListingQuote(market.dataProvider, listing);
    const [source, quote, form4, index] = await Promise.all([
      loadForListing(
        listing, market, ctx,
        () => market.dataProvider.getHolders(listing.request.symbol, listing.request.exchange),
        (found) => found.holders.length === 0,
        { command: commandName, noun: "holder data", quote: quoted },
      ).catch(async (error: unknown) => {
        // A symbol whose company moved names its new symbol, as every command does.
        if (isMovedSymbolFailure(error)) throw error;
        // A fund has no ownership breakdown, and a listing may have no holders on record: say so
        // (and what reads a fund) rather than the source's NO_DATA.
        const none = await noHoldersAnswer(listing.key, listing.request.exchange, error, await quoted, apiClient);
        if (none) fail(none.message, none.details.join("\n") || undefined, NO_DATA_CODE);
        throw error;
      }),
      quoted,
      insiderCommand ? loadForm4Report(market, listing) : null,
      indexTicker ? loadIndexedHolders(indexTicker, indexLimit).catch(logFailure("cli.commands-market", "Read the 13F holder index failed", null)) : null,
    ]);
    const indexed = !!index?.rows.length && indexHolderTicker(listing.request.symbol, listing.request.exchange, source) != null;
    const data = indexed
      ? withIndexedHolders(source, indexTicker!, { ...index!, rows: index!.rows.slice(0, indexLimit) }, indexedHolderUnits(source, quote?.price))
      : source;
    const identity = listingIdentity(listing, quote);
    const choice = await listingChoiceNotes(listing, market, quote, venues);
    // A London line's values can be dollars from the 13F filings; the listing's currency is not their unit.
    const valueCurrency = holderValueCurrency(data, "USD")!;
    // The rows, their units and their order are HDS's, so `holders --csv` and `fn HDS --csv` agree.
    const rows = holderReportRows(data, { ownerTypes });
    const shownRows = windowRows(rows, ctx.cliOptions).rows;
    const shown = shownRows.length;
    const total = institutional ? data.summary?.institutionsCount ?? null : null;
    const reportDate = sharedReportDate(rows);
    const valueBasis = rows.length > 0 ? holderValueBasis(reportDate, data.valueBasis, valueCurrency) : null;
    const positionsBasis = rows.length > 0 ? nonUsHolderCaveat(identity.exchange || data.exchange, data.currency) : null;
    const shareBasisNote = holderShareBasisNote(data, rows);
    const markedRows = rows.some((row) => holderShareBasisMarker(row));
    // The heading names the listing; its unit, date and how much of the list follows on the same line.
    // One "as of" only when every row shown is of that date; each row carries its own.
    // An insider list the 13F filings name nobody in is not "none reported": the Form 4 summary under it says what insiders did.
    const form4Only = insiderCommand && rows.length === 0;
    const facts = form4Only ? [] : holderListFacts({
      currency: valueCurrency,
      listingCurrency: data.currency,
      period: holderListPeriod(shownRows, data.asOf),
      shown,
      reported: rows.length,
      total,
      ranked: !positionsBasis,
    });
    const unvaluedNote = unvaluedHoldersNote(shownRows);
    const columns = holderReportColumns(shownRows, valueCurrency);
    // Dated as HDS dates it: by the list's as-of; an insider report of Form 4 filings alone as INS dates it, by the newest.
    const freshness = form4Only
      ? rowsFreshness(form4?.newestFiled ? [{ filingDate: form4.newestFiled }] : [], { ...SEC_FILING_ROWS, basis: "Form 4 filings" })
      : rowsFreshness(shownRows, { ...SEC_FILINGS, basis: "13F filings" }, { asOf: data.asOf ?? null });
    // Named as fn HDS takes it, so the closing notes point to the same listing.
    const requested = exchangeOption && !raw.includes(":") ? `${raw}:${exchangeOption.toUpperCase()}` : raw;
    const { notices } = holderReportNotices({ data, requested, shown: shownRows, reported: rows.length, total, indexed });
    // The index's smallest filers are pages past what was loaded: --tail is the end of the loaded rows, not of every filer.
    const tailNote = indexed && tail != null && total != null && rows.length < total
      ? `--tail ${tail} is the last ${shown} of the largest ${rows.length} loaded, not the smallest of all ${total.toLocaleString("en-US")} holders.`
      : null;
    const partialNote = indexed ? indexedHoldersPartialNote(index, indexLimit) : null;
    const warnings = [...choice, ...(partialNote ? [partialNote] : []), ...(tailNote ? [tailNote] : [])];
    ctx.printResult({
      data: rows,
      ...(freshness ? { freshness } : {}),
      metadata: {
        ...listingMetadata(identity),
        summary: data.summary ?? null,
        currency: data.currency ?? null,
        valueCurrency,
        units: holderReportUnits(valueCurrency),
        asOf: data.asOf ?? null,
        // Each holder's latest period; several when the list mixes quarters.
        reportDates: holderReportDates(shownRows),
        shown,
        reported: rows.length,
        total,
        truncated: shown < (total ?? rows.length),
        valueBasis,
        positionsBasis,
        ...(insiderCommand ? {
          form4Insiders: form4?.status ?? null,
          // INS's summary of the latest Form 4 filings, as `fn INS` gives it in its metadata.
          form4: form4 ? { summary: form4.summary, lines: form4.lines, filings: form4.filings, newestFiled: form4.newestFiled, notCovered: form4.home } : null,
        } : {}),
      },
      ...(warnings.length > 0 ? { warnings } : {}),
    }, {
      heading: `${listingHeading(identity)}${cliStyles.muted(facts.map((fact) => `  ·  ${fact}`).join(""))}`,
      columns,
      textColumns: [
        { key: "ownerType", header: "Type" },
        { key: "name", header: "Holder" },
        { key: "reportDate", header: "Date" },
        { key: "shares", header: "Shares", align: "right", format: formatCountCell },
        // Marks the rows of a home line held as receipts; absent when no row is.
        ...(markedRows ? [{ key: "shareBasis", header: "Basis", value: (row: Record<string, unknown>) => holderShareBasisMarker(row) }] : []),
        {
          key: "value",
          header: moneyColumnHeader("Value", valueCurrency),
          align: "right",
          value: (row) => row.value == null ? "" : formatCompact(Number(row.value)),
        },
        // No stake on any row: the column is left out and the notes say why.
        ...(holderStakesReported(shownRows) ? [{
          key: "percentHeld",
          header: "% Held",
          align: "right" as const,
          format: (value: unknown) => isFiniteNumber(value) ? formatPercentHeld(value) : "",
        }] : []),
      ],
      // CSV and NDJSON are the HDS report's table and closing lines.
      tables: {
        tables: [exportRowsTable("Holders", columns, shownRows)],
        footer: reportFooterLines({ freshness, notes: notices }),
      },
      exportIdentity: { symbolOrSeries: listing.key },
      summary: () => [
        [valueBasis ? `Value = ${valueBasis}.` : "", positionsBasis ?? "", shareBasisNote ?? "", unvaluedNote ?? ""].filter(Boolean).join(" "),
        ...holderPercentBasisNotes(shownRows),
        insiderCommand ? insiderSummary(data, listing, identity, form4) : "",
      ].filter(Boolean).join("\n"),
      empty: `No holders reported for ${listingTitle(identity)}.`,
      // Holders read from the company's home line say whose; the SEC index's are the listing's own.
      ...(!indexed && data.companyFrom ? { footnote: companyDataNotes(data.companyFrom).join("\n") } : {}),
    });
  });
}

export async function runAnalyst(rawArgs: string[], ctx: Parameters<CliCommandDef["execute"]>[1]) {
  const args = [...rawArgs];
  const exchangeOption = takeOption(args, "--exchange");
  const raw = requireOneArg(args, "analyst <symbol>", "symbol", ctx);
  await withMarketData(ctx, async (market) => {
    const listing = await requireCliListing(raw, exchangeOption, market, ctx);
    const venues = loadBareVenues(listing, market);
    const quoted = loadListingQuote(market.dataProvider, listing);
    const [data, quote] = await Promise.all([
      loadForListing(
        // A listing no analyst covers loads as research with nothing in it, said below rather than failed.
        listing, market, ctx, () => loadAnalystResearch(market.dataProvider, listing.request.symbol, listing.request.exchange),
        undefined, { command: "analyst", noun: "analyst research", quote: quoted },
      ),
      quoted,
    ]);
    const identity = listingIdentity(listing, quote);
    const choice = await listingChoiceNotes(listing, market, quote, venues);
    const { upside, reference } = analystUpside(data, quote);
    ctx.printResult({
      data,
      metadata: {
        ...listingMetadata(identity),
        recommendationRating: data.recommendationRating,
        priceTarget: data.priceTarget,
        recommendations: data.recommendations,
        upside: upside ?? null,
        upsideReference: analystReferenceMetadata(reference),
      },
      freshness: rowsFreshness(analystRows(data), {
        ...REPORTED_DATA, basis: "analyst ratings", observedKey: "date", oldest: null,
        // When Gloom Cloud read the targets and the mix, which carry no date of their own.
        ...(data.fetchedAt ? { retrievedAt: data.fetchedAt } : {}),
      }, { stale: data.stale === true }),
      ...(choice.length > 0 ? { warnings: choice } : {}),
    }, {
      heading: listingHeading(identity),
      rows: analystRows,
      summary: (research) => hasAnalystCoverage(research) ? analystSummary(research, quote) : "",
      empty: noAnalystCoverageText(identity.symbol),
      rowNote: analystRowNote,
      columns: [
        { key: "date", header: "Date" },
        { key: "firm", header: "Firm" },
        { key: "action", header: "Action" },
        { key: "current", header: "Current" },
        { key: "target", header: "Target", align: "right" },
      ],
    });
  });
}

const EARNINGS_GAP_MIN_DAYS = 400;
const EARNINGS_LATE_START_DAYS = 730;
const MS_PER_DAY = 86_400_000;

/**
 * Surfaces multi-year gaps in reported earnings history (e.g. an 8-year hole)
 * and cases where earnings coverage begins much later than dividend history.
 */
function eventsCoverageNotes(data: CorporateActionsData): string[] {
  const notes: string[] = [];
  const reportedEarnings = data.earnings
    .filter((event) => event.dateStatus !== "projected" && event.dateStatus !== "confirmed")
    .map((event) => event.date.slice(0, 10))
    .filter((date) => /^\d{4}-\d{2}-\d{2}$/.test(date))
    .sort();
  const uniqueEarnings = [...new Set(reportedEarnings)];
  for (let i = 1; i < uniqueEarnings.length; i += 1) {
    const prev = uniqueEarnings[i - 1]!;
    const curr = uniqueEarnings[i]!;
    const gapDays = (Date.parse(`${curr}T00:00:00Z`) - Date.parse(`${prev}T00:00:00Z`)) / MS_PER_DAY;
    if (gapDays > EARNINGS_GAP_MIN_DAYS) {
      const years = (gapDays / 365.25).toFixed(1);
      notes.push(`Earnings history gap: no earnings records between ${prev} and ${curr} (${years} years).`);
    }
  }
  const allEarnings = data.earnings
    .map((event) => event.date.slice(0, 10))
    .filter((date) => /^\d{4}-\d{2}-\d{2}$/.test(date))
    .sort();
  const dividendDates = data.dividends
    .map((event) => event.exDate.slice(0, 10))
    .filter((date) => /^\d{4}-\d{2}-\d{2}$/.test(date))
    .sort();
  if (allEarnings.length > 0 && dividendDates.length > 0) {
    const firstEarnings = allEarnings[0]!;
    const firstDividend = dividendDates[0]!;
    const lagDays = (Date.parse(`${firstEarnings}T00:00:00Z`) - Date.parse(`${firstDividend}T00:00:00Z`)) / MS_PER_DAY;
    if (lagDays > EARNINGS_LATE_START_DAYS) {
      notes.push(`Earnings history starts ${firstEarnings} (dividend history goes back to ${firstDividend}).`);
    }
  }
  return notes;
}

export async function runEvents(rawArgs: string[], ctx: Parameters<CliCommandDef["execute"]>[1]) {
  const args = [...rawArgs];
  const exchangeOption = takeOption(args, "--exchange");
  // A central bank's name means the bank, not a listing that shares it; a venue still reaches the listing.
  const bank = exchangeOption ? null : centralBankEventsMessage(args.join(" "));
  if (bank) ctx.fail(bank);
  const raw = requireOneArg(args, "events <symbol>", "symbol", ctx);
  await withMarketData(ctx, async (market) => {
    const listing = await requireCliListing(raw, exchangeOption, market, ctx);
    const venues = loadBareVenues(listing, market);
    // The earnings rows are resolved against the calendar `earnings` reads, so the next report is the same in both.
    const calendar = market.dataProvider.getEarningsCalendar?.([listing.key])
      .catch(logFailure("cli.commands-market", "Read the earnings calendar for events failed", [] as EarningsEvent[]));
    const quoted = loadListingQuote(market.dataProvider, listing);
    const [recorded, quote, events] = await Promise.all([
      loadForListing(
        listing, market, ctx, () => market.dataProvider.getCorporateActions(listing.request.symbol, listing.request.exchange),
        undefined, { command: "events", noun: "corporate events", quote: quoted },
      ),
      quoted,
      calendar,
    ]);
    const indianEtf = isIndianEtfListing(recorded.exchange || listing.request.exchange, recorded.name ?? quote?.name);
    const fund = indianEtf || classifyInstrumentType(quote?.instrumentType) === "fund";
    const data = fund ? fundCorporateActions(recorded, { uncertainEmptyPayouts: indianEtf })
      : withResolvedEarnings(recorded, calendarEventOf(events, listing.key), newYorkDay());
    const identity = listingIdentity(listing, quote);
    const choice = await listingChoiceNotes(listing, market, quote, venues);
    const coverageNotes = fund ? [] : eventsCoverageNotes(data);
    ctx.printResult({
      data: withPriceAdjustmentKinds({ ...data, earnings: data.earnings.map(earningsActionForReport) }),
      metadata: listingMetadata(identity),
      // Dated by when it was read, as EE and fn EVT date the same events: a row's
      // date is when the event happens, and the newest past one is no as-of.
      freshness: rowsFreshness([], { ...REPORTED_DATA, basis: "corporate actions", oldest: null }),
      warnings: [...choice, ...coverageNotes, ...(data.coverage?.dividends === "unavailable" ? [INCOMPLETE_DISTRIBUTIONS] : [])],
    }, {
      heading: listingHeading(identity),
      rows: () => corporateActionRows(data),
      columns: [
        { key: "date", header: "Date" },
        { key: "type", header: "Type" },
        { key: "detail", header: "Detail" },
      ],
      ...(coverageNotes.length > 0 ? { footnote: coverageNotes.join("\n") } : {}),
    });
  });
}

export async function runEarnings(rawArgs: string[], ctx: Parameters<CliCommandDef["execute"]>[1]) {
  const args = [...rawArgs];
  const exchangeOption = takeOption(args, "--exchange");
  const entries = normalizeSymbols(args);
  if (entries.length === 0) ctx.fail("Usage: gloom earnings <symbol...>");
  await withCliServices(ctx, async (services) => {
    const symbols = await readSymbols(entries, services.dataProvider);
    const listings = await Promise.all(symbols.map((symbol) => requireCliListing(
      symbol, exchangeOption, services, ctx, { ownExchangeWins: symbols.length > 1, companyWord: symbols.length <= MAX_CHOICE_LOOKUPS, listingAbroad: symbols.length <= MAX_CHOICE_LOOKUPS },
    )));
    const keys = listings.map((listing) => listing.key);
    // Each bare symbol's venues cost a search, so a long list (a portfolio check, not a lookup) names none.
    const venues = new Map(listings.length > MAX_CHOICE_LOOKUPS ? []
      : listings.map((listing) => [listing, loadBareVenues(listing, services)] as const));
    let calendar: EarningsEvent[];
    try {
      calendar = await loadForListing(
        listings, services, ctx,
        () => services.dataProvider.getEarningsCalendar(keys),
        (found) => found.length === 0,
      );
    } catch (error) {
      const failure = earningsCalendarFailure(error, keys);
      if (failure) ctx.fail(failure);
      throw error;
    }
    // Each date is resolved as events, EE, ERN and OSA resolve it: one that has come is read against the
    // company's quarters on record, for its actual and the next report on record (shared/earnings-calendar).
    // A date is read on its listing's own day: SIE:XETRA's 12 Nov report has passed on Berlin's Friday.
    const now = Date.now();
    const today = newYorkDay(now);
    const dayOf = (listing: CliListing) => listingDay(listing.request.exchange || listing.exchange, now);
    const resolved = await resolveListingEvents(services.dataProvider, listings.map((listing) => ({
      key: listing.key, symbol: listing.request.symbol, exchange: listing.request.exchange, today: dayOf(listing),
    })), calendar, today, { includeReportedFiling: true });
    const events: ResolvedEarningsEvent[] = calendar
      .map((event) => {
        const listing = listings.find((entry) => entry.key.toUpperCase() === event.symbol.toUpperCase());
        return resolved.get(event.symbol.toUpperCase()) ?? resolveCalendarEvent(event, null, listing ? dayOf(listing) : today);
      })
      .sort((left, right) => left.earningsDate.getTime() - right.earningsDate.getTime());
    const eventOf = (listing: CliListing) => events.find((event) => event.symbol.toUpperCase() === listing.key.toUpperCase());
    // A listing the calendar has no date for is named, with when it last reported and where its headlines are: a
    // list never drops a symbol unsaid. Each costs reads, so a long list names the rest without them.
    const undatedListings = listings.filter((listing) => !eventOf(listing));
    const [undatedNotes, choiceNotes] = await Promise.all([
      Promise.all(undatedListings.map((listing, index) => undatedListingNote(listing, services, { now, lookup: index < MAX_CHOICE_LOOKUPS }))),
      Promise.all(listings.map(async (listing) => {
        const listed = venues.get(listing);
        return listed ? earningsChoiceNote(listing, eventOf(listing), await listed) : null;
      })),
    ]);
    const noCalendar = undatedNotes.join("\n");
    // Text prints the listings without a calendar under the table; other formats carry them as warnings.
    const warnings = [
      ...listings.flatMap(listingReadNotes),
      ...choiceNotes.filter((note): note is string => !!note),
      ...ctx.cliOptions.format === "text" ? [] : undatedNotes,
    ];
    ctx.printResult({
      data: events,
      // Dated by when it was read: a row's date is when the report is, not how old the calendar is.
      freshness: rowsFreshness([], { status: "not-a-feed", basis: "calendar", oldest: null }),
      ...(warnings.length > 0 ? { warnings } : {}),
    }, {
      rows: earningsRows,
      columns: [
        { key: "date", header: "Date" },
        { key: "status", header: "Status" },
        { key: "symbol", header: "Symbol" },
        { key: "name", header: "Name" },
        { key: "timing", header: "Timing", format: (value: unknown, row: Record<string, unknown>) => String(row.localTiming || (value ?? "")) },
        { key: "epsEstimate", header: "EPS Est", align: "right", format: formatEpsCell },
        { key: "epsEstimateBasis", header: "Est basis" },
        { key: "epsActual", header: "EPS", align: "right", format: formatEpsCell },
        { key: "epsBasis", header: "Act basis" },
      ],
      ...(noCalendar ? { empty: noCalendar, footnote: noCalendar } : {}),
    });
  });
}
