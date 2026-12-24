import { MISSING_VALUE } from "../../../../utils/format";
import { METRIC_ALERTS_KEY, RELATIVE_ALERTS_KEY, closeBasis, metricReadingText } from "./metric-model";
import { metricAvailabilityError } from "./metric-data";
import { relativeAlertText } from "./metric-command";
import { levelAlertStoreKey, readLevelAlertStores } from "./storage";
import { Box, type ScrollBoxRenderable, TextAttributes } from "../../../../ui";
import { Button, DetailScrollBody, KeyValueRow, Notice, PaneStatusBody, PaneFooterScope, QueryBar, usePaneTabs, confirmDialog, DataTableStackView, usePaneFooter, type DataTableCell, type DataTableColumn, type DataTableKeyEvent } from "../../../../components";
import { acceptsAlertSession, alertSessionLabel, regularSessionAlertQuote } from "./session";
import { fxSymbolSpotRate } from "../../../../market-data/depositary-pair";
import { usePluginPaneState, usePluginState, usePluginAppActions, usePluginConfigState } from "../../../runtime";
import { EventAlertsPane } from "./events-pane";
import { AlertStarterButtons } from "./starter-buttons";
import { AlertHistoryPane } from "./history-pane";
import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { TextFieldDialog } from "../../../../components/pane-settings-dialog/field-dialogs";
import { colors } from "../../../../theme/colors";
import { isPlainKey } from "../../../../utils/keyboard";
import { useDialog, type AlertContext } from "../../../../ui/dialog";
import type { PaneProps } from "../../../../types/plugin";
import { useTickerColumn } from "../../shared/column-fit";
import {
  deserializeAlerts,
  editAlert,
  formatAlertDescription,
  rearmAlert as rebuildAlert,
  readAlertsStoreError,
  serializeAlerts,
} from "./alert-engine";
import { parseAlertEdit } from "./command";
import { displayOnlyQuoteAlertFields, levelInQuoteUnit, moveQuoteFields, quoteAlertFields } from "./quotes";
import { parsePublicTickerKey } from "../../../../utils/exchanges";
import { MOVE_CHECKS_KEY, readMoveChecks, withMoveChecks } from "./move-checks";
import { ALERT_TABS, ALERTS_KEY } from "./constants";
import {
  alertDisplayPrice,
  alertListing,
  alertReadingCurrency,
  conditionLabel,
  formatAlertDistance,
  formatAlertTargetPrice,
  alertMinute,
  formatCurrentPrice,
  formatQuoteChecked,
  isoUtc,
  quoteAsOfText,
  quoteCheckedValue,
  listingWithCurrency,
  measureLabel,
  relativeTime,
  triggerLabel,
} from "./format";
import { MOVE_ALERTS_KEY, moveBasisText, moveRuleWords } from "./move";
import { currentFiredLogKey, FIRED_LOG_PENDING_KEY } from "./fired-log";
import { withAlertChange } from "./alert-log";
import type { AlertRule } from "./types";
import { useQuoteEntries } from "../../../../market-data/hooks";
import { buildQuoteKey, resolveEntryData } from "../../../../market-data/selectors";
import { alertInstrument, streamedAlertQuote, syncAlertQuoteStream } from "./live";
import { getAlertFocus, subscribeAlertFocus, useAlertRowSelection } from "./focus";
import { levelRuleNextLevel } from "./next-level";
import { openPluginCommandForm } from "../../../../ui/context-menu";
import { alertTarget, alertViewHints, priceRuleSubject, useOpenAlertTarget } from "./targets";
import { useCloudSyncStatus } from "../../../../sync/react";
import { usePlanAccess } from "../../../../api-client/plan-access";
import { apiClient } from "../../../../api-client";
import { TableExample } from "../../../../components/ui/table-example";

type AlertColumnId =
  | "status"
  | "symbol"
  | "currency"
  | "metric"
  | "current"
  | "target"
  | "away"
  | "condition"
  | "quote"
  | "session"
  | "triggered"
  | "created";

type AlertColumn = DataTableColumn & { id: AlertColumnId };

const ALERT_COLUMNS: AlertColumn[] = [
  { id: "status", label: "State", width: 9, align: "left" },
  // Wide enough for a listing kept with its venue (7203:JPX).
  { id: "symbol", label: "Symbol", width: 9, align: "left" },
  // Always visible beside Symbol so ARS and USD lines on the same exchange (GGAL:BYMA vs GGALC:BYMA) stay distinct.
  { id: "currency", label: "Cur", width: 4, align: "left" },
  { id: "metric", label: "Measure", width: 14, align: "left" },
  // Current and Target are one width, so a price reads the same in both, separators kept to 100,000.00. Together
  // they take no more than before, and at 640 px Quote's heading stays clear of the edge.
  { id: "current", label: "Current", width: 10, align: "right" },
  { id: "target", label: "Target", width: 10, align: "right" },
  { id: "away", label: "Away", width: 8, align: "right" },
  { id: "condition", label: "Trigger", width: 12, align: "left" },
  { id: "session", label: "Session", width: 12, align: "left" },
  // The quote's own time to the minute on the reader's clock, as History writes its times (◷2026-11-21 07:20 for a delayed feed), or a
  // settled close by its session; wide enough to say "not checked yet" for an alert no check has read.
  { id: "quote", label: "Quote (UTC)", clockLabel: "Quote", width: 23, align: "left" },
  { id: "triggered", label: "Alerted", width: 8, align: "left" },
  // When the alert was made, to the minute; the detail gives the second.
  { id: "created", label: "Since (UTC)", clockLabel: "Since", width: 16, align: "left" },
];

/**
 * What a narrow desktop pane gives up first: when the rule was made and
 * whether it has alerted, then the sessions it watches, all in its detail. The
 * measure, its level and the time of the quote it was read from stay.
 */
const ALERT_COLUMN_DROP_ORDER = ["created", "triggered", "session", "away"] as const;
const alertRowListing = (alert: AlertRule) => alertListing({ symbol: alert.symbol, exchange: alert.exchange });
/** Alerts as they look once set, under the empty list. */
const ALERT_EXAMPLE = {
  columns: [{ label: "Symbol", width: 8 }, { label: "Alert", width: 26 }, { label: "Status", width: 14 }],
  rows: [["NVDA", "Price above $150.00", "Watching"], ["AAPL", "Moves 5% in a day", "Watching"], ["EURUSD", "Price below 1.0500", "Triggered"]],
};
const DETAIL_ROW = { labelWidth: 10, emphasis: false } as const;

/** "AAPL above 400.00", "GBPUSD=X moves 0.50% from the previous close": the rule, which titles its detail. */
function alertTitle(alert: AlertRule): string {
  if (alert.metric || alert.move) return formatAlertDescription(alert);
  return `${alertListing({ symbol: alert.symbol, exchange: alert.exchange })} ${conditionLabel(alert.condition).toLowerCase()} ${formatAlertTargetPrice(alert, 24)}`;
}

/**
 * One price alert in full: why it has no quote, when there is a reason, then
 * the figures its row shortens. The title names the rule.
 */
function AlertDetail({ alert, scrollRef }: { alert: AlertRule; scrollRef: RefObject<ScrollBoxRenderable | null> }) {
  const reason = alert.lastCheckError
    ? alert.lastCheckError.includes(alert.symbol) ? alert.lastCheckError : `${alert.symbol}: ${alert.lastCheckError}`
    : null;
  const basis = alert.metric ? closeBasis(alert.metric) : null;
  const fxControl = fxSymbolSpotRate(alert.symbol, alert.exchange || alert.lastQuoteExchange);
  return (
    <DetailScrollBody ref={scrollRef} resetScrollKey={alert.id}>
      <Box flexDirection="column">
        {reason ? <Box paddingBottom={1}><Notice tone="warning">{reason}</Notice></Box> : null}
        <KeyValueRow {...DETAIL_ROW} label="State" value={alert.status === "triggered" ? "Triggered" : "Active"} tone={alert.status === "triggered" ? "positive" : "muted"} />
        <KeyValueRow {...DETAIL_ROW} label="Listing" value={listingWithCurrency(alertListing(alert), alert.lastQuoteCurrency)} />
        {fxControl ? <KeyValueRow {...DETAIL_ROW} label="Rate basis" value={`${fxControl.kind[0]!.toUpperCase()}${fxControl.kind.slice(1)} rate`} tone="muted" /> : null}
        <KeyValueRow {...DETAIL_ROW} label="Session" value={alertSessionLabel(alert)} />
        {/* With no quote the reason above says why; the price and its distance wait for one. */}
        {basis ? <KeyValueRow {...DETAIL_ROW} label="Close date" value={alert.lastDailyClose ?? `Awaiting ${basis}`} /> : null}
        {reason ? null : <KeyValueRow {...DETAIL_ROW} label={alert.move ? "Move" : "Current"} value={formatCurrentPrice(alert, 24, { words: true })} />}
        {/* What a move is measured from, as the quote's change line names it. */}
        {!reason && alert.move ? <KeyValueRow {...DETAIL_ROW} label="From" value={moveBasisText(alert.lastMoveBasis).replace(/^vs /, "")} tone="muted" /> : null}
        {/* The two readings that place the quadrant, as RRG states them. */}
        {!reason && alert.metric?.kind === "rrg" && alert.lastCheckedPrice != null && alert.lastCheckedTarget != null ? <>
          <KeyValueRow {...DETAIL_ROW} label="Strength" value={alert.lastCheckedPrice.toFixed(2)} />
          <KeyValueRow {...DETAIL_ROW} label="Momentum" value={alert.lastCheckedTarget.toFixed(2)} />
        </> : null}
        {reason || alert.move ? null : <KeyValueRow {...DETAIL_ROW} label="Away" value={formatAlertDistance(alert)} />}
        {reason
          ? alert.lastCheckedAt ? <KeyValueRow {...DETAIL_ROW} label="Checked" value={relativeTime(alert.lastCheckedAt)} tone="muted" /> : null
          : <KeyValueRow {...DETAIL_ROW} label="Quote" value={quoteAsOfText(alert)} tone="muted" />}
        {alert.triggeredAt ? <KeyValueRow {...DETAIL_ROW} label="Alerted" value={relativeTime(alert.triggeredAt)} /> : null}
        <KeyValueRow {...DETAIL_ROW} label="Armed" value={relativeTime(alert.armedAt ?? alert.createdAt)} tone="muted" />
        <KeyValueRow {...DETAIL_ROW} label="Created" value={isoUtc(alert.createdAt)} tone="muted" />
      </Box>
    </DetailScrollBody>
  );
}

export function AlertsPane(props: PaneProps) {
  const [tab, setTab] = usePluginPaneState<string>("tab", "prices");
  // An alert opened from its notification, or from the Unread list, selects its rule on the tab that holds it.
  useEffect(() => {
    const showTab = () => {
      const focus = getAlertFocus();
      if (focus) setTab(focus.tab);
    };
    showTab();
    return subscribeAlertFocus(showTab);
  }, [setTab]);
  const { strip: tabStrip, rows: tabRows } = usePaneTabs({
    tabs: ALERT_TABS,
    activeValue: tab,
    onSelect: setTab,
    focused: props.focused,
    dense: true,
  });
  return (
    <Box flexDirection="column" width={props.width} height={props.height}>
      {tabStrip}
      <PaneFooterScope active>
        {tab === "events" ? (
          <EventAlertsPane {...props} height={Math.max(1, props.height - tabRows)} />
        ) : tab === "history" ? (
          <AlertHistoryPane {...props} height={Math.max(1, props.height - tabRows)} />
        ) : (
          <PriceAlertsPane {...props} height={Math.max(1, props.height - tabRows)} />
        )}
      </PaneFooterScope>
    </Box>
  );
}

/** No readings yet, one object for every render: a fresh `{}` each time would read as a change. */
const NO_MOVE_CHECKS = {};

/** Where price rules run when nothing carries them off this device: this app, while it runs. */
const RULES_ON_DEVICE = "On this device · keep Gloom running";

/**
 * Whether the price rules stay on this device: signed out, an account not
 * verified yet, or Cloud sync off, so no Gloom Cloud check or phone alert
 * stands behind them. A saved session counts before its account has loaded,
 * as on Events, so a signed-in start does not flash the line.
 */
function useRulesOnDevice(): boolean {
  const access = usePlanAccess();
  const sync = useCloudSyncStatus();
  const signedIn = access.signedIn || !!apiClient.getSessionToken();
  return !signedIn || (access.signedIn && !access.emailVerified) || (sync.phase === "disabled" && sync.transportId === null);
}

function PriceAlertsPane({ focused, width, height }: PaneProps) {
  const [alertsJson, setAlertsJson] = usePluginConfigState<unknown>(ALERTS_KEY, "[]");
  const [metricsJson, setMetricsJson] = usePluginConfigState<unknown>(METRIC_ALERTS_KEY, "[]");
  const [relativeJson, setRelativeJson] = usePluginConfigState<unknown>(RELATIVE_ALERTS_KEY, "[]");
  const [movesJson, setMovesJson] = usePluginConfigState<unknown>(MOVE_ALERTS_KEY, "[]");
  const { openPluginCommandWorkflow, notify } = usePluginAppActions();
  // Deleting or re-arming a rule goes in this device's alert log, beside the alerts that fired.
  const logKey = currentFiredLogKey();
  const [, setScopedAlertLog] = usePluginState<unknown>(logKey ?? FIRED_LOG_PENDING_KEY, []);
  const setAlertLog = useCallback((update: (saved: unknown) => unknown) => {
    if (logKey) setScopedAlertLog(update);
  }, [logKey, setScopedAlertLog]);
  // A move rule's readings, and whether it went off this session, are this device's, beside the synced rules.
  const [savedMoveChecks, setMoveChecks] = usePluginState<unknown>(MOVE_CHECKS_KEY, NO_MOVE_CHECKS);
  const dialog = useDialog();
  const [selectedIdx, setSelectedIdx] = useState(0);
  const [detailOpen, setDetailOpen] = useState(false);
  // The alert the open detail shows, by id, so it never becomes whichever alert takes its row.
  const detailAlertId = useRef<string | null>(null);
  const detailScrollRef = useRef<ScrollBoxRenderable | null>(null);
  // Keep the rule and daily-close basis visible in a narrow pane; the detail keeps all figures.
  const setColumns = useMemo(() => width < 106 ? ALERT_COLUMNS.filter(column => column.id !== "away" && column.id !== "triggered" && column.id !== "created")
    : width < 118 ? ALERT_COLUMNS.filter(column => column.id !== "created") : ALERT_COLUMNS, [width]);
  const showHorizontalScrollbar = setColumns.reduce((sum, column) => sum + column.width + 1, 2) > width;
  const stores = useMemo(() => readLevelAlertStores(key => key === ALERTS_KEY ? alertsJson : key === METRIC_ALERTS_KEY ? metricsJson
    : key === MOVE_ALERTS_KEY ? movesJson : relativeJson),
  [alertsJson, metricsJson, movesJson, relativeJson]);
  const storeError = stores.error;
  const onDevice = useRulesOnDevice();

  const { alerts, rows } = useMemo(() => {
    const parsed = withMoveChecks(stores.alerts, readMoveChecks(savedMoveChecks));
    const activeAlerts = parsed.filter((a) => a.status === "active");
    const triggeredAlerts = parsed
      .filter((a) => a.status === "triggered")
      .sort((a, b) => (b.triggeredAt ?? 0) - (a.triggeredAt ?? 0));

    return {
      alerts: parsed,
      rows: [...activeAlerts, ...triggeredAlerts],
    };
  }, [savedMoveChecks, stores]);

  const rowIds = useMemo(() => rows.map((row) => row.id), [rows]);
  useAlertRowSelection("prices", rowIds, selectedIdx, setSelectedIdx);

  // The store keeps the last checked price at a coarse cadence; while a
  // symbol streams the table shows its live price instead.
  const liveInstruments = useMemo(() => {
    const unique = new Map(rows
      .filter((alert) => !alert.metric && alert.status === "active")
      .map((alert) => [buildQuoteKey(alertInstrument(alert)), alertInstrument(alert)] as const));
    return [...unique.values()];
  }, [rows]);
  const liveEntries = useQuoteEntries(liveInstruments);
  // Re-arm, edit and delete write the store from here; the stream follows the
  // new symbol set now rather than at the next check.
  const liveSymbolsKey = liveInstruments.map((instrument) => buildQuoteKey(instrument)).sort().join("\u001f");
  useEffect(() => {
    syncAlertQuoteStream();
  }, [liveSymbolsKey]);
  // A listing longer than the column (MUV2:XETRA) shows whole where the pane is wider than the table.
  const columns = useTickerColumn(setColumns, rows, alertRowListing, width, "symbol");
  const displayRows = useMemo(() => rows.map((alert) => {
    if (alert.metric) {
      const error = metricAvailabilityError(alert) ?? alert.lastCheckError;
      return error ? { ...alert, lastCheckError: error } : alert;
    }
    if (alert.status !== "active") return alert;
    const quote = streamedAlertQuote(resolveEntryData(liveEntries.get(buildQuoteKey(alertInstrument(alert)))));
    if (!quote) return alert;
    const effective = alert.regularHoursOnly ? regularSessionAlertQuote(quote) : quote;
    if (!effective) return alert;
    const accepted = acceptsAlertSession(alert, quote);
    // A move rule reads the quote's move, measured from the close its change line names.
    return alert.move
      ? { ...alert, ...moveQuoteFields(effective, quote.receivedAt, { regularHoursOnly: alert.regularHoursOnly }) }
      : { ...alert, ...(accepted ? quoteAlertFields(effective, quote.receivedAt) : displayOnlyQuoteAlertFields(effective, quote.receivedAt)) };
  }), [liveEntries, rows]);

  const savePaneAlerts = useCallback((id: string, next: (current: AlertRule[]) => AlertRule[]): string | null => {
    const found = alerts.find(alert => alert.id === id);
    const key = found ? levelAlertStoreKey(found) : ALERTS_KEY;
    if (stores.errors[key]) return stores.errors[key];
    let error: string | null = null;
    const setJson = key === METRIC_ALERTS_KEY ? setMetricsJson : key === RELATIVE_ALERTS_KEY ? setRelativeJson
      : key === MOVE_ALERTS_KEY ? setMovesJson : setAlertsJson;
    setJson((currentJson: unknown) => {
      error = readAlertsStoreError(currentJson);
      return error ? currentJson : serializeAlerts(next(deserializeAlerts(currentJson)));
    });
    return error;
  }, [alerts, setAlertsJson, setMetricsJson, setMovesJson, setRelativeJson, stores]);

  const deleteAlert = useCallback(async (id: string) => {
    const alert = alerts.find((a) => a.id === id);
    if (!alert) return;
    const confirmed = await confirmDialog(dialog, {
      title: "Delete alert?",
      body: [`${formatAlertDescription(alert)} will no longer be watched.`],
      confirmLabel: "Delete",
    });
    if (!confirmed) return;
    const error = savePaneAlerts(id, (current) => current.filter((a) => a.id !== id));
    if (error) {
      notify({ body: error, type: "error" });
      return;
    }
    setAlertLog((saved: unknown) => withAlertChange(saved, "deleted", alert));
    setSelectedIdx((prev) => Math.max(0, Math.min(prev, rows.length - 2)));
  }, [alerts, dialog, notify, rows.length, savePaneAlerts, setAlertLog]);

  const rearmAlert = useCallback((id: string) => {
    // A move rule that went off this session is armed again on this device alone, where it went off: its reading goes, the rule stays.
    const move = alerts.find((alert) => alert.id === id && alert.move);
    if (move) {
      if (move.status !== "triggered") return;
      setMoveChecks((saved: unknown) => Object.fromEntries(Object.entries(readMoveChecks(saved)).filter(([key]) => key !== id)));
      setAlertLog((saved: unknown) => withAlertChange(saved, "rearmed", move));
      syncAlertQuoteStream();
      return;
    }
    // Only an alert that went off is re-armed, as the store reads at the write: one still waiting is left, and not logged.
    const rearmed: AlertRule[] = [];
    const error = savePaneAlerts(id, (current) => current.map((a) => {
      if (a.id !== id || a.status !== "triggered") return a;
      rearmed.push(a);
      return rebuildAlert(a);
    }));
    if (error) {
      notify({ body: error, type: "error" });
      return;
    }
    for (const alert of rearmed) setAlertLog((saved: unknown) => withAlertChange(saved, "rearmed", alert));
  }, [alerts, notify, savePaneAlerts, setAlertLog, setMoveChecks]);

  const startAddAlert = useCallback(() => {
    openPluginCommandWorkflow("set-alert");
  }, [openPluginCommandWorkflow]);

  const deleteSelectedAlert = useCallback(() => {
    const selected = rows[selectedIdx];
    if (selected) void deleteAlert(selected.id);
  }, [deleteAlert, rows, selectedIdx]);

  const selectedRule = rows[selectedIdx];
  // A quote one alert could not get is said on its row (Current and Quote),
  // and in full in its detail.
  const selectedShown = displayRows[selectedIdx];
  const selectedTarget = useMemo(() => selectedRule ? alertTarget(priceRuleSubject(selectedRule)) : null, [selectedRule]);
  const openTarget = useOpenAlertTarget();

  const rearmSelectedAlert = useCallback(() => {
    const selected = rows[selectedIdx];
    if (selected?.status === "triggered") rearmAlert(selected.id);
  }, [rearmAlert, rows, selectedIdx]);

  // A rule that went off offers its next level: Add Alert's form on its listing, kind and condition, the level to type.
  const nextLevel = useMemo(() => selectedRule?.status === "triggered" ? levelRuleNextLevel(selectedRule) : null, [selectedRule]);
  const setNextLevel = useCallback(() => {
    if (nextLevel) openPluginCommandForm(nextLevel.commandId, nextLevel.values, { notify }, nextLevel.focus);
  }, [nextLevel, notify]);

  const editSelectedAlert = useCallback(() => {
    const selected = rows[selectedIdx];
    if (!selected) return;
    void dialog.alert({
      closeOnClickOutside: true,
      content: (context: AlertContext) => (
        <TextFieldDialog
          {...context}
          field={{
            type: "text",
            key: "alert",
            label: "Edit alert",
            description: selected.move ? "SYMBOL moves|up|down PERCENT" : `SYMBOL above|below|crosses PRICE${selected.lastQuoteCurrency && !selected.metric ? ` (${selected.lastQuotePence ? "GBp" : selected.lastQuoteCurrency})` : ""}`,
            placeholder: selected.move ? "GBPUSD=X moves 0.5%" : "AAPL above 200",
          }}
          currentValue={relativeAlertText(selected) ?? (selected.metric ? formatAlertDescription(selected).replace(" (TTM)", "").replace(" · on daily close", "")
            : selected.move ? `${selected.symbol} ${moveRuleWords(selected)}` : `${selected.symbol} ${selected.condition} ${selected.lastQuotePence ? `${Number((selected.targetPrice * 100).toPrecision(12))}p` : selected.targetPrice}`)}
          onApply={async (value) => {
            const parsed = parseAlertEdit(selected, value);
            if (!parsed.metric && !parsed.move && (parsed.currency || parsed.pence)) {
              const listing = parsePublicTickerKey(parsed.symbol);
              const same = listing.symbol === selected.symbol && (!listing.exchange || listing.exchange === selected.exchange);
              parsed.price = levelInQuoteUnit(parsed, { currency: same ? selected.lastQuoteCurrency ?? "" : "",
                providerPriceDivisor: same && selected.lastQuotePence ? 100 : undefined, price: alertDisplayPrice(selected) ?? 0 }, parsed.symbol).price;
            }
            const error = savePaneAlerts(selected.id, (current) => current.map((alert) => (
              alert.id === selected.id
                ? { ...editAlert(alert, parsed.symbol, parsed.condition, parsed.price), ...(parsed.metric ? { metric: parsed.metric } : {}) }
                : alert
            )));
            if (error) throw new Error(error);
          }}
        />
      ),
    });
  }, [dialog, rows, savePaneAlerts, selectedIdx]);

  // Quotes come from the plugin's single background poll, which writes into the
  // same persisted store, so the pane never fetches on its own.

  // A quote one alert could not get shows on that alert's row (Current and Quote), not here.
  const fxControl = useMemo(
    () => rows.map((alert) => fxSymbolSpotRate(alert.symbol, alert.exchange || alert.lastQuoteExchange)).find((item) => item != null) ?? null,
    [rows],
  );
  usePaneFooter("alerts", () => ({
    info: [
      ...(storeError ? [{ id: "store-error", parts: [{ text: storeError, tone: "warning" as const }] }] : []),
      ...(fxControl ? [{ id: "rate-kind", parts: [{ text: `${fxControl.currency}: ${fxControl.kind}`, tone: "muted" as const }] }] : []),
    ],
    hints: [
      // What a rule that went off is for comes first, so a narrow pane keeps it in sight.
      ...(rows[selectedIdx]?.status === "triggered"
        ? [{ id: "rearm", key: "m", label: "re-arm", title: "Re-arm", onPress: rearmSelectedAlert }]
        : []),
      ...(nextLevel ? [{ id: "next-level", key: "n", label: "ext level", title: "Next level", onPress: setNextLevel }] : []),
      { id: "add", key: "a", label: "dd alert", onPress: startAddAlert },
      ...alertViewHints(selectedTarget, openTarget),
      {
        id: "edit",
        key: "e",
        label: "dit",
        onPress: editSelectedAlert,
        disabled: rows.length === 0,
      },
      {
        id: "delete",
        key: "d",
        label: "elete",
        onPress: deleteSelectedAlert,
        disabled: rows.length === 0,
      },
    ],
  }), [
    deleteSelectedAlert,
    editSelectedAlert,
    rearmSelectedAlert,
    nextLevel,
    setNextLevel,
    selectedTarget,
    openTarget,
    rows,
    selectedIdx,
    rows.length,
    startAddAlert,
    storeError,
    fxControl,
  ]);

  useEffect(() => {
    setSelectedIdx((prev) => (rows.length === 0 ? 0 : Math.min(prev, rows.length - 1)));
  }, [rows.length]);

  // While the detail is open, a change to the list keeps it on its alert: it follows the alert to its new row (re-armed
  // or triggered, it changes group) and goes back to the list once the alert is deleted, from here or elsewhere.
  // Declared before the effect below, so a delete is checked against the alert shown, not the row that takes its place.
  useEffect(() => {
    if (!detailOpen) return;
    const index = rows.findIndex((row) => row.id === detailAlertId.current);
    if (index < 0) setDetailOpen(false);
    else setSelectedIdx(index);
  }, [detailOpen, rows]);
  // A new selection while it is open (an alert focused from Unread) is the alert it shows from then on.
  useEffect(() => {
    if (detailOpen) detailAlertId.current = rows[selectedIdx]?.id ?? null;
  }, [detailOpen, selectedIdx]);

  // The footer hints bind a, e, d and m, and `n` on a rule that went off; on any other row `n` is a second key for adding.
  const handleTableKeyDown = useCallback((event: DataTableKeyEvent) => {
    if (!isPlainKey(event, "n") || nextLevel) return false;
    startAddAlert();
    return true;
  }, [nextLevel, startAddAlert]);

  const renderCell = useCallback((
    alert: AlertRule,
    column: AlertColumn,
  ): DataTableCell => {
    switch (column.id) {
      case "status":
        return {
          text: alert.status === "triggered" ? "Triggered" : alert.lastCheckError && alert.metric ? "Blocked" : "Active",
          color: alert.status === "triggered" ? colors.positive : colors.textDim,
          attributes: alert.status === "triggered" ? TextAttributes.BOLD : TextAttributes.NONE,
        };
      case "symbol":
        return {
          // The listing as it was kept: 7203:JPX for Toyota in Tokyo, AAPL for a bare US symbol.
          text: alertListing({ symbol: alert.symbol, exchange: alert.exchange }),
          listing: alertListing({ symbol: alert.symbol, exchange: alert.exchange }),
          color: colors.textBright,
          attributes: TextAttributes.BOLD,
        };
      case "currency":
        return { text: alertReadingCurrency(alert) ?? MISSING_VALUE, color: colors.textDim };
      case "metric":
        return { text: measureLabel(alert) };
      case "current":
        return {
          text: formatCurrentPrice(alert, column.width),
          // The quadrant word exports with the readings that place it.
          ...(alert.metric?.kind === "rrg" && !alert.lastCheckError && alert.lastCheckedPrice != null && alert.lastCheckedTarget != null
            ? { value: metricReadingText(alert.metric, { value: alert.lastCheckedPrice, target: alert.lastCheckedTarget }) } : {}),
          color: alert.lastCheckError ? colors.negative : colors.text,
        };
      case "target":
        return { text: formatAlertTargetPrice(alert, column.width) };
      case "away":
        return {
          text: formatAlertDistance(alert),
          ...(alert.move || alert.metric?.kind === "rrg" ? { mayBeBlank: true } : {}),
          color: colors.textDim,
        };
      case "condition":
        return { text: triggerLabel(alert) };
      case "session":
        return { text: alertSessionLabel(alert, true) };
      case "quote": {
        // A settled close exports as its session date, a quote's time as its UTC instant (the text is on the reader's clock).
        const value = quoteCheckedValue(alert);
        return {
          text: formatQuoteChecked(alert),
          ...(value ? { value } : {}),
          color: alert.lastCheckError ? colors.negative : colors.textDim,
        };
      }
      case "triggered":
        return {
          text: alert.triggeredAt ? relativeTime(alert.triggeredAt) : MISSING_VALUE,
          ...(!alert.triggeredAt && alert.status !== "triggered" ? { mayBeBlank: true } : {}),
          color: colors.textDim,
        };
      case "created":
        return { text: alertMinute(alert.createdAt), value: isoUtc(alert.createdAt), color: colors.textDim };
    }
  }, []);

  return (
    <DataTableStackView<AlertRule, AlertColumn>
      focused={focused}
      detailOpen={detailOpen && !!selectedShown}
      onBack={() => setDetailOpen(false)}
      detailTitle={selectedShown ? alertTitle(selectedShown) : undefined}
      detailContent={selectedShown ? <AlertDetail alert={selectedShown} scrollRef={detailScrollRef} /> : null}
      detailScrollRef={detailScrollRef}
      selection={{
        kind: "index",
        selectedIndex: selectedIdx,
        onChange: (index) => setSelectedIdx(index),
      }}
      onRootKeyDown={handleTableKeyDown}
      rootWidth={width}
      rootHeight={height}
      rootBackgroundColor={colors.bg}
      // Where the rules run, said once while only this app checks them; nothing while Cloud sync carries them.
      rootBefore={onDevice ? <QueryBar width={width} meta={RULES_ON_DEVICE} /> : undefined}
      columns={columns}
      columnDropOrder={ALERT_COLUMN_DROP_ORDER}
      items={displayRows}
      sortColumnId={null}
      sortDirection="asc"
      getItemKey={(alert) => alert.id}
      // Enter opens the alert; `m` re-arms a triggered one and `n` sets its next level.
      onActivate={(alert) => {
        detailAlertId.current = alert.id;
        setDetailOpen(true);
      }}
      renderCell={renderCell}
      selectedTextOverridesCellColor
      status={displayRows.length === 0 && storeError ? { error: storeError, subject: "price alerts" } : undefined}
      emptyStateTitle="No alerts"
      emptyContent={
        <PaneStatusBody empty emptyTitle="No alerts" actions={<>
          <Button label="Add alert" compact onPress={startAddAlert} />
          {/* A few names the user holds or watches, each opening Add alert's form on that listing. */}
          <AlertStarterButtons kind="price" />
        </>} example={<TableExample {...ALERT_EXAMPLE} />} />
      }
      showHorizontalScrollbar={showHorizontalScrollbar}
    />
  );
}
