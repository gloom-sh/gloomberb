import { MISSING_VALUE } from "../../../../utils/format";
import { logFailure } from "../../../../utils/log-failure";
import { useCallback, useEffect, useId, useMemo, useReducer, useRef, useState, useSyncExternalStore } from "react";
import {
  Badge, Button, DataTableView, IconButton, PaneStatusBody, RatioBar, SegmentedControl, Notice, RowNote, SectionHeading, confirmDialog, usePaneFooter, usePaneNoticeFooter,
  type DataTableCell, type DataTableColumn, type SelectControl,
} from "../../../../components";
import { loadingErrorFooterInfo, usePaneRefreshKey } from "../../../../components/data-table/table-pane";
import { useRowNotes } from "../../../../components/ui/row-notes";
import { usePaneViewNavigation, useStripMarker } from "../../../../components/layout/pane/view-keys";
import { useAsyncResource } from "../../../../react/async-resource";
import { useShortcut } from "../../../../react/input";
import { usePaneVisible } from "../../../../state/app/activity";
import { colors } from "../../../../theme/colors";
import type { BrokerAdapter } from "../../../../types/broker";
import type { BrokerInstanceConfig } from "../../../../types/config";
import type { BrokerAccount, BrokerExecution, BrokerOrder, BrokerOrderType } from "../../../../types/trading";
import { Box, ScrollBox, Text, TextAttributes, useUiCapabilities } from "../../../../ui";
import { useDialog, useDialogState } from "../../../../ui/dialog";
import { BrokerTradingController, type BrokerOrderOutcome, type BrokerTradingContext } from "./controller";
import { usePluginAppActions } from "../../../runtime";
import { BrokerAccountPicker, accountModeLabel } from "./account-picker";
import { brokerOrderDone, brokerOrderKey, brokerOrderStatus, canChangeBrokerOrder, ticketEditingPriceStep, withLatestOrder, formatOrderPrice as price, formatOrderQuantity as quantity, isBuySide, loadBrokerOrdersSnapshot, openOrdersStatus, ordersNotAsked, ORDERS_UNREADABLE, type BrokerOrdersSnapshot } from "./orders-data";
import type { BrokerContractRef } from "../../../../types/instrument";
import { ticketOrderMatches } from "./chart-levels";
import { brokerOrderFeed, orderToastBody, useBrokerOrderFeed, useFeedOrderResult } from "./order-feed";
import { orderInstrumentLabel, strategyShape } from "./strategy";
import { stepNumber } from "../../../../components/ui/number-step";
import { ticketTypeName } from "./ticket-parts";
import { wrapTextLines } from "../../../../utils/text-wrap";
import { changesAlone, groupCancelLine, linkedOrderRows, linkRoleName, linkRoleShort, trailingText } from "./linked-orders";
import { errorMessage } from "../../../../utils/errors";

export interface BrokerOrdersViewProps {
  broker: BrokerAdapter;
  instance: BrokerInstanceConfig;
  accounts: BrokerAccount[];
  accountId?: string;
  onAccountChange: (accountId: string) => void;
  onModify: (order: BrokerOrder, edit?: { price: number; review: boolean }) => void;
  compact?: boolean;
  /** Docked: collapse the orders section beside the ticket. */
  onHide?: () => void;
  blocked?: boolean;
  onBusy?(busy: boolean): void;
  /** A cancel question is open in the drawer, whose buttons must stay in view. */
  onConfirming?(confirming: boolean): void;
  contract?: BrokerContractRef;
  onOrders?: (orders: BrokerOrder[]) => void;
  /** Compact: the rows it has to show, so the drawer can be as tall as its content. */
  onContentRows?: (rows: number) => void;
  latestOrder?: BrokerOrder;
  onBack?: () => void;
  width: number;
  height: number;
  focused: boolean;
  active?: boolean;
  initialSnapshot?: BrokerOrdersSnapshot;
}

const orderColumns: DataTableColumn[] = [
  { id: "symbol", label: "Symbol", width: 8, align: "left" }, { id: "side", label: "Side", width: 6, align: "left" },
  { id: "status", label: "Status", width: 16, align: "left" }, { id: "quantity", label: "Filled / Qty", width: 14, align: "right" },
  { id: "type", label: "Type", width: 4, align: "left" }, { id: "price", label: "Price", width: 8, align: "right" },
  { id: "age", label: "Age", width: 4, align: "right" }, { id: "actions", label: "", width: 14, align: "right", mayBeBlank: true },
];
const activityColumns: DataTableColumn[] = [
  { id: "symbol", label: "Symbol", width: 18, align: "left" }, { id: "side", label: "Side", width: 5, align: "left" },
  { id: "quantity", label: "Quantity", width: 12, align: "right" }, { id: "price", label: "Price", width: 12, align: "right" },
  { id: "fees", label: "Fees", width: 12, align: "right" }, { id: "age", label: "Age", width: 5, align: "right" },
];
/** An order's type, prices and time in force, as a cancellation names them: "Limit 336.50 · DAY", "Take profit, limit 345.00 · GTC". */
function orderTerms(order: BrokerOrder): string {
  if (order.orderType === "TRAIL") return `${trailingText(order, price)} · ${order.tif ?? "DAY"}`;
  const prices = order.orderType === "MKT" ? "" : order.orderType === "STP LMT" ? ` ${price(order.stopPrice)}, limit ${price(order.limitPrice)}` : ` ${price(order.limitPrice ?? order.stopPrice)}`;
  const role = order.linkRole && order.linkRole !== "entry" ? `${linkRoleName[order.linkRole]}, ` : "";
  return `${role}${role ? (ticketTypeName[order.orderType] ?? order.orderType).toLowerCase() : ticketTypeName[order.orderType] ?? order.orderType}${prices} · ${order.tif ?? "DAY"}`;
}

/** "TP", "SL", "Trail": what a one-line row says an order is beside its price. */
const rowTag = (order: BrokerOrder) => order.linkRole && order.linkRole !== "entry" ? linkRoleShort[order.linkRole] : order.orderType === "TRAIL" ? "Trail" : "";

/** A price as a row shows it: market, the limit or stop, or a trailing stop's trigger and distance. */
function orderPriceText(order: BrokerOrder): string {
  if (order.orderType === "MKT") return "Market";
  // Its trigger where the broker reports one, else its distance: the type column says it trails.
  if (order.orderType === "TRAIL") return order.stopPrice !== undefined ? price(order.stopPrice) : order.trailingPercent !== undefined ? `${quantity(order.trailingPercent)}%` : price(order.trailingAmount);
  return price(order.limitPrice ?? order.stopPrice);
}

function age(timestamp: number, now: number): string {
  if (!Number.isFinite(timestamp) || timestamp <= 0) return MISSING_VALUE;
  const seconds = Math.max(0, Math.floor((now - timestamp) / 1_000));
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h`;
  return `${Math.floor(seconds / 86400)}d`;
}

/**
 * What a cancel this view sent came to, said on the order's row while it is listed: `status` in STATUS (none keeps
 * the broker's own word, as when the order filled first), `text` under the table while the row is selected.
 */
interface OrderNote {
  text: string;
  status?: string;
  tone: "negative" | "warning";
}

/** The order's state as the broker reports it: a later one is newer news than a note about a cancel. */
const orderSignature = (order: BrokerOrder) => brokerOrderStatus(order.status);

function renderOrderCell(order: BrokerOrder, column: DataTableColumn, now: number, child = false, note: OrderNote | null = null): DataTableCell {
  const status = brokerOrderStatus(order.status);
  switch (column.id) {
    // A bracket's exits sit indented under their entry, named by what they do.
    case "symbol": return child && order.linkRole ? { text: linkRoleShort[order.linkRole], content: <Box paddingLeft={2}><Text fg={colors.textDim} wrapMode="none">{linkRoleShort[order.linkRole]}</Text></Box> }
      : { text: `${orderInstrumentLabel(order)}${order.linkRole && order.linkRole !== "entry" ? ` ${linkRoleShort[order.linkRole]}` : ""}`, attributes: TextAttributes.BOLD };
    case "status": {
      if (note?.status) return { text: note.status, content: <Badge label={note.status} tone={note.tone} /> };
      const tone = status === "Rejected" ? "negative" : status === "Filled" ? "positive" : ["UNKNOWN", "Pending cancel", "Partially filled"].includes(status) ? "warning" : "accent";
      return { text: status, content: <Badge label={status === "Partially filled" ? "Partial fill" : status} variant={status === "Working" ? "solid" : "subtle"} tone={tone} /> };
    }
    case "side": return { text: order.action, content: <Badge label={order.action} tone={order.action === "BUY" ? "marketUp" : "marketDown"} /> };
    case "quantity": return { text: `${quantity(order.filled)} / ${quantity(order.quantity)}`, content: <Box flexDirection="row" gap={1} alignItems="center" justifyContent="flex-end" width={column.width}>
      <RatioBar ratio={order.quantity > 0 ? order.filled / order.quantity : 0} width={4} color={order.filled > 0 ? colors.positive : colors.textMuted} track thickness={5} />
      <Text fg={colors.text} truncate wrapMode="none">{`${quantity(order.filled)} / ${quantity(order.quantity)}`}</Text>
    </Box> };
    case "type": return { text: order.orderType === "TRAIL" ? "TRL" : order.orderType };
    case "price": return { text: orderPriceText(order) };
    default: return { text: age(order.updatedAt, now), color: colors.textDim };
  }
}

const CANCEL_NOTE = "The order can still fill before cancellation is confirmed.";
/**
 * "Cancel Buy 1 SPY?" over "Limit 759.50 · DAY": which order, when two of the same size wait at different prices.
 * The terms keep a line of their own, so a narrow drawer never breaks a price across lines. Then what else of its
 * bracket or OCO pair goes with it (see groupCancelLine).
 */
function cancelLines(order: BrokerOrder | undefined, group?: string): string[] {
  return order ? [`Cancel ${order.action === "BUY" ? "Buy" : "Sell"} ${quantity(order.quantity)} ${orderInstrumentLabel(order)}?`, orderTerms(order), ...group ? [group] : []] : ["Cancel this order?"];
}

/** Until the broker takes a change, the order can be cancelled but not changed again. */
/** Cancel, not change: the broker has not taken the last change, or not yet acknowledged the order. */
const unsettled = (order: BrokerOrder) => ["Replacing", "Submitted"].includes(brokerOrderStatus(order.status));

/** A drawer row's state in a word: working is what an open order is, so it says nothing. */
function compactOrderState(order: BrokerOrder): string {
  const status = brokerOrderStatus(order.status);
  if (status === "Partially filled") return `${quantity(order.filled)}/${quantity(order.quantity)}`;
  return ({ Working: "", Submitted: "Sent", "Pending cancel": "Cancelling", UNKNOWN: "Unknown" } as Record<string, string>)[status] ?? status;
}

/**
 * One cell of a fill. Fees is the commission the broker reports, and a
 * commission of zero is a figure ("0.00 USD"). A fill owes one: a broker that
 * reports none, or reports it after the fill, sends the same absent
 * `commission` as one whose figure was lost, so the dash is never marked as
 * one that may be blank and a capture whose every fill has none fails on Fees.
 */
function renderExecutionCell(execution: BrokerExecution, column: DataTableColumn, now: number): DataTableCell {
  switch (column.id) {
    case "symbol": return { text: execution.contract.localSymbol || execution.contract.symbol };
    case "side": return { text: execution.side, content: <Badge label={execution.side} tone={isBuySide(execution.side) ? "marketUp" : "marketDown"} /> };
    case "quantity": return { text: quantity(execution.shares), value: execution.shares };
    case "price": return { text: price(execution.price), value: execution.price };
    case "fees": return { text: execution.commission === undefined ? MISSING_VALUE : `${price(execution.commission)} ${execution.commissionCurrency ?? ""}`.trim() };
    default: return { text: age(execution.time, now), color: colors.textDim };
  }
}

export function BrokerOrdersView({
  broker, instance, accounts, accountId, onAccountChange, onModify, onBack, onHide, width, height, focused,
  active = true, initialSnapshot, compact = false, contract, onOrders, onContentRows, blocked = false, onBusy, onConfirming, latestOrder,
}: BrokerOrdersViewProps) {
  const [view, setView] = useState<"open" | "activity">("open");
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const selectedKeyRef = useRef<string | null>(null);
  const [priceEdit, setPriceEdit] = useState<{ key: string; value: string }>();
  const priceEditRef = useRef(priceEdit); priceEditRef.current = priceEdit;
  const [keepOrder, setKeepOrder] = useState(false);
  const [inlineCancel, setInlineCancel] = useState(false);
  const [, connectionChanged] = useReducer((value: number) => value + 1, 0);
  const native = useUiCapabilities().nativePaneChrome;
  const dialog = useDialog();
  const dialogOpen = useDialogState((state) => state.isOpen);
  const accountControl = useRef<SelectControl>(null);
  const keyboardScope = `broker-orders:${useId()}`;
  const visible = usePaneVisible();
  const account = accounts.find((item) => item.accountId === accountId);
  const connection = broker.getStatus?.(instance) ?? { state: "disconnected" as const, updatedAt: 0 };
  const context = useRef<BrokerTradingContext>({ adapter: broker, instance, accounts, accountId, connection });
  context.current = { adapter: broker, instance, accounts, accountId, connection };
  const { notify } = usePluginAppActions();
  // What a refused cancel came to, said once (see `report` below).
  const onOutcome = useRef<(outcome: BrokerOrderOutcome) => void>(() => {});
  const controller = useMemo(() => new BrokerTradingController({ getContext: () => context.current, onOutcome: (outcome) => onOutcome.current(outcome) }), [broker, instance.id]);
  const trading = useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getSnapshot);
  useEffect(() => () => controller.dispose(), [controller]);
  useEffect(() => { controller.syncContext(); }, [controller, instance, accountId, accounts, connection.state, connection.canTrade]);
  useEffect(() => broker.subscribeStatus?.(instance, connectionChanged), [broker, instance]);

  const canRead = active && !!account && connection.state === "connected";
  // Open orders come from the app's order feed, which the broker's pushes or polling keep current; activity is read here.
  const feed = useBrokerOrderFeed(broker, instance, canRead);
  const loader = useCallback(() => loadBrokerOrdersSnapshot(broker, instance, accountId!, undefined, { orders: [], failed: false }), [broker, instance, accountId]);
  const resource = useAsyncResource(canRead ? loader : null, { initialData: () => initialSnapshot && initialSnapshot.accountId === accountId && initialSnapshot.brokerInstanceId === instance.id ? initialSnapshot : null });
  const reload = resource.reload;
  // A new fill is new activity.
  const fillsSeen = useRef(feed.fills);
  useEffect(() => {
    if (feed.fills === fillsSeen.current) return;
    fillsSeen.current = feed.fills;
    if (canRead) reload();
  }, [feed.fills, canRead, reload]);
  // A cancel this view sent follows the order feed, and is asked for every 15 seconds without pushed changes or while
  // its outcome is unknown, which only the broker's answer settles. The fills and the end toast from the feed.
  useFeedOrderResult(feed, instance.id, trading.result, controller.applyOrderUpdate);
  const unknown = trading.result?.status.toUpperCase() === "UNKNOWN";
  useEffect(() => {
    if (!canRead || !visible || (feed.live && !unknown) || !trading.result || brokerOrderDone(trading.result.status)) return;
    const timer = setInterval(() => { void controller.refreshResult().catch(logFailure("broker-trading.orders", "Poll cancelled broker order failed")); }, 15_000);
    return () => clearInterval(timer);
  }, [canRead, visible, feed.live, unknown, trading.result, controller]);
  const refresh = useCallback(() => {
    void controller.refreshResult().catch(logFailure("broker-trading.orders", "Refresh broker order result failed"));
    brokerOrderFeed.refresh(instance.id);
    reload();
  }, [controller, reload, instance.id]);
  usePaneRefreshKey(refresh, { focused, enabled: active && !!account });

  const snapshot = useMemo((): BrokerOrdersSnapshot | null => {
    const data = resource.data;
    if (!data) return null;
    // Orders that ended moments ago stay in: they say what became of an order shown as working.
    const orders = feed.orders.filter((order) => order.accountId === accountId
      && (!order.brokerInstanceId || order.brokerInstanceId === instance.id) && (!order.contract.brokerInstanceId || order.contract.brokerInstanceId === instance.id));
    return { ...data, orders };
  }, [resource.data, feed.orders, accountId, instance.id]);
  const reconciledRows = useMemo(() => {
    let source = snapshot && snapshot.accountId === accountId && snapshot.brokerInstanceId === instance.id
      ? snapshot.orders.filter((order) => !contract || ticketOrderMatches(order, contract, instance.id, accountId)) : [];
    if (latestOrder && latestOrder.accountId === accountId && (!contract || ticketOrderMatches(latestOrder, contract, instance.id, accountId))) source = withLatestOrder(source, latestOrder);
    const result = trading.result;
    if (!result || result.accountId !== accountId || contract && !ticketOrderMatches(result, contract, instance.id, accountId)) return source;
    const status = brokerOrderStatus(result.status);
    const pending = ["UNKNOWN", "Pending cancel"].includes(status);
    if (!pending && !brokerOrderDone(status)) return source;
    const key = brokerOrderKey(result);
    return source.some((order) => brokerOrderKey(order) === key)
      ? source.map((order) => brokerOrderKey(order) === key ? result : order) : pending ? [result, ...source] : source;
  }, [snapshot, trading.result, accountId, instance.id, contract, latestOrder]);
  // Keep terminal acknowledgements in the projection even after hiding their rows.
  // The full list shows an order that ended only when it is the one this view just acted on.
  // A bracket's or OCO pair's orders list together, the entry first.
  const linkedRows = useMemo(() => linkedOrderRows(reconciledRows.filter((order) => !brokerOrderDone(order.status)
    || (!compact && !!trading.result && brokerOrderKey(order) === brokerOrderKey(trading.result)))), [compact, reconciledRows, trading.result]);
  const rows = useMemo(() => linkedRows.map((row) => row.order), [linkedRows]);
  const notes = useRowNotes<BrokerOrder, OrderNote>(rows, { key: brokerOrderKey, signature: orderSignature });
  const setNote = notes.setNote;
  const rowsRef = useRef(rows); rowsRef.current = rows;
  const reconciledRowsRef = useRef(reconciledRows); reconciledRowsRef.current = reconciledRows;
  /**
   * What a cancel came to goes on the order's row while the list shows it as it now reads (the full list keeps the
   * order this view acted on after it ended, the drawer only open ones), and in a toast once it has left.
   */
  const report = useCallback((order: BrokerOrder, note: OrderNote, toast: { type: "info" | "error"; title?: string; body: string }) => {
    const key = brokerOrderKey(order);
    if (rowsRef.current.some((row) => brokerOrderKey(row) === key) && (!compact || !brokerOrderDone(order.status))) setNote(key, note);
    else notify(toast);
  }, [compact, notify, setNote]);
  // The order feed records a refused cancel quietly and reads the list again.
  onOutcome.current = (outcome) => {
    brokerOrderFeed.note(instance.id, outcome.order);
    brokerOrderFeed.refresh(instance.id);
    // An order that ended first keeps the broker's word in STATUS (Filled); one that stands says the cancel was refused.
    report(outcome.order, { text: outcome.title, status: brokerOrderDone(outcome.order.status) ? undefined : "Cancel refused", tone: outcome.type === "error" ? "negative" : "warning" },
      { type: outcome.type, title: outcome.title, body: orderToastBody(outcome.order) });
  };
  const failed = useCallback((order: BrokerOrder, error: unknown) => {
    const text = errorMessage(error, "Cancellation could not be confirmed.");
    report(order, { text, status: "Cancel failed", tone: "negative" }, { type: "error", body: text });
    // A cancel that never went out leaves its question, so the row and what became of it show again.
    setInlineCancel(false);
    if (controller.getSnapshot().phase === "cancel-review") {
      void controller.confirmCancel(false).catch(() => { /* Intentional ignore: the cancel already failed and its row says why. */ });
    }
  }, [controller, report]);
  /** The note on a row, or the outcome of its cancel the broker has not confirmed yet. */
  const noteFor = useCallback((order: BrokerOrder): OrderNote | null => notes.noteFor(order)
    ?? (trading.error && trading.result && brokerOrderKey(trading.result) === brokerOrderKey(order) ? { text: trading.error, tone: "warning" } : null), [notes, trading.error, trading.result]);
  const childKeys = useMemo(() => new Set(linkedRows.filter((row) => row.child).map((row) => brokerOrderKey(row.order))), [linkedRows]);
  useEffect(() => { onOrders?.(reconciledRows); }, [reconciledRows, onOrders]);
  // Only an order the trader chose is selected: c, m and Enter never fall back to another row.
  const selected = rows.find((order) => brokerOrderKey(order) === selectedKey);
  // A selected order that leaves the list (filled, cancelled, gone on a refresh) clears the selection.
  useEffect(() => {
    if (selectedKeyRef.current === null || rows.some((order) => brokerOrderKey(order) === selectedKeyRef.current)) return;
    selectedKeyRef.current = null; setSelectedKey(null); setPriceEdit(undefined);
  }, [rows]);
  const capabilities = broker.getTradingCapabilities?.(instance, selected?.contract);
  const ownBusy = trading.phase === "cancelling" || trading.phase === "cancel-review";
  useEffect(() => { onBusy?.(ownBusy); }, [ownBusy, onBusy]);
  useEffect(() => { onConfirming?.(trading.phase === "cancel-review"); }, [trading.phase, onConfirming]);
  const busy = ownBusy || blocked;
  const changeable = !!selected && canRead && capabilities?.enabled === true && canChangeBrokerOrder(selected) && !busy;
  const canModify = changeable && !unsettled(selected) && !!broker.modifyOrder && capabilities?.modify === true && changesAlone(selected, capabilities);
  const canCancel = changeable && !!broker.cancelOrder && capabilities?.cancel === true;
  const modifyOrder = useCallback((order: BrokerOrder) => {
    const capability = broker.getTradingCapabilities?.(instance, order.contract);
    if (!canRead || busy || !broker.modifyOrder || !capability?.enabled || !capability.modify || !changesAlone(order, capability) || !canChangeBrokerOrder(order)) return;
    setNote(brokerOrderKey(order), null);
    onModify(order);
  }, [broker, instance, canRead, busy, onModify, setNote]);
  const modify = useCallback(() => { const order = rows.find((row) => brokerOrderKey(row) === selectedKeyRef.current); if (order) modifyOrder(order); }, [rows, modifyOrder]);
  const cancelOrder = useCallback(async (order: BrokerOrder) => {
    const capability = broker.getTradingCapabilities?.(instance, order.contract);
    if (!account || !canRead || busy || !broker.cancelOrder || !capability?.enabled || !capability.cancel || !canChangeBrokerOrder(order)) return;
    // The order acted on is the one chosen, so what the cancel comes to shows for it; the last one's goes.
    const key = brokerOrderKey(order);
    selectedKeyRef.current = key; setSelectedKey(key);
    setNote(key, null);
    try {
      controller.requestCancel(order);
      if (compact) { setInlineCancel(true); setKeepOrder(false); return; }
      const group = groupCancelLine(order, reconciledRowsRef.current, capability);
      const confirmed = await confirmDialog(dialog, {
        title: `Cancel ${orderInstrumentLabel(order)} order?`,
        body: [`${order.action} ${quantity(order.quantity)} ${orderInstrumentLabel(order)}, ${orderTerms(order)}. ${quantity(order.remaining)} remaining.`,
          ...group ? [group] : [], `${broker.name} ${accountModeLabel(account?.tradingMode)} · ${account.name}`],
        confirmLabel: "Cancel order", cancelLabel: "Keep order", confirmVariant: "danger",
      });
      await controller.confirmCancel(confirmed);
      if (confirmed) {
        if (controller.getSnapshot().result?.status === "PENDING_CANCEL") await controller.refreshResult().catch(logFailure("broker-trading.orders", "Read pending broker cancellation failed"));
        brokerOrderFeed.refresh(instance.id);
      }
    } catch (error) {
      failed(order, error);
    }
  }, [account, canRead, busy, broker, instance, controller, dialog, compact, failed, setNote]);
  const cancel = useCallback(() => { const order = rows.find((row) => brokerOrderKey(row) === selectedKeyRef.current); return order ? cancelOrder(order) : Promise.resolve(); }, [rows, cancelOrder]);
  const confirmInline = async (confirmed: boolean) => {
    const order = controller.getSnapshot().cancelOrder;
    if (controller.getSnapshot().phase !== "cancel-review" || !order) return;
    try { await controller.confirmCancel(confirmed); setInlineCancel(false); if (confirmed) brokerOrderFeed.refresh(instance.id); }
    catch (failure) { failed(order, failure); }
  };
  useShortcut((event) => {
    if (event.defaultPrevented || event.propagationStopped || event.targetEditable || event.ctrl || event.meta || event.alt || event.super) return;
    if (inlineCancel && trading.phase === "cancel-review") {
      if (event.name === "tab") { event.preventDefault(); event.stopPropagation(); setKeepOrder((value) => !value); }
      else if (event.name === "escape" || event.name === "return" || event.name === "enter") {
        event.preventDefault(); event.stopPropagation();
        if (!event.repeat) void confirmInline(event.name !== "escape" && !keepOrder);
      }
      return;
    }
    if (event.shift || busy) return;
    // With nothing chosen, j starts at the first order and k at the last (the arrows too, in the table).
    const starts = event.name === "j" || event.name === "k" || !compact && (event.name === "down" || event.name === "up");
    if (view === "open" && rows.length && starts && !rows.some((row) => brokerOrderKey(row) === selectedKeyRef.current)) {
      event.preventDefault(); event.stopPropagation();
      selectedKeyRef.current = brokerOrderKey(rows[event.name === "j" || event.name === "down" ? 0 : rows.length - 1]!);
      setSelectedKey(selectedKeyRef.current); setPriceEdit(undefined);
      return;
    }
    if (compact && view === "open" && rows.length && ["j", "k", "up", "down", "return", "enter"].includes(event.name ?? "")) {
      event.preventDefault(); event.stopPropagation();
      const index = rows.findIndex((row) => brokerOrderKey(row) === selectedKeyRef.current);
      const order = rows[index];
      if (event.name === "j" || event.name === "k") {
        const next = rows[(index + (event.name === "j" ? 1 : rows.length - 1)) % rows.length]!;
        selectedKeyRef.current = brokerOrderKey(next); setSelectedKey(selectedKeyRef.current); setPriceEdit(undefined);
      } else if (!order) {
        // The arrows and Enter act on a chosen order only.
      } else if ((event.name === "up" || event.name === "down") && canModify && order.orderType !== "MKT" && order.orderType !== "TRAIL") {
        const key = brokerOrderKey(order);
        const current = priceEditRef.current?.key === key ? priceEditRef.current.value : String(order.limitPrice ?? order.stopPrice ?? "");
        const caps = broker.getTradingCapabilities?.(instance, order.contract, order.orderType as BrokerOrderType);
        const step = caps?.priceStep ?? ticketEditingPriceStep(Number(current) || undefined, caps?.priceDecimals);
        const value = stepNumber(current, event.name === "up" ? 1 : -1, step, step);
        if (value !== undefined) { priceEditRef.current = { key, value }; setPriceEdit(priceEditRef.current); }
      } else if ((event.name === "enter" || event.name === "return") && !event.repeat && canModify) {
        const edit = priceEditRef.current;
        if (edit?.key === brokerOrderKey(order)) { onModify(order, { price: Number(edit.value), review: true }); setPriceEdit(undefined); }
        else modifyOrder(order);
      }
      return;
    }
    const invoke = event.name === "a" && !compact ? () => accountControl.current?.open()
      : event.name === "v" && account ? () => setView(view === "open" ? "activity" : "open")
        : event.name === "m" && view === "open" && canModify ? modify
          : event.name === "c" && view === "open" && canCancel ? () => { void cancel(); }
            : event.name === "r" && account ? refresh
              : event.name === "escape" && onBack ? onBack : undefined;
    if (!invoke) return;
    event.preventDefault(); event.stopPropagation();
    // A held key acts once, so a repeat never opens a second cancel or change.
    if (!event.repeat) invoke();
  }, { enabled: focused && active && !dialogOpen, phase: "before", scope: keyboardScope });

  // An unconfirmed cancel is its order's, and said on its row while that is listed.
  const resultListed = !!trading.result && rows.some((order) => brokerOrderKey(order) === brokerOrderKey(trading.result!));
  const status = connection.state !== "connected" ? "Broker disconnected" : (resultListed ? null : trading.error) ?? resource.error
    ?? (capabilities?.enabled === false ? capabilities.disabledReason ?? "Trading is off" : null);
  // The open list has no detail (Enter changes the order), so the chosen order's note shows in full under it.
  const selectedNote = view === "open" && selected ? noteFor(selected) : null;
  const notAsked = ordersNotAsked(!!account, canRead);
  const ordersFailed = canRead && feed.failed || !!snapshot?.errors.includes(ORDERS_UNREADABLE);
  const openOrders = openOrdersStatus({ loaded: !canRead || feed.loaded, failed: ordersFailed }, {
    reads: !!broker.listOpenOrders, listed: rows.length, empty: compact ? "No open orders for this ticker." : "No open orders in this account." });
  const activityErrors = (snapshot?.errors ?? []).filter((error) => error !== ORDERS_UNREADABLE);
  const errors = [...(ordersFailed ? [ORDERS_UNREADABLE] : []), ...activityErrors];
  usePaneNoticeFooter({ registrationId: "broker-orders-notices", focused, enabled: active, notices: [...activityErrors, ...(snapshot?.notes ?? [])] });
  usePaneFooter("broker-orders", () => active ? {
    // Orders that cannot be read or sent are the reader's to act on, so they are said in the row.
    info: [
      ...loadingErrorFooterInfo(resource.loading || openOrders.loading || trading.phase === "cancelling", status)
        .map((segment) => (segment.id === "error" ? { ...segment, inWords: "act-now" as const } : segment)),
      ...openOrders.footer,
    ],
    hints: busy ? inlineCancel && trading.phase === "cancel-review" ? [
      { id: "cancel-confirm", key: "Enter", label: keepOrder ? "Keep order" : "Cancel order" },
      { id: "cancel-back", key: "Esc", label: "Back" },
    ] : [] : [
      ...(view === "open" && selected ? [
        ...(canModify ? [{ id: "modify-order", key: "m", label: "odify", onPress: modify }] : []),
        ...(canCancel ? [{ id: "cancel-order", key: "c", label: "ancel", onPress: () => { void cancel(); } }] : []),
      ] : []),
      ...(compact ? [] : [{ id: "account", key: "a", label: "ccount", onPress: () => accountControl.current?.open() }]),
      ...(account ? [
        { id: "view", key: "v", label: view === "open" ? "Activity" : "Open orders", onPress: () => setView(view === "open" ? "activity" : "open") },
        { id: "refresh", key: "r", label: "efresh", onPress: refresh },
        ...(view === "open" ? [{ id: "navigate", key: compact ? "j/k" : "↑↓", label: compact ? "Rows · ↑↓ Price · Enter Review" : "j/k Rows" }] : []),
      ] : []),
      ...(onBack ? [{ id: "back", key: "Esc", label: "Ticket", onPress: onBack }] : []),
    ],
  } : null, [active, resource.loading, openOrders.loading, ordersFailed, rows.length > 0, trading.phase, status, view, selected, canModify, canCancel, modify, cancel, busy, account, onBack, refresh, compact, keepOrder, inlineCancel]);
  const now = resource.updatedAt ?? Date.now();
  const summaries = snapshot?.executionKind === "order-summaries";
  const viewOptions = [{ value: "open", label: "Open orders" }, { value: "activity", label: summaries ? "Order summaries" : "Activity" }];
  const selectView = (value: string) => setView(value === "activity" ? "activity" : "open");
  const viewMarker = useStripMarker(usePaneViewNavigation(active ? {
    options: viewOptions, value: view, onChange: selectView, label: "Orders View",
  } : null, "view", { focused: focused && !busy && !dialogOpen, picker: true }));
  const executions = (snapshot?.executions ?? []).filter((execution) => !compact || !contract || ticketOrderMatches(execution, contract, instance.id, accountId));
  // Confirming a cancel takes a question, its wrapped note and the two buttons (the note's width is allowed some slack).
  // One of a bracket or OCO pair the broker cancels together says what else goes.
  const cancelGroup = trading.cancelOrder ? groupCancelLine(trading.cancelOrder, reconciledRows, broker.getTradingCapabilities?.(instance, trading.cancelOrder.contract)) : undefined;
  const contentRows = trading.phase === "cancel-review" ? 1 + [...cancelLines(trading.cancelOrder, cancelGroup), CANCEL_NOTE]
    .reduce((rows, text) => rows + Math.max(1, wrapTextLines(text, Math.max(12, width - 6)).length), 0)
    : (view === "open" ? rows.length : executions.length) + errors.length
      + (selectedNote ? wrapTextLines(selectedNote.text, Math.max(12, width - 2)).length : 0);
  useEffect(() => { if (compact) onContentRows?.(contentRows); }, [compact, contentRows, onContentRows]);


  // Docked on the desktop, the drawer fills what the ticket above leaves it.
  if (compact || inlineCancel && trading.phase === "cancel-review") return <Box width={width} height={compact && native ? "100%" : height} flexDirection="column" overflow="hidden"
    border={native ? undefined : ["top"]} borderColor={colors.border} style={native ? { borderTop: `1px solid ${colors.border}` } : undefined}>
    <Box flexDirection="row" paddingX={1} alignItems="center" justifyContent="space-between" flexShrink={0}>
      <SectionHeading title={view === "open" ? `Open orders (${rows.length})` : summaries ? "Order summaries" : "Activity"} />
      <Box flexDirection="row" alignItems="center" gap={native ? 0.5 : 0}>
        <Button label={view === "open" ? "Show activity" : "Show open orders"} displayLabel={view === "open" ? "Activity" : "Open"} variant="plain" compact disabled={busy} onPress={() => setView(view === "open" ? "activity" : "open")} />
        {onHide ? <IconButton icon="close" label="Hide open orders" shortcut="o" onPress={onHide} /> : null}
      </Box>
    </Box>
    {trading.phase === "cancel-review" ? <Box flexDirection="column" paddingX={1} gap={native ? 0.5 : 0}>
      {cancelLines(trading.cancelOrder, cancelGroup).map((line, index) => <Text key={index} fg={index ? colors.text : colors.textBright} wrapText>{line}</Text>)}
      <Text fg={colors.textDim} wrapText>{CANCEL_NOTE}</Text>
      <Box flexDirection="row" gap={1}>
        <Button label="Cancel order" variant="primary" tone="negative" active={!keepOrder} onPress={() => { void confirmInline(true); }} />
        <Button label="Keep order" variant="quiet" active={keepOrder} onPress={() => { void confirmInline(false); }} />
      </Box>
    </Box> : <ScrollBox flexGrow={1} scrollY>
      {errors.map((error) => <Notice key={error} tone="negative">{error}</Notice>)}
      {view === "open" ? rows.map((order) => {
        const key = brokerOrderKey(order), picked = selected === order;
        const allowed = broker.getTradingCapabilities?.(instance, order.contract);
        const disabled = !canRead || busy || !allowed?.enabled || !canChangeBrokerOrder(order);
        const state = brokerOrderStatus(order.status);
        const note = noteFor(order);
        // Enter and c act on the chosen order only, so only its icons name them.
        const keysHere = picked && focused && active && !dialogOpen;
        // One line: side and size, price, state, then edit and cancel as icons.
        return <Box key={key} position="relative" flexDirection="row" alignItems="center" gap={1} paddingLeft={1} height={native ? 1.6 : 1} backgroundColor={picked ? colors.panel : undefined}>
          {picked ? <Box position="absolute" left={0} top={0} width={1} height="100%" backgroundColor={focused ? colors.borderFocused : colors.border} style={native ? { width: 2 } : undefined} /> : null}
          <Box flexGrow={1} minWidth={0}>
            <Button label={`${order.action} ${quantity(order.quantity)} ${orderInstrumentLabel(order)}, ${state}`} width={native ? undefined : Math.max(10, width - 9)}
              active={focused && picked} variant="quiet" flush onPress={() => { selectedKeyRef.current = key; setSelectedKey(key); setPriceEdit(undefined); }}>
              <Box flexDirection="row" gap={1} alignItems="center" width="100%">
                <Text fg={order.action === "BUY" ? colors.marketUp : colors.marketDown} attributes={TextAttributes.BOLD} flexShrink={0}>{`${order.action === "BUY" ? "Buy" : "Sell"} ${quantity(order.quantity)}`}</Text>
                {/* The drawer is the ticker's: a spread names its shape, the stock needs no name. */}
                {order.legs?.length ? <Text fg={colors.text} truncate wrapMode="none" flexShrink={1} minWidth={0}>{strategyShape(order.legs)}</Text> : null}
                {/* A bracket's exit or an OCO order says which it is; a trailing stop that it trails. */}
                {rowTag(order) ? <Text fg={colors.textDim} flexShrink={0}>{rowTag(order)}</Text> : null}
                <Text fg={colors.text} selectable flexShrink={0}>{priceEdit?.key === key ? `→ ${priceEdit.value}` : order.orderType === "MKT" ? "Mkt" : order.orderType === "TRAIL" ? orderPriceText(order) : price(order.limitPrice ?? order.stopPrice)}</Text>
                <Text fg={note?.status && note.tone === "negative" ? colors.negative : colors.warning} truncate wrapMode="none" flexShrink={1} minWidth={0}>{note?.status ?? compactOrderState(order)}</Text>
              </Box>
            </Button>
          </Box>
          <Box flexDirection="row" flexShrink={0}>
            <IconButton icon="edit" label="Modify order" shortcut={keysHere ? "Enter" : undefined} disabled={disabled || unsettled(order) || !broker.modifyOrder || !allowed?.modify || !changesAlone(order, allowed)} onPress={() => modifyOrder(order)} />
            <IconButton icon="close" label="Cancel order" shortcut={keysHere ? "c" : undefined} color={colors.negative} disabled={disabled || !broker.cancelOrder || !allowed?.cancel} onPress={() => { void cancelOrder(order); }} />
          </Box>
        </Box>;
      }) : executions.map((execution) => <Box key={execution.execId} paddingX={1} height={native ? 1.6 : 1} flexDirection="row" alignItems="center">
        <Text selectable>{`${execution.side} ${quantity(execution.shares)} @ ${price(execution.price)}`}</Text>
      </Box>)}
      {selectedNote ? <Box paddingX={1}><Notice tone={selectedNote.tone}>{selectedNote.text}</Notice></Box> : null}
      {notAsked && !(view === "open" ? rows : executions).length ? <Box paddingX={1}><Text fg={colors.textDim}>{notAsked}</Text></Box> : null}
      {!notAsked && !resource.loading && (view === "open" ? !ordersFailed && !openOrders.loading && !rows.length : !activityErrors.length && !executions.length) ? <Box paddingX={1}><Text fg={colors.textDim}>{view === "open" ? openOrders.empty : "No recent activity."}</Text></Box> : null}
    </ScrollBox>}
  </Box>;
  return <Box width={width} height={height} flexDirection="column" overflow="hidden">
    <Box flexDirection="row" alignItems="center" gap={1} paddingX={1} height={2}>
      <Box flexGrow={1} minWidth={0}>
        <BrokerAccountPicker accounts={accounts.map((item) => ({ value: item.accountId, label: item.name, profileLabel: instance.label || broker.name, tradingMode: item.tradingMode }))}
          value={accountId} onChange={onAccountChange} controlRef={accountControl} disabled={busy} width={Math.max(16, Math.min(42, width - (summaries ? 49 : 43)))} />
      </Box>
      {account && <Badge label={accountModeLabel(account?.tradingMode)} tone={account.tradingMode === "simulation" ? "accent" : "negative"} />}
      <SegmentedControl accessibleLabel="Orders View" value={view} options={viewOptions} onChange={selectView} marker={viewMarker} />
    </Box>
    <PaneStatusBody subject="orders" loading={canRead && (resource.loading && !snapshot || view === "open" && openOrders.loading)} error={!snapshot ? resource.error : null}
      empty={!!notAsked} emptyTitle={notAsked ?? undefined}>
      {view === "open" ? <DataTableView<BrokerOrder> rootWidth={width} rootHeight={Math.max(2, height - 2)} focused={focused && !busy && !dialogOpen}
        columns={orderColumns} items={rows} sortColumnId={null} sortDirection="desc" getItemKey={brokerOrderKey} renderCell={(order, column) => {
          if (column.id !== "actions") return renderOrderCell(order, column, now, childKeys.has(brokerOrderKey(order)), noteFor(order));
          if (brokerOrderDone(order.status)) return { text: "" };
          const allowed = broker.getTradingCapabilities?.(instance, order.contract);
          const disabled = !canRead || busy || !allowed?.enabled || !canChangeBrokerOrder(order);
          return { text: "Modify Cancel", content: <Box flexDirection="row" gap={1} justifyContent="flex-end" width={column.width}>
            <Button label="Modify" compact variant="secondary" disabled={disabled || unsettled(order) || !broker.modifyOrder || !allowed?.modify || !changesAlone(order, allowed)} onPress={() => modifyOrder(order)} stopPropagation />
            <Button label="Cancel" compact variant="secondary" disabled={disabled || !broker.cancelOrder || !allowed?.cancel} onPress={() => { void cancelOrder(order); }} stopPropagation />
          </Box> };
        }}
        selection={{ kind: "id", selectedId: selected ? brokerOrderKey(selected) : "", getId: brokerOrderKey, onChange: (key) => { selectedKeyRef.current = key; setSelectedKey(key); } }}
        onActivate={modifyOrder} selectedTextOverridesCellColor emptyStateTitle={openOrders.empty}
        rootAfter={selectedNote ? <RowNote tone={selectedNote.tone}>{selectedNote.text}</RowNote> : undefined} />
        : <DataTableView<BrokerExecution> rootWidth={width} rootHeight={Math.max(2, height - 2)} focused={focused && !dialogOpen}
          columns={activityColumns.map((column) => column.id === "quantity" && summaries ? { ...column, label: "Cumulative qty" } : column)}
          items={snapshot?.executions ?? []} sortColumnId={null} sortDirection="desc" getItemKey={(execution) => execution.execId}
          renderCell={(execution, column) => renderExecutionCell(execution, column, now)} selection={{ kind: "none" }}
          emptyStateTitle={activityErrors[0] ?? "No recent activity in this account."} />}
    </PaneStatusBody>
  </Box>;
}
