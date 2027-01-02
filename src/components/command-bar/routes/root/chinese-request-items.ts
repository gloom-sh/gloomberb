import { selectedTarget } from "../ticker-search/target";
import { listingPreview } from "./chinese-listing-display";
import { getLanguage, t, tf } from "../../../../i18n";
import type { TickerInstrumentKind } from "../../../../types/instrument";
import type { PaneTemplateDef } from "../../../../types/plugin";
import type { ResolvedChineseListing } from "../../../../tickers/chinese-listing-identity";
import type { CommandBarActionRuntime } from "../../action-runtime";
import type { ResultItem } from "../../list/model";
import {
  isPriceAction,
  type ChineseErrorResolution,
  type ChineseReadOnlyRequest,
  type ChineseRequestResolution,
} from "./chinese-request";

export interface ChineseReadOnlyActionTemplate {
  template: PaneTemplateDef;
  instruments?: readonly TickerInstrumentKind[];
}

export interface BuildChineseReadOnlyItemsOptions {
  request: ChineseReadOnlyRequest;
  listings: readonly ResolvedChineseListing[];
  requiresChoice?: boolean;
  saved?: boolean;
  actionTemplate: ChineseReadOnlyActionTemplate | null;
  createPaneTemplateItem: CommandBarActionRuntime["createPaneTemplateItem"];
  calendarItems?: readonly ResultItem[];
  /** The note for a saved row that disagrees with the one counter named. The action stays listed and cannot run. */
  conflict?: ResultItem | null;
  isCurrent: () => boolean;
}

function unavailableItem(request: ChineseReadOnlyRequest): ResultItem {
  const action = t(request.actionLabelKey);
  return {
    id: `cn-readonly-unavailable:${request.action}:${request.query}`,
    label: tf("{thing} unavailable.", { thing: action }),
    detail: request.query,
    category: "Panes",
    kind: "info",
    translate: false,
    defaultSelectable: false,
    disabled: true,
    action: () => {},
  };
}

function supportsListing(
  listing: ResolvedChineseListing,
  instruments: readonly TickerInstrumentKind[] | undefined,
): boolean {
  if (!instruments?.length) return true;
  return instruments.includes(listing.kind as TickerInstrumentKind);
}

/**
 * Build directly selectable action rows. With more than one verified listing,
 * no row is the resting default so plain Enter cannot pick the first counter;
 * arrow keys and a mouse click explicitly choose one.
 */
export function buildChineseReadOnlyActionItems({
  request,
  listings,
  requiresChoice,
  saved,
  actionTemplate,
  createPaneTemplateItem,
  calendarItems = [],
  conflict = null,
  isCurrent,
}: BuildChineseReadOnlyItemsOptions): ResultItem[] {
  if (!actionTemplate) return [unavailableItem(request)];
  const actionLabel = [t(request.actionLabelKey), request.range].filter(Boolean).join(" · ");
  const windowOptions = request.range && {
    forceNewPane: true,
    ...(request.action === "HP" ? { preset: { initialRange: request.range } } : { values: { range: request.range } }),
  };
  const ambiguous = requiresChoice || listings.length !== 1;
  const display = listingPreview(listings);
  // Calendar shortcuts and listing actions expire together, including their new-pane actions.
  const guardedActions = (item: ResultItem, enabled: boolean) => ({
    action: () => {
      if (enabled && isCurrent()) return item.action();
    },
    secondaryAction: enabled && item.secondaryAction ? () => {
      if (isCurrent()) return item.secondaryAction?.();
    } : undefined,
  });
  const rows = listings.map((listing): ResultItem => {
    const { name, keyLabel } = display(listing);
    const coverage = supportsListing(listing, actionTemplate.instruments);
    const price = isPriceAction(request.action);
    const checkListing = saved || price || requiresChoice || (listing.exchange === "HKEX" && listing.currency === "CNY");
    const base = createPaneTemplateItem(actionTemplate.template, {
      category: "Panes",
      // Preserve existing charts, drawings and manually selected windows.
      createOptions: { arg: listing.key, ...windowOptions },
      searchTarget: request.action === "FA" ? selectedTarget(listing.key, name, listing.currency, listing.type) : undefined,
      isCurrent,
      // Ticker shortcuts perform another asynchronous lookup before creating a saved row.
      ...(actionTemplate.template.shortcut?.argKind === "ticker" && checkListing
        ? { expectedListing: {
          key: listing.key, currency: listing.currency, isCurrent, requireStock: requiresChoice,
          ...(price || saved ? { type: listing.type } : {}),
        } } : {}),
      showShortcut: true,
      shortcutExecution: true,
    });
    const available = coverage && !base.disabled && !conflict;
    const coverageNote = coverage ? "" : ` · ${tf("{thing} unavailable.", { thing: actionLabel })}`;
    return {
      ...base,
      id: `cn-readonly:${request.action}:${listing.key}`,
      // The terminal drops the optional name first. Keep the counter visible.
      label: `${keyLabel} · ${name}`,
      name: actionLabel,
      detail: `${actionLabel} · ${name} · ${listing.key} · ${listing.currency}${coverageNote}`,
      category: "Panes",
      kind: "action",
      badge: request.action,
      right: listing.currency,
      translate: false,
      shortcutQuery: undefined,
      defaultSelectable: available && !ambiguous,
      disabled: !available,
      ...(!coverage && !conflict && getLanguage() === "zh-CN"
        ? { lines: [{ segments: [{ text: tf("{thing} unavailable.", { thing: actionLabel }), emphasis: "muted" as const }] }] }
        : {}),
      searchText: `${request.query} ${request.phrase} ${actionLabel} ${name} ${listing.key} ${listing.currency}`,
      ...guardedActions(base, available),
    };
  });
  const calendars = calendarItems.map((item) => ({
    ...item, defaultSelectable: false, ...guardedActions(item, !item.disabled),
  }));
  return [...rows, ...calendars, ...(conflict ? [conflict] : [])];
}

/** The rows of an answered request: the open chooser's, the listings it names, or why there are none. */
export function chineseRequestRows(
  resolution: ChineseRequestResolution,
  funds: { items?: ResultItem[]; entry?: ResultItem } | null,
  listed: (resolution: Extract<ChineseRequestResolution, { kind: "resolved" }>) => ResultItem[],
): ResultItem[] {
  if (funds?.items) return funds.items;
  if (resolution.kind === "deferred") return [];
  if (resolution.kind === "error") return [buildChineseReadOnlyErrorItem(resolution)];
  return funds?.entry ? [...listed(resolution), funds.entry] : listed(resolution);
}

/** A disabled explanation row: plain Enter never runs another action in its place. */
export function buildChineseReadOnlyErrorItem(
  resolution: ChineseErrorResolution,
): ResultItem {
  const { error, query, request } = resolution;
  let label: string;
  let detail: string;
  if (error.kind === "lookup") {
    label = t("Search failed");
    detail = t("Try again in a moment");
  } else if (error.kind === "venue") {
    label = tf("No listing on {venue}", { venue: error.venue });
    detail = t("Change the exchange or choose a listing on another venue");
  } else {
    label = tf('No matches for "{query}"', { query: error.security });
    detail = t("Try a symbol, company name, or exchange variant");
  }
  const write = request.action === "AW" || request.action === "AP";
  return {
    id: `cn-${write ? "write" : "readonly"}-error:${error.kind}:${query}:${request.action}`,
    label,
    detail,
    // The compact list hides detail, and the retry hint can exceed the label width.
    lines: error.kind === "lookup" || getLanguage() === "zh-CN" ? [{ segments: [{ text: detail, emphasis: "muted" }] }] : undefined,
    category: write ? "Portfolio" : "Panes",
    kind: "info",
    translate: false,
    defaultSelectable: false,
    disabled: true,
    action: () => {},
  };
}
