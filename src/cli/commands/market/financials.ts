import { isEstimatedPerShare, withEstimateMark, ESTIMATED_PER_SHARE_NOTE } from "../../../utils/estimated-per-share";
import type { CliCommandDef } from "../../../types/plugin";
import type { TickerFinancials } from "../../../types/financials";
import { getQuoteSessionFields } from "../../../market-data/market/status";
import { formatCompact } from "../../../utils/format";
import { getLanguage } from "../../../i18n";
import { withMarketData } from "../../context";
import { takeOption, takeFlagOption, typedCompanyName, requireOneArg } from "../command-utils";
import { stalePeriodNote, filledPeriodsNote, financialStatementBasisNote, statementHistoryNotes } from "../../../utils/financial-statements";
import { hasEarlierGfRevenue } from "../../../time-series/fundamentals/history-link";
import { formatPerShareNumber } from "../../../utils/reported-money";
import { atReportTtmRate, loadDividendDistributions, loadReportFundFacts, writesCurrencyCodes, exportedDividendFundamentals, renderFundamentalsReport, fundamentalsReportTables } from "../ticker";
import { enterpriseValueCurrency, listingEnterpriseView } from "../ticker/fundamentals";
import { createBaseConverter } from "../../base-converter";
import { baseConversionLabel } from "../../base-conversion-label";
import { heldCurrencyUnit } from "../../../utils/currency-units";
import { reportedEnterpriseValue } from "../../../utils/fundamentals";
import { loadStatementFilings } from "../../statement-filings";
import { loadBankFigures } from "../../bank-section";
import { latestFinancialPeriod } from "../../../utils/latest-financial-period";
import { commandWord } from "../../../utils/shell-word";
import { apiClient } from "../../../api-client";
import type { CliResultColumn } from "../../result";
import { type CliReportTables, selectReportTables, exportRowsTable, reportFooterLines } from "../../report-tables";
import { exportedFundamentals } from "../../../utils/price-earnings";
import { withFinancialEnterpriseValue } from "../../../utils/fundamentals";
import { valuationFreshness, fundamentalsFreshness, rowsFreshness } from "../../freshness";
import { withBalanceSheetRate } from "../../../market-data/quotes/balance-sheet-rate";
import { regularSessionMarketCapitalization } from "../../../market-data/quotes/regular-session-valuation";
import { atLivePriceEarnings } from "../../../market-data/quotes/live-valuation";
import { REPORTED_DATA } from "../../../plugins/builtin/shared/report-freshness";
import { requireCliListing, loadBareVenues, loadForListing, listingIdentity, listingChoiceNotes, listingHeading } from "../../listing-arg";
import { type TaxRates, parseTaxRates, loadTreasuryTenors, analyzeTaxEquivalent, noBondFigures, distributionBasis, taxEquivalentJson } from "../../../market-data/tax-equivalent";
import { resolveTickerInstrumentKind } from "../../../tickers/instrument-kind";
import { comparedSymbols, listingMetadata } from "./shared";
import { errorMessage } from "../../../utils/errors";

type FinancialsCliData = TickerFinancials & {
  symbol: string;
  exchange: string;
  providerId: string | null;
};

function financialStatementRows(financials: FinancialsCliData) {
  return financials.annualStatements.map((statement) => ({
    date: statement.date,
    revenue: statement.totalRevenue ?? statement.operatingRevenue ?? null,
    grossProfit: statement.grossProfit ?? null,
    operatingIncome: statement.operatingIncome ?? null,
    netIncome: statement.netIncome ?? statement.netIncomeCommonStockholders ?? null,
    eps: statement.eps ?? statement.basicEps ?? null,
    // An EPS estimated where none was reported (utils/estimated-per-share), marked ≈ in the text.
    epsEstimated: isEstimatedPerShare(statement, statement.eps != null ? "eps" : "basicEps"),
    currency: statement.currency?.trim() || financials.financialCurrency?.trim() || "",
  }))
    // A provider row holding only balance-sheet remnants has nothing for these columns.
    .filter((row) => [row.revenue, row.grossProfit, row.operatingIncome, row.netIncome, row.eps].some((value) => value != null))
    .slice(0, 8);
}

/** What people type for quarterly figures, which `financials` (fiscal years) does not take. */
const QUARTERLY_OPTIONS = new Set(["--quarterly", "--quarter", "--quarters", "--qtr", "--period", "--periods", "--frequency", "--freq", "--interval"]);

/** Options before the symbol whose next word is their value: `financials`'s own, and the quarterly ones that take one. */
const FINANCIALS_VALUE_OPTIONS = new Set(["--exchange", "--section", "--period", "--periods", "--frequency", "--freq", "--interval"]);

/** The symbol `financials` was given, wherever it sits: `--quarterly WFC` is WFC, `--period quarterly WFC` too. */
function financialsSymbolArg(args: readonly string[]): string | undefined {
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (!arg.startsWith("-")) return arg;
    if (!arg.includes("=") && FINANCIALS_VALUE_OPTIONS.has(arg)) index += 1;
  }
  return undefined;
}

/** `financials --quarterly` points at the functions that show quarters: GF a metric over time, FA the statements. */
export function financialsOptionHint(flag: string, args: readonly string[]): string | null {
  if (!QUARTERLY_OPTIONS.has(flag)) return null;
  const symbol = financialsSymbolArg(args) ?? "<symbol>";
  return `financials lists fiscal years. For quarters: gloom fn GF ${symbol} --period quarterly --periods 40 (one metric at a time), `
    + `or gloom fn FA ${symbol} --period quarterly (the statements).`;
}

/**
 * What `financials` says when it has no fiscal year to list, in place of a
 * bare "No results.": a listing with quarters but no full year reported
 * (O8A:FWB2) names its latest quarter and the command that lists them, as
 * `financials --quarterly` points to it; one whose years carry only balance
 * sheet figures points at those; one with nothing says so.
 */
function noFiscalYearsNote(key: string, financials: Pick<TickerFinancials, "annualStatements" | "quarterlyStatements">): string {
  const symbol = commandWord(key);
  if (financials.annualStatements.length > 0) {
    return `No fiscal-year revenue, income or EPS on record for ${key}. Its balance sheets: gloom fn FA ${symbol} --statement balance`;
  }
  const quarter = latestFinancialPeriod(financials.quarterlyStatements, (row) => row.date)?.date;
  if (!quarter) return `No fiscal-year or quarterly statements on record for ${key}.`;
  return `No fiscal-year statements on record for ${key}; its quarterly statements run to ${quarter}: gloom fn FA ${symbol} --period quarterly`;
}

type FinancialsView = "statements" | "fundamentals" | "valuation";

const STATEMENT_COLUMNS: CliResultColumn<ReturnType<typeof financialStatementRows>[number]>[] = [
  { key: "date", header: "Date" },
  { key: "revenue", header: "Revenue", align: "right", format: (value) => value == null ? "" : formatCompact(Number(value), { locale: getLanguage() }) },
  { key: "grossProfit", header: "Gross", align: "right", format: (value) => value == null ? "" : formatCompact(Number(value), { locale: getLanguage() }) },
  { key: "operatingIncome", header: "Op Inc", align: "right", format: (value) => value == null ? "" : formatCompact(Number(value), { locale: getLanguage() }) },
  { key: "netIncome", header: "Net Inc", align: "right", format: (value) => value == null ? "" : formatCompact(Number(value), { locale: getLanguage() }) },
  { key: "eps", header: "EPS", align: "right", format: (value, row) => value == null ? "" : withEstimateMark(formatPerShareNumber(Number(value)), row.epsEstimated) },
  { key: "currency", header: "Cur" },
];

export async function runFinancials(rawArgs: string[], ctx: Parameters<CliCommandDef["execute"]>[1], view: FinancialsView) {
  const args = [...rawArgs];
  const exchangeOption = takeOption(args, "--exchange");
  const { given: sectionFlag, value: section } = takeFlagOption(args, "--section");
  const commandName = view === "statements" ? "financials" : view;
  // `fundamentals --tax-rate 40.8 [--state-rate 9.3 --state CA]`: a muni fund's tax-equivalent yield and muni/Treasury ratio.
  let rates: TaxRates | null = null;
  if (view === "fundamentals") {
    const taken = (flag: string) => {
      const { given, value } = takeFlagOption(args, flag);
      if (given && !value?.trim()) ctx.fail(`${flag} needs a value, such as --tax-rate 40.8 --state-rate 9.3 --state CA.`);
      return value;
    };
    try {
      rates = parseTaxRates({ taxRate: taken("--tax-rate"), stateRate: taken("--state-rate"), state: taken("--state") });
    } catch (error) {
      ctx.fail(errorMessage(error));
    }
  }
  const tabular = ctx.cliOptions.format === "csv" || ctx.cliOptions.format === "ndjson";
  if (sectionFlag && !tabular) ctx.fail("--section picks one table of --csv or --ndjson output.");
  if (sectionFlag && !section?.trim()) ctx.fail("--section needs a section title or number.");
  // Several symbols are a comparison, which RV draws side by side.
  const compared = view === "valuation" && !typedCompanyName(args) ? comparedSymbols(args) : null;
  if (compared) {
    ctx.fail(`valuation takes one symbol; got ${compared.join(" ")}.`,
      `To compare their valuations side by side: gloom fn RV ${compared.join(",")}\nUsage: gloom valuation <symbol>`);
  }
  const raw = requireOneArg(args, `${commandName} <symbol>`, "symbol", ctx);
  const selectTables = (tables: CliReportTables) => {
    try {
      return selectReportTables(tables, section);
    } catch (error) {
      return ctx.fail(errorMessage(error));
    }
  };
  await withMarketData(ctx, async (market) => {
    const listing = await requireCliListing(raw, exchangeOption, market, ctx);
    const venues = loadBareVenues(listing, market);
    // The statements carry the listing's quote: what says whether the line can have moved, with no read of its own.
    const read = market.dataProvider.getTickerFinancials(
      listing.request.symbol, listing.request.exchange, {
        cacheMode: ctx.cliOptions.refresh ? "refresh" : "default",
        ...(view === "valuation" ? { datesChangeBasis: true } : {}),
      },
    );
    const loaded = await loadForListing(listing, market, ctx, () => read, undefined,
      { command: commandName, noun: commandName === "valuation" ? "valuation data" : commandName, quote: read.then((found) => found.quote ?? null, () => {
        // Intentional ignore: this is the same read loadForListing awaits as the command's load, which reports its failure.
        return null;
      }) });
    // A converted TTM block at the rate `fx` reports, as `ticker` shows it; only the US dollar legs are read.
    // A withdrawn EV's bridge converts a balance sheet in another currency at our close on its date (withBalanceSheetRate).
    const financials = view === "statements" ? loaded
      : await withBalanceSheetRate(await atReportTtmRate(loaded, createBaseConverter(market.dataProvider, "USD")), market.fxHistory ?? apiClient);
    // A trailing yield is measured from the cash history as DVD measures it, a forward yield dated ahead names the
    // distribution it annualizes if confirmed, and one whose dividend stopped says so; read beside the listing notes.
    const distributions = view === "statements" ? null : loadDividendDistributions(
      market.dataProvider, listing.request, financials);
    // A fund's facts: its bond figures beside its distribution yield, and whether fn ETF has any to point to.
    const fundVenue = financials.quote?.tradingExchangeName || listing.request.exchange || financials.quote?.listingExchangeName || financials.quote?.exchangeName;
    const fundFacts = view === "statements" ? null : loadReportFundFacts(listing.request.symbol, fundVenue, financials, listing.saved);
    const treasury = rates ? loadTreasuryTenors() : null;
    const identity = listingIdentity(listing, financials.quote);
    const choice = await listingChoiceNotes(listing, market, financials.quote, venues);
    const data: FinancialsCliData = {
      symbol: listing.key,
      exchange: identity.exchange,
      providerId: financials.quote?.providerId ?? null,
      ...financials,
    };
    if (view !== "statements") {
      // A valuation is measured at the quote's regular session price, so the quote dates it.
      const freshness = view === "valuation" ? valuationFreshness(financials) : fundamentalsFreshness(financials);
      // Market cap, the multiples and the yield at the regular session price, as the text gives them; the quote stays as sent.
      const priced = atLivePriceEarnings(financials);
      // One market cap per view: the share count times the price where the provider's sits more than 2% from it.
      const capitalization = regularSessionMarketCapitalization(financials);
      // The filings behind the latest statements, and for a bank its deposits, uninsured share and CRE.
      const [statementFilings, bank] = view === "fundamentals"
        ? await Promise.all([
          loadStatementFilings(market.statementSources, listing.request, {
            quarter: latestFinancialPeriod(financials.quarterlyStatements, (row) => row.date),
            annual: latestFinancialPeriod(financials.annualStatements, (row) => row.date),
          }),
          loadBankFigures(market.statementSources, listing.request, financials),
        ])
        : [null, { bank: null, note: null }];
      const facts = await fundFacts;
      const bond = facts?.bond ?? null;
      // On the SEC yield when the sponsor publishes one, else the distribution yield the line above shows.
      const taxEquivalent = rates ? analyzeTaxEquivalent({
        symbol: identity.symbol || listing.key, bond, rates, treasury: await treasury,
        // A stock, or a fund listed abroad, says why it has no bond figures rather than that none are loaded,
        // once its quote says what it is.
        noBondFigures: financials.quote ? noBondFigures(resolveTickerInstrumentKind(listing.saved, financials), fundVenue) : null,
        distribution: distributionBasis(priced.fundamentals?.dividendYield, priced.fundamentals?.dividendYieldBasis === "trailing" ? "trailing" : "forward"),
      }) : null;
      // When baseCurrency differs from the listing's currency (e.g. baseCurrency=CHF on USD MLYS), show base equivalents on Market Cap and EV.
      let baseCurrencyDisplay: { marketCap?: string; enterpriseValue?: string; fxNotes?: string[] } | undefined;
      const baseCurrency = market.config?.baseCurrency?.trim().toUpperCase();
      if (baseCurrency) {
        const toUserBase = createBaseConverter(market.dataProvider, baseCurrency);
        const convertMoney = async (value: number | null | undefined, currency: string | undefined): Promise<string | undefined> => {
          if (value == null || !Number.isFinite(value) || !currency) return undefined;
          const unit = heldCurrencyUnit(currency);
          if (!unit.currency || (unit.currency === baseCurrency && unit.divisor === 1)) return undefined;
          const major = value / unit.divisor;
          const converted = unit.currency === baseCurrency ? major : await toUserBase(major, unit.currency);
          return Number.isFinite(converted) ? `${formatCompact(converted, { locale: getLanguage() })} ${baseCurrency}` : undefined;
        };
        const listingEv = listingEnterpriseView(financials);
        const evCurrency = listingEv.currency ?? enterpriseValueCurrency(priced.quote, priced.fundamentals);
        const evValue = listingEv.value ?? reportedEnterpriseValue(priced.fundamentals, evCurrency);
        const [marketCapBase, enterpriseValueBase] = await Promise.all([
          convertMoney(capitalization?.value, capitalization?.currency),
          convertMoney(evValue, evCurrency),
        ]);
        const fxMarks = toUserBase.conversions().filter((entry) => entry.currency !== entry.baseCurrency);
        if (marketCapBase || enterpriseValueBase) {
          baseCurrencyDisplay = {
            ...(marketCapBase ? { marketCap: marketCapBase } : {}),
            ...(enterpriseValueBase ? { enterpriseValue: enterpriseValueBase } : {}),
            ...(fxMarks.length ? { fxNotes: [`FX: ${fxMarks.map((mark) => baseConversionLabel(mark)).join("; ")}`] } : {}),
          };
        }
      }
      const report = { ...data, distributions: await distributions, statementFilings, bank: bank.bank, bankNote: bank.note, bondFund: bond, fundFacts: facts, taxEquivalent,
        // A base currency other than USD reads every amount with its code, as `ticker` does.
        currencyCodes: writesCurrencyCodes(market.config),
        ...(baseCurrencyDisplay ? { baseCurrencyDisplay } : {}) };
      ctx.printResult({
        // JSON reads a multiple over a loss as null with its reason, never as a number.
        data: {
          ...data,
          ...view === "valuation" ? {
            ...getQuoteSessionFields(financials.quote),
            marketCap: capitalization?.value ?? null,
            marketCapCurrency: capitalization?.currency ?? null,
          } : {},
          // A bank's EV and EV/revenue are null with why: n/m for banks.
          fundamentals: priced.fundamentals && exportedDividendFundamentals(
            exportedFundamentals(withFinancialEnterpriseValue(priced.fundamentals, priced.profile))!, report.distributions),
          // A bond fund's sponsor figures; fundamentals.dividendYield is then its distribution yield, not its SEC yield.
          ...bond ? { bondFund: bond } : {},
          ...view === "fundamentals" ? { statementFilings, bank: bank.bank, ...bank.note ? { bankNote: bank.note } : {} } : {},
          ...taxEquivalent ? { taxEquivalent: taxEquivalentJson(taxEquivalent) } : {},
        },
        freshness,
        ...(choice.length > 0 ? { warnings: choice } : {}),
      }, {
        text: () => renderFundamentalsReport(report, view),
        ...(tabular ? { tables: selectTables(fundamentalsReportTables(report, view, freshness)) } : {}),
        exportIdentity: { symbolOrSeries: listing.key },
      });
      return;
    }
    const rows = financialStatementRows(data);
    const freshness = rowsFreshness(rows, {
      ...REPORTED_DATA, basis: "financial statements", observedKey: "date", oldest: null,
    });
    // The rows are the annual years served; older ones are not, and the closing lines say so, after how old
    // the latest year is when it ended over 15 months ago.
    const stale = stalePeriodNote(rows.map((row) => ({ date: row.date, lead: row.revenue != null })));
    const filled = filledPeriodsNote(financials.annualStatements.filter((statement) => rows.some((row) => row.date === statement.date)),
      new Set(["totalRevenue", "grossProfit", "operatingIncome", "netIncome", "basicEps", "eps"]));
    // GF is pointed to only when the listing's extended history goes further back than these years.
    const dates = rows.map((row) => row.date);
    const older = await hasEarlierGfRevenue(() => market.dataProvider.getTickerFinancials(listing.request.symbol, listing.request.exchange,
      { statementHistory: "extended" }), "annual", dates);
    const basis = rows.length ? financialStatementBasisNote(financials) : null;
    const eps = rows.length > 0 && rows.every((row) => row.eps == null) ? "EPS is not available for the fiscal years shown."
      : rows.some((row) => row.epsEstimated) ? ESTIMATED_PER_SHARE_NOTE : null;
    const historyNotes = [...basis ? [basis] : [], ...stale ? [stale] : [], ...filled ? [filled] : [], ...eps ? [eps] : [], ...statementHistoryNotes("annual", dates, listing.key, older)];
    // No year to list says why, and where its quarters are, rather than "No results.".
    const empty = rows.length === 0 ? noFiscalYearsNote(listing.key, financials) : null;
    const notes = empty ? [...historyNotes, empty] : historyNotes;
    // NDJSON keeps the raw statement rows it always wrote; CSV gets the table and its closing lines.
    const tables = tabular
      ? selectTables({
        tables: [exportRowsTable("Annual statements", STATEMENT_COLUMNS, rows)],
        footer: reportFooterLines({ freshness, notes }),
      })
      : undefined;
    ctx.printResult({
      data,
      metadata: {
        ...listingMetadata(identity),
        providerId: financials.quote?.providerId,
        annualStatements: financials.annualStatements.length,
        quarterlyStatements: financials.quarterlyStatements.length,
        fundamentals: exportedFundamentals(financials.fundamentals),
        profile: financials.profile,
        ...(notes.length > 0 ? { notes } : {}),
      },
      freshness,
      ...(choice.length > 0 ? { warnings: choice } : {}),
    }, {
      heading: listingHeading(identity),
      rows: () => rows,
      columns: STATEMENT_COLUMNS,
      ...(empty ? { empty } : {}),
      ...(historyNotes.length > 0 ? { footnote: historyNotes.join("\n") } : {}),
      ...(notes.length > 0 ? { exportNotes: notes } : {}),
      ...(tables && ctx.cliOptions.format === "csv" ? { tables } : {}),
      // Annual statements in the company's reporting currency.
      exportIdentity: { symbolOrSeries: listing.key, currencyOrUnit: rows.find((row) => row.currency)?.currency ?? null, interval: "annual" },
    });
  });
}
