import { CATALYST_POLL_STATUS_KEY } from "./constants";
import { useTableSort } from "../../../../components/data-table/table-pane";
import { getTableWidth } from "../../../../components/ui/table-layout";
import { displayWidth } from "../../../../utils/format";
import type { SortDirection } from "../../../../utils/sort-values";
import { useCallback, useMemo, useState } from "react";
import { useAppLanguage } from "../../../../i18n/react";
import { ownLabel } from "../../../../i18n/scoped-display";
import {
  Button,
  confirmDialog,
  DataTableView,
  PaneStatusBody,
  usePaneFooter,
  type DataTableColumn,
} from "../../../../components";
import { colors } from "../../../../theme/colors";
import type { PaneProps } from "../../../../types/plugin";
import { useDialog } from "../../../../ui/dialog";
import { useCloudSyncStatus } from "../../../../sync/react";
import { usePluginAppActions, usePluginConfigState, usePluginState } from "../../../runtime";
import {
  CALENDAR_ALERTS_KEY,
  DISCLOSURE_ALERTS_KEY,
  EVENT_ALERTS_KEY,
  IPO_ALERTS_KEY,
  IV_LEVEL_ALERTS_KEY,
  eventAlertStoreKey,
  readEventAlertStores,
  toggleEventAlert,
  updateEventAlerts,
  type EventAlertRule,
} from "./events";
import { ruleState, ruleTarget, type RuleState } from "./event-rows";
import { checksProRules, proRuleStatus } from "./pro-rules";
import { alertKindLabel, fetchAlertHistory, ruleStateText } from "./history";
import { isResearchAlertKind } from "./research-rules";
import { useAsyncResource } from "../../../../public/react";
import { useReaderClockZone } from "../../../../components/use-reader-clock-zone";
import { readerTimeZone } from "../../../../utils/utc-time";
import { usePlanAccess } from "../../../../api-client/plan-access";
import { apiClient } from "../../../../api-client";
import { useResearchCloudSession } from "../../shared/research-cloud-session";
import { rearmScheduledAlert } from "./scheduled";
import { checkScheduledEventAlertsNow } from "./scheduled-check";
import { checkIvLevelAlertsNow, IV_LEVEL_CHECKS_KEY, ivLevelCheckText, readIvLevelChecks, rearmIvLevelAlert } from "./iv-level";
import { alertTarget, alertViewHints, eventRuleSubject, useOpenAlertTarget } from "./targets";
import { currentFiredLogKey, FIRED_LOG_PENDING_KEY } from "./fired-log";
import { withAlertChange } from "./alert-log";
import { IV_LEVEL_DELIVERY } from "./research-builder";
import { AlertStarterButtons } from "./starter-buttons";
import { useAlertRowSelection } from "./focus";
import { eventRuleNextLevel } from "./next-level";
import { openPluginCommandForm } from "../../../../ui/context-menu";
import {
  displayAlertError,
  displayAlertKindLabel,
  displayCatalystStatus,
  displayEventAlertTarget,
  displayIvLevelCheckText,
  displayRelativeTime,
  displayRuleStateText,
  displayRuleTarget,
} from "./display";
import { alertsCell, alertsHint, alertStateText, alertsTemplate, alertsText, localizeAlertColumns } from "./words";
import { tf } from "../../../../i18n";

const columnsFor = (width: number, lastCheck: boolean, waiting: RuleState | null): DataTableColumn[] => [
  { id: "kind", label: "Event", width: 15, align: "left" },
  { id: "target", label: "Following", width: 28, flexGrow: 1, align: "left" },
  ...(lastCheck && width >= 96
    ? [{ id: "last", label: "Last check", width: 34, align: "left" as const }]
    : []),
  // Wide enough to say "Needs sign-in" or "Needs Pro" only when a row does.
  { id: "status", label: "State", width: Math.max(8, waiting ? displayWidth(alertStateText(waiting)) : 0), align: "left" },
  { id: "created", label: "Since", width: 10, align: "left" },
];

export function EventAlertsPane({ focused, width, height }: PaneProps) {
  const language = useAppLanguage();
  // A release's print time is on the reader's clock too, as ECO shows it.
  // The reader's clock beside UTC: the timezone setting, else the system's, as news and footers read their times.
  const readerZone = readerTimeZone(useReaderClockZone());
  const [catalystStatus] = usePluginConfigState<string>(CATALYST_POLL_STATUS_KEY, "Catalyst alerts check every five minutes while the app is open");
  const [json, setJson] = usePluginConfigState<string>(EVENT_ALERTS_KEY, "[]");
  // IV levels, calendar events, IPOs and disclosures are kept in their own lists, which released versions never read.
  const [ivJson, setIvJson] = usePluginConfigState<string>(IV_LEVEL_ALERTS_KEY, "[]");
  const [calendarJson, setCalendarJson] = usePluginConfigState<string>(CALENDAR_ALERTS_KEY, "[]");
  const [ipoJson, setIpoJson] = usePluginConfigState<string>(IPO_ALERTS_KEY, "[]");
  const [disclosureJson, setDisclosureJson] = usePluginConfigState<string>(DISCLOSURE_ALERTS_KEY, "[]");
  const { rules, error } = useMemo(
    () =>
      readEventAlertStores((key) =>
        key === IV_LEVEL_ALERTS_KEY
          ? ivJson
          : key === CALENDAR_ALERTS_KEY
            ? calendarJson
            : key === IPO_ALERTS_KEY
              ? ipoJson
              : key === DISCLOSURE_ALERTS_KEY
                ? disclosureJson
                : json,
      ),
    [json, ivJson, calendarJson, ipoJson, disclosureJson],
  );
  // Their readings stay on this device.
  const [savedChecks] = usePluginState<unknown>(IV_LEVEL_CHECKS_KEY, {});
  // Deleting or re-arming a rule goes in this device's alert log, beside the alerts that fired.
  const logKey = currentFiredLogKey();
  const [, setScopedAlertLog] = usePluginState<unknown>(logKey ?? FIRED_LOG_PENDING_KEY, []);
  const setAlertLog = useCallback((update: (saved: unknown) => unknown) => {
    if (logKey) setScopedAlertLog(update);
  }, [logKey, setScopedAlertLog]);
  const checks = useMemo(() => readIvLevelChecks(savedChecks), [savedChecks]);
  /** Changes one rule in the list it is kept in, leaving what that list holds of kinds this version does not know. */
  const updateRules = useCallback(
    (rule: EventAlertRule, update: (rules: EventAlertRule[]) => EventAlertRule[]) => {
      const key = eventAlertStoreKey(rule);
      (key === IV_LEVEL_ALERTS_KEY
        ? setIvJson
        : key === CALENDAR_ALERTS_KEY
          ? setCalendarJson
          : key === IPO_ALERTS_KEY
            ? setIpoJson
            : key === DISCLOSURE_ALERTS_KEY
              ? setDisclosureJson
              : setJson)((current) => updateEventAlerts(current, update));
    },
    [setJson, setIvJson, setCalendarJson, setIpoJson, setDisclosureJson],
  );
  const [selected, setSelected] = useState(0);
  const { sort, sortProps } = useTableSort<{ columnId: string; direction: SortDirection }>({ columnId: "created", direction: "desc" });
  const sync = useCloudSyncStatus();
  const dialog = useDialog();
  const { openPluginCommandWorkflow, notify } = usePluginAppActions();
  const items = useMemo(
    () =>
      [...rules].sort((a, b) => {
        const value = (rule: EventAlertRule) =>
          sort.columnId === "target"
            ? ruleTarget(rule)
            : sort.columnId === "created"
              ? rule.createdAt
              : sort.columnId === "kind"
                ? rule.kind
                : rule.status;
        return (
          String(value(a)).localeCompare(String(value(b))) * (sort.direction === "asc" ? 1 : -1)
        );
      }),
    [rules, sort],
  );
  // An alert opened from its notification selects its rule, and a rule added above the selection leaves it on its rule.
  const itemIds = useMemo(() => items.map((rule) => rule.id), [items]);
  useAlertRowSelection("events", itemIds, selected, setSelected);
  const selectedRule = items[Math.min(selected, Math.max(0, items.length - 1))];
  const now = Date.now();
  const selectedFired = !!selectedRule && ruleState(selectedRule, now) === "Alerted";
  // An IV level that went off offers its next level: the form on its symbol, measure and direction, the level to type.
  const nextLevel = useMemo(() => selectedFired && selectedRule ? eventRuleNextLevel(selectedRule) : null, [selectedFired, selectedRule]);
  const setNextLevel = useCallback(() => {
    if (nextLevel) openPluginCommandForm(nextLevel.commandId, nextLevel.values, { notify }, nextLevel.focus);
  }, [nextLevel, notify]);
  // Research rules keep a dated observation in the Cloud; show its value and percentile.
  const access = usePlanAccess();
  // A saved session counts before its account has loaded, so a signed-in start does not flash "Needs sign-in".
  const signedIn = access.signedIn || !!apiClient.getSessionToken();
  // Options flow and an IV spike are checked only with Pro: a free account, signed in or not, waits on Pro.
  const pro = checksProRules(signedIn, apiClient.getCurrentUser());
  const shownStates = new Set(rules.map((rule) => ruleState(rule, now, signedIn, pro)));
  const waiting: RuleState | null = shownStates.has("Needs sign-in") ? "Needs sign-in" : shownStates.has("Needs Pro") ? "Needs Pro" : null;
  const openTarget = useOpenAlertTarget();
  const selectedTarget = useMemo(() => selectedRule ? alertTarget(eventRuleSubject(selectedRule)) : null, [selectedRule]);
  const session = useResearchCloudSession();
  const hasResearch = rules.some((rule) => isResearchAlertKind(rule.kind) && rule.kind !== "iv_level");
  const stateLoader = useCallback(() => fetchAlertHistory(0), [session.requestKey]);
  const history = useAsyncResource(access.signedIn && hasResearch ? stateLoader : null);
  const states = useMemo(
    () => new Map((history.data?.states ?? []).map((state) => [state.ruleId, state])),
    [history.data],
  );
  // An IV level is read by this app, so its last reading needs no session.
  const lastCheck = (hasResearch && !!history.data) || rules.some((rule) => rule.kind === "iv_level");
  const columns = useMemo(() => localizeAlertColumns(columnsFor(width, lastCheck, waiting), language), [language, lastCheck, waiting, width]);
  // The reader's clock after a release's UTC time only where every row it fits without it still fits with it: in a
  // narrow pane what each alert follows comes first, as ECO keeps its figures before that column. Its room is at
  // least what the other columns leave as set, and at most what they leave narrowed to their headers and the kinds
  // shown, as the terminal table narrows them to their text: a row that may fit without the clock keeps it out
  // unless it surely fits with it.
  const others = columns.filter((column) => column.id !== "target");
  const followingRoom = (set: readonly DataTableColumn[]) => width - 1 - getTableWidth(set) - 1;
  const kindWidth = Math.max(1, ...rules.map((rule) => displayWidth(displayAlertKindLabel(rule.kind, language))));
  const leastRoom = followingRoom(others);
  const mostRoom = followingRoom(others.map((column) => ({ ...column, width: column.id === "kind" ? Math.min(column.width, kindWidth) : 1 })));
  const clockZone = readerZone && rules.every((rule) => {
    const plain = displayRuleTarget(rule, null, language);
    const clocked = displayRuleTarget(rule, readerZone, language);
    return clocked === plain || displayWidth(plain) > mostRoom || displayWidth(clocked) <= leastRoom;
  }) ? readerZone : null;
  const add = useCallback(
    () => openPluginCommandWorkflow("set-event-alert"),
    [openPluginCommandWorkflow],
  );
  const toggle = useCallback(
    (rule: EventAlertRule | undefined) => {
      if (!rule) return;
      updateRules(rule, (rules) => rules.map((entry) => (entry.id === rule.id ? toggleEventAlert(entry) : entry)));
    },
    [updateRules],
  );
  // An earnings or macro alert that went off alerts again for the same event; an IV level watches its level again.
  const rearm = useCallback(
    (rule: EventAlertRule | undefined) => {
      if (!rule) return;
      const ivLevel = rule.kind === "iv_level";
      const now = Date.now();
      // Only a rule that went off is re-armed, as the list reads at the write: one still waiting is left, and not logged.
      const rearmed: EventAlertRule[] = [];
      updateRules(rule, (rules) => rules.map((entry) => {
        if (entry.id !== rule.id || ruleState(entry, now) !== "Alerted") return entry;
        rearmed.push(entry);
        return ivLevel ? rearmIvLevelAlert(entry) : rearmScheduledAlert(entry);
      }));
      if (!rearmed.length) return;
      for (const entry of rearmed) setAlertLog((saved: unknown) => withAlertChange(saved, "rearmed", entry));
      // Once the write has landed, so it alerts now rather than at the next 15-minute check.
      setTimeout(ivLevel ? checkIvLevelAlertsNow : checkScheduledEventAlertsNow, 1_000);
    },
    [setAlertLog, updateRules],
  );
  const remove = useCallback(async () => {
    if (!selectedRule) return;
    const rule = selectedRule;
    const confirmed = await confirmDialog(dialog, {
      title: alertsText("Delete event alert?", language),
      body: [displayEventAlertTarget(rule, language)],
      confirmLabel: alertsText("Delete", language),
    });
    if (!confirmed) return;
    updateRules(rule, (rules) => rules.filter((entry) => entry.id !== rule.id));
    setAlertLog((saved: unknown) => withAlertChange(saved, "deleted", rule));
  }, [dialog, language, selectedRule, setAlertLog, updateRules]);
  const errorText = error ? displayAlertError(error, language) : null;
  const status =
    errorText ??
    // A Pro rule nothing checks says so while it is selected, and what is free beside it.
    (selectedRule && ruleState(selectedRule, now, signedIn, pro) === "Needs Pro" ? alertsText(proRuleStatus(selectedRule), language) : null) ??
    (selectedRule?.kind === "catalyst" ? displayCatalystStatus(catalystStatus, language) : null) ??
    (sync.error ? null : sync.phase === "disabled"
      ? alertsText("Cloud sync disabled", language)
      : sync.phase === "syncing"
        ? alertsText("Syncing alert rules", language)
        : sync.lastSyncAt
          ? alertsTemplate("Synced {age}", { age: displayRelativeTime(Date.parse(sync.lastSyncAt), language) }, language)
          : alertsText("Waiting for Cloud sync", language));
  usePaneFooter(
    "event-alerts",
    () => ({
      info: [
        ...(selectedRule?.kind === "iv_level" ? [{ id: "iv-check", parts: [{
          text: width < 96
            ? `${alertsText(IV_LEVEL_DELIVERY, language)} · ${displayIvLevelCheckText(selectedRule, checks[selectedRule.id], language)}`
            : alertsText(IV_LEVEL_DELIVERY, language),
          tone: "muted" as const,
        }] }] : []),
        // Saved alerts that cannot be read, or rules their account does not have yet, are the reader's to know: Gloom Cloud checks the copy in the account.
        ...(status ? [{ id: "sync", parts: [{ text: status, tone: error ? "warning" as const : "muted" as const }], ...(error ? { inWords: "act-now" as const } : {}) }] : []),
        ...(!error && sync.error ? [{ id: "sync-error", inWords: "act-now" as const, parts: [{ text: sync.error, tone: "warning" as const }],
          title: tf("Alert rules could not be synced with Gloom Cloud: {reason}", { reason: sync.error }) }] : []),
      ],
      hints: [
        // What a rule that went off is for comes first, so a narrow pane keeps it in sight.
        ...(selectedFired
          ? [{ id: "rearm", key: "m", label: alertsHint("Re-arm", "re-arm", language), title: alertsText("Re-arm", language), onPress: () => rearm(selectedRule) }]
          : []),
        ...(nextLevel ? [{ id: "next-level", key: "n", label: alertsHint("Next level", "ext level", language), title: alertsText("Next level", language), onPress: setNextLevel }] : []),
        { id: "add", key: "a", label: alertsHint("Add event alert", "dd event", language), onPress: add, disabled: !!error },
        ...alertViewHints(selectedTarget, openTarget),
        {
          id: "toggle",
          key: "p",
          label: alertsHint(selectedRule?.status === "paused" ? "Resume" : "Pause", selectedRule?.status === "paused" ? "resume" : "ause", language),
          title: alertsText(selectedRule?.status === "paused" ? "Resume" : "Pause", language),
          onPress: () => toggle(selectedRule),
          disabled: !selectedRule,
        },
        {
          id: "delete",
          key: "d",
          label: alertsHint("Delete alert", "elete", language),
          onPress: () => void remove(),
          disabled: !selectedRule,
        },
      ],
    }),
    [status, sync.error, error, errorText, selectedRule, selectedFired, selectedTarget, checks, width, language, add, toggle, rearm, remove, openTarget, nextLevel, setNextLevel],
  );
  return (
    <DataTableView<EventAlertRule, DataTableColumn>
      focused={focused}
      rootWidth={width}
      rootHeight={height}
      columns={columns}
      items={items}
      selection={{
        kind: "index",
        selectedIndex: Math.min(selected, Math.max(0, items.length - 1)),
        onChange: setSelected,
      }}
      getItemKey={(rule) => rule.id}
      onActivate={toggle}
      {...sortProps}
      renderCell={(rule, column, _index, row) => {
        // An IV level that could not be read says so on its own row: No data in State, the reason in Last check.
        const check = rule.kind === "iv_level" ? checks[rule.id] : undefined;
        const unread = rule.kind === "iv_level" && rule.status === "active" && !rule.triggeredAt && check?.value === null;
        const state = ruleState(rule, now, signedIn, pro);
        // A rule nothing checks while signed out, or without Pro, says so in its State, in the warning tone.
        const waits = (state === "Needs sign-in" || state === "Needs Pro") && column.id === "status";
        return {
          ...(column.id === "last" && rule.kind !== "iv_level" && !isResearchAlertKind(rule.kind) ? { mayBeBlank: true } : {}),
          ...(column.id === "kind"
            ? alertsCell(alertKindLabel(rule.kind))
            : column.id === "last"
              ? rule.kind === "iv_level"
                ? alertsCell(ivLevelCheckText(rule, check), displayIvLevelCheckText(rule, check, language))
                : isResearchAlertKind(rule.kind)
                  ? alertsCell(ruleStateText(states.get(rule.id)), displayRuleStateText(states.get(rule.id), language))
                  : { text: "" }
              : column.id === "target"
                ? alertsCell(ruleTarget(rule, clockZone), displayRuleTarget(rule, clockZone, language))
                : column.id === "status"
                  ? alertsCell(unread ? "No data" : state, alertStateText(unread ? "No data" : state, language))
                  : { text: new Date(rule.createdAt).toISOString().slice(0, 10) }),
          color: row.selected
            ? colors.selectedText
            : unread && (column.id === "status" || column.id === "last")
              ? colors.negative
              : waits
                ? colors.warning
              : rule.status === "paused"
                ? colors.textMuted
                : colors.text,
        };
      }}
      emptyStateTitle={errorText ?? alertsText("No event alerts", language)}
      emptyContent={error ? undefined : (
        <PaneStatusBody
          empty
          emptyTitle={alertsText("No event alerts", language)}
          emptyMessage={alertsText("Follow earnings and CPI or FOMC dates, filings, news, IV levels, members, funds or market moves.", language)}
          actions={<>
            <Button label="Add event alert" displayLabel={ownLabel("Add event alert", alertsText("Add event alert", language))} compact onPress={add} />
            {/* A few US companies the user holds or watches, each opening the form on its earnings results. */}
            <AlertStarterButtons kind="earnings" />
          </>}
        />
      )}
    />
  );
}
