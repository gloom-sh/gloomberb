import { useId, useMemo } from "react";
import { companyDataFooterSegment, usePaneFooter, type PaneFooterSegment, type PaneHint } from "./footer";
import type { CompanyFrom } from "../../../types/company-from";
import { useAppLanguage } from "../../../i18n/react";
import { useExternalLinkFooter } from "../../use-external-link-footer";
import { loadingErrorFooterInfo } from "../../data-table/table-pane";
import { useRemoteUiNode } from "../../../remote/semantic-tree";
import { getLanguage, t } from "../../../i18n";
import { saysStale } from "../../../utils/stale-words";

const EMPTY_STATUS_INFO: PaneFooterSegment[] = [];

// `r` refreshes every pane, so it is global product knowledge and deliberately has no per-pane footer hint.

/** The shared warning for data on screen older than it should be, for a pane composing its own footer. */
export const STALE_SEGMENT: PaneFooterSegment = { id: "stale", parts: [{ text: "stale", tone: "warning" }] };

/** {@link STALE_SEGMENT} as a pane's footer draws it: in Chinese in zh-CN, and in English elsewhere, though those dictionaries have a "stale" for other places. */
export function staleFooterSegment(): PaneFooterSegment {
  return getLanguage() === "zh-CN"
    ? { id: "stale", parts: [{ text: t("stale"), tone: "warning" }] }
    : STALE_SEGMENT;
}

interface PaneStatusInfoOptions {
  loading?: boolean;
  error?: string | null;
  /** The data on screen is older than it should be; adds the shared `stale` warning after `info`. */
  stale?: boolean;
  info?: readonly PaneFooterSegment[];
}

export function buildPaneStatusInfo({
  loading = false,
  error,
  stale = false,
  info = EMPTY_STATUS_INFO,
}: PaneStatusInfoOptions): PaneFooterSegment[] {
  // A source line that already says its data is stale (`stale (23 days old)`) is not followed by a second `stale`.
  const alreadySaid = info.some((segment) => segment.asOf && saysStale(segment.parts.map((part) => part.text).join("")));
  return [...info, ...(stale && !alreadySaid ? [staleFooterSegment()] : []), ...loadingErrorFooterInfo(loading, error)];
}

/**
 * Where the company data note sits: after the warning indicator (-10) and before the pane's own status
 * (0 and the ticker quote's -1), so it leads what the pane says about its data and a narrow footer cuts that status first.
 */
const COMPANY_DATA_ORDER = -5;

/**
 * A company pane on a receipt or a foreign line that shows its company's data from the home line says
 * which: `company data from 000660 KRX · as of 2026-06-30`, before the pane's own status (after a warning).
 */
export function useCompanyDataFooter(companyFrom: CompanyFrom | null | undefined, enabled = true) {
  const language = useAppLanguage();
  const segment = useMemo(() => companyDataFooterSegment(companyFrom), [
    language,
    companyFrom?.symbol,
    companyFrom?.exchange,
    companyFrom?.name,
  ]);
  // Its own registration, so a view nested in a pane (13D/G under holders) never clears the pane's.
  const id = useId();
  usePaneFooter(
    `company-data:${id}`,
    () => enabled && segment ? { order: COMPANY_DATA_ORDER, info: [segment] } : null,
    [enabled, segment],
  );
}

/**
 * A load that failed, published for the pane's report (`gloom fn`): the
 * footer says it in the app, and a report of a pane with nothing else to
 * show fails with it, as the plain commands do, instead of reading back the
 * empty body ("No events") as the data and dating it (`pane-load-error`).
 */
function usePaneLoadErrorNode(loading: boolean, error: string | null | undefined, enabled = true) {
  const message = !loading && enabled ? error?.trim() ?? "" : "";
  useRemoteUiNode(message ? {
    role: "pane-load-error",
    label: "Load failed",
    getMetadata: () => ({ message }),
  } : null);
}

export function usePaneStatusFooter({
  registrationId,
  loading = false,
  error,
  reportError = error,
  literalError,
  emptyResult = false,
  stale = false,
  info = EMPTY_STATUS_INFO,
  hints,
  enabled = true,
}: PaneStatusInfoOptions & {
  registrationId: string;
  /** The original failure for reports when the footer draws a translated message. */
  reportError?: string | null;
  /** An upstream failure whose text is already final. */
  literalError?: boolean;
  emptyResult?: boolean;
  hints?: PaneHint[];
  enabled?: boolean;
}) {
  const language = useAppLanguage();
  const statusInfo = useMemo(
    () => {
      const segments = buildPaneStatusInfo({ loading, error: literalError ? null : error, stale, info });
      if (literalError && error) segments.push({ id: "error", parts: [{ text: error, tone: "warning", literal: true }] });
      return segments;
    },
    [error, info, language, literalError, loading, stale],
  );
  usePaneLoadErrorNode(loading, reportError, enabled);
  useRemoteUiNode(enabled && emptyResult && !loading && !error ? {
    role: "pane-empty-result",
    label: "No results",
  } : null);
  usePaneFooter(
    registrationId,
    () => enabled && (statusInfo.length > 0 || (hints?.length ?? 0) > 0)
      ? { info: statusInfo, hints }
      : null,
    [enabled, hints, registrationId, statusInfo],
  );
}

export function usePaneStatusLinkFooter({
  registrationId,
  focused,
  url,
  source,
  label,
  loading = false,
  error,
  stale = false,
  info = EMPTY_STATUS_INFO,
  hints,
  showOpenHint = false,
  onOpen,
}: PaneStatusInfoOptions & {
  registrationId: string;
  focused: boolean;
  url: string | null | undefined;
  source?: string | null;
  label?: string;
  hints?: PaneHint[];
  showOpenHint?: boolean;
  /** Opens the link in the app's own reader instead (an SEC filing in the SEC pane); the browser when absent. */
  onOpen?: (url: string) => void;
}) {
  const language = useAppLanguage();
  const statusInfo = useMemo(
    () => buildPaneStatusInfo({ loading, error, stale, info }),
    [error, info, language, loading, stale],
  );
  usePaneLoadErrorNode(loading, error);
  return useExternalLinkFooter({
    registrationId,
    focused,
    url,
    source,
    label,
    info: statusInfo,
    hints,
    showHint: showOpenHint,
    onOpen,
  });
}
