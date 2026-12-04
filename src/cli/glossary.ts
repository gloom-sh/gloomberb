import { cliStyles, cliTerminalWidth, renderDefinitions, renderSection, wrapText } from "../utils/cli-output";
import { escapeRegExp } from "../utils/format";

/**
 * Plain-words meanings of the rates, auction, credit and bond yield, energy, perpetual-futures, portfolio, portfolio risk (beta, R², VaR, HHI),
 * fund, bond fund (SEC yield, tax-equivalent yield, muni/Treasury ratio), short interest, quote-board, futures (basis, contango, roll yield), VIX curve (term structure, 3M/30D, VVIX), CFTC positioning (COT trader classes, net % of open interest), depositary receipt (ADR ratio, premium, implied FX, the peso's CCL and MEP rates) and economic-calendar terms the functions
 * show in their rows, headers and footers.
 * `catalog glossary` lists them, `catalog explain <term>` prints one, and
 * `fn <function> --explain` and `portfolio show --explain` follow a report with
 * the ones it shows. Only terms a pane or report actually prints belong here.
 */
export interface GlossaryEntry {
  term: string;
  /** The abbreviation a table heads the column with, printed beside the term: `B/C`. */
  short?: string;
  /** Other names a reader may look it up by: `stop-out` for the high yield. */
  aliases: readonly string[];
  /**
   * Other names for what the functions that show it cover, which find those
   * functions as the term and its abbreviation do (`expected shortfall` for
   * MARS and PORT); the aliases only look the term up. Looked up as aliases are.
   */
  finds?: readonly string[];
  /** The functions that show it, by the token `fn` takes. */
  functions: readonly string[];
  /**
   * The labels a report prints when it shows the term, matched whole and
   * case-sensitively by `--explain`; the term and its abbreviation by default.
   * A row type can stand for it: an AUCT Note row's rate is a high yield.
   */
  shown?: readonly string[];
  /**
   * The labels one function prints it under, in place of `shown` for that
   * function: TRACE heads its yield to worst column `Yield`, a word DVD and ETF
   * print in other yields.
   */
  shownBy?: Readonly<Record<string, readonly string[]>>;
  /**
   * Terms a reader looking this one up wants beside it, by their `term`:
   * looking up when-issued prints the tail it is measured against too.
   */
  related?: readonly string[];
  /** One or two plain sentences. */
  definition: string;
}

export const GLOSSARY: readonly GlossaryEntry[] = [
  // Treasury auctions (AUCT).
  {
    term: "Bid-to-cover", short: "B/C", aliases: ["btc", "cover ratio", "auction cover"], functions: ["AUCT", "EPWR"],
    shown: ["Bid-to-cover", "B/C", "Cover"],
    definition: "What bidders asked for over what was sold: dollars bid for every dollar of securities the Treasury sold, or, as an EUA auction's Cover, "
      + "allowances bid for over allowances on offer (2.09x is bids for about twice the volume). A higher ratio means more demand.",
  },
  {
    term: "Indirect", aliases: ["indirect bidders", "indirect bid", "indirect share"], functions: ["AUCT"],
    definition: "The share of the competitive award won by indirect bidders, who bid through a dealer or broker. "
      + "They include foreign central banks, so a high share reads as strong outside demand.",
  },
  {
    term: "Direct", aliases: ["direct bidders", "direct bid", "direct share"], functions: ["AUCT"],
    definition: "The share of the competitive award won by direct bidders, who bid for their own account straight to the Treasury.",
  },
  {
    term: "Dealer", aliases: ["primary dealer", "primary dealers", "dealers", "dealer share", "dealer takedown", "takedown"],
    functions: ["AUCT"], shown: ["Dealer", "Primary dealer"],
    definition: "The share of the competitive award left to the primary dealers, the banks that must bid at every auction. "
      + "Indirect, direct and dealer add up to 100%, so a high dealer share reads as weak demand.",
  },
  {
    term: "Competitive", aliases: ["competitive bids", "noncompetitive"], functions: ["AUCT"],
    definition: "Bids that name the yield the bidder will accept; they set the auction result. Noncompetitive bids take whatever that result is.",
  },
  {
    term: "High yield", aliases: ["stop-out", "stop-out yield", "stop-out rate", "high rate"], functions: ["AUCT"],
    shown: ["High yield", "Note", "Bond", "TIPS"],
    definition: "The highest yield the Treasury accepted at a note, bond or TIPS auction, also called the stop-out yield. "
      + "Every winning bid is filled at it; for TIPS it is a real yield.",
  },
  {
    term: "Stop-out vs median", aliases: ["stop-out vs med", "vs med", "stop-out vs average", "stop-out vs avg", "vs avg"], functions: ["AUCT"],
    shown: ["Stop-out vs median", "Stop-out vs average", "Stop-out vs average/median", "VS MED", "VS AVG", "VS AVG/MED"],
    definition: "The high (stop-out) yield minus the auction's median yield, in basis points; bills compare discount rates. "
      + "Treasury has sold at a single price since November 1998 and publishes the median accepted bid; before, most auctions "
      + "were multiple-price and the figure is the average, so older auctions read stop-out vs average. "
      + "A wider gap means the last accepted bids cleared well above where most of the auction priced.",
  },
  {
    term: "Tail", aliases: ["tailed", "tailing", "auction tail"], functions: ["AUCT"], shown: ["tail"],
    definition: "How far an auction's high yield cleared above the when-issued yield at the 1 pm bid deadline; a tail reads as weak demand. "
      + "AUCT cannot show one, as its source has no when-issued yields, so it shows stop-out vs median instead.",
  },
  {
    term: "When-issued", short: "WI", aliases: ["when issued", "wi yield", "when-issued yield"], functions: ["AUCT"],
    shown: ["when-issued", "When-issued"], related: ["Tail"],
    definition: "Trading in a Treasury security between its announcement and its issue. The when-issued yield at the auction deadline is what a tail is measured against.",
  },
  {
    term: "Investment rate", aliases: ["bill rate", "coupon equivalent", "bond-equivalent yield"], functions: ["AUCT"],
    shown: ["Investment rate", "Bill", "CMB"],
    definition: "A bill's yield at the highest accepted (stop-out) rate, restated as a bond-equivalent yield so it compares with "
      + "note yields. It reads higher than the bill's discount rate.",
  },
  {
    term: "Discount rate", aliases: ["bank discount rate", "high discount rate", "discount yield"], functions: ["AUCT"],
    shown: ["Discount rate"],
    definition: "How a bill is bid and quoted: the discount from face value as an annual rate on a 360-day year. "
      + "The auction's high discount rate is the one its investment rate restates.",
  },
  {
    term: "Auction percentile", aliases: ["b/c percentile", "b/c pctl", "indirect percentile", "dealer percentile", "stop-out percentile", "stop-out pctl"],
    functions: ["AUCT"],
    shown: ["Stop-out pctl", "B/C pctl", "Indirect pctl", "Dealer pctl"],
    definition: "Where an auction's stop-out vs median, bid-to-cover, indirect or dealer share ranks among the previous 24 auctions of the same "
      + "tenor and type, from 0 (the lowest) to 100 (the highest). Blank with fewer than 12 before it.",
  },
  {
    term: "High discount margin", aliases: ["discount margin", "frn margin"], functions: ["AUCT"],
    shown: ["High discount margin", "FRN"],
    definition: "For a floating rate note, the highest spread over the 13-week bill rate the Treasury accepted, in basis points.",
  },
  {
    term: "Median yield", aliases: ["avg/median yield", "average/median yield", "average yield"], functions: ["AUCT"],
    definition: "Half the accepted competitive bids were at or below this yield. Close to the high yield means the bids were tightly bunched.",
  },
  {
    term: "Term", aliases: ["reopening", "reopened", "security term"], functions: ["AUCT"],
    definition: "How long the security runs from issue to maturity. A reopening sells more of an older issue, so its term "
      + "reads short of a round number: 29-Year 10-Month is a reopened 30-year bond.",
  },
  {
    term: "CUSIP", aliases: ["cusip number"], functions: ["AUCT"],
    definition: "The nine-character code that identifies a US security. A reopening repeats the original issue's CUSIP.",
  },
  {
    term: "Bill", aliases: ["t-bill", "t-bills", "tbill", "tbills", "treasury bill", "bills"], functions: ["AUCT", "BTMM"], shown: ["Bill", "bill"],
    definition: "Treasury debt of a year or less, sold below face value with no coupon; the climb back to face value is the interest.",
  },
  {
    term: "Note", aliases: ["treasury note", "notes"], functions: ["AUCT"],
    definition: "Treasury debt that runs 2 to 10 years and pays a fixed coupon every six months.",
  },
  {
    term: "Bond", aliases: ["treasury bond", "bonds", "long bond"], functions: ["AUCT"],
    definition: "Treasury debt that runs 20 or 30 years and pays a fixed coupon every six months.",
  },
  {
    term: "TIPS", aliases: ["treasury inflation-protected securities", "inflation-protected", "linkers"], functions: ["AUCT", "GC"],
    definition: "Treasury Inflation-Protected Securities. Their principal follows US consumer prices, so their yield is a real yield, after inflation.",
  },
  {
    term: "FRN", aliases: ["floating rate note", "floater"], functions: ["AUCT"],
    definition: "A two-year Treasury floating rate note: it pays the 13-week bill rate, reset every week, plus a spread fixed when it is first sold.",
  },
  {
    term: "CMB", aliases: ["cash management bill"], functions: ["AUCT"],
    definition: "Cash management bill: an off-schedule bill the Treasury sells to cover a short-term cash need.",
  },
  // Yield curves (GC).
  {
    term: "Basis point", short: "bp", aliases: ["bps", "basis points"], functions: ["GC", "AUCT", "BTMM", "WIRP"],
    definition: "One hundredth of a percentage point. A yield going from 4.00% to 4.25% has risen 25bp.",
  },
  {
    term: "2s10s", aliases: ["2s10s spread", "twos tens", "curve slope", "inversion", "inverted curve"], functions: ["GC"],
    definition: "The 10-year yield minus the 2-year yield, in basis points. Below zero the curve is inverted: short-term debt pays more than long-term.",
  },
  {
    term: "UST", aliases: ["treasury curve", "us treasury curve", "par yield", "par curve"], functions: ["GC"],
    definition: "The US Treasury par yield curve: for each maturity, the coupon a Treasury priced at face value would pay.",
  },
  {
    term: "Real yield", aliases: ["tips real", "real rate"], functions: ["GC"], shown: ["Real yield", "TIPS real"],
    definition: "A yield after inflation, read from TIPS prices.",
  },
  {
    term: "Breakeven", aliases: ["breakeven inflation", "breakevens", "bei"], functions: ["GC"],
    definition: "The nominal Treasury yield minus the TIPS real yield at the same maturity: the inflation rate at which both pay the same. "
      + "It carries risk and liquidity premia, so it is not a forecast.",
  },
  {
    term: "1Y fwd", aliases: ["forward curve", "forward rate", "one-year forward", "forward"], functions: ["GC"],
    definition: "The curve today's yields price for one year from now. It includes term premia, so it is not a forecast.",
  },
  {
    term: "Zero-coupon yield", aliases: ["zero curve", "spot rate", "spot curve"], functions: ["GC"],
    definition: "The yield of a single payment at that maturity, with no coupons in between. The Gilt curve is a zero-coupon curve.",
  },
  {
    term: "Euro AAA", aliases: ["euro area curve", "aaa curve", "ecb curve"], functions: ["GC"],
    definition: "The ECB's euro area yield curve, built from the bonds of AAA-rated euro area governments.",
  },
  {
    term: "Bund", aliases: ["bunds", "german bund", "german government bond"], functions: ["GC"],
    definition: "A German federal government bond, the benchmark for euro area rates.",
  },
  {
    term: "Gilt", aliases: ["gilts", "uk gilt"], functions: ["GC"],
    definition: "A UK government bond.",
  },
  {
    term: "JGB", aliases: ["jgbs", "japanese government bond"], functions: ["GC"],
    definition: "A Japanese government bond.",
  },
  // When in the day a US 10-year yield is taken: GC and ECST name it beside their date, `quote ^TNX` in its source line.
  {
    term: "Treasury end of day", aliases: ["15:30 et", "treasury close", "treasury cut-off", "dgs10 cut-off", "par curve cut-off", "cut-off"],
    functions: ["GC", "ECST"], shown: ["15:30 ET"],
    definition: "When the Treasury's daily par yield curve is taken: bid-side quotes the New York Fed collects near 15:30 ET. "
      + "GC's US curves and FRED's constant-maturity yields (DGS10, DGS2, DFII10, T10Y2Y) come from it, so they name that time beside their date.",
  },
  {
    term: "^TNX", aliases: ["cboe 10-year yield index", "10-year yield index", "cboe close", "15:00 et close"], functions: ["GC", "ECST"],
    definition: "The Cboe 10-year Treasury yield index, the yield in percent, which closes at 15:00 ET. The Treasury curve and DGS10 are taken "
      + "near 15:30 ET, so a late move can leave the two 10-year yields for one day a basis point or two apart; neither is wrong.",
  },
  {
    term: "Move pctl", aliases: ["move rank", "move percentile", "1d pctl", "1w pctl", "big day"], functions: ["GC", "ECST"],
    shown: ["1D pctl", "1W pctl", "pctl since"],
    definition: "How big a 1D or 1W move was against every move of the same horizon in the series' history, by size in either direction: "
      + "the share of them that were smaller, ties counted half, so 95 is bigger than 95% of them. The year after since (GC: Since) is where that history starts. "
      + "A 1W move is from the last observation on or before the same day a week earlier.",
  },
  // Money markets (BTMM).
  {
    term: "SOFR", aliases: ["secured overnight financing rate", "repo rate"], functions: ["BTMM", "WIRP"],
    definition: "Secured Overnight Financing Rate: the cost of borrowing cash overnight against Treasuries (repo). The main US dollar benchmark rate.",
  },
  {
    term: "EFFR", aliases: ["effective fed funds rate", "effective federal funds rate", "fed funds rate", "fed funds"], functions: ["BTMM", "WIRP"],
    shown: ["EFFR", "effr"],
    definition: "Effective federal funds rate: the typical rate banks pay each other for unsecured overnight loans. The Fed steers it inside its target range.",
  },
  {
    term: "IORB", aliases: ["interest on reserve balances", "interest on reserves"], functions: ["BTMM"],
    definition: "Interest on reserve balances: the rate the Fed pays banks on money they keep at the Fed. It holds fed funds below the top of the target range.",
  },
  {
    term: "OBFR", aliases: ["overnight bank funding rate"], functions: ["BTMM"],
    definition: "Overnight bank funding rate: like EFFR, but also counting the overnight eurodollar borrowing of US banks.",
  },
  {
    term: "Overnight RRP", aliases: ["rrp", "on rrp", "reverse repo", "reverse repurchase"], functions: ["BTMM"],
    definition: "Cash that money funds and others lend the Fed overnight through its reverse repo facility. Falling usage means that cash went elsewhere, often into bills.",
  },
  {
    term: "Treasury account", aliases: ["tga", "treasury general account"], functions: ["BTMM"],
    definition: "The US government's cash account at the Fed. When it grows, money leaves bank reserves.",
  },
  {
    term: "Bank reserves", aliases: ["reserves", "reserve balances"], functions: ["BTMM"],
    definition: "Money banks hold in their accounts at the Fed, as a weekly average.",
  },
  {
    term: "Fed assets", aliases: ["fed balance sheet", "balance sheet", "walcl"], functions: ["BTMM"],
    definition: "Everything the Fed owns, mostly Treasuries and mortgage bonds bought to support the economy.",
  },
  {
    term: "Net liquidity", aliases: ["liquidity"], functions: ["BTMM"],
    definition: "Fed assets minus the Treasury account minus overnight RRP: a rough gauge of the dollars the Fed leaves in markets, not a forecast.",
  },
  // Central bank rates (CBR), in the order its columns run. Pctl 1Y sits between them, shared with BTMM and WIRP.
  {
    term: "Last change", aliases: ["last move", "latest move"], functions: ["CBR"],
    definition: "The latest change in the policy rate, in basis points: up for a hike, down for a cut. The US figure is the move in the midpoint of the target range.",
  },
  {
    term: "Changed", aliases: ["change date", "change observed"], functions: ["CBR"],
    definition: "The date of the latest change: the decision it came from, or, where no decision is on record, the first date the new rate level appears in the data. The last decision under each row is the bank's latest meeting, a hold included.",
  },
  {
    term: "Pctl 1Y", aliases: ["percentile", "1y percentile", "1-year percentile", "pctl"], functions: ["BTMM", "WIRP", "CBR", "CDX", "SOVR", "COT", "CTM"],
    definition: "Where today's value ranks against the past year of the same series: 100 is the highest, 0 the lowest.",
  },
  {
    term: "Status", aliases: ["stale"], functions: ["CBR"],
    definition: "Whether the latest observation is current. Stale means the source observation is delayed or comes from an expired cache, so the rate may have changed since its date; unavailable means the source has none.",
  },
  // US rate path (WIRP).
  {
    term: "FOMC", aliases: ["federal open market committee", "fed meeting", "fomc meeting"], functions: ["WIRP"],
    definition: "The Federal Open Market Committee, which sets the fed funds target range at eight scheduled meetings a year.",
  },
  {
    term: "Target midpoint", aliases: ["target range", "fed funds target", "midpoint"], functions: ["WIRP"],
    shown: ["Target midpoint", "targetLower", "targetUpper"],
    definition: "The middle of the Fed's fed funds target range, the policy rate a meeting decides.",
  },
  {
    term: "Implied rate", aliases: ["implied", "futures implied rate"], functions: ["WIRP"],
    definition: "100 minus a futures price: the rate the contract is priced to settle on. For fed funds futures that is the month's average EFFR.",
  },
  {
    term: "Moves", aliases: ["priced moves", "hikes", "cuts"], functions: ["WIRP"],
    definition: "How many 25bp rate moves are priced by that meeting, counted from today: +1.00 is one hike, -0.50 half a cut.",
  },
  {
    term: "P(move)", aliases: ["move probability", "probability", "odds"], functions: ["WIRP"],
    definition: "The odds of a 25bp move at that meeting alone, read from the step in the implied rate since the meeting before. Above 100% means more than one move is priced.",
  },
  {
    term: "Fed funds futures", short: "ZQ", aliases: ["fed funds contracts", "30-day fed funds"], functions: ["WIRP"],
    shown: ["Fed funds contracts"],
    definition: "CME futures that settle on a month's average EFFR. The meeting path is read from them.",
  },
  {
    term: "SOFR futures", short: "SR3", aliases: ["sofr contracts", "three-month sofr"], functions: ["WIRP"],
    shown: ["SOFR contracts"],
    definition: "CME three-month SOFR futures, settled on SOFR compounded over a quarter. They price rates further out but give no meeting odds.",
  },
  {
    term: "Following-month", aliases: ["following-month method"], functions: ["WIRP"],
    shown: ["following-month"],
    definition: "A meeting's rate read from the next month's fed funds contract, when that month holds no other meeting.",
  },
  {
    term: "Monthly-weighted", aliases: ["monthly-weighted method", "calendar weighting"], functions: ["WIRP"],
    shown: ["monthly-weighted"],
    definition: "A meeting's rate read from its own month's contract by weighting the days before and after it, when the next month holds another meeting.",
  },
  // Energy futures (FUT, CTM).
  {
    term: "TTF", aliases: ["title transfer facility", "dutch ttf", "dutch gas", "european gas", "eu gas"], functions: ["FUT", "CTM"],
    shown: ["TTF", "Dutch TTF Gas"],
    definition: "Title Transfer Facility, the Dutch gas hub whose price is Europe's gas benchmark. Its futures quote in euros per MWh.",
  },
  {
    term: "Henry Hub", aliases: ["henry hub gas", "us gas", "nymex natural gas"], functions: ["FUT", "CTM"],
    definition: "The Louisiana gas hub NYMEX natural gas (NG) delivers at, the US gas benchmark. It quotes in dollars per MMBtu.",
  },
  {
    term: "MWh", aliases: ["megawatt-hour", "megawatt hour", "eur/mwh", "mwh vs mmbtu"], functions: ["FUT", "CTM"],
    definition: "Megawatt-hour, the energy unit European gas and power are priced in. 1 MWh is about 3.412 MMBtu.",
  },
  {
    term: "MMBtu", aliases: ["million btu", "million british thermal units", "usd/mmbtu", "mmbtu vs mwh"], functions: ["FUT", "CTM"],
    definition: "Million British thermal units, the unit US gas is priced in. A TTF price in EUR/MWh divided by 3.412 is EUR/MMBtu, comparable to NG once in dollars.",
  },
  {
    term: "EUA", aliases: ["eu allowance", "eu allowances", "eu ets", "carbon allowance", "carbon allowances", "eu carbon"], functions: ["EPWR"],
    definition: "EU Allowance: the right to emit one tonne of CO2 under the EU Emissions Trading System, priced in euros per tonne.",
  },
  {
    term: "1Y range", aliases: ["52-week range", "52w range", "52w low", "52w high", "in 1y range"], functions: ["EPWR"],
    shown: ["In 1Y range", "52W low", "52W high"],
    definition: "The lowest and highest daily price of the past 52 weeks. In 1Y range places the latest price between them: 0% at the low, 100% at the high.",
  },
  // European gas storage (EPWR GAS).
  {
    term: "Gas day", aliases: ["gas days", "eu gas day"], functions: ["EPWR"], shown: ["Gas day", "gas day"],
    definition: "The day gas storage is counted by, 06:00 to 06:00 Central European time, named by the date it starts; a row's level is the gas in storage at its end. "
      + "Each area is dated by its own latest gas day, so an area whose operators report early can be a day ahead of the EU total.",
  },
  {
    term: "Estimated", short: "est", aliases: ["estimate", "confirmed", "gas storage status"], functions: ["EPWR"], shown: ["estimated", "est"],
    definition: "A gas day the storage operators have not confirmed yet, so its figures may change. The current gas day is always an estimate, "
      + "and the EU total stays estimated while any operator's day is. Confirmed days can still be revised later.",
  },
  {
    term: "5Y range", aliases: ["five-year range", "5-year range", "5y low", "5y avg", "5y high", "5y years", "in 5y range"], functions: ["EPWR"],
    shown: ["5Y low", "5Y avg", "5Y high", "5Y years", "In 5Y range"],
    definition: "The lowest, average and highest % full on the same calendar day in the five years before the gas day's own; 5Y years counts those with a reading, "
      + "fewer where history is short. In 5Y range places the day between that low (0%) and high (100%), and says below or above outside it.",
  },
  {
    term: "Front month", aliases: ["front-month", "front contract", "continuous contract", "front-month contract", "most active", "most active contract"],
    functions: ["FUT", "CTM"], shown: ["most active"],
    definition: "The nearest contract still trading, which is the one about to expire. A continuous symbol (CL=F) and the first generic (CL1), "
      + "and FUT with them, stay on it until a stated roll date: one business day before its last trade for most roots (before first "
      + "notice where delivery notices come first), two for WTI crude and Henry Hub gas so their mini and micro contracts roll with them, "
      + "six for equity index and currency futures, none for VX. `quote` prints the date. "
      + "The most active contract is a separate reading: the one with the most volume on the latest session, which FUT names beside the front.",
  },
  // Perpetual futures (PERP).
  {
    term: "Perpetual", short: "perp", aliases: ["perps", "perpetual future", "perpetual futures", "perpetual swap", "perpetual contract", "perpetual market"],
    functions: ["PERP"],
    definition: "A futures contract with no expiry date, so a position can be held for as long as its margin lasts. "
      + "The funding rate keeps its price close to the asset it tracks.",
  },
  {
    term: "Funding rate", aliases: ["funding", "funding payment", "funding fee", "funding 8h", "funding apr", "apr"], functions: ["PERP"],
    shown: ["Funding %/int", "Funding 8h", "Paid %/int", "APR %"],
    definition: "A regular payment between the two sides of a perpetual contract, set to pull its price toward the asset's. "
      + "Positive means longs pay shorts, negative means shorts pay longs, so a basis trade (long spot, short the perpetual) collects it when positive. "
      + "APR % is the current rate times the payments a year at the market's own interval (1h rate × 24 × 365, 8h rate × 3 × 365): "
      + "a simple annualisation of the rate now, not funding actually paid.",
  },
  {
    term: "Open interest", short: "OI", aliases: ["open interest usd"], functions: ["PERP", "COT"],
    definition: "The contracts that are open and not yet closed, counting each buyer and seller pair once: COT counts them, PERP gives their value, usually in dollars. "
      + "It rises as new positions open and falls as they close.",
  },
  {
    term: "Premium", aliases: ["mark premium"], functions: ["PERP"],
    definition: "How far a perpetual's price sits above or below the reference price it tracks, as a percent. "
      + "Positive means buyers are paying up for the contract; funding pulls it back toward zero.",
  },
  // Stablecoins (CRYP --list stablecoin).
  {
    term: "Off peg", aliases: ["off-peg", "peg", "depeg", "de-peg", "peg deviation", "stablecoin peg"], functions: ["CRYP"],
    definition: "How far a stablecoin trades from its peg, in basis points: (price ÷ peg − 1) × 10,000, the peg being $1 for a dollar coin "
      + "and the EUR/USD rate for a euro coin (Peg EUR 1.1194). A coin whose Peg reads USD yield (yield accrues into its price) or USD bond "
      + "(a bond token priced toward a dollar at maturity) has no par to be off, so it shows none.",
  },
  {
    term: "24h low/high", aliases: ["24h low", "24h high", "24-hour low", "24-hour high", "24h range", "low utc", "high utc"], functions: ["CRYP"],
    shown: ["24h low", "24h high", "Low UTC", "High UTC"],
    definition: "A stablecoin's lowest and highest trade over the rolling 24 hours to the board's time, not since midnight, "
      + "with when each traded in UTC (Low UTC, High UTC). A newer price outside them becomes the low or the high.",
  },
  {
    term: "Supply", aliases: ["stablecoin supply", "total supply", "supply 7d", "supply 30d", "supply change"], functions: ["CRYP"],
    shown: ["Supply", "Total supply"],
    definition: "The dollar value of a stablecoin's coins in circulation, from a daily series that ends on the previous day: "
      + "the line above the table gives its as-of date. Supply 7D and Supply 30D are its change over those days, in dollars and in percent; "
      + "supply grows as coins are issued and shrinks as they are redeemed.",
  },
  // DeFi (CRYP --list defi, fn G CAP:crypto:defi-tvl).
  {
    term: "Total value locked", short: "TVL", aliases: ["defi tvl", "value locked", "locked value", "total defi tvl"], functions: ["CRYP"],
    shown: ["TVL", "TVL USD", "Total DeFi TVL"],
    definition: "The dollar value of the tokens held in DeFi protocols' contracts (lending, exchange and yield pools) at the day's prices, "
      + "as DefiLlama counts it. Each deposit counts once: re-deposited receipt or LP tokens, liquid staking, bridges and borrowed amounts "
      + "are left out, so it is less than the protocols listed added up. Each day is that UTC day's close.",
  },
  {
    term: "Share", aliases: ["supply share", "share of supply", "tvl share"], functions: ["CRYP"],
    definition: "A stablecoin's part of all stablecoin supply, in percent, on the same previous-day series as Supply. "
      + "On the DeFi chain list, a chain's part of all value locked.",
  },
  // Portfolio weights and rebalancing (PF, portfolio show).
  {
    term: "Weight", aliases: ["weights", "portfolio weight", "allocation weight"], functions: ["PF"],
    definition: "A holding's share of the portfolio's total value, cash included, in percent. A holding without a price is left out of the total. "
      + "In a book that holds a short, its signed value's share of gross exposure instead, longs plus shorts at their absolute value, so a short weighs negative and cash has no weight.",
  },
  {
    term: "Contribution", aliases: ["contrib", "period contribution", "contribution to return"], functions: ["PF"], shown: ["Contribution", "CONTRIB"],
    definition: "Over a period (portfolio show --from, fn PF --from), a position's P&L between the two closes as a share of the book's value at the start, in percent; "
      + "of its gross exposure instead, longs plus shorts at their absolute value, when the book holds a short. The positions, the FX line and the total add up.",
  },
  {
    term: "Target", aliases: ["target weight", "target weights", "targets", "target allocation"], functions: ["PF"],
    definition: "The weight you want a holding to have, set with portfolio target set. Targets need not add up to 100%; the report says what is unallocated.",
  },
  {
    term: "Drift", aliases: ["allocation drift", "weight drift", "overweight", "underweight"], functions: ["PF"],
    definition: "A holding's weight minus its target, in percentage points: +2.3pp is 2.3 points over its target, -2.3pp under it.",
  },
  {
    term: "Trade", aliases: ["trades", "trade value", "rebalance", "rebalancing", "rebalance trade"], functions: ["PF"],
    definition: "The units to buy (+) or sell (-) to bring a holding to its target at the current price; Trade Value is the same in money. "
      + "Making these trades is rebalancing; they leave out fees, taxes and lot sizes.",
  },
  {
    // Drift prints it after each figure (+2.3pp), never as a word of its own.
    term: "Percentage point", short: "pp", aliases: ["percentage points", "percent points", "ppt"], functions: ["PF", "EPWR"],
    // EPWR heads its columns with it (1D pp, Vs 1Y pp).
    shown: ["Drift", "pp"],
    definition: "The plain difference between two percentages. A 22% weight against a 20% target is 2pp over it, not 10%, "
      + "and gas storage going from 74.31% to 74.46% full is up 0.15pp.",
  },
  // Portfolio risk (PORT, and MARS, which opens it on its risk view): the factor table's betas and fits, the tail loss,
  // the drawdown, the stress scenarios, concentration.
  {
    term: "Beta", aliases: ["betas", "factor beta", "market beta", "beta to spy", "exposure", "factor exposure"], functions: ["GR", "PORT", "MARS"],
    shown: ["beta", "Beta"],
    definition: "How far a basket moves with a factor: a beta of 0.54 to SPY means it rose 0.54% on average for each 1% SPY rose. "
      + "DES uses 1 year of daily price returns vs SPY, the default in GR. GR uses the selected window and second ticker. "
      + "PORT uses 60 daily returns for portfolio factor beta. Read it with R²: a beta from a weak fit says little about an exposure.",
  },
  {
    term: "R²", aliases: ["r-squared", "r squared", "r2", "coefficient of determination", "goodness of fit", "weak fit"], functions: ["PORT", "MARS"],
    definition: "R-squared: the share of a basket's daily moves a factor explains, from 0 (none) to 1 (all), over the same 60 sessions as its beta. "
      + "Under 0.1 PORT marks the factor a weak fit: the beta beside it is mostly noise, not an exposure.",
  },
  {
    term: "Value at risk", short: "VaR", aliases: ["var 95%", "1d var", "historical var", "tail loss"],
    finds: ["value-at-risk", "expected shortfall", "cvar", "conditional var"],
    functions: ["PORT", "MARS"], shown: ["VaR", "expected shortfall"],
    definition: "The loss a basket went beyond on only 5% of its last 60 trading days, as a share of its value and in money: a 1-day VaR 95% of 1.19% means "
      + "about one day in twenty lost more than that. Expected shortfall is the average loss on those worst days. Both read the past, not a limit on the next loss.",
  },
  {
    term: "Max drawdown", aliases: ["drawdowns", "mdd", "peak to trough", "peak-to-trough decline"], finds: ["drawdown", "maximum drawdown"],
    functions: ["PORT", "MARS"], shown: ["max drawdown"],
    definition: "The largest fall from a high to a later low over the window, as a share of the high: a 60D max drawdown of -7.2% is the basket's "
      + "worst drop from any of its last 60 closes to a later one.",
  },
  {
    term: "Stress test", aliases: ["stress", "scenario", "scenarios", "shock", "shocks", "what if", "historical scenarios", "crash replay"],
    finds: ["stress tests", "stress testing", "scenario analysis"],
    functions: ["PORT", "MARS"], shown: ["stress", "Stress"],
    definition: "What the book would move by in a given shock: an index fall, a 10Y yield rise or a VIX jump read through the basket's past moves "
      + "with each, a currency or holding move repricing the lines it touches, and four past selloffs replayed on today's holdings at today's weights. "
      + "A measure of exposure, not a forecast.",
  },
  {
    term: "HHI", aliases: ["herfindahl", "herfindahl index", "herfindahl-hirschman index", "concentration index", "effective holdings"], functions: ["PORT", "MARS"],
    definition: "Herfindahl-Hirschman index: each holding's weight squared and added up, from near 0 for a book spread thin to 1 for a single holding. "
      + "One over it is the effective number of holdings: 0.20 reads as a book of five equal positions.",
  },
  // Financial statements and ratios (FA).
  {
    term: "EBITDA", aliases: ["earnings before interest taxes depreciation and amortization", "ebitda ttm"], functions: ["FA"],
    definition: "Earnings before interest, taxes, depreciation and amortization: operating income with depreciation and amortization "
      + "added back, a rough measure of the cash a business earns before paying for its capital and its debt.",
  },
  {
    term: "Net debt", aliases: ["net debt/ebitda", "net debt to ebitda", "net leverage"], functions: ["FA"], shown: ["Net Debt"],
    definition: "Total debt less cash and short-term investments, with the balance sheet's lease liabilities under IFRS (\"of which leases\"); "
      + "a company reporting under US GAAP (a 10-K, or a 20-F such as Alibaba's) keeps its operating leases out (\"leases not in debt\": its finance leases are in total debt already). Negative means more cash than debt. "
      + "Net debt / EBITDA is how many years of EBITDA would repay it; FA divides by a year of EBITDA, the trailing four quarters in a quarterly column.",
  },
  {
    term: "TTM", aliases: ["trailing twelve months", "trailing 12 months", "trailing four quarters", "ltm", "last twelve months"],
    functions: ["FA", "RDCF"],
    definition: "Trailing twelve months: the four latest quarters added up, a year that ends with the latest quarter rather than the fiscal year. "
      + "FA's quarterly leverage and valuation ratios (P/E, EV / EBITDA, P/S, FCF yield) read their flows over it, and show < 4 quarters when fewer are on file. "
      + "RDCF grows the free cash flow of the trailing twelve months, named by the quarter they run to (TTM Q2 FY27) where it sums the filed quarters itself.",
  },
  {
    term: "Enterprise value", short: "EV", aliases: ["ev", "firm value"],
    functions: ["RDCF", "DES"], shown: ["Enterprise value", "EV"],
    definition: "What the whole business is priced at: the market cap plus total debt and minority interest, less cash and short-term investments. "
      + "It is what an owner of every share and every debt claim would pay, so it is set against cash flows that belong to both, such as free cash flow. "
      + "A bank's or insurer's reads n/m, as its deposits and float are funding, not debt.",
  },
  {
    term: "Reverse DCF", aliases: ["reverse discounted cash flow", "rdcf", "implied fcf growth", "implied growth", "market-implied growth", "priced-in growth"],
    functions: ["RDCF"], shown: ["Reverse DCF", "Implied FCF growth", "Priced-in growth"], related: ["Free cash flow", "Enterprise value"],
    definition: "A discounted cash flow run backwards: rather than value a forecast, it finds the growth the price already assumes. "
      + "RDCF solves for the yearly growth at which ten years of free cash flow from the trailing twelve months, then a terminal value growing 2.5% a year, "
      + "discounted at the chosen rate (7% to 12%), add up to today's enterprise value. Growth above the company's past free cash flow growth means the price asks for more than it has delivered.",
  },
  // Software company measures: the screener's and KPIS' retention, FA's stock-based pay, free cash flow and its yield.
  {
    term: "Net revenue retention", short: "NRR",
    aliases: ["nrr", "dollar-based net retention", "dbnrr", "net retention rate", "net retention"],
    finds: ["ndr", "net dollar retention", "retention", "saas"],
    functions: ["KPIS", "EQS"], shown: ["Net revenue retention", "Net revenue retention %", "NRR%"],
    definition: "What a group of customers pays now as a share of what the same customers paid a year before, with their upgrades and price rises in "
      + "and the customers who left out, under the company's own definition. Above 100% means existing customers alone grow revenue; "
      + "software companies state it each quarter, often over the trailing twelve months.",
  },
  {
    term: "Stock-based compensation", short: "SBC",
    aliases: ["sbc", "share based compensation", "equity compensation", "stock-based comp"],
    finds: ["stock-based", "stock based compensation", "share-based compensation"],
    functions: ["FA"], shown: ["Stock-Based Comp"],
    definition: "Pay in shares and options: an expense in operating income that uses no cash, so the cash flow statement adds it back. "
      + "Free cash flow is counted before it, so a company that pays heavily in stock shows more free cash flow than it would paying the same staff in cash.",
  },
  {
    term: "Free cash flow", short: "FCF",
    aliases: ["fcf", "fcf yield", "free cash flow yield", "fcf margin"],
    functions: ["FA", "RV", "EQS", "RDCF", "DES"], shown: ["Free Cash Flow", "FCF Yield", "FCF yield"],
    shownBy: { RDCF: ["Free cash flow", "FCF yield", "FCF"], DES: ["FCF"] },
    definition: "Operating cash flow less capital expenditure: the cash a business makes after keeping up its assets. "
      + "FCF yield is it over the market cap; RV, the screener and FA's newest valuation column divide by today's cap, FA's older columns by the cap at their period end. "
      + "RDCF's FCF yield is over the enterprise value instead, the value it solves its growth against, so it reads lower than RV's for a company with net debt and higher for one with net cash.",
  },
  {
    term: "Rule of 40",
    aliases: ["rule of forty", "r40", "growth plus margin"],
    finds: ["saas"],
    functions: ["EQS", "RV"],
    definition: "A software rule of thumb: revenue growth plus a profit margin (free cash flow or operating margin), both in percent, at 40 or more. "
      + "EQS and RV show the operating-margin form's two halves, revenue growth and operating margin, and neither adds them; FCF yield is over the market cap, not revenue.",
  },
  // Funds (ETF). Named in what ETF says it cannot show yet.
  {
    term: "NAV", aliases: ["net asset value", "nav per share", "net asset value per share"], functions: ["ETF"],
    definition: "Net asset value: what a fund's holdings are worth, less what it owes, per share, struck once a trading day. "
      + "An ETF's market price trades close to it.",
  },
  {
    term: "Premium/discount", aliases: ["etf premium", "etf discount", "fund premium", "premium to nav", "discount to nav", "nav premium"],
    functions: ["ETF"], shown: ["Premium/discount", "premium", "Premium", "discount", "Discount"],
    definition: "How far an ETF's market price sits above (a premium) or below (a discount) its NAV, as a percent. "
      + "It is usually a fraction of a percent, and widens when the fund's holdings are hard to trade or their market is shut.",
  },
  {
    term: "Tracking error", aliases: ["index tracking error", "active risk"], functions: ["ETF", "PORT", "MARS"],
    shown: ["Tracking error", "tracking error"],
    definition: "How loosely a fund follows its index: how much the gap between the fund's return and the index's swings, usually over a year. "
      + "Fees, cash and holdings that differ from the index widen it. PORT measures a basket's against SPY from 60 daily returns, annualized.",
  },
  {
    term: "Leveraged and inverse ETFs", aliases: ["leveraged", "inverse", "decay", "daily reset", "3x", "2x", "-1x", "-3x",
      "leveraged etf", "leveraged etfs", "inverse etf", "inverse etfs", "leveraged fund", "inverse fund", "leverage decay", "volatility decay"],
    functions: ["ETF", "CMP"], shownBy: { ETF: ["Objective"], CMP: ["decay"] },
    definition: "A fund that seeks a multiple of its index's return each day: 2× or 3× (TQQQ, three times the Nasdaq-100), or -1× to -3× for an inverse "
      + "fund (SQQQ). It resets every day, so over weeks it compounds away from that multiple: in a market that swings it falls short (decay), in a "
      + "steady trend it can beat it. ETF shows the objective. CMP draws the daily line from the index fund (3× daily QQQ beside TQQQ) and two decay "
      + "rows in percentage points: the fund against that line (fees, financing), and the line against the multiple of the index's return over "
      + "the period (compounding).",
  },
  // A depositary receipt beside its home listing (ADR, DES), and the peso's market dollar rates `fx USD/ARS` lists.
  {
    term: "ADR ratio", aliases: ["adr", "adrs", "depositary receipt", "american depositary receipt", "depositary ratio", "ads ratio"],
    functions: ["ADR", "DES"], shown: ["Ratio", "ADR Ratio", "ADR ratio"],
    definition: "How many ordinary shares one depositary receipt holds: 1 ADR = 10 ordinary shares means one GGAL in New York is ten GGAL.BA shares in Buenos Aires. "
      + "A receipt's price compares with its home price only once the home price is multiplied by the ratio.",
  },
  {
    term: "CEDEAR ratio", aliases: ["cedear", "cedears", "certificado de deposito argentino"],
    functions: ["DES"], shown: ["CEDEAR ratio", "CEDEAR Ratio"],
    definition: "How many Buenos Aires CEDEARs make the company's shares they stand for, from BYMA's published list: 20 AAPL:BYMA = 1 Apple Inc. share. "
      + "A CEDEAR's market cap is its company's, in the currency of the listing it stands for (Apple's in dollars), not the certificate's peso price times a share count.",
  },
  {
    term: "ADR premium", aliases: ["adr discount", "adr vs home", "receipt premium", "adr premium/discount"],
    functions: ["ADR"], shown: ["ADR vs home", "premium", "discount"],
    definition: "How far a receipt trades above (a premium) or below (a discount) the home shares it holds, at the spot rate: spot / implied rate - 1. "
      + "Arbitrage keeps it small where money moves freely; where it cannot (Argentina's controls, Taiwan's limits on foreign buying) it runs to several percent.",
  },
  {
    term: "Implied FX", aliases: ["implied exchange rate", "implied dollar rate", "implied fx rate", "adr implied rate"],
    functions: ["ADR"], shown: ["Implied"],
    definition: "The exchange rate at which a receipt and its home shares cost the same: home price × ratio / ADR price. "
      + "GGAL.BA at ARS 6,260, 10 shares a receipt and GGAL at $37.91 imply 6,260 × 10 / 37.91 = 1,651 pesos a dollar.",
  },
  {
    term: "Contado con liquidación", short: "CCL", aliases: ["contado con liquidacion", "contado con liqui", "dolar ccl", "ccl rate", "blue chip swap"],
    functions: ["ADR"],
    definition: "The peso's dollar rate for moving money abroad through securities: buy shares in pesos in Buenos Aires, sell them (or their ADR) for dollars abroad. "
      + "Read from an ADR pair (home × ratio / ADR) or a BYMA C line (peso price / C-line dollar price); it runs above the official wholesale rate.",
  },
  {
    term: "Mercado electrónico de pagos", short: "MEP", aliases: ["mercado electronico de pagos", "dolar mep", "dolar bolsa", "mep rate"],
    functions: ["ADR"],
    definition: "The peso's dollar rate inside Argentina through securities: buy shares in pesos and sell their BYMA D line for dollars paid in Argentina. "
      + "Read as the peso price over the D line's dollar price; it sits near the CCL rate, usually a little under it.",
  },
  // Bond spreads and yields (CRD, the data catalog's ICE BofA yields, TRACE), a fund's SEC yield, which DVD's cash yield is not,
  // and the bond fund figures and tax-equivalent maths DVD, ETF, DES and fundamentals give with --tax-rate, and the taxes behind its rates.
  // An example with numbers carries its date: they move with the market.
  {
    term: "Option-adjusted spread", short: "OAS", aliases: ["spread over treasuries", "corporate spread"], functions: ["CRD"],
    definition: "How much more a corporate bond index yields than Treasuries of the same maturities, once the value of the issuers' right to call their bonds early is taken out. "
      + "CRD shows the ICE BofA indexes' spreads in basis points; a wider spread means investors want more for the credit risk.",
  },
  {
    term: "Effective yield", aliases: ["effective yields", "index effective yield", "ice effective yield"], functions: ["CAT"],
    shown: ["effective yield", "Effective Yield"],
    definition: "The yield of an ICE BofA bond index: its bonds' yields averaged by market value, allowing for the calls in callable bonds. "
      + "fred serves the US corporate (investment grade) index's for all maturities, by maturity from 1-3 to 15+ years and by rating (fred --list credit), "
      + "so a corporate bond can be read against the Treasury of its tenor.",
  },
  {
    term: "SEC yield", aliases: ["30-day yield", "30-day sec yield", "30 day sec yield", "sec 30-day yield", "standardized yield", "sec yld"],
    functions: ["DVD", "ETF"], shown: ["SEC yield", "30-day SEC yield", "30-Day SEC Yield", "SEC yld"],
    definition: "A fund's yield in the formula the SEC sets so funds compare alike: the income its holdings earned over the latest 30 days, after expenses, annualized over the share price. "
      + "Fund issuers publish it, dated; DVD's trailing yield is the past 12 months' distributions over the price instead, so the two differ, most for bond funds, "
      + "and DVD, fundamentals and DES show a bond fund's SEC yield beside its distribution yield.",
  },
  {
    term: "Yield to worst", short: "YTW", aliases: ["worst yield", "yield-to-worst"], functions: ["TRACE", "DVD", "ETF"],
    shown: ["Yield to worst", "Yield to Worst", "Yld to Worst", "YTW"], shownBy: { TRACE: ["Yield"] },
    definition: "The lowest yield a bond can pay without its issuer defaulting: the lower of its yield to maturity and its yield to each date it can be called. "
      + "The yield TRACE shows for a sale is this one, worked out from the sale price; a bond fund's is the average over its holdings, as its sponsor publishes it.",
  },
  {
    term: "Distribution yield", aliases: ["dist yield", "dist yld", "fund distribution yield"], functions: ["DVD"],
    shown: ["distribution yield", "Distribution Yield", "Fwd dist yld", "TTM dist yld"],
    definition: "The cash a fund paid, annualized over its price: the latest distribution times its frequency (forward), or the last 12 months' (trailing). "
      + "For a bond fund it is not the SEC yield, and DVD and fundamentals say so beside it: MUB's forward distribution yield read 3.27% on a 4.04% SEC yield in October 2026.",
  },
  {
    term: "Duration", aliases: ["effective duration", "average duration", "option-adjusted duration", "eff duration", "avg duration"],
    functions: ["DVD", "ETF"], shown: ["Effective duration", "Average duration", "Effective Duration", "Average Duration", "Eff Duration", "Avg Duration", "Duration"],
    definition: "How far a bond fund's price moves when rates move: 7 years of duration is about 7% for a 1 percentage point change. "
      + "Effective (option-adjusted) duration allows for calls; Vanguard publishes an average duration as of the month end.",
  },
  {
    term: "Tax-equivalent yield", short: "TEY", aliases: ["tax equivalent yield", "taxable equivalent yield", "taxable-equivalent yield", "tax equivalent"],
    functions: ["DVD", "ETF", "DES"], shown: ["Tax-equivalent yield", "Tax-Equivalent Yield", "TEY", "Tax-Eq Yld"],
    definition: "The yield a taxable bond needs to match a tax-exempt muni fund after tax: yield / (1 - (federal rate + state rate)), on the SEC yield, "
      + "else the distribution yield. At 40.8% (37% plus the 3.8% NIIT), MUB's SEC yield of 3.7955% on 2026-11-04 was 6.41%. A state rate counts only for a "
      + "single-state fund of that state (CMF, VTEC for California). gloom fn DVD (one fund or a ranking of several), ETF, DES and fundamentals take "
      + "--tax-rate, --state-rate and --state.",
  },
  {
    term: "Muni/Treasury ratio", aliases: ["muni treasury ratio", "muni-to-treasury ratio", "muni/ust ratio", "muni ratio", "municipal treasury ratio"],
    functions: ["DVD", "ETF", "DES"], shown: ["Muni/Treasury ratio", "Muni/Tsy"],
    definition: "A muni yield over the Treasury yield of the same maturity, both before tax: under 100% munis yield less than Treasuries, as their tax "
      + "exemption usually makes them. DVD, ETF, DES and fundamentals divide a muni fund's SEC yield by the GC Treasury par yield at the tenor nearest its "
      + "duration (MUB's 7.15 years on 2026-11-04: the 7Y, FRED's DGS7). Market ratios read the AAA muni curve, MMD or BVAL, which are licensed and not in the terminal.",
  },
  {
    term: "Net investment income tax", short: "NIIT", aliases: ["net investment income tax", "medicare surtax", "unearned income medicare contribution tax", "3.8% tax"],
    functions: ["DVD", "ETF", "DES"],
    definition: "A 3.8% US federal tax on investment income (interest, dividends, capital gains) above $200,000 of modified adjusted gross income, "
      + "$250,000 for a married couple filing jointly. With the 37% top bracket it makes the 40.8% top rate on taxable bond income that --tax-rate "
      + "examples use; muni bond interest is exempt from it, as from the regular federal income tax.",
  },
  {
    term: "Alternative minimum tax", short: "AMT", aliases: ["alternative minimum tax", "private activity bond", "private activity bonds", "amt-free", "amt free"],
    functions: ["DVD", "ETF", "DES"],
    definition: "A parallel US federal income tax, with fewer deductions, that a taxpayer owes when it comes to more than the regular tax. Interest on "
      + "private activity munis (airports, housing, student loans) counts toward it, so an AMT payer owes tax on part of a fund that holds them; AMT-free "
      + "muni funds hold none. The tax-equivalent yield treats a muni fund's income as wholly exempt, so for an AMT payer it overstates such a fund.",
  },
  // Index and sovereign CDS (CDX, SOVR), in the order CDX's columns run, then the trade terms behind them.
  {
    term: "5Y level", aliases: ["5y spread", "5y price", "cds level", "index level"], functions: ["CDX", "SOVR"], shown: ["5Y"],
    definition: "The day's level of the 5-year contract on the run, from that day's public DTCC prints. CDX IG, iTraxx Main and Crossover and the sovereigns "
      + "quote a spread in basis points; CDX HY and EM a price in points of par (see Points).",
  },
  {
    term: "Complete day", aliases: ["so far", "partial day", "day so far", "today so far"], functions: ["CDX"], shown: ["1D", "Day"],
    definition: "A day of index prints is complete once New York's trade date has turned. Until then today's level and prints are so far: Day says how many prints "
      + "and the last one's time (UTC), and 1D, 1W and 1M compare complete days, 1D the last complete day against the one before, on one contract across a roll.",
  },
  {
    term: "Spread equivalent", short: "Spread eq", aliases: ["spread-equivalent", "conventional spread", "quoted spread", "price to spread"], functions: ["CDX"],
    definition: "CDX HY's and EM's price as the spread a 5-year contract would quote, in basis points, to read against a spread such as HY OAS. The ISDA standard model: "
      + "a flat hazard rate, the index's coupon (HY 500bp, EM 100bp) and standard recovery (HY 30%, EM 25%), the contract's maturity and that day's flat USD rate. "
      + "Price 100 is the coupon; each point above par takes about 20 to 25bp off it. A model figure, not a traded spread.",
  },
  {
    term: "Prints", aliases: ["print count", "dtcc prints"], functions: ["CDX"],
    definition: "How many public DTCC trades on the day's contract its level rests on, after prints far from the median are dropped. "
      + "A day with fewer than three stands only beside a busier day within two weeks that agrees with it.",
  },
  {
    term: "As of", aliases: ["as-of", "level date", "observation date"], functions: ["CDX", "SOVR"],
    definition: "The New York trade date the row's level is from, which every exported row carries as its as_of. A thinly traded name's can be days old; "
      + "past five days the board marks it stale.",
  },
  {
    term: "Points", aliases: ["points upfront", "price points", "pts", "points of par"], functions: ["CDX"], shown: ["CDX HY", "CDX EM", "Price", "pts"],
    definition: "CDX HY and EM trade on price in points of par: 100 less the upfront. At 106.00 the protection buyer receives 6% of the notional up front "
      + "and pays the running coupon. Their moves are in points: -0.13 is 13 cents per 100 of notional, and a falling price is a widening spread.",
  },
  {
    term: "Upfront", aliases: ["upfront fee", "upfront payment", "upfront amount", "abs upfront"], functions: ["CDX", "CDS"], shown: ["CDX HY", "CDX EM", "Spread eq", "Abs upfront"],
    definition: "The cash that changes hands when a CDS trades, as a share of the notional, because the contract pays a standard coupon (100bp or 500bp) instead of its own spread: "
      + "the protection buyer pays it when the spread is above the coupon and receives it below. The trade also settles the coupon accrued since the last quarterly date (Mar, Jun, Sep, Dec 20).",
  },
  {
    term: "Index roll", aliases: ["series roll", "cdx roll", "itraxx roll", "roll day", "on the run", "on-the-run", "new series"], functions: ["CDX"], shown: ["Contract"],
    definition: "Credit indexes start a new series every Mar 20 and Sep 20, its 5-year contract maturing five years and three months later (Dec 2031 from Sep 2026). "
      + "The board follows the series on the run, the new one from the first day it prints at least half as often as the old; across a roll moves stay on one contract.",
  },
  // Backtests (BT).
  {
    term: "Price return", aliases: ["price returns", "distributions not included"], functions: ["BT"],
    shown: ["Price return (distributions not included)", "price return (distributions not included)"],
    definition: "The change in the close alone. BT's closes are not adjusted for dividends or fund distributions, so its returns, CAGR and growth-of-1 curves leave them out: "
      + "an income fund such as HYG returns more in total than BT shows. Borrow and cash interest are not modelled either.",
  },
  // Short interest (SI, SIW) and daily short volume (SIV).
  {
    term: "Short interest", short: "SI", aliases: ["shares short", "short position", "short positions", "short shares"],
    functions: ["SI", "SIW"], shown: ["Shares Short", "Short interest"],
    definition: "The number of shares sold short and not yet bought back, counted across US broker-dealers on each settlement date. "
      + "It is a position, not trading volume, and it is published seven business days after the date it counts.",
  },
  {
    term: "Settlement", aliases: ["settlement date", "settlement dates", "settled", "reporting settlement date"],
    functions: ["SI", "SIW"], shown: ["Date", "Settled", "settlement"],
    definition: "The date short positions are counted, twice a month: the 15th (the business day before when it is not one) and the month's last business day. "
      + "FINRA publishes each count seven business days later, and the report's source line gives that date and the next settlement's.",
  },
  {
    term: "Days to cover", aliases: ["short ratio", "short interest ratio", "days-to-cover", "dtc"], functions: ["SI", "SIW"],
    shown: ["Days to cover"],
    definition: "Shares short divided by the average daily volume FINRA reports with the settlement: how many days of normal trading it would take "
      + "the shorts to buy their shares back. The overview, fundamentals, SI, SIW and EQS all give FINRA's figure. "
      + "A higher number means a squeeze would take longer to unwind.",
  },
  {
    term: "Average daily volume", short: "ADV", aliases: ["avg daily vol", "avg daily volume", "average daily share volume", "avg volume"], functions: ["SI"],
    shown: ["Avg Daily Vol"],
    definition: "The shares traded per day on average, as FINRA reports it with each settlement. Days to cover divides shares short by it.",
  },
  {
    term: "Float", aliases: ["free float", "public float", "float shares", "floating stock", "% float", "percent of float"],
    functions: ["SI", "SIW"], shown: ["Float"],
    definition: "The shares open to public trading: those outstanding less shares held by insiders and strategic holders, never more than the shares outstanding. "
      + "The float is the source's own, held within the 10-K or 10-Q cover count and undated; a float held at that count is the count, dated by it. "
      + "SIW's % Float is the latest settlement's shares short over today's float; SI reads each earlier settlement over the float when FINRA published it: "
      + "the cover count known that day, at the share of today's count that floats.",
  },
  {
    // SIW's Setup column prints these two words.
    term: "Crowded", aliases: ["crowded short", "crowded shorts", "crowded trade", "crowded, rising", "crowded rising", "crowded, price rising", "px up", "setup"], functions: ["SIW"],
    shown: ["Crowded", "Crowded, px up"],
    definition: "SIW's flag for a heavily shorted name: at least 10% of the float short, or five or more days to cover with at least 5% of the float short "
      + "(days to cover alone when the float is unknown). Crowded, px up adds a share price up over the month (px is the price, not the short interest, which can be falling). A fixed threshold, not a squeeze forecast.",
  },
  {
    term: "Squeeze", aliases: ["short squeeze", "squeezes", "short covering"], functions: ["SIW"], shown: ["Short squeeze watch"],
    definition: "A price rise that forces short sellers to buy shares back to limit their losses, which lifts the price further. "
      + "It needs a crowded short and little trading to absorb the buying; SIW lists the names where that could happen and does not predict one.",
  },
  {
    term: "SI change", aliases: ["si chg", "short interest change"], functions: ["SIW"], shown: ["SI Chg %"],
    definition: "The change in shares short from the settlement before, in percent. A split between the two settlements is not adjusted.",
  },
  {
    term: "1M return", aliases: ["1m", "one month return", "month move"], functions: ["SIW"], shown: ["1M %"],
    definition: "The price change over one calendar month, from the latest daily close to the last close on or before the same day a month earlier.",
  },
  {
    term: "Short volume", aliases: ["daily short volume", "short sale volume", "exempt volume"], functions: ["SIV"],
    shown: ["Short volume", "Short %", "Exempt volume"],
    definition: "Shares sold short in a day's off-exchange trading, which FINRA publishes daily; Short % is its share of the day's volume there. "
      + "It is a flow of trades, not the open position short interest counts, and it includes exempt volume.",
  },
  // Quote boards (QQ). The words a beginner meets in a quote's rows and its status line.
  {
    term: "Ticker", aliases: ["tickers", "ticker symbol", "symbol", "stock symbol"], functions: ["QQ"], shown: ["Ticker", "Symbol"],
    definition: "The short code a security trades under, such as AAPL for Apple or ^GSPC for the S&P 500. Type it after a function: fn QQ AAPL.",
  },
  {
    term: "Pre-market", aliases: ["pre-mkt", "pre-market session", "pre-market trading", "pre-market price"], functions: ["QQ"],
    shown: ["Pre-Market", "pre-market", "PRE-MKT"],
    definition: "Trading in a US stock before the regular session opens, from 4:00 to 9:30 am New York time, when fewer trades happen and prices can jump. "
      + "An index does not trade then: its pre-market status means it has not opened, and its level is still the last close.",
  },
  {
    term: "After hours", aliases: ["after-hrs", "post-market", "extended hours", "after-hours trading"], functions: ["QQ"],
    shown: ["After Hours", "after hours", "AFTER-HRS"],
    definition: "Trading in a US stock after the regular session closes, from 4:00 to 8:00 pm New York time. "
      + "Like the pre-market it is thin, so a price there can move more than the regular close suggests.",
  },
  {
    term: "Regular close", aliases: ["close", "closing price", "last close", "prior close", "regular session", "regular session close"],
    functions: ["QQ"], shown: ["close", "Close"],
    definition: "The last price of the regular session, 9:30 am to 4:00 pm New York time for US stocks. "
      + "From the close until the next open a quote's Last and change stay at it, and pre-market and after-hours prices are shown beside it.",
  },
  {
    term: "Delayed", aliases: ["delayed quote", "delayed quotes", "delay", "15 min delayed", "live", "real-time"], functions: ["QQ", "FUT"],
    shown: ["delayed", "Delayed"],
    definition: "A price that reaches you some minutes after it traded; the status line gives the lag, such as 15 min delayed. A live (real-time) price has no lag.",
  },
  // Futures (FUT, CTM).
  {
    term: "Futures contract", aliases: ["futures", "future", "futures contracts", "contract", "contract month", "expiry", "expiration"],
    functions: ["FUT", "CTM"], shown: ["CONTRACT", "Contract"],
    definition: "An agreement to buy or sell something, such as oil, gold or the S&P 500, at a set price on a set date. Each contract has a month (Dec 2026) and expires, "
      + "and most traders close out before then. A contract's own Settlement line says how it ends: in cash or by physical delivery.",
  },
  {
    term: "Settle (futures)", aliases: ["settle", "settle price", "settlement price", "futures settle", "daily settlement price"],
    functions: ["FUT", "CTM"], shown: ["Settle", "PREV"],
    definition: "A futures contract's official price for the day, set by its exchange from trading near the close. "
      + "The day's change and margin are measured from it, and it can differ from the last trade. FUT's PREV is the previous one.",
  },
  // CFTC positioning (COT): the legacy report's trader classes, then the disaggregated report's.
  {
    term: "Commitments of Traders", short: "COT", aliases: ["cot report", "commitment of traders", "cftc", "cftc report", "cftc positioning", "positioning"],
    functions: ["COT"], shown: ["CFTC", "COT"],
    definition: "Weekly open contracts split by trader type, from the CFTC and ICE Futures Europe. ICE publishes Brent, gasoil and other European markets itself, separately from the CFTC's ICE WTI market. Tuesday positions are released later; ICE's usual release is Friday at 18:30 London time, subject to holidays. "
      + "It shows whether speculators or hedgers are net long or short, and how that moved since the week before.",
  },
  {
    term: "Noncommercial", aliases: ["non-commercial", "noncommercials", "large speculators", "speculators", "large specs"], functions: ["COT"],
    definition: "Large traders who do not hedge a business with the contract, such as funds and other speculators. "
      + "Their net position is the one most often read as the market's bet.",
  },
  {
    term: "Commercial", aliases: ["commercials", "hedgers", "commercial hedgers"], functions: ["COT"],
    definition: "Large traders who use the contract to hedge a business: producers, processors, merchants and dealers. "
      + "In a commodity they are usually net short, selling ahead what they will grow, mine or deliver.",
  },
  {
    term: "Nonreportable", aliases: ["non-reportable", "nonreportables", "small traders", "small speculators"], functions: ["COT"],
    definition: "Traders too small to report their positions to the CFTC, counted as open interest less every reported position. Mostly smaller speculators.",
  },
  {
    term: "Net position", short: "Net", aliases: ["net long", "net short", "net positioning", "net spec"], functions: ["COT"], shown: ["Net"],
    definition: "A group's long contracts less its short ones: positive is net long, negative net short.",
  },
  {
    term: "Net % of open interest", short: "Net % OI", aliases: ["% of open interest", "percent of open interest", "net percent of open interest"], functions: ["COT"],
    definition: "A group's net position as a share of all open contracts, so markets of different sizes compare: +8.3% means its longs exceed its shorts by 8.3% of open interest.",
  },
  {
    term: "Weekly change", short: "1W Δ", aliases: ["1w change", "week change", "weekly net change"], functions: ["COT"],
    definition: "How far a group's net position moved since the previous weekly report, in contracts.",
  },
  {
    term: "Pctl 3Y", aliases: ["3y percentile", "3-year percentile", "three-year percentile"], functions: ["COT"],
    definition: "Where this week's net position ranks against the past three years of weekly reports: 100 is the most net long it has been, 0 the most net short.",
  },
  {
    term: "Managed money", aliases: ["money managers", "managed money traders", "hedge funds", "ctas"], functions: ["COT"], shown: ["Managed Money"],
    definition: "The disaggregated report's funds that trade futures for clients, such as hedge funds and CTAs: the speculators most often watched.",
  },
  {
    term: "Producer/merchant", aliases: ["producers", "merchants", "producer merchant", "processors"], functions: ["COT"], shown: ["Producer/Merchant"],
    definition: "The disaggregated report's growers, miners, processors and merchants that hedge the physical commodity they produce or handle.",
  },
  {
    term: "Swap dealers", aliases: ["swap dealer", "swaps dealers"], functions: ["COT"], shown: ["Swap Dealers"],
    definition: "The disaggregated report's banks and dealers that hedge the commodity swaps they sell to clients, often index investors.",
  },
  {
    term: "Other reportables", aliases: ["other reportable", "other reportable traders"], functions: ["COT"], shown: ["Other Reportables"],
    definition: "The disaggregated and TFF reports' large traders that fit none of their other classes, such as proprietary traders and family offices.",
  },
  // The Traders in Financial Futures report's classes, and the options it can count.
  {
    term: "Traders in Financial Futures", short: "TFF", aliases: ["tff report", "financial futures report", "financial traders report"], functions: ["COT"], shown: ["Financial (TFF)"],
    definition: "The CFTC's report on financial futures, such as rates, currencies, stock indexes and VIX. "
      + "It splits large traders into dealers, asset managers, leveraged funds and other reportables.",
  },
  {
    // Named for its report: the leveraged ETFs are "Leveraged and inverse ETFs".
    term: "Leveraged funds (COT)", aliases: ["leveraged funds", "leveraged money", "lev funds", "tff leveraged funds"], functions: ["COT"],
    shown: ["Leveraged Funds"],
    definition: "The TFF report's hedge funds, CTAs and other money managers trading for clients or with borrowed money: the speculators most watched in rates, currencies and indexes.",
  },
  {
    term: "Asset manager/institutional", aliases: ["asset manager", "asset managers", "institutional", "real money"], functions: ["COT"], shown: ["Asset Manager/Institutional"],
    definition: "The TFF report's pension funds, insurers, mutual funds and endowments, investing for the long run; usually net long stock index futures.",
  },
  {
    term: "Dealer/intermediary", aliases: ["dealer intermediary", "intermediary", "intermediaries"], functions: ["COT"], shown: ["Dealer/Intermediary"],
    definition: "The TFF report's banks and dealers on the sell side, taking the other side of their clients' trades and hedging it.",
  },
  {
    term: "Futures and options combined", aliases: ["futures + options", "futures and options", "combined report", "combined positions"], functions: ["COT"], shown: ["Futures + options"],
    definition: "A COT report that adds each group's options to its futures, delta-adjusted: an option counts as the futures it moves like. "
      + "Futures only, the default, counts futures alone.",
  },
  // Futures basis and curve shape (CTM, FUT, PERP).
  {
    term: "Futures basis", aliases: ["basis", "basis trade", "cash and carry", "cash-and-carry", "vs spot", "spot spread"],
    functions: ["CTM", "FUT", "PERP"], shown: ["Vs Spot", "VS SPOT"],
    definition: "The gap between a futures price and the spot price of what it tracks, in percent: positive when the future costs more, negative when it costs less. "
      + "It closes by expiry. A basis trade buys spot and sells the future to earn it. A perpetual has no expiry, so its funding rate plays that part.",
  },
  {
    term: "Annualised basis", aliases: ["annualized basis", "ann basis", "ann. basis", "basis annualised"], functions: ["CTM", "PERP"], shown: ["Ann Basis", "ANN BASIS"],
    definition: "The basis restated as a yearly rate, so contracts of different length compare with each other and with a perpetual's funding APR: "
      + "(Last / spot - 1) × 365 / days to expiry, simple rather than compounded. CTM reads each last trade against spot in the same minute "
      + "and counts days to final settlement to the hour. Inside a week a few basis points of spot noise move it by whole points "
      + "(10 bp is about ±5 points at 7 days), so CTM greys it there and Vs Spot is the figure to read.",
  },
  {
    term: "Crypto composite price", aliases: ["CCC", "crypto composite", "composite price", "composite crypto price"], functions: ["CTM", "CRYP"],
    shown: ["crypto composite price"],
    definition: "A coin's dollar price blended from trading on many crypto exchanges, Binance, Coinbase, Kraken and Bitstamp among them, "
      + "quoted around the clock under the code CCC. "
      + "Its 5-minute low or high can be one exchange's brief wick: CRYP reads Coinbase's, Kraken's and Bitstamp's own candles "
      + "around it and says Coinbase only when one alone reached it, other exchange when none of them did. "
      + "An exchange's price outside the composite's 24-hour range widens it, and the extreme says so (+ Kraken). "
      + "A price named after an exchange (Coinbase · 15:55 UTC) is that exchange's own price at that time, not the composite. "
      + "An intraday bar's volume counts the spot venues the bar names (1 spot venue), not every exchange. "
      + "CTM reads CME crypto futures against the composite, while the futures settle to CME's own reference rate, so a small gap at expiry is expected.",
  },
  {
    term: "Contango", aliases: ["contango curve", "upward curve"], functions: ["CTM", "FUT"], shown: ["contango", "Contango"],
    definition: "A futures curve that slopes up: each contract costs more than the one before it, and the future trades above spot. "
      + "A long rolling into the next contract pays that difference, a short earns it, and the basis closes as expiry nears.",
  },
  {
    term: "Backwardation", aliases: ["backwardation curve", "downward curve", "inverted futures curve"], functions: ["CTM", "FUT"], shown: ["backwardation", "Backwardation"],
    definition: "A futures curve that slopes down: later contracts cost less than nearer ones, and the future trades below spot, often when the asset is scarce now. "
      + "A long rolling into the next contract earns that difference, a short pays it.",
  },
  {
    term: "Roll yield", aliases: ["roll", "roll return", "annualised roll yield", "annualized roll yield", "ann roll yield", "ann. roll yield"], functions: ["CTM", "FUT"],
    shown: ["Ann. roll yield", "Annualized Roll Yield"],
    definition: "What a long future earns or loses as it is rolled into the next contract. CTM's annualised roll yield is the front price over the next contract's "
      + "less 1, scaled to a year: (front / next - 1) × 365 / days between the two. It is positive in backwardation and negative in contango.",
  },
  // The VIX curve and the volatility board (VIX, VOLS): spot indices, not futures.
  {
    term: "Variance swap", aliases: ["variance swaps", "var swap", "variance strike", "variance swap strike", "variance-swap strike"],
    functions: ["VIX", "CTM"],
    definition: "A swap that pays the difference between the variance an index realizes over its term and a strike fixed at the start. VIX is the square root "
      + "of the 30-day S&P 500 variance-swap strike that SPX options imply, in volatility points: a VIX of 25 is a 30-day variance strike of 25² = 625, "
      + "25% a year. Variance swaps trade between dealers and their strikes are not published; CTM VX shows where VIX futures price that 30-day figure at each expiry.",
  },
  {
    term: "Term structure", aliases: ["volatility term structure", "VIX term structure", "VIX curve", "tenor curve", "tenors"],
    functions: ["VIX", "VOLS"], shown: ["Tenor", "tenor curve"],
    definition: "Implied volatility by time horizon. VIX 9D, VIX (30 days), VIX 3M, 6M and 1Y each measure the S&P 500 volatility its options price over that "
      + "horizon; read from short to long they form a curve. Its shape says whether the market fears the coming weeks more than the months after them.",
  },
  {
    term: "3M/30D ratio", aliases: ["3M/30D", "VIX 3M / VIX", "VIX 3M / VIX ratio", "VIX ratio", "VIX term ratio", "term ratio"],
    functions: ["VIX", "VOLS", "G"], shown: ["3M / 30D", "3M/30D", "VIX 3M / VIX"],
    definition: "VIX 3M divided by VIX: the volatility the market expects over three months against the next 30 days. Above 1 the curve is in contango, "
      + "the usual calm state; below 1 it is in backwardation, a sign of near-term stress. The 3M spread is the same pair as a difference, in index points.",
  },
  {
    term: "Contango/backwardation (VIX)", aliases: ["VIX contango", "VIX backwardation", "volatility contango", "volatility backwardation", "inverted VIX curve", "curve state"],
    functions: ["VIX", "VOLS"], shown: ["Contango", "Backwardation", "Flat"],
    definition: "The shape of the VIX curve. Contango: longer horizons sit above shorter ones (VIX 3M above VIX), the usual state in calm markets. "
      + "Backwardation: VIX sits above VIX 3M, as fear of the coming weeks outruns the longer view, typically in a sell-off. Flat: the two are equal. "
      + "These are spot indices, so unlike a futures curve nothing is rolled or paid.",
  },
  {
    term: "VVIX", aliases: ["vol of vol", "volatility of volatility", "VIX of VIX", "VVIX index"], functions: ["VIX", "VOLS"],
    definition: "Cboe's index of the 30-day volatility that VIX options price: the VIX of the VIX. A high reading means traders are paying up "
      + "to protect against sudden jumps in VIX itself.",
  },
  // Options positioning (OPX, GEX) and the volatility surface (OVDV).
  {
    term: "Max pain", aliases: ["max-pain", "maximum pain", "max pain strike", "pain strike"], functions: ["OPX", "GEX"],
    definition: "The settlement price at which one expiry's options would pay their holders the least, summed over every call's and put's open interest: "
      + "the strike where Payout $ is lowest. It says where option holders collect least at expiry, not where the price will go. "
      + "Deribit's BTC and ETH options settle at 08:00 UTC on the day named, against its index averaged over the 30 minutes before.",
  },
  {
    term: "Payout $", aliases: ["payout", "expiry payout", "option payout", "payout at expiry"], functions: ["OPX", "GEX"], shown: ["Payout $"],
    definition: "What an expiry's options would pay their holders, in dollars, if the underlying settled at that strike: each call's open interest times "
      + "how far the strike is above the call's, plus each put's times how far it is below, times the contract size (100 shares for a US listing, "
      + "1 BTC or 1 ETH on Deribit). Max pain is the strike where it is lowest.",
  },
  {
    term: "Call wall", aliases: ["put wall", "walls", "gamma wall", "gamma walls"], functions: ["OPX", "GEX"], shown: ["Call wall", "Put wall"],
    definition: "The strike with the most dealer gamma from calls (call wall) or from puts (put wall), across every expiry or within one. "
      + "Hedging flows are largest there, so it is often read as resistance above spot and support below it.",
  },
  {
    term: "Risk reversal", short: "RR", aliases: ["25d risk reversal", "25-delta risk reversal", "25 delta risk reversal", "rr25", "risk reversals"],
    functions: ["OVDV"], shown: ["RR"],
    definition: "The 25-delta call's implied volatility minus the 25-delta put's, in vol points, for one expiry. Negative means puts cost more than calls "
      + "as far from the forward (downside protection is bid), positive that upside calls are. OVDV, VCA and HIVG's rr25d all sign it call minus put.",
  },
  {
    term: "25-delta implied volatility", aliases: ["25d put iv", "25d call iv", "25-delta put iv", "25 delta put iv", "25d put", "25d call", "25 delta iv"],
    functions: ["OVDV"], shown: ["25D put IV", "25D call IV"],
    definition: "The implied volatility of the put whose Black-Scholes spot delta is -0.25 (the call's +0.25) for one expiry, with the carry the "
      + "expiry's parity forward implies and no premium adjustment. The strike is found on the fitted smile, at the volatility the smile gives "
      + "there, only between the lowest and highest quoted strikes: an expiry whose quotes stop short of it shows none rather than an extrapolation.",
  },
  {
    term: "Butterfly", short: "BF", aliases: ["25d butterfly", "25-delta butterfly", "25 delta butterfly", "bf25", "smile curvature", "fly"],
    functions: ["OVDV"], shown: ["BF"],
    definition: "The average of the 25-delta call and put implied volatilities minus the implied volatility at the forward, in vol points, for one expiry: "
      + "how much the wings cost over the middle of the smile. A higher butterfly prices larger moves in either direction.",
  },
  {
    term: "DVOL", aliases: ["deribit volatility index", "bitcoin volatility index", "ether volatility index", "btc dvol", "eth dvol", "crypto vix"],
    functions: ["OVDV", "G"], shown: ["DVOL"],
    definition: "Deribit's volatility index for BTC or ETH: the 30-day implied volatility its options price, in vol points, computed from the whole "
      + "strip of strikes as VIX is. OVDV shows it beside the coin's surface; chart it as CAP:volatility:dvol-btc or CAP:volatility:dvol-eth.",
  },
  // The economic calendar (ECO).
  {
    term: "Actual", aliases: ["actual release", "actual value"], functions: ["ECO"], shown: ["ACTUAL", "Actual"],
    definition: "The figure a release came in at, filled in once it is published. A dash means it is still to come.",
  },
  {
    term: "Forecast", aliases: ["forecasts", "consensus", "expected"], functions: ["ECO"], shown: ["FORECAST", "Forecast"],
    definition: "What economists expected the release to show, the consensus before it comes out. Markets move on the gap between Actual and Forecast more than on the number alone.",
  },
  {
    term: "Prior", aliases: ["previous", "prior value", "previous release"], functions: ["ECO"], shown: ["PRIOR", "Prior"],
    definition: "The previous release's figure, the one Actual and Forecast are compared with.",
  },
  {
    term: "Impact", short: "IMP", aliases: ["importance", "event impact", "high impact"], functions: ["ECO"],
    definition: "How much a release usually moves markets: HIGH for the big ones (CPI, jobs, rate decisions), MED and LOW for speeches and smaller data.",
  },
  {
    term: "Purchasing managers' index", short: "PMI", aliases: ["pmis", "purchasing managers", "purchasing managers index", "ism", "ism pmi",
      "flash pmi", "caixin pmi", "ratingdog pmi"], functions: ["ECO"],
    definition: "A monthly survey of companies' purchasing managers on orders, output, jobs and prices: 50 is no change from the month before, "
      + "above it growth, below it contraction. A flash PMI is the month's early read, the final a week or so later. ECO lists each as a release: "
      + "ISM for the US, S&P Global's elsewhere, NBS and RatingDog (formerly Caixin) for China, most at medium or low impact.",
  },
  // Economic statistics (ECST).
  {
    term: "Nowcast", aliases: ["nowcasts", "nowcasting", "gdpnow", "gdp nowcast"], functions: ["ECST", "ECO"], shown: ["GDPNow"],
    definition: "An estimate of this quarter's GDP growth from the data already out, revised as each release lands until the official figure. "
      + "ECST shows the Atlanta Fed's GDPNow, annualized, against its own history; ECO lists each update as a release.",
  },
  // Earnings dates (ERN).
  {
    term: "Before market open", short: "BMO", aliases: ["before the open", "before open"],
    functions: ["ERN"], shown: ["BMO"],
    definition: "The company reports before the US market opens (9:30 a.m. New York time), so its stock first trades on the results at that day's open. "
      + "With a timezone set, the report also gives that time in yours.",
  },
  {
    term: "During market hours", short: "DMH", aliases: ["during the session", "intraday report"], functions: ["ERN"], shown: ["DMH"],
    definition: "The company reports while the US market is open (9:30 a.m. to 4:00 p.m. New York time), so its stock trades on the results the same session.",
  },
  {
    term: "After market close", short: "AMC", aliases: ["after the close", "after close"],
    functions: ["ERN"], shown: ["AMC"],
    definition: "The company reports after the US market closes (4:00 p.m. New York time), so its stock first trades on the results after hours and at the next "
      + "day's open. In Asia that is usually the next morning; with a timezone set, the report gives the time in yours.",
  },
  // Institutional holdings (13F).
  {
    term: "13F", aliases: ["13f filing", "form 13f", "13f-hr", "13f report"], functions: ["13F"], shown: ["13F"],
    definition: "The quarterly report an investment manager with $100 million or more in US-listed stocks files with the SEC: its long positions on the "
      + "quarter's last day, filed up to 45 days later. Shorts, cash and most foreign stocks are absent, so it is weeks old and not the whole portfolio.",
  },
  {
    // Headed `13F %`; as an abbreviation it would read as the 13F itself.
    term: "13F weight", aliases: ["13f percent", "13f share"], functions: ["13F"], shown: ["13F %"],
    definition: "A position's share of everything the manager reported in its 13F: its value over the filing's total value, not over the whole fund.",
  },
  {
    term: "Quarter over quarter", short: "QoQ", aliases: ["qoq change", "quarter on quarter", "q/q"], functions: ["13F"], shown: ["QoQ"],
    definition: "The change from the quarter before: in a 13F, the shares held at this quarter's end against those in the previous quarter's filing.",
  },
  {
    term: "Estimated P&L", short: "Est P&L", aliases: ["est pnl", "estimated profit", "estimated pnl", "p&l"], functions: ["13F"],
    shown: ["Est P&L"],
    definition: "What a position held through the quarter gained or lost, estimated from the two filings alone: the shares kept, priced at each quarter "
      + "end from the filings' own values. Trades inside the quarter are not reported, so it is not the fund's real result.",
  },
];

const ANSI = /\x1b\[[0-9;]*m/g;

/** Letters and digits only, lower case: `stop-out`, `Stop Out` and `stopout` are one lookup. */
// A superscript two is a two: R² is looked up as r2.
const plainDigits = (text: string) => text.toLowerCase().replace(/²/g, "2");

function lookupKey(text: string): string {
  return plainDigits(text).replace(/[^a-z0-9]/g, "");
}

function words(text: string): string[] {
  return plainDigits(text).split(/[^a-z0-9]+/).filter(Boolean);
}

function names(entry: GlossaryEntry): string[] {
  return [entry.term, ...(entry.short ? [entry.short] : []), ...entry.finds ?? [], ...entry.aliases];
}

/** The names that find the functions showing a term: the term, its abbreviation and its `finds`, never a loose alias. */
function findingNames(entry: GlossaryEntry): string[] {
  return [entry.term, ...(entry.short ? [entry.short] : []), ...entry.finds ?? []];
}

let keysByFunction: ReadonlyMap<string, ReadonlySet<string>> | null = null;

/**
 * Whether a query is, whole, the name of a term a function shows (its term,
 * abbreviation or `finds`, in any case and punctuation), by the function's
 * code: `VaR`, `value at risk` and `expected shortfall` name MARS and PORT
 * in `catalog`, `fn`'s hint and the command bar. A word of a longer query, or
 * a loose alias (`close`, `exposure`), names nothing, so common searches list
 * what they did.
 */
export function glossaryNamesFunction(code: string, query: string): boolean {
  keysByFunction ??= GLOSSARY.reduce((map, entry) => {
    for (const fn of entry.functions) map.set(fn, new Set([...map.get(fn) ?? [], ...findingNames(entry).map(lookupKey)]));
    return map;
  }, new Map<string, Set<string>>());
  const key = lookupKey(query);
  return !!key && !!keysByFunction.get(code.toUpperCase())?.has(key);
}

/** The functions that show the term a query names whole (`VaR`, `value-at-risk`: PORT and MARS), in glossary order. */
export function glossaryFunctionsNamed(query: string): string[] {
  const key = lookupKey(query);
  if (!key) return [];
  return [...new Set(GLOSSARY.filter((entry) => findingNames(entry).some((name) => lookupKey(name) === key)).flatMap((entry) => entry.functions))];
}

export interface GlossaryLookup {
  /** The entries the query names: by the term, its abbreviation or an alias. */
  exact: GlossaryEntry[];
  /**
   * The others whose names hold each word of the query: `stop-out` finds stop-out vs median. Beside a term the
   * query names they hold the words whole; otherwise a word start is enough, and the whole ones come first.
   */
  partial: GlossaryEntry[];
}

// Shorter words (the `b` and `c` of `B/C`) would find half the glossary.
const MIN_PARTIAL_WORD = 3;

/** A name's word holds a query word whole, or as its plural: `assets` holds `asset`, `floating` does not hold `float`. */
const wholeWord = (have: string, word: string) => have === word || have === `${word}s` || have === `${word}es`;

export function lookupGlossary(query: string): GlossaryLookup {
  const key = lookupKey(query);
  if (!key) return { exact: [], partial: [] };
  const named = GLOSSARY.filter((entry) => names(entry).some((name) => lookupKey(name) === key));
  // A term named comes with the ones it is read beside (when-issued with the tail).
  const exact = [...new Set([...named, ...named.flatMap((entry) => (entry.related ?? [])
    .flatMap((term) => GLOSSARY.find((other) => other.term === term) ?? []))])];
  const wanted = words(query).filter((word) => word.length >= MIN_PARTIAL_WORD);
  if (wanted.length === 0) return { exact, partial: [] };
  const others = GLOSSARY.filter((entry) => !exact.includes(entry));
  const holding = (match: (have: string, word: string) => boolean) => others.filter((entry) => {
    const have = names(entry).flatMap(words);
    return wanted.every((word) => have.some((name) => match(name, word)));
  });
  // Related to a term the query names are only the terms that hold its words whole: `float` is the float of a
  // stock, and the floating rate note only starts with the same letters. A query that names no term is a search,
  // where a word start (`vol` for volume) still finds a term, after those that hold it whole.
  const whole = holding(wholeWord);
  if (exact.length > 0) return { exact, partial: whole };
  return { exact, partial: [...whole, ...holding((name, word) => name.startsWith(word)).filter((entry) => !whole.includes(entry))] };
}

/** The label as a whole token of the text: `bp` in `Chg bp` but not in `+9bp` or `bps`. */
function showsLabel(text: string, label: string): boolean {
  return new RegExp(`(?<![A-Za-z0-9])${escapeRegExp(label)}(?![A-Za-z0-9])`).test(text);
}

/** The glossary entries a function's report shows, in glossary order. */
export function reportGlossary(token: string, reportText: string): GlossaryEntry[] {
  const text = reportText.replace(ANSI, "");
  const upper = token.toUpperCase();
  return GLOSSARY.filter((entry) => entry.functions.includes(upper)
    && (entry.shownBy?.[upper] ?? entry.shown ?? [entry.term, ...(entry.short ? [entry.short] : [])]).some((label) => showsLabel(text, label)));
}

function textWidth(): number {
  return Math.min(cliTerminalWidth() ?? 100, 100);
}

function displayTerm(entry: GlossaryEntry): string {
  return entry.short ? `${entry.term} (${entry.short})` : entry.term;
}

/** Each entry's term and meaning, side by side where the width allows. */
export function renderGlossaryEntries(entries: readonly GlossaryEntry[]): string[] {
  return renderDefinitions(entries.map((entry) => [displayTerm(entry), entry.definition] as const), {
    width: textWidth(),
    termStyle: cliStyles.bold,
  });
}

/** What `--explain` adds under a report: the terms it shows, or a note that it shows none. */
export function renderReportGlossary(token: string, entries: readonly GlossaryEntry[]): string {
  if (entries.length === 0) {
    return wrapText(`${token} shows no glossary terms. gloom catalog glossary lists every term.`, textWidth())
      .map((line) => cliStyles.muted(line)).join("\n");
  }
  return [renderSection("Terms"), ...renderGlossaryEntries(entries)].join("\n");
}

/** Items joined by commas into lines of `width`, never breaking inside an item. */
function commaLines(items: readonly string[], width: number): string[] {
  const lines: string[] = [];
  let line = "";
  for (const item of items) {
    const next = line ? `${line}, ${item}` : item;
    if (line && next.length + 1 > width) {
      lines.push(`${line},`);
      line = item;
    } else {
      line = next;
    }
  }
  return line ? [...lines, line] : lines;
}

/** `catalog glossary`: every term, under the function that shows it first. */
export function renderGlossaryIndex(): string {
  const groups = new Map<string, string[]>();
  for (const entry of GLOSSARY) {
    const owner = entry.functions[0]!;
    groups.set(owner, [...(groups.get(owner) ?? []), displayTerm(entry)]);
  }
  const width = textWidth();
  const labelWidth = Math.max(...[...groups.keys()].map((owner) => owner.length)) + 4;
  return [
    `${renderSection("Glossary")} ${cliStyles.muted(`(${GLOSSARY.length})`)}`,
    ...[...groups].flatMap(([owner, terms]) => commaLines(terms, Math.max(20, width - labelWidth)).map((line, index) => (
      index === 0 ? `  ${cliStyles.command(owner)}${" ".repeat(labelWidth - 2 - owner.length)}${line}` : `${" ".repeat(labelWidth)}${line}`
    ))),
    "",
    ...wrapText("gloom catalog glossary <term> explains one; fn <function> --explain and portfolio show --explain add the terms a report shows.", width)
      .map((line) => cliStyles.muted(line)),
  ].join("\n");
}

/** The JSON form of an entry. */
export function glossaryRecord(entry: GlossaryEntry): Record<string, unknown> {
  return {
    term: entry.term,
    ...(entry.short ? { short: entry.short } : {}),
    aliases: [...entry.finds ?? [], ...entry.aliases],
    functions: entry.functions,
    definition: entry.definition,
  };
}
