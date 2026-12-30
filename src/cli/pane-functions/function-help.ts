/**
 * The help card behind `HELP <fn>` and F1: what a function answers, how to call it, the keys that
 * matter in its pane, how fresh its data is on each plan, the Bloomberg function it stands in for, and its docs entry.
 */

import type { CloudTier } from "../../api-client/plan-rules";

const FUNCTION_DOCS_URL = "https://gloom.sh/docs/functions";

/** A pane key as its footer hint draws it: `{ key: "e", label: "xpiry" }` reads `[e]xpiry`. */
export interface FunctionHelpKey {
  key: string;
  label: string;
  /** The action's name, as its footer hint gives it, when the label is a whole word after a letter key. */
  title?: string;
}

/** A function Free cannot fully open: Pro only, or a limited preview on Free. */
export type FunctionAccess = "pro" | "preview";

/** How fresh the function's data is on each plan, in the words a pane footer uses. */
export interface FunctionFreshness {
  free: string;
  pro: string;
  /** Plus reads `pro` here, as it does US and Hong Kong quotes, US options, US scanners, news and deals. Unset, it reads `free`. */
  plusLive?: true;
}

/** The help card's Data rows: each value with the plans that read it, one row when every plan reads the same. */
export function freshnessByPlan({ free, pro, plusLive }: FunctionFreshness): Array<{ plans: CloudTier[]; value: string }> {
  if (free === pro) return [{ plans: ["free", "plus", "pro"], value: free }];
  return plusLive
    ? [{ plans: ["free"], value: free }, { plans: ["plus", "pro"], value: pro }]
    : [{ plans: ["free", "plus"], value: free }, { plans: ["pro"], value: pro }];
}

export interface FunctionHelp {
  /** One or two sentences: what the function answers and when to reach for it. */
  summary: string;
  /** How it is typed, with a real argument; one line per form when the argument is optional. */
  usage: readonly string[];
  /** The two to four keys that matter in its pane; empty when it opens no pane of its own. */
  keys: readonly FunctionHelpKey[];
  /** Null when the function shows no market data (settings, your own notes). */
  data: FunctionFreshness | null;
  /**
   * What Free gets: `pro` when only Pro opens it, `preview` when Free sees a
   * limited preview of the same data. Absent when Free gets the whole
   * function, even where Pro makes it fresher.
   */
  access?: FunctionAccess;
  /** The Bloomberg mnemonics it stands in for; empty when Bloomberg has none. */
  bloomberg: readonly string[];
  /** The docs entry when it is filed under another mnemonic (BTST under BT), or the full URL of a page of its own. */
  docs?: string;
}

/** The docs page's anchor for a mnemonic, as the page builds heading ids, or a full docs URL as is. */
export function functionDocsUrl(code: string): string {
  if (code.startsWith("https://")) return code;
  const anchor = code.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  return anchor ? `${FUNCTION_DOCS_URL}#${anchor}` : FUNCTION_DOCS_URL;
}

const key = (hotkey: string, label: string, title?: string): FunctionHelpKey => (title ? { key: hotkey, label, title } : { key: hotkey, label });
const same = (value: string): FunctionFreshness => ({ free: value, pro: value });
/** Data Plus and Pro read live, and Free late. */
const live = (free: string, pro: string): FunctionFreshness => ({ free, pro, plusLive: true });

const DELAYED = "15 minutes delayed";
const REAL_TIME = "Real-time";
/** Stocks, ETFs, indices, futures and coins. The app streams coins to every account; a command reads one quote, which is late on Free. */
const QUOTES = live(
  "15 minutes delayed; crypto real-time in the app",
  "Real-time US/HK stocks and ETFs, US indices and crypto; CME futures on Pro; most others delayed",
);
/** US option chains and the quotes behind them. */
const OPTIONS = live(DELAYED, REAL_TIME);
/** Currencies are real-time on Pro alone. */
const FX: FunctionFreshness = { free: DELAYED, pro: REAL_TIME };
/** Open interest is counted once a session and reaches Gloom about two sessions late; spot and the quotes behind gamma follow the plan. */
const OPX_DATA = live(
  "Open interest about two sessions old, its date in the footer; spot and gamma 15 minutes delayed",
  "Open interest about two sessions old, its date in the footer; spot and gamma real-time",
);
const NEWS = live("12 hours delayed", REAL_TIME);
const US_SCANNER = live(DELAYED, REAL_TIME);
const AS_FILED = same("As filed with the SEC");
const DAILY_CLOSES = same("Daily closes");
/** SEAS: month-end closes for Returns and Overlay, five years of sessions for Weekdays. */
const SEASONALITY_CLOSES = same("Month-end closes; Weekdays five years of daily closes");
const ON_RELEASE = same("On release");
/** Report days: dates daily, implied moves from live option quotes. */
const EARNINGS_DAYS = live("Daily, implied moves 15 minutes delayed", "Daily, implied moves real-time");
/** Stored daily IV: a reading just before the 16:00 New York close, trade closes after 18:00. */
const IV_DAILY = live("Daily, 15 minutes after the pre-close reading", "Daily, read just before the 16:00 New York close");
/** A Pro function: nothing on Free but the upgrade. */
const pro = (value: string): FunctionFreshness => ({ free: "Pro only", pro: value });

const TABS = key("h/l", " tabs");
/** A wide table's columns past the pane's edge. */
const COLUMNS = key("Shift+←/→", " columns");
const OPEN = key("Enter", " open");
const SEARCH = key("/", "search");
const OPEN_SOURCE = key("o", "pen source");
const POP_OUT = key("p", "op out");
const STEP = key("←/→", " step");
/** THEM and MEMB members: open them in RRG, CORR, SIW or RIPL, or save them as a watchlist. */
const MEMBERS_MENU = key(".", " open members in, save as watchlist");
const CHART_KEYS = [key("s", "eries"), key("i", "ndicators"), key("b", "ars"), key("f", "ormulas"), key("()", " range"), key("{}", " bar size")];

interface FunctionHelpInput extends Omit<FunctionHelp, "usage" | "keys" | "data" | "bloomberg"> {
  usage?: readonly string[];
  keys?: readonly FunctionHelpKey[];
  data?: FunctionFreshness | null;
  /** `true` expands to `[code]`. Omit when Bloomberg has no equivalent. */
  bloomberg?: readonly string[] | true;
}

function defineFunctionHelp(entries: Record<string, FunctionHelpInput>): Readonly<Record<string, FunctionHelp>> {
  const out: Record<string, FunctionHelp> = {};
  for (const [code, entry] of Object.entries(entries)) {
    const data = entry.data ?? null;
    const access = entry.access ?? (data?.free === "Pro only" ? "pro" : undefined);
    out[code] = {
      summary: entry.summary,
      usage: entry.usage ?? [code],
      keys: entry.keys ?? [],
      data,
      ...(access ? { access } : {}),
      bloomberg: entry.bloomberg === true ? [code] : entry.bloomberg ?? [],
      ...(entry.docs !== undefined ? { docs: entry.docs } : {}),
    };
  }
  return out;
}

export const FUNCTION_HELP: Readonly<Record<string, FunctionHelp>> = defineFunctionHelp({
  // Research companies
  DES: {
    summary: "The starting point for any ticker: latest quote (delayed when signed out), day and 52-week range, price chart, fundamentals, and tabs into every other research pane. "
      + "A bond fund shows its SEC yield, yield to worst and duration beside its distribution yield; --tax-rate 40.8 adds a muni fund's tax-equivalent yield and muni/Treasury ratio.",
    usage: ["DES NVDA", "DES MUB --tax-rate 40.8"],
    keys: [TABS, key(".", " go to tab")],
    data: QUOTES,
    bloomberg: true,
  },
  ADR: {
    summary: "Cross-listing spreads at spot FX: a depositary receipt beside its home listing (ratio, implied FX/CCL rate, premium or discount) and China A/H/D multi-class share spreads. Opens DES on its Cross-Listings tab.",
    usage: ["ADR GGAL", "ADR TSM", "ADR 690D:XETRA"],
    keys: [key("Enter", " open the listing")],
    data: QUOTES,
    // A tab of DES, filed under it.
    docs: "DES",
  },
  QQ: {
    summary: "A compact board of latest quotes for any list of tickers, each with change, range and a sparkline. Good as the always-open strip in a layout.",
    usage: ["QQ NVDA, AAPL, MSFT"],
    keys: [key("t", "ickers"), OPEN],
    data: QUOTES,
    bloomberg: ["W"],
  },
  GP: {
    summary: "A price chart with volume, on a multi-year range by default. Add indicators, drawings or other series in the same pane.",
    usage: ["GP AAPL"],
    keys: CHART_KEYS,
    data: QUOTES,
    bloomberg: true,
  },
  GIP: {
    summary: "One or five sessions of intraday candles, down to 1-minute bars, with the session boundaries marked.",
    usage: ["GIP TSLA"],
    keys: CHART_KEYS,
    data: QUOTES,
    bloomberg: true,
  },
  G: {
    summary: "Chart any series together: prices, statement lines, valuation multiples, FRED series, map series such as chokepoint transits, indicators and formulas. Series read SYMBOL:field, FRED:series or GEO:series, separated by commas; tickers with spaces between them are a list too.",
    usage: ["G", "G NVDA:revenue, NVDA:net_income", "G XOM, GEO:HORMUZ", "G AAPL MSFT"],
    keys: CHART_KEYS,
    data: live("Prices 15 minutes delayed, other series as published", "Prices real-time for US and Hong Kong listings, other series as published"),
    bloomberg: true,
  },
  CAT: {
    summary: "Search every series the chart composer knows: securities, options, crypto, FRED, Treasuries and futures. Pick one to chart it.",
    usage: ["CAT", "CAT fed funds"],
    keys: [SEARCH, key("g", "raph")],
  },
  CMP: {
    summary: "Price returns rebased to a shared start date for two or more tickers, so relative performance reads at a glance. A leveraged or inverse fund gets its daily objective drawn from its index fund, and its decay in its own panel.",
    usage: ["CMP NVDA, AMD, AVGO", "CMP TQQQ, QQQ"],
    keys: CHART_KEYS,
    data: QUOTES,
    bloomberg: ["COMP", "TRA"],
  },
  GF: {
    summary: "Quarterly revenue for one or more companies as grouped columns, with any other statement field one step away in Series.",
    usage: ["GF MSFT, GOOGL, AMZN"],
    keys: CHART_KEYS,
    data: AS_FILED,
    bloomberg: true,
  },
  GE: {
    summary: "Trailing P/E history for one or more tickers; switch to forward P/E, PEG, P/S, EV/EBITDA or P/FCF in Series.",
    usage: ["GE AAPL, MSFT"],
    keys: CHART_KEYS,
    data: same("Daily, earnings as filed"),
    bloomberg: ["EQRV"],
  },
  FA: {
    summary: "Annual and quarterly income statement, balance sheet and cash flow, with derived margins and growth.",
    usage: ["FA MSFT"],
    keys: [TABS, key("p", "eriod"), key("e", "xpand"), key("c", "ollapse"), key("o", "pen filing")],
    data: AS_FILED,
    bloomberg: true,
  },
  DDIS: {
    summary: "Principal due in the next 12 months, in each of years two to five, and after, from the latest annual filing, with the near-term share ranked against 10 years.",
    usage: ["DDIS ORCL"],
    keys: [TABS, STEP, OPEN_SOURCE],
    data: AS_FILED,
    bloomberg: true,
  },
  HP: {
    summary: "Open, high, low, close and volume in a scrollable table: daily bars over 3M to start, weekly for 5Y and monthly for ALL. The newest bar is marked to date while its day, week or month runs on.",
    usage: ["HP AAPL"],
    keys: [key("t", " range")],
    data: QUOTES,
    bloomberg: true,
  },
  RETURN: {
    summary: "Interval and cumulative price returns in a scrollable table, for a selectable range and granularity.",
    usage: ["RETURN AAPL"],
    keys: [key("/", "search")],
    data: QUOTES,
  },
  GR: {
    summary: "How two tickers move together: indexed prices, their ratio, rolling correlation, and a return regression with beta, alpha and R².",
    usage: ["GR NVDA, AMD"],
    keys: [key("t", " range")],
    data: DAILY_CLOSES,
    bloomberg: ["HS", "BETA", "HRA"],
  },
  CORR: {
    summary: "A date-aligned correlation matrix of daily returns for a basket: how diversified a set of names really is.",
    usage: ["CORR NVDA, AMD, AVGO, TSM"],
    data: DAILY_CLOSES,
    bloomberg: true,
  },
  BT: {
    summary: "Test a long-only rule on daily history against buy-and-hold: a preset like golden cross or RSI, or your own, like rsi(14) < 30. Equity, drawdown, CAGR, Sharpe and every trade.",
    usage: ["BT AAPL"],
    keys: [key("s", "trategy"), key("e", "dit rules"), key("v", "iew")],
    data: DAILY_CLOSES,
    bloomberg: ["BTST"],
  },
  BTST: {
    summary: "The Bloomberg name for BT: test a long-only indicator rule on daily history against buy-and-hold.",
    usage: ["BTST AAPL"],
    keys: [key("s", "trategy"), key("e", "dit rules"), key("v", "iew")],
    data: DAILY_CLOSES,
    bloomberg: true,
    docs: "BT",
  },
  RV: {
    summary: "Compare market cap, P/E, EV/sales, growth and margins. The pane auto-picks peers when opened on one ticker. The CLI compares the tickers given unless you add --peers; add --columns evEbitda for optional EV/EBITDA.",
    usage: ["RV NVDA, AMD, AVGO", "gloom fn RV NVDA --peers"],
    keys: [OPEN],
    data: same("Daily, statements as filed"),
    bloomberg: true,
  },
  EQS: {
    summary: "Screen covered stocks on valuation, growth, margins, returns on capital, leverage, liquidity, volatility, technicals, float and ownership, short interest, insider activity and 13F holders, then rank the matches by any metric. "
      + "ATR% is the 14-session average true range as a percent of the last close. IV rank is a rank, not an IV percentile: 0 is the lowest 30-day implied volatility of the past 52 weeks and 100 the highest. IV percentile, IV30 change in vol points, HV20 and HV rank screen premium to sell. "
      + "Technical fields read the last completed session: RSI 14, price vs SMA 20, 50 and 200, trading days since a MACD or golden cross and since a new 20-day or 52-week high or low, and Bollinger width percentile (0 is a six-month squeeze). "
      + "ROIC, FCF yield, net debt / EBITDA, debt / equity and the revenue and EPS CAGRs read FA's bases, and forward growth EE's consensus; N/M where FA prints it. "
      + "Classic scores: Piotroski F, Altman Z, the Graham number and Lynch fair value with their upside, Greenblatt's Magic Formula rank, the RS rating, years of profit, revenue and dividend growth, and S&P 500 and Dow membership. "
      + "Grades: Value, Growth, Profitability, Momentum and Revisions, F to A+, each ranked within the sector, and their equal-weighted 1-5 composite labelled Top, Strong, Neutral, Weak or Bottom. "
      + "Ideas holds ready technical screens, Value, Quality and GARP, screens on the classic scores and Top grades. The pane menu saves the matches to a watchlist.",
    usage: ["EQS", "gloom fn EQS --preset golden-cross", "gloom fn EQS --preset quality", "gloom fn EQS --preset magic-formula", "gloom fn EQS --preset top-grades"],
    keys: [TABS, key("a", "dd criterion"), key("m", "etric"), key("t", "check ticker", "Check ticker"), key("s", "ave screen"), key("o", "pen research"),
      key("Enter", " run idea"), COLUMNS],
    data: same("Daily snapshot, statements as filed"),
    bloomberg: true,
  },
  OMON: {
    summary: "Calls and puts by expiry with bid, ask, spread, volume, open interest, implied volatility, Greeks, extrinsic per year and a put's cost as a percent of spot. "
      + "The Strikes filter lists every strike, a count either side of the money, or a delta band such as .70 to .90 for deep in-the-money LEAPS. "
      + "For adjusted contracts, run gloom options TICKER --adjusted.",
    usage: ["OMON NVDA", "gloom fn OMON NVDA --expiration 2028-01-21"],
    keys: [key("c", "alc"), key("a", "dd to OSA"), key("s", "urface")],
    data: OPTIONS,
    bloomberg: true,
  },
  OPX: {
    summary: "Open interest by strike for one expiry with max pain and spot marked, every expiry's open interest, put/call ratio, max pain and net dealer gamma, and dealer gamma (GEX) by strike with its flip level, call and put walls and a range for the dealer assumption. MAXPAIN opens it too.",
    usage: ["OPX", "OPX SPY", "OPX SPX"],
    keys: [TABS, OPEN],
    data: OPX_DATA,
    bloomberg: true,
  },
  GEX: {
    summary: "Net dealer gamma by strike across every expiry or one, with the total, the flip level, the call and put walls and a range for the dealer assumption. The GEX tab of OPX.",
    usage: ["GEX", "GEX SPY", "GEX SPX"],
    keys: [TABS],
    data: OPX_DATA,
    docs: "OPX",
  },
  OVME: {
    summary: "Price a European or American call or put from spot, strike, rate, volatility and expiry, with Greeks, or solve implied volatility from a market price.",
    keys: [key("e", "dit"), key("m", "odel"), key("v", "ol source"), key("t", "icker")],
    data: OPTIONS,
    bloomberg: ["OVME", "OVML"],
  },
  OSA: {
    summary: "Build a multi-leg options position and value it at any spot, date and vol shift: payoff, P&L grid, breakevens and Greeks. European pricing, so no early exercise. "
      + "With a NAV and a budget in bps it sizes the position as a hedge: contracts, premium, notional protected and coverage of an equity sleeve. "
      + "--strategy csp sells a cash-secured put: cash secured, premium, yield on cash and annualised, the bid, ask and spread with the yield at the bid, "
      + "distance out of the money, break-even, days to expiry and an earnings flag. CSP ranks the same put across several names.",
    usage: ["OSA AAPL", "gloom fn OSA AAPL --strategy put", "gloom fn OSA KO --strategy csp",
      "gloom fn OSA SPY --strategy put --delta 0.30 --nav 100m --budget-bps 50 --sleeve 100m"],
    keys: [key("a", "dd leg"), key("c", "hain"), key("d", "ate"), key("v", "ol shift")],
    data: OPTIONS,
    bloomberg: true,
  },
  CSP: {
    summary: "Which names pay most to sell a put? For each, the put nearest a delta (0.30) on the expiry nearest a date or a number of days out (30), "
      + "ranked by annualised yield on cash at the bid, with % out of the money, delta, IV rank, the spread (marked wide, never left out) and an earnings flag. "
      + "--strategy screens covered calls, verticals, iron condors, straddles, strangles and calendars the same way, with the trade, credit or debit, "
      + "max gain and loss per contract, break-evens, probability of profit, and an income trade's annualised return or a debit trade's reward to risk.",
    usage: ["CSP JPM, GS, KO", "gloom fn CSP JPM GS KO AAPL --delta 0.20 --days 45", "gloom fn CSP JPM GS KO --strategy iron-condor"],
    keys: [key("Enter", " open in OSA")],
    data: OPTIONS,
  },
  OVDV: {
    summary: "The implied volatility surface fitted from option quotes: 3D sheet, table, smiles, ATM term structure, 25-delta skew and forwards, live or on stored daily closes.",
    usage: ["OVDV NVDA", "gloom fn OVDV NVDA --tab skew --expiration 2027-01-15", "gloom fn OVDV SPY --date 2026-10-09 --tab skew"],
    keys: [key("v", "iew"), key("c", "hain"), key("m", "ore expiries"), key("t", " stored dates")],
    data: live(`${DELAYED}; stored dates at the close`, "Real-time; stored dates at the close"),
    bloomberg: true,
  },
  HIVG: {
    summary: "Daily 30-day, 90-day and one-year at-the-money implied vol since February 2024 against realized vol, with each measure's 52-week rank and percentile.",
    usage: ["HIVG AAPL", "gloom fn HIVG SPY --lookback ALL --csv"],
    keys: [key("s", "urface")],
    data: IV_DAILY,
    bloomberg: ["HIVG", "GV"],
  },
  HVG: {
    summary: "Rolling realized volatility over windows from 10 to 260 bars, with price and today's at-the-money IV for reference.",
    usage: ["HVG MSFT"],
    keys: [key("v", "iew"), key("i", "v on"), key("s", "urface")],
    data: live(`Daily closes; ATM IV ${DELAYED}`, "Daily closes; ATM IV real-time"),
    bloomberg: true,
  },
  HVT: {
    summary: "Each window's realized volatility against its one- or two-year range, as a cone and a table, with today's at-the-money IV on top: is vol high for this name?",
    usage: ["HVT TSLA"],
    keys: [key("v", "iew"), key("i", "v on"), key("s", "urface")],
    data: live(`Daily closes; ATM IV ${DELAYED}`, "Daily closes; ATM IV real-time"),
    bloomberg: true,
    docs: "HVT",
  },
  SEAS: {
    summary: "Does this name have a calendar? Monthly returns for each year, every month's average, median and share of up years, each year's path laid over one January-to-December axis, and each weekday's and the turn of the month's average session over five years of daily closes. Closes in the listing's currency: dividends are left out, and the running month is marked * and left out of the averages.",
    usage: ["SEAS AAPL"],
    data: SEASONALITY_CLOSES,
    bloomberg: true,
  },
  RIPL: {
    summary: "Which of my holdings are tied to a company that reports soon? Customers your holdings name in their filings, and suppliers whose filings name your holdings, with the disclosed revenue share, by report date. With Pro, the 2 hops tab adds a supplier's supplier or a customer's customer, the company in between and each hop's share.",
    usage: ["RIPL", "RIPL CRUS QRVO"],
    keys: [TABS, key("Enter", " supply chain, the route on 2 hops"), key("e", "arnings")],
    data: ON_RELEASE,
  },
  RDCF: {
    summary: "What growth is the price assuming? The yearly free cash flow growth over ten years that makes a DCF equal today's enterprise value, next to the growth the company delivered.",
    usage: ["RDCF AAPL"],
    data: ON_RELEASE,
  },
  PEB: {
    summary: "Is the stock cheap or rich against itself? Weekly price against round multiples of trailing EPS, stepping when each EPS figure became known, with today's P/E ranked in its own history.",
    usage: ["PEB AAPL", "PEB RELIANCE.NS"],
    data: ON_RELEASE,
  },
  MDAY: {
    summary: "Compare up to four tickers or FRED series side by side on CPI, jobs report and central-bank release days. Daily close-to-close moves are in bp for yields or rates and % otherwise. With one ticker, compare its release-day moves to a normal day.",
    usage: ["MDAY SPY", "MDAY SPY,UUP,^TNX,GLD", "MDAY FRED:T10Y2Y"],
    data: DAILY_CLOSES,
  },
  VCA: {
    summary: "IV rank, one-year IV and its percentile, term slope, skew and IV against realized vol for up to 60 US tickers, flagged rich or cheap against each name's own year. Alone it screens index and sector ETFs.",
    usage: ["VCA", "VCA NVDA, AAPL, TSLA"],
    keys: [OPEN],
    data: IV_DAILY,
    bloomberg: true,
  },
  ANR: {
    summary: "Consensus price target with its range, the rating distribution, and recent upgrades, downgrades and initiations by firm.",
    usage: ["ANR AMZN"],
    keys: [STEP],
    data: same("Daily"),
    bloomberg: true,
  },
  EE: {
    summary: "Quarterly and annual EPS and revenue estimates next to reported results, with beats and misses.",
    usage: ["EE NVDA"],
    keys: [OPEN],
    data: same("Daily"),
    bloomberg: true,
  },
  EM: {
    summary: "Consensus EPS by quarter and year with its latest change, 30-day up and down revisions and range; open a period to chart it. Surprises and Guidance tabs too.",
    usage: ["EM MSFT"],
    keys: [TABS, OPEN, STEP],
    data: same("Daily"),
    bloomberg: ["EM", "EEO"],
  },
  GUID: {
    summary: "The outlook the company gave on its latest earnings call, taken from the transcript, above consensus for the coming periods. US listings.",
    usage: ["GUID NVDA"],
    keys: [TABS, OPEN_SOURCE],
    data: same("After each earnings call"),
  },
  EVT: {
    summary: "Dividend and split history plus past and upcoming earnings dates and estimates in one timeline.",
    usage: ["EVT AAPL"],
    keys: [OPEN],
    data: same("Daily"),
    bloomberg: ["CACS"],
  },
  EVTS: {
    summary: "The market board: report days with implied and past moves. In the pane, a ticker opens its next report day, or its latest past one, with its row selected. An explicit week or day keeps that range.",
    usage: ["EVTS", "EVTS NVDA", "gloom fn EVTS --week last", "gloom fn EVTS --date 2026-10-15"],
    keys: [key("t", "icker"), key("e", "stimates"), key("c", "alls"), key("a", "nalysts")],
    data: EARNINGS_DAYS,
    bloomberg: true,
    docs: "ERN",
  },
  ERN: {
    summary: "A company's report history with its surprises and moves, or several tickers' next reports. Alone it is the market board EVTS shows.",
    usage: ["ERN", "ERN NVDA, AAPL, MSFT"],
    keys: [key("t", "icker"), key("e", "stimates"), key("c", "alls"), key("a", "nalysts")],
    data: EARNINGS_DAYS,
    bloomberg: true,
  },
  DVD: {
    summary: "Cash distributions, trailing yield, the forward yield fundamentals show (the latest distribution annualized, or the declared one once announced), and payout growth. Future payments are not forecast. "
      + "For a bond fund these are distribution yields, not its SEC yield, which follows them with its date, yield to worst and duration. "
      + "--tax-rate 40.8 adds a muni fund's tax-equivalent yield, yield / (1 - (federal + state rate)) on the SEC yield (else the distribution yield), "
      + "and its muni/Treasury ratio against the GC tenor nearest its duration; --state-rate 13.3 --state CA counts only for a CA fund. "
      + "Several tickers rank in one table; with --tax-rate it adds yield to worst, duration, the tax-equivalent yield and the ratio.",
    usage: ["DVD KO", "DVD MUB --tax-rate 40.8", "DVD CMF --tax-rate 40.8 --state-rate 13.3 --state CA", "DVD MUB VTEB SUB LQD --tax-rate 40.8"],
    keys: [STEP],
    data: same("Daily"),
    bloomberg: true,
  },
  SI: {
    summary: "FINRA short interest settlements with shares short, days to cover and average daily volume over time. Daily volume, fails to deliver and weekly ATS/OTC volume are the other tabs.",
    usage: ["SI AAPL"],
    keys: [key("v", "iew"), STEP],
    data: same("Twice a month, as FINRA publishes"),
    bloomberg: true,
  },
  SIW: {
    summary: "Which of your names are crowded shorts that are moving up? Short interest as a share of float, days to cover, the change since the prior settlement and the month's price move across your portfolios and watchlists, or the tickers you give.",
    usage: ["SIW", "SIW GME, AMC, CVNA"],
    keys: [OPEN],
    data: same("Twice a month, as FINRA publishes; daily closes"),
  },
  SIV: {
    summary: "The short interest pane on Daily volume: FINRA off-exchange short volume as a share of volume, against its one-year range.",
    usage: ["SIV TSLA"],
    keys: [key("v", "iew"), STEP, OPEN_SOURCE],
    data: same("Daily, the evening after each session"),
  },
  FTD: {
    summary: "The short interest pane on Fails to deliver: outstanding fail shares for each settlement date and CUSIP. These snapshots are never added across dates.",
    usage: ["FTD AAPL"],
    keys: [key("v", "iew"), OPEN, OPEN_SOURCE],
    data: same("Twice a month, as the SEC publishes"),
  },
  ATS: {
    summary: "The short interest pane on Weekly ATS/OTC: ATS and non-ATS off-exchange shares and trades. ATS % is ATS shares divided by published off-exchange shares, not total market volume or short volume.",
    usage: ["ATS AAPL"],
    keys: [key("v", "iew"), OPEN, OPEN_SOURCE],
    data: same("Weekly with FINRA's publication delay"),
  },
  DIAG: {
    summary: "A read of the company's filings and numbers into red flags, anomalies, green flags and items to watch, each with the evidence it came from.",
    usage: ["DIAG NVDA"],
    keys: [OPEN_SOURCE],
    data: { free: "A preview of the latest report, verified email", pro: "The full report, rerun on demand" },
    access: "preview",
  },
  RISK: {
    summary: "The 10-K risk factor section grouped by theme, with what was added, dropped or rewritten since the prior year called out.",
    usage: ["RISK TSLA"],
    keys: [key("y", "ear"), key("o", "pen filing")],
    data: pro(AS_FILED.pro),
  },
  EXEC: {
    summary: "Named executive officers and what they were paid, read from the proxy statement and checked against the filing.",
    usage: ["EXEC NVDA"],
    keys: [key("y", "ear"), key("o", "pen filing")],
    data: { free: "As filed; each executive's total pay from the latest proxy", pro: "As filed; the pay breakdown and every year" },
    access: "preview",
    bloomberg: ["MGMT"],
  },
  EK: {
    summary: "The company's 8-Ks classified by item (agreements, executive changes, auditor changes, restructurings) with a summary of what each one said.",
    usage: ["EK NVDA"],
    keys: [key("o", "pen filing")],
    data: pro(AS_FILED.pro),
    bloomberg: ["CF"],
  },
  CALLS: {
    summary: "Earnings call transcripts with speakers, the analyst Q&A, and extracted guidance and quotes. With a ticker, the company's calls, its next one first with its start and how far away it is. Alone, the calendar of every company's calls this week; --view transcripts lists the latest transcripts.",
    usage: ["CALLS", "CALLS NVDA", "CALLS --view transcripts"],
    keys: [OPEN, key("/", "find"), OPEN_SOURCE],
    data: pro("Within hours of the call"),
    bloomberg: ["EVT"],
  },
  JOBS: {
    summary: "Hiring read from the company's own careers site every day: open roles over time, by function, country and seniority, new roles and pay ranges. Alone it ranks every covered company.",
    usage: ["JOBS", "JOBS NVDA"],
    keys: [key("1-4", " section"), key("o", "pen role"), key("c", "areers site")],
    data: pro("Daily"),
  },
  SRCH: {
    // Searching and reading hits need only a free account; alerts on a saved search are the part the service keeps for Pro.
    summary: "Full-text search across earnings call transcripts, news wires and SEC filings, with the matching passage inline. Free with a Gloom account; alerts on a saved search's new hits are Pro.",
    usage: ["SRCH data center capex"],
    keys: [SEARCH, key("Ctrl+S", " save search"), key("a", "lerts")],
    data: same("As calls, stories and filings arrive"),
    bloomberg: ["NSE"],
  },
  COVN: {
    summary: "Financial maintenance covenant thresholds, matching reported values and supported headroom. Open a covenant for its definition, calculation limits, literal filing evidence and instrument revisions.",
    usage: ["COVN FICO"],
    keys: [TABS, OPEN, OPEN_SOURCE, key("f", "a"), key("m", "aturities")],
    data: { free: "As filed; three supported rows per section", pro: "As filed; all covenants, evidence and revisions" },
    access: "preview",
    bloomberg: ["CAST"],
  },
  CRDOC: {
    summary: "Issuer capital structure, contractual covenants, supported headroom and maturity walls. Open each instrument for verbatim filing evidence and immutable amendment history. Screen for low headroom and approaching springing maturities.",
    usage: ["CRDOC FICO", "COVN AAPL"],
    keys: [TABS, OPEN, OPEN_SOURCE, key("d", "es"), key("f", "a"), key("m", "aturities"), key("c", "ds")],
    data: { free: "As filed; three rows per section with supporting evidence", pro: "As filed; all stored terms, revisions and risk screens" },
    access: "preview",
    bloomberg: ["CAST", "DDIS"],
  },
  HIRE: {
    summary: "Pro hiring momentum: weekly observed open roles, additions and removals, role families, seniority, remote and location mix, peers and primary posting evidence. Moves ranks the companies whose new roles accelerated or slowed against their own weeks and their peers, with why and the postings behind it. Observed requisitions are not headcount. No argument opens the covered-company board.",
    usage: ["HIRE", "HIRE NET", "HIRE 0700:HKEX", "gloom fn HIRE RIVN --tab moves"],
    keys: [TABS, OPEN, key("e", "vidence"), key("o", "pen source"), key("d", "es"), key("g", "raph"), key("n", "otify")],
    data: { free: "Latest values and three rows per section", pro: "Weekly history, all stored observations and evidence" },
    access: "preview",
  },
  APPS: {
    summary: "Pro app attention: public app ranks by country, rank velocity, rating drift and country spreads, mapped through developers to listed parents. Evidence preserves capture and ownership revisions. Ranks are not downloads or revenue.",
    usage: ["APPS", "APPS META", "APPS 0700:HKEX"],
    keys: [TABS, OPEN, key("e", "vidence"), key("o", "pen source"), key("d", "es"), key("g", "raph")],
    data: { free: "Latest values and three rows per section", pro: "Daily observations, full history, countries and evidence" },
    access: "preview",
  },
  CATL: {
    summary: "Regulatory, clinical, legal and trade-policy events linked to companies. Filter the calendar by type, agency, country and sector, follow upcoming dates or observed changes, and inspect source evidence and revision history.",
    usage: ["CATL", "CATL PFE", "CATL NOVN:SIX"],
    keys: [TABS, OPEN, OPEN_SOURCE, key("a", "lert"), key("d", "es")],
    data: { free: "Three events with primary-source evidence", pro: "All stored events, revision history and local alerts" },
    access: "preview",
  },
  LITI: {
    summary: "Company litigation, enforcement and antitrust dockets with primary documents, resolved parties, dated status changes and revision history. Published coverage varies by jurisdiction.",
    usage: ["LITI AAPL", "LITI MSFT"],
    keys: [TABS, OPEN, OPEN_SOURCE, key("t", "o calendar")],
    data: { free: "Three company events with evidence", pro: "All stored company dockets and history" },
    access: "preview",
    bloomberg: true,
  },
  KPIS: {
    summary: "Company operating KPIs, fiscal history and revisions with source quotes.",
    usage: ["KPIS CRM", "KPIS 005930:KRX"],
    keys: [TABS, OPEN, key("e", "vidence"), OPEN_SOURCE],
    data: { free: "Pro dataset; fixed latest preview with evidence", pro: "As disclosed; all stored observations and history" },
    access: "preview",
  },
  GUIDE: {
    summary: "Management guidance ranges, raises, cuts and later actuals, with source quotes.",
    usage: ["GUIDE DAL", "GUIDE CRM"],
    keys: [TABS, OPEN, key("e", "vidence"), OPEN_SOURCE],
    data: { free: "Pro dataset; fixed latest preview with evidence", pro: "As issued; full guidance history and actual matches" },
    access: "preview",
  },
  EXPO: {
    summary: "Pro scenario exposure engine. Trace country, supplier, customer, commodity, rate, FX and tariff shocks through holdings, disclosed revenue and supply chains. Table, Drivers, Paths and Portfolio preserve evidence, unknowns, signed NAV weights and separate operating denominators. Drivers adds sourced KPIs, guidance and credit disclosures.",
    usage: ["EXPO AAPL=60% NVDA=40%", "EXPO PORT:portfolio-id", "EXPO WATCH:watchlist-id"],
    keys: [TABS, OPEN, key("s", "cenario and holdings"), key("e", "vidence"), key("a", "ll company disclosures"), key("v", "isibility"), key("o", "pen source")],
    data: { free: "One holding and one-hop evidence preview", pro: "Full holdings and up to four-hop paths, as filed" },
    access: "preview",
    bloomberg: ["PORT", "SPLC"],
  },
  SPLC: {
    summary: "Pro global supply chain research in Table, Flow, Graph and Path with a free preview. Filter filings, company announcements, calls and reported evidence. Follow up to four disclosed hops with ranked paths and estimated exposure. Unconfirmed leads stay separate and out of the flow. Evidence carries publisher, date, corroboration, permitted original-language quotes or links, labelled English glosses and native disclosed units.",
    usage: ["SPLC NVDA", "SUPPLY AAPL", "SPLC 005930.KS", "SPLC 8035.T"],
    keys: [OPEN, key("e", "vidence"), key("d", "es"), key("g", "raph")],
    data: { free: "Three relationships per role with evidence and a one-hop graph preview", pro: "Full evidence tiers, one-to-four-hop graphs and ranked paths" },
    access: "preview",
    bloomberg: true,
  },
  AWARDS: {
    summary: "Government contracts mapped to verified listed parents, with a dated feed, company award history, agency concentration, sector leaders and awards relative to annual revenue. Inspect original evidence, revisions, subawards and modifications. Coverage varies by jurisdiction.",
    usage: ["AWARDS", "AWARDS LMT", "AWARDS BA.:LSE"],
    keys: [TABS, OPEN, SEARCH, key("e", "vidence"), key("o", "pen source"), key("d", "es"), key("f", "a"), key("g", "raph"), key("s", "plc"), key("c", "alendar")],
    data: { free: "Pro preview: three rows per section", pro: "All collected awards, history, revisions and relationships" },
    access: "preview",
  },
  SEG: {
    summary: "Quarterly revenue by product, segment or region from the company's 10-Q and 10-K filings.",
    usage: ["SEG AAPL"],
    data: { free: "First two lines, about five weeks after each filing", pro: "Every line, about five weeks after each filing" },
    access: "preview",
  },
  TAS: {
    summary: "Recent trade prints with time, price, size, venue and conditions, observed VWAP, and prints of 10,000 shares or more standing out. US equities.",
    usage: ["TAS AAPL"],
    keys: [TABS, OPEN],
    data: US_SCANNER,
    bloomberg: true,
  },
  QR: {
    summary: "Quote history: bid and ask with sizes, venues and spread in basis points, plus the median and widest spread and locked or crossed quotes. The quotes tab of TAS.",
    usage: ["QR AAPL"],
    keys: [TABS, OPEN],
    data: US_SCANNER,
    bloomberg: true,
  },
  BUZZ: {
    summary: "Daily posts on X naming the ticker's cashtag, the day's top posts and their stance. Alone it ranks the tickers by how far their posts jump above their own 30-day median, on the latest closed day or today so far, with stance and price move, filtered by posts and market cap.",
    usage: ["BUZZ TSLA", "BUZZ"],
    keys: [OPEN, OPEN_SOURCE],
    data: same("Through the day"),
  },
  KELLY: {
    summary: "Kelly-based position sizing for a ticker against your bankroll, with loss caps, expected growth, and the trim or add needed.",
    usage: ["KELLY NVDA"],
    keys: [key("e", "dit"), key("s", "ensitivity"), SEARCH],
    data: QUOTES,
  },
  MA: {
    summary: "Pending, rumored and closed mergers and acquisitions, with live arbitrage spreads on listed targets.",
    usage: ["MA", "MA NVDA"],
    keys: [SEARCH, key("s", "tatus"), key("t", "arget"), OPEN_SOURCE],
    data: live("7 days delayed", "As announced, spreads live"),
    bloomberg: true,
  },
  DIST: {
    summary: "Dated public records about companies in difficulty: 8-K bankruptcy, obligation and listing filings, SEC going-concern disclosures, Taiwan exchange listing designations, and French and UK insolvency notices. The Distress tab of MA.",
    keys: [key("←/→", " source"), OPEN, key("t", "icker"), key("o", "pen")],
    data: same("As published: 8-K filings through the day, going-concern disclosures from monthly SEC data sets, listings and notices daily"),
  },
  ASKG: {
    summary: "Ask a question about what is on screen and watch the tools Gloom runs to answer it.",
    usage: ["ASKG why is NVDA down today"],
    keys: [key("n", "ew conversation"), key("g", "ood answer"), key("b", "ad answer"), key("t", "ickers"), key("o", "pen pane")],
    bloomberg: ["ASKB"],
  },

  // Follow the news
  TOP: {
    summary: "Curated stories ranked by importance across wires, publishers and X, with tickers and category. The pane to keep open when you only want what matters.",
    keys: [OPEN, SEARCH, POP_OUT, key("t", "icker")],
    data: NEWS,
    bloomberg: true,
  },
  N: {
    summary: "Every story as it arrives, newest first, with source, tickers, sentiment and importance; filter by sentiment or minimum score.",
    keys: [OPEN, SEARCH, POP_OUT, key("t", "icker"), key("y", " share")],
    data: NEWS,
    bloomberg: true,
  },
  CN: {
    summary: "Stories linked to the ticker, newest first.",
    usage: ["CN NVDA"],
    keys: [OPEN, SEARCH, POP_OUT, key("t", "icker")],
    data: NEWS,
    bloomberg: true,
  },
  NI: {
    summary: "Market news by topic code (MNA, CB, ENERGY, METALS, REG, CRYPTO, EARN, IPO) or sector.",
    usage: ["NI ENERGY"],
    keys: [OPEN, SEARCH, POP_OUT, key("t", "icker")],
    data: NEWS,
    bloomberg: true,
  },
  FIRST: {
    summary: "Stories flagged as breaking or urgent. Turn on Notifications in its pane settings to hear about new ones while the pane is closed.",
    keys: [OPEN, SEARCH, POP_OUT, key("t", "icker")],
    data: NEWS,
    bloomberg: true,
  },
  TWIT: {
    summary: "An X advanced-search feed for any ticker or query, with likes and views, refreshed every two minutes. Needs a verified email.",
    usage: ["TWIT $NVDA"],
    keys: [SEARCH, key("n", "ew feed"), key("m", "entions")],
    data: same("Every 2 minutes"),
  },

  // Watch markets
  MOST: {
    summary: "Today's top gainers, losers, most active and trending tickers with price, change, volume against average and market cap, and the pre-market and after-hours movers. On Pro, the gaps at the open. Min float keeps the names with at least that many shares in the float.",
    usage: ["MOST", "gloom fn MOST --list gainers --min-float 10M"],
    keys: [TABS, OPEN],
    data: US_SCANNER,
    bloomberg: true,
  },
  WEI: {
    summary: "Major indices grouped by region with last, change and session status: which markets are open and how they closed.",
    keys: [OPEN],
    data: live(DELAYED, "Real-time for US indices, international indices delayed"),
    bloomberg: true,
  },
  BI: {
    summary: "S&P 500 sectors and industries sorted by the day's move, with their representative ETFs, and curated thematic baskets on the Themes tab.",
    keys: [TABS, OPEN],
    data: QUOTES,
    bloomberg: ["IMAP"],
  },
  MEMB: {
    summary: "ETF holdings with weights, shares, member returns, daily contributions, breadth and index changes. SPX and ^SPX use IVV holdings.",
    usage: ["MEMB", "MEMB SPX", "MEMB ^RUT", "gloom fn MEMB SPX --tab breadth"],
    keys: [TABS, OPEN, MEMBERS_MENU],
    data: same("Dated holdings and member returns. Breadth history uses current members (survivorship bias). Nasdaq-100 is not covered."),
    bloomberg: ["MEMB", "MRR", "IMOV"],
  },
  THEM: {
    summary: "Curated thematic baskets with equal-weight returns and breadth. Open a theme to see its members, leaders and laggards. The Themes tab of BI.",
    usage: ["THEM", "THEM nuclear"],
    keys: [TABS, OPEN, key("Esc", "back"), MEMBERS_MENU],
    data: live(DELAYED, "Real-time prices and 1D, longer returns every 15 minutes"),
    bloomberg: ["IMAP", "custom baskets"],
  },
  RRG: {
    summary: "Each name's strength against SPY or another benchmark, plotted against its momentum with weekly trails through the four quadrants. Sector ETFs by default, or your tickers.",
    usage: ["RRG", "RRG NVDA, AAPL, MSFT"],
    keys: [OPEN],
    data: same("Weekly, from daily closes"),
    bloomberg: true,
  },
  HM: {
    summary: "The largest US stocks and ETFs as a treemap sized by the day's move, or by market cap or its square root (assets for ETFs) in its settings, and colored by the day's move.",
    keys: [OPEN],
    data: QUOTES,
    bloomberg: ["IMAP"],
  },
  FXC: {
    summary: "A cross-rate matrix for the major currencies, or for any of 45 chosen in its settings or with --currencies from the command line (gloom fn FXC --currencies USD,ZAR,NGN).",
    data: FX,
    bloomberg: true,
  },
  PERP: {
    summary: "Perpetual funding, open interest and premiums across venues, for crypto and stock, index, commodity and FX contracts: a board, rankings, one asset across venues, and a market's History and Evidence.",
    usage: ["PERP", "PERP BTC", "PERP TSLA"],
    keys: [TABS, OPEN, SEARCH, key("e", "vidence"), key("a", "lert")],
    data: { free: "A fixed preview and any one market's latest values", pro: "Every market, full rankings and stored history; source timestamps retained" },
    access: "preview",
  },
  CRYP: {
    summary: "The top coins by market cap, stablecoins on their own tab, with returns from a day to a year, a 30-day sparkline, volume and market cap.",
    keys: [TABS, OPEN],
    data: same("Real-time where it streams, others every 15 seconds"),
  },
  ETFF: {
    summary: "Daily net flows of the US spot bitcoin and ether ETFs, fund by fund in US$ millions, with the last 5 and 20 days, the running total since launch, and the funds the newest day still waits on.",
    usage: ["ETFF", "gloom fn ETFF --asset eth"],
    keys: [key("1-4", " range"), OPEN_SOURCE],
    data: same("Daily, as each fund reports after the US close"),
  },
  FUT: {
    summary: "Each root's front futures contract (until its stated roll date) and the day's most active month across equity index, equity sectors, volatility (VIX futures, at Cboe's daily settlement), rates, energy, metals, agriculture, livestock and FX with last price, unit and session change, grouped by sector.",
    usage: ["FUT", "FUT VX"],
    keys: [SEARCH, OPEN],
    data: { free: DELAYED, pro: "Real-time for CME Group futures, ICE and VIX delayed" },
    bloomberg: ["GLCO"],
  },
  CTM: {
    summary: "A futures root's listed contracts as a curve against a week and a month ago, with roll yield, contango or backwardation, and each contract's price, open interest and volume. Takes a FUT root, VX or a CME crypto root (BTC, ETH, SOL, XRP), which also shows each contract's premium to spot and annualised basis against the USD pair in the minute of each trade or settlement. Ann Basis = (futures price / spot - 1) × 365 / days to expiry, simple actual/365, with days counted to final settlement. Ann. roll yield is what a long position earns or pays rolling from the front contract into the next, scaled to a year: (front / next - 1) × 365 / days between the two, positive in backwardation and negative in contango. PCTL ranks a figure against its own daily values over the past year, 100 the highest and 0 the lowest: the roll yield and the front spread against theirs, and in the table each contract's price against its own.",
    usage: ["CTM GC", "CTM BTC", "CTM VX"],
    keys: [key("d", "ate"), key("c", "urrent"), STEP],
    data: { free: "Delayed, usually 10 minutes; VIX at settlement", pro: "Real-time for CME Group curves; ICE delayed, VIX at settlement" },
    bloomberg: ["CTM", "CT"],
  },
  FNG: {
    summary: "The CNN Fear & Greed index with its history and each of the seven component indicators.",
    data: same("Through the day, as CNN updates it"),
  },
  COT: {
    summary: "CFTC Commitments of Traders: net positioning by trader class, the change since the report before, and one- and three-year percentiles. Pass a root like CL or BTC (also ETH, MBT, MET, SOL, XRP) for one market, charted under its front-month price where there is one.",
    usage: ["COT", "COT CL", "COT BTC"],
    keys: [key("c", "lass"), key("s", "cope"), SEARCH],
    data: same("CFTC twice a week, out Wednesday and Friday; ICE weekly"),
    bloomberg: true,
  },
  DOE: {
    summary: "The EIA's weekly petroleum and natural gas storage numbers: crude, Cushing and the SPR, gasoline, distillates, jet fuel and propane, refinery runs, trade and demand, and gas storage by region. Each row shows the week's build or draw, the change on a year ago and where it sits in its five-year range; the selected one is charted over the year against the five-year band with a plain read of the numbers.",
    usage: ["DOE", "NGS"],
    data: same("Weekly, on release"),
    bloomberg: true,
  },
  PSD: {
    summary: "World production, use, trade and ending stocks for wheat, corn, soybeans and cotton, by country and latest market year. Season-average price forecasts appear when USDA publishes them. The Crops tab of Commodities & Energy.",
    keys: [TABS],
    data: same("Monthly, as USDA updates the market-year tables"),
    docs: "https://gloom.sh/docs/functions",
  },
  JODI: {
    summary: "Latest monthly crude oil and natural gas balances for countries: production, imports, exports and stocks, and demand for natural gas. The Oil & Gas tab of Commodities & Energy.",
    keys: [TABS],
    data: same("Monthly, as the latest country reports arrive"),
    docs: "https://gloom.sh/docs/functions",
  },
  POWER: {
    summary: "Pro: global power interconnection queues, recorded MW history, completion and withdrawal cohorts, large-load requests and approvals, utility exposure and generation capacity. Open a project for primary evidence and revisions; mapped companies link to DES, FA, G and SPLC.",
    usage: ["POWER", "POWER NEE"],
    keys: [SEARCH, key("o", "pen source"), key("d", "es"), key("f", "a"), key("g", "raph"), key("s", "plc"), key("c", "ompute"), key("t", "BO")],
    data: { free: "Three rows per section; limited history", pro: "Snapshots as public registers update; coverage by region" },
    access: "preview",
  },
  GPU: {
    summary: "What GPUs rent for in USD per GPU-hour. Without a GPU: Gloom's daily index of every GPU, on demand and on spot, with like-for-like moves and years of history. With one: its Pro list, spot, reserved and marketplace prices by provider, commitment rates by length, dated price changes, hourly availability and related equities.",
    usage: ["GPU", "GPU H100", "GPU B200"],
    keys: [key("t", "BO")],
    data: { free: "The index with its last 30 days; three board rows or the latest of one GPU", pro: "Hourly asks and AWS spot; other published prices every 6 or 24 hours; the index daily at 20:00 UTC" },
    access: "preview",
  },
  EPWR: {
    summary: "Day-ahead power prices for 32 European markets in EUR/MWh, the EU carbon allowance (EUA) auction price in EUR/tCO2, and European gas storage. Each market shows its latest delivery day, the change on the day before, 7- and 30-day averages, a year ago and where it sits in its 52-week range, with its year charted and its history from 2015; the EUA shows its latest auction day, how the auction was covered, and its auctions since 2020. EPWR GAS shows the EU and each member state's storage as of its latest gas day: % full, TWh, injection and withdrawal in GWh/day, against a year ago and the five-year range, with the year charted against last year and that range. The Prices tab of POWER.",
    usage: ["EPWR", "EPWR DE", "EPWR UK", "EPWR EUA", "EPWR GAS", "EPWR GAS DE"],
    keys: [key("o", "pen Ember or GIE AGSI+"), key("g", "raph"), key("c", "arbon")],
    data: same("Daily; each market as of its latest published delivery day, usually a few days back; the EUA on each auction day; gas storage by gas day, published each evening, the latest day estimated until confirmed"),
    docs: "POWER",
  },
  NGS: {
    summary: "Lower 48 working gas in storage and each region's, the week's injection or withdrawal against a year ago and the five-year average, charted over the year. The Gas Storage tab of DOE.",
    data: same("Weekly, on release"),
    docs: "DOE",
  },
  VIX: {
    summary: "Daily VIX tenor closes, the term structure and whether it is in contango or inverted, with the cross-asset volatility board beside it.",
    keys: [key("v", "iew"), STEP],
    data: DAILY_CLOSES,
  },
  VOLS: {
    summary: "Volatility indices across assets on one board: the VIX term, VVIX, SKEW, MOVE, and index, commodity and emerging-market vol, each with its one-year percentile.",
    keys: [key("v", "iew"), STEP],
    data: DAILY_CLOSES,
    bloomberg: true,
  },
  HILO: {
    summary: "A live count of US stocks printing new session highs and lows over 30-second, one-minute and five-minute windows.",
    keys: [OPEN],
    data: US_SCANNER,
  },
  SCAN: {
    summary: "Your own intraday scan of US stocks over all listings, an index, a sector or a watchlist: moves over the last minutes, volume spikes against the average pace, new session highs and lows, VWAP crosses and gaps, above price, market cap and volume floors. Matches refresh through the session, and new ones can alert.",
    keys: [TABS, OPEN, key("a", "dd condition"), key("s", "ave scan")],
    data: US_SCANNER,
  },
  FLOW: {
    summary: "Sweeps, blocks and large premium prints, and the session's net premium tide.",
    usage: ["FLOW", "FLOW NVDA"],
    keys: [TABS, OPEN],
    data: pro(REAL_TIME),
    bloomberg: true,
  },
  HALT: {
    summary: "Current and recent US trading halts with the reason code and resumption times.",
    keys: [key("f", "ilter")],
    data: same("As posted, reread every refresh interval (30 minutes by default)"),
  },
  IPO: {
    summary: "Upcoming and recently listed IPOs in the US, Asia-Pacific and Europe, with offer price in local currency, deal size in dollars and first-day return.",
    usage: ["IPO", "IPO Klarna"],
    keys: [TABS, SEARCH],
    data: same("Daily"),
    bloomberg: true,
  },
  MAP: {
    summary: "Trading venues around the world with open or closed status, local time and time to the next session change. Layers add ships, chokepoints, ports, pipelines, fields, LNG terminals and airports to the same map, each with a table of what is in view and the companies it links to.",
    usage: ["MAP", "MAP ships", "MAP energy", "MAP air", "MAP ports"],
    keys: [SEARCH, key("d", "es"), key("m", " pan map"), key("+", " zoom in")],
    data: same("Venues live from exchange calendars; ships live, chokepoints and ports daily, the rest reference data"),
  },
  CHOKE: {
    summary: "Daily vessel transits through the main shipping chokepoints charted together, or one of them by name, as series you can mix with anything else in G.",
    usage: ["CHOKE", "CHOKE SUEZ"],
    keys: CHART_KEYS,
    data: same("Daily"),
  },

  // Macro and rates
  ECO: {
    summary: "Upcoming releases and central bank events with impact, country, actual, forecast and prior.",
    usage: ["ECO", "gloom fn ECO --country CN --from 2026-10-30 --search PMI --csv (same export as gloom econ)"],
    keys: [SEARCH, key("f", " impact"), key("c", " region"), OPEN],
    data: ON_RELEASE,
    bloomberg: ["ECO", "WECO"],
  },
  ECST: {
    summary: "Inflation, labour, growth, housing and rates indicators with the latest print, the prior, and a chart against their own history.",
    usage: ["ECST", "ECST cpi-yoy"],
    keys: [SEARCH],
    data: ON_RELEASE,
    bloomberg: true,
  },
  CPI: {
    summary: "The US consumer price index by component: food, energy, core goods, shelter and services ex shelter, each with its weight, the month's change, three- and six-month annualised rates, the change on a year ago and its contribution in points to the headline. The selected row is charted month by month against the headline with a plain read of the numbers; the header gives the next release.",
    usage: ["CPI", "CPI shelter", "ECAN"],
    data: same("Monthly, on release"),
    bloomberg: ["ECAN"],
  },
  CBR: {
    summary: "Policy rates for the G20 central banks, the SNB, Norges Bank, the Riksbank and the RBNZ with the last move, its date and a one-year percentile; open one for its history.",
    keys: [OPEN, OPEN_SOURCE],
    data: same("As each bank publishes, can lag a few days"),
    bloomberg: ["CENB", "CBRT"],
  },
  GC: {
    summary: "The US Treasury curve with the table of maturities, for today or any past date, against a week and a month ago.",
    usage: ["GC", "GC 2025-06-30"],
    keys: [key("d", "ate"), key("c", "urrent"), STEP],
    data: same("Daily close, published the next day"),
    bloomberg: true,
  },
  WIRP: {
    summary: "The fed funds rate priced for each upcoming FOMC meeting from futures, against a week and a month ago and the Fed's projections, with per-meeting probabilities.",
    keys: [TABS, STEP],
    data: same("Futures delayed, usually 10 minutes"),
    bloomberg: ["WIRP", "FFIP"],
  },
  CRD: {
    summary: "ICE BofA option-adjusted spreads: US investment grade and high yield by rating, euro high yield, and emerging markets and Asia corporates, with the day's change.",
    usage: ["CRD", "CRD --region euro", "CRD --region asia,em"],
    keys: [OPEN],
    data: same("Daily close, published the next day"),
    bloomberg: true,
  },
  AUCT: {
    summary: "Bill, note, bond and TIPS auction results: high rate (a bill's investment rate, with its discount rate), the stop-out's spread against the published average (the median from Nov 1998), bid-to-cover, indirect, direct and dealer takedown and size, with the auctions announced next. The after view ranks each auction's B/C, indirect and dealer share against its tenor's last 24 and gives the Treasury yield's move 1, 5 and 20 sessions later. Searchable by benchmark (10Y) or CUSIP; history reaches back to 1979 (--history-days all). --market hk lists Hong Kong's EF Bills, EF Notes and Government Bond tenders from HKMA's Open API (Source: HKMA; published monthly): issue date, tenor, average accepted yield, B/C and size.",
    usage: ["AUCT", "AUCT 10Y", "AUCT 91282CRF0", "AUCT 7Y --history-days 3650 --view after --sort btc-pctl", "AUCT --market hk", "AUCT HKGB 10Y"],
    keys: [SEARCH, key("f", "ilter"), OPEN],
    data: same("Daily, after each auction"),
    bloomberg: true,
  },
  FI: {
    summary: "A single workspace for credit markets, issuer debt, corporate bonds, Treasury auctions and debt, and primary dealer positions.",
    keys: [TABS],
    data: same("As each market publishes"),
  },
  TRACE: {
    summary: "Recent corporate and agency bond sales with issuer, coupon, price, yield, and grade. Add an issuer to narrow the tape.",
    usage: ["TRACE", "TRACE Ford"],
    keys: [SEARCH],
    data: same("As trades are published"),
  },
  DTS: {
    summary: "US Treasury daily operating cash and debt held by the public, with recent business days for debt.",
    keys: [TABS],
    data: same("Daily, as Treasury publishes"),
  },
  PDLR: {
    summary: "Weekly primary dealer net positions with history, by sector and Treasury tenor (bills, coupons, TIPS, FRN), and settlement fails.",
    keys: [TABS],
    data: same("Weekly, as published"),
  },
  BTMM: {
    summary: "Funding rates (SOFR, EFFR, IORB), Treasury bill yields and their curve, and Fed liquidity from reserves to the reverse repo, each with its one-year percentile.",
    keys: [TABS, OPEN, STEP],
    data: same("Daily as published, the Fed's balance sheet weekly"),
    bloomberg: true,
  },
  CDS: {
    summary: "Single-name corporate CDS from DTCC public dissemination. CDS alone lists the issuers traded in the last 5 days with trade count, last trade, 5Y spread and its 1W and 1M moves through the roll while the level is current, to rank them by (`fn CDS --sort 1m`); past 2,000bp a name is quoted in points upfront (`57.6 pts`), moves too, and ranks after the bp names; with a ticker or issuer, its 5Y spread (level, date, 1W and 1M change, range), its trades and, in `fn`, its daily levels (`fn CDS F --csv --section daily`).",
    usage: ["CDS", "CDS F", "gloom fn CDS --sort 1m", "gloom fn CDS F --csv --section daily"],
    keys: [OPEN, STEP],
    data: { free: "The latest 5Y level of a company you name, and three issuers", pro: "Every issuer, trades, moves and daily history, delayed" },
    access: "preview",
    bloomberg: ["CDS", "CDSW"],
  },
  CDX: {
    summary: "CDX IG, HY and EM with iTraxx Main and Crossover on the run: the 5Y level, 1D, 1W and 1M moves, 1Y percentile and the day's print count. IG and iTraxx in spread, HY and EM in price. Naming an index opens the board on it, and `fn` adds its daily history. Sovereign CDS is the other tab.",
    usage: ["CDX", "CDX XOVER"],
    keys: [TABS, OPEN],
    data: { free: "Three indexes' latest levels", pro: "Every index with moves, ranks and daily history, delayed" },
    access: "preview",
    bloomberg: true,
  },
  SOVR: {
    summary: "The CDS pane on Sovereign: 5Y CDS ranked by the month's move, beside the local currency's move against the dollar, with each country's year of history. Naming a country opens the board on it.",
    usage: ["SOVR", "SOVR Brazil"],
    keys: [TABS, OPEN],
    data: { free: "Three countries' latest levels", pro: "Every country with moves, ranks and daily history, delayed" },
    access: "preview",
    bloomberg: ["SOVR", "WCDS"],
  },
  YAS: {
    summary: "Price a fixed-coupon bond from a yield, or solve the yield from a price: accrued interest, duration, convexity, DV01, spread to Treasuries and cash flows.",
    keys: [key("e", "dit"), key("m", "ode"), key("f", "requency"), key("d", "ay count")],
    data: same("Treasury curve at the daily close"),
    bloomberg: true,
  },
  VAL: {
    summary: "Whole-market valuation ratios against their own history, with zones and trend deviation.",
    usage: ["VAL", "VAL buffett"],
    keys: [SEARCH],
    data: same("Monthly or quarterly, as each series publishes"),
  },

  // Ownership and filings
  SEC: {
    summary: "Recent SEC filings for a ticker with form type and date; open any of them inline. US equities.",
    usage: ["SEC AAPL"],
    keys: [OPEN, OPEN_SOURCE],
    data: AS_FILED,
    bloomberg: ["CF"],
  },
  ETF: {
    summary: "A US-listed fund's facts, a leveraged or inverse fund's daily objective and a bond fund's SEC yield, yield to worst and duration among them, then its own SEC filings: registration statements and prospectus updates, shareholder reports, N-CEN and N-PORT reports. Open any of them inline. "
      + "--tax-rate 40.8 adds a muni fund's tax-equivalent yield and muni/Treasury ratio, as DVD does.",
    usage: ["ETF SPY", "ETF MUB --tax-rate 40.8"],
    keys: [OPEN, OPEN_SOURCE],
    data: AS_FILED,
  },
  TRIAL: {
    summary: "Clinical studies by condition, drug, or sponsor, with status, phase, and enrollment. Open the study record.",
    usage: ["TRIAL", "TRIAL semaglutide"],
    keys: [SEARCH, OPEN],
    data: same("As studies are posted"),
  },
  CLTR: {
    summary: "SEC staff comment letters and company responses, newest first. Search their text, or type a ticker for one company's letters, and open a letter to read it.",
    usage: ["CLTR", "CLTR revenue recognition", "CLTR AAPL"],
    keys: [SEARCH, OPEN],
    data: AS_FILED,
  },
  FDA: {
    summary: "FDA drug and device adverse event reports and drug recalls, by drug, device or firm name. A report is what someone observed, not proof the product caused it.",
    usage: ["FDA", "FDA metformin", "FDA insulin pump"],
    keys: [SEARCH, OPEN],
    data: same("As FDA updates each dataset; drug reports quarterly"),
  },
  HDS: {
    summary: "Institutional holders as a table (value, shares, change, percent held) or as an ownership treemap, and the 13D/G tab: 13D and 13G beneficial owners over 5%, activists and passive stakes, with percent of class, its change and each filer's 13F move.",
    usage: ["HDS NVDA", "HDS CAR"],
    keys: [TABS, OPEN, key("o", "pen 13F or filing")],
    data: same("13F quarterly as filed; 13D and 13G as filed"),
    bloomberg: true,
  },
  CCASS: {
    summary: "Hong Kong CCASS broker custody holdings, Top-5 and Top-10 concentration, Stock Connect Southbound share, and 1D/5D/30D participant shifts for HKEX equities and dual-listed US China ADRs. Opens HDS on its CCASS tab.",
    usage: ["CCASS 0700.HK", "CCASS BABA"],
    keys: [OPEN, key("o", "pen broker"), key("m", "arket scanner")],
    data: same("Daily HKEX settlement custody; historical archive from 2007"),
    docs: "HDS",
  },
  CCASSM: {
    summary: "Hong Kong CCASS market scanner: big participant moves and pre-placement physical share deposits, Top-10 concentration rankings, Stock Connect Southbound flows, and reverse broker portfolio lookup by participant ID. Moves and deposits default to the latest session; pick All history (--all-history) for every session on record.",
    usage: ["CCASSM", "CCASSM deposits", "CCASSM big --all-history", "CCASSM B01955"],
    keys: [TABS, OPEN],
    data: same("Daily HKEX settlement custody; historical archive from 2007"),
  },
  DILU: {
    summary: "Global equity dilution, active SEC S-3/S-3ASR/F-3 shelves with Rule 415 3-year expiry, Form S-3 I.B.6 baby-shelf 1/3 cap, 424B5/424B7 ATM and equity offerings, Form 144 proposed insider sales with 10b5-1 dates, IPO lock-ups, and HKEX CCASS pre-placement physical deposits.",
    usage: ["DILU MSTR", "DILU NVDA", "DILU 0700.HK", "DILU"],
    keys: [TABS, OPEN, OPEN_SOURCE],
    data: same("SEC EDGAR S-3/F-3/424B5/Form 144 filings as filed; HKEX CCASS daily deposits"),
  },
  CBBC: {
    summary: "Hong Kong HKEX Callable Bull/Bear Contract (CBBC) knock-out call-level street map, bull/bear ratios, equivalent HSI futures delta, heavy kill zones, and top individual contracts for HSI, HSTECH and HKEX equities.",
    usage: ["CBBC HSI", "CBBC HSTECH", "CBBC 0700.HK"],
    keys: [TABS, OPEN],
    data: same("Daily HKEX CBBC trading summaries and mandatory call events"),
    docs: "OPX",
  },
  "13F": {
    summary: "Institutional 13F filings by fund, ticker or CIK with estimated long-book performance, holdings and filing history. Option values are underlying notional.",
    usage: ["13F", "13F Berkshire"],
    keys: [SEARCH, OPEN, key("f", "iling")],
    data: same("Quarterly, as filed"),
    bloomberg: true,
  },
  INS: {
    summary: "Insider buys, sells, awards and gifts from Form 4 filings, with insider name, size and price. US equities. Alone it ranks the companies whose insiders are buying, or selling, in the open market, with why, filtered by role, size, cluster, new or exited positions and market cap.",
    usage: ["INS NVDA", "INS"],
    keys: [OPEN, key("f", "ilter")],
    data: AS_FILED,
    bloomberg: true,
  },
  CG: {
    summary: "Newly disclosed House and Senate periodic transaction reports: member, ticker, side, amount band and filing lag. Returns are hindsight price moves.",
    usage: ["CG", "CG NVDA"],
    keys: [key("f", "ilters"), key("m", "ember"), key("t", "icker"), OPEN],
    data: same("As disclosed, up to 45 days after the trade"),
  },

  // Run a workspace
  PF: {
    summary: "Your portfolio or watchlist with latest quotes, market value, P&L, weights of the total with cash, and sparklines. With target weights set, each holding adds its target, drift and the trade that rebalances it; broker-synced and manual positions sit in the same table.",
    usage: ["PF", "PF Family"],
    keys: [key("a", "dd"), OPEN, key("s", " grid"), key("t", "arget weight"), key("Shift+T", " clear target"), TABS, COLUMNS],
    data: QUOTES,
    docs: "https://gloom.sh/docs/portfolio",
  },
  PORT: {
    summary: "Benchmark-relative risk, factor betas, and index, rate and VIX stress shifts for a portfolio. The Overview view in pane settings has P&L, Sharpe, beta and sector allocation.",
    keys: [TABS, key("p", "ortfolio"), key("i", "mport evidence")],
    data: live("Daily closes; live values 15 minutes delayed", "Daily closes; live values real-time"),
    bloomberg: true,
  },
  MARS: {
    summary: "Market risk for a portfolio: benchmark-relative risk, factor betas and stress shifts. The Risk view of PORT.",
    keys: [TABS, key("p", "ortfolio"), key("i", "mport evidence")],
    data: live("Daily closes; live values 15 minutes delayed", "Daily closes; live values real-time"),
    bloomberg: true,
    docs: "PORT",
  },
  ALRT: {
    summary: "Your price alerts with current price, distance to target and trigger state, plus alerts on earnings, CPI and FOMC dates, filings and 13F, news keywords, analyst changes, 52-week highs and lows, unusual volume, short interest, insider and congress trades, catalysts, IV spikes, options flow and perps.",
    keys: [key("a", "dd alert"), key("e", "dit"), key("d", "elete"), key("m", "re-arm", "Re-arm"), key("n", "ext level")],
    data: QUOTES,
    bloomberg: true,
  },
  SA: {
    summary: "Creates an alert from a symbol, a condition (above, below, crosses, or >, <, x) and a target price.",
    usage: ["SA NVDA above 240"],
    bloomberg: ["ALRT"],
  },
  AW: {
    summary: "Adds a ticker to the active watchlist.",
    usage: ["AW NVDA"],
  },
  AP: {
    summary: "Adds a ticker to a manual portfolio, with optional shares, average cost and currency. Set Portfolio Position changes it later.",
    usage: ["AP NVDA"],
  },
  RW: {
    summary: "Removes a ticker from the active watchlist.",
    usage: ["RW NVDA"],
  },
  RP: {
    summary: "Removes a ticker and its positions from the active portfolio.",
    usage: ["RP NVDA"],
  },
  NOTE: {
    summary: "A general-purpose notes pane. Ticker notes live in the research pane; this one is for anything else.",
    keys: [key("n", "ew"), key("t", "itle"), key("d", "elete")],
  },
  THESIS: {
    summary: "Your theses and your teams', those needing a ruling first: kill conditions, catalysts, and conviction against position size. THESIS NVDA opens or starts one.",
    usage: ["THESIS", "THESIS NVDA"],
    keys: [SEARCH, key("n", "ew"), key("Enter", " start thesis")],
  },
  VIEW: {
    summary: "A table built from any data function, like MOST or RV, with your own columns, filters and sort. Ask Gloom writes the spec or you paste the JSON.",
    usage: ["VIEW", "VIEW <spec JSON>"],
    keys: [OPEN, key("t", "eam publish")],
    data: same("As fresh as the function it reads"),
    bloomberg: ["BQL"],
  },

  // Cloud and brokers
  CHAT: {
    summary: "Channels for equities, options, macro, crypto and more, with replies and mentions. Opens the preferred channel or a named one.",
    usage: ["CHAT", "CHAT macro"],
    keys: [key("i", " compose"), key("Enter", "reply"), key("n", "ew channel")],
    bloomberg: ["IB"],
  },
  DM: {
    summary: "Opens an existing direct message or starts a direct or group conversation by username.",
    usage: ["DM @user"],
    bloomberg: ["MSG"],
  },
  TEAM: {
    summary: "The feed, members, invites, channels, private names and settings of your teams, which share layouts, lists, notes, theses, views and chat. TEAM new creates one; TEAM invite link makes a link that adds people.",
    usage: ["TEAM", "TEAM new", "TEAM invite link"],
    keys: [key("n", "ew team"), key("i", "nvite"), key("c", "hat")],
  },
  FOCUS: {
    summary: "Narrows the workspace to one team, personal only, or everything: other tabs fold away and new notes and lists default to the focus.",
    usage: ["FOCUS personal", "FOCUS all"],
  },
  TBO: {
    summary: "Data center and semiconductor supply chain intelligence: a board of AI buildout themes sized by market cap and coloured by median 1Y return, each theme's companies, sites and intel, with limited free data and full access with TheBuildout Pro.",
    keys: [TABS, key("←/→", " theme"), OPEN, key("s", "tar")],
    data: same("Intel 72 hours delayed without TheBuildout Pro"),
  },
  TBOC: {
    summary: "One company in TheBuildout: its power and hosting deals, suppliers and customers as a flow, its sites, hiring by site and the signals that name it. Linked to TBO, it follows the company under the cursor.",
    usage: ["TBOC MSFT", "TBOC MSFT --tab signals"],
    keys: [TABS, OPEN],
    data: same("Signals 72 hours delayed and no hiring by site without TheBuildout Pro"),
  },
  ACM: {
    summary: "Profile, emails, Pro plan, teams and password settings for your Gloom Cloud account.",
    keys: [TABS, key("Ctrl+S", "save")],
  },
  UPGRADE: {
    summary: "Opens Pro checkout, or the billing portal during a trial; signs you up first when signed out.",
  },
  MCP: {
    summary: "Connects Claude Code, Codex, Cursor or any MCP client to Gloom's research tools: the command to copy, or a key to create.",
    keys: [key("c", "opy"), key("←/→", " client"), key("k", "ey")],
    docs: "https://gloom.sh/docs/mcp",
  },
  BR: {
    summary: "Broker profiles, account sync and connection status. Every broker is a plugin you install first.",
    keys: [key("a", "dd"), key("c", "onnect"), key("s", "ync"), key("e", "dit")],
  },
  BUY: {
    summary: "Open the shared Trade ticket with a buy quantity and optional limit price. Focus starts on Review; choose an account and review the broker preview before confirming.",
    usage: ["BUY AAPL 10", "BUY AAPL 10 150.25"],
    keys: [key("r", "eview"), key("o", "rders")],
    data: same("Broker account and quote"),
    docs: "BR",
  },
  SELL: {
    summary: "Open the shared Trade ticket with a sell quantity and optional limit price. Focus starts on Review; holdings and broker capabilities are checked before confirmation.",
    usage: ["SELL AAPL 10", "SELL AAPL 10 350.25"],
    keys: [key("r", "eview"), key("o", "rders")],
    data: same("Broker account and quote"),
    docs: "BR",
  },
  ORD: {
    summary: "Open orders and recent activity for a selected broker profile and account. Review a modification or confirm cancellation from an open order; uncertain outcomes require reconciliation before another action.",
    keys: [key("m", "odify"), key("c", "ancel")],
    data: same("Broker account snapshot"),
    docs: "BR",
  },

  // Layouts and settings
  GL: {
    summary: "Arranges every open window into one tiled layout.",
  },
  LAY: {
    summary: "Browse saved and published layouts, switch between them, or add one to your workspace.",
    keys: [key("o", "pen"), key("a", "dd layout"), key("n", "ew"), SEARCH],
    bloomberg: ["BLP"],
  },
  DESK: {
    summary: "Adds a ready-made desk as a new layout tab: equities, options, futures and commodities, rates and credit, FX and macro, or active trading.",
    usage: ["DESK", "DESK options"],
  },
  LMA: {
    summary: "Float panes or return them to the layout, swap, remove and save panes and layouts.",
    usage: ["LMA", "LMA float"],
  },
  WIN: {
    summary: "Moves or resizes the focused window from the keyboard, for terminals where the mouse is not an option.",
    usage: ["WIN move", "WIN resize"],
  },
  PS: {
    summary: "Opens the settings form for whatever pane is focused.",
  },
  PL: {
    summary: "What Gloom is made of: switch built-ins on and off, one by one or by applying a starter pack, and install plugins from GitHub.",
    keys: [key("e", "nable"), key("a", "pply pack"), key("i", "nstall"), SEARCH],
  },
  TH: {
    summary: "Switches between the bundled themes, light and dark, with a live preview. On the desktop and web it also picks the style, Flat or Raised, whatever the theme.",
    usage: ["TH", "TH amber", "TH raised"],
  },
  LANG: {
    summary: "Switches the interface language.",
    usage: ["LANG ja", "LANG auto"],
  },
  "FONT+": {
    summary: "Increases the app-wide font size. FONT- decreases it.",
  },
  "FONT-": {
    summary: "Decreases the app-wide font size. FONT+ increases it.",
    docs: "FONT+",
  },
  SB: {
    summary: "Shows or hides the status bar at the bottom.",
  },
  VF: {
    summary: "Turns the flash on quote updates on or off.",
  },
  CR: {
    summary: "Cycles terminal chart rendering between Auto, Kitty graphics and Braille.",
  },
  CONN: {
    summary: "Live request and socket health for every connection the app keeps.",
    keys: [key("s", "ort"), OPEN],
  },
  CHG: {
    summary: "Version history and release notes inside the app.",
    keys: [OPEN],
  },
  ROADMAP: {
    summary: "What is being built, what is planned and what shipped, with each item's votes, and the Changelog in a second tab. Pro members vote on what is building or planned, once per item, and can take the vote back.",
    keys: [TABS, OPEN, key("v", "ote")],
  },
  HELP: {
    summary: "Help and the function reference. HELP with a function opens its card, F1 opens the focused pane's, and HELP HELP reaches support.",
    usage: ["HELP", "HELP OMON", "HELP HELP"],
    keys: [TABS, key("s", "end feedback")],
    bloomberg: true,
  },
  DOCS: {
    summary: "The docs and Academy lessons, searchable, inside the app. The ? on a pane opens that pane's entry; Back returns to where you were.",
    usage: ["DOCS", "DOCS OMON", "DOCS options chain"],
    keys: [SEARCH, OPEN, key("o", "pen in browser")],
  },
  FB: {
    summary: "A message and an optional screenshot, sent with scrubbed logs and app details; works signed out. FEEDBACK and BUG open it too.",
  },
  QUIT: {
    summary: "Quit Gloom from the command bar. EXIT does too; the browser app, which cannot close its tab, does not list it.",
  },
});
