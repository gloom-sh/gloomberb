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

/**
 * The shared warning for data on screen older than it should be, for a pane composing its own footer: in Chinese in zh-CN, and in English elsewhere, though those dictionaries have a "stale" for other places.
 * `notice` names what is out of date where it is less than the whole pane (`Price history is out of date.`).
 */
export function staleFooterSegment(notice = t("This pane's data is out of date.")): PaneFooterSegment {
  return { id: "stale", notice, parts: [{ text: getLanguage() === "zh-CN" ? t("stale") : "stale", tone: "warning" }] };
}

interface PaneStatusInfoOptions {
  loading?: boolean;
  error?: string | null;
  /** What the footer's ⚠ says of `error`, where that alone does not name what failed. */
  errorNotice?: string;
  /** The data on screen is older than it should be; adds the shared `stale` warning after `info`. */
  stale?: boolean;
  /** What the ⚠ says of `stale`, where that is less than the whole pane. */
  staleNotice?: string;
  info?: readonly PaneFooterSegment[];
}

export function buildPaneStatusInfo({
  loading = false,
  error,
  errorNotice,
  stale = false,
  staleNotice,
  info = EMPTY_STATUS_INFO,
}: PaneStatusInfoOptions): PaneFooterSegment[] {
  // A source line that already says its data is stale (`stale (23 days old)`) is not followed by a second `stale`.
  const alreadySaid = info.some((segment) => segment.asOf && saysStale(segment.parts.map((part) => part.text).join("")));
  return [...info, ...(stale && !alreadySaid ? [staleFooterSegment(staleNotice)] : []), ...loadingErrorFooterInfo(loading, error, errorNotice ? () => errorNotice : undefined)];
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
  errorNotice,
  emptyResult = false,
  stale = false,
  staleNotice,
  info = EMPTY_STATUS_INFO,
  hints,
  enabled = true,
}: PaneStatusInfoOptions & {
  registrationId: string;
  emptyResult?: boolean;
  hints?: PaneHint[];
  enabled?: boolean;
}) {
  const language = useAppLanguage();
  const statusInfo = useMemo(
    () => buildPaneStatusInfo({ loading, error, errorNotice, stale, staleNotice, info }),
    [error, errorNotice, info, language, loading, stale, staleNotice],
  );
  usePaneLoadErrorNode(loading, error, enabled);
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
  errorNotice,
  stale = false,
  staleNotice,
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
    () => buildPaneStatusInfo({ loading, error, errorNotice, stale, staleNotice, info }),
    [error, errorNotice, info, language, loading, stale, staleNotice],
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
