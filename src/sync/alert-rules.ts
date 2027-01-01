import {
  alertCurrencyUnit, alertListingCurrency, alertVenue, alertVenueConstraint, conflictingAlertExchange, conflictingAlertReading,
  fixedAlertCurrencyConflict, missingAlertCounter, sameAlertListing, sharedAlertExchange,
} from "../market-data/quotes/alert-listing";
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

function pinnedListing(rule: SavedRule): Listing {
  return { symbol: text(rule.symbol) ?? "", exchange: text(rule.exchange), listingCurrency: text(rule.listingCurrency) };
}

function savedListing(rule: SavedRule): Listing {
  return {
    ...pinnedListing(rule),
    lastQuoteExchange: text(rule.lastQuoteExchange),
    lastQuoteCurrency: text(rule.lastQuoteCurrency),
  };
}

/** A single venue can quote the same ticker in multiple units. */
function matchesListing(listing: Listing, source: Listing): boolean {
  if (!sameAlertListing(listing, source)) return false;
  const unit = alertCurrencyUnit(listing.listingCurrency);
  const pinned = alertCurrencyUnit(source.listingCurrency);
  if (unit && pinned && pinned !== unit) return false;
  // A donor cannot change a threshold's unit to one its venue cannot trade.
  if (pinned && !unit && conflictingAlertReading(source)) return false;
  if (unit && !alertVenue(listing)) {
    // A chart may know only its unit. A quote in another unit cannot supply its venue.
    const market = alertVenue(source);
    if (fixedAlertCurrencyConflict(listing.symbol, market, unit)) return false;
    const quoted = alertCurrencyUnit(source.lastQuoteCurrency);
    if (market && quoted && quoted !== unit) return false;
  }
  return !conflictingAlertExchange(source);
}

/** Check the full copy before omitting quote fields, since the quote may
 * be the only evidence that a currency pin belongs to another listing. */
function matchingPins(base: Listing, source: Listing): Listing | undefined {
  if (!matchesListing(base, source)) return undefined;
  const { symbol, exchange, listingCurrency } = source;
  return { symbol, exchange, listingCurrency };
}

/** A legacy quote can identify a venue only if it allows the explicit unit. */
function legacyVenueConflicts(source: Listing, unit?: string): boolean {
  const { symbol, exchange } = source;
  if (!unit || !source.lastQuoteExchange || alertVenue({ symbol, exchange })) return false;
  return conflictingAlertReading({ symbol, listingCurrency: unit }, source.lastQuoteExchange, source.lastQuoteCurrency);
}

/** The first matching venue identifies the listing. Choose its unit separately
 * so an explicit pin always takes precedence over a last quote. */
function knownListing(listing: Listing, ...copies: (Listing | undefined)[]): Listing {
  if (!listing.symbol) return listing;
  // An incompatible pin on the arming itself must survive so it stays blocked.
  if (listing.listingCurrency && conflictingAlertReading(listing)) return listing;
  const selected: Listing = { symbol: listing.symbol, exchange: sharedAlertExchange(listing) };
  const sources = [listing, ...copies];
  const candidates: Listing[] = [];
  for (const source of sources) {
    if (!source) continue;
    const market = alertVenue(selected);
    if (market && !source.listingCurrency && !source.lastQuoteCurrency) continue;
    // Only a pin for this listing can invalidate its saved quote venue.
    const pin = source.lastQuoteExchange
      ? sources.find(copy => copy?.listingCurrency && matchesListing(source, copy))?.listingCurrency : undefined;
    const candidate = legacyVenueConflicts(source, pin)
      ? { symbol: source.symbol, listingCurrency: source.listingCurrency } : source;
    if (!matchesListing(selected, candidate)) continue;
    if (!market) selected.exchange = alertVenue(candidate) || selected.exchange || sharedAlertExchange(candidate);
    selected.listingCurrency ||= candidate.listingCurrency;
    candidates.push(candidate);
  }
  const market = alertVenue(selected);
  const target = { symbol: listing.symbol, exchange: market || selected.exchange };
  let legacy: string | undefined;
  for (const candidate of candidates) {
    if (!candidate.listingCurrency && !candidate.lastQuoteCurrency) continue;
    const currency = alertListingCurrency(candidate, market);
    if (currency && currency === candidate.listingCurrency) return { ...target, listingCurrency: currency };
    legacy ||= currency;
  }
  return { ...target, lastQuoteCurrency: legacy };
}

function hasSavedReading(rule: SavedRule): boolean {
  return rule.lastCheckedPrice != null || rule.lastDisplayPrice != null || rule.status === "triggered"
    || rule.triggeredAt != null || rule.moveSession != null || rule.moveDay != null;
}

function unverifiedCrossing(rule: SavedRule, listing: Listing): boolean {
  if (rule.move || rule.condition !== "crosses" || rule.lastCheckedPrice == null) return false;
  const market = alertVenue(listing);
  return !!market && missingAlertCounter(listing.symbol, market, listing.lastQuoteCurrency);
}

/** Check the source copy before assigning it another copy's venue. */
function readingConflicts(rule: SavedRule, listing: Listing): boolean {
  if (!listing.symbol || rule.metric) return false;
  const source = savedListing(rule);
  if (unverifiedCrossing(rule, source)) return true;
  const hasReading = source.lastQuoteCurrency || hasSavedReading(rule);
  if (hasReading && !matchesListing(listing, source)) return true;
  if (hasReading && alertVenueConstraint(listing) && !alertVenue(source)) return true;
  if (legacyVenueConflicts(source, listing.listingCurrency)) return true;
  return conflictingAlertReading(listing, source.lastQuoteExchange, source.lastQuoteCurrency);
}

/** An older client may have triggered on the very reading we must discard.
 * Keep the user's rule (including its arming) and enough identity for a fresh check. */
export function verifiedAlertReading<T extends { id: string }>(rule: T): T {
  const saved: SavedRule = rule;
  if (saved.metric || !saved.symbol) return rule;
  const listing = savedListing(saved);
  if (conflictingAlertExchange(listing)) return withoutReading(rule, alertVenue(listing));
  // Older triggers can lack quote metadata. The rule's own pins can still conflict.
  if (!saved.lastQuoteExchange && !saved.lastQuoteCurrency && !hasSavedReading(saved)) return rule;
  // A currency alone cannot identify the board that supplied a price or trigger.
  if (!alertVenue(listing) && alertVenueConstraint(listing)) return withoutReading(rule, "");
  if (!unverifiedCrossing(saved, listing)
    && !conflictingAlertReading(listing, listing.lastQuoteExchange, listing.lastQuoteCurrency)) return rule;
  return withoutReading(rule, listing.exchange || alertVenue(listing));
}

function withoutReading<T extends { id: string }>(rule: T, exchange: string): T {
  const result = { ...rule };
  const clean: SavedRule = result;
  if (exchange) clean.exchange = exchange;
  for (const key of Object.keys(clean)) if (CHECK_FIELD.test(key)) delete clean[key];
  if (clean.status === "triggered") clean.status = "active";
  delete clean.triggeredAt;
  delete clean.moveSession;
  delete clean.moveDay;
  return result;
}

/** Restore explicit pins even when the current reading happens to agree. A
 * legacy unit needs a pin only when the reading that carried it is lost. */
function preserveListing(merged: SavedRule, listing: Listing, discard: boolean): SavedRule {
  const source = savedListing(merged);
  let market = alertVenue(listing);
  const constraint = sharedAlertExchange(listing);
  if (!market && constraint && !discard && matchesListing(listing, source)) market = alertVenue(source);
  if (!market && !constraint) {
    // A rejected venue can still be present in the surviving copy's fields.
    if (!merged.metric && listing.listingCurrency && !matchesListing(listing, source)) {
      merged.symbol = listing.symbol;
      delete merged.exchange;
    } else if (!legacyVenueConflicts(source, listing.listingCurrency)) {
      market = alertVenue(discard ? pinnedListing(merged) : source);
    }
  }
  const result = discard ? withoutReading(merged, market) : merged;
  if (constraint) result.exchange = market || constraint;
  else if (market && !alertVenue(savedListing(result))) result.exchange = market;
  const currency = alertListingCurrency(listing, market);
  if (currency && (listing.listingCurrency || !alertListingCurrency(savedListing(result)))) result.listingCurrency = currency;
  return result;
}

/** Only one copy supplies the surviving arming. Recover its listing without
 * bringing back a previous check or trigger. A new arming can change venues. */
function recoverListing(armed: SavedRule, base: SavedRule | undefined, old?: SavedRule): SavedRule {
  const key = pinnedListing(armed);
  if (!key.symbol || armed.metric) return armed;
  const currentBase = base && armingOf(base) === armingOf(armed) ? savedListing(base) : undefined;
  const earlierBase = base && !currentBase && (!old || armingOf(base) === armingOf(old)) ? savedListing(base) : undefined;
  const previous = old && savedListing(old);
  const listing = currentBase?.symbol
    ? knownListing(currentBase, matchingPins(currentBase, savedListing(armed)), previous)
    : knownListing(key, earlierBase, previous);
  const merged = { ...armed };
  if (alertVenueConstraint(listing)) merged.symbol = listing.symbol;
  if (listing.exchange) {
    const inheritVenue = !alertVenue(key) && (!currentBase || currentBase.exchange);
    if (inheritVenue || !matchesListing(listing, key)) merged.exchange = listing.exchange;
  }
  if (!listing.listingCurrency) delete merged.listingCurrency;
  return preserveListing(merged, listing, readingConflicts(armed, listing));
}

/**
 * One rule both copies hold. The later arming is the user's latest word and wins whole. Within one arming the
 * user's own fields merge one by one, a rule that went off on either side has gone off, and the newer check stays.
 */
function mergeRule(mine: SavedRule, theirs: SavedRule, base: SavedRule | undefined, hasSynced: boolean): SavedRule {
  const arming = armingOf(mine);
  if (arming !== armingOf(theirs)) {
    const [armed, old] = arming > armingOf(theirs) ? [mine, theirs] : [theirs, mine];
    return recoverListing(armed, hasSynced ? base : undefined, old);
  }
  const prior = base && armingOf(base) === arming ? base : undefined;
  // The pull-start copy identifies in-flight edits. Only a previous sync
  // can establish a common base for both copies.
  const shared = hasSynced ? prior : undefined;
  const remote = savedListing(theirs), local = savedListing(mine);
  // Without a base for this arming, a unit pinned by both copies belongs
  // to the threshold itself. Only a unilateral pin needs donor validation.
  const agreed = !shared && local.listingCurrency && remote.listingCurrency
    && alertCurrencyUnit(local.listingCurrency) === alertCurrencyUnit(remote.listingCurrency)
    && alertVenue(local) && alertVenue(remote) && sameAlertListing(local, remote)
    && !conflictingAlertExchange(local) && !conflictingAlertExchange(remote);
  const synced: Listing = shared ? savedListing(shared) : agreed ? pinnedListing(mine) : { symbol: local.symbol };
  // On first pull the local threshold owns its declared board and valid
  // counter unit. A quote alone cannot establish the board for this pin.
  if (!hasSynced && !agreed && !mine.metric && !conflictingAlertExchange(local)) {
    synced.exchange = local.exchange;
    const pins = pinnedListing(mine);
    if (alertCurrencyUnit(pins.listingCurrency) && alertVenue(pins) && !conflictingAlertReading(pins)) {
      synced.listingCurrency = pins.listingCurrency;
    }
  }
  // A chart may have supplied the first unit since sync. Check it before
  // either copy can contribute a venue without its accompanying quote.
  if (!synced.listingCurrency && !alertVenue(synced)) {
    const chart = [remote, local].find(copy =>
      copy.listingCurrency && !alertVenue(copy) && sameAlertListing(synced, copy));
    if (chart) {
      const other = chart === local ? remote : local;
      const market = alertVenue(other);
      // Without a shared base, a unilateral chart unit cannot displace a
      // verified venue that cannot trade in that unit.
      if (!shared && market && !other.listingCurrency && !conflictingAlertExchange(other)
        && sameAlertListing(chart, other) && conflictingAlertReading(chart, market)) {
        synced.exchange = market;
      } else synced.listingCurrency = chart.listingCurrency;
    }
  }
  const listing = knownListing(synced, matchingPins(synced, remote), matchingPins(synced, local), remote, local);
  const constrained = alertVenueConstraint(listing) || listing.listingCurrency;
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
      case "symbol":
        if (constrained && !mine.metric) return listing.symbol;
        break;
      case "exchange": {
        if (mine.metric || !constrained) return shared?.[key] || other || ours;
        if (sharedAlertExchange(synced)) return listing.exchange;
        return [shared, theirs, mine].find(copy => copy?.exchange && matchesListing(listing, savedListing(copy)))?.exchange;
      }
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
  return preserveListing(merged, listing, badHere && badThere);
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

  const survivor = (rule: SavedRule) => {
    const before = synced ? priorById.get(rule.id) : undefined;
    return before ? recoverListing(rule, before) : rule;
  };
  const merged: SavedRule[] = [];
  for (const rule of other) {
    const own = oursById.get(rule.id);
    if (own) merged.push(mergeRule(own, rule, priorById.get(rule.id), synced));
    else if (!deletedHere(rule)) merged.push(survivor(rule));
  }
  for (const rule of ours) if (!otherById.has(rule.id) && !deletedThere(rule)) merged.push(survivor(rule));
  // Validate all surviving rules, even a new arming or a rule only one side holds.
  const verified = merged.map(verifiedAlertReading);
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
