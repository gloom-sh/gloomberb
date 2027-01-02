import { listingPreview } from "./chinese-listing-display";
import { collectionDisplayName } from "../../../../i18n/workspace-names";
import { getLanguage, t, tf } from "../../../../i18n";
import { isManualPortfolio } from "../../../../portfolio/mutations";
import type { AppState } from "../../../../state/app/context";
import { matchesListingChoice, type QuickAddListing } from "../../../../tickers/collection-listings";
import type { FundNameMatch, ResolvedChineseListing } from "../../../../tickers/chinese-listing-identity";
import { equityListingKey } from "../../../../tickers/search/mainland-names";
import type { TickerRecord } from "../../../../types/ticker";
import type { ResultItem } from "../../list/model";
import { resolvePreferredCollectionTarget } from "../../workflow/ops";
import { listingIdentity, tickerListingKey } from "../../../../tickers/listing-identity";
import type {
  ChineseWriteCommandId,
  ChineseWriteRequest,
  ChineseWriteTargetKind,
} from "./chinese-request";

/** Prefer literal names over a prompt, and never turn a missing argument into a command. */
export function chineseWriteFallbackRows(
  query: string,
  phrase: string,
  rows: ResultItem[],
  focused: TickerRecord | null | undefined,
  fill: (text: string) => void,
): ResultItem[] {
  const safeRows = rows.filter((row) => row.id !== "add-watchlist" && row.id !== "add-portfolio");
  if (query.trim() !== phrase) return safeRows;
  const exact = safeRows.filter((row) => !row.searchChoice
    && (row.label.trim() === phrase || row.name?.trim() === phrase || row.searchAliases?.includes(phrase)));
  if (exact.length) return exact;

  const example = tf('For example, "{example}"', { example: `${phrase} 贵州茅台` });
  const items: ResultItem[] = [{
    id: `cn-prompt:${phrase}`,
    label: t("Enter a security name or code"),
    lines: [{ segments: [{ text: example, emphasis: "muted" }] }],
    detail: example,
    category: "Portfolio",
    kind: "action",
    translate: false,
    shortcutQuery: phrase,
    action: () => fill(phrase + " "),
  }];
  // Only offer an unambiguous listing the Chinese request resolver can read.
  const identity = focused && listingIdentity(focused);
  const match = /^(\d{6}:(?:SSE|SZSE)|\d{4,5}:HKEX):(CNY|HKD)$/.exec(identity ?? "");
  if (match) {
    const [, key, currency] = match;
    const completion = `${phrase} ${key}`;
    items.push({
      id: `cn-fill:${completion}`,
      label: tf("Fill in the current security {listing}", { listing: key! }),
      detail: completion,
      right: currency,
      category: "Portfolio",
      kind: "action",
      translate: false,
      defaultSelectable: false,
      shortcutQuery: completion,
      action: () => fill(completion),
    });
  }
  return items;
}

/** The AI's answers to a request to add, without those that name no security and so would add the focused ticker. */
export function namedAddCandidates<T extends { input: string }>(candidates: readonly T[]): T[] {
  return candidates.filter(({ input }) => !/^A[WP]$/i.test(input.trim()));
}

export function chineseListingChoice(listing: ResolvedChineseListing): QuickAddListing {
  return {
    key: listing.key,
    name: listing.name,
    verify: {
      currency: listing.currency,
      type: listing.type,
      ...(listing.companyId ? { companyId: listing.companyId } : {}),
    },
  };
}

/**
 * The watchlists of saved rows that represent this listing in the same
 * currency. The collection command filters add targets with these memberships
 * after quote verification, so the preview must use the same set.
 */
function savedWatchlistMemberships(
  state: AppState,
  listing: ResolvedChineseListing,
  preview?: QuickAddListing,
): ReadonlySet<string> | null {
  const key = equityListingKey(listing.code, listing.exchange);
  const currency = listing.currency.trim().toUpperCase();
  const matches = [...state.tickers.values()].filter((ticker) => {
    const { metadata } = ticker;
    if (preview) return matchesListingChoice(ticker, preview, { preview: true });
    const savedCurrency = metadata.currency?.trim().toUpperCase();
    return tickerListingKey(ticker) === key
      && (!savedCurrency || savedCurrency === currency);
  });
  if (matches.length === 0) return null;
  return new Set(matches.flatMap(({ metadata }) => (
    Array.isArray(metadata.watchlists) ? metadata.watchlists : []
  )));
}

/**
 * The target the existing collection command will prefer or ask the user to
 * choose, said on the request row before any verification or write begins.
 */
export function chineseWriteTargetPreview(
  state: AppState,
  activeCollectionId: string | null,
  kind: ChineseWriteTargetKind,
  listing?: ResolvedChineseListing,
  options?: { preview: true },
): string {
  const targets = kind === "watchlist"
    ? state.config.watchlists
    : state.config.portfolios.filter(isManualPortfolio);
  if (targets.length === 0) {
    return t(kind === "watchlist" ? "No watchlists are available." : "No portfolios found.");
  }
  const memberships = kind === "watchlist" && listing
    ? savedWatchlistMemberships(state, listing, options?.preview ? chineseListingChoice(listing) : undefined)
    : null;
  // A nickname preview suggests an eligible list. A formal command keeps its captured target.
  const preferredId = resolvePreferredCollectionTarget(state, kind, activeCollectionId, "add", null);
  if (preferredId && !(options?.preview && memberships?.has(preferredId))) {
    const preferred = targets.find((entry) => entry.id === preferredId);
    if (preferred) return collectionDisplayName(preferred, state.config);
  }
  if (kind === "portfolio") {
    const target = targets.length === 1 ? targets[0] : undefined;
    return target
      ? collectionDisplayName(target, state.config)
      : t("Choose a portfolio");
  }
  if (memberships) {
    const eligible = targets.filter((target) => !memberships.has(target.id));
    if (eligible.length === 1) return collectionDisplayName(eligible[0]!, state.config);
    if (eligible.length > 1) return t("Choose a watchlist");
    return t("Already on watchlist");
  }
  const sole = targets.length === 1 ? targets[0] : undefined;
  return sole
    ? collectionDisplayName(sole, state.config)
    : t("Choose a watchlist");
}

export interface BuildChineseWriteItemsOptions {
  request: ChineseWriteRequest;
  fundMatches?: ReadonlyMap<string, FundNameMatch>;
  /** The manager of a fund picked from the other matches: the row then stands alone as the choice made. */
  manualManager?: string;
  listings: readonly ResolvedChineseListing[];
  targetPreview: (listing: ResolvedChineseListing) => string;
  executeCollectionCommand: (
    commandId: ChineseWriteCommandId,
    rawInput?: string,
    explicitTargetId?: string | null,
    selectedTicker?: TickerRecord,
    directMembership?: boolean,
    listingKey?: string,
    resolvedListing?: QuickAddListing,
  ) => void | Promise<void>;
  savedSymbol?: string;
  isCurrent: () => boolean;
}

function fundPreview(match: FundNameMatch): string {
  const label = match.source === "current" ? t("Current name match")
    : match.source === "short" ? tf("Official short name {name}", { name: match.name })
    : tf("Former name {name}", { name: match.name });
  return match.manager ? `${label} · ${match.manager}` : label;
}

/**
 * Build one selectable row per verified listing for AW or AP. A unique listing
 * may rest on the default highlight; several listings require an explicit
 * arrow or mouse choice before Enter can run the existing collection flow.
 */
export function buildChineseWriteActionItems({
  request,
  fundMatches,
  manualManager,
  savedSymbol,
  listings,
  targetPreview,
  executeCollectionCommand,
  isCurrent,
}: BuildChineseWriteItemsOptions): ResultItem[] {
  const actionLabel = t(request.actionLabelKey);
  const ambiguous = listings.length !== 1;
  const display = listingPreview(listings);
  return listings.map((listing): ResultItem => {
    const { name, keyLabel } = display(listing);
    const choice = chineseListingChoice(listing);
    if (savedSymbol) choice.savedSymbol = savedSymbol;
    const target = targetPreview(listing);
    // The listing key stays on the second line so narrow terminals keep it when
    // the optional name column beside the action label no longer fits.
    const lines: NonNullable<ResultItem["lines"]> = [
      { segments: [{ text: `${keyLabel} → ${target}`, emphasis: "muted" }] },
    ];
    const match = getLanguage() === "zh-CN" ? fundMatches?.get(listing.key) : undefined;
    const reason = manualManager ? `${t("Manually selected")} · ${manualManager}` : match && fundPreview(match);
    if (reason) lines.push({ segments: [{ text: reason, emphasis: "muted" }] });
    return {
      id: manualManager ? `cn-fund:preview:${listing.key}` : `cn-write:${request.action}:${listing.key}`,
      label: manualManager ? name : `${actionLabel} · ${name}`,
      name: manualManager ? undefined : listing.key,
      lines,
      detail: `${actionLabel} · ${name} · ${listing.key} · ${listing.currency} · ${target}`,
      category: manualManager ? tf("{action} · ↓ then Enter or click", { action: actionLabel }) : "Portfolio",
      kind: "action",
      ...(manualManager ? { freshPress: true } : {}),
      badge: request.action,
      right: listing.currency,
      translate: false,
      shortcutQuery: undefined,
      // A picked fund opens without a selection, so an Enter still arriving from the list does nothing.
      defaultSelectable: !ambiguous && !manualManager,
      searchText: `${request.query} ${request.phrase} ${actionLabel} ${name} ${listing.key} ${listing.currency} ${target}`,
      action: () => {
        if (!isCurrent()) return;
        return executeCollectionCommand(
          request.commandId,
          request.securityText,
          undefined,
          undefined,
          false,
          undefined,
          choice,
        );
      },
    };
  });
}
