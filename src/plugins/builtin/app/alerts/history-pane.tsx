import { useCallback, useMemo, useRef, useState } from "react";
import { useAppLanguage } from "../../../../i18n/react";
import { displayCell } from "../../../../i18n/scoped-display";
import {
  DataTableView,
  PaneStatusBody,
  usePagedRows,
  usePaneFooter,
  useTableLoadMore,
  type DataTableCell,
  type DataTableColumn,
  type PageRequest,
} from "../../../../components";
import { handleRefreshKey, loadFailureNotice } from "../../../../components/data-table/table-pane";
import { usePinnedList } from "../../../../components/use-pinned-moment";
import { colors } from "../../../../theme/colors";
import type { PaneProps } from "../../../../types/plugin";
import type { ScrollBoxRenderable } from "../../../../ui";
import { MISSING_VALUE } from "../../../../utils/format";
import { usePlanAccess } from "../../../../api-client/plan-access";
import { usePluginState } from "../../../runtime";
import { useResearchCloudSession } from "../../shared/research-cloud-session";
import { currentFiredLogKey, FIRED_LOG_PENDING_KEY, readFiredAlerts } from "./fired-log";
import { alertKindLabel, fetchAlertHistory, type AlertHistoryItem } from "./history";
import { mergeAlertHistory, owesAlertFigure, type AlertHistoryRow, type AlertHistoryVia } from "./history-rows";
import { alertMinute, formatAlertHistoryValue } from "./format";
import { alertTarget, alertViewHints, deliveredAlertSubject, useOpenAlertTarget, type AlertSubject } from "./targets";
import { parseInstant } from "../../../../utils/utc-time";
import {
  displayAlertError,
  displayQuoteSource,
  displayRelativeTime,
} from "./display";
import { alertsCell, alertsTemplate, alertsText, localizeAlertColumns } from "./words";
import { t } from "../../../../i18n";

/** An ISO instant to the minute on the reader's clock, under a header that names the zone. */
const stamp = (value: string) => alertMinute(parseInstant(value));
const itemId = (item: AlertHistoryItem) => item.id;
const historyRowId = (row: HistoryRow) => row.id;
const historyRowMoment = (row: HistoryRow) => {
  const at = parseInstant(row.time);
  return Number.isFinite(at) ? at : null;
};
/** Where a line comes from, in the Via column's few cells. */
const VIA_TEXT: Record<AlertHistoryVia, string> = { app: "App", cloud: "Cloud", both: "App, Cloud" };

/** One line of History: an alert this app fired, one Gloom Cloud delivered, or both for the one alert. */
interface HistoryRow {
  id: string;
  time: string;
  kind: string;
  alert: string;
  /** The figure in its unit, or what the alert said; empty with neither, and for a figure the line owes and has not. */
  value: string;
  /** An alert this app fired on a figure: its Value is that figure, never the words beside it. */
  owesFigure: boolean;
  quoteAt: string | null;
  source: string;
  via: AlertHistoryVia;
  subject: AlertSubject;
}

/** A line as History draws it. */
function alertHistoryLine(row: AlertHistoryRow): HistoryRow {
  const figure = formatAlertHistoryValue(row.value, row.kind, row.unit ?? "");
  const owesFigure = owesAlertFigure(row);
  // Move alerts record the triggering price with currency in `detail` ("at 33.80 USD ..."); surface it beside the move percent.
  const movePrice = row.kind === "move" && figure && row.detail
    ? /^at ([^·]+)/.exec(row.detail)?.[1]?.trim() ?? null
    : null;
  const displayValue = movePrice ? `${figure} (${movePrice})` : (figure ?? (owesFigure ? "" : row.detail));
  return {
    id: row.id, time: row.time, kind: row.kind, alert: row.alert, value: displayValue, owesFigure,
    quoteAt: row.quoteAt, source: row.source ?? "", via: row.via,
    subject: row.fired
      ? { kind: row.fired.kind, symbol: row.fired.symbol, exchange: row.fired.exchange }
      : deliveredAlertSubject(row.delivered!),
  };
}

/** History's columns at a pane width. */
function alertHistoryColumns(width: number): DataTableColumn[] {
  return [
    { id: "time", label: "Time (UTC)", clockLabel: "Time", width: 16, align: "left" },
    { id: "kind", label: "Event", width: 15, align: "left" },
    { id: "alert", label: "Alert", width: 20, flexGrow: 1, align: "left" },
    ...(width >= 70 ? [{ id: "value", label: "Value", width: width >= 82 ? 22 : 16, align: "left" as const }] : []),
    ...(width >= 115
      ? [
          { id: "quote", label: "Quote (UTC)", clockLabel: "Quote", width: 16, align: "left" as const },
          { id: "source", label: "Source", width: 14, align: "left" as const },
          { id: "via", label: "Via", width: 10, align: "left" as const },
        ]
      : []),
  ];
}

/** One cell of a line. */
function alertHistoryCell(item: HistoryRow, column: Pick<DataTableColumn, "id">, selected: boolean): DataTableCell {
  if (column.id === "value") {
    return {
      text: item.value || MISSING_VALUE,
      color: selected ? colors.selectedText : item.value ? colors.text : colors.textMuted,
      ...(item.owesFigure ? {} : { mayBeBlank: true }),
    };
  }
  // Times draw on the reader's clock; an export writes their instants under the `(UTC)` headers.
  const instant = column.id === "time" ? item.time : column.id === "quote" ? item.quoteAt : null;
  return {
    ...(column.id === "time" ? { text: stamp(item.time) }
      : column.id === "kind" ? alertsCell(alertKindLabel(item.kind))
      : column.id === "alert" ? { text: item.alert }
      : column.id === "quote" ? { text: item.quoteAt ? stamp(item.quoteAt) : "" }
      : column.id === "source" ? displayCell(item.source, displayQuoteSource(item.source))
      : alertsCell(VIA_TEXT[item.via])),
    ...(instant ? { value: instant } : {}),
    color: selected ? colors.selectedText
      : column.id === "time" || column.id === "quote" || column.id === "source" || column.id === "via" ? colors.textMuted : colors.text,
  };
}

/**
 * The alerts that went off, newest first: the ones this app fired, kept on the device, and, signed in,
 * the ones Gloom Cloud delivered to the account's phone or email over the last 90 days.
 */
export function AlertHistoryPane({ focused, width, height }: PaneProps) {
  const language = useAppLanguage();
  const access = usePlanAccess();
  const session = useResearchCloudSession();
  const logKey = currentFiredLogKey();
  const [firedLog] = usePluginState<unknown>(logKey ?? FIRED_LOG_PENDING_KEY, []);
  const fired = useMemo(() => (logKey ? readFiredAlerts(firedLog) : []), [firedLog, logKey]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  // A new session starts the history over. A failed later page leaves what is
  // loaded, and the next scroll to the end asks again.
  const loadPage = useCallback(async ({ offset }: PageRequest) => {
    const page = await fetchAlertHistory(offset);
    return { ...page, rows: page.items, hasMore: page.hasMore && page.nextOffset != null };
  }, [session.requestKey]);
  const history = usePagedRows(access.signedIn ? loadPage : null, { getId: itemId });
  const data = history.pages[0] ?? null;
  const cloudError = access.signedIn
    ? data?.status === "unavailable" ? data.warning ?? "Delivered alerts are unavailable." : !data ? history.error?.message ?? null : null
    : null;
  const cloudErrorText = cloudError && displayAlertError(cloudError, language);
  // One line per alert: a delivery of one this app fired too joins its line.
  const items = useMemo(
    () => mergeAlertHistory(fired, data?.status === "unavailable" ? [] : history.rows).map(alertHistoryLine),
    [fired, data, history.rows],
  );
  const loadingMore = history.loadingMore;
  const scrollRef = useRef<ScrollBoxRenderable | null>(null);
  const loadMoreOnScroll = useTableLoadMore(scrollRef, history.hasMore && !loadingMore, history.loadMore);
  // By id, so an alert going off while one is picked leaves it picked.
  const selectedIndex = Math.max(0, items.findIndex((item) => item.id === selectedId));
  const selectedItem = items[selectedIndex];
  // A crosshair pinned in the tab picks the newest alert that went off by then and mutes the later ones.
  const { isAfterPin } = usePinnedList<HistoryRow>("alert-history:pin", {
    rows: items, getId: historyRowId, moment: historyRowMoment, selectedId, select: setSelectedId,
  });
  const selectedTarget = useMemo(() => selectedItem ? alertTarget(selectedItem.subject) : null, [selectedItem]);
  const openTarget = useOpenAlertTarget();

  const columns = useMemo(() => localizeAlertColumns(alertHistoryColumns(width), language), [language, width]);
  usePaneFooter(
    "alert-history",
    () => ({
      info: [
        ...(loadingMore ? [{ id: "more", progress: true, parts: [{ text: alertsText("loading more", language), tone: "muted" as const }] }] : []),
        ...(cloudError && items.length > 0 ? [{ id: "cloud-error", notice: loadFailureNotice(cloudErrorText!), parts: [{ text: cloudErrorText!, tone: "warning" as const }] }] : []),
        ...(data && data.status !== "unavailable"
          ? [{
              id: "device",
              ...(data.deviceEnabled ? {} : { notice: t("No phone is connected, so alerts are not sent to one.") }),
              parts: [{
                text: alertsTemplate("{device} · checked {age}", {
                  device: alertsText(data.deviceEnabled ? "phone connected" : "no phone connected", language),
                  age: displayRelativeTime(Date.parse(data.asOf), language),
                }, language),
                tone: data.deviceEnabled ? ("muted" as const) : ("warning" as const),
              }],
            }]
          : []),
        ...(!access.signedIn ? [{ id: "account", parts: [{ text: alertsText("signed out · this app's alerts only", language), tone: "muted" as const }] }] : []),
      ],
      hints: alertViewHints(selectedTarget, openTarget),
    }),
    [data, loadingMore, cloudError, cloudErrorText, items.length, access.signedIn, selectedTarget, openTarget, language],
  );
  return (
    <PaneStatusBody
      loading={history.loading && !data && fired.length === 0}
      error={cloudError && items.length === 0 ? cloudErrorText : null}
      subject={alertsText("alert history", language)}
    >
      <DataTableView<HistoryRow, DataTableColumn>
        focused={focused}
        rootWidth={width}
        rootHeight={height}
        columns={columns}
        items={items}
        scrollRef={scrollRef}
        onBodyScrollActivity={loadMoreOnScroll}
        selection={{ kind: "id", selectedId: selectedItem?.id ?? null, getId: historyRowId, onChange: setSelectedId }}
        getItemKey={(item) => item.id}
        onRootKeyDown={(event) => handleRefreshKey(event, history.reload)}
        sortColumnId={null}
        sortDirection="desc"
        renderCell={(item, column, _index, row) => alertHistoryCell(item, column, row.selected)}
        isRowMuted={isAfterPin}
        emptyStateTitle={alertsText(access.signedIn ? "No alerts in the last 90 days" : "No alerts fired yet", language)}
        emptyStateHint={access.signedIn
          ? data?.deviceEnabled ? undefined : alertsText("Alerts push to the Gloom phone app once it is signed in.", language)
          : alertsText("Sign in to list the alerts Gloom Cloud delivers too.", language)}
      />
    </PaneStatusBody>
  );
}
