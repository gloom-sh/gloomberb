import type { Fundamentals, Quote, ShareBasis } from "../types/financials";

// A word of its own, so a company called "ADS-TEC" is not one.
const DEPOSITARY_NAME = /(?:^|\s)(?:ADRs?|ADSs?|American depositary (?:receipts?|shares?))(?=$|[\s,)])/i;
const DEPOSITARY_TYPES = new Set(["ADR", "ADS", "DEPOSITARYRECEIPT"]);
/** A profile that opens by naming the security: "Toyota Motor Corporation Sponsored ADR is ...". */
const DEPOSITARY_SUBJECT = /^.{0,160}?\s(?:ADRs?|ADSs?|American depositary (?:receipts?|shares?)) is\s/i;

interface ListingEvidence {
  /** Gloom Cloud's verdict; absent when it has no evidence either way. */
  isDepositaryReceipt?: boolean | null;
  instrumentType?: string | null;
  name?: string | null;
  currency?: string | null;
  description?: string | null;
}

/** Whether a listing is a depositary receipt. */
function isDepositaryReceipt(input: ListingEvidence): boolean {
  if (typeof input.isDepositaryReceipt === "boolean") return input.isDepositaryReceipt;
  const currency = input.currency?.trim().toUpperCase();
  if (currency && currency !== "USD") return false;
  if (DEPOSITARY_TYPES.has((input.instrumentType ?? "").replace(/[\s_-]/g, "").toUpperCase())) return true;
  if (input.name && DEPOSITARY_NAME.test(input.name)) return true;
  return DEPOSITARY_SUBJECT.test(input.description?.trim() ?? "");
}

/** Whether a record's share counts are in receipts. */
function sharesInReceipts(input: ListingEvidence & { shareBasis?: ShareBasis | null }): boolean {
  if (input.shareBasis === "depositary_receipt") return true;
  if (input.shareBasis === "ordinary") return false;
  return isDepositaryReceipt(input);
}

/**
 * Whether a listing's shares outstanding are counted in receipts: the fundamentals' basis, else the
 * listing's flag (the fundamentals' or the quote's), else what the quote and profile say.
 * When a receipt's cap was withheld because the source priced ordinary shares at the receipt price
 * and no receipt share basis is verified, shares outstanding are on the ordinary basis.
 */
export function sharesOutstandingInReceipts(
  quote: Pick<Quote, "isDepositaryReceipt" | "instrumentType" | "name" | "currency"> | null | undefined,
  fundamentals: Pick<Fundamentals, "isDepositaryReceipt" | "shareBasis" | "marketCapUnavailable"> | null | undefined,
  description?: string | null,
): boolean {
  if (!fundamentals?.shareBasis && fundamentals?.marketCapUnavailable === "receipt-priced-as-ordinary") {
    return false;
  }
  return sharesInReceipts({
    instrumentType: quote?.instrumentType,
    name: quote?.name,
    currency: quote?.currency,
    description,
    isDepositaryReceipt: fundamentals?.isDepositaryReceipt ?? quote?.isDepositaryReceipt,
    shareBasis: fundamentals?.shareBasis,
  });
}

/**
 * What a receipt's home line is a unit of, from how its market writes the code: a B3 code ending in 4
 * to 8 is a preferred share (PETR4, ITUB4) and one ending in 11 a unit; a BMV line marked CPO holds certificates (TLEVISACPO) and one marked UB, UBD or UBL units (FEMSAUBD, KOFUBL); a Korean code ending in 5, 7 or 9 is a preferred share (005935), and any other line on those three markets an ordinary share (VALE3, WALMEX).
 */
function homeShareClass(home: string | null | undefined): { one: string; many: string; shortOne?: string; shortMany?: string } {
  const ticker = (home ?? "").trim().toUpperCase();
  const [code = "", venue = ""] = ticker.includes(":") ? ticker.split(":") : [ticker.replace(/\.[A-Z]+$/, ""), ticker.match(/\.([A-Z]+)$/)?.[1] ?? ""];
  const b3 = venue === "SA" || venue === "B3" || venue === "BVMF" || venue === "SAO" || venue === "BOVESPA";
  const bmv = venue === "MX" || venue === "BMV";
  const korea = venue === "KS" || venue === "KQ" || venue === "KRX" || venue === "KOSDAQ";
  if (b3 && /^[A-Z]{4}(4|5|6|7|8)$/.test(code)) return { one: "preferred share", many: "preferred shares", shortOne: "pref sh", shortMany: "pref sh" };
  if (b3 && /^[A-Z]{4}11$/.test(code)) return { one: "unit", many: "units", shortOne: "unit", shortMany: "units" };
  if (bmv && /CPO$/.test(code)) return { one: "CPO", many: "CPOs", shortOne: "CPO", shortMany: "CPOs" };
  if (bmv && /UB[DLC]?$/.test(code)) return { one: "unit", many: "units", shortOne: "unit", shortMany: "units" };
  if (korea && /^\d{5}[579]$/.test(code)) return { one: "preferred share", many: "preferred shares", shortOne: "pref sh", shortMany: "pref sh" };
  return b3 || bmv || korea ? { one: "ordinary share", many: "ordinary shares" } : { one: "share", many: "shares" };
}

/** "1 ADR = 2 shares" ("2 preferred shares" of PETR4.SA, `homeShareClass`), or null without a usable ratio. */
export function adrRatioText(ratio: number | null | undefined, home?: string | null): string | null {
  if (typeof ratio !== "number" || !Number.isFinite(ratio) || ratio <= 0) return null;
  const count = Number.isInteger(ratio) ? String(ratio) : String(Number(ratio.toPrecision(6)));
  const unit = homeShareClass(home);
  return `1 ADR = ${count} ${ratio === 1 ? unit.one : unit.many}`;
}

/** Compact ratio label that keeps non-ordinary share classes visible in narrow DES columns. */
export function adrRatioShortText(ratio: number | null | undefined, home?: string | null): string | null {
  if (typeof ratio !== "number" || !Number.isFinite(ratio) || ratio <= 0) return null;
  const count = Number.isInteger(ratio) ? String(ratio) : String(Number(ratio.toPrecision(6)));
  const unit = homeShareClass(home);
  const short = ratio === 1 ? unit.shortOne : unit.shortMany;
  return short ? `${count} ${short} per ADR` : `${count} sh per ADR`;
}
