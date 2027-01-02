import { readListingSuggestions } from "../ticker-search/mainland";
import { useEffect, useMemo, useState } from "react";
import type { DataProvider } from "../../../../types/data-provider";
import {
  isCompleteLocalListingName,
  resolveChineseListingIdentity,
  type ChineseListingSearch,
  type FundAlternative,
  type FundNameMatch,
  type ResolvedChineseListing,
  type ResolveChineseListingOptions,
} from "../../../../tickers/chinese-listing-identity";
import type { readListingNames } from "../../../../tickers/search/listing-names";

export type ChineseReadOnlyActionId = "FA" | "DVD" | "DISC" | "GP" | "HP";
type ChineseWriteActionId = "AW" | "AP";
type ChineseRequestActionId = ChineseReadOnlyActionId | ChineseWriteActionId;
export type ChineseWriteCommandId = "add-watchlist" | "add-portfolio";
export type ChineseWriteTargetKind = "watchlist" | "portfolio";

interface ChineseActionDef<Id extends ChineseRequestActionId = ChineseRequestActionId> {
  id: Id;
  /** The existing function or command label, translated with the current interface language. */
  labelKey: string;
  phrases: readonly string[];
  /** Present for the two bounded write actions. */
  commandId?: ChineseWriteCommandId;
  targetKind?: ChineseWriteTargetKind;
}

/** A fixed whitelist, separate from interface translations and from every function's loose keywords. */
const CHINESE_READ_ONLY_ACTIONS: readonly ChineseActionDef<ChineseReadOnlyActionId>[] = [
  { id: "GP", labelKey: "Graph Price", phrases: ["走势图", "股价图", "价格图", "图表", "GP"] },
  { id: "HP", labelKey: "Historical Prices", phrases: ["历史行情", "历史价格", "历史数据", "HP"] },
  { id: "FA", labelKey: "Financial Analysis", phrases: ["财务报表", "公司财报", "财务分析", "财报"] },
  { id: "DVD", labelKey: "Dividend Yield", phrases: ["分红记录", "股息率", "分红"] },
  { id: "DISC", labelKey: "Disclosures", phrases: ["信息披露", "公司公告", "公告"] },
];

const CHINESE_WRITE_ACTIONS: readonly (ChineseActionDef<ChineseWriteActionId> & {
  commandId: ChineseWriteCommandId;
  targetKind: ChineseWriteTargetKind;
})[] = [
  { id: "AW", labelKey: "Add to Watchlist", phrases: ["添加到自选列表", "添加自选", "加入自选"], commandId: "add-watchlist", targetKind: "watchlist" },
  { id: "AP", labelKey: "Add to Portfolio", phrases: ["添加到投资组合", "添加持仓", "加入持仓"], commandId: "add-portfolio", targetKind: "portfolio" },
];

const ALL_ACTIONS = [...CHINESE_READ_ONLY_ACTIONS, ...CHINESE_WRITE_ACTIONS] as const;

interface PhraseEntry<Id extends ChineseRequestActionId = ChineseRequestActionId> {
  phrase: string;
  action: ChineseActionDef<Id>;
}

function phraseEntries<Id extends ChineseRequestActionId>(actions: readonly ChineseActionDef<Id>[]): readonly PhraseEntry<Id>[] {
  return actions
    .flatMap((action) => action.phrases.map((phrase) => ({ phrase, action })))
    .sort((left, right) => right.phrase.length - left.phrase.length);
}

const READ_ONLY_PHRASES = phraseEntries(CHINESE_READ_ONLY_ACTIONS);
const WRITE_PHRASES = phraseEntries(CHINESE_WRITE_ACTIONS);
const ALL_PHRASES = phraseEntries(ALL_ACTIONS);
const ALL_PHRASE_SEGMENTS = new Set(ALL_PHRASES.map((entry) => entry.phrase));

/** Words that make a sentence ask about adding (怎么添加自选, 加入自选是什么意思？) rather than ask for it. */
const QUESTION_WORDS = /怎|如何|什么|哪|能不能|可不可以|能否|可否|是否|是不是|吗|[?？]/;

/** Only the whole phrase can offer completion. Longer rejected requests must
 * never fall through to a fuzzy add command that borrows the focused ticker.
 * A question adds nothing, so it keeps the results any other text gets. */
export function chineseWritePhrase(raw: string): string | null {
  const text = raw.trim();
  if (QUESTION_WORDS.test(text)) return null;
  return WRITE_PHRASES.find(({ phrase }) => text.includes(phrase))?.phrase ?? null;
}

interface ChineseRequestBase {
  query: string;
  actionLabelKey: string;
  phrase: string;
  securityText: string;
  /** "财报" keeps its calendar candidates beside the company's financial statements. */
  keepCalendars: boolean;
  /** No separator surrounded the action, so an exact full-name match or failed security wins over precedence. */
  unseparated: boolean;
  /** A second action-like edge must belong to the exact local security name. */
  embeddedAction?: boolean;
}

export interface ChineseReadOnlyRequest extends ChineseRequestBase {
  range?: "1Y";
  action: ChineseReadOnlyActionId;
}

export interface ChineseWriteRequest extends ChineseRequestBase {
  action: ChineseWriteActionId;
  commandId: ChineseWriteCommandId;
  targetKind: ChineseWriteTargetKind;
}

export type ChineseRequest = ChineseReadOnlyRequest | ChineseWriteRequest;

export function isPriceAction(action: string | undefined): action is "GP" | "HP" {
  return action === "GP" || action === "HP";
}

function isChineseReadOnlyAction(action: ChineseRequestActionId): action is ChineseReadOnlyActionId {
  return action === "FA" || action === "DVD" || action === "DISC" || isPriceAction(action);
}

export function isChineseReadOnlyRequest(request: ChineseRequest): request is ChineseReadOnlyRequest {
  return isChineseReadOnlyAction(request.action);
}

interface BoundaryCandidate<Id extends ChineseRequestActionId = ChineseRequestActionId> {
  action: ChineseActionDef<Id>;
  phrase: string;
  securityText: string;
  unseparated: boolean;
  embeddedAction?: boolean;
}

function leadingAction<Id extends ChineseRequestActionId>(
  text: string,
  phrases: readonly PhraseEntry<Id>[],
): BoundaryCandidate<Id> | null {
  for (const { action, phrase } of phrases) {
    if (!text.startsWith(phrase)) continue;
    const rest = text.slice(phrase.length);
    if (!rest.trim()) return null;
    const hadDelimiter = /^[\s,，]/.test(rest) || rest.startsWith("的");
    let security = rest.replace(/^[\s,，]+/, "");
    if (security.startsWith("的")) security = security.slice(1).replace(/^[\s,，]+/, "");
    security = security.trim();
    if (!security) return null;
    return { action, phrase, securityText: security, unseparated: !hadDelimiter };
  }
  return null;
}

function trailingAction<Id extends ChineseRequestActionId>(
  text: string,
  phrases: readonly PhraseEntry<Id>[],
): BoundaryCandidate<Id> | null {
  for (const { action, phrase } of phrases) {
    if (!text.endsWith(phrase)) continue;
    const rawPrefix = text.slice(0, text.length - phrase.length);
    if (!rawPrefix.trim()) return null;
    let prefix = rawPrefix.replace(/[\s,，]+$/, "");
    let hadDelimiter = prefix.length !== rawPrefix.length;
    if (prefix.endsWith("的")) {
      prefix = prefix.slice(0, -1).replace(/[\s,，]+$/, "");
      hadDelimiter = true;
    }
    prefix = prefix.trim();
    if (!prefix) return null;
    return { action, phrase, securityText: prefix, unseparated: !hadDelimiter };
  }
  return null;
}

function hasStandaloneAction(text: string): boolean {
  return text.split(/[\s,，]+/).some((segment) => ALL_PHRASE_SEGMENTS.has(segment));
}

function parseWithActions<Id extends ChineseRequestActionId>(
  raw: string,
  phrases: readonly PhraseEntry<Id>[],
): BoundaryCandidate<Id> | null {
  const text = raw.trim();
  if (!text) return null;
  const leading = leadingAction(text, phrases);
  const trailing = trailingAction(text, phrases);
  // In 财报 港股分红 the space identifies the action. Two equally strong boundaries are ambiguous.
  if (leading && trailing && leading.unseparated === trailing.unseparated) return null;
  const candidate = leading?.unseparated && trailing ? trailing : leading ?? trailing;
  if (!candidate || hasStandaloneAction(candidate.securityText)) return null;
  return leading && trailing ? { ...candidate, embeddedAction: true } : candidate;
}

/** A range is a separate word, never a suffix cut from a security or an instruction for a write. */
function rangedPriceRequest(raw: string): ChineseReadOnlyRequest | null {
  const parts = raw.trim().split(/[\s,，]+/);
  if (parts.length !== 3) return null;
  const words = parts.filter(part => !/^(?:1年|近一年|1Y)$/i.test(part));
  if (words.length !== 2) return null;
  const candidate = parseWithActions(words.join(" "), READ_ONLY_PHRASES);
  if (!candidate || !isPriceAction(candidate.action.id) || candidate.unseparated || candidate.embeddedAction
    || !/\p{Script=Han}/u.test(candidate.securityText)) return null;
  return {
    action: candidate.action.id, actionLabelKey: candidate.action.labelKey, phrase: candidate.phrase,
    query: raw.trim(), securityText: candidate.securityText, range: "1Y",
    unseparated: false, keepCalendars: false,
  };
}

/**
 * Parse one complete read-only Chinese request. The grammar is deliberately
 * bounded: one whitelisted action at an end of the sentence, one nonempty
 * security phrase, and no second action or trailing filter. Anything else
 * falls back to the existing search paths.
 */
export function parseChineseReadOnlyRequest(raw: string): ChineseReadOnlyRequest | null {
  const ranged = rangedPriceRequest(raw);
  if (ranged) return ranged;
  const candidate = parseWithActions(raw, READ_ONLY_PHRASES);
  if (!candidate) return null;
  if (isPriceAction(candidate.action.id)) {
    // Plain codes and English ticker shortcuts keep their normal routing.
    if (candidate.unseparated || candidate.embeddedAction || !/\p{Script=Han}/u.test(candidate.securityText)) return null;
  }
  return {
    query: raw.trim(),
    action: candidate.action.id,
    actionLabelKey: candidate.action.labelKey,
    phrase: candidate.phrase,
    securityText: candidate.securityText,
    keepCalendars: candidate.phrase === "财报",
    unseparated: candidate.unseparated,
    ...(candidate.embeddedAction ? { embeddedAction: true } : {}),
  };
}

/** Parse one bounded Chinese collection-add request without changing ordinary security search. */
export function parseChineseWriteRequest(raw: string): ChineseWriteRequest | null {
  const candidate = parseWithActions(raw, WRITE_PHRASES);
  if (!candidate) return null;
  const action = candidate.action as ChineseActionDef<ChineseWriteActionId> & {
    commandId: ChineseWriteCommandId;
    targetKind: ChineseWriteTargetKind;
  };
  return {
    query: raw.trim(),
    action: action.id,
    actionLabelKey: action.labelKey,
    phrase: candidate.phrase,
    securityText: candidate.securityText,
    keepCalendars: false,
    unseparated: candidate.unseparated,
    ...(candidate.embeddedAction ? { embeddedAction: true } : {}),
    commandId: action.commandId,
    targetKind: action.targetKind,
  };
}

/** Parse either a read-only or a bounded collection-add Chinese request. */
export function parseChineseRequest(raw: string): ChineseRequest | null {
  const candidate = parseWithActions(raw, ALL_PHRASES);
  if (!candidate) return rangedPriceRequest(raw);
  if (candidate.action.id === "AW" || candidate.action.id === "AP") return parseChineseWriteRequest(raw);
  return parseChineseReadOnlyRequest(raw);
}

type ChineseRequestError =
  | { kind: "venue"; venue: string; security: string }
  | { kind: "no-listing"; security: string }
  | { kind: "lookup" };

export type ChineseRequestResolution<Request extends ChineseRequest = ChineseRequest> =
  | {
    kind: "resolved";
    query: string;
    request: Request;
    listings: ResolvedChineseListing[];
    /** A nickname suggests even a single listing; it never authorizes Enter. */
    requiresChoice?: true;
    /** Other funds the typed name matches. */
    fundAlternatives?: readonly FundAlternative[];
    fundMatches?: ReadonlyMap<string, FundNameMatch>;
  }
  | { kind: "deferred"; query: string; request: Request }
  | {
    kind: "error";
    query: string;
    request: Request;
    error: ChineseRequestError;
    /** Suggestions for a read-only preview, never exact inputs to the collection workflow. */
    companyChoices?: readonly ResolvedChineseListing[];
    /** Funds to choose from instead. The error still says why wherever the chooser does not open. */
    fundAlternatives?: readonly FundAlternative[];
  };

export type ChineseReadOnlyResolution = ChineseRequestResolution<ChineseReadOnlyRequest>;
export type ChineseWriteResolution = ChineseRequestResolution<ChineseWriteRequest>;
export type ChineseErrorResolution = Extract<ChineseRequestResolution, { kind: "error" }>;

export interface ResolveChineseRequestOptions extends ResolveChineseListingOptions {}
export type ResolveChineseReadOnlyOptions = ResolveChineseRequestOptions;

/** Suggestions keep their directory order. Recheck the exact key rather than trusting a prefix. */
async function readCompanyChoices(text: string): Promise<ResolvedChineseListing[]> {
  const suggestions = await readListingSuggestions(text, { required: true });
  if (!suggestions?.alias) return [];
  const listings: ResolvedChineseListing[] = [];
  for (const row of suggestions.listings) {
    const verified = await resolveChineseListingIdentity(row.key);
    if (verified.kind !== "resolved") continue;
    const listing = verified.listings.find(item => item.key === row.key && item.kind === "equity"
      && item.currency === (row.exchange === "HKEX" ? row.currency : "CNY"));
    if (listing) listings.push(listing);
  }
  return listings;
}

/**
 * Resolve a parsed request. Every step is read-only; a complete listing name
 * takes precedence over splitting an action out of that name, and an
 * unseparated candidate that names no verified listing falls back to the
 * existing search rather than claiming the sentence.
 */
export async function resolveChineseRequest<Request extends ChineseRequest>(
  request: Request,
  options: ResolveChineseRequestOptions = {},
): Promise<ChineseRequestResolution<Request>> {
  try {
    if ((request.unseparated || (isChineseReadOnlyRequest(request) && request.range))
      && await isCompleteLocalListingName(request.query, options.readNames)) {
      return { kind: "deferred", query: request.query, request };
    }
    const price = isPriceAction(request.action);
    const fundMatches = isChineseReadOnlyRequest(request) ? undefined : new Map<string, FundNameMatch>();
    let fundAlternatives: readonly FundAlternative[] | undefined;
    const identity = await resolveChineseListingIdentity(request.securityText, {
      ...options,
      allowExplicitIndex: !isChineseReadOnlyRequest(request) && !request.unseparated && !request.embeddedAction,
      allowCompactCounter: isChineseReadOnlyRequest(request),
      onFundAlternatives: fundMatches || price ? (choices) => { fundAlternatives = choices; } : undefined,
      onFundNameMatch: fundMatches ? (key, match) => fundMatches.set(key, match) : undefined,
    });
    if (identity.kind === "none") {
      if (request.unseparated || request.embeddedAction) return { kind: "deferred", query: request.query, request };
      if (isChineseReadOnlyRequest(request) && (price || ["财报", "分红", "公告"].includes(request.phrase))) {
        const listings = await readCompanyChoices(request.securityText);
        if (listings.length) return { kind: "resolved", query: request.query, request, listings, requiresChoice: true };
      }
      const companyChoices = !isChineseReadOnlyRequest(request) && !fundAlternatives
        ? await readCompanyChoices(request.securityText) : [];
      return {
        kind: "error",
        ...(companyChoices.length ? { companyChoices } : {}),
        query: request.query,
        request,
        error: identity.venue
          ? { kind: "venue", venue: identity.venue, security: identity.security }
          : { kind: "no-listing", security: identity.security },
        ...(fundAlternatives ? { fundAlternatives } : {}),
      };
    }
    // A published ETF short name can also match other managers. Offer those
    // verified listings alongside the exact row without making any a default.
    if (price && fundAlternatives?.length) {
      return {
        kind: "resolved", query: request.query, request,
        listings: [...identity.listings, ...fundAlternatives.map(({ listing }) => listing)],
      };
    }
    return {
      kind: "resolved", query: request.query, request, listings: identity.listings,
      ...(fundAlternatives ? { fundAlternatives } : {}),
      ...(fundMatches?.size ? { fundMatches } : {}),
    };
  } catch {
    return { kind: "error", query: request.query, request, error: { kind: "lookup" } };
  }
}

export async function resolveChineseReadOnlyRequest(
  request: ChineseReadOnlyRequest,
  options: ResolveChineseReadOnlyOptions = {},
): Promise<ChineseReadOnlyResolution> {
  return resolveChineseRequest(request, options);
}

export async function resolveChineseWriteRequest(
  request: ChineseWriteRequest,
  options: ResolveChineseRequestOptions = {},
): Promise<ChineseWriteResolution> {
  return resolveChineseRequest(request, options);
}

export interface ChineseRequestState<Request extends ChineseRequest = ChineseRequest> {
  parsed: Request | null;
  /** True while this sentence owns the root list (pending, resolved, or a verified no-match). */
  active: boolean;
  pending: boolean;
  resolution: ChineseRequestResolution<Request> | null;
}

interface ChineseLookup {
  parsed: ChineseRequest;
  dataProvider: DataProvider;
  search?: ChineseListingSearch;
  readNames?: typeof readListingNames;
}

/**
 * Resolve one root query, dropping a late answer as soon as the input changes.
 * The settled answer belongs to one lookup activation rather than the query
 * text alone, so editing away and returning, dismissing and reopening, or
 * replacing a lookup input all require a fresh answer before rows are usable.
 */
export function useChineseRequest({
  query,
  enabled,
  language,
  dataProvider,
  search,
  readNames,
}: {
  query: string;
  enabled: boolean;
  language?: string;
  dataProvider: DataProvider;
  search?: ChineseListingSearch;
  readNames?: typeof readListingNames;
}): ChineseRequestState {
  const key = enabled ? query.trim() : "";
  const parsed = useMemo(() => {
    const request = key ? parseChineseRequest(key) : null;
    if (isPriceAction(request?.action) && language !== "zh-CN") return null;
    return request;
  }, [key, language]);
  const lookup = useMemo((): ChineseLookup | null => {
    if (!enabled || !parsed) return null;
    return { parsed, dataProvider, search, readNames };
  }, [dataProvider, enabled, parsed, readNames, search]);
  const [settled, setSettled] = useState<{ lookup: ChineseLookup; resolution: ChineseRequestResolution } | null>(null);

  useEffect(() => {
    if (!lookup) return;
    let cancelled = false;
    const current = lookup.parsed;
    void resolveChineseRequest(current, {
      dataProvider: lookup.dataProvider,
      ...(lookup.search ? { search: lookup.search } : {}),
      ...(lookup.readNames ? { readNames: lookup.readNames } : {}),
    }).then(
      (resolution) => {
        if (!cancelled) setSettled({ lookup, resolution });
      },
      () => {
        if (!cancelled) {
          setSettled({
            lookup,
            resolution: { kind: "error", query: current.query, request: current, error: { kind: "lookup" } },
          });
        }
      },
    );
    return () => {
      cancelled = true;
    };
  }, [lookup]);

  if (!parsed || !enabled) return { parsed: null, active: false, pending: false, resolution: null };
  if (!lookup || !settled || settled.lookup !== lookup) return { parsed, active: true, pending: true, resolution: null };
  if (settled.resolution.kind === "deferred") {
    return { parsed, active: false, pending: false, resolution: settled.resolution };
  }
  return { parsed, active: true, pending: false, resolution: settled.resolution };
}
