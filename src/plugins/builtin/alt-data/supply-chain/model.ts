import type { SupplyChainPayload, SupplyEntity, SupplyEvidenceItem, SupplyOptions, SupplyRole, SupplyRow } from "../../../../api-client/supply-chain";
import { currentThemeColorSet, SERIES_COLORS } from "../../../../theme/series-colors";
import { companyKey, companyNameCase, shortCompanyName } from "../../../../tickers/company-name";
import { MISSING_VALUE, clipToDisplayWidth, displayWidth } from "../../../../utils/format";
import { revenueAmount } from "../../equities/revenue-breakdown/model";
import { countOf, freePreviewNote } from "../../shared/free-preview";
import { entityKey, entityTicker, supplyDisplayName } from "./graph-model";
import { activeRelationship, corroborationLabel, evidenceDate, evidenceLabel, isUnconfirmed, matchesSupplyOptions, trustTier } from "./trust";

/** Each role's slot of the shared series palette; the buildout pane's flow draws its suppliers, customers and competitors in the same. */
const ROLE_SLOTS: Readonly<Record<SupplyRole, string>> = {
  supplier: SERIES_COLORS[0], customer: SERIES_COLORS[1], partner: SERIES_COLORS[3], competitor: SERIES_COLORS[5], investee: SERIES_COLORS[7],
};
/**
 * One colour per role, the same in the table, the flow, the graph and the evidence, as the drawing
 * theme reads it: its colour-blind palette, and a shade that reads on a light page.
 */
export const ROLE_COLORS: Readonly<Record<SupplyRole, string>> = currentThemeColorSet(ROLE_SLOTS);

/** A company, a customer the filer does not name, or a geographic or channel cohort that is not one company. */
export type CounterpartyKind = "company" | "undisclosed" | "group";
export const counterpartyKind = (row: Pick<SupplyRow, "counterparty">): CounterpartyKind =>
  row.counterparty.aggregate ? "group" : row.counterparty.anonymous ? "undisclosed" : "company";

const GENERIC_WORDS = /\b(And|Of|The|Based|End|Customers?|Suppliers?|Vendors?|Channel|Partners?|Undisclosed|Other|Carriers?|Networks?|Cellular|Distributors?|Retailers?)\b/g;

/**
 * The measure a filer spells into an undisclosed customer's member ("Revenue Customer 1", "A/R Customer A"), which
 * the share beside it already names: the label keeps what tells the customers apart.
 */
const MEASURE_PREFIX = /^(?:revenues?|net sales|sales|a\/r|ar|accounts receivables?|receivables?|trade receivables?)\s+(?=(?:customer|client|supplier|vendor)\b)/i;

/** The counterparty's name without the kind spelled into it; the kind travels as its own label. */
export function counterpartyLabel(row: Pick<SupplyRow, "counterparty" | "pctBasis">): string {
  const kind = counterpartyKind(row);
  if (kind === "company") return supplyDisplayName(row.counterparty.name);
  const name = counterpartyName(row).replace(/^Group: /, "").replace(/\s*\(undisclosed\)$/i, "")
    .replace(row.pctBasis ? MEASURE_PREFIX : /^$/, "");
  // Cohort labels arrive in title case from XBRL member names; generic words read lower case, names keep theirs.
  return name.replace(GENERIC_WORDS, (word) => word.toLowerCase()).replace(/^./, (first) => first.toUpperCase());
}
/**
 * A related-party (connected) trade the report prints: the counterparty is the company's parent, its
 * group or a company under the same control.
 */
export const isRelatedParty = (row: Pick<SupplyRow, "relatedParty">) => row.relatedParty === true;
/** A company and its subsidiaries ("X及其子公司"): the figure is the group's, not X's alone. */
const namedGroup = (row: SupplyRow) => row.entityScope === "group" && !row.counterparty.aggregate;
/**
 * What the counterparty is beside its name, the same in the table, the flow and the graph: a cohort
 * group, an undisclosed name, a related party (so a parent's group never reads as a plain supplier or customer), and a company with its subsidiaries as a group.
 */
export const counterpartyKindLabel = (row: SupplyRow, short = false) => {
  const kind = counterpartyKind(row);
  if (kind === "group") return short ? "group" : `${row.role} group`;
  if (kind === "undisclosed") return short ? "undisclosed" : `undisclosed ${row.role}`;
  if (isRelatedParty(row)) return namedGroup(row) ? short ? "related group" : "related-party group" : "related party";
  return namedGroup(row) ? short ? "group" : "corporate group" : null;
};
/**
 * A row's role as the company it is read for sees it. An investee row runs
 * from the holder to the company held, so read inbound its counterparty is
 * the holder: Sinopec, whose interim report holds CATL shares, is CATL's
 * investor, not its investee.
 */
export const rowRoleLabel = (row: Pick<SupplyRow, "role"> & { direction?: SupplyRow["direction"] }) =>
  row.role === "investee" && row.direction === "in" ? "Investor" : roleLabel(row.role);
/** The relationship in words: "Related-party supplier" for a related-party trade, else the role. */
export const relationshipLabel = (row: Pick<SupplyRow, "role" | "relatedParty"> & { direction?: SupplyRow["direction"] }) =>
  isRelatedParty(row) ? `Related-party ${rowRoleLabel(row).toLowerCase()}` : rowRoleLabel(row);

/**
 * The end of a counterparty's label that tells it apart, which a narrow column keeps whole while it cuts what comes
 * before: the letter or number of an undisclosed customer ("Customer 1", "Customer A"). Null for a company's name.
 */
export function counterpartyLabelEnd(row: Pick<SupplyRow, "counterparty" | "pctBasis">): string | null {
  if (counterpartyKind(row) !== "undisclosed") return null;
  return / (?:\d{1,3}|[A-Z]|One|Two|Three|Four|Five|Six)$/i.exec(counterpartyLabel(row))?.[0] ?? null;
}

/** A filer's segment or product scope in plain words: "Compute And Networking Segment" reads "Compute & Networking". */
export function scopeWords(scope: string): string {
  return scope.replace(/^Business segments?:\s*/i, "").replace(/\s+segment$/i, "").replace(/\s+and\s+/gi, " & ")
    .replace(/^non[\s-]?us$/i, "non-US").trim();
}

/** A disclosed share and what it is a share of, in words, and the same basis in shorter forms for a column that cannot hold the whole. */
export interface ShareParts {
  value: string;
  basis: string;
  /** The basis from its whole wording to its bare form, longest first, `basis` first. Never empty: a share always keeps what it is a share of. */
  forms: readonly string[];
}

/** A word in lower case unless it is an initialism: "Gold" reads "gold", "LNG" stays. */
const lowerFirst = (text: string) => text.replace(/^[A-Z](?=[a-z])/, (first) => first.toLowerCase());
/** A company as a sentence names it: "Apple" for "Apple Inc.", "Newmont" for "NEWMONT Corp /DE/". */
const companyWord = (entity: SupplyRow["reportingEntity"], name: string) =>
  shortCompanyName(companyNameCase(name.replace(/\s*\/[A-Z]{2}\/\s*$/, ""))) || (entityTicker(entity) ?? name);

/**
 * A disclosed share and what it is a share of, in words. The denominator is
 * always the reporting company's: a supplier saying the focus company is 91%
 * of its revenue reads "of CRUS revenue", never as the focus company's. A
 * share of the company's own receivables says who is owed: "of receivables
 * (owed to Apple)".
 */
export function shareParts(row: SupplyRow, focusId?: string | null, { includeReporter = false, displayNames = true }: { includeReporter?: boolean; displayNames?: boolean } = {}): ShareParts | null {
  if (row.pctOfRevenue === null || row.pctBasis === null || trustTier(row) !== 1 || isUnconfirmed(row) || !activeRelationship(row)) return null;
  const reverse = includeReporter || (!!focusId && row.reportingEntity.id !== focusId);
  const reporterName = displayNames ? supplyDisplayName(row.reportingEntity.name) : row.reportingEntity.name;
  const reporter = reverse ? `${entityTicker(row.reportingEntity) ?? reporterName} ` : "";
  const scope = row.pctScope ? scopeWords(row.pctScope) : "";
  const basis = row.pctBasis === "cost" ? "cost of sales" : row.pctBasis;
  const value = `${Number(row.pctOfRevenue.toFixed(1))}%`;
  // A reverse share already names whose receivables they are.
  const owed = row.pctBasis === "receivables" && !reverse ? ` (owed to ${companyWord(row.reportingEntity, reporterName)})` : "";
  // A scope that names its own denominator ("Vendor non-trade receivables") is a description, read in lower case.
  if (scope && scope.toLowerCase().includes(basis)) {
    const scoped = lowerFirst(scope);
    return shareWords(value, [`of ${reporter}${scoped}${owed}`, `of ${reporter}${scoped}`, `of ${reporter}${basis}`, `${reporter}${basis}`]);
  }
  // XBRL dimensions can qualify the numerator, denominator, or both. NVDA's
  // NonUs fact is a share of total revenue, while TW omits a Data Center
  // qualifier: a dimension reads in brackets after the basis, never as its
  // denominator, and the narrowest form drops it whole. A product the filer
  // measures against its revenue benchmark is a share of total revenue from
  // that product's sales: Newmont's "27% of total revenue (gold sales)".
  if (row.sourceKind === "xbrl" && scope) {
    if (taggedDimension(row, "ProductOrService"))
      return shareWords(value, [`of ${reporter}total ${basis} (${lowerFirst(scope)} sales)${owed}`, `of ${reporter}total ${basis}`, `${reporter}${basis}`]);
    // A segment tag says where the revenue comes from or whose revenue it is a share of; the filing's sentence says
    // which (`pctScopeBasis`): NVDA's 16% is of total revenue, from Compute & Networking; RPM's 24% of Consumer's own.
    if (row.pctScopeBasis === "total")
      return shareWords(value, [`of ${reporter}total ${basis}, from ${scope}${owed}`, `of ${reporter}total ${basis}`, `${reporter}${basis}`]);
    if (row.pctScopeBasis === "segment")
      return shareWords(value, [`of ${reporter}${scope} ${basis}${owed}`, `of ${reporter}segment ${basis}`, `${reporter}segment ${basis}`]);
    // A segment tag not yet read is said as a tag, never as the share's base.
    if (taggedDimension(row, "BusinessSegments") || /segment/i.test(row.pctScope ?? ""))
      return shareWords(value, [`of ${reporter}${basis}, tagged ${scope}${owed}`, `of ${reporter}${basis}`, `${reporter}${basis}`]);
    return shareWords(value, [`of ${reporter}${basis} (${scope})${owed}`, `${reporter}${basis}`]);
  }
  const scoped = `${scope ? `${scope} ` : ""}${basis}`;
  // Form alone does not identify a metric's duration: a 10-Q includes YTD facts.
  return shareWords(value, [...(owed ? [`of ${reporter}${scoped}${owed}`] : []), `of ${reporter}${scoped}`, `of ${reporter}${basis}`, `${reporter}${basis}`]);
}
/** Whether a tagged XBRL fact carries this dimension: "ProductOrService=Gold". */
const taggedDimension = (row: Pick<SupplyRow, "quote">, axis: string) => new RegExp(`(?:^|;)\\s*${axis}=`).test(row.quote);
const shareWords = (value: string, forms: readonly string[]): ShareParts => {
  const distinct = forms.filter((form, index) => forms.indexOf(form) === index);
  return { value, basis: distinct[0]!, forms: distinct };
};

/**
 * The longest form of a share's basis that fits `cells`, else its bare form cut
 * short behind an ellipsis: a share keeps what it is a share of, in whatever
 * room there is. Empty only when there is no room at all.
 */
export function fitShareBasis(share: Pick<ShareParts, "forms">, cells: number): string {
  return share.forms.find((form) => displayWidth(form) <= cells) ?? clipToDisplayWidth(share.forms[share.forms.length - 1]!, cells);
}
/** An XBRL fact's tagged dimensions, as the filing reader stores them in place of a sentence: "ConcentrationRiskByType=CustomerConcentrationRisk;MajorCustomers=StandardChartered;". */
const TAGGED_DIMENSIONS = /^\s*[A-Za-z][\w.:-]*=[^;=]*(?:;\s*[A-Za-z][\w.:-]*=[^;=]*)*;?\s*$/;
export const isTaggedFact = (row: Pick<SupplyRow, "sourceKind" | "quote">) => row.sourceKind === "xbrl" && TAGGED_DIMENSIONS.test(row.quote);

/**
 * What a disclosure says, in words. A sentence from the filing reads as it is;
 * a tagged XBRL fact reads as the kind of concentration it tags and its share
 * in the Table's words: "Customer concentration: 27% of NEM total revenue
 * (gold sales)", never the dimension names.
 */
export function disclosureText(row: SupplyRow, displayNames = true): string {
  if (!isTaggedFact(row)) return row.quote;
  const type = /(?:^|;)\s*ConcentrationRiskByType=([^;]*)/.exec(row.quote)?.[1]?.replace(/^.*:/, "").replace(/ConcentrationRisk(Member)?$/, "") ?? "";
  const kind = type.replace(/([a-z])([A-Z])/g, "$1 $2").trim();
  const label = kind ? `${kind[0]!.toUpperCase()}${kind.slice(1).toLowerCase()} concentration` : null;
  // Read beside other sources, the share names the company it is a share of.
  const share = shareParts(row, undefined, { includeReporter: true, displayNames });
  if (share) return label ? `${label}: ${share.value} ${share.basis}` : `${share.value} ${share.basis}`;
  const basis = row.pctBasis === "cost" ? "cost of sales" : row.pctBasis;
  return [label, row.pctScope ? scopeWords(row.pctScope) : null, basis]
    .filter((part): part is string => !!part).join(", ") || "Tagged in the filing";
}

export function counterpartyName(row: Pick<SupplyRow, "counterparty">, displayNames = true): string {
  const name = displayNames ? supplyDisplayName(row.counterparty.name) : row.counterparty.name;
  if (row.counterparty.aggregate) return `Group: ${name.replace(/^Undisclosed customer \((.+)\)$/i, "$1")}`;
  if (!row.counterparty.anonymous) return name;
  const member = name.match(/^Undisclosed [^(]+\((.+)\)$/i)?.[1]
    ?? (name.toLowerCase().startsWith("undisclosed") ? null : name);
  if (/^undisclosed/i.test(member ?? "")) return member!;
  return member ? `${member.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/\s*\(undisclosed\)/gi, "")} (undisclosed)` : name;
}
export const roleLabel = (role: SupplyRole) => role[0]!.toUpperCase() + role.slice(1);

/** A listing code that reads as no word: 0700:HKEX, 1211.HK, 7203, and on SGX C38U:SGX or D05.SI, whose letters spell none either. */
const numberedListing = (value: string) => /^\d[\dA-Z]*(?:[.:][A-Z]+)?$/i.test(value.trim()) || /^[A-Z]{1,2}\d[\dA-Z]*[.:](?:SGX|SI)$/i.test(value.trim());

/**
 * The focus company as the direction labels name it ("AAPL says"): its ticker
 * when the ticker is a word, its short name when it is a number (Tencent for
 * 0700:HKEX), and the code when no name is known.
 */
export function focusCompanyLabel(symbol: string, name?: string | null): string {
  const company = name?.trim() ? shortCompanyName(companyNameCase(name.trim())) : "";
  return company && numberedListing(symbol) ? company : symbol;
}

/**
 * The focus company's name: the one its relationships are filed under, or on
 * a numbered listing the listing's own, as the filed one is often its code or
 * the exchange's short name there ("0700:HKEX", "MEITUAN-W").
 */
export function focusCompanyName(entityName: string | null | undefined, symbol: string, listingName?: string | null): string | null {
  const filed = supplyDisplayName(entityName ?? "") || null;
  const listing = supplyDisplayName(listingName ?? "") || null;
  if (listing && (numberedListing(symbol) || !filed || numberedListing(filed))) return listing;
  return filed;
}

const SUPPLY_ROLE_ORDER: readonly SupplyRole[] = ["customer", "supplier", "partner", "competitor", "investee"];
export interface SupplyRoleCount { role: SupplyRole; counterparties: number; locked: number }

/**
 * The one count behind the figures over the table, the flow and the headless
 * report: per role, the companies the reader can see, each counted once
 * however many disclosures name it (the flow draws one card per counterparty
 * and role). Unconfirmed leads, inactive links and cohort groups are not
 * counterparties. The server's counts are disclosures, not companies, so what
 * a free preview withholds is reported apart as locked disclosures rather
 * than added to the companies.
 */
export function supplyRoleCounts(data: Pick<SupplyChainPayload, "says" | "names" | "counts" | "earlier" | "earlierCounts">, views: readonly ("says" | "names")[], options: Required<SupplyOptions>): SupplyRoleCount[] {
  // The rows the table lists, `shownSupplyRows`, each under the company it was merged as. A company's key depends on
  // the names beside it, so the flow over both views keys their rows together, as it draws one card per company.
  const shown = views.map((view) => companyRows(data[view].filter((row) => matchesSupplyOptions(row, options))));
  const companiesOf = shown.length === 1 ? shown[0]! : companyKeys(shown.flatMap((rows) => [...rows.keys()]));
  return SUPPLY_ROLE_ORDER.map((role) => {
    const companies = new Set<string>();
    for (const [row, key] of companiesOf) if (row.role === role && !row.counterparty.aggregate && !isUnconfirmed(row)) companies.add(key);
    let locked = 0;
    for (const view of views) {
      locked += Math.max(0, data.counts[view][role] - data[view].filter((row) => row.role === role).length)
        + Math.max(0, (data.earlierCounts?.[view][role] ?? 0) - earlierRows(data, view).filter((row) => row.role === role).length);
    }
    return { role, counterparties: companies.size, locked };
  }).filter((entry) => entry.counterparties > 0 || entry.locked > 0);
}

/**
 * A view's shares from before the latest period their reporter disclosed on
 * the same basis: dated, listed apart from the current rows and never counted
 * as current counterparties. Empty from servers that do not split them.
 */
export const earlierRows = (data: Pick<SupplyChainPayload, "earlier">, view: "says" | "names"): SupplyRow[] => data.earlier?.[view] ?? [];

/**
 * The direction a table opens on before one is chosen: what the company says,
 * unless its own reports name no one and others' name it (CATL: none of its
 * own, ten from customers, competitors and a holder), not an empty table.
 */
export function openingSupplyView(data: Pick<SupplyChainPayload, "says" | "names" | "earlier">, options: Required<SupplyOptions>): "says" | "names" {
  const shown = (rows: SupplyRow[]) => rows.some((row) => matchesSupplyOptions(row, options));
  return !shown(data.says) && !shown(earlierRows(data, "says")) && shown(data.names) ? "names" : "says";
}

/** Disclosures a free preview withholds from these views: the server's counts less the rows it sent. */
export function lockedDisclosures(data: Pick<SupplyChainPayload, "says" | "names" | "counts" | "earlier" | "earlierCounts">, views: readonly ("says" | "names")[]): number {
  const total = (counts: Record<SupplyRole, number> | undefined) => Object.values(counts ?? {}).reduce((a, b) => a + b, 0);
  return views.reduce((sum, view) => sum + Math.max(0, total(data.counts[view]) - data[view].length)
    + Math.max(0, total(data.earlierCounts?.[view]) - earlierRows(data, view).length), 0);
}

/** Countries whose companies' own filings SPLC reads. */
const FILING_COUNTRIES = new Set(["US", "KR"]);
/**
 * Where SPLC reads companies' own annual reports from the exchange: Hong
 * Kong (HKEX), mainland China (cninfo) and Singapore (SGXNet), by the
 * company's country or its listing's exchange. A few reports are read at a
 * time, so a company there may not have had its report read yet.
 */
const REPORT_COUNTRIES = new Set(["HK", "CN", "SG"]);
const REPORT_EXCHANGES = new Set(["HKEX", "SSE", "SZSE", "SGX"]);

/**
 * What a company with no disclosed relationship at all reads instead of an
 * empty table. The server gives an entity's country as an ISO code (`US`,
 * `KR`, `TW`) or none. A company in a country whose filings SPLC does not
 * read names the markets it does; one whose country is not known is never
 * said to be outside them. All but a US or Korean company point to the side
 * that can still name it: a customer's filings name their suppliers.
 * `command` is how the reader opens another company's supply chain ("fn SPLC
 * AAPL" in the CLI). Null when there are relationships.
 */
export function supplyEmptyText(data: Pick<SupplyChainPayload, "symbol" | "entity" | "says" | "names" | "earlier"> & Partial<Pick<SupplyChainPayload, "status" | "access" | "lockedRows">>, command = (symbol: string) => `SPLC ${symbol}`): string | null {
  if (data.says.length || data.names.length || data.earlier?.says.length || data.earlier?.names.length) return null;
  if (data.access === "preview" && data.lockedRows) return "These relationships require Gloom Pro.";
  const code = data.entity?.country?.trim().toUpperCase() ?? "";
  const country = /^[A-Z]{2}$/.test(code) ? code : null;
  const exchange = data.entity?.exchange?.trim().toUpperCase() ?? "";
  const customerSide = `A customer's filings name its suppliers: try the customer's side, such as ${command("AAPL")}.`;
  if (!data.entity || data.status === "unavailable") return `No linked relationship evidence available for ${data.symbol}. ${customerSide}`;
  // Not yet available, never an error: what is read so far names none.
  const none = `Relationships for ${data.symbol} are not yet available:`;
  if (country && FILING_COUNTRIES.has(country)) return `${none} no linked filing, announcement or call evidence is shown.`;
  if ((country && REPORT_COUNTRIES.has(country)) || REPORT_EXCHANGES.has(exchange)) {
    return `${none} no linked annual report, announcement or call evidence is shown. ${customerSide}`;
  }
  if (!country) return `${none} no linked filing, announcement or call evidence is shown. ${customerSide}`;
  return `${none} SPLC reads company filings from the US and Korea and annual reports from Hong Kong, mainland China `
    + `and Singapore, plus announcements and calls; none is linked here. ${customerSide}`;
}

/** The lock line of a free preview, in the same words in the pane and `fn SPLC`. */
export function supplyPreviewNote(data: Pick<SupplyChainPayload, "previewRowsPerRole">, locked: number): string {
  return freePreviewNote({ shows: data.previewRowsPerRole ? "a sample of direct relationships" : "part of the relationships",
    adds: locked > 0 ? countOf(locked, "more disclosure") : null });
}

export const percentage = (row: SupplyRow) => row.pctOfRevenue === null || trustTier(row) !== 1 || isUnconfirmed(row) || !activeRelationship(row) ? MISSING_VALUE : `${Number(row.pctOfRevenue.toFixed(2))}% ${row.pctScope ? "scoped " : ""}${row.pctBasis ?? ""}`;
export const dollars = (row: SupplyRow) => row.usd === null ? MISSING_VALUE : `${row.usdBasis === "derived" ? "≈ " : ""}$${revenueAmount(row.usd)} ${row.usdBasis}`;
/** A disclosed scale in words, as the filing prints it: 万元 is ten thousand yuan, 亿元 a hundred million. */
const SCALE_WORDS: ReadonlyMap<number, string> = new Map([[1, ""], [1_000, " thousand"], [10_000, " ten thousand"], [1_000_000, " million"], [100_000_000, " hundred million"], [1_000_000_000, " billion"]]);
const scaleLabel = (scale: number) => SCALE_WORDS.get(scale) ?? ` ×${scale.toLocaleString("en-US")}`;
/** A source value's printed unit as its multiplier: "ten_thousands" (万元) is 10,000. */
const UNIT_SCALES: Readonly<Record<string, number>> = { units: 1, thousands: 1_000, ten_thousands: 10_000, millions: 1_000_000, hundred_millions: 100_000_000, billions: 1_000_000_000 };
/** What a source value measures, in words: "related_party_group_purchases" reads "Related-party purchases". */
export function sourceValueLabel(kind: string | null): string {
  if (!kind) return "Source value";
  const related = /^related_party_(?:group_)?(sales|purchases)$/.exec(kind);
  if (related) return `Related-party ${related[1]}`;
  const words = kind.replace(/_/g, " ").trim();
  return words ? words[0]!.toUpperCase() + words.slice(1) : "Source value";
}
/**
 * A source value in its currency and printed unit, as a row's value reads:
 * "26,909,758,882.26 CNY", "12,345 CNY ten thousand", "4.5%". An amount in a
 * unit of a currency takes the row's currency when its own line names none,
 * and is not shown without one: "9,771,378 ten thousand" says nothing.
 */
export function sourceValueText(item: Pick<SupplyEvidenceItem, "value" | "valueUnit" | "currency">, rowCurrency?: string | null): string | null {
  if (item.value === null) return null;
  const scale = item.valueUnit ? UNIT_SCALES[item.valueUnit] : undefined;
  const amount = printedAmount(item.value, scale);
  if (scale !== undefined) {
    const currency = item.currency || rowCurrency;
    return currency ? `${amount} ${currency}${scaleLabel(scale)}` : null;
  }
  if (item.valueUnit === "percent" || item.valueUnit === "per cent") return `${amount}%`;
  return [amount, item.currency, item.valueUnit].filter(Boolean).join(" ");
}
/**
 * An amount as printed, in its unit. One in units of the currency with a
 * fraction is in cents, to two places: a related-party total of
 * 822,340,444.90 never reads 822,340,444.9.
 */
function printedAmount(value: number, scale: number | undefined): string {
  return value.toLocaleString("en-US", { maximumFractionDigits: 12, minimumFractionDigits: scale === 1 && !Number.isInteger(value) ? 2 : 0 });
}
/** Retain the original currency and disclosed scale; never imply an FX conversion. */
export const nativeValue = (row: SupplyRow) => row.nativeAmount == null || !row.nativeCurrency || !row.nativeScale ? null
  : `${printedAmount(row.nativeAmount, row.nativeScale)} ${row.nativeCurrency}${scaleLabel(row.nativeScale)}`;
export const disclosedValue = (row: SupplyRow) => nativeValue(row) ?? dollars(row);
const QUOTE_LANGUAGES: Record<string, string> = { ko: "Korean", ja: "Japanese", zh: "Chinese", "zh-TW": "Chinese", "zh-Hant": "Chinese", "zh-Hans": "Chinese", en: "English" };
export const quoteLanguageLabel = (row: Pick<SupplyRow, "quoteLanguage">) => QUOTE_LANGUAGES[row.quoteLanguage ?? ""] ?? row.quoteLanguage ?? "original language";
/**
 * How long a period is, in the words the KPI pane uses for a period's kind:
 * a share of receivables is a balance at the period end, an instant. Null
 * when the source does not say; a form or a period label never does.
 */
function periodLength(months: number | null | undefined): string | null {
  if (months == null || months === 0) return null;
  return months === 3 ? "quarter" : months === 6 ? "half" : months === 12 ? "year" : `${months} month${months === 1 ? "" : "s"}`;
}
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const RECEIPT_PERIOD = /^(20\d{2})(0[1-9]|1[0-2])(0[1-9]|[12]\d|3[01])\d{6}$/;

/** A call period stored before its fiscal year was required ("null-Q4") keeps only the part the source knew; a raw 14-digit filing receipt reads as its filing date. */
export function knownSupplyPeriod(period: string): string {
  const receipt = RECEIPT_PERIOD.exec(period);
  if (receipt) return `${receipt[1]}-${receipt[2]}-${receipt[3]}`;
  return /^(?:null|undefined|nan)-(Q[1-4])$/i.exec(period)?.[1]?.toUpperCase() ?? period;
}
/** A period end as the reports print a day, "26 Sep 2026"; a label that is no calendar day stays as the source wrote it. */
export function periodDate(period: string): string {
  const normalized = knownSupplyPeriod(period);
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(normalized);
  const month = match ? MONTHS[Number(match[2]) - 1] : undefined;
  return match && month ? `${Number(match[3])} ${month} ${match[1]}` : normalized;
}
/**
 * The period end with its length when the source states it: "year to 31 Dec
 * 2025", "half to 31 Jul 2026", and a balance such as receivables "as of 26
 * Sep 2026".
 */
export const periodText = (row: Pick<SupplyRow, "period" | "periodMonths">) => {
  const day = periodDate(row.period);
  if (row.periodMonths === 0) return `as of ${day}`;
  const length = periodLength(row.periodMonths);
  return length ? `${length} to ${day}` : day;
};
export const sourceLabel = (row: SupplyRow) => row.sourceKind === "xbrl" ? "XBRL" : row.sourceKind === "filing_text" ? row.form ?? "Filing" : row.sourceKind === "call" ? "Call" : row.sourceKind === "news" ? "News" : row.sourceKind === "press_release" ? "Release" : row.sourceKind === "web" ? "Web" : "Disclosure";
export function cellText(row: SupplyRow, column: string): string {
  return column === "name" ? counterpartyName(row) : column === "ticker" ? entityTicker(row.counterparty) ?? MISSING_VALUE
    : column === "role" ? rowRoleLabel(row) : column === "direction" ? row.direction === "in" ? "In" : row.direction === "out" ? "Out" : "Both"
    : column === "pct" ? percentage(row) : column === "usd" ? disclosedValue(row) : column === "fy" ? periodText(row)
    : column === "publisher" ? supplyDisplayName(row.evidence?.find((item) => item.status === "active")?.publisher ?? row.reportingEntity.name)
    : column === "corroboration" ? corroborationLabel(row)
    : column === "evidence" ? evidenceLabel(row) : column === "source" ? sourceLabel(row) : column === "filed" ? evidenceDate(row) : `${Math.round(row.confidence * 100)}%`;
}
export type SupplySort = { column: string; direction: "asc" | "desc" };
/** Shares of different bases never rank against each other: revenue first, receivables last. */
const SHARE_BASIS_ORDER: readonly SupplyRow["pctBasis"][] = ["revenue", "cost", "purchases", "receivables"];
export function sortRows(rows: SupplyRow[], sort: SupplySort): SupplyRow[] {
  const value = (row: SupplyRow): string | number | null => sort.column === "pct" ? row.pctOfRevenue : sort.column === "usd" ? row.nativeAmount != null ? row.nativeAmount * (row.nativeScale ?? 1) : row.usd
    : sort.column === "confidence" ? row.confidence : sort.column === "evidence" ? trustTier(row) : cellText(row, sort.column).toLowerCase();
  return [...rows].sort((a, b) => { const x = value(a), y = value(b);
    // Group currencies before comparing amounts. JPY and KRW have no common numeric scale.
    if (sort.column === "usd" && x !== null && y !== null) {
      const currency = (row: SupplyRow) => row.nativeAmount != null ? row.nativeCurrency! : "USD";
      const difference = currency(a).localeCompare(currency(b));
      if (difference) return difference;
    }
    // Group bases before comparing shares: 30% of receivables is not more than 21% of revenue.
    if (sort.column === "pct" && x !== null && y !== null) {
      const difference = SHARE_BASIS_ORDER.indexOf(a.pctBasis) - SHARE_BASIS_ORDER.indexOf(b.pctBasis);
      if (difference) return difference;
    }
    return x === null || y === null ? x === y ? 0 : x === null ? 1 : -1
    : x === y ? a.id.localeCompare(b.id) : (x < y ? -1 : 1) * (sort.direction === "asc" ? 1 : -1); });
}
/** Cohort concentrations beside the flow: never nodes or ribbons, one latest disclosure per group and role. */
export function flowGroups(rows: readonly SupplyRow[]): SupplyRow[] {
  const seen = new Set<string>();
  return [...rows].filter((row) => row.counterparty.aggregate && !isUnconfirmed(row) && activeRelationship(row)).sort((a, b) => b.asOf.localeCompare(a.asOf) || (b.pctOfRevenue ?? -1) - (a.pctOfRevenue ?? -1))
    .filter((row) => { const key = `${row.counterparty.id}:${row.role}`; if (seen.has(key)) return false; seen.add(key); return true; })
    .sort((a, b) => (b.pctOfRevenue ?? -1) - (a.pctOfRevenue ?? -1));
}

/**
 * Words a name can end in that tell no two companies apart, unless two names
 * differ by them: The Adecco Group is Adecco, Crown Castle International
 * Crown Castle, and the legal forms `companyKey` keeps (Nephrocare Health
 * Services Private Limited is Nephrocare Health Services Limited), but X
 * Holdings beside X International is two companies.
 */
const TRAILING_WORDS = new Set(["group", "holdings", "holding", "international", "private", "pvt", "pte"]);
/** "Airbus and its subcontractors" buys as Airbus: a customer counted with the companies that work for it. */
const AND_ITS = /\s+and\s+(?:its|their)\s+(?:subcontractors|subsidiaries|affiliates|affiliated\s+companies)\s*$/iu;
/** The short name a filing gives a company, which its other passages call it by: Itochu in "Itochu Chemical Frontier Corporation (“Itochu”)". */
const DEFINED_NAME = /\(\s*[“"]([^”")]+)[”"]/u;

/** The label an undisclosed counterparty's name ends in: "Spotify" in "Undisclosed customer (Spotify)". */
const UNDISCLOSED_LABEL = /\(([^()]+)\)\s*$/u;
/** The words of a label that stands in for a name ("Customer A", "Largest Customer", "Commercial", "Non-U.S. customers"), which name no company. */
const PLACEHOLDER_WORD = /^(?:[a-z]|\d+|one|two|three|four|five|six|seven|eight|nine|ten|first|second|customers?|clients?|suppliers?|vendors?|distributors?|payors?|payers?|partners?|licensees?|largest|major|single|top|other|others|third|parties|party|commercial|industrial|government|governmental|federal|domestic|foreign|non|us|retail|wholesale)$/u;

/** A name's words without its legal form: "Weatherford International plc" is weatherford international, "Lowe's" lowes. */
const nameWords = (name: string) => companyKey(name.replace(AND_ITS, "").replace(/['’]/gu, "")).split(" ").filter(Boolean);
/** The name without the group words it ends in. */
function nameBase(words: readonly string[]): string {
  let end = words.length;
  while (end > 1 && TRAILING_WORDS.has(words[end - 1]!)) end--;
  return words.slice(0, end).join(" ");
}

/**
 * The key a name has among `names`: its base when each name sharing that base
 * holds the shorter ones (Adecco, Adecco Group), else the name itself, so a
 * group word that tells two of them apart stays (X Holdings, X International).
 */
function nameKeys(names: readonly (readonly string[])[]): (words: readonly string[]) => string {
  const variants = new Map<string, Set<string>>();
  for (const words of names) if (words.length) variants.set(nameBase(words), (variants.get(nameBase(words)) ?? new Set()).add(words.join(" ")));
  const nested = new Set([...variants].filter(([, set]) => [...set].sort((a, b) => a.length - b.length)
    .every((name, index, sorted) => index === 0 || name.startsWith(`${sorted[index - 1]} `))).map(([base]) => base));
  return (words) => !words.length ? "" : nested.has(nameBase(words)) ? nameBase(words) : words.join(" ");
}

/**
 * The company each entity is, one key per company, so one issuer the server
 * files under several entities is one row in the table and one node in the
 * graph. A listed entity is its listing (ticker and venue). Unlisted entities
 * are one company when they share an id or a name without the legal form, or
 * one's name is the short name the other's filing defines for it, when no
 * other filing defines it and no listing bears it. An unlisted company is a
 * listing's when that is the only listing bearing its name. A name is never
 * read as another that starts with it: "Fidelity" is not Fidelity National
 * Information Services, nor "Samsung" Samsung SDI. A cohort is its own
 * entity, and so is an undisclosed customer, one filing's "Customer A" not
 * another's, unless its label is the name of one company among the rest.
 */
export function companyKeysOf(entities: readonly SupplyEntity[]): Map<SupplyEntity, string> {
  const companies = entities.filter((entity) => !entity.aggregate && !entity.anonymous);
  const listing = (entity: SupplyEntity) => entity.ticker ? `listing:${entityKey(entity).toUpperCase()}` : null;
  const ownWords = new Map(companies.map((entity) => [entity, nameWords(entity.name)]));
  const termWords = new Map(companies.map((entity) => [entity, nameWords(DEFINED_NAME.exec(entity.name)?.[1] ?? "")]));
  const labelWords = new Map(entities.filter((entity) => entity.anonymous && !entity.aggregate).map((entity) => {
    const words = nameWords(UNDISCLOSED_LABEL.exec(entity.name)?.[1] ?? "");
    return [entity, nameBase(words).split(" ").every((word) => PLACEHOLDER_WORD.test(word)) ? [] : words];
  }));
  const nameKey = nameKeys([...ownWords.values(), ...termWords.values(), ...labelWords.values()]);
  const own = new Map(companies.map((entity) => [entity, nameKey(ownWords.get(entity)!)]));
  const terms = new Map(companies.map((entity) => [entity, nameKey(termWords.get(entity)!)]));
  // A short name two filings define names two companies: each filing's "Licensor" is its own.
  const definers = new Map<string, number>();
  for (const term of terms.values()) if (term) definers.set(term, (definers.get(term) ?? 0) + 1);
  const defined = (entity: SupplyEntity) => { const term = terms.get(entity)!; return term && definers.get(term) === 1 ? term : ""; };
  const listingsById = new Map<string, Set<string>>();
  const listingsByName = new Map<string, Set<string>>();
  const add = (map: Map<string, Set<string>>, key: string, value: string) => map.set(key, (map.get(key) ?? new Set()).add(value));
  for (const entity of companies) {
    const key = listing(entity);
    if (!key) continue;
    add(listingsById, entity.id, key);
    for (const name of [own.get(entity)!, defined(entity)]) if (name) add(listingsByName, name, key);
  }
  // Unlisted entities as companies: one id, one name, or one entity's name the short name the other's filing defines.
  const unlisted = companies.filter((entity) => !listing(entity));
  const parent = new Map(unlisted.map((entity) => [entity, entity]));
  const find = (entity: SupplyEntity): SupplyEntity => {
    const up = parent.get(entity)!;
    if (up === entity) return entity;
    const root = find(up);
    parent.set(entity, root);
    return root;
  };
  const joined = new Map<string, SupplyEntity>();
  const join = (entity: SupplyEntity, other: SupplyEntity | undefined) => { if (other) parent.set(find(entity), find(other)); };
  for (const entity of unlisted) for (const key of [`id:${entity.id}`, ...(own.get(entity) ? [`name:${own.get(entity)}`] : [])]) {
    if (joined.has(key)) join(entity, joined.get(key));
    else joined.set(key, entity);
  }
  // A defined short name a listing bears is that listing's: the definer stays its own company.
  for (const entity of unlisted) if (defined(entity) && !listingsByName.has(defined(entity))) join(entity, joined.get(`name:${defined(entity)}`));
  const members = new Map<SupplyEntity, SupplyEntity[]>();
  for (const entity of unlisted) members.set(find(entity), [...(members.get(find(entity)) ?? []), entity]);
  const only = (keys: Iterable<string>) => { const set = new Set(keys); return set.size === 1 ? [...set][0]! : null; };
  const keys = new Map([...members].map(([root, group]) => {
    const listings = group.flatMap((entity) => [...listingsById.get(entity.id) ?? [], ...listingsByName.get(own.get(entity)!) ?? []]);
    const name = group.map((entity) => own.get(entity)!).filter(Boolean).sort()[0];
    return [root, only(listings) ?? (name ? `name:${name}` : `entity:${root.id}`)];
  }));
  // A customer filed as undisclosed under a label that is a company's name among the rest is that company: WMG's
  // tagged share "Undisclosed customer (YouTube)" beside YouTube. "Customer A" names none.
  const labelled = (entity: SupplyEntity) => {
    const label = nameKey(labelWords.get(entity)!);
    if (!label) return null;
    return only([...listingsByName.get(label) ?? [], ...[...members].filter(([, group]) => group.some((member) => own.get(member) === label)).map(([root]) => keys.get(root)!)]);
  };
  return new Map(entities.map((entity) => [entity, entity.aggregate ? `entity:${entity.id}` : entity.anonymous ? labelled(entity) ?? `entity:${entity.id}`
    : listing(entity) ?? keys.get(find(entity))!]));
}

/** The company each row names, by `companyKeysOf`. */
function companyKeys(rows: readonly SupplyRow[]): Map<SupplyRow, string> {
  const keys = companyKeysOf(rows.map((row) => row.counterparty));
  return new Map(rows.map((row) => [row, keys.get(row.counterparty)!]));
}

/** A figure the row discloses: a share, an amount in its own currency, or dollars. */
const disclosesFigure = (row: SupplyRow) => row.pctOfRevenue !== null || row.usd !== null || row.nativeAmount != null;

/**
 * A row the server sent without an evidence list, as one item of a merged
 * row's evidence: its filing, its words, and its figure as a source value
 * ("Share of revenue 21%"), so merging never drops what it said.
 */
function rowEvidence(row: SupplyRow): SupplyEvidenceItem {
  const day = `${row.filedDate ?? row.asOf}T00:00:00.000Z`;
  const scale = row.nativeAmount != null ? Object.entries(UNIT_SCALES).find(([, value]) => value === row.nativeScale)?.[0] : undefined;
  const figure = row.pctOfRevenue !== null && row.pctBasis !== null ? { valueKind: `share_of_${row.pctBasis}`, value: row.pctOfRevenue, valueUnit: "percent", currency: null }
    : row.nativeAmount != null && scale ? { valueKind: "disclosed_value", value: row.nativeAmount, valueUnit: scale, currency: row.nativeCurrency ?? null }
    : row.usd !== null ? { valueKind: `${row.usdBasis ?? "disclosed"}_value`, value: row.usd, valueUnit: "units", currency: "USD" }
    : { valueKind: null, value: null, valueUnit: null, currency: null };
  return {
    id: `row:${row.id}`, tier: trustTier(row), claimType: row.claimType ?? "disclosed", url: row.filingUrl,
    title: [supplyDisplayName(row.reportingEntity.name), row.form ?? sourceLabel(row), row.filedDate].filter(Boolean).join(" "),
    publisher: row.reportingEntity.name, publishedAt: day, fetchedAt: day,
    // The row's own words were already readable in full; a tagged fact reads as the Table words it.
    quote: disclosureText(row), quoteRights: "full", textOrigin: "publisher_text",
    quoteLanguage: row.quoteLanguage, englishGloss: row.quoteGloss ?? null, originKey: `row:${row.id}`,
    confidence: row.confidence, status: activeRelationship(row) ? "active" : "stale", ...figure,
    ...(row.relatedParty !== undefined ? { relatedParty: row.relatedParty } : {}),
  };
}

/** The shortest run of characters two cuts of one passage share, where one holds the other or one stops and the other goes on. */
const PASSAGE_OVERLAP = 60;
const passageText = (quote: string | null | undefined) => (quote ?? "").replace(/\s+/g, " ").trim();
/**
 * Whether two quotes are one passage cut twice: the same words, one holding
 * the other, or one running on where the other stops, over at least
 * PASSAGE_OVERLAP characters. SMCI's 10-K reaches the reader as the paragraph
 * that ends "such as Cisco, Dell, Hewlett-Packard Enterprise, and Lenovo;" and
 * as the sentence that starts with that list and goes on. A short quote found
 * in a longer passage ("Cisco and Dell") is not that passage.
 */
export function samePassage(left: string | null | undefined, right: string | null | undefined): boolean {
  const a = passageText(left), b = passageText(right);
  if (!a || !b) return false;
  if (a === b) return true;
  const [shorter, longer] = a.length <= b.length ? [a, b] : [b, a];
  if (shorter.length >= PASSAGE_OVERLAP && longer.includes(shorter)) return true;
  const runsOn = (first: string, next: string) => {
    if (next.length < PASSAGE_OVERLAP) return false;
    const opening = next.slice(0, PASSAGE_OVERLAP);
    for (let at = first.indexOf(opening); at >= 0; at = first.indexOf(opening, at + 1)) if (next.startsWith(first.slice(at))) return true;
    return false;
  };
  return runsOn(a, b) || runsOn(b, a);
}

/**
 * `items` one per passage, in order: of the cuts `same` finds of one passage
 * the longest stays, where the first of them stood, so a short cut never
 * hides the longer one holding it.
 */
export function distinctPassages<T>(items: readonly T[], same: (a: T, b: T) => boolean, quote: (item: T) => string | null | undefined): T[] {
  const kept: T[] = [];
  const length = (item: T) => passageText(quote(item)).length;
  for (const item of items) {
    const cuts = kept.filter((other) => same(other, item));
    if (!cuts.length) kept.push(item);
    else if (cuts.every((other) => length(other) < length(item))) {
      kept.splice(kept.indexOf(cuts[0]!), 1, item);
      for (const other of cuts.slice(1)) kept.splice(kept.indexOf(other), 1);
    }
  }
  return kept;
}

/** One passage of one filing once: the server can attach the same passage to a row twice, or two cuts of it. */
function distinctEvidence(items: readonly SupplyEvidenceItem[]): SupplyEvidenceItem[] {
  const document = (item: SupplyEvidenceItem) => item.url.split("#")[0];
  return distinctPassages(items, (other, item) => other.id === item.id || document(other) === document(item) && other.tier === item.tier
    && other.valueKind === item.valueKind && other.value === item.value && (samePassage(other.quote, item.quote) || !other.quote?.trim() && !item.quote?.trim()), (item) => item.quote);
}

/** The row that speaks for a company: the best evidence, then a disclosed figure, then the latest period, a share of revenue and the latest filing. */
const preferredRow = (a: SupplyRow, b: SupplyRow) => trustTier(a) - trustTier(b) || Number(disclosesFigure(b)) - Number(disclosesFigure(a))
  // A share of revenue before one of receivables or costs on the same date: the flow sizes its ribbons by it.
  || b.asOf.localeCompare(a.asOf) || Number(b.pctBasis === "revenue") - Number(a.pctBasis === "revenue")
  || evidenceDate(b).localeCompare(evidenceDate(a)) || (b.evidence?.length ?? 0) - (a.evidence?.length ?? 0) || b.confidence - a.confidence;

function mergedRow(rows: readonly SupplyRow[]): SupplyRow {
  if (rows.length === 1) return rows[0]!;
  const primary = [...rows].sort(preferredRow)[0]!;
  const ordered = [primary, ...rows.filter((row) => row !== primary)];
  const corroboration = rows.some((row) => row.corroboration !== undefined) ? { corroboration: Math.max(...rows.map((row) => row.corroboration ?? 1)) } : {};
  // A related party only when every disclosure behind the row is one, as the server labels a row.
  const related = rows.some((row) => row.relatedParty !== undefined) ? { relatedParty: rows.every(isRelatedParty) } : {};
  // The company by its listing when a row of it has one, else by a name: the share "Boeing and its subcontractors"
  // files is Boeing's row, and WMG's "Undisclosed customer (YouTube)" share is YouTube's.
  const counterparty = ordered.find((row) => row.counterparty.ticker)?.counterparty ?? ordered.find((row) => counterpartyKind(row) === "company")?.counterparty ?? primary.counterparty;
  return { ...primary, counterparty, ...corroboration, ...related, evidence: distinctEvidence(ordered.flatMap((row) => row.evidence?.length ? row.evidence : [rowEvidence(row)])) };
}

/**
 * One row per company and role. The server sends a row per disclosure: SMCI's
 * annual report names Cisco as a competitor in two passages, and NVIDIA's
 * suppliers come once from each year's report. Those read as one row, the one
 * `preferredRow` picks, with every disclosure behind it in its evidence.
 * Cohorts are never merged, nor undisclosed customers unless a label names
 * the company, nor an unconfirmed lead with a confirmed row. Rows keep their
 * order; a merged row takes its first.
 */
export function mergeCompanyRows(rows: readonly SupplyRow[]): SupplyRow[] {
  return [...companyRows(rows).keys()];
}

/** `mergeCompanyRows`, each row with the company key it was merged under. */
function companyRows(rows: readonly SupplyRow[]): Map<SupplyRow, string> {
  const keys = companyKeys(rows);
  const groups = new Map<string, SupplyRow[]>();
  const order: (SupplyRow | string)[] = [];
  for (const row of rows) {
    if (counterpartyKind(row) !== "company" && keys.get(row) === `entity:${row.counterparty.id}`) { order.push(row); continue; }
    const key = JSON.stringify([keys.get(row), row.role, row.direction, isUnconfirmed(row)]);
    const group = groups.get(key);
    if (group) group.push(row);
    else { groups.set(key, [row]); order.push(key); }
  }
  return new Map(order.map((entry) => typeof entry === "string" ? [mergedRow(groups.get(entry)!), keys.get(groups.get(entry)![0]!)!] : [entry, keys.get(entry)!]));
}

/** A view's rows as the table lists them: those the options show, one per company and role. */
export function shownSupplyRows(rows: readonly SupplyRow[], options: Required<SupplyOptions>): SupplyRow[] {
  return mergeCompanyRows(rows.filter((row) => matchesSupplyOptions(row, options)));
}

export interface ConcentrationPoint { period: string; date: Date; pct: number; rowId: string }
/**
 * The largest single customer's share of the focus company's receivables at
 * each period end it disclosed, oldest first. Receivables are a balance at a
 * date, so periods compare; revenue shares are not trended, because a period
 * label does not establish whether a share covers a quarter, a half or a year.
 * Only exact period-end dates count, and a share above 100% is not a share. Fewer than three periods is no trend, and none is returned.
 */
export function receivablesConcentration(rows: readonly SupplyRow[], focusId: string | null | undefined): ConcentrationPoint[] {
  if (!focusId) return [];
  const largest = new Map<string, ConcentrationPoint>();
  for (const row of rows) {
    if (row.role !== "customer" || row.pctBasis !== "receivables" || row.pctScope !== null || row.pctOfRevenue === null || !Number.isFinite(row.pctOfRevenue) || row.pctOfRevenue < 0 || row.pctOfRevenue > 100 || row.counterparty.aggregate || row.entityScope === "group"
      || !PERIOD_END.test(row.period) || row.reportingEntity.id !== focusId || !shareParts(row, focusId)) continue;
    const date = new Date(`${row.period}T00:00:00Z`);
    if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== row.period) continue;
    const held = largest.get(row.period);
    if (!held || row.pctOfRevenue > held.pct) largest.set(row.period, { period: row.period, date, pct: row.pctOfRevenue, rowId: row.id });
  }
  const points = [...largest.values()].filter((point) => Number.isFinite(point.date.getTime())).sort((a, b) => a.period.localeCompare(b.period));
  return points.length >= 3 ? points : [];
}
/** "2026-Q1", "FY2025", "2026" or "ongoing" name no balance-sheet date. */
const PERIOD_END = /^\d{4}-\d{2}-\d{2}$/;

export type FlowBand = "suppliers" | "customers" | "related";
export interface FlowNode { id: string; label: string; row: SupplyRow | null; band: FlowBand; more: number; weight: number | null; weightScope: string | null; weightBasis: "revenue" | "usd" | null; }
const revenueKey = (row: SupplyRow) => JSON.stringify([row.reportingEntity.id, row.period, row.pctScope]);
/** Percentages from different filers and denominators are never summed. One latest edge per counterparty/role is drawn. */
export function flowBands(rows: SupplyRow[], limit: number, pages: Partial<Record<FlowBand, number>> = {}, focusId?: string): Record<FlowBand, FlowNode[]> {
  const grouped: Record<FlowBand, SupplyRow[]> = { suppliers: [], customers: [], related: [] };
  const seen = new Set<string>();
  const companies = companyKeys(rows);
  for (const row of [...rows].sort((a, b) => trustTier(a) - trustTier(b) || b.asOf.localeCompare(a.asOf) || Number(b.pctOfRevenue !== null || b.usd !== null) - Number(a.pctOfRevenue !== null || a.usd !== null) || b.confidence - a.confidence)) {
    if (row.counterparty.aggregate || isUnconfirmed(row) || !activeRelationship(row)) continue;
    const key = `${companies.get(row)}:${row.role}`;
    if (seen.has(key)) continue;
    seen.add(key);
    grouped[row.role === "supplier" ? "suppliers" : row.role === "customer" ? "customers" : "related"].push(row);
  }
  return Object.fromEntries((Object.keys(grouped) as FlowBand[]).map((band) => {
    const values = sortRows(grouped[band], { column: "pct", direction: "desc" });
    // One reporter, period and revenue scope form a compatible percentage scale,
    // and a quarter and a half ending on that date do not: each stated length
    // is its own scale, which a share whose length is not stated can join.
    // Prefer the largest compatible group, then whole-company revenue on a tie.
    const revenueGroups = new Map<string, { length: number | null; rows: SupplyRow[] }>();
    const unstated = new Map<string, SupplyRow[]>();
    for (const row of values) if (trustTier(row) === 1 && band === "customers" && row.pctBasis === "revenue" && !(row.sourceKind === "xbrl" && row.pctScope) && (row.pctOfRevenue ?? 0) > 0 && (!focusId || row.reportingEntity.id === focusId)) {
      const key = revenueKey(row), length = row.periodMonths ?? null;
      if (length === null) unstated.set(key, [...(unstated.get(key) ?? []), row]);
      else revenueGroups.set(`${key}:${length}`, { length, rows: [...(revenueGroups.get(`${key}:${length}`)?.rows ?? []), row] });
    }
    for (const [key, rows] of unstated) {
      const stated = [...revenueGroups.values()].filter((group) => revenueKey(group.rows[0]!) === key);
      for (const group of stated) group.rows.push(...rows);
      if (!stated.length) revenueGroups.set(key, { length: null, rows });
    }
    const revenueGroup = [...revenueGroups.values()].sort((a, b) => b.rows.length - a.rows.length || Number(a.rows[0]!.pctScope !== null) - Number(b.rows[0]!.pctScope !== null))[0];
    const scaleKey = revenueGroup ? revenueKey(revenueGroup.rows[0]!) : null;
    const value = (row: SupplyRow) => trustTier(row) !== 1 ? 0 : scaleKey === null ? row.usd ?? 0
      : row.pctBasis === "revenue" && !(row.sourceKind === "xbrl" && row.pctScope) && revenueKey(row) === scaleKey
        && (row.periodMonths == null || revenueGroup!.length === null || row.periodMonths === revenueGroup!.length) ? row.pctOfRevenue ?? 0 : 0;
    // Use the entire band: paging must not change an existing ribbon's width.
    const max = Math.max(0, ...values.map(value));
    const ordered = [...values].sort((a, b) => value(b) - value(a));
    const pageSize = Math.max(1, limit - 1), paged = values.length > limit;
    const start = paged ? ((pages[band] ?? 0) % Math.ceil(values.length / pageSize)) * pageSize : 0;
    const visible = ordered.slice(start, start + (paged ? pageSize : limit));
    const nodes: FlowNode[] = visible.map((row) => ({ id: row.id, label: counterpartyName(row), row, band, more: 0,
      weight: value(row) > 0 ? value(row) / max : null, weightScope: revenueGroup?.rows[0]?.pctScope ?? null, weightBasis: scaleKey ? "revenue" : max > 0 ? "usd" : null }));
    if (paged) nodes.push({ id: `more:${band}`, label: `+${values.length - visible.length} more`, row: null, band, more: values.length - visible.length, weight: null, weightScope: null, weightBasis: null });
    return [band, nodes];
  })) as Record<FlowBand, FlowNode[]>;
}
