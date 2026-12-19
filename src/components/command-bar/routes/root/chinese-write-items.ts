import { collectionDisplayName } from "../../../../i18n/workspace-names";
import { getLanguage, t } from "../../../../i18n";
import { isManualPortfolio } from "../../../../portfolio/mutations";
import type { AppState } from "../../../../state/app/context";
import type { QuickAddListing } from "../../../../tickers/collection-listings";
import type { ResolvedChineseListing } from "../../../../tickers/chinese-listing-identity";
import type { TickerRecord } from "../../../../types/ticker";
import type { ResultItem } from "../../list/model";
import { resolvePreferredCollectionTarget } from "../../workflow/ops";
import type {
  ChineseWriteCommandId,
  ChineseWriteRequest,
  ChineseWriteTargetKind,
} from "./chinese-request";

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
 * The target the existing collection command will prefer or ask the user to
 * choose, said on the request row before any verification or write begins.
 */
export function chineseWriteTargetPreview(
  state: AppState,
  activeCollectionId: string | null,
  kind: ChineseWriteTargetKind,
): string {
  const targets = kind === "watchlist"
    ? state.config.watchlists
    : state.config.portfolios.filter(isManualPortfolio);
  if (targets.length === 0) {
    return t(kind === "watchlist" ? "No watchlists are available." : "No portfolios found.");
  }
  const preferredId = resolvePreferredCollectionTarget(state, kind, activeCollectionId, "add", null);
  const target = preferredId
    ? targets.find((entry) => entry.id === preferredId)
    : targets.length === 1 ? targets[0] : undefined;
  return target
    ? collectionDisplayName(target, state.config)
    : t(kind === "watchlist" ? "Choose a watchlist" : "Choose a portfolio");
}

export interface BuildChineseWriteItemsOptions {
  request: ChineseWriteRequest;
  listings: readonly ResolvedChineseListing[];
  targetPreview: string;
  executeCollectionCommand: (
    commandId: ChineseWriteCommandId,
    rawInput?: string,
    explicitTargetId?: string | null,
    selectedTicker?: TickerRecord,
    directMembership?: boolean,
    listingKey?: string,
    resolvedListing?: QuickAddListing,
  ) => void | Promise<void>;
  isCurrent: () => boolean;
}

function listingName(listing: ResolvedChineseListing): string {
  return getLanguage() === "zh-CN" && listing.simplifiedName ? listing.simplifiedName : listing.name;
}

/**
 * Build one selectable row per verified listing for AW or AP. A unique listing
 * may rest on the default highlight; several listings require an explicit
 * arrow or mouse choice before Enter can run the existing collection flow.
 */
export function buildChineseWriteActionItems({
  request,
  listings,
  targetPreview,
  executeCollectionCommand,
  isCurrent,
}: BuildChineseWriteItemsOptions): ResultItem[] {
  const actionLabel = t(request.actionLabelKey);
  const ambiguous = listings.length !== 1;
  return listings.map((listing): ResultItem => {
    const name = listingName(listing);
    const choice = chineseListingChoice(listing);
    return {
      id: `cn-write:${request.action}:${listing.key}`,
      label: `${actionLabel} · ${name}`,
      name: listing.key,
      lines: [{ segments: [{ text: `${actionLabel} → ${targetPreview}`, emphasis: "muted" }] }],
      detail: `${actionLabel} · ${name} · ${listing.key} · ${listing.currency} · ${targetPreview}`,
      category: "Portfolio",
      kind: "action",
      badge: request.action,
      right: listing.currency,
      translate: false,
      shortcutQuery: undefined,
      defaultSelectable: !ambiguous,
      searchText: `${request.query} ${request.phrase} ${actionLabel} ${name} ${listing.key} ${listing.currency} ${targetPreview}`,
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
