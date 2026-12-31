import { alertListingCurrency, alertVenue, conflictingAlertReading, sameAlertListing } from "../market-data/quotes/alert-listing";
import { isFiniteNumber, isRecord } from "../utils/guards";
import { stableStringify } from "../utils/hash";

/** A saved alert rule as any app version wrote it: only its id is certain. */
type SavedRule = Record<string, unknown> & { id: string };

/** When each rule a synced copy knows of was last armed, the ones deleted from it included. */
export type RuleLedger = ReadonlyMap<string, number>;

/**
 * Where a synced copy keeps its ledger, beside the rule lists. An app from before it carries the key along
 * unread with the lists it took, so its next push still says which rules it had seen.
 */
export const RULE_LEDGER_KEY = "syncedRules";
/** Deleted rules a ledger still names, the latest armed ones. */
const MAX_DELETED_RULES = 200;

/** Written by every check, with no word from the user: the last reading and its quote. */
const CHECK_FIELD = /^last[A-Z]/;
/** The dated event a rule waits for, as last looked up. */
const LOOKUP_FIELDS: readonly string[] = ["eventDate", "eventTime"];

/** The rules a saved list holds, none for an absent one, or null when the value is not a list of rules. */
function readRuleList(value: unknown): SavedRule[] | null {
  if (value == null || value === "") return [];
  if (typeof value !== "string" || !value.trimStart().startsWith("[")) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    // A list that does not read is kept as it is and merged as one value.
    return null;
  }
  const ids = new Set<string>();
  return Array.isArray(parsed) && parsed.every((rule) => isRecord(rule) && typeof rule.id === "string" && rule.id && !ids.has(rule.id) && ids.add(rule.id))
    ? parsed as SavedRule[]
    : null;
}

/** When the user last armed a rule: created, edited or re-armed it. */
function armingOf(rule: SavedRule): number {
  return Math.max(isFiniteNumber(rule.armedAt) ? rule.armedAt : 0, isFiniteNumber(rule.createdAt) ? rule.createdAt : 0);
}

const same = (a: unknown, b: unknown) => a === b || stableStringify(a) === stableStringify(b);
const later = (a: unknown, b: unknown) => (typeof a === "string" && (typeof b !== "string" || a > b) ? a : b);
const time = (value: unknown) => (isFiniteNumber(value) ? value : 0);

/** How far past its own check a quote may be dated, for clocks apart. One dated later says nothing of its age. */
const QUOTE_CLOCK_SKEW_MS = 5 * 60_000;

/**
 * The copy with the newer reading: the later quote, then the later check. A check that failed, or was
 * answered with a quote older than the other device's, keeps an older price however late it ran.
 */
function newerCheck(mine: SavedRule, theirs: SavedRule): SavedRule {
  // A price shown while its session is closed is no reading: a crossing is never judged from it.
  if ((mine.lastCheckedPrice == null) !== (theirs.lastCheckedPrice == null)) return mine.lastCheckedPrice == null ? theirs : mine;
  // If neither side has a baseline, keep a verified close over an unchecked copy.
  if (mine.lastCheckedPrice == null && (mine.lastDisplayPrice == null) !== (theirs.lastDisplayPrice == null)) {
    return mine.lastDisplayPrice == null ? theirs : mine;
  }
  const quotedAt = (rule: SavedRule) => {
    const at = time(rule.lastQuoteUpdatedAt);
    return at <= time(rule.lastCheckedAt) + QUOTE_CLOCK_SKEW_MS ? at : 0;
  };
  const [ours, other] = [quotedAt(mine), quotedAt(theirs)];
  const order = (ours && other && ours - other) || time(mine.lastCheckedAt) - time(theirs.lastCheckedAt);
  return order > 0 ? mine : theirs;
}

const text = (value: unknown) => typeof value === "string" ? value : undefined;

type Listing = Parameters<typeof alertVenue>[0];

function savedListing(rule: SavedRule): Listing {
  return {
    symbol: text(rule.symbol) ?? "",
    exchange: text(rule.exchange),
    lastQuoteExchange: text(rule.lastQuoteExchange),
    lastQuoteCurrency: text(rule.lastQuoteCurrency),
    listingCurrency: text(rule.listingCurrency),
  };
}

/** Resolve the venue before validating units. A chart can pin a currency
 * without a venue, but a legacy quote needs venue evidence on its own copy. */
function knownListing(listing: Listing, ...copies: (SavedRule | undefined)[]): Listing {
  if (!listing.symbol) return listing;
  const candidates = [listing];
  let exchange = alertVenue(listing);
  for (const copy of copies) {
    if (!copy) continue;
    const candidate = savedListing(copy);
    if (exchange && !candidate.listingCurrency && !candidate.lastQuoteCurrency) continue;
    if (!sameAlertListing({ symbol: listing.symbol, exchange }, candidate)) continue;
    exchange ||= alertVenue(candidate);
    candidates.push(candidate);
  }
  const target = { symbol: listing.symbol, exchange };
  let legacy: string | undefined;
  for (const candidate of candidates) {
    if (!candidate.listingCurrency && !candidate.lastQuoteCurrency) continue;
    const currency = alertListingCurrency(candidate, exchange);
    if (currency && currency === candidate.listingCurrency) return { ...target, listingCurrency: currency };
    legacy ||= currency;
  }
  return { ...target, listingCurrency: legacy };
}

/** Check the source copy before assigning it another copy's venue. */
function readingConflicts(rule: SavedRule, listing: Listing): boolean {
  if (!listing.symbol || rule.metric) return false;
  const source = savedListing(rule);
  const hasReading = source.lastQuoteCurrency || rule.lastCheckedPrice != null || rule.lastDisplayPrice != null
    || rule.status === "triggered" || rule.triggeredAt != null || rule.moveSession != null || rule.moveDay != null;
  if (hasReading && alertVenue(listing) && !alertVenue(source)) return true;
  return conflictingAlertReading(listing, source.lastQuoteExchange, source.lastQuoteCurrency);
}

/** An older client may have triggered on the very reading we must discard.
 * Keep the user's rule (including its arming) and enough identity for a fresh check. */
function verifiedReading(rule: SavedRule): SavedRule {
  if (rule.metric || !rule.symbol || (!rule.lastQuoteExchange && !rule.lastQuoteCurrency)) return rule;
  const listing = savedListing(rule);
  if (!conflictingAlertReading(listing, listing.lastQuoteExchange, listing.lastQuoteCurrency)) return rule;
  return withoutReading(rule, listing.exchange || alertVenue(listing));
}

function withoutReading(rule: SavedRule, exchange: string): SavedRule {
  const clean: SavedRule = { ...rule, exchange };
  for (const key of Object.keys(clean)) if (CHECK_FIELD.test(key)) delete clean[key];
  if (clean.status === "triggered") clean.status = "active";
  delete clean.triggeredAt;
  delete clean.moveSession;
  delete clean.moveDay;
  return clean;
}

/**
 * One rule both copies hold. The later arming is the user's latest word and wins whole. Within one arming the
 * user's own fields merge one by one, a rule that went off on either side has gone off, and the newer check stays.
 */
function mergeRule(mine: SavedRule, theirs: SavedRule, base: SavedRule | undefined): SavedRule {
  const arming = armingOf(mine);
  if (arming !== armingOf(theirs)) {
    const [armed, old] = arming > armingOf(theirs) ? [mine, theirs] : [theirs, mine];
    // Older editors rebuild a rule from known fields. Carry the identity, never a
    // reading, through a re-arm or level change on the very same instrument.
    const listing = knownListing(savedListing(old), base && armingOf(base) === armingOf(old) ? base : undefined);
    // Only the new key or explicit exchange can redirect an existing rule.
    // An unqualified check made by an old client may itself be the wrong venue.
    const symbol = text(armed.symbol);
    if (!listing.symbol || !symbol || !sameAlertListing(listing, { symbol, exchange: text(armed.exchange) })) return armed;
    const exchange = alertVenue(listing);
    const market = exchange || alertVenue(savedListing(armed));
    const listingCurrency = alertListingCurrency({ symbol, listingCurrency: text(armed.listingCurrency) }, market)
      || alertListingCurrency(listing, market);
    const pinned: SavedRule = { ...armed };
    if (!armed.exchange && exchange) pinned.exchange = exchange;
    if (listingCurrency) pinned.listingCurrency = listingCurrency;
    else delete pinned.listingCurrency;
    const target = savedListing(pinned);
    return readingConflicts(armed, target) ? withoutReading(pinned, target.exchange || alertVenue(target)) : pinned;
  }
  const prior = base && armingOf(base) === arming ? base : undefined;
  const listing = knownListing({
    symbol: text(mine.symbol) ?? "",
    exchange: text(prior?.exchange || theirs.exchange || mine.exchange),
  }, prior, theirs, mine);
  const badHere = readingConflicts(mine, listing), badThere = readingConflicts(theirs, listing);
  const checked = badHere === badThere ? newerCheck(mine, theirs) : badHere ? theirs : mine;
  const lookedUp = mine.eventDate !== undefined
    && (theirs.eventDate === undefined || (prior && LOOKUP_FIELDS.some((key) => mine[key] !== prior[key]))) ? mine : theirs;
  const field = (key: string): unknown => {
    if (CHECK_FIELD.test(key)) return checked[key];
    if (badHere !== badThere && (key === "status" || key === "triggeredAt" || key === "moveSession" || key === "moveDay")) return checked[key];
    if (LOOKUP_FIELDS.includes(key)) return lookedUp[key];
    const [ours, other] = [mine[key], theirs[key]];
    switch (key) {
      // Older clients may omit a verified listing when writing their copy of the same arming.
      case "exchange": return prior?.[key] || other || ours;
      case "listingCurrency": return listing.listingCurrency;
      case "triggeredAt": return isFiniteNumber(ours) && isFiniteNumber(other) ? Math.min(ours, other) : ours ?? other;
      case "moveDay": case "moveSession": case "printedFor": return later(ours, other);
      case "firedFor": return lookedUp.eventDate !== undefined && (ours === lookedUp.eventDate || other === lookedUp.eventDate)
        ? lookedUp.eventDate : later(ours, other);
      case "status": if (ours === "triggered" || other === "triggered") return "triggered";
    }
    return prior && !same(ours, prior[key]) ? ours : other;
  };
  const merged: SavedRule = { id: mine.id };
  for (const key of new Set([...Object.keys(theirs), ...Object.keys(mine)])) {
    const value = field(key);
    if (value !== undefined) merged[key] = value;
  }
  // Both clients can omit the pin, or the only venue may be in a discarded reading.
  const market = alertVenue(listing);
  const result = badHere && badThere ? withoutReading(merged, market) : merged;
  if (market && !alertVenue(savedListing(result))) result.exchange = market;
  // A valid check can keep the venue but omit the previous quote's unit.
  const currency = alertListingCurrency(listing);
  if (currency && !alertListingCurrency(savedListing(result))) result.listingCurrency = currency;
  return result;
}

export interface RuleListMerge {
  mine: unknown;
  theirs: unknown;
  /** The list this device last synced, or the one it held when its first pull began. */
  base: unknown;
  /** False on a first pull: `base` was never synced, so what the cloud lacks was not deleted there. */
  synced: boolean;
  /** Whether the app that wrote `theirs` merges rule by rule, so a rule missing from its list was deleted. */
  mergesRules: boolean;
  theirLedger: RuleLedger;
  baseLedger: RuleLedger;
}

/** One rule list merged rule by rule, as the string to save, or null when a side is not a list of rules. */
export function mergeRuleList({ mine, theirs, base, synced, mergesRules, theirLedger, baseLedger }: RuleListMerge): string | null {
  const [ours, other, prior] = [readRuleList(mine), readRuleList(theirs), readRuleList(base) ?? []];
  if (!ours || !other) return null;
  const byId = (rules: SavedRule[]) => new Map(rules.map((rule) => [rule.id, rule]));
  const [oursById, otherById, priorById] = [byId(ours), byId(other), byId(prior)];
  const knows = (ledger: RuleLedger, rule: SavedRule) => (ledger.get(rule.id) ?? -1) >= armingOf(rule);

  // Deleting a rule holds until someone arms it again. A check, or the rule going off, does not bring it back.
  const deletedHere = (rule: SavedRule) => {
    const before = priorById.get(rule.id);
    if (before) return !synced || armingOf(rule) <= armingOf(before);
    // Gone since before the last sync: an app that merges put it back, an older one still holds its old copy.
    return synced && !mergesRules && knows(baseLedger, rule);
  };
  const deletedThere = (rule: SavedRule) => {
    const before = synced ? priorById.get(rule.id) : undefined;
    // Put back here since the last sync, which had it deleted.
    if (synced && !before && knows(baseLedger, rule)) return false;
    return knows(theirLedger, rule) || (mergesRules && before !== undefined && armingOf(rule) <= armingOf(before));
  };

  const merged: SavedRule[] = [];
  for (const rule of other) {
    const own = oursById.get(rule.id);
    if (own) merged.push(mergeRule(own, rule, priorById.get(rule.id)));
    else if (!deletedHere(rule)) merged.push(rule);
  }
  for (const rule of ours) if (!otherById.has(rule.id) && !deletedThere(rule)) merged.push(rule);
  // Validate all surviving rules, even a new arming or a rule only one side holds.
  const verified = merged.map(verifiedReading);
  // The same rules keep the text they were saved as, so an equal list never reads as an edit.
  if (typeof theirs === "string" && same(verified, other)) return theirs;
  return typeof mine === "string" && same(verified, ours) ? mine : JSON.stringify(verified);
}

/** Every rule a copy of the alert settings knows of: the ones in its lists and the ones its ledger remembers. */
export function ruleLedgerOf(alerts: Record<string, unknown> | undefined): RuleLedger {
  const ledger = new Map<string, number>();
  const note = (id: string, arming: unknown) => {
    if (isFiniteNumber(arming) && arming >= (ledger.get(id) ?? 0)) ledger.set(id, arming);
  };
  for (const [key, value] of Object.entries(alerts ?? {})) {
    if (key !== RULE_LEDGER_KEY) {
      for (const rule of readRuleList(value) ?? []) note(rule.id, armingOf(rule));
      continue;
    }
    try {
      const saved: unknown = typeof value === "string" ? JSON.parse(value) : null;
      if (isRecord(saved)) for (const [id, arming] of Object.entries(saved)) note(id, arming);
    } catch {
      // A ledger that does not read says nothing: rules are then kept rather than taken for deleted.
    }
  }
  return ledger;
}

/** The ledger of `current` as saved, with what the copies it was merged from knew. Null when none knew a rule. */
export function writeRuleLedger(current: Record<string, unknown> | undefined, known: ReadonlyArray<Record<string, unknown> | undefined>): string | null {
  const ledger = new Map<string, number>();
  for (const copy of [current, ...known]) {
    for (const [id, arming] of ruleLedgerOf(copy)) ledger.set(id, Math.max(arming, ledger.get(id) ?? 0));
  }
  if (ledger.size === 0) return null;
  const { [RULE_LEDGER_KEY]: _saved, ...lists } = current ?? {};
  const present = ruleLedgerOf(lists);
  const deleted = [...ledger].filter(([id]) => !present.has(id))
    .sort(([a, armedA], [b, armedB]) => armedB - armedA || (a < b ? -1 : 1)).slice(0, MAX_DELETED_RULES);
  const kept = [...[...present.keys()].map((id): [string, number] => [id, ledger.get(id)!]), ...deleted];
  return JSON.stringify(Object.fromEntries(kept.sort(([a], [b]) => (a < b ? -1 : 1))));
}

/**
 * A rule list without its check state, for telling an edit from a check. Whether a rule has a reading at all
 * stays: a crossing is judged from the first one after a rule is armed, so that one is worth sending at once.
 */
export function ruleListEdits(value: unknown): unknown {
  const rules = readRuleList(value);
  if (!rules || typeof value !== "string") return value;
  return rules.map((rule) => ({
    ...Object.fromEntries(Object.entries(rule).filter(([key]) => !CHECK_FIELD.test(key) && !LOOKUP_FIELDS.includes(key))),
    checked: rule.lastCheckedPrice != null,
  }));
}
