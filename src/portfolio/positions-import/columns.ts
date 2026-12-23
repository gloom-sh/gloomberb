import { isCurrencyCode } from "../../utils/currency-pair";
import { brokerLayoutFor, type BrokerLayoutId } from "./brokers";
import { fold, readNumber } from "./cells";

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

export type PositionsColumn =
  | "symbol" | "isin" | "wkn" | "description" | "quantity" | "costTotal" | "costPerShare" | "date"
  | "currency" | "securityType" | "unit" | "value" | "gain" | "cusip" | "exchange" | "price";

export type Role = PositionsColumn;

/** Header names each column goes by, lower case, without accents, with units ($, #, ($)) and a currency (in EUR) taken off. */
export const ENGLISH_ROLE_NAMES: Readonly<Record<Role, readonly string[]>> = {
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
export const LOCAL_ROLE_NAMES: Readonly<Record<Role, readonly string[]>> = {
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

export const ROLES = Object.keys(ENGLISH_ROLE_NAMES) as Role[];

export const ROLE_NAMES: Readonly<Record<Role, readonly string[]>> = Object.fromEntries(
  ROLES.map((role) => [role, [...ENGLISH_ROLE_NAMES[role], ...LOCAL_ROLE_NAMES[role]]]),
) as unknown as Record<Role, readonly string[]>;

/** The names a header in English goes by: one whose columns go by none of them is in another language. */
export const ENGLISH: ReadonlySet<string> = new Set([...Object.values(ENGLISH_ROLE_NAMES).flat(), "date", "amount"]);

/** Columns of an activity export (trades, dividends, transfers): its rows are not holdings. */
export const ACTIVITY_COLUMN = new RegExp([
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
export const WEAK_ACTIVITY_COLUMN = /^(?:reference|order ?id|order-id|orderid|referenz|referentie|riferimento)$/;

export const TIME_COLUMN = /^(?:time|tijd|zeit|uhrzeit|heure|ora|hora|datetime|timestamp)$/;

/** A plain Type column is a trade's side in a trade history, and a holding's account type (Cash, Margin) in Fidelity's positions. */
export const TYPE_COLUMN = new Set(["type", "kind", "typ", "tipo", "soort", "art"]);

/** The longest cell each reading looks at. */
export const MAX_HEADER_CELL = 80;

export interface HeaderCell {
  /** The names the cell goes by: as written, with its unit or currency taken off, a camel case split. */
  names: string[];
  /** The currency the column says its amounts are in (Kaufkurs in EUR, Valeur (€)). */
  currency: string | null;
}

/** A name and the currency after it: Kaufkurs in EUR, Valeur (€), Value EUR. */
export const HEADER_CURRENCY = /^(.+?)(?:\s+(?:in|en|em|di|im)\s+|\s*[([]\s*|\s+)([a-z]{3}|€|£)\s*[)\]]?$/;

export function readHeaderCell(cell: string): HeaderCell {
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

export interface Header {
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
export function assignRoles(cellNames: readonly (readonly string[])[], aliases?: Partial<Record<Role, readonly string[]>>): Partial<Record<Role, number>> {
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
export const LOCAL_VALUE = new Set(["local value", "lokale waarde", "lokaler wert", "valeur locale", "valore locale", "valor local"]);

/**
 * A layout a header's names belong to, beyond the US brokers' (`layoutOf`),
 * each by names no other export uses together.
 */
export function europeanLayout(has: (name: string) => boolean, names: ReadonlySet<string>): PositionsLayoutId | null {
  if ([...names].some((name) => /^symbo[a-z]*\/isin$/.test(name))) return "degiro";
  if (has("buyingprice") && has("lastprice") && has("isin")) return "boursobank";
  if (has("einheitskennzeichen") && has("wertpapiername")) return "ing";
  if (has("einstandskurs inkl. nk") || (has("stuck/nominal") && has("gattung"))) return "consorsbank";
  if ((has("kaufkurs in eur") || has("kaufwert in eur")) && has("bezeichnung")) return "comdirect";
  return null;
}

export function readHeader(cells: readonly string[]): Header | null {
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
export function readCurrencyColumns(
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
