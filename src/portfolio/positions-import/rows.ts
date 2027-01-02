import { listingSuffixVenue } from "../../sources/listing-symbols";
import { asiaVenue, brokerListing, qualifiedSaxoSymbol } from "./brokers";
import {
  checksAsCusip,
  clip,
  CUSIP,
  fold,
  ISIN_LIKE,
  readCurrency,
  readCusip,
  readDecimal,
  readFileDate,
  readIsin,
  readNumber,
  readWkn,
  tidy,
  type CsvRecord,
} from "./cells";
import type { Header, Role } from "./columns";
import type { IbkrReadRow } from "./ibkr-rows";
import type { IbkrDetailLevel, IbkrRowScope, IbkrScopeEvidence } from "./ibkr-scope";
import { conflictingIbkrVenues, ibkrVenue } from "./listing";

/** A holding the file lists, its rows of one symbol added up. */
export interface FilePosition {
  /** First source line of the compatible set, assigned before splitting it for lookup. */
  setId: number;
  /** How the file names it: the symbol cleaned of marks (BRK/B reads BRK.B), else its ISIN. */
  symbol: string;
  /**
   * The position's key, one per position: the ISIN when the file has one, else the symbol's unambiguous
   * spelling (a broker's DUAL/N is class N, not the Reuters code DUAL.N).
   */
  lookupSymbol: string;
  /** The ticker as it is looked up (the file's own beside an ISIN, to tell its listings apart); null when it writes none. */
  ticker: string | null;
  isin: string | null;
  /** The German security code, which nothing looks up: a row with only this is skipped. */
  wkn: string | null;
  cusip?: string;
  /** The venue the file names (Xetra, Euronext Paris, NDQ), as it writes it. */
  exchange: string | null;
  /** Suppressed Flex lot venues for checking resolved destinations only. */
  ibkrLotVenues?: string[];
  /** Explicit symbol-encoded Flex venues for checking resolved destinations without altering quote hints. */
  ibkrSymbolVenues?: string[];
  /** Per-row / per-scope IBKR identity evidence (including suppressed lots and missing fields) for post-lookup overlap checks. */
  ibkrEvidence?: IbkrScopeEvidence[];
  /** The currency the file says the listing trades in, where it says so apart from the cost's. */
  listingCurrency: string | null;
  /** A shared Currency column may describe the account rather than the quote. */
  sharedCurrency?: boolean;
  description: string | null;
  /** Signed: a negative count is a short. */
  shares: number;
  /** Cost per share in `currency`, when the file gives a cost (per share, in total, or as value less gain). */
  avgCost: number | null;
  /** The cost's currency when the file says it (US brokers' exports are in USD); null for the listing's. */
  currency: string | null;
  /** YYYY-MM-DD; with several rows, the earliest. */
  dateAcquired: string | null;
  /** The file's lines (from 1) the position was read from. */
  lines: number[];
  /** Original amounts for a second aggregation after lookup, before netting or rounding, each with its own CUSIP. */
  sourceRows: readonly PositionAmounts[];
  /** A rejected group still needs a listing so another row cannot supply a partial total. */
  conflict?: SkippedFileRow[];
}

/** Why a row is not imported: one of `SKIP_REASONS`, a symbol that did not resolve, a listing still to choose, or one the importer skipped. */
export type SkipKind = keyof typeof SKIP_REASONS | "lookup" | "choose" | "skipChoice";

/** Just the fields needed to compare saved holdings. No writable ticker or lot references. */
export interface SavedHolding {
  key: string;
  shares: number;
  lots: number;
  avgCost: number | null;
  currency: string;
  listingCurrency: string;
  securityType: string;
  sources: string[];
  watchlists: string[];
}

export interface HoldingComparison {
  records: SavedHolding[];
  differentCurrency: boolean;
  differentSecurityType: boolean;
}

/** A row that names something but is not imported, and why. */
export interface SkippedFileRow {
  comparison?: HoldingComparison;
  setId: number;
  line: number;
  /** The symbol, else the ISIN, else the description, as the file writes it. */
  label: string;
  reason: string;
  kind: SkipKind;
  /** The row's symbol (or ISIN), cleaned, when it has one: a holding of it is never removed by a replace. */
  symbol: string | null;
  /** The security's name, as the file writes it. */
  description?: string;
  ticker?: string;
  isin?: string;
  cusip?: string;
  wkn?: string;
  exchange?: string;
  listingCurrency?: string;
  sharedCurrency?: boolean;
}

/** Preserve the same identity evidence at every exit from parsing and planning. */
export function skippedFileRow(
  row: Pick<FilePosition, "setId" | "ticker" | "isin" | "cusip" | "wkn" | "exchange" | "listingCurrency" | "sharedCurrency"> & { symbol: string | null; description?: string | null },
  line: number, label: string, kind: SkipKind, reason: string,
): SkippedFileRow {
  const { symbol, description, ticker, isin, cusip, wkn, exchange, listingCurrency, sharedCurrency } = row;
  return {
    setId: row.setId, line, label, kind, reason, symbol,
    ...(description ? { description } : {}),
    ...(ticker && ticker !== symbol ? { ticker } : {}),
    ...(isin ? { isin } : {}),
    ...(cusip ? { cusip } : {}),
    ...(wkn ? { wkn } : {}),
    ...(exchange ? { exchange } : {}),
    ...(listingCurrency ? { listingCurrency, sharedCurrency } : {}),
  };
}

/** The reasons a row is skipped, as they are shown. */
export const SKIP_REASONS = {
  cash: "cash or money market",
  pending: "pending activity",
  option: "option",
  bond: "bond or CD",
  unsupported: "not a stock or fund",
  noTicker: "no ticker in the file",
  wknOnly: "a WKN alone, no ISIN or ticker",
  notSymbol: "not a ticker symbol",
  badIsin: "not a valid ISIN",
  noShares: "no share count",
  zero: "no shares held",
  netZero: "rows net to zero shares",
  currencies: "rows in different currencies",
} as const;

/** A trade's side or an activity's kind, in any of the languages read (`BUY - MARKET`). Not Short: Fidelity's Type says a holding is short. */
export const TRADE_SIDE = new RegExp(`^(?:b|s)$|^(?:${[
  "buy", "sell", "bought", "sold", "you bought", "you sold", "short sell", "dividends?", "reinvest(?:ment)?", "interest",
  "deposit", "withdrawal", "transfer", "savings plan", "distribution", "cash top-up", "cash withdrawal", "custody fee", "stock split",
  "kauf", "verkauf", "sparplan", "ausschuttung", "dividende", "einzahlung", "auszahlung", "zinsen", "einlieferung", "auslieferung",
  "achat", "vente", "versement", "retrait", "acquisto", "vendita", "dividendo", "compra", "venta", "aankoop", "verkoop", "koop",
].join("|")})\\b`, "i");

const TOTAL_ROW = /^(?:account|grand|positions|portfolio|overall)?\s*totals?\b|\btotals?:?$|^(?:summe|gesamtsumme|gesamt|depotsumme|totaal|totale|somme|suma)\b/i;
const PENDING_ROW = /^pending\b/i;
const CASH_SYMBOL = /^(?:cash|cash & cash investments|cash and cash investments|cash & money market|cash and money market|money market|money market funds?|core position|cash balance|sweep|bank sweep|fcash)$/i;
const CASH_TYPE = /^(?:cash|cash and money market|cash & money market|money market|sweep|liquidites|especes|liquiditat|liquidita|liquidez|efectivo|geld)\b/i;
const CASH_DESCRIPTION = /money market|cash reserves|held in money market|bank deposit|deposit program|deposit sweep|sweep program|insured deposit|^cash & cash fund|\bftx cash\b/i;

/** A row with no security code whose name is cash in one of the languages read: DEGIRO's CASH & CASH FUND, a solde espèces. */
const CASH_NAME = /^(?:cash\b|liquidites|especes|solde especes|verrechnungskonto|kontoguthaben|liquiditat|liquidita|liquidez|efectivo|saldo|contanten)/i;

/** Fidelity ` -AAPL250117C200`, the OCC `AAPL  250117C00200000`, Schwab `AAPL 01/17/2025 200.00 C`, E*TRADE `AAPL Jan 17 '25 $200 Call`. */
const OPTION_SYMBOLS = [
  /^-?[A-Z]{1,6}\d{6}[CP]\d+(?:\.\d+)?$/,
  /^[A-Z]{1,6}\s*\d{6}[CP]\d{8}$/,
  /^[A-Z./]{1,8} \d{1,2}\/\d{1,2}\/\d{2,4} \$?\d+(?:\.\d+)? [CP]$/,
  /^[A-Z./]{1,8} [A-Z]{3} \d{1,2} '?\d{2,4} \$?\d+(?:\.\d+)? (?:CALL|PUT)$/,
];

const OPTION_TYPE = /\boptions?\b/i;
const BOND_TYPE = /^(?:fixed income|bonds?|treasur(?:y|ies)|cds?|certificates? of deposit|brokered cds?|municipal(?: bonds?)?|corporate bonds?|government bonds?|agency bonds?|obligations?|anleihen?|renten|obbligazion[ei]|bonos?|obligaties?)\b/i;

/** ING's unit for a bond: its face value (Nominale), not a count of shares. */
const BOND_UNIT = /^(?:nominale?|nom\.?|%|prozent)$/i;

const SYMBOL = /^[A-Z0-9^][A-Z0-9.\-=^:]{0,19}$/;

/** A symbol cell with nothing else on its row, read as a ticker only when written as one: upper case and short, or a number with a suffix or venue (0700.HK, 5:HKG). */
const LONE_TICKER = /^(?:[A-Z][A-Z0-9.\-/]{0,9}|\d[A-Z0-9]{0,5}(?=[.:]))(?:\.[A-Z]{1,3})?(?::[A-Z][A-Z0-9]{1,7})?$/;

/** Any other spelling could be a heading, a year or a page number: a ticker only where the row marks its share count as missing (--). */
const LONE_UNCOUNTED_TICKER = /^(?=.{1,15}$)(?:[a-z0-9][a-z0-9.\-/:]*|[A-Z0-9][A-Z0-9.\-/:]*)$/;

const MAX_SYMBOL_CELL = 40;

/** The symbol cleaned of the marks exports add, such as Fidelity's `**` core money market. */
function cleanSymbol(text: string): string {
  // Too long for a ticker: kept as written, so it is skipped as not one.
  if (text.length > MAX_SYMBOL_CELL) return text.trim().toUpperCase();
  const symbol = text.trim().replace(/\*+$/, "").toUpperCase();
  if (!symbol || /^-+$/.test(symbol) || /^n\/?a$/i.test(symbol)) return "";
  return symbol;
}

export interface IbkrRowInfo {
  scope: IbkrRowScope;
  conid: string | null;
  normSymbol: string | null;
  rawExchange: string;
  /** Explicit venue encoded on the symbol (e.g. ABC.HK -> HKG, SAP.DE -> XETRA) when ListingExchange leaves it open. */
  symbolVenue: string | null;
  primaryCurrency: string | null;
}

export interface ReadRow {
  setId: number;
  line: number;
  symbol: string;
  lookupSymbol: string;
  ticker: string | null;
  isin: string | null;
  wkn: string | null;
  cusip?: string;
  exchange: string | null;
  listingCurrency: string | null;
  /** A shared Currency column may describe the account rather than the quote. */
  sharedCurrency?: boolean;
  description: string | null;
  /** Signed decimal digits from the file, before conversion to a JS number. */
  shareText: string;
  shares: number;
  avgCost: number | null;
  currency: string | null;
  dateAcquired: string | null;
  ibkr?: IbkrRowInfo;
}

export type RowReading =
  | { kind: "position"; row: ReadRow }
  | { kind: "skipped"; skipped: SkippedFileRow; ibkrZeroSummary?: IbkrReadRow }
  | { kind: "ignored" };

export interface RowOptions {
  /** Whether each number column writes a decimal comma, by its index. */
  decimalComma: (index: number | undefined) => boolean;
  dayFirst: boolean;
  defaultCurrency: string | null;
  sectionTitle: string | null;
  sectionIndex: number;
  now: Date;
}

function readIbkrDetailLevel(raw: string): IbkrDetailLevel {
  const value = raw.trim().toLowerCase();
  if (value === "summary") return "summary";
  if (value === "lot") return "lot";
  return null;
}

function normalizeIbkrToken(raw: string | undefined): string | null {
  const value = (raw ?? "").trim().replace(/\s+/g, " ").toUpperCase();
  return value || null;
}

function readIbkrField(cells: readonly string[], columns: readonly number[]): { present: boolean; value: string | null; conflict: boolean } {
  if (columns.length === 0) return { present: false, value: null, conflict: false };
  const values = new Set<string>();
  for (const index of columns) {
    const value = normalizeIbkrToken(cells[index]);
    if (value) values.add(value);
  }
  if (values.size > 1) return { present: true, value: null, conflict: true };
  return { present: true, value: [...values][0] ?? null, conflict: false };
}

function parseIbkrSymbol(tickerCell: string, primaryCurrency: string | null): { normSymbol: string | null; symbolVenue: string | null } {
  const cleaned = cleanSymbol(tickerCell);
  if (!cleaned) return { normSymbol: null, symbolVenue: null };
  // Preserve explicit Asian suffix/prefix venue qualifiers so distinct listings (e.g. ABC.HK vs ABC.SI) never collide.
  const suffix = /^(.+?)[.: ]([A-Z]+)$/.exec(cleaned);
  const prefix = /^(HK|SG)\.(.+)$/.exec(cleaned);
  const asia = (suffix && asiaVenue(suffix[2]!)) || (prefix && asiaVenue(prefix[1]!)) || null;
  if (asia) {
    let base = suffix && asiaVenue(suffix[2]!) ? suffix[1]! : prefix![2]!;
    if (asia === "HKG" && /^\d{1,5}$/.test(base) && Number(base) > 0) base = String(Number(base)).padStart(4, "0");
    const normalized = `${base.replace(/\//g, ".")}:${asia}`;
    return { normSymbol: SYMBOL.test(normalized) ? normalized : null, symbolVenue: asia };
  }
  const colon = /^(.+):([A-Z0-9]+)$/.exec(cleaned);
  if (colon) {
    const venue = ibkrVenue(colon[2]!);
    const normalized = cleaned.replace(/\//g, ".");
    return { normSymbol: SYMBOL.test(normalized) ? normalized : null, symbolVenue: venue || null };
  }
  let base = cleaned;
  if (/^0*[1-9]\d{0,4}$/.test(base) && base.length <= 5 && primaryCurrency === "HKD") {
    base = String(Number(base)).padStart(4, "0");
  }
  const normalized = base.replace(/\//g, ".");
  if (!SYMBOL.test(normalized)) return { normSymbol: null, symbolVenue: null };
  return { normSymbol: normalized, symbolVenue: listingSuffixVenue(normalized)?.exchange ?? null };
}

export function readRow(record: CsvRecord, header: Header, options: RowOptions): RowReading {
  const { cells, line } = record;
  const at = (index: number | null | undefined) => index === undefined || index === null ? "" : (cells[index] ?? "").trim();
  const cell = (role: Role) => at(header.columns[role]);
  const number = (role: Role) => readNumber(cell(role), options.decimalComma(header.columns[role]));
  const filled = cells.filter((value) => value.trim() && !/^-+$/.test(value.trim()));
  const rawSymbol = cell("symbol") || (header.layout === "saxo" ? qualifiedSaxoSymbol(cell("description")) : "");
  // DEGIRO's Symbol/ISIN, a WKN/ISIN column: a cell is the code it reads as.
  const isin = readIsin(cell("isin")) ?? readIsin(rawSymbol) ?? readIsin(cell("wkn"));
  const isinCell = cell("isin").replace(/\s+/g, "").toUpperCase();
  const wkn = readWkn(cell("wkn")) ?? (isin ? null : readWkn(cell("isin")));
  const cusipCell = readCusip(cell("cusip"));
  // Blank rows, account titles ("Individual ...321") and footers fill one cell at most. An identifier
  // alone (KO with -- for its shares) is a holding the file could not count, skipped as one.
  if (filled.length < 2) {
    const lone = filled[0]?.trim();
    const uncounted = /^-+$/.test(cell("quantity"));
    // Nine digits are as likely an account number, unless they check.
    const cusipNamed = cusipCell && (uncounted || /\D/.test(cusipCell) || checksAsCusip(cusipCell));
    const named = lone && (isin || cusipNamed || (lone === rawSymbol || wkn
      ? LONE_TICKER.test(lone) || (uncounted && LONE_UNCOUNTED_TICKER.test(lone))
      : rawSymbol || (uncounted && lone === cell("description"))));
    if (!named) return { kind: "ignored" };
  }
  const description = cell("description") || null;
  const type = fold(cell("securityType") || (header.layout === "saxo" || header.layout === "bea" ? options.sectionTitle ?? "" : ""));
  const tickerCell = readIsin(rawSymbol) ? "" : rawSymbol;
  const lead = rawSymbol || filled[0]!.trim();
  if ((header.layout === "saxo" || header.layout === "bea") && !rawSymbol && /\bsubtotal\b/i.test(lead)) return { kind: "ignored" };
  // A security named Total (TotalEnergies' old "TOTAL SE") is no total row when it has an ISIN, a WKN or a CUSIP.
  if (!isin && !wkn && !cusipCell && (TOTAL_ROW.test(lead) || (!rawSymbol && description && TOTAL_ROW.test(description)))) return { kind: "ignored" };
  const currency = header.costCurrency ?? readCurrency(at(header.positionCurrencyColumn)) ?? options.defaultCurrency;
  const listingCurrency = readCurrency(at(header.listingCurrencyColumn));
  const exchangeCell = cell("exchange");
  const venueCell = exchangeCell.length <= MAX_SYMBOL_CELL ? exchangeCell : "";
  const { symbol: cleaned, exchange: market } = brokerListing(cleanSymbol(tickerCell), venueCell, listingCurrency ?? currency, header.layout);
  // A symbol suffix can supply a missing venue, but must not overwrite a conflicting exchange cell.
  const exchange = venueCell && venueCell !== market && conflictingIbkrVenues([venueCell, market]) ? venueCell : market;
  const ticker = cleaned.replace(/\//g, ".");
  const label = clip((ticker ? tickerCell : isin ?? (wkn && !description ? wkn : description)) || lead);
  const identifier = ticker || isin;
  const cusip = CUSIP.test(ticker) ? ticker : cusipCell ?? undefined;
  const sharedCurrency = header.sharedCurrency && header.listingCurrencyColumn === header.positionCurrencyColumn;
  const skip = (kind: keyof typeof SKIP_REASONS): RowReading => {
    const symbol = kind === "option" ? rawSymbol : kind === "badIsin" ? isinCell : identifier;
    return {
      kind: "skipped",
      skipped: skippedFileRow({
        setId: line,
        symbol: symbol && symbol.length <= MAX_SYMBOL_CELL ? symbol : null,
        ticker: ticker && ticker.length <= MAX_SYMBOL_CELL ? ticker : null,
        isin, wkn, cusip, exchange, listingCurrency, sharedCurrency, description,
      }, line, label, kind, SKIP_REASONS[kind]),
    };
  };
  if (PENDING_ROW.test(rawSymbol) || (!rawSymbol && description && PENDING_ROW.test(description))) return skip("pending");
  const plain = (text: string | null) => fold(text ?? "");
  if (/\*\*$/.test(rawSymbol) || CASH_SYMBOL.test(rawSymbol) || CASH_TYPE.test(type) || (header.layout === "ibkr" && type === "forex")
    || (description && CASH_DESCRIPTION.test(description))
    || (!ticker && !isin && !wkn && description && CASH_NAME.test(plain(description)))) {
    return skip("cash");
  }
  const upper = rawSymbol.trim().toUpperCase();
  if (OPTION_TYPE.test(type)
    || (header.layout !== null && /^(?:opt|fop|option|stockoption|stockindexoption|option on futures)$/.test(type))
    || OPTION_SYMBOLS.some((pattern) => pattern.test(upper)) || OPTION_SYMBOLS.some((pattern) => pattern.test(cleaned))
    || (header.layout === "ibkr" && /^[A-Z0-9.]+ \d{1,2}[A-Z]{3}\d{2} \d+(?:\.\d+)? [CP]$/.test(upper))
    || (description && /\b(?:call|put)\b/i.test(description) && /\d/.test(upper) && upper.length > 6)) {
    return skip("option");
  }
  const coupon = !!description && /\d(?:[.,]\d+)?\s*%/.test(description) && /\b\d{1,2}[/.]\d{1,2}[/.]\d{2,4}\b/.test(description);
  if (BOND_TYPE.test(type) || BOND_UNIT.test(cell("unit")) || CUSIP.test(ticker) || (!ticker && coupon)) return skip("bond");
  if ((header.layout === "ibkr" || header.layout === "saxo" || header.layout === "webull" || header.layout === "bea")
    && /^(?:fut|futures?|cfd|contracts for difference|crypto(?:currency)?|event|war|warrants?|structured products?)$/i.test(type)) {
    return skip("unsupported");
  }
  const quantityText = readDecimal(cell("quantity"), options.decimalComma(header.columns.quantity));
  if (!ticker && !isin) {
    const badIsin = ISIN_LIKE.test(isinCell);
    if (!badIsin && quantityText !== null && Number(quantityText) === 0) return skip("zero");
    // A code with no count is a holding the file could not count, whatever else the line says.
    if (quantityText === null && (wkn || cusipCell)) return skip("noShares");
    return skip(wkn ? "wknOnly" : badIsin ? "badIsin" : "noTicker");
  }
  // A symbol cell that is no ticker beside an ISIN is only the ISIN's company.
  if (ticker && !SYMBOL.test(ticker) && !isin) return skip("notSymbol");
  if (quantityText === null) return skip("noShares");
  const shareText = /^short$/i.test(at(header.sideColumn)) ? `-${quantityText.replace(/^-/, "")}` : quantityText;
  const shares = Number(shareText);
  const usableTicker = ticker && SYMBOL.test(ticker) ? ticker : null;
  const lookupTicker = usableTicker
    ? cleaned.replace(/^([A-Z0-9]+)\/([A-Z])(?=:|$)/, "$1-$2").replace(/\//g, ".")
    : null;
  let ibkr: IbkrRowInfo | undefined;
  if (header.layout === "ibkr") {
    const accountId = readIbkrField(cells, header.ibkrAccountIdColumns);
    const accountAlias = readIbkrField(cells, header.ibkrAccountAliasColumns);
    const model = readIbkrField(cells, header.ibkrModelColumns);
    const primaryCurrency = header.costCurrencyColumn === null
      ? header.costCurrency
      : (readCurrency(at(header.costCurrencyColumn)) ?? normalizeIbkrToken(at(header.costCurrencyColumn)));
    const { normSymbol, symbolVenue } = parseIbkrSymbol(tickerCell, primaryCurrency);
    const rawVenue = ibkrVenue(exchangeCell);
    ibkr = {
      scope: {
        level: header.detailColumn >= 0 ? readIbkrDetailLevel(at(header.detailColumn)) : null,
        accountId: accountId.value,
        accountAlias: accountAlias.value,
        accountColPresent: accountId.present || accountAlias.present,
        model: model.value,
        modelPresent: model.present,
        fieldConflict: accountId.conflict || accountAlias.conflict || model.conflict,
        section: options.sectionIndex,
      },
      conid: header.ibkrConidColumn >= 0 ? normalizeIbkrToken(at(header.ibkrConidColumn)) : null,
      normSymbol,
      rawExchange: exchangeCell,
      // Keep explicit symbol venue alongside market-wide labels (US/CN) or blank/routed exchanges without changing quote hints.
      symbolVenue: !rawVenue || isMarketWideIbkrVenue(rawVenue) ? symbolVenue : null,
      primaryCurrency,
    };
  }
  if (shares === 0) {
    const skippedRow = skip("zero");
    if (skippedRow.kind === "skipped" && ibkr?.scope.level === "summary") {
      return {
        ...skippedRow,
        ibkrZeroSummary: {
          setId: line, line,
          symbol: usableTicker ?? isin!,
          lookupSymbol: isin ?? lookupTicker!,
          ticker: lookupTicker,
          isin,
          wkn,
          exchange,
          listingCurrency,
          sharedCurrency,
          description,
          shareText,
          shares: 0,
          avgCost: null,
          currency,
          dateAcquired: readFileDate(cell("date"), options.now, options.dayFirst),
          ibkr,
        },
      };
    }
    return skippedRow;
  }
  const magnitude = Math.abs(shares);
  const perShare = number("costPerShare");
  const total = number("costTotal");
  const value = number("value");
  const gain = number("gain");
  // Merrill gives no cost column: the cost is the value less the unrealized gain.
  const avgCost = perShare !== null && perShare !== 0 ? Math.abs(perShare)
    : header.layout !== "saxo" && total !== null && total !== 0 ? tidy(Math.abs(total) / magnitude)
      : header.layout !== "saxo" && value !== null && gain !== null && value - gain !== 0 ? tidy(Math.abs(value - gain) / magnitude)
        : null;
  return {
    kind: "position",
    row: {
      setId: line, line,
      symbol: usableTicker ?? isin!,
      lookupSymbol: isin ?? lookupTicker!,
      ticker: lookupTicker,
      isin,
      wkn,
      exchange,
      listingCurrency,
      sharedCurrency,
      ...(cusip ? { cusip } : {}),
      description,
      shareText,
      shares,
      avgCost,
      currency,
      dateAcquired: readFileDate(cell("date"), options.now, options.dayFirst),
      ...(ibkr ? { ibkr } : {}),
    },
  };
}

export type PositionAmounts = Pick<ReadRow, "setId" | "line" | "cusip" | "shareText" | "shares" | "avgCost" | "currency" | "dateAcquired">;

export interface Section {
  header: Header;
  records: CsvRecord[];
  title: string | null;
}

export function isMarketWideIbkrVenue(venue: string): boolean {
  return venue === "US" || venue === "CN";
}
