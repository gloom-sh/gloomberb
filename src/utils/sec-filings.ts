import type { SecFilingItem, SecForm4Trade } from "../types/data-provider";
import { formatCompact } from "./format";
import { getLanguage } from "../i18n";
import { secFilingItemCodes } from "./sec";

/** How many filings a full list asks for: the most the filings service returns for one issuer. */
export const SEC_FILING_FETCH_LIMIT = 20_000;

/**
 * 8-K items in a few words, as a reader scans them: what happened, not the
 * SEC's full caption. 9.01 (exhibits) comes with most reports and says little.
 */
const CURRENT_REPORT_ITEMS: Record<string, string> = {
  "1.01": "Material agreement",
  "1.02": "Agreement terminated",
  "1.03": "Bankruptcy or receivership",
  "1.04": "Mine safety",
  "1.05": "Cybersecurity incident",
  "2.01": "Acquisition or disposal",
  "2.02": "Results of operations",
  "2.03": "New financial obligation",
  "2.04": "Obligation accelerated",
  "2.05": "Exit or restructuring costs",
  "2.06": "Impairment",
  "3.01": "Listing standard notice",
  "3.02": "Unregistered equity sale",
  "3.03": "Shareholder rights modified",
  "4.01": "Auditor change",
  "4.02": "Non-reliance on financials",
  "5.01": "Change in control",
  "5.02": "Officer or director change",
  "5.03": "Charter or bylaws amended",
  "5.04": "Benefit plan trading suspension",
  "5.05": "Code of ethics change",
  "5.06": "Shell company status change",
  "5.07": "Shareholder vote results",
  "5.08": "Director nominations",
  // An asset-backed issuer's (Regulation AB) events.
  "6.01": "ABS informational material",
  "6.02": "Servicer or trustee change",
  "6.03": "Credit enhancement change",
  "6.04": "Missed required distribution",
  "6.05": "Securities Act update",
  "6.06": "Static pool",
  "6.10": "Alternative ABS filing",
  "7.01": "Regulation FD disclosure",
  "8.01": "Other events",
  "9.01": "Exhibits",
};

export const isCurrentReportForm = (form: string) => /^(?:8-K|6-K)(?:\/A)?$/i.test(form.trim());

/** The items a current report names, exhibits only when nothing else is reported. */
function reportedItems(items: string | null | undefined): Array<{ code: string; name: string }> {
  const codes = (secFilingItemCodes(items) ?? "").split(",").filter(Boolean);
  return codes.filter((code) => code !== "9.01" || codes.length === 1)
    .map((code) => ({ code, name: CURRENT_REPORT_ITEMS[code] ?? `Item ${code}` }));
}

/** `Results of operations; Regulation FD disclosure` from `2.02,7.01,9.01`. */
export function currentReportItemNames(items: string | null | undefined): string | null {
  const named = reportedItems(items).map((item) => item.name);
  return named.length > 0 ? named.join("; ") : null;
}

/**
 * `2.02 Results of operations; 7.01 Regulation FD disclosure` from
 * `2.02,7.01,9.01`: the items with their numbers, for a list with no column
 * of its own that says what a filing reports, so the earnings 8-K reads apart
 * from another 8-K filed the same day.
 */
export function currentReportItemsLabel(items: string | null | undefined): string | null {
  const named = reportedItems(items).map((item) => `${item.code} ${item.name}`);
  return named.length > 0 ? named.join("; ") : null;
}

/** A form without its amendment suffix: `424B2/A` is `424B2`. */
const formBase = (form: string) => form.trim().toUpperCase().replace(/\/A$/, "");

/** The forms a note shelf files for each note it sells. */
const isNoteSupplementForm = (form: string) => {
  const base = formBase(form);
  return base === "424B2" || base === "FWP";
};

/**
 * The pricing supplements and term sheets of the notes an issuer sells off
 * its shelf: a bank files one for each structured note, hundreds a week
 * (JPM, WFC), as a 424B2 or a free writing prospectus. Another 424B
 * prospectus counts when it calls itself one; a 424B3 is otherwise often a
 * merger or resale prospectus, which stays, unless a note shelf files it
 * among its supplements (pricingSupplementTest).
 */
function isPricingSupplement(filing: Pick<SecFilingItem, "form" | "primaryDocDescription">): boolean {
  if (isNoteSupplementForm(filing.form)) return true;
  return /^424B\d$/.test(formBase(filing.form)) && /\b(?:PRICING SUPPLEMENT|TERM SHEET)\b/i.test(filing.primaryDocDescription ?? "");
}

/**
 * A plain 424B3 is a note's term sheet when its filer filed at least this
 * many 424B2 or FWP within SHELF_DAYS of it. A note shelf files hundreds a
 * month (JPM, GS, MS, C, BAC) or dozens (US Bancorp, up to 52 in two months);
 * a company selling bonds a handful (in any two months since 1994, AT&T at
 * most 10, Apple 9). Over a list read back to 1994 Apple's, AT&T's and
 * Microsoft's add up to dozens, so they are counted near the 424B3 only.
 */
const SHELF_SUPPLEMENTS = 20;
const SHELF_DAYS = 30;
const DAY_MS = 86_400_000;

/** A filing date as a time; persistence can hand back the Date as a string. */
const filedAt = (filing: Pick<SecFilingItem, "filingDate">) => new Date(filing.filingDate as Date | string).getTime();

/** How many of the sorted `times` fall within [from, to]. */
function countWithin(times: readonly number[], from: number, to: number): number {
  const firstAtOrAfter = (value: number) => {
    let low = 0;
    let high = times.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (times[middle]! < value) low = middle + 1;
      else high = middle;
    }
    return low;
  };
  return firstAtOrAfter(to + 1) - firstAtOrAfter(from);
}

/**
 * Which of an issuer's filings are pricing supplements, read over the
 * filings loaded: those isPricingSupplement names, and a plain 424B3 filed
 * among a structured-note shelf's supplements (JPM files its note term
 * sheets as `FORM 424B3`). A company's 424B3 merger or resale prospectus
 * stays. Each filer (CIK) is read on its own.
 */
export function pricingSupplementTest(
  filings: readonly SecFilingItem[],
): (filing: Pick<SecFilingItem, "form" | "primaryDocDescription" | "cik" | "filingDate">) => boolean {
  const supplements = new Map<string, number[]>();
  for (const filing of filings) {
    const time = filedAt(filing);
    if (!isNoteSupplementForm(filing.form) || !Number.isFinite(time)) continue;
    const times = supplements.get(filing.cik) ?? [];
    times.push(time);
    supplements.set(filing.cik, times);
  }
  for (const times of supplements.values()) times.sort((left, right) => left - right);
  return (filing) => {
    if (isPricingSupplement(filing)) return true;
    if (formBase(filing.form) !== "424B3") return false;
    const times = supplements.get(filing.cik);
    const time = filedAt(filing);
    if (!times || times.length < SHELF_SUPPLEMENTS || !Number.isFinite(time)) return false;
    return countWithin(times, time - SHELF_DAYS * DAY_MS, time + SHELF_DAYS * DAY_MS) >= SHELF_SUPPLEMENTS;
  };
}

/** A 13D or 13G beneficial-ownership schedule or its amendment, under the old (`SC 13G`) or current (`SCHEDULE 13G`) form name. */
function isOwnershipSchedule(form: string): boolean {
  return /^(?:SC|SCHEDULE) 13[DG](?:\/A)?$/i.test(form.trim());
}

/**
 * A 13D or 13G the company filed as a holder of another company's shares.
 * EDGAR lists a schedule under its filer as well as its subject, so a bank's
 * or an asset manager's list holds hundreds about other companies (197 of
 * JPM's last 199), and only one about the company carries its 005- file
 * number. Who submitted it does not tell: an agent files both kinds. A
 * filing whose file number the source did not give is kept.
 */
function isScheduleAboutAnotherCompany(filing: Pick<SecFilingItem, "form" | "fileNumber">): boolean {
  return typeof filing.fileNumber === "string" && isOwnershipSchedule(filing.form) && !/^005-/.test(filing.fileNumber.trim());
}

/** The filings a short list left out, by kind. */
export interface HiddenFilings {
  pricingSupplements: number;
  /** The 13D/13G the company filed as a holder of other companies. */
  ownershipReportsAboutOthers: number;
  /** A fund's trust filed these for its other funds (the sibling series' NPORT-P on the same day). */
  otherFunds?: number;
}

/**
 * The first `limit` filings that are not left out, and how many of each kind
 * sat among them: those filed since the last filing kept, or all of them when
 * fewer than `limit` are kept.
 */
function keptFilings(
  filings: readonly SecFilingItem[],
  limit: number,
  schedulesAboutOthers: boolean,
): { filings: SecFilingItem[]; hidden: HiddenFilings } {
  const kept: SecFilingItem[] = [];
  const hidden: HiddenFilings = { pricingSupplements: 0, ownershipReportsAboutOthers: 0 };
  const isSupplement = pricingSupplementTest(filings);
  // A fund's trust lists every fund it runs; where the service marks the fund's own series, the others' are left out.
  const ownSeries = filings.some((filing) => filing.fundSeries === true);
  for (const filing of filings) {
    if (kept.length >= limit) break;
    if (ownSeries && filing.fundSeries === false) hidden.otherFunds = (hidden.otherFunds ?? 0) + 1;
    else if (isSupplement(filing)) hidden.pricingSupplements += 1;
    else if (schedulesAboutOthers && isScheduleAboutAnotherCompany(filing)) hidden.ownershipReportsAboutOthers += 1;
    else kept.push(filing);
  }
  return { filings: kept, hidden };
}

/**
 * "28 pricing supplements and 22 ownership reports about other companies
 * hidden, --all to show", or null when nothing was.
 */
export function hiddenFilingsNote(hidden: HiddenFilings): string | null {
  const count = (value: number, one: string, many: string) =>
    value > 0 ? `${value.toLocaleString("en-US")} ${value === 1 ? one : many}` : null;
  const parts = [
    count(hidden.pricingSupplements, "pricing supplement", "pricing supplements"),
    count(hidden.ownershipReportsAboutOthers, "ownership report about another company", "ownership reports about other companies"),
    count(hidden.otherFunds ?? 0, "filing for the trust's other funds", "filings for the trust's other funds"),
  ].filter((part): part is string => part != null);
  return parts.length > 0 ? `${parts.join(" and ")} hidden, --all to show` : null;
}

/**
 * What a list's metadata says it left out: a count only for each kind it
 * hid, nothing when it hid none.
 */
export function hiddenFilingsMetadata(hidden: HiddenFilings | null | undefined): {
  pricingSupplementsHidden?: number;
  ownershipReportsAboutOthersHidden?: number;
  otherFundFilingsHidden?: number;
} {
  if (!hidden) return {};
  return {
    ...hidden.pricingSupplements > 0 ? { pricingSupplementsHidden: hidden.pricingSupplements } : {},
    ...hidden.ownershipReportsAboutOthers > 0 ? { ownershipReportsAboutOthersHidden: hidden.ownershipReportsAboutOthers } : {},
    ...(hidden.otherFunds ?? 0) > 0 ? { otherFundFilingsHidden: hidden.otherFunds } : {},
  };
}

/** Filings asked for first, a few times the rows wanted: supplements come in runs of dozens. */
const FIRST_READ_MIN = 200;
/** A read that leaves the list short is followed by one this many times larger. */
const READ_GROWTH = 5;

/**
 * An issuer's latest `limit` filings without its pricing supplements and,
 * with `schedulesAboutOthers`, the 13D/13G it filed as a holder of other
 * companies. A bank's last hundreds of filings can be nearly all of these
 * (192 of WFC's last 200 are supplements), so a first read asks for a few
 * hundred, and each read that leaves the list short is followed by a five
 * times larger one, up to the issuer in full.
 */
export async function loadLatestFilings(
  load: (count: number) => Promise<SecFilingItem[]>,
  limit: number,
  { schedulesAboutOthers = false }: { schedulesAboutOthers?: boolean } = {},
): Promise<{ filings: SecFilingItem[]; hidden: HiddenFilings }> {
  let count = Math.min(SEC_FILING_FETCH_LIMIT, Math.max(FIRST_READ_MIN, limit * 4));
  for (;;) {
    const read = await load(count);
    const kept = keptFilings(read, limit, schedulesAboutOthers);
    if (kept.filings.length >= limit || read.length < count || count >= SEC_FILING_FETCH_LIMIT) return kept;
    count = Math.min(SEC_FILING_FETCH_LIMIT, count * READ_GROWTH);
  }
}

const FORM4_VERBS: Record<string, string> = {
  P: "Bought", S: "Sold", A: "Awarded", G: "Gift of", F: "Withheld for tax", M: "Exercised", X: "Exercised", C: "Converted",
};

/** Whether a Form 4 reports another company's shares: one the listing's company filed as their owner. */
export function isOtherIssuerForm4(filing: Pick<SecFilingItem, "cik" | "form4">): boolean {
  const issuer = filing.form4?.issuerCik?.replace(/^0+/, "");
  return !!issuer && issuer !== filing.cik.replace(/^0+/, "");
}

function formatForm4Price(price: number): string {
  if (price >= 1) {
    return `$${price.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  }
  return `$${price.toPrecision(3)}`;
}

/** What each transaction on a form is, for a row that only lists the kinds ("3 transactions: exercise, sale"). */
const FORM4_KINDS: Record<string, string> = {
  P: "purchase", S: "sale", A: "award", D: "disposal", G: "gift", F: "tax withholding", M: "exercise", X: "exercise", O: "exercise",
  C: "conversion", E: "expiry", H: "cancellation", K: "swap", U: "tender", W: "inheritance", Z: "trust transfer",
};

export function form4KindText(code: string): string {
  return FORM4_KINDS[code] ?? "other";
}

/**
 * The unit label for a Form 4 trade from its reported security title: common
 * stock reads as "shares", a share class ("Class A Common Stock", including
 * convertible classes reported on the derivative table) reads as "Class A shares",
 * ordinary shares keep that word, as a foreign company's are not its depositary receipts,
 * options read as "options", and any other derivative title keeps its own name.
 */
function form4SecurityUnit(trade: { derivative?: boolean; securityTitle?: string | null }): string {
  const title = trade.securityTitle?.trim().replace(/\s+/g, " ").replace(/,?\s*(?:(?:no|\$?[\d.]+)\s+)?par value.*$/i, "");
  if (title) {
    if (/^ordinary\s+shares?$/i.test(title)) return "ordinary shares";
    if (/^(?:common|(?:common|ordinary|capital)\s+(?:stock|shares?))$/i.test(title)) return "shares";
    const classShare = /^(Class\s+[A-Z0-9]+)(?:\s+(?:common|ordinary|capital|voting|non-voting))*\s+(?:stock|shares?)$/i.exec(title)
      ?? /^(?:common|ordinary|capital)\s+(?:stock|shares?),?\s+(Class\s+[A-Z0-9]+)$/i.exec(title)
      ?? /^(Class\s+[A-Z0-9]+)$/i.exec(title);
    if (classShare) return `${classShare[1]!}${/\bordinary\b/i.test(title) ? " ordinary" : ""} shares`;
    if (/\boptions?\b/i.test(title)) return "options";
    return title;
  }
  return trade.derivative ? "options" : "shares";
}

/**
 * A Form 4's row, from what Gloom Cloud read of it: "Sold 2.13M SIRI shares
 * at $21.48 (SIRIUS XM HOLDINGS INC.)" for one the company filed as an owner
 * of another company's shares, whose issuer only the form names, and "COOK
 * TIMOTHY D: Sold 120k shares at $231.50" for an insider of its own. Null
 * without the service's summary. `person` writes an insider's name for a
 * reader ("Timothy D. Cook"); without it the name stays as filed.
 */
export function form4TradeText(filing: Pick<SecFilingItem, "cik" | "form4">, person: (name: string) => string = (name) => name): string | null {
  const trade = filing.form4;
  if (!trade) return null;
  if (isOtherIssuerForm4(filing)) return `${form4TradeWords(trade, trade.issuerTicker)} (${trade.issuerName})`;
  return `${trade.ownerName ? `${person(trade.ownerName)}: ` : ""}${form4TradeWords(trade)}`;
}

/** One transaction in words: "Sold 120k shares at $231.50". A grant priced at zero names no price. */
export function form4TradeWords(
  trade: Pick<SecForm4Trade, "code" | "side" | "price" | "derivative" | "securityTitle"> & { shares: number | null },
  issuerTicker?: string | null,
): string {
  const verb = FORM4_VERBS[trade.code] ?? (trade.side === "disposed" || trade.side === "sell" ? "Disposed of" : "Acquired");
  const shares = trade.shares == null ? "" : `${formatCompact(trade.shares, { locale: getLanguage() })} `;
  const issuer = issuerTicker ? `${issuerTicker} ` : "";
  const price = trade.price ? ` at ${formatForm4Price(trade.price)}` : "";
  return `${verb} ${shares}${issuer}${form4SecurityUnit(trade)}${price}`;
}
