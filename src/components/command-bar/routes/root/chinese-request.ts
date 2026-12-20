import { useEffect, useMemo, useState } from "react";
import type { DataProvider } from "../../../../types/data-provider";
import {
  isCompleteLocalListingName,
  resolveChineseListingIdentity,
  type ChineseListingSearch,
  type ResolvedChineseListing,
  type ResolveChineseListingOptions,
} from "../../../../tickers/chinese-listing-identity";
import type { readListingNames } from "../../../../tickers/search/listing-names";

export type ChineseReadOnlyActionId = "FA" | "DVD" | "DISC";

interface ChineseReadOnlyActionDef {
  id: ChineseReadOnlyActionId;
  /** The existing function label, translated with the current interface language. */
  labelKey: string;
  phrases: readonly string[];
}

/** A fixed whitelist, separate from interface translations and from every function's loose keywords. */
const CHINESE_READ_ONLY_ACTIONS: readonly ChineseReadOnlyActionDef[] = [
  { id: "FA", labelKey: "Financial Analysis", phrases: ["财务报表", "公司财报", "财务分析", "财报"] },
  { id: "DVD", labelKey: "Dividend Yield", phrases: ["分红记录", "股息率", "分红"] },
  { id: "DISC", labelKey: "Disclosures", phrases: ["信息披露", "公司公告", "公告"] },
];

interface PhraseEntry {
  phrase: string;
  action: ChineseReadOnlyActionDef;
}

const ACTION_PHRASES: readonly PhraseEntry[] = CHINESE_READ_ONLY_ACTIONS
  .flatMap((action) => action.phrases.map((phrase) => ({ phrase, action })))
  .sort((left, right) => right.phrase.length - left.phrase.length);

const ACTION_BY_PHRASE = new Map(ACTION_PHRASES.map((entry) => [entry.phrase, entry]));

export interface ChineseReadOnlyRequest {
  query: string;
  action: ChineseReadOnlyActionId;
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

interface BoundaryCandidate {
  action: ChineseReadOnlyActionDef;
  phrase: string;
  securityText: string;
  unseparated: boolean;
}

function leadingAction(text: string): BoundaryCandidate | null {
  for (const { action, phrase } of ACTION_PHRASES) {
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

function trailingAction(text: string): BoundaryCandidate | null {
  for (const { action, phrase } of ACTION_PHRASES) {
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
  return text.split(/[\s,，]+/).some((segment) => ACTION_BY_PHRASE.has(segment));
}

/**
 * Parse one complete read-only Chinese request. The grammar is deliberately
 * bounded: one whitelisted action at an end of the sentence, one nonempty
 * security phrase, and no second action or trailing filter. Anything else
 * falls back to the existing search paths.
 */
export function parseChineseReadOnlyRequest(raw: string): ChineseReadOnlyRequest | null {
  const text = raw.trim();
  if (!text) return null;
  const leading = leadingAction(text);
  const trailing = trailingAction(text);
  // In 财报 港股分红 the space identifies the action. Two equally strong boundaries are ambiguous.
  if (leading && trailing && leading.unseparated === trailing.unseparated) return null;
  const candidate = leading?.unseparated && trailing ? trailing : leading ?? trailing;
  if (!candidate || hasStandaloneAction(candidate.securityText)) return null;
  return {
    query: text,
    action: candidate.action.id,
    actionLabelKey: candidate.action.labelKey,
    phrase: candidate.phrase,
    securityText: candidate.securityText,
    keepCalendars: candidate.phrase === "财报",
    unseparated: candidate.unseparated,
    ...(leading && trailing ? { embeddedAction: true } : {}),
  };
}

type ChineseRequestError =
  | { kind: "venue"; venue: string; security: string }
  | { kind: "no-listing"; security: string }
  | { kind: "lookup" };

export type ChineseReadOnlyResolution =
  | { kind: "resolved"; query: string; request: ChineseReadOnlyRequest; listings: ResolvedChineseListing[] }
  | { kind: "deferred"; query: string; request: ChineseReadOnlyRequest }
  | { kind: "error"; query: string; request: ChineseReadOnlyRequest; error: ChineseRequestError };

export interface ResolveChineseReadOnlyOptions extends ResolveChineseListingOptions {}

/**
 * Resolve a parsed request. Every step is read-only; a complete listing name
 * takes precedence over splitting an action out of that name, and an
 * unseparated candidate that names no verified listing falls back to the
 * existing search rather than claiming the sentence.
 */
export async function resolveChineseReadOnlyRequest(
  request: ChineseReadOnlyRequest,
  options: ResolveChineseReadOnlyOptions = {},
): Promise<ChineseReadOnlyResolution> {
  try {
    if (request.unseparated && await isCompleteLocalListingName(request.query, options.readNames)) {
      return { kind: "deferred", query: request.query, request };
    }
    const identity = await resolveChineseListingIdentity(request.securityText, options);
    if (identity.kind === "none") {
      if (request.unseparated || request.embeddedAction) return { kind: "deferred", query: request.query, request };
      return {
        kind: "error",
        query: request.query,
        request,
        error: identity.venue
          ? { kind: "venue", venue: identity.venue, security: identity.security }
          : { kind: "no-listing", security: identity.security },
      };
    }
    return { kind: "resolved", query: request.query, request, listings: identity.listings };
  } catch {
    return { kind: "error", query: request.query, request, error: { kind: "lookup" } };
  }
}

export interface ChineseReadOnlyRequestState {
  parsed: ChineseReadOnlyRequest | null;
  /** True while this sentence owns the root list (pending, resolved, or a verified no-match). */
  active: boolean;
  pending: boolean;
  resolution: ChineseReadOnlyResolution | null;
}

interface ChineseReadOnlyLookup {
  parsed: ChineseReadOnlyRequest;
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
export function useChineseReadOnlyRequest({
  query,
  enabled,
  dataProvider,
  search,
  readNames,
}: {
  query: string;
  enabled: boolean;
  dataProvider: DataProvider;
  search?: ChineseListingSearch;
  readNames?: typeof readListingNames;
}): ChineseReadOnlyRequestState {
  const key = enabled ? query.trim() : "";
  const parsed = useMemo(() => (key ? parseChineseReadOnlyRequest(key) : null), [key]);
  const lookup = useMemo((): ChineseReadOnlyLookup | null => {
    if (!enabled || !parsed) return null;
    return { parsed, dataProvider, search, readNames };
  }, [dataProvider, enabled, parsed, readNames, search]);
  const [settled, setSettled] = useState<{ lookup: ChineseReadOnlyLookup; resolution: ChineseReadOnlyResolution } | null>(null);

  useEffect(() => {
    if (!lookup) return;
    let cancelled = false;
    const current = lookup.parsed;
    void resolveChineseReadOnlyRequest(current, {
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
