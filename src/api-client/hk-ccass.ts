import { parsePublicTickerKey } from "../utils/exchanges";
import { nonUsSecListingVenue } from "../utils/sec";

export type HkCcassBucket =
  | "southbound"
  | "foreign_custodian"
  | "foreign_broker"
  | "chinese_broker"
  | "retail_broker"
  | "cip"
  | "local_broker";

export const HK_CCASS_BUCKET_SHORT: Readonly<Record<HkCcassBucket, string>> = {
  southbound: "Southbound",
  foreign_custodian: "Custodian",
  foreign_broker: "Global PB",
  chinese_broker: "CN Broker",
  retail_broker: "Retail",
  cip: "CIP",
  local_broker: "Local",
};

/**
 * The Stock Connect link each of the two China clearing house participants holds for: both are named
 * `CHINA SECURITIES DEPOSITORY AND CLEARING`, so without it the Shanghai and Shenzhen rows read as one
 * participant moving two ways on the same day.
 */
const CONNECT_PARTICIPANTS: Readonly<Record<string, string>> = {
  A00003: "Shanghai Connect",
  A00004: "Shenzhen Connect",
};

/** What tells a participant apart where its name alone does not (`(Shanghai Connect)`), with its leading space; "" for none. */
export function ccassParticipantSuffix(ccassId: string | null | undefined): string {
  const link = ccassId ? CONNECT_PARTICIPANTS[ccassId.trim().toUpperCase()] : undefined;
  return link ? ` (${link})` : "";
}

const ADR_TO_HK_CODE: Readonly<Record<string, string>> = {
  BABA: "9988",
  JD: "9618",
  NTES: "9999",
  BIDU: "9888",
  LI: "2015",
  XPEV: "9868",
  NIO: "9866",
  BILI: "9626",
  TCOM: "9961",
  BEKE: "2423",
  ZTO: "2057",
  YUMC: "9987",
  GDS: "9698",
  BGNE: "6160",
  ONC: "6160",
  ZLAB: "9688",
  HTHT: "1179",
  MNSO: "9896",
  WB: "9898",
  BZUN: "9991",
  EDU: "9901",
  ATHM: "2518",
  TUYA: "2391",
  TME: "1698",
  QFIN: "3660",
  ZH: "2390",
  BZ: "2076",
  KC: "3896",
  HSBC: "0005",
};

/** Only return a unique link. A code shared by old and new receipts needs the quote's current pair. */
export function pairedHkListing(key: string): string | undefined {
  const { symbol, exchange } = parsePublicTickerKey(key);
  if (!exchange && Object.hasOwn(ADR_TO_HK_CODE, symbol)) return `${ADR_TO_HK_CODE[symbol]}:HKEX`;
  if (exchange !== "HKEX") return;
  const matches = Object.keys(ADR_TO_HK_CODE).filter((receipt) => ADR_TO_HK_CODE[receipt] === symbol);
  return matches.length === 1 ? matches[0] : undefined;
}

/** Resolve an HKEX listing or linked dual-listed US China ADR to its canonical HK CCASS code. */
export function hkCcassCode(key: string | null | undefined, exchange?: string): { code: string; viaAdr: string | null } | null {
  if (!key) return null;
  const { symbol } = parsePublicTickerKey(key);
  const venue = nonUsSecListingVenue(key, exchange);
  if (venue === "HKEX" || (!venue && /\.HK$/i.test(symbol))) {
    const raw = symbol.replace(/\.HK$/i, "");
    if (/^\d{1,5}$/.test(raw) && Number(raw) > 0) {
      return { code: String(Number(raw)).padStart(4, "0"), viaAdr: null };
    }
  }
  const clean = symbol.trim().toUpperCase();
  const adrCode = ADR_TO_HK_CODE[clean];
  if (adrCode) return { code: adrCode, viaAdr: clean };
  return null;
}

interface HkCcassBucketSummary {
  bucket: HkCcassBucket;
  label: string;
  shares: number;
  pctOfIssued: number | null;
  pctOfCcass: number | null;
  deltaShares: number | null;
  deltaPct: number | null;
  participantCount: number;
}

export interface HkCcassHoldingRow {
  partId: string;
  ccassId: string | null;
  name: string;
  bucket: HkCcassBucket;
  shares: number;
  pct: number | null;
  prevShares: number | null;
  deltaShares: number | null;
  deltaPct: number | null;
  lastChanged: string;
}

export interface HkCcassBigChangeRow {
  date: string;
  code: string;
  symbol: string;
  stockName: string;
  stockNameZh: string | null;
  partId: string;
  ccassId: string | null;
  participantName: string;
  bucket: HkCcassBucket;
  prevShares: number;
  shares: number;
  deltaShares: number;
  deltaPct: number;
  isDeposit: boolean;
  isWithdrawal: boolean;
  observedAt: string;
}

export interface HkCcassConcentrationRow {
  code: string;
  symbol: string;
  stockName: string;
  stockNameZh: string | null;
  date: string;
  issuedShares: number | null;
  ccassShares: number;
  ccassPct: number | null;
  top5Pct: number | null;
  top10Pct: number | null;
  top10PlusNonCcassPct: number | null;
  southboundPct: number | null;
  participants: number;
  ccassDeltaPct: number | null;
}

export interface HkCcassSouthboundRow {
  code: string;
  symbol: string;
  stockName: string;
  stockNameZh: string | null;
  date: string;
  southboundShares: number;
  southboundPct: number | null;
  deltaShares: number | null;
  deltaPct: number | null;
  ccassPct: number | null;
  top10Pct: number | null;
}

interface HkCcassParticipantSummary {
  partId: string;
  ccassId: string | null;
  name: string;
  bucket: HkCcassBucket;
  firstSeen: string;
  lastSeen: string;
  positionsCount: number;
}

export interface HkCcassParticipantHoldingRow {
  code: string;
  symbol: string;
  stockName: string;
  stockNameZh: string | null;
  date: string;
  shares: number;
  pct: number | null;
  prevShares: number | null;
  deltaShares: number | null;
  deltaPct: number | null;
  lastChanged: string;
}

export interface HkCcassStockPayload {
  code: string;
  symbol: string;
  viaAdr: string | null;
  stockName: string;
  stockNameZh: string | null;
  active: boolean;
  indexable: boolean;
  asOfDate: string;
  compareFromDate: string | null;
  daysTracked: number;
  issuedShares: number | null;
  ccassShares: number;
  ccassPct: number | null;
  outsideCcassShares: number | null;
  outsideCcassPct: number | null;
  intermediaryShares: number;
  intermediaryCount: number;
  cipShares: number;
  cipCount: number;
  ncipShares: number;
  ncipCount: number;
  top5Pct: number | null;
  top10Pct: number | null;
  top10PlusNonCcassPct: number | null;
  southboundShares: number;
  southboundPct: number | null;
  ccassDeltaShares: number | null;
  ccassDeltaPct: number | null;
  buckets: HkCcassBucketSummary[];
  holdings: HkCcassHoldingRow[];
  totalHoldings: number;
  bigChanges: HkCcassBigChangeRow[];
  attribution: string;
  observedAt: string | null;
}

export interface HkCcassBigChangesPayload {
  rows: HkCcassBigChangeRow[];
  total: number;
  latestDate: string | null;
}

/**
 * Which sessions a big-changes read covers: one session's moves, or every
 * session on record. Every read names one, so the whole history is only
 * ever read when it was asked for.
 */
export type HkCcassMovesScope = { date: string } | "history";

/** What a big-changes read narrows to, and which page of it. */
export interface HkCcassBigChangesOptions {
  depositsOnly?: boolean;
  minPct?: number;
  /** An HK code or a linked ADR. */
  code?: string;
  limit?: number;
  offset?: number;
  signal?: AbortSignal;
}

/** The market summary: its verified big changes come newest session first. */
export interface HkCcassOverviewPayload {
  latestDate: string | null;
  topBigChanges: HkCcassBigChangeRow[];
  topDeposits: HkCcassBigChangeRow[];
}

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;

/**
 * The latest session with verified big changes: the date of the overview's
 * first one. Null when none is on record yet; an Error when the first one's
 * date is not a calendar day, which is no session to ask for.
 */
export function latestVerifiedCcassSession(overview: Pick<HkCcassOverviewPayload, "topBigChanges">): string | null {
  const rows = Array.isArray(overview?.topBigChanges) ? overview.topBigChanges : null;
  if (!rows) throw new Error("The CCASS overview listed no big changes.");
  const date = rows[0]?.date;
  if (date === undefined) return null;
  if (typeof date !== "string" || !ISO_DAY.test(date) || new Date(`${date}T00:00:00Z`).toJSON()?.slice(0, 10) !== date) {
    throw new Error("The latest CCASS session could not be read.");
  }
  return date;
}

export interface HkCcassConcentrationPayload {
  rows: HkCcassConcentrationRow[];
  total: number;
  latestDate: string | null;
}

export interface HkCcassSouthboundPayload {
  rows: HkCcassSouthboundRow[];
  total: number;
  latestDate: string | null;
}

export interface HkCcassParticipantPortfolioPayload {
  participant: HkCcassParticipantSummary;
  asOfDate: string | null;
  compareFromDate: string | null;
  holdings: HkCcassParticipantHoldingRow[];
  totalHoldings: number;
  bigChanges: HkCcassBigChangeRow[];
  attribution: string;
}
