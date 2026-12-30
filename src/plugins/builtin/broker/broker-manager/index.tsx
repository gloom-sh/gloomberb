import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { profileAccountChoices } from "../../../../brokers/account-choice";
import {
  getVisibleBrokerConfigFields,
  type BrokerProfileDraft,
} from "../../../../brokers/profile-form";
import { createSignedInBrokerAdapter } from "../../../../brokers/signed-in/adapter";
import {
  attachSignedInBrokerPersistence,
  getSignedInBrokers,
  refreshSignedInBrokers,
  resetSignedInBrokerCatalog,
  subscribeSignedInBrokers,
} from "../../../../brokers/signed-in/catalog";
import { Button, DataTableStackView, EmptyState } from "../../../../components";
import { t } from "../../../../i18n";
import { useAppLanguage } from "../../../../i18n/react";
import {
  useAppDispatch,
  useAppSelector,
  usePaneAppConfig,
  usePaneInstanceId,
  usePaneStateValue,
} from "../../../../state/app/context";
import type { BrokerAdapter } from "../../../../types/broker";
import type { BrokerAccount } from "../../../../types/trading";
import type { PaneProps } from "../../../../types/plugin";
import { Box, useUiCapabilities } from "../../../../ui";
import { getCurrentPluginTarget } from "../../../current-target";
import { usePluginBrokerActions, usePluginPaneState } from "../../../runtime";
import type { PluginModule } from "../../plugin-module";
import { BrokerAddFlowContent, useBrokerAddFlow } from "./add-flow";
import { BROKER_ADD_REQUEST_KEY } from "./add-request";
import { accountEditKey, BrokerDetailContent, editKeyAccountId, offersSyncChoice, type BrokerEditKey } from "./detail";
import { useBrokerManagerFooter } from "./footer";
import { useBrokerManagerKeyboard } from "./keyboard";
import {
  buildBrokerProfileRows,
  type BrokerProfileRow,
} from "./model";
import { useBrokerManagerActions } from "./pane-actions";
import { flexAlternative, useSignInReads } from "./sign-in-end";
import {
  buildBrokerColumns,
  renderBrokerCell,
  type BrokerColumn,
} from "./table";
import { logFailure } from "../../../../utils/log-failure";

const NO_ACCOUNTS: BrokerAccount[] = [];

function BrokersPane({ focused, width, height }: PaneProps) {
  const language = useAppLanguage();
  const dispatch = useAppDispatch();
  const config = usePaneAppConfig();
  const paneId = usePaneInstanceId();
  const brokerAccounts = useAppSelector((state) => state.brokerAccounts);
  const brokerSyncErrors = useAppSelector((state) => state.brokerSyncErrors);
  const { getBrokerAdapter, getBrokerLogo, getBrokerPluginId } = usePluginBrokerActions();
  const desktop = useUiCapabilities().nativePaneChrome === true;
  // The profile is remembered by id so a reload lands on the same row.
  const [selectedId, setSelectedId] = usePluginPaneState<string | null>("selectedId", null);
  const [detailOpen, setDetailOpen] = usePluginPaneState<boolean>("detailOpen", false);
  const [editDraft, setEditDraft] = useState<BrokerProfileDraft | null>(null);
  const [activeEditKey, setActiveEditKey] = useState<BrokerEditKey>("label");
  const [statusVersion, setStatusVersion] = useState(0);

  const adapters = useMemo(() => {
    const next = new Map<string, BrokerAdapter | null>();
    for (const instance of config.brokerInstances) {
      if (!next.has(instance.brokerType)) next.set(instance.brokerType, getBrokerAdapter(instance.brokerType));
    }
    return next;
  }, [config.brokerInstances, getBrokerAdapter]);

  useEffect(() => {
    const disposers = config.brokerInstances.flatMap((instance) => {
      const adapter = getBrokerAdapter(instance.brokerType);
      const dispose = adapter?.subscribeStatus?.(instance, () => setStatusVersion((version) => version + 1));
      return dispose ? [dispose] : [];
    });
    return () => {
      for (const dispose of disposers) dispose();
    };
  }, [config.brokerInstances, getBrokerAdapter]);

  // Signed-in profiles take their broker's name from the connector list.
  const signedInBrokers = useSyncExternalStore(subscribeSignedInBrokers, getSignedInBrokers, getSignedInBrokers);
  const { reads: signInReads, reload: reloadSignInReads } = useSignInReads(config.brokerInstances);
  const rows = useMemo(
    () => buildBrokerProfileRows(config, adapters, brokerAccounts, signInReads, getBrokerLogo, brokerSyncErrors),
    [adapters, brokerAccounts, brokerSyncErrors, config, getBrokerLogo, language, signInReads, signedInBrokers, statusVersion],
  );
  const selectedIndex = Math.max(0, rows.findIndex((row) => row.id === selectedId));
  const selectedRow = rows[selectedIndex] ?? null;
  const selectedAccounts = (selectedRow ? brokerAccounts[selectedRow.id] : undefined) ?? NO_ACCOUNTS;
  // Which of a profile's accounts Gloom shows: those it reports, and those left out.
  const accountChoices = useMemo(
    () => selectedRow ? profileAccountChoices(selectedRow.instance, selectedAccounts) : [],
    [selectedAccounts, selectedRow],
  );
  const editAdapter = selectedRow?.adapter ?? null;
  const editFields = editDraft && editAdapter
    ? getVisibleBrokerConfigFields(editAdapter, editDraft.values)
    : [];
  const accountKeys = useMemo(() => accountChoices.map((choice) => accountEditKey(choice.accountId)), [accountChoices]);
  const editKeys = useMemo<BrokerEditKey[]>(
    () => [
      "label",
      "enabled",
      ...editFields.map((field) => field.key),
      ...accountKeys,
      ...(offersSyncChoice(editAdapter) ? ["localOnly"] : []),
    ],
    [accountKeys, editAdapter, editFields],
  );
  const editToggleKeys = useMemo<ReadonlySet<BrokerEditKey>>(() => new Set(accountKeys), [accountKeys]);
  const editSelectKeys = useMemo<ReadonlySet<BrokerEditKey>>(
    () => new Set(["enabled", "localOnly", ...editFields.filter((field) => field.type === "select").map((field) => field.key)]),
    [editFields],
  );
  const editScope = `broker-edit:${paneId}`;

  useEffect(() => {
    if (rows.length === 0 && detailOpen) setDetailOpen(false);
  }, [detailOpen, rows.length, setDetailOpen]);

  useEffect(() => {
    if (!editDraft) return;
    if (!editKeys.includes(activeEditKey)) setActiveEditKey(editKeys[0] ?? "label");
  }, [activeEditKey, editDraft, editKeys]);

  // After a connect or sync, which can renew a sign-in or find it ended.
  const refreshStatuses = useCallback(() => {
    setStatusVersion((version) => version + 1);
    reloadSignInReads();
  }, [reloadSignInReads]);

  const {
    busy,
    paneBusy,
    message,
    editError,
    rowActivity,
    setBusy,
    setMessage,
    setRowNote,
    startEdit,
    cancelEdit,
    saveEdit,
    connectSelected,
    enableSelected,
    syncSelected,
    selectedProfileActions,
    openProfileAction,
    removeSelected,
  } = useBrokerManagerActions({
    rows,
    selectedRow,
    accountChoices,
    editDraft,
    setEditDraft,
    setActiveEditKey,
    setDetailOpen,
    setSelectedId,
    refreshStatuses,
  });

  const selectAddedProfile = useCallback((instanceId: string) => {
    setSelectedId(instanceId);
    setEditDraft(null);
    setDetailOpen(false);
  }, [setDetailOpen, setSelectedId]);
  const addFlow = useBrokerAddFlow({ setBusy, setMessage, setRowNote, onProfileAdded: selectAddedProfile });
  const adding = addFlow.flow !== null;
  const { start: startAddFlow } = addFlow;
  const startAdd = useCallback(() => {
    setEditDraft(null);
    setDetailOpen(false);
    startAddFlow();
  }, [setDetailOpen, startAddFlow]);

  const flexAdapter = selectedRow && !busy
    ? flexAlternative(selectedRow.instance, signInReads.get(selectedRow.id), config.brokerInstances, (brokerType) => (
      // A plugin switched off keeps its adapter registered.
      config.disabledPlugins.includes(getBrokerPluginId(brokerType) ?? "") ? null : getBrokerAdapter(brokerType)
    ))
    : null;
  const { startFlex } = addFlow;
  const connectWithFlex = useCallback(() => {
    if (flexAdapter && selectedRow) startFlex(flexAdapter, selectedRow.instance);
  }, [flexAdapter, selectedRow, startFlex]);

  // Add Broker Account from the command bar or a menu asks through pane state.
  // Work under way stays: an add already open is the one asked for, and an
  // edit is saved or cancelled first.
  const [addRequest, setAddRequest] = usePaneStateValue<number | null>(BROKER_ADD_REQUEST_KEY, null);
  const editing = editDraft !== null;
  useEffect(() => {
    if (addRequest == null) return;
    setAddRequest(null);
    if (adding) return;
    if (editing) setMessage({ tone: "info", text: t("Save or cancel the edit first.") });
    else startAdd();
  }, [addRequest, adding, editing, setAddRequest, setMessage, startAdd]);

  // A text field has the keyboard, so global shortcuts wait.
  const capturesInput = !!editDraft || addFlow.capturesInput;
  useEffect(() => {
    if (!focused || !capturesInput) return;
    dispatch({ type: "SET_INPUT_CAPTURED", captured: true });
    return () => {
      dispatch({ type: "SET_INPUT_CAPTURED", captured: false });
    };
  }, [capturesInput, dispatch, focused]);

  const hasSelectedRow = selectedRow !== null;
  const selectedHasAdapter = !!selectedRow?.adapter;
  const canUseSelectedBroker = selectedHasAdapter && !busy;
  const canOpenSelectedAction = selectedProfileActions.some((action) => !action.disabled && action.paneId);
  const canRemoveSelected = hasSelectedRow && !busy;

  useBrokerManagerFooter({
    busy,
    paneBusy,
    message,
    actions: {
      connectSelected,
      connectWithFlex,
      enableSelected,
      openProfileAction,
      removeSelected,
      saveEdit,
      startAdd,
      startEdit,
      syncSelected,
    },
    canOpenSelectedAction,
    canRemoveSelected,
    canUseSelectedBroker,
    disabledSelected: selectedRow?.instance.enabled === false ? selectedRow.brokerName : null,
    editing: !!editDraft || adding,
    offersFlex: flexAdapter !== null,
  });

  const cycleEditSelect = useCallback((key: BrokerEditKey, direction: -1 | 1) => {
    if (key === "enabled" || key === "localOnly") {
      setEditDraft((current) => current ? { ...current, [key]: !current[key] } : current);
      return;
    }
    const options = editFields.find((field) => field.key === key)?.options ?? [];
    if (options.length === 0) return;
    setEditDraft((current) => {
      if (!current) return current;
      const index = options.findIndex((option) => option.value === current.values[key]);
      const next = options[index < 0 ? 0 : (index + direction + options.length) % options.length];
      return next ? { ...current, values: { ...current.values, [key]: next.value } } : current;
    });
  }, [editFields]);

  const toggleDraftAccount = useCallback((accountId: string) => {
    setEditDraft((current) => {
      if (!current) return current;
      const excluded = current.excludedAccountIds.includes(accountId)
        ? current.excludedAccountIds.filter((id) => id !== accountId)
        : [...current.excludedAccountIds, accountId];
      return { ...current, excludedAccountIds: excluded };
    });
  }, []);

  const toggleEditKey = useCallback((key: BrokerEditKey) => {
    const accountId = editKeyAccountId(key);
    if (accountId !== null) toggleDraftAccount(accountId);
  }, [toggleDraftAccount]);

  useBrokerManagerKeyboard({
    activeEditKey,
    editing: !!editDraft,
    focused,
    scope: editScope,
    selectKeys: editSelectKeys,
    toggleKeys: editToggleKeys,
    onCancelEdit: cancelEdit,
    onCycleSelect: cycleEditSelect,
    onToggle: toggleEditKey,
    saveEdit,
  });

  const bodyHeight = Math.max(5, height);
  const tableWidth = Math.max(24, width);
  const columns = useMemo(() => buildBrokerColumns(tableWidth), [language, tableWidth]);

  const renderCell = useCallback(
    (row: BrokerProfileRow, column: BrokerColumn) => renderBrokerCell(row, column, desktop, rowActivity(row)),
    [desktop, rowActivity],
  );

  const openSelectedDetail = useCallback((_index: number, row: BrokerProfileRow) => {
    setSelectedId(row.id);
    cancelEdit();
    setDetailOpen(true);
  }, [cancelEdit, setDetailOpen, setSelectedId]);

  const selectBrokerRow = useCallback((_index: number, row: BrokerProfileRow) => {
    setSelectedId(row.id);
    if (selectedRow?.id !== row.id) cancelEdit();
  }, [cancelEdit, selectedRow?.id, setSelectedId]);

  const updateDraftValue = useCallback((key: string, value: string) => {
    setEditDraft((current) => current
      ? { ...current, values: { ...current.values, [key]: value } }
      : current);
  }, []);

  const updateDraftLabel = useCallback((label: string) => {
    setEditDraft((current) => current ? { ...current, label } : current);
  }, []);

  const updateDraftEnabled = useCallback((enabled: boolean) => {
    setEditDraft((current) => current ? { ...current, enabled } : current);
  }, []);

  const updateDraftLocalOnly = useCallback((localOnly: boolean) => {
    setEditDraft((current) => current ? { ...current, localOnly } : current);
  }, []);

  const saveCurrentEdit = useCallback(() => {
    saveEdit().catch(logFailure("broker-manager", "Save broker profile edit failed"));
  }, [saveEdit]);

  // The detail insets one cell each side like the table cells.
  const detailContentWidth = Math.max(24, tableWidth - 2);
  const detailContent = adding ? (
    <BrokerAddFlowContent
      addFlow={addFlow}
      busy={busy}
      focused={focused}
      width={detailContentWidth}
      // The stack's Back and title take a row.
      height={Math.max(1, bodyHeight - 1)}
      scope={`broker-add:${paneId}`}
    />
  ) : (
    <BrokerDetailContent
      row={selectedRow}
      accounts={selectedAccounts}
      accountChoices={accountChoices}
      editDraft={editDraft}
      editFields={editFields}
      activeEditKey={activeEditKey}
      editKeys={editKeys}
      busy={busy}
      activity={selectedRow ? rowActivity(selectedRow) : {}}
      editError={editError}
      width={detailContentWidth}
      editScope={editScope}
      paneFocused={focused}
      onActiveEditKeyChange={setActiveEditKey}
      onDraftLabelChange={updateDraftLabel}
      onDraftEnabledChange={updateDraftEnabled}
      onDraftLocalOnlyChange={updateDraftLocalOnly}
      onDraftAccountToggle={toggleDraftAccount}
      onDraftValueChange={updateDraftValue}
      onSaveEdit={saveCurrentEdit}
      onCancelEdit={cancelEdit}
    />
  );

  return (
    <Box flexDirection="column" flexGrow={1}>
      <Box height={bodyHeight} overflow="hidden">
        <DataTableStackView<BrokerProfileRow, BrokerColumn>
          focused={focused}
          detailOpen={adding || (detailOpen && !!selectedRow)}
          onBack={adding ? addFlow.leave : () => {
            cancelEdit();
            setDetailOpen(false);
          }}
          detailContent={detailContent}
          detailTitle={adding ? addFlow.title : selectedRow?.label}
          rootWidth={tableWidth}
          rootHeight={bodyHeight}
          selection={{
            kind: "index",
            selectedIndex,
            onChange: (index, row) => selectBrokerRow(index, row),
          }}
          onActivate={(row, index) => openSelectedDetail(index, row)}
          columns={columns}
          items={rows}
          sortColumnId={null}
          sortDirection="asc"
          getItemKey={(row) => row.id}
          renderCell={renderCell}
          // The same add the footer's a and the command bar start; as the state's first
          // action it also answers Enter.
          emptyContent={(
            <Box width="100%" paddingX={1} paddingY={1}>
              <EmptyState
                title={t("No broker profiles.")}
                actions={<Button label="Add Broker Account" onPress={startAdd} />}
              />
            </Box>
          )}
          emptyStateTitle={t("No broker profiles.")}
        />
      </Box>
    </Box>
  );
}

export const brokerManagerModule: PluginModule = {
  panes: [
    {
      id: "brokers",
      name: "Brokers",
      personalData: "account",
      icon: "B",
      component: BrokersPane,
      reportFreshness: { status: "not-a-feed", basis: "broker connections", local: true },
      defaultPosition: "right",
      defaultMode: "floating",
      utilityWindow: true,
      defaultFloatingSize: { width: 92, height: 24 },
      portableShare: {
        private: { title: true, params: true, settings: true, state: true },
      },
    },
  ],
  paneTemplates: [
    {
      id: "brokers-pane",
      paneId: "brokers",
      label: "Brokers",
      description: "Open broker profiles and connection status",
      keywords: ["broker", "brokers", "connection", "status"],
      shortcut: { prefix: "BR" },
      createInstance: () => ({ placement: "floating" }),
    },
  ],

  setup(ctx) {
    // Brokers whose connection the Gloom account holds; the backend lists them.
    ctx.registerBroker(createSignedInBrokerAdapter({ optInPersistence: ctx.persistence }));
    attachSignedInBrokerPersistence(ctx.persistence);
    // The app fetches the connector list; a CLI run and the desktop's Bun half read the saved one.
    if (getCurrentPluginTarget() !== "cli") void refreshSignedInBrokers();

    ctx.registerCommand({
      id: "open-brokers",
      label: "Open Brokers",
      description: "Manage broker profiles and connection status",
      keywords: ["broker", "brokers", "connection", "accounts", "sync"],
      category: "navigation",
      execute: () => {
        ctx.showPane("brokers");
      },
    });
  },

  dispose() {
    resetSignedInBrokerCatalog();
  },
};
