/**
 * Reads a broker's positions export (the CSV a brokerage's positions or holdings page downloads, or
 * the first sheet of an Excel one) into the positions it lists: shares, cost and, where the file has one, the purchase date.
 */
import { readCalendarDate } from "../../utils/calendar-date";
import { isCurrencyCode } from "../../utils/currency-pair";
import { normalizeHeldCurrencyCode, resolveCurrencyUnit } from "../../utils/currency-units";
import { listingSuffixVenue } from "../../sources/listing-symbols";
import { parsePublicTickerKey } from "../../utils/exchanges";
import { asiaVenue, BROKER_LAYOUTS, brokerLayoutFor, brokerListing, qualifiedSaxoSymbol, type BrokerLayoutId } from "./brokers";
import {
  compareIbkrScope,
  conflictingIbkrScopePair,
  contradictoryIbkrRollup,
  dedupeIbkrScopeEvidence,
  IBKR_SCOPE_CONFLICT,
  IbkrScopeIndex,
  IbkrScopeWorkBudget,
  IbkrScopeWorkLimitError,
  ibkrScopeKey,
  ibkrScopeKeyWithoutSection,
  type IbkrDetailLevel,
  type IbkrRowScope,
  type IbkrScopeEvidence,
} from "./ibkr-scope";
import { conflictingIbkrVenues, IBKR_VENUE_CONFLICT, ibkrVenue, ibkrVenueIdentity, specificIbkrVenue } from "./listing";
import { readPositionsWorkbook } from "./xlsx";
import { errorMessage } from "../../utils/errors";

export type PositionsLayoutId =
  | "fidelity" | "schwab" | "vanguard" | "etrade" | "merrill"
  | "degiro" | "boursobank" | "comdirect" | "consorsbank" | "ing"
  | BrokerLayoutId | "generic";

/** How each layout is named to the person importing it. */
export const POSITIONS_LAYOUT_NAMES: Readonly<Record<PositionsLayoutId, string>> = {
  fidelity: "Fidelity positions export",
  schwab: "Schwab positions export",
  vanguard: "Vanguard holdings export",
  etrade: "E*TRADE portfolio export",
  merrill: "Merrill holdings export",
  degiro: "DEGIRO portfolio export",
  boursobank: "BoursoBank positions export",
  comdirect: "comdirect depot overview",
  consorsbank: "Consorsbank depot overview",
  ing: "ING depot valuation",
  ibkr: "Interactive Brokers open positions export",
  moomoo: "Futu/moomoo positions export",
  tiger: "Tiger Brokers positions export",
  longbridge: "Longbridge equity holdings export",
  webull: "Webull positions export",
  saxo: "Saxo holdings report",
  bea: "Bank of East Asia securities account export",
  generic: "Positions table",
};

/** The broker exports recognised by their columns, in the order the help names them. */
export const POSITIONS_EXPORT_BROKERS = [
  "Fidelity", "Schwab", "Vanguard", "E*TRADE", "Merrill", "DEGIRO", "BoursoBank", "comdirect", "Consorsbank", "ING",
  ...BROKER_LAYOUTS.map(({ name }) => name),
] as const;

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

/** A row that names something but is not imported, and why. */
export interface SkippedFileRow {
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

/** A skipped zero-share IBKR summary row retained only for read-only listing resolution and overlap validation. */
export interface IbkrZeroSummary {
  setId: number;
  lookupSymbol: string;
  symbol: string;
  ticker: string | null;
  normSymbol: string | null;
  isin: string | null;
  conid: string | null;
  exchange: string | null;
  currency: string | null;
  venues: string[];
  listingCurrency: string | null;
  sharedCurrency?: boolean;
  scope: IbkrRowScope;
  line: number;
}

/** A skipped nonzero IBKR merge group (e.g. netted to zero across accounts) retained only for overlap validation. */
export interface IbkrSkippedGroup {
  setId: number;
  lookupSymbol: string;
  symbol: string;
  ticker: string | null;
  isin: string | null;
  exchange: string | null;
  currency: string | null;
  listingCurrency: string | null;
  sharedCurrency?: boolean;
  evidence: IbkrScopeEvidence[];
  line: number;
}

const zeroSummariesByPositions = new WeakMap<readonly FilePosition[], readonly IbkrZeroSummary[]>();
const skippedGroupsByPositions = new WeakMap<readonly FilePosition[], readonly IbkrSkippedGroup[]>();

/** Validation-only zero-share IBKR summaries parsed alongside a `PositionsFile.positions` array. */
export function zeroSummariesForPositions(positions: readonly FilePosition[]): readonly IbkrZeroSummary[] | undefined {
  return zeroSummariesByPositions.get(positions);
}

/** Validation-only skipped nonzero IBKR groups (such as net-zero merges) parsed alongside `PositionsFile.positions`. */
export function skippedGroupsForPositions(positions: readonly FilePosition[]): readonly IbkrSkippedGroup[] | undefined {
  return skippedGroupsByPositions.get(positions);
}

export interface PositionsFile {
  layout: PositionsLayoutId;
  positions: FilePosition[];
  skipped: SkippedFileRow[];
  /** Zero-share IBKR summaries kept only for post-lookup overlap checks (never imported as positions). */
  ibkrZeroSummaries?: IbkrZeroSummary[];
  /** Skipped nonzero IBKR merge groups (e.g. netted to zero) kept only for post-lookup overlap checks. */
  ibkrSkippedGroups?: IbkrSkippedGroup[];
}

/** Why the file cannot be imported. */
export type PositionsFileProblem = "no-table" | "activity" | "too-many" | "empty" | "venues" | "scope";

export class PositionsFileError extends Error {
  constructor(message: string, readonly problem: PositionsFileProblem) {
    super(message);
    this.name = "PositionsFileError";
  }
}

/** The largest export read: a brokerage's positions file is kilobytes, so anything bigger is the wrong file. */
export const MAX_POSITIONS_FILE_BYTES = 5 * 1024 * 1024;

/** The most positions one import takes: every symbol is looked up, and the preview lists each. */
export const MAX_IMPORT_POSITIONS = 1000;

/** Bound raw IBKR scope rows before reconciliation so pathological multi-lot exports fail fast with guidance. */
export const MAX_IBKR_SCOPE_ROWS = 25_000;

/** Bound distinct validation-only IBKR zero-summary lookups so closed-position tails never trigger uncapped lookups. */
export const MAX_IBKR_ZERO_SUMMARY_LOOKUPS = 1000;

/** Deduplication key for read-only listing resolution of a validation-only IBKR zero summary. */
export function ibkrZeroLookupKey(
  zero: Pick<IbkrZeroSummary, "isin" | "ticker" | "symbol" | "exchange" | "listingCurrency" | "sharedCurrency" | "currency">,
): string {
  return zero.isin
    ? JSON.stringify(["isin", zero.isin, zero.exchange, zero.listingCurrency, !!zero.sharedCurrency, zero.currency, zero.ticker])
    : JSON.stringify(["sym", zero.ticker ?? zero.symbol, zero.exchange]);
}

/** Normalized CSV file symbols for one IBKR row (empty for ISIN-only rows). */
export function normalizedIbkrFileSymbols(
  normSymbol: string | null,
  ticker: string | null,
  symbol: string,
  isin: string | null,
): string[] {
  const raw = [
    ...(normSymbol ? [normSymbol] : []),
    ...(ticker ? [ticker] : []),
    ...(symbol && symbol !== isin ? [symbol] : []),
  ];
  const out = new Set<string>();
  for (const value of raw) {
    const base = parsePublicTickerKey(value).symbol.toUpperCase();
    if (!base) continue;
    out.add(base);
    const suffixed = listingSuffixVenue(base)?.symbol.toUpperCase();
    if (suffixed) out.add(suffixed);
  }
  return [...out].sort();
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

export type PositionsColumn =
  | "symbol" | "isin" | "wkn" | "description" | "quantity" | "costTotal" | "costPerShare" | "date"
  | "currency" | "securityType" | "unit" | "value" | "gain" | "cusip" | "exchange" | "price";
type Role = PositionsColumn;

/** Header names each column goes by, lower case, without accents, with units ($, #, ($)) and a currency (in EUR) taken off. */
const ENGLISH_ROLE_NAMES: Readonly<Record<Role, readonly string[]>> = {
  symbol: [
    "symbol", "ticker", "ticker symbol", "symbol/cusip", "security symbol", "stock symbol", "trading symbol",
    // DEGIRO's, which holds an ISIN or a ticker.
    "symbol/isin",
  ],
  isin: ["isin", "isin code", "isin/wkn", "wkn/isin", "isin / wkn", "wkn / isin"],
  wkn: ["wkn"],
  description: [
    "description", "security description", "investment name", "investment", "name", "security name", "fund name",
    "fund", "holding", "holding name", "asset name", "company", "company name", "instrument", "product",
  ],
  quantity: [
    "quantity", "qty", "shares", "units", "share quantity", "quantity held", "shares held", "shares/units",
    "units held", "share balance", "shares owned", "number of shares", "no. of shares",
  ],
  costTotal: [
    "cost basis total", "cost basis", "total cost basis", "total cost", "cost", "book value", "book cost",
    "adjusted cost basis", "adjusted cost", "cost basis amount", "purchase value", "amount invested",
  ],
  costPerShare: [
    "average cost basis", "avg cost basis", "average cost", "avg cost", "avg. cost", "average price", "avg price",
    "average cost per share", "avg cost/share", "cost per share", "cost/share", "cost per unit", "unit cost",
    "average unit cost", "price paid", "purchase price", "buy price", "entry price", "buying price", "buyingprice",
    "average open price", "avg. open price", "avg open price", "open price",
  ],
  date: [
    "date acquired", "acquired", "acquisition date", "acquired date", "acquired on", "purchase date",
    "date purchased", "open date", "date opened", "trade date",
  ],
  currency: ["currency", "ccy", "cost currency", "position currency", "trading currency", "price currency", "instrument currency"],
  securityType: [
    "security type", "asset type", "asset class", "security class", "investment type", "product type",
    "asset category", "instrument type",
  ],
  unit: ["unit type"],
  value: ["current value", "market value", "mkt val", "market val", "value", "total value", "ending value", "position value"],
  gain: [
    "unrealized gain/loss", "unrealized gain/loss dollar", "total gain/loss dollar", "total gain/loss", "gain/loss",
    "gain/loss dollar", "gain", "total gain", "unrealized gain", "unrealized p&l", "unrealized p/l", "amount variation",
  ],
  cusip: ["cusip", "cusip number"],
  exchange: ["exchange", "venue", "market", "listing exchange", "primary exchange", "trading venue", "reference exchange", "exchange code"],
  price: ["last price", "price", "share price", "current price", "closing", "closing price", "last", "lastprice"],
};

/** The same in French, German, Italian, Spanish and Dutch, read after the English. */
const LOCAL_ROLE_NAMES: Readonly<Record<Role, readonly string[]>> = {
  symbol: [
    "symbool/isin", "symbole/isin", "simbolo/isin", "symbole", "mnemo", "mnemonique", "code mnemonique",
    "kurzel", "kuerzel", "tickersymbol", "handelskurzel", "simbolo", "symbool",
  ],
  isin: ["code isin", "isin-code", "codice isin", "codigo isin"],
  wkn: ["wertpapierkennnummer"],
  description: [
    "libelle", "valeur", "nom", "titre", "designation", "nom du titre", "nom de la valeur", "produit",
    "bezeichnung", "wertpapier", "wertpapiername", "wertpapierbezeichnung", "name des wertpapiers", "titel", "produkt",
    "denominazione", "titolo", "strumento", "descrizione", "nome", "prodotto",
    "valor", "producto", "instrumento", "descripcion", "denominacion", "activo",
    "naam", "fonds", "omschrijving", "effect", "fondsnaam",
    // Spanish for a name, French for a count: a Spanish table names its count otherwise.
    "nombre",
  ],
  quantity: [
    "quantite", "qte", "nombre de titres", "nb titres", "nb de titres", "nbre de titres", "nombre de parts",
    "stuck", "stueck", "stuckzahl", "stuck / nom.", "stuck/nom.", "stuck/nom", "stuck / nominale", "stuck/nominale",
    "stuck/nominal", "stuck / nominal", "anzahl", "bestand", "menge", "stk.", "stk",
    // Italian fund units, never a bare "quote", which an English table means as a price.
    "quantita", "numero titoli", "num. titoli", "n. titoli", "numero quote", "n. quote", "quote possedute",
    "cantidad", "titulos", "numero de titulos", "num. titulos", "participaciones",
    "aantal", "stuks", "aantal stuks", "nombre",
  ],
  costTotal: [
    "montant investi", "valeur d'achat", "cout total", "prix de revient total", "prix de revient global", "cout d'acquisition",
    "einstandswert", "kaufwert", "anschaffungswert", "anschaffungskosten", "investiert", "investierter betrag", "kaufsumme",
    "valore di carico", "controvalore di carico", "costo totale", "valore d'acquisto", "costo di acquisto",
    "importe invertido", "coste total", "valor de compra", "coste de adquisicion", "importe de compra",
    "aankoopwaarde", "totale kostprijs", "kostprijs totaal", "geinvesteerd", "aankoopbedrag",
  ],
  costPerShare: [
    "pru", "p.r.u.", "prix de revient unitaire", "prix de revient", "prix moyen", "prix moyen d'achat", "cours moyen",
    "cours de revient", "prix d'achat moyen", "prix d'achat", "cours d'achat", "pam",
    "einstandskurs", "einstandskurs inkl. nk", "einstandskurs inkl nk", "einstandspreis", "kaufkurs", "durchschnittskurs",
    "durchschnittlicher kaufkurs", "mittlerer kaufkurs", "kaufpreis", "einstiegskurs", "einstand",
    "prezzo medio", "prezzo medio di carico", "prezzo medio carico", "pmc", "prezzo di carico", "prezzo carico",
    "prezzo medio di acquisto", "prezzo d'acquisto", "prezzo di acquisto", "costo medio",
    "precio medio", "precio medio de compra", "coste medio", "precio de compra", "precio compra", "cambio medio",
    "aankoopkoers", "gemiddelde aankoopkoers", "gem. aankoopkoers", "gak", "aankoopprijs", "gemiddelde aankoopprijs",
    "kostprijs", "gemiddelde prijs",
  ],
  date: [
    "date d'achat", "date d'acquisition", "kaufdatum", "erwerbsdatum", "anschaffungsdatum",
    "data acquisto", "data di acquisto", "fecha de compra", "fecha compra", "fecha de adquisicion",
    "aankoopdatum", "datum aankoop",
    // English and French, after every more specific name.
    "date",
  ],
  currency: [
    "devise", "monnaie", "devise de cotation", "wahrung", "waehrung", "whg.", "whg", "handelswahrung",
    "valuta", "divisa", "moneda", "munt",
  ],
  securityType: [
    "type de titre", "type d'actif", "classe d'actifs", "categorie", "type de valeur",
    "wertpapierart", "gattung", "assetklasse", "anlageklasse", "anlageart", "kategorie",
    "tipo di strumento", "tipologia", "tipo de activo", "tipo de producto", "clase de activo",
    "soort", "type product", "beleggingssoort",
  ],
  // ING's Einheitskennzeichen: Stück for shares, Nominale for a bond's face value.
  unit: ["einheitskennzeichen", "einheit"],
  value: [
    "valorisation", "montant", "montant estime", "valeur estimee", "valeur de marche", "valeur actuelle",
    "kurswert", "marktwert", "wert", "aktueller wert", "gesamtwert", "depotwert",
    "controvalore", "valore", "valore di mercato", "controvalore di mercato",
    "valoracion", "valor de mercado", "importe", "valor actual",
    "waarde", "marktwaarde", "huidige waarde", "positiewaarde",
  ],
  gain: [
    "+/- value", "+/- values", "+/-value", "plus-value", "plus ou moins-value", "+/- value latente", "plus-value latente",
    "gewinn/verlust", "gewinn / verlust", "g/v", "guv",
    "utile/perdita", "plus/minusvalenza", "ganancia/perdida", "ganancias/perdidas", "winst/verlies", "ongerealiseerde winst/verlies",
  ],
  cusip: [],
  exchange: [
    "place de cotation", "place de marche", "place", "marche", "bourse",
    "borse", "boerse", "handelsplatz", "borsenplatz", "marktplatz",
    "mercato", "borsa", "mercado", "bolsa", "beurs",
  ],
  price: [
    "dernier cours", "cours", "cours actuel", "dernier",
    "kurs", "aktuell", "akt. kurs", "aktueller kurs", "bewertungskurs", "schlusskurs", "letzter kurs",
    "prezzo", "ultimo prezzo", "prezzo attuale", "prezzo di mercato",
    "precio", "ultimo precio", "precio actual", "cotizacion",
    "koers", "slotkoers", "laatste koers", "huidige koers",
  ],
};

const ROLES = Object.keys(ENGLISH_ROLE_NAMES) as Role[];
const ROLE_NAMES: Readonly<Record<Role, readonly string[]>> = Object.fromEntries(
  ROLES.map((role) => [role, [...ENGLISH_ROLE_NAMES[role], ...LOCAL_ROLE_NAMES[role]]]),
) as unknown as Record<Role, readonly string[]>;
/** The names a header in English goes by: one whose columns go by none of them is in another language. */
const ENGLISH: ReadonlySet<string> = new Set([...Object.values(ENGLISH_ROLE_NAMES).flat(), "date", "amount"]);

/** Columns of an activity export (trades, dividends, transfers): its rows are not holdings. */
const ACTIVITY_COLUMN = new RegExp([
  "transacti", "^trans code$", "^action$", "^activity$", "^side$", "^buy\\/sell$", "^b\\/s$", "^trade type$", "^order type$",
  "^settlement date$", "^process date$", "^run date$", "^booking date$", "^value date$",
  "^buchungstag$", "^buchungsdatum$", "^geschaftstag$", "^ausfuhrungskurs$", "^ausfuhrungsdatum$", "^kauf\\/verkauf$",
  "^date d'operation$", "^date operation$", "^date de valeur$", "^sens$", "^achat\\/vente$",
  "^data operazione$", "^data valuta$", "^fecha (?:de )?operacion$", "^fecha valor$", "^compra\\/venta$",
  // Not a plain Valuta: the value date in German, the currency in Dutch and Italian.
  "^mutatie$", "^uitvoeringsplaats$", "^valutadatum$",
].join("|"));
/**
 * Columns a positions table can have too (a reference, an order number): an
 * activity export's only beside the time of day each row happened at.
 */
const WEAK_ACTIVITY_COLUMN = /^(?:reference|order ?id|order-id|orderid|referenz|referentie|riferimento)$/;
const TIME_COLUMN = /^(?:time|tijd|zeit|uhrzeit|heure|ora|hora|datetime|timestamp)$/;
/** A plain Type column is a trade's side in a trade history, and a holding's account type (Cash, Margin) in Fidelity's positions. */
const TYPE_COLUMN = new Set(["type", "kind", "typ", "tipo", "soort", "art"]);
/** A trade's side or an activity's kind, in any of the languages read (`BUY - MARKET`). Not Short: Fidelity's Type says a holding is short. */
const TRADE_SIDE = new RegExp(`^(?:b|s)$|^(?:${[
  "buy", "sell", "bought", "sold", "you bought", "you sold", "short sell", "dividends?", "reinvest(?:ment)?", "interest",
  "deposit", "withdrawal", "transfer", "savings plan", "distribution", "cash top-up", "cash withdrawal", "custody fee", "stock split",
  "kauf", "verkauf", "sparplan", "ausschuttung", "dividende", "einzahlung", "auszahlung", "zinsen", "einlieferung", "auslieferung",
  "achat", "vente", "versement", "retrait", "acquisto", "vendita", "dividendo", "compra", "venta", "aankoop", "verkoop", "koop",
].join("|")})\\b`, "i");

/** The broker exports' default currency: their positions are in US dollars. */
const US_LAYOUTS: ReadonlySet<PositionsLayoutId> = new Set(["fidelity", "schwab", "vanguard", "etrade", "merrill"]);

/** A US brokerage's export, whose accounts hold US listings in US dollars. */
export function isUsBrokerLayout(layout: PositionsLayoutId): boolean {
  return US_LAYOUTS.has(layout);
}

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
/** A CUSIP where a ticker should be: a security with no ticker, which a broker's export means a bond or CD. */
const CUSIP = /^[0-9]{3}[0-9A-Z]{5}[0-9]$/;
const SYMBOL = /^[A-Z0-9^][A-Z0-9.\-=^:]{0,19}$/;
/** A symbol cell with nothing else on its row, read as a ticker only when written as one: upper case and short, or a number with a suffix or venue (0700.HK, 5:HKG). */
const LONE_TICKER = /^(?:[A-Z][A-Z0-9.\-/]{0,9}|\d[A-Z0-9]{0,5}(?=[.:]))(?:\.[A-Z]{1,3})?(?::[A-Z][A-Z0-9]{1,7})?$/;
/** Any other spelling could be a heading, a year or a page number: a ticker only where the row marks its share count as missing (--). */
const LONE_UNCOUNTED_TICKER = /^(?=.{1,15}$)(?:[a-z0-9][a-z0-9.\-/:]*|[A-Z0-9][A-Z0-9.\-/:]*)$/;
/** An ISIN with a character wrong, missing or added: it names a security, though not which. */
const ISIN_LIKE = /^[A-Z]{2}[A-Z0-9]{8,10}\d$/;

/** The longest cell each reading looks at. */
const MAX_HEADER_CELL = 80;
const MAX_NUMBER_CELL = 40;
const MAX_SYMBOL_CELL = 40;
const MAX_LABEL = 60;

function clip(text: string): string {
  return text.length > MAX_LABEL ? `${text.slice(0, MAX_LABEL - 1).trimEnd()}…` : text;
}

/** Text without accents, lower case: Quantité, QUANTITE and quantite are one name. */
function fold(text: string): string {
  return text.normalize("NFKD").replace(/\p{M}/gu, "").replace(/ß/g, "ss").toLowerCase();
}

/**
 * An ISIN as written in a cell (spaces allowed): two letters, nine letters or
 * digits, and a check digit that holds. Null for anything else.
 */
export function readIsin(text: string): string | null {
  if (text.length > 20) return null;
  const code = text.replace(/\s+/g, "").toUpperCase();
  if (!/^[A-Z]{2}[A-Z0-9]{9}\d$/.test(code)) return null;
  const digits = [...code.slice(0, -1)].map((char) => /\d/.test(char) ? char : String(char.charCodeAt(0) - 55)).join("");
  let sum = 0;
  for (let index = 0; index < digits.length; index += 1) {
    const digit = Number(digits[digits.length - 1 - index]) * (index % 2 === 0 ? 2 : 1);
    sum += digit > 9 ? digit - 9 : digit;
  }
  return (10 - (sum % 10)) % 10 === Number(code.at(-1)) ? code : null;
}

/**
 * A CUSIP as written in a cell (spaces and dashes allowed), with the leading zeros a spreadsheet takes
 * off one in all digits put back when its check digit holds. Null for anything else.
 */
export function readCusip(text: string | null | undefined): string | null {
  if (!text || text.length > 20) return null;
  const code = text.toUpperCase().replace(/[^A-Z0-9*@#]/g, "");
  if (/^[A-Z0-9*@#]{8}\d$/.test(code)) return /^0+$/.test(code) ? null : code;
  if (!/^\d{5,8}$/.test(code)) return null;
  const padded = code.padStart(9, "0");
  return checksAsCusip(padded) ? padded : null;
}

/** Whether nine digits end in the check digit of a CUSIP. */
function checksAsCusip(code: string): boolean {
  const sum = [...code.slice(0, 8)].reduce((total, char, index) => {
    const digit = Number(char) * (index % 2 ? 2 : 1);
    return total + Math.floor(digit / 10) + digit % 10;
  }, 0);
  return (10 - (sum % 10)) % 10 === Number(code[8]);
}

/** The ISINs a CUSIP is part of: a US security's, and a Canadian one's. */
export function isinsOfCusip(cusip: string): string[] {
  return ["US", "CA"].flatMap((country) => {
    for (let check = 0; check < 10; check += 1) {
      const isin = readIsin(`${country}${cusip}${check}`);
      if (isin) return [isin];
    }
    return [];
  });
}

/** A WKN: six letters and digits, at least one a digit. */
function readWkn(text: string): string | null {
  const code = text.trim().toUpperCase();
  return /^[A-Z0-9]{6}$/.test(code) && /\d/.test(code) ? code : null;
}

interface HeaderCell {
  /** The names the cell goes by: as written, with its unit or currency taken off, a camel case split. */
  names: string[];
  /** The currency the column says its amounts are in (Kaufkurs in EUR, Valeur (€)). */
  currency: string | null;
}

/** A name and the currency after it: Kaufkurs in EUR, Valeur (€), Value EUR. */
const HEADER_CURRENCY = /^(.+?)(?:\s+(?:in|en|em|di|im)\s+|\s*[([]\s*|\s+)([a-z]{3}|€|£)\s*[)\]]?$/;

function readHeaderCell(cell: string): HeaderCell {
  if (cell.length > MAX_HEADER_CELL) return { names: [], currency: null };
  // camelCase (BoursoBank's buyingPrice) and snake_case (transaction_id) read as words.
  const spaced = cell.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/_/g, " ");
  const raw = fold(cell.replace(/\s+/g, " ").trim());
  // A percent column (Gain %) is never a share count, a cost or a value.
  if (!raw || raw.includes("%")) return { names: [], currency: null };
  const names = new Set<string>();
  let currency: string | null = null;
  const add = (value: string | undefined) => {
    const name = (value ?? "").replace(/\(\s*[$#]\s*\)/g, "").replace(/[$#*:]/g, "").replace(/^[ø⌀]\s*/, "")
      .replace(/\s+/g, " ").trim();
    if (!name) return;
    names.add(name);
    // Kaufkurs in EUR, Valeur (€), Value EUR: the name, and the currency its amounts are in.
    const priced = HEADER_CURRENCY.exec(name);
    if (priced) {
      const code = priced[2] === "€" ? "EUR" : priced[2] === "£" ? "GBP" : priced[2]!.toUpperCase();
      if (isCurrencyCode(code)) {
        names.add(priced[1]!.trim());
        currency ??= code;
      }
    }
  };
  add(raw);
  add(fold(spaced.replace(/\s+/g, " ").trim()));
  // Schwab: "Qty (Quantity)", "Mkt Val (Market Value)".
  const paren = /^(.*?)\((.*)\)\s*$/.exec(raw);
  if (paren) {
    add(paren[1]);
    add(paren[2]);
  }
  return { names: [...names], currency };
}

interface Header {
  columns: Partial<Record<Role, number>>;
  /** Every name the header's cells go by, for telling the layouts apart. */
  names: Set<string>;
  activity: boolean;
  /** A plain Type column, which makes the table a trade history when it holds buys and sells. */
  typeColumn: number | null;
  /** The cost's currency, as its column's name says it (Kaufkurs in EUR). */
  costCurrency: string | null;
  /** The column that says the cost's currency, and the one that says the listing's (DEGIRO's local value). */
  costCurrencyColumn: number | null;
  /** Named columns override broker defaults for values, independently of the IBKR rollup key. */
  positionCurrencyColumn: number | null;
  listingCurrencyColumn: number | null;
  sharedCurrency: boolean;
  /** Whether its names are in another language than English, whose numbers write a decimal comma. */
  local: boolean;
  layout: PositionsLayoutId | null;
  detailColumn: number;
  sideColumn: number;
  ibkrAccountIdColumns: number[];
  ibkrAccountAliasColumns: number[];
  ibkrModelColumns: number[];
  ibkrConidColumn: number;
}

/**
 * Each role's column is the one with its most specific name, wherever it
 * stands: Trade Date before Date, Average Cost before Cost. A column serves
 * one role.
 */
function assignRoles(cellNames: readonly (readonly string[])[], aliases?: Partial<Record<Role, readonly string[]>>): Partial<Record<Role, number>> {
  const columns: Partial<Record<Role, number>> = {};
  const taken = new Set<number>();
  for (const role of ROLES) {
    const roleNames = aliases?.[role] ? [...aliases[role], ...ROLE_NAMES[role]] : ROLE_NAMES[role];
    let best = -1;
    let bestRank = Infinity;
    for (let index = 0; index < cellNames.length; index += 1) {
      if (taken.has(index)) continue;
      for (const name of cellNames[index]!) {
        const rank = roleNames.indexOf(name);
        if (rank >= 0 && rank < bestRank) {
          best = index;
          bestRank = rank;
        }
      }
    }
    if (best >= 0) {
      columns[role] = best;
      taken.add(best);
    }
  }
  return columns;
}

/** DEGIRO's local value column: its cells are the currency, the unnamed column after it the amount. */
const LOCAL_VALUE = new Set(["local value", "lokale waarde", "lokaler wert", "valeur locale", "valore locale", "valor local"]);

/**
 * A layout a header's names belong to, beyond the US brokers' (`layoutOf`),
 * each by names no other export uses together.
 */
function europeanLayout(has: (name: string) => boolean, names: ReadonlySet<string>): PositionsLayoutId | null {
  if ([...names].some((name) => /^symbo[a-z]*\/isin$/.test(name))) return "degiro";
  if (has("buyingprice") && has("lastprice") && has("isin")) return "boursobank";
  if (has("einheitskennzeichen") && has("wertpapiername")) return "ing";
  if (has("einstandskurs inkl. nk") || (has("stuck/nominal") && has("gattung"))) return "consorsbank";
  if ((has("kaufkurs in eur") || has("kaufwert in eur")) && has("bezeichnung")) return "comdirect";
  return null;
}

function readHeader(cells: readonly string[]): Header | null {
  const filled = cells.filter((cell) => cell.trim());
  if (filled.length < 2 || filled.some((cell) => readNumber(cell, false) !== null)) return null;
  const headerCells = cells.map(readHeaderCell);
  const cellNames = headerCells.map((cell) => cell.names);
  const names = new Set(cellNames.flat());
  const has = (name: string) => names.has(name);
  const ibkrSection = /^open positions$/i.test(cells[0] ?? "") && /^header$/i.test(cells[1] ?? "");
  const ibkrTrades = (/^trades$/i.test(cells[0] ?? "") && /^header$/i.test(cells[1] ?? "") && has("data discriminator"))
    || (has("trade id") && (has("conid") || has("currency primary")));
  const broker = brokerLayoutFor(has, ibkrSection);
  const layout = broker?.id ?? europeanLayout(has, names);
  // DEGIRO's English Amount is its share count, and its local value column the listing's currency.
  const named = layout === "degiro"
    ? cellNames.map((list) => list.flatMap((name) => name === "amount" ? ["quantity"] : LOCAL_VALUE.has(name) ? [] : [name]))
    : cellNames;
  const columns = assignRoles(named, broker?.aliases);
  const typeIndex = cellNames.findIndex((list) => list.some((name) => TYPE_COLUMN.has(name)));
  const typeColumn = typeIndex >= 0 ? typeIndex : null;
  const local = !broker && Object.values(columns).some((index) => {
    const list = named[index!] ?? [];
    return list.length > 0 && !list.some((name) => ENGLISH.has(name));
  });
  // An activity table starts a section of its own, so its rows never read as holdings of the table above it.
  const activity = ibkrTrades || (!ibkrSection && filled.length >= 3 && ([...names].some((name) => !(broker && name === "side") && ACTIVITY_COLUMN.test(name))
    || ([...names].some((name) => WEAK_ACTIVITY_COLUMN.test(name)) && [...names].some((name) => TIME_COLUMN.test(name)))));
  const currencies = readCurrencyColumns(headerCells, named, columns);
  const cost = named.findIndex((labels) => labels.includes("cost currency") || labels.includes("position currency"));
  const trading = named.findIndex((labels) =>
    labels.includes("trading currency") || labels.includes("price currency") || labels.includes("instrument currency"));
  if (broker) {
    const currencyColumn = broker.currencies.map((name) => cellNames.findIndex((list) => list.includes(name))).find((index) => index >= 0) ?? -1;
    if (currencyColumn >= 0) {
      currencies.read.costCurrencyColumn = currencyColumn;
      currencies.listing = currencyColumn;
    }
  }
  if (layout === "degiro") {
    const localValue = cellNames.findIndex((list) => list.some((name) => LOCAL_VALUE.has(name)));
    if (localValue >= 0) currencies.listing = localValue;
  }
  const detailColumn = cellNames.findIndex((list) => list.some((name) => name === "level of detail" || name === "data discriminator"));
  const sideColumn = broker ? cellNames.findIndex((list) => list.includes("side") || list.includes("position side")) : -1;
  const ibkr = layout === "ibkr";
  const ibkrAccountIdColumns = ibkr ? cellNames.flatMap((list, index) =>
    list.some((name) => name === "client account id" || name === "account id" || name === "account") ? [index] : []) : [];
  const ibkrAccountAliasColumns = ibkr ? cellNames.flatMap((list, index) =>
    list.some((name) => name === "account alias" || name === "acct alias") ? [index] : []) : [];
  const ibkrModelColumns = ibkr ? cellNames.flatMap((list, index) =>
    list.some((name) => name === "model" || name === "model code") ? [index] : []) : [];
  const ibkrConidColumn = ibkr ? cellNames.findIndex((list) => list.some((name) => name === "conid" || name === "contract id")) : -1;
  const header: Header = {
    columns, names, activity, typeColumn, local, layout, detailColumn, sideColumn,
    ibkrAccountIdColumns, ibkrAccountAliasColumns, ibkrModelColumns, ibkrConidColumn, ...currencies.read,
    positionCurrencyColumn: cost >= 0 ? cost : currencies.read.costCurrencyColumn,
    sharedCurrency: trading < 0 && cost < 0 && columns.price === undefined,
  };
  header.listingCurrencyColumn = trading >= 0 ? trading : currencies.listing;
  if (cost >= 0 && header.listingCurrencyColumn === cost) {
    // A named cost currency alone is not evidence of the trading currency.
    const remaining = named.map((labels, index) => index === cost ? [] : labels);
    header.listingCurrencyColumn = readCurrencyColumns(headerCells, remaining, columns).listing;
  }
  // With one explicit unit and one plain currency, the latter supplies the
  // other unit. Leave broker-specific columns and the Flex rollup key alone.
  if (!broker && layout !== "degiro" && (cost >= 0) !== (trading >= 0)) {
    const plain = named.flatMap((labels, index) =>
      labels.includes("currency") || labels.includes("ccy") ? [index] : []);
    if (plain.length === 1) {
      if (cost >= 0) header.listingCurrencyColumn = plain[0]!;
      else header.positionCurrencyColumn = plain[0]!;
    }
  }
  if (activity) return header;
  const identified = columns.symbol !== undefined || columns.description !== undefined || columns.isin !== undefined || columns.wkn !== undefined;
  return identified && columns.quantity !== undefined ? header : null;
}

/**
 * Which currency column says the cost's currency and which the listing's: a
 * Currency column after the cost (ING's Einstandskurs, Währung) is the
 * cost's, one after a price or a value the listing's, one standing alone
 * both. A cost whose column names its currency (Kaufkurs in EUR) is in that
 * currency whatever the others say.
 */
function readCurrencyColumns(
  cells: readonly HeaderCell[],
  names: readonly (readonly string[])[],
  columns: Partial<Record<Role, number>>,
): { read: Pick<Header, "costCurrency" | "costCurrencyColumn" | "listingCurrencyColumn">; listing: number | null } {
  const roleAt = new Map(Object.entries(columns).map(([role, index]) => [index, role as Role]));
  let cost: number | null = null;
  let listing: number | null = null;
  let both: number | null = null;
  for (let index = 0; index < names.length; index += 1) {
    if (!names[index]!.some((name) => ROLE_NAMES.currency.includes(name))) continue;
    // The nearest column to its left that has a role says what it is the currency of.
    let left = index - 1;
    while (left >= 0 && !roleAt.has(left)) left -= 1;
    const role = left >= 0 ? roleAt.get(left) : undefined;
    if (role === "costPerShare" || role === "costTotal") cost ??= index;
    else if (role === "price" || role === "value" || role === "gain") listing ??= index;
    else both ??= index;
  }
  const costIndex = columns.costPerShare ?? columns.costTotal;
  const costCurrency = costIndex === undefined ? null : cells[costIndex]?.currency ?? null;
  return {
    // A lone Currency after a price or a value is the cost's too: a table that writes one currency writes it once.
    read: { costCurrency, costCurrencyColumn: cost ?? both ?? listing, listingCurrencyColumn: null },
    listing: listing ?? both ?? (costCurrency ? cost : null),
  };
}

function layoutOf(header: Header, schwabTitle: boolean): PositionsLayoutId {
  const has = (name: string) => header.names.has(name);
  if (header.layout) return header.layout;
  if (has("account number") && has("last price") && has("current value")) return "fidelity";
  if (has("investment name") && has("share price") && has("total value")) return "vanguard";
  if (has("price paid") && has("last price")) return "etrade";
  if (has("cob date") || (has("security description") && has("cusip") && has("account registration"))) return "merrill";
  if (schwabTitle || (has("security type") && (has("mkt val") || has("market value")) && has("cost basis"))) return "schwab";
  return "generic";
}

/**
 * The broker whose transaction export a header is, when that broker offers
 * no positions export to import instead: its activity is refused saying so.
 */
function transactionExportBroker(names: ReadonlySet<string>): string | null {
  const has = (name: string) => names.has(name);
  if (has("transaction id") && has("category") && has("asset class")) return "Trade Republic";
  if (has("reference") && has("asset type") && has("isin") && has("shares")) return "Scalable Capital";
  if (has("ticker") && has("price per share") && has("total amount")) return "Revolut";
  return null;
}

/** DEGIRO's account statement or transactions export, whose Portfolio export is the one to import. */
function degiroActivity(names: ReadonlySet<string>): boolean {
  const has = (name: string) => names.has(name);
  return (has("order id") || has("orderid")) && (has("isin") && (has("fx") || has("venue") || has("uitvoeringsplaats") || has("beurs") || has("reference exchange")));
}

interface CsvRecord {
  line: number;
  cells: string[];
}

/** RFC 4180 records: quoted cells may hold the delimiter, doubled quotes and line breaks. */
function readRecords(text: string, delimiter: string): CsvRecord[] {
  const records: CsvRecord[] = [];
  let cells: string[] = [];
  let cell = "";
  let quoted = false;
  let line = 1;
  let start = 1;
  const endCell = () => {
    cells.push(cell.trim());
    cell = "";
  };
  const endRecord = () => {
    endCell();
    records.push({ line: start, cells });
    cells = [];
  };
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]!;
    if (quoted) {
      if (char === "\"") {
        if (text[index + 1] === "\"") {
          cell += "\"";
          index += 1;
        } else {
          quoted = false;
        }
      } else {
        if (char === "\n") line += 1;
        cell += char;
      }
      continue;
    }
    if (char === "\"") {
      quoted = true;
    } else if (char === delimiter) {
      endCell();
    } else if (char === "\n" || char === "\r") {
      if (char === "\r" && text[index + 1] === "\n") index += 1;
      endRecord();
      line += 1;
      start = line;
    } else {
      cell += char;
    }
  }
  if (cell || cells.length > 0) endRecord();
  return records;
}

/**
 * A number as the exports write one: `$1,234.56`, `+$1.14`, `-$2.97`,
 * `(1,234.56)`, `1,000`, `1'234.50`, `USD 1895.00`; with a decimal comma,
 * `1.234,56`, `1 234,56` and `1234,56 €`. Null for `--`, `n/a`, `Incomplete`
 * and anything else that is not a number.
 */
function readDecimal(text: string, decimalComma: boolean): string | null {
  if (text.length > MAX_NUMBER_CELL) return null;
  let value = text.trim();
  if (!value) return null;
  // A currency's code before or after the amount (DEGIRO's USD 1895.00, 1.234,56 EUR).
  value = value.replace(/^[A-Z]{3}\s*(?=[-+(\d.,])/, "").replace(/(?<=[\d)])\s*[A-Z]{3}$/, "").trim();
  let negative = false;
  if (/^\(.*\)$/.test(value)) {
    negative = true;
    value = value.slice(1, -1).trim();
  }
  // Spaces (1 234,56, with a no-break space as French exports write it) and Swiss apostrophes group thousands.
  value = value.replace(/[$€£¥\s]/g, "").replace(/(?<=\d)['’](?=\d{3}(?!\d))/g, "");
  if (value.startsWith("+")) value = value.slice(1);
  if (value.startsWith("-")) {
    negative = !negative;
    value = value.slice(1);
  }
  if (decimalComma) {
    if (!/^\d{1,3}(?:\.\d{3})+(?:,\d+)?$|^\d*(?:,\d+)?$/.test(value)) return null;
    value = value.replace(/\./g, "").replace(",", ".");
  } else {
    if (!/^\d{1,3}(?:,\d{3})+(?:\.\d*)?$|^\d*\.?\d*$/.test(value)) return null;
    value = value.replace(/,/g, "");
  }
  if (!/\d/.test(value)) return null;
  return negative ? `-${value}` : value;
}

function readNumber(text: string, decimalComma: boolean): number | null {
  const value = readDecimal(text, decimalComma);
  return value === null ? null : Number(value);
}

/** No date is longer: a longer cell is not one, and is not searched. */
const MAX_DATE_CELL = 40;
/** 1/15/2025, 15/1/2025, and the day-first dashed 15-01-2025 and dotted 15.01.25 Europe writes. */
const SLASHED_DATE = /^(\d{1,2})\/(\d{1,2})\/(\d{2}|\d{4})$/;
const DAY_FIRST_DATE = /^(\d{1,2})([-.])(\d{1,2})\2(\d{2}|\d{4})$/;

/** A purchase date as YYYY-MM-DD. */
function readFileDate(text: string, now: Date, dayFirst: boolean): string | null {
  if (text.length > MAX_DATE_CELL) return null;
  const value = text.trim().split(/\s+(?=\d{1,2}:\d{2})/)[0] ?? "";
  if (!value) return null;
  const slashed = SLASHED_DATE.exec(value);
  const european = DAY_FIRST_DATE.exec(value);
  let date: string | null;
  if (slashed) {
    const [first, second] = [Number(slashed[1]), Number(slashed[2])];
    const year = slashed[3]!.length === 2 ? 2000 + Number(slashed[3]) : Number(slashed[3]);
    const [month, day] = first > 12 || (dayFirst && second <= 12) ? [second, first] : [first, second];
    date = readCalendarDate(`${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`);
  } else if (european) {
    const year = european[4]!.length === 2 ? 2000 + Number(european[4]) : Number(european[4]);
    date = readCalendarDate(`${year}-${european[3]!.padStart(2, "0")}-${european[1]!.padStart(2, "0")}`);
  } else {
    date = readCalendarDate(value);
  }
  return date && date <= now.toISOString().slice(0, 10) ? date : null;
}

function readCurrency(text: string): string | null {
  const raw = text.trim();
  if (!raw || raw.length > 8) return null;
  if (raw === "€") return "EUR";
  if (raw === "£") return "GBP";
  const code = normalizeHeldCurrencyCode(raw);
  // Pence (GBp, GBX) are a unit of the pound, kept as the file writes them.
  if (resolveCurrencyUnit(code).divisor !== 1) return code;
  return /^[A-Z]{3}$/.test(code) && isCurrencyCode(code) ? code : null;
}

/** The symbol cleaned of the marks exports add, such as Fidelity's `**` core money market. */
function cleanSymbol(text: string): string {
  // Too long for a ticker: kept as written, so it is skipped as not one.
  if (text.length > MAX_SYMBOL_CELL) return text.trim().toUpperCase();
  const symbol = text.trim().replace(/\*+$/, "").toUpperCase();
  if (!symbol || /^-+$/.test(symbol) || /^n\/?a$/i.test(symbol)) return "";
  return symbol;
}

interface IbkrRowInfo {
  scope: IbkrRowScope;
  conid: string | null;
  normSymbol: string | null;
  rawExchange: string;
  /** Explicit venue encoded on the symbol (e.g. ABC.HK -> HKG, SAP.DE -> XETRA) when ListingExchange leaves it open. */
  symbolVenue: string | null;
  primaryCurrency: string | null;
}

interface ReadRow {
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

type RowReading =
  | { kind: "position"; row: ReadRow }
  | { kind: "skipped"; skipped: SkippedFileRow; ibkrZeroSummary?: IbkrReadRow }
  | { kind: "ignored" };

interface RowOptions {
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

function readRow(record: CsvRecord, header: Header, options: RowOptions): RowReading {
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

/** Text two rows can be compared by: Xetra and XETRA, GBX and GBP are one. */
function listingPart(text: string | null, currency = false): string | null {
  if (!text) return null;
  return currency ? resolveCurrencyUnit(text).currency.toUpperCase() : fold(text).replace(/\s+/g, " ").trim();
}

/**
 * Whether two rows of one ISIN or symbol can be one position: their ticker,
 * venue and listing currency agree where both name one. IWDA on Amsterdam and
 * EUNL on Xetra are one fund on two listings, held twice.
 */
function sameListing(left: ReadRow, right: ReadRow): boolean {
  const agree = (a: string | null, b: string | null) => a === null || b === null || a === b;
  if (left.ibkr && right.ibkr
    && conflictingIbkrVenues([
      ...ibkrRowVenueConstraints(left as IbkrReadRow),
      ...ibkrRowVenueConstraints(right as IbkrReadRow),
    ])) {
    return false;
  }
  return agree(left.ticker, right.ticker)
    && agree(listingPart(left.exchange), listingPart(right.exchange))
    && agree(listingPart(left.listingCurrency, true), listingPart(right.listingCurrency, true));
}

/**
 * Assign the first compatible set in file order before splitting for lookup.
 * A blank can match either of two incompatible rows. Check all representatives
 * of a set and keep repeated declarations where they first appeared.
 */
function groupForLookup(entries: ReadRow[], remaining: number) {
  const sets: ReadRow[][] = [];
  const byRepKey = new Map<string, number>();
  const groups = new Map<string, ReadRow[]>();
  for (const entry of entries) {
    const repKey = JSON.stringify([
      entry.ticker,
      listingPart(entry.exchange),
      listingPart(entry.listingCurrency, true),
      entry.ibkr ? ibkrVenueSignature(ibkrRowVenueConstraints(entry as IbkrReadRow)) : null,
    ]);
    const known = byRepKey.get(repKey);
    if (known !== undefined) entry.setId = known;
    else {
      const set = sets.find((reps) => reps.every((rep) => sameListing(rep, entry)));
      if (set) {
        entry.setId = set[0]!.setId;
        set.push(entry);
      } else {
        if (sets.length >= remaining) {
          throw new PositionsFileError(`The file lists more than ${MAX_IMPORT_POSITIONS.toLocaleString("en-US")} positions, and an import takes at most ${MAX_IMPORT_POSITIONS.toLocaleString("en-US")}. Import each account's export on its own.`, "too-many");
        }
        sets.push([entry]);
      }
      byRepKey.set(repKey, entry.setId);
    }
    // A shared account currency and an explicit quote currency still need
    // separate lookups even when the file uses the same unit.
    const lookup = JSON.stringify([repKey, entry.listingCurrency && entry.sharedCurrency]);
    const group = groups.get(lookup);
    if (group) group.push(entry);
    else groups.set(lookup, [entry]);
  }
  return { setCount: sets.length, groups: [...groups.values()] };
}

/**
 * What tells one position apart from another of its ISIN or symbol: its
 * ticker, venue and listing currency as the file writes them, upper case and
 * without spaces (SWDA/LSE/GBP, EURONEXT-AMSTERDAM), so a shell can pass it.
 */
function listingTag(position: FilePosition): string {
  return [position.ticker, position.exchange, position.listingCurrency]
    .map((part) => fold(part ?? "").toUpperCase().replace(/[^A-Z0-9.]+/g, "-").replace(/^-+|-+$/g, ""))
    .filter(Boolean)
    .join("/");
}

/** Keep calculated quantities and costs at 15 significant digits. */
function tidy(value: number): number {
  return Number(value.toPrecision(15));
}

type PositionAmounts = Pick<ReadRow, "setId" | "line" | "cusip" | "shareText" | "shares" | "avgCost" | "currency" | "dateAcquired">;

// Use the original decimal cells only to detect cancellation. The cell
// length limit bounds the scale, even for the smallest accepted fraction.
function cancels(rows: readonly PositionAmounts[]): boolean {
  if (!rows.some((row) => row.shares < 0) || !rows.some((row) => row.shares > 0)) return false;
  let total = 0n;
  for (const { shareText } of rows) {
    const [whole, fraction = ""] = shareText.split(".");
    total += BigInt(whole + fraction.padEnd(MAX_NUMBER_CELL, "0"));
  }
  return total === 0n;
}

function setShares(rows: readonly PositionAmounts[]): number {
  return cancels(rows) ? 0 : tidy(rows.reduce((sum, row) => sum + row.shares, 0));
}

// Round once per compatible set, then again when independent identifiers
// resolve to one listing. Lookup subdivisions must never introduce rounding.
function sumShares(rows: readonly PositionAmounts[], setOrder: ReadonlyMap<number, number>): number {
  if (rows.every((row) => row.setId === rows[0]!.setId)) return setShares(rows);
  if (cancels(rows)) return 0;
  // Group the line-sorted rows before ordering the sets. Floating-point
  // addition depends on both the order within a set and the order of sets.
  const sets = Map.groupBy(rows, (row) => row.setId);
  let total = 0;
  for (const id of [...sets.keys()].sort((a, b) => setOrder.get(a)! - setOrder.get(b)!)) {
    total += setShares(sets.get(id)!);
  }
  return tidy(total);
}

/** Sum original rows in file order so lookup groups never change rounding or absolute cost weights. */
export function positionTotals(rows: readonly PositionAmounts[], setOrder?: ReadonlyMap<number, number>) {
  const first = rows[0]!;
  const shares = setOrder ? sumShares(rows, setOrder) : setShares(rows);
  const held = rows.reduce((sum, row) => sum + Math.abs(row.shares), 0);
  const costed = rows.every((row) => row.avgCost !== null);
  const avgCost = rows.length === 1 ? first.avgCost
    : costed ? tidy(rows.reduce((sum, row) => sum + row.avgCost! * Math.abs(row.shares), 0) / held) : null;
  const dates = rows.map((row) => row.dateAcquired).filter((date): date is string => !!date).sort();
  return { shares, avgCost, currency: first.currency, dateAcquired: dates[0] ?? null, lines: rows.map((row) => row.line) };
}

/** Several accounts or lots with the same listing constraints share a lookup. */
function mergeRows(rows: readonly ReadRow[], openGroups: readonly ReadRow[]): { position: FilePosition } | { skipped: SkippedFileRow[] } {
  const first = rows[0]!;
  const cusip = rows.find((row) => row.cusip)?.cusip;
  const skipAll = (kind: SkipKind, reason: string) =>
    rows.map((row) => skippedFileRow(row, row.line, row.symbol, kind, reason));
  const currencies = new Set(rows.map((row) => row.currency ?? ""));
  const conflict = currencies.size > 1
    ? skipAll("currencies", `${SKIP_REASONS.currencies} (${[...currencies].map((code) => code || "none").join(", ")})`)
    : undefined;
  const totals = positionTotals(rows);
  // Offsetting rows still contribute cost if another group resolves to the same listing.
  // Leave standalone closed positions skipped, without requiring a lookup.
  if (!conflict && totals.shares === 0 && !openGroups.some((other) =>
    (!first.isin || !other.isin || first.isin === other.isin)
    && (!first.ticker || !other.ticker || first.ticker === other.ticker))) {
    return { skipped: skipAll("netZero", SKIP_REASONS.netZero) };
  }
  return {
    position: {
      setId: first.setId,
      symbol: first.symbol,
      lookupSymbol: first.lookupSymbol,
      ticker: first.ticker,
      isin: first.isin,
      wkn: rows.find((row) => row.wkn)?.wkn ?? null,
      ...(cusip ? { cusip } : {}),
      exchange: first.exchange,
      listingCurrency: first.listingCurrency,
      sharedCurrency: rows.every((row) => !row.listingCurrency || row.sharedCurrency),
      description: rows.find((row) => row.description)?.description ?? null,
      ...totals,
      ...(conflict ? { conflict, currency: null, avgCost: null } : {}),
      sourceRows: rows.map(({ setId, line, cusip, shareText, shares, avgCost, currency, dateAcquired }) =>
        ({ setId, line, ...(cusip ? { cusip } : {}), shareText, shares, avgCost, currency, dateAcquired })),
    },
  };
}

interface Section {
  header: Header;
  records: CsvRecord[];
  title: string | null;
}

function readSections(records: readonly CsvRecord[]): { sections: Section[]; schwabTitle: boolean } {
  const sections: Section[] = [];
  const ibkrStatement = records.some(({ cells }) => /^(?:open positions|statement)$/i.test(cells[0] ?? "") && /^header$/i.test(cells[1] ?? ""));
  let schwabTitle = false;
  let current: Section | null = null;
  let title: string | null = null;
  let beaHoldings = false;
  for (const record of records) {
    const [tag, marker] = record.cells;
    if (ibkrStatement && !/^(?:open positions|trades)$/i.test(tag ?? "")) {
      current = null;
      continue;
    }
    if (/^positions for\b/i.test(record.cells[0] ?? "")) schwabTitle = true;
    if (ibkrStatement && !/^(?:header|data)$/i.test(marker ?? "")) continue;
    const header = readHeader(record.cells);
    if (header) {
      current = { header, records: [], title };
      beaHoldings ||= header.layout === "bea";
      sections.push(current);
      continue;
    }
    const heading = record.cells.filter(Boolean);
    if (beaHoldings && heading.length === 1 && /^(?:pending settlement|linked deposit summary\b|important notice\b|notes?:?$)/i.test(heading[0]!)) break;
    if (heading.length === 1 && /^(?:stocks?|shares|etfs?|bonds?(?: and notes?)?|unit trusts?|structured products?|other securities|(?:(?:stock|index|listed|equity|contract) )*options?|contracts for difference|futures)$/i.test(heading[0]!)) {
      title = heading[0]!;
      if (current?.header.layout === "saxo" || current?.header.layout === "bea") {
        current = { header: current.header, records: [], title };
        sections.push(current);
      } else current?.records.push(record);
      continue;
    }
    current?.records.push(record);
  }
  return { sections, schwabTitle };
}

interface IbkrLotVenues {
  /** All listing constraints, including market-wide labels, for the destination check. */
  constraints: string[];
  /** Only a specific exchange can separate an unqualified summary from a conflicting listing. */
  splitVenue: string | undefined;
}

type IbkrReadRow = ReadRow & { ibkr: IbkrRowInfo };

function filterIbkrDetailRows(section: Section): Section {
  const { header, records } = section;
  if (header.layout !== "ibkr" || header.detailColumn < 0) return section;
  return { ...section, records: records.filter(({ cells }) => /^(?:summary|lot|-+|n\/a)?$/i.test(cells[header.detailColumn] ?? "")) };
}

function ibkrInstrumentKey(row: IbkrReadRow): string {
  return JSON.stringify([row.isin, row.ibkr.normSymbol, row.ibkr.primaryCurrency, row.listingCurrency]);
}

function sameIbkrInstrument(a: IbkrReadRow, b: IbkrReadRow): boolean {
  if (a.ibkr.conid && b.ibkr.conid && a.ibkr.conid !== b.ibkr.conid) return false;
  if (a.isin !== b.isin) return false;
  if (a.ibkr.normSymbol !== b.ibkr.normSymbol) return false;
  if (!a.isin && !a.ibkr.normSymbol) return false;
  if (a.ibkr.primaryCurrency !== b.ibkr.primaryCurrency) return false;
  if (a.listingCurrency !== b.listingCurrency) return false;
  return true;
}

function isMarketWideIbkrVenue(venue: string): boolean {
  return venue === "US" || venue === "CN";
}

function ibkrRowVenueConstraints(row: IbkrReadRow): string[] {
  const venues: string[] = [];
  const raw = ibkrVenue(row.ibkr.rawExchange);
  if (raw) venues.push(raw);
  const sym = ibkrVenue(row.ibkr.symbolVenue);
  if (sym && !venues.includes(sym)) venues.push(sym);
  return venues;
}

function ibkrVenueSignature(venues: readonly string[]): string {
  if (venues.length === 0) return "";
  return [...new Set(venues.map(ibkrVenueIdentity))].sort().join("\0");
}

function pushToMapList<K, V>(map: Map<K, V[]>, key: K, value: V): void {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}

function canRollupIbkrScope(scope: IbkrRowScope): boolean {
  return !scope.fieldConflict && (!!scope.accountId || !scope.accountColPresent);
}

function sameScopeLotBucketKey(scope: IbkrRowScope): string {
  const implicitSingle = !scope.accountId && !scope.accountAlias && !scope.accountColPresent;
  return JSON.stringify([scope.accountId, implicitSingle, scope.model, scope.modelPresent]);
}

function rowToIbkrScopeEvidence(
  row: IbkrReadRow,
  scope: IbkrRowScope,
  extraVenues?: readonly string[],
): IbkrScopeEvidence {
  const rawVenues = extraVenues?.length
    ? [...ibkrRowVenueConstraints(row), ...extraVenues]
    : ibkrRowVenueConstraints(row);
  const venues = [...new Set(rawVenues.map(ibkrVenueIdentity))].sort();
  const rawCurrency = row.listingCurrency ?? row.currency;
  const currency = rawCurrency ? resolveCurrencyUnit(rawCurrency).currency : null;
  return {
    scope,
    venues,
    isin: row.isin ? row.isin.toUpperCase() : null,
    conid: row.ibkr.conid,
    currency: currency || null,
    symbols: normalizedIbkrFileSymbols(row.ibkr.normSymbol, row.ticker, row.symbol, row.isin),
  };
}

/**
 * Reconciles proven same-scope SUMMARY/LOT rollups within one IBKR section using
 * linear exact-scope matching (checking venue conflicts and duplicate/zero summaries
 * BEFORE building summary-to-lot lists) and multi-level indexed overlap detection.
 * Conflicting venues on a same-scope rollup throw immediately (preserving #3506);
 * contradictory lot totals/directions (including zero summaries paired with non-zero lots) or
 * ambiguous account/model overlaps on compatible venues are reported for atomic refusal.
 * Per-scope identity evidence (including missing fields) for every suppressed lot is preserved.
 */
function reconcileIbkrSection(
  rows: readonly IbkrReadRow[],
  lotVenues: Map<number, IbkrLotVenues>,
  coveredLotEvidence: Map<number, IbkrScopeEvidence[]>,
  rollupCounter: { next: number },
  budget: IbkrScopeWorkBudget,
): { suppressedLines: Set<number>; scopeConflict: boolean } {
  const suppressedLines = new Set<number>();
  let scopeConflict = false;
  for (const entries of Map.groupBy(rows, ibkrInstrumentKey).values()) {
    if (entries.length < 2) continue;
    const summaries: IbkrReadRow[] = [];
    const lots: IbkrReadRow[] = [];
    const blanks: IbkrReadRow[] = [];
    for (const row of entries) {
      if (row.ibkr.scope.level === "summary") summaries.push(row);
      else if (row.ibkr.scope.level === "lot") lots.push(row);
      else blanks.push(row);
    }
    // Pure LOT-only or pure zero-SUMMARY buckets never roll up or conflict within a section.
    if (summaries.length === 0 && blanks.length === 0) continue;
    if (lots.length === 0 && blanks.length === 0 && summaries.every((summary) => summary.shares === 0)) continue;

    // Phase 1: Match proven same-scope SUMMARY <-> LOT rollups in O(S + L) without S * L expansion.
    const coveredBySummary = new Map<IbkrReadRow, IbkrReadRow[]>();
    const lotOwner = new Map<IbkrReadRow, IbkrReadRow>();
    if (summaries.length > 0 && lots.length > 0) {
      const summariesByBucket = new Map<string, IbkrReadRow[]>();
      for (const summary of summaries) {
        if (!canRollupIbkrScope(summary.ibkr.scope)) continue;
        pushToMapList(summariesByBucket, sameScopeLotBucketKey(summary.ibkr.scope), summary);
      }
      const lotsByBucket = new Map<string, IbkrReadRow[]>();
      for (const lot of lots) {
        if (!canRollupIbkrScope(lot.ibkr.scope)) continue;
        pushToMapList(lotsByBucket, sameScopeLotBucketKey(lot.ibkr.scope), lot);
      }
      const checkSummaryLotGroup = (groupSummaries: readonly IbkrReadRow[], groupLots: readonly IbkrReadRow[]) => {
        if (groupSummaries.length === 0 || groupLots.length === 0) return;
        const lotVenueIds = new Set<string>();
        for (const lot of groupLots) {
          for (const venue of ibkrRowVenueConstraints(lot)) lotVenueIds.add(ibkrVenueIdentity(venue));
        }
        const lotVenuesArr = [...lotVenueIds];
        if (lotVenuesArr.length > 1 && conflictingIbkrVenues(lotVenuesArr)) {
          throw new PositionsFileError(IBKR_VENUE_CONFLICT, "venues");
        }
        const seenSummaryVenues = new Set<string>();
        for (const summary of groupSummaries) {
          const sVenues = ibkrRowVenueConstraints(summary);
          if (sVenues.length === 0) continue;
          const sig = ibkrVenueSignature(sVenues);
          if (seenSummaryVenues.has(sig)) continue;
          seenSummaryVenues.add(sig);
          if (conflictingIbkrVenues([...sVenues, ...lotVenuesArr])) {
            throw new PositionsFileError(IBKR_VENUE_CONFLICT, "venues");
          }
        }
        // Multiple summaries or a zero summary matching nonzero lots on compatible venues always conflicts;
        // detect before building any summary-to-lot list.
        if (scopeConflict) return;
        if (groupSummaries.length > 1) {
          scopeConflict = true;
          return;
        }
        const summary = groupSummaries[0]!;
        if (summary.shares === 0) {
          scopeConflict = true;
          return;
        }
        for (const lot of groupLots) {
          const existing = lotOwner.get(lot);
          if (existing) {
            if (existing !== summary) {
              scopeConflict = true;
              return;
            }
            continue;
          }
          lotOwner.set(lot, summary);
          pushToMapList(coveredBySummary, summary, lot);
        }
      };

      for (const [bucketKey, bucketSummaries] of summariesByBucket) {
        const bucketLots = lotsByBucket.get(bucketKey);
        if (!bucketLots?.length) continue;
        const sByAlias = new Map<string, IbkrReadRow[]>();
        const sNullAlias: IbkrReadRow[] = [];
        for (const s of bucketSummaries) {
          if (s.ibkr.scope.accountAlias) pushToMapList(sByAlias, s.ibkr.scope.accountAlias, s);
          else sNullAlias.push(s);
        }
        const lByAlias = new Map<string, IbkrReadRow[]>();
        const lNullAlias: IbkrReadRow[] = [];
        for (const l of bucketLots) {
          if (l.ibkr.scope.accountAlias) pushToMapList(lByAlias, l.ibkr.scope.accountAlias, l);
          else lNullAlias.push(l);
        }
        const aliasKeys = new Set([...sByAlias.keys(), ...lByAlias.keys()]);
        const aliasPairs: [readonly IbkrReadRow[], readonly IbkrReadRow[]][] = [];
        if (aliasKeys.size <= 1) {
          aliasPairs.push([bucketSummaries, bucketLots]);
        } else {
          for (const [alias, sAlias] of sByAlias) {
            const lAlias = lByAlias.get(alias);
            if (lAlias?.length) aliasPairs.push([sAlias, lAlias]);
          }
          if (sNullAlias.length > 0) aliasPairs.push([sNullAlias, bucketLots]);
          const sNonNullAlias = bucketSummaries.filter((s) => !!s.ibkr.scope.accountAlias);
          if (lNullAlias.length > 0 && sNonNullAlias.length > 0) aliasPairs.push([sNonNullAlias, lNullAlias]);
        }
        for (const [sList, lList] of aliasPairs) {
          const sByConid = new Map<string, IbkrReadRow[]>();
          const sNullConid: IbkrReadRow[] = [];
          for (const s of sList) {
            if (s.ibkr.conid) pushToMapList(sByConid, s.ibkr.conid, s);
            else sNullConid.push(s);
          }
          const lByConid = new Map<string, IbkrReadRow[]>();
          const lNullConid: IbkrReadRow[] = [];
          for (const l of lList) {
            if (l.ibkr.conid) pushToMapList(lByConid, l.ibkr.conid, l);
            else lNullConid.push(l);
          }
          if (sNullConid.length > 0) checkSummaryLotGroup(sNullConid, lList);
          if (lNullConid.length > 0) checkSummaryLotGroup(sList, lNullConid);
          for (const [conid, conidLots] of lByConid) {
            const exactSummaries = sByConid.get(conid);
            if (exactSummaries?.length) checkSummaryLotGroup(exactSummaries, conidLots);
          }
        }
      }
    }
    if (!scopeConflict) {
      for (const [summary, coveredLots] of coveredBySummary) {
        if (contradictoryIbkrRollup(summary.shares, coveredLots.map((lot) => lot.shares))) {
          scopeConflict = true;
          break;
        }
      }
    }
    if (scopeConflict) continue;

    // Phase 2: Indexed non-rollup scope overlap detection (Account -> Model -> Level -> Conid -> Venue).
    const effectiveVenuesCache = new Map<IbkrReadRow, string[]>();
    const effectiveVenues = (row: IbkrReadRow): string[] => {
      const cached = effectiveVenuesCache.get(row);
      if (cached) return cached;
      const covered = coveredBySummary.get(row);
      const venues = covered
        ? [...new Set([...ibkrRowVenueConstraints(row), ...covered.flatMap(ibkrRowVenueConstraints)].map(ibkrVenueIdentity))]
        : ibkrRowVenueConstraints(row).map(ibkrVenueIdentity);
      effectiveVenuesCache.set(row, venues);
      return venues;
    };

    const dedupeRows = (list: readonly IbkrReadRow[], maxPerKey = 1): IbkrReadRow[] => {
      const seen = new Map<string, number>();
      const out: IbkrReadRow[] = [];
      for (const row of list) {
        const key = `${ibkrScopeKey(row.ibkr.scope)}\0${row.ibkr.conid ?? ""}\0${ibkrVenueSignature(effectiveVenues(row))}`;
        const count = seen.get(key) ?? 0;
        if (count >= maxPerKey) continue;
        seen.set(key, count + 1);
        out.push(row);
      }
      return out;
    };
    const compactRows = [
      ...dedupeRows(summaries.filter((s) => s.shares !== 0), 2),
      ...dedupeRows(summaries.filter((s) => s.shares === 0), 1),
      ...dedupeRows(lots, 1),
      ...dedupeRows(blanks, 1),
    ];
    const index = new IbkrScopeIndex<number>();
    const indexedSpecs = compactRows.map((row) => ({
      scope: row.ibkr.scope,
      isZero: row.shares === 0,
      conid: row.ibkr.conid,
      specificVenue: specificIbkrVenue(effectiveVenues(row)),
    }));
    for (let i = 0; i < compactRows.length; i += 1) index.add(indexedSpecs[i]!, i);

    for (let i = 0; i < compactRows.length; i += 1) {
      const a = compactRows[i]!;
      const conflict = index.someCandidate(indexedSpecs[i]!, budget, (j) => {
        if (j <= i) return false;
        const b = compactRows[j]!;
        if (a.shares === 0 && b.shares === 0) return false;
        if (!sameIbkrInstrument(a, b)) return false;
        const aLevel = a.ibkr.scope.level;
        const bLevel = b.ibkr.scope.level;
        if (((aLevel === "summary" && bLevel === "lot") || (aLevel === "lot" && bLevel === "summary"))
          && compareIbkrScope(a.ibkr.scope, b.ibkr.scope) === "same") {
          return false;
        }
        return conflictingIbkrScopePair(a.ibkr.scope, b.ibkr.scope)
          && !conflictingIbkrVenues([...effectiveVenues(a), ...effectiveVenues(b)]);
      });
      if (conflict) {
        scopeConflict = true;
        break;
      }
    }
    if (scopeConflict) continue;

    // Phase 3: Commit proven rollups and preserve per-scope identity evidence for suppressed lots.
    for (const [summary, coveredLots] of coveredBySummary) {
      const rollupId = rollupCounter.next;
      rollupCounter.next += 1;
      summary.ibkr.scope = { ...summary.ibkr.scope, rollupId };
      const hints = coveredLots.flatMap(ibkrRowVenueConstraints);
      const rollupVenues = [...new Set([...ibkrRowVenueConstraints(summary), ...hints].map(ibkrVenueIdentity))];
      const lotEvidence: IbkrScopeEvidence[] = [];
      for (const lot of coveredLots) {
        suppressedLines.add(lot.line);
        lotEvidence.push(rowToIbkrScopeEvidence(lot, { ...lot.ibkr.scope, rollupId }, rollupVenues));
      }
      coveredLotEvidence.set(summary.line, dedupeIbkrScopeEvidence(lotEvidence));
      if (!hints.length) continue;
      const constraints = [...new Set(hints.map(ibkrVenueIdentity))];
      const specific = hints.find((venue) => !isMarketWideIbkrVenue(venue));
      const splitVenue = ibkrVenue(summary.ibkr.rawExchange) ? undefined : specific;
      lotVenues.set(summary.line, { constraints, splitVenue });
    }
  }
  return { suppressedLines, scopeConflict };
}

function hasCrossSectionIbkrScopeConflict(
  rows: readonly IbkrReadRow[],
  lotVenues: ReadonlyMap<number, IbkrLotVenues>,
  coveredLotEvidence: ReadonlyMap<number, IbkrScopeEvidence[]>,
  budget: IbkrScopeWorkBudget,
): boolean {
  for (const entries of Map.groupBy(rows, ibkrInstrumentKey).values()) {
    if (entries.length < 2) continue;
    const firstSection = entries[0]!.ibkr.scope.section;
    if (entries.every((row) => row.ibkr.scope.section === firstSection)) continue;

    // Expand surviving rows + suppressed lots into per-scope evidence, capping identical
    // non-section signatures to at most 2 distinct sections without losing any cross-section conflict.
    const exactSeen = new Map<string, number>();
    const sectionsByBase = new Map<string, Set<number>>();
    const items: { evidence: IbkrScopeEvidence; isZero: boolean }[] = [];
    const pushItem = (evidence: IbkrScopeEvidence, isZero: boolean) => {
      const identity = JSON.stringify([evidence.venues, evidence.isin, evidence.conid, evidence.currency, evidence.symbols, isZero ? 0 : 1]);
      const baseKey = `${ibkrScopeKeyWithoutSection(evidence.scope)}\0${identity}`;
      let sections = sectionsByBase.get(baseKey);
      if (!sections) {
        sections = new Set<number>();
        sectionsByBase.set(baseKey, sections);
      }
      if (!sections.has(evidence.scope.section)) {
        if (sections.size >= 2) return;
        sections.add(evidence.scope.section);
      }
      const exactKey = `${ibkrScopeKey(evidence.scope)}\0${identity}`;
      const count = exactSeen.get(exactKey) ?? 0;
      const limit = evidence.scope.level === "summary" && !isZero ? 2 : 1;
      if (count >= limit) return;
      exactSeen.set(exactKey, count + 1);
      items.push({ evidence, isZero });
    };
    for (const row of entries) {
      pushItem(rowToIbkrScopeEvidence(row, row.ibkr.scope, lotVenues.get(row.line)?.constraints), row.shares === 0);
      for (const lotEv of coveredLotEvidence.get(row.line) ?? []) pushItem(lotEv, false);
    }

    const index = new IbkrScopeIndex<number>();
    const indexedSpecs = items.map(({ evidence, isZero }) => ({
      scope: evidence.scope,
      isZero,
      conid: evidence.conid,
      specificVenue: specificIbkrVenue(evidence.venues),
    }));
    for (let i = 0; i < items.length; i += 1) index.add(indexedSpecs[i]!, i);

    for (let i = 0; i < items.length; i += 1) {
      const a = items[i]!;
      const conflict = index.someCandidate(indexedSpecs[i]!, budget, (j) => {
        if (j <= i) return false;
        const b = items[j]!;
        if (a.isZero && b.isZero) return false;
        if (a.evidence.scope.section === b.evidence.scope.section) return false;
        if (a.evidence.conid && b.evidence.conid && a.evidence.conid !== b.evidence.conid) return false;
        if (conflictingIbkrVenues([...a.evidence.venues, ...b.evidence.venues])) return false;
        return conflictingIbkrScopePair(a.evidence.scope, b.evidence.scope);
      });
      if (conflict) return true;
    }
  }
  return false;
}

function pickDelimiter(text: string): { delimiter: string; records: CsvRecord[] } {
  let fallback: { delimiter: string; records: CsvRecord[] } | null = null;
  for (const delimiter of [",", "\t", ";"]) {
    const records = readRecords(text, delimiter);
    fallback ??= { delimiter, records };
    if (records.some((record) => readHeader(record.cells))) return { delimiter, records };
  }
  return fallback!;
}

const NUMBER_ROLES: readonly Role[] = ["quantity", "costTotal", "costPerShare", "value", "gain", "price"];
/** Numbers only a decimal comma reads: 12,5, 0,125, 1,2345, 1.234,56, 1.234.567. */
const DECIMAL_COMMA_ONLY = /^\d+,\d{1,2}$|^0,\d+$|^\d+,\d{4,}$|^\d{1,3}(?:\.\d{3})+,\d+$|^\d{1,3}(?:\.\d{3}){2,}$/;
/** Numbers only a decimal point reads: 12.5, 0.125, 1.2345, 1,234.56, 1,234,567. */
const DECIMAL_POINT_ONLY = /^\d*\.\d{1,2}$|^0\.\d+$|^\d*\.\d{4,}$|^\d{1,3}(?:,\d{3})+\.\d+$|^\d{1,3}(?:,\d{3}){2,}$/;

function numberBody(cell: string): string {
  return cell.trim().replace(/^[A-Z]{3}\s*|\s*[A-Z]{3}$/g, "").replace(/^\((.*)\)$/, "$1").replace(/[$€£¥\s'’]/g, "").replace(/^[+-]/, "");
}

interface DecimalMarks {
  /** The file's way, for a column whose numbers do not say: also how its dates are read. */
  file: boolean;
  /** A column's own way, where its numbers say it: comdirect writes 2.5 shares at 98,51. */
  columns: Map<Section, Map<number, boolean>>;
}

/**
 * Whether the file's numbers are written with a decimal comma (1.234,56),
 * column by column. Only a number no decimal point could mean says so: 1,500
 * is read as fifteen hundred, as a US export means it, unless its column (or,
 * for a column that does not say, the file) also writes 12,5 or 1.234,56 and
 * never 12.50. A file in another language than English writes a decimal
 * comma unless its numbers say otherwise; a comma-separated English file
 * never does unless they say so.
 */
function readDecimalMarks(sections: readonly Section[]): DecimalMarks {
  const columns = new Map<Section, Map<number, boolean>>();
  let comma = false;
  let point = false;
  for (const section of sections) {
    const marks = new Map<number, boolean>();
    for (const index of new Set(NUMBER_ROLES.flatMap((role) => section.header.columns[role] ?? []))) {
      let columnComma = false;
      let columnPoint = false;
      for (const record of section.records) {
        const body = numberBody(record.cells[index] ?? "");
        if (!body) continue;
        if (DECIMAL_POINT_ONLY.test(body)) columnPoint = true;
        else if (DECIMAL_COMMA_ONLY.test(body)) columnComma = true;
      }
      if (columnComma !== columnPoint) marks.set(index, columnComma);
      comma ||= columnComma && !columnPoint;
      point ||= columnPoint && !columnComma;
    }
    columns.set(section, marks);
  }
  const local = sections.some((section) => section.header.local);
  return { file: comma && !point ? true : point && !comma ? false : local, columns };
}

/**
 * Whether the file's slashed dates put the day first. A part over 12 says
 * which; a file whose dates never do follows its numbers (a decimal comma
 * writes the day first) and its currencies (a table in none of them USD).
 */
function writesDayFirst(sections: readonly Section[], decimalComma: boolean, layout: PositionsLayoutId): boolean {
  let dayFirst = false;
  let monthFirst = false;
  let usd = false;
  let otherCurrency = false;
  for (const section of sections) {
    const { date } = section.header.columns;
    const currency = section.header.costCurrencyColumn;
    for (const record of section.records) {
      const slashed = date === undefined ? null : SLASHED_DATE.exec((record.cells[date] ?? "").trim().split(/\s/)[0] ?? "");
      if (slashed) {
        if (Number(slashed[1]) > 12) dayFirst = true;
        if (Number(slashed[2]) > 12) monthFirst = true;
      }
      const code = section.header.costCurrency ?? (currency === null ? null : readCurrency(record.cells[currency] ?? ""));
      if (code === "USD") usd = true;
      else if (code) otherCurrency = true;
    }
  }
  if (dayFirst !== monthFirst) return dayFirst;
  return decimalComma || (layout === "generic" && otherCurrency && !usd) || (layout !== "generic" && !US_LAYOUTS.has(layout));
}

/** A table whose Type column holds buys and sells is a trade history, whatever its other columns. */
function listsTrades(section: Section): boolean {
  const index = section.header.typeColumn;
  if (index === null) return false;
  const values = section.records.map((record) => fold((record.cells[index] ?? "").trim())).filter(Boolean);
  return values.length > 0 && values.filter((value) => TRADE_SIDE.test(value)).length * 2 >= values.length;
}

/** Why a file of only activity is refused, naming what to import instead where the broker has one. */
function activityError(sections: readonly Section[]): PositionsFileError {
  const names = new Set(sections.flatMap((section) => [...section.header.names]));
  if (names.has("activity date") && names.has("trans code") && names.has("instrument")) {
    return new PositionsFileError("This Robinhood export lists activity, not holdings. Import a holdings table with Symbol and Quantity columns.", "activity");
  }
  const broker = transactionExportBroker(names);
  if (broker) {
    return new PositionsFileError(`This is ${broker}'s transaction export, which lists trades rather than holdings, and ${broker} offers no positions export to import instead. Import a table of your holdings with an ISIN (or Symbol) column and a Quantity column.`, "activity");
  }
  if (degiroActivity(names)) {
    return new PositionsFileError("This is DEGIRO's transactions or account statement, not its positions. In DEGIRO, export Portfolio instead.", "activity");
  }
  return new PositionsFileError("This is an activity history (trades and transfers), not a positions export. Download the positions or holdings page instead.", "activity");
}

/**
 * A file's bytes as text: UTF-16 by its byte order mark (Excel's Unicode
 * text) or its zero bytes, UTF-8, else Windows-1252 (Excel's CSV on Windows).
 */
export function decodePositionsFile(bytes: Uint8Array): string {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder("utf-16le").decode(bytes.subarray(2));
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder("utf-16be").decode(bytes.subarray(2));
  if (bytes.length >= 4 && bytes[0] !== 0 && bytes[1] === 0 && bytes[2] !== 0 && bytes[3] === 0) return new TextDecoder("utf-16le").decode(bytes);
  if (bytes.length >= 4 && bytes[0] === 0 && bytes[1] !== 0 && bytes[2] === 0 && bytes[3] !== 0) return new TextDecoder("utf-16be").decode(bytes);
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return new TextDecoder("windows-1252").decode(bytes);
  }
}

/** Whether a file's bytes are a zip archive: an Excel workbook (.xlsx), not a CSV. */
function isZip(bytes: Uint8Array): boolean {
  return bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04;
}

/**
 * The positions of a file as it was saved: an Excel workbook's first sheet,
 * or CSV text in any of the encodings `decodePositionsFile` reads.
 */
export function parsePositionsBytes(bytes: Uint8Array, now = new Date()): PositionsFile {
  if (isZip(bytes)) {
    let rows: string[][];
    try {
      rows = readPositionsWorkbook(bytes, (row) => readHeader(row)?.layout === "saxo");
    } catch (error) {
      throw new PositionsFileError(`Could not read the workbook: ${errorMessage(error)}. Save it as CSV and import that.`, "no-table");
    }
    return parsePositionsRecords(rows.map((cells, index) => ({ line: index + 1, cells: cells.map((cell) => cell.trim()) })), now);
  }
  return parsePositionsFile(decodePositionsFile(bytes), now);
}

/**
 * The positions a broker's export lists, and the rows it names that are not
 * imported with the reason. Throws `PositionsFileError` when the file has no
 * positions table: no header row with a symbol, an ISIN (or a fund name) and
 * a share count, or only an activity history.
 */
export function parsePositionsFile(text: string, now = new Date()): PositionsFile {
  const { records } = pickDelimiter(text.replace(/^\uFEFF/, ""));
  return parsePositionsRecords(records, now);
}

function parsePositionsRecords(records: readonly CsvRecord[], now: Date): PositionsFile {
  const { sections, schwabTitle } = readSections(records);
  const lotVenues = new Map<number, IbkrLotVenues>();
  const coveredLotEvidence = new Map<number, IbkrScopeEvidence[]>();
  const rollupCounter = { next: 1 };
  const scopeBudget = new IbkrScopeWorkBudget();
  const holdings = sections.filter((section) => !section.header.activity && !listsTrades(section))
    .map(filterIbkrDetailRows);
  if (holdings.length === 0) {
    throw sections.length > 0
      ? activityError(sections)
      : new PositionsFileError("No positions table found: the file needs a header row with a Symbol (or Ticker, or ISIN) column and a Quantity (or Shares) column.", "no-table");
  }
  const layout = layoutOf(holdings[0]!.header, schwabTitle);
  const marks = readDecimalMarks(holdings);
  const dayFirst = writesDayFirst(holdings, marks.file, layout);
  const skipped: SkippedFileRow[] = [];
  const positionsRead: ReadRow[] = [];
  const survivingIbkr: IbkrReadRow[] = [];
  const zeroIbkrSummaries: IbkrReadRow[] = [];
  let rawIbkrScopeRows = 0;
  let scopeConflict = false;
  try {
    for (const [sectionIndex, section] of holdings.entries()) {
      const columns = marks.columns.get(section);
      const options: RowOptions = {
        decimalComma: (index) => (index === undefined ? undefined : columns?.get(index)) ?? marks.file,
        dayFirst,
        defaultCurrency: US_LAYOUTS.has(section.header.layout ?? layout) ? "USD" : null,
        sectionTitle: section.title,
        sectionIndex,
        now,
      };
      const sectionRows: ReadRow[] = [];
      const sectionZeroSummaries: IbkrReadRow[] = [];
      for (const record of section.records) {
        const reading = readRow(record, section.header, options);
        if (reading.kind === "skipped") {
          skipped.push(reading.skipped);
          if (reading.ibkrZeroSummary) {
            rawIbkrScopeRows += 1;
            if (rawIbkrScopeRows > MAX_IBKR_SCOPE_ROWS) {
              throw new PositionsFileError(
                `The IBKR file has more than ${MAX_IBKR_SCOPE_ROWS.toLocaleString("en-US")} position rows to validate. Export summary rows only, filter out closed zero positions, or split the file by account.`,
                "too-many",
              );
            }
            sectionZeroSummaries.push(reading.ibkrZeroSummary);
          }
        }
        if (reading.kind === "position") {
          if (reading.row.ibkr) {
            rawIbkrScopeRows += 1;
            if (rawIbkrScopeRows > MAX_IBKR_SCOPE_ROWS) {
              throw new PositionsFileError(
                `The IBKR file has more than ${MAX_IBKR_SCOPE_ROWS.toLocaleString("en-US")} position rows to validate. Export summary rows only, filter out closed zero positions, or split the file by account.`,
                "too-many",
              );
            }
          }
          sectionRows.push(reading.row);
        }
      }
      if (section.header.layout === "ibkr") {
        const ibkrRows = sectionRows as IbkrReadRow[];
        const reconciled = reconcileIbkrSection(
          [...ibkrRows, ...sectionZeroSummaries],
          lotVenues,
          coveredLotEvidence,
          rollupCounter,
          scopeBudget,
        );
        scopeConflict ||= reconciled.scopeConflict;
        for (const row of ibkrRows) {
          if (reconciled.suppressedLines.has(row.line)) continue;
          positionsRead.push(row);
          survivingIbkr.push(row);
        }
        zeroIbkrSummaries.push(...sectionZeroSummaries);
      } else {
        positionsRead.push(...sectionRows);
      }
    }
    const crossSectionRows = [...survivingIbkr, ...zeroIbkrSummaries];
    if (scopeConflict || (crossSectionRows.length > 1 && hasCrossSectionIbkrScopeConflict(crossSectionRows, lotVenues, coveredLotEvidence, scopeBudget))) {
      throw new PositionsFileError(IBKR_SCOPE_CONFLICT, "scope");
    }
    const bySymbol = new Map<string, ReadRow[][]>();
    const splitVenue = (row: ReadRow) => lotVenues.get(row.line)?.splitVenue ?? row.exchange;
    let totalSets = 0;
    for (const [key, entries] of Map.groupBy(positionsRead, (row) => row.lookupSymbol)) {
      // Only use a concrete lot venue for lookup when it keeps conflicting listings apart.
      if (entries.length > 1 && entries.some((row) => lotVenues.get(row.line)?.splitVenue)
        && conflictingIbkrVenues(entries.map(splitVenue))) {
        for (const row of entries) row.exchange = splitVenue(row);
      }
      const { groups, setCount } = groupForLookup(entries, MAX_IMPORT_POSITIONS - totalSets);
      totalSets += setCount;
      bySymbol.set(key, groups);
    }
    // Each group has uniform identifiers. Only its first row is needed to check for possible matches.
    const openGroups = [...bySymbol.values()].flat()
      .filter((rows) => setShares(rows) !== 0)
      .map((rows) => rows[0]!);
    const positions: FilePosition[] = [];
    const ibkrSkippedGroups: IbkrSkippedGroup[] = [];
    for (const [key, groups] of bySymbol) {
      const tags = new Set<string>();
      for (const rows of groups) {
        const rawEvidence: IbkrScopeEvidence[] = [];
        for (const row of rows) {
          if (!row.ibkr) continue;
          const ibkrRow = row as IbkrReadRow;
          rawEvidence.push(rowToIbkrScopeEvidence(ibkrRow, ibkrRow.ibkr.scope, lotVenues.get(row.line)?.constraints));
          for (const lotEv of coveredLotEvidence.get(row.line) ?? []) rawEvidence.push(lotEv);
        }
        const ibkrEvidence = dedupeIbkrScopeEvidence(rawEvidence);
        if (ibkrEvidence.length > 1) {
          const index = new IbkrScopeIndex<number>();
          const specs = ibkrEvidence.map((ev) => ({
            scope: ev.scope,
            isZero: false,
            conid: ev.conid,
            specificVenue: specificIbkrVenue(ev.venues),
          }));
          for (let i = 0; i < ibkrEvidence.length; i += 1) index.add(specs[i]!, i);
          for (let i = 0; i < ibkrEvidence.length; i += 1) {
            const a = ibkrEvidence[i]!;
            const conflict = index.someCandidate(specs[i]!, scopeBudget, (j) => {
              if (j <= i) return false;
              const b = ibkrEvidence[j]!;
              if (a.conid && b.conid && a.conid !== b.conid) return false;
              if (a.isin && b.isin && a.isin !== b.isin) return false;
              if (a.currency && b.currency && a.currency !== b.currency) return false;
              if (conflictingIbkrVenues([...a.venues, ...b.venues])) return false;
              return conflictingIbkrScopePair(a.scope, b.scope);
            });
            if (conflict) throw new PositionsFileError(IBKR_SCOPE_CONFLICT, "scope");
          }
        }
        const rowVenues = [...new Set(rows.flatMap((row) =>
          row.ibkr ? ibkrRowVenueConstraints(row as IbkrReadRow).map(ibkrVenueIdentity) : []))];
        const merged = mergeRows(rows, openGroups);
        if (!("position" in merged)) {
          skipped.push(...merged.skipped);
          // Preserve per-scope validation evidence (including covered lots and missing fields)
          // even when nonzero IBKR rows net to zero.
          if (ibkrEvidence.length) {
            const first = rows[0]!;
            ibkrSkippedGroups.push({
              setId: first.setId,
              lookupSymbol: `skipped:${first.line}:${key}`,
              symbol: first.symbol,
              ticker: first.ticker,
              isin: first.isin,
              exchange: first.exchange,
              currency: rows.find((row) => row.currency)?.currency ?? null,
              listingCurrency: first.listingCurrency,
              sharedCurrency: first.sharedCurrency,
              evidence: ibkrEvidence,
              line: first.line,
            });
          }
          continue;
        }
        // Another lookup key can still resolve to this ticker. Keep per-scope evidence
        // and explicit venue constraints in the aggregate without changing its lookup hints.
        if (lotVenues.size) {
          const venues = merged.position.lines.flatMap((line) => lotVenues.get(line)?.constraints ?? []);
          if (venues.length) merged.position.ibkrLotVenues = [...new Set(venues)];
        }
        const mergedExchangeVenue = ibkrVenue(merged.position.exchange);
        const mergedExchangeId = mergedExchangeVenue ? ibkrVenueIdentity(mergedExchangeVenue) : "";
        const symbolVenues = rowVenues.filter((venue) => venue && venue !== mergedExchangeId);
        if (symbolVenues.length) merged.position.ibkrSymbolVenues = symbolVenues;
        if (ibkrEvidence.length) merged.position.ibkrEvidence = ibkrEvidence;
        // One ISIN on two listings is two positions, each looked up on its own under a key of its own.
        if (groups.length > 1) {
          const tag = listingTag(merged.position);
          const own = tag && !tags.has(tag) ? tag : [tag, `LINE${merged.position.lines[0]}`].filter(Boolean).join("/");
          merged.position.lookupSymbol = `${key}@${own}`;
          tags.add(own);
        }
        positions.push(merged.position);
      }
    }
    if (positions.length === 0 && skipped.length === 0) throw new PositionsFileError("The positions table has no rows.", "empty");
    skipped.sort((left, right) => left.line - right.line);
    // Deduplicate exact zero-summary evidence (capping identical repeated-header copies at 2 distinct sections)
    // without silently dropping distinct scopes, missing fields, or listings.
    const seenZeroEvidence = new Set<string>();
    const zeroSectionsByBase = new Map<string, Set<number>>();
    const ibkrZeroSummaries: IbkrZeroSummary[] = [];
    for (const row of zeroIbkrSummaries) {
      const venues = [...new Set(ibkrRowVenueConstraints(row).map(ibkrVenueIdentity))].sort();
      const identity = JSON.stringify([
        row.symbol, row.ticker, row.ibkr.normSymbol, row.isin, row.ibkr.conid,
        row.exchange, row.currency, row.listingCurrency, !!row.sharedCurrency, venues,
      ]);
      const baseKey = `${ibkrScopeKeyWithoutSection(row.ibkr.scope)}\0${identity}`;
      let sections = zeroSectionsByBase.get(baseKey);
      if (!sections) {
        sections = new Set<number>();
        zeroSectionsByBase.set(baseKey, sections);
      }
      if (!sections.has(row.ibkr.scope.section)) {
        if (sections.size >= 2) continue;
        sections.add(row.ibkr.scope.section);
      }
      const evidenceKey = `${ibkrScopeKey(row.ibkr.scope)}\0${identity}`;
      if (seenZeroEvidence.has(evidenceKey)) continue;
      seenZeroEvidence.add(evidenceKey);
      ibkrZeroSummaries.push({
        setId: row.setId,
        lookupSymbol: `zero:${row.line}:${row.lookupSymbol}`,
        symbol: row.symbol,
        ticker: row.ticker,
        normSymbol: row.ibkr.normSymbol,
        isin: row.isin,
        conid: row.ibkr.conid,
        exchange: row.exchange,
        currency: row.currency,
        venues,
        listingCurrency: row.listingCurrency,
        sharedCurrency: row.sharedCurrency,
        scope: row.ibkr.scope,
        line: row.line,
      });
    }
    if (ibkrZeroSummaries.length > 0 && (positions.some((p) => !!p.ibkrEvidence?.length) || ibkrSkippedGroups.length > 0)) {
      const distinctZeroLookups = new Set(ibkrZeroSummaries.map(ibkrZeroLookupKey)).size;
      if (distinctZeroLookups > MAX_IBKR_ZERO_SUMMARY_LOOKUPS) {
        throw new PositionsFileError(
          `The IBKR file lists ${distinctZeroLookups.toLocaleString("en-US")} distinct zero-share summary listings alongside open positions, and validation takes at most ${MAX_IBKR_ZERO_SUMMARY_LOOKUPS.toLocaleString("en-US")}. Filter out closed zero positions or export one level of detail.`,
          "too-many",
        );
      }
    }
    if (ibkrZeroSummaries.length) zeroSummariesByPositions.set(positions, ibkrZeroSummaries);
    if (ibkrSkippedGroups.length) skippedGroupsByPositions.set(positions, ibkrSkippedGroups);
    return {
      layout,
      positions,
      skipped,
      ...(ibkrZeroSummaries.length ? { ibkrZeroSummaries } : {}),
      ...(ibkrSkippedGroups.length ? { ibkrSkippedGroups } : {}),
    };
  } catch (error) {
    if (error instanceof IbkrScopeWorkLimitError) {
      throw new PositionsFileError(error.message, "too-many");
    }
    throw error;
  }
}
