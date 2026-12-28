import { useAppLanguage } from "../../../../i18n/react";
import { ticketText } from "./display";
import { logFailure } from "../../../../utils/log-failure";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { isPlainKey } from "../../../../utils/keyboard";
import { Button, EmptyState, Notice, PaneFooterScope, PaneStatusBody, SelectButton, confirmDialog, usePaneFooter, usePaneMenuItems, type SelectControl } from "../../../../components";
import { startBrokerAdd } from "../broker-manager/add-request";
import { t } from "../../../../i18n";
import { useShortcut } from "../../../../react/input";
import { useDialog, useDialogState } from "../../../../ui/dialog";
import { usePaneRefreshKey } from "../../../../components/data-table/table-pane";
import { usePaneVisible } from "../../../../state/app/activity";
import { useAppGetState, usePaneAppConfig, usePaneStateValue } from "../../../../state/app/context";
import { usePaneTickerIdentity } from "../../../../state/hooks/pane-ticker";
import type { BrokerAdapter } from "../../../../types/broker";
import type { BrokerInstanceConfig } from "../../../../types/config";
import type { BrokerContractRef } from "../../../../types/instrument";
import type { PaneProps, TickerResearchTabProps } from "../../../../types/plugin";
import type { BrokerAccount, BrokerOrder, BrokerOrderRequest } from "../../../../types/trading";
import { Box, useUiCapabilities } from "../../../../ui";
import { brokerRateLimitBackoffMs, isBrokerRateLimitedError } from "../../../../brokers/rate-limit";
import { accountsShownFor } from "../../../../brokers/broker-portfolio-sync";
import { usePluginAppActions, usePluginBrokerActions } from "../../../runtime";
import { BrokerTradingController, TicketValidationError, type BrokerOrderOutcome } from "./controller";
import { takeTradeIntent } from "./command";
import { BrokerAccountPicker } from "./account-picker";
import { BrokerOrdersView } from "./orders";
import { brokerOrderDone, brokerOrderKey, brokerOrderStatus } from "./orders-data";
import { brokerOrderFeed, orderToastBody, useBrokerOrderFeed, useFeedOrderResult } from "./order-feed";
import { isStrategyOrder, orderInstrumentLabel } from "./strategy";
import {
  availableTicketPosition, buildTicketAccountChoices, chooseTicketAccount, editTicketDraft, newStrategyDraft, newTicketDraft, quickTicketQuantity,
  resolveTicketContract, subscribeTradingStatus, ticketAccountChoiceKey, ticketPositionContext, type ProfileAccountChoice, type TicketPositionSnapshot,
} from "./pane-model";
import { BrokerTicketView, type TicketAction, type TicketField } from "./ticket";
import { chartPriceOnTick, orderLevelTarget, orderLineMoves, TICKET_LEVEL_FIELDS, ticketChartLevels, ticketLineOrders, ticketOrderMatches } from "./chart-levels";
import { accountTradingCapabilities } from "./linked-orders";
import { useResearchTrading } from "../../shared/research-trading";
import { useThemeColors } from "../../../../theme/theme-context";

/**
 * The ticket talks to the selected broker directly, never to the market router:
 * its quotes come from the broker's own stream (or, without one, its quote
 * request every 15 seconds) and its orders from the app's order feed.
 */
function ProfileTicket({ broker, instance, contract, width, height, focused, ordersFirst = false, accountChoices, selectedAccountId, onChooseProfileAccount, allowAutoAccount = true, onCapture, docked = false, onClose }: {
  broker: BrokerAdapter; instance: BrokerInstanceConfig; contract: BrokerContractRef;
  width: number; height: number; focused: boolean; ordersFirst?: boolean;
  accountChoices?: ProfileAccountChoice[]; selectedAccountId?: string;
  onChooseProfileAccount?: (choice: ProfileAccountChoice) => void; allowAutoAccount?: boolean;
  onCapture?: (capturing: boolean) => void; docked?: boolean; onClose?: () => void;
}) {
  const trade = useResearchTrading();
  const publish = trade?.publish;
  const colors = useThemeColors();
  const native = useUiCapabilities().nativePaneChrome;
  const [ticketContentHeight, setTicketContentHeight] = useState<number>();
  const [openOrders, setOpenOrders] = useState<BrokerOrder[]>([]);
  const visible = usePaneVisible();
  const getState = useAppGetState();
  const { updateBrokerInstance, getBrokerAdapter } = usePluginBrokerActions();
  const { notify } = usePluginAppActions();
  const [accounts, setAccounts] = useState<BrokerAccount[]>([]);
  const [positions, setPositions] = useState<TicketPositionSnapshot>();
  const [accountId, setAccountId] = useState<string | undefined>(selectedAccountId);
  const [page, setPage] = useState<"ticket" | "enable" | "orders">(ordersFirst ? "orders" : "ticket");
  const language = useAppLanguage();
  const [error, setError] = useState<string | TicketValidationError>();
  const [typed, setTyped] = useState("");
  const [statusVersion, setStatusVersion] = useState(0);
  const [defaultPriceLabel, setDefaultPriceLabel] = useState<string>();
  const [tradeIntent, setTradeIntent] = usePaneStateValue<string | null>("brokerTradeIntent", null);
  const [focusRevision, setFocusRevision] = useState(0);
  // A change made on the chart leaves the ticket on Review: its next step. Its own counter, so a chart nudge moves
  // the focus without asking for the quote again, as a new order does.
  const [focusReview, setFocusReview] = useState(false);
  const [chartFocusRevision, setChartFocusRevision] = useState(0);
  // Whether the person changed the ticket's order since it began: work a drag on another order must not drop unasked.
  const touched = useRef(false);
  const [pendingModify, setPendingModify] = useState<BrokerOrder>();
  const refreshResources = useRef<() => void>(() => {});
  const current = useRef({ broker, instance, accounts, accountId, positions });
  current.current = { broker, instance, accounts, accountId, positions };
  // What a refused change came to, said once: the order feed records it quietly and reads the list again.
  const onOutcome = useRef<(outcome: BrokerOrderOutcome) => void>(() => {});
  onOutcome.current = (outcome) => {
    brokerOrderFeed.note(instance.id, outcome.order);
    brokerOrderFeed.refresh(instance.id);
    notify({ type: outcome.type, title: outcome.title, body: orderToastBody(outcome.order) });
  };
  const controller = useMemo(() => new BrokerTradingController({ onOutcome: (outcome) => onOutcome.current(outcome), getContext: (request) => {
    const values = current.current;
    const latest = getState().config.brokerInstances.find((profile) => profile.id === values.instance.id);
    const adapter = getBrokerAdapter(values.instance.brokerType) ?? values.broker;
    return { adapter, instance: latest ?? { ...values.instance, enabled: false }, accounts: values.accounts, accountId: values.accountId,
      availablePosition: availableTicketPosition(values.positions, latest ?? values.instance, values.accountId, request?.contract ?? contract),
      connection: adapter.getStatus?.(latest ?? values.instance) ?? { state: "disconnected", updatedAt: 0 } };
  } }), [instance.id, getState, getBrokerAdapter]);
  const state = useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getSnapshot);
  const draft = state.draft;
  // The brackets and OCO pairs offered are the selected account's: an aggregator's accounts sit at different brokerages.
  const caps = accountTradingCapabilities(broker.getTradingCapabilities?.(instance, draft?.contract ?? contract, draft?.orderType),
    accounts.find((account) => account.accountId === accountId));
  const connection = broker.getStatus?.(instance);
  const connected = connection?.state === "connected";
  const reconnecting = connection?.state === "connecting";
  const ticketContract = draft?.contract ?? contract;
  const strategy = !!draft?.legs?.length;
  const contractKey = JSON.stringify([ticketContract, draft?.legs ?? null]);
  const [ordersBusy, setOrdersBusy] = useState(false);
  const ticketBusy = state.phase === "previewing" || state.phase === "submitting" || state.phase === "cancelling";
  const busy = ticketBusy || ordersBusy;
  // The broker's own words are shown as sent. A failure without any is the ticket's to word.
  const reportError = (failure: unknown) => setError(failure instanceof TicketValidationError ? failure
    : failure instanceof Error && failure.message ? failure.message : new TicketValidationError("This broker action could not be completed."));
  useEffect(() => () => controller.dispose(), [controller]);
  useEffect(() => {
    controller.setDraft(newTicketDraft(broker, instance, contract, current.current.accountId));
    touched.current = false;
  }, [controller, instance.id, contract]);
  useEffect(() => {
    if (!tradeIntent || ordersFirst) return;
    const intent = takeTradeIntent(tradeIntent);
    setTradeIntent(null);
    if (!intent) return;
    // An order picked elsewhere (Overview) loads once its account has.
    if (intent.modify) { setPendingModify(intent.modify); return; }
    try {
      if (controller.uncertain()) throw new Error("Refresh and reconcile the unknown order before starting another order.");
      // A strategy from the builder trades as one spread on this underlying.
      const next = intent.legs?.length ? newStrategyDraft(broker, instance, contract, { action: intent.action, quantity: intent.quantity ?? 1, legs: intent.legs }, current.current.accountId)
        : newTicketDraft(broker, instance, contract, current.current.accountId, intent.action);
      if (intent.quantity !== undefined) next.quantity = intent.quantity;
      if (intent.limitPrice !== undefined) {
        if (!broker.getTradingCapabilities?.(instance, contract).orderTypes.includes("LMT")) throw new Error("This broker does not support limit orders for this instrument.");
        Object.assign(next, editTicketDraft(broker, instance, next, "orderType", "LMT"), { limitPrice: intent.limitPrice });
      }
      controller.reset();
      controller.setDraft(next);
      touched.current = false;
      setTyped(""); setError(undefined); setDefaultPriceLabel(undefined); setPage("ticket");
      setFocusRevision((revision) => revision + 1);
    } catch (failure) { reportError(failure); }
  }, [tradeIntent, setTradeIntent, controller, broker, instance, contract, ordersFirst]);
  useEffect(() => { const before = controller.getSnapshot(); controller.syncContext(); if (controller.getSnapshot() !== before) setTyped(""); }, [controller, instance, accounts, accountId, positions, statusVersion]);
  useEffect(() => subscribeTradingStatus(broker, instance, () => setStatusVersion((value) => value + 1)), [broker, instance]);
  const selectAccount = useCallback((id: string | undefined) => {
    if (id !== undefined && !current.current.accounts.some((account) => account.accountId === id)) throw new Error("Choose an available account.");
    const phase = controller.getSnapshot().phase;
    if (phase === "submitting" || phase === "cancelling") {
      if (current.current.accountId === id) return;
      throw new Error("Wait for the pending order action before changing accounts.");
    }
    if (controller.uncertain() && current.current.accountId !== id) throw new Error("Refresh and reconcile the unknown order before changing accounts.");
    // The controller reads this ref synchronously, before React commits the selection.
    const changedAccount = current.current.accountId !== id;
    const before = controller.getSnapshot();
    current.current.accountId = id;
    setAccountId(id);
    controller.syncContext();
    const latestDraft = controller.getSnapshot().draft;
    if (latestDraft && latestDraft.accountId !== id) controller.setDraft({ ...latestDraft, accountId: id });
    if (changedAccount || controller.getSnapshot() !== before) { setTyped(""); setDefaultPriceLabel(undefined); }
    setError(undefined);
  }, [controller]);
  useEffect(() => {
    if (selectedAccountId && current.current.accounts.some((account) => account.accountId === selectedAccountId) && current.current.accountId !== selectedAccountId) {
      try { selectAccount(selectedAccountId); } catch (failure) { reportError(failure); }
    }
  }, [selectedAccountId, accounts, selectAccount]);
  useEffect(() => {
    if (!visible || !connected) return;
    let active = true;
    let loading = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const schedule = (delayMs: number) => {
      if (!active) return;
      if (timer !== undefined) clearTimeout(timer);
      timer = setTimeout(() => { timer = undefined; refresh(); }, delayMs);
    };
    const refresh = () => {
      if (loading) return;
      loading = true;
      let nextDelayMs = 30_000;
      const load = broker.importPortfolioSnapshot
        ? broker.importPortfolioSnapshot(instance).then((snapshot) => [
          { status: "fulfilled" as const, value: snapshot.accounts },
          { status: "fulfilled" as const, value: snapshot.positions },
        ] as const, (reason: unknown) => [
          { status: "rejected" as const, reason },
          { status: "rejected" as const, reason },
        ] as const)
        : Promise.allSettled([broker.listAccounts?.(instance) ?? Promise.resolve([]), broker.importPositions(instance)]);
      void load.then(([accountResult, positionResult]) => {
        if (!active) return;
        const rateLimitFailure = [accountResult, positionResult]
          .find((result): result is PromiseRejectedResult => result.status === "rejected" && isBrokerRateLimitedError(result.reason));
        if (rateLimitFailure) {
          nextDelayMs = Math.max(30_000, brokerRateLimitBackoffMs(1, rateLimitFailure.reason) + 500);
        }
        if (accountResult.status === "fulfilled") {
          const nextAccounts = accountsShownFor(getState().config, instance, accountResult.value);
          current.current.accounts = nextAccounts;
          setAccounts(nextAccounts);
          const previous = current.current.accountId;
          selectAccount(allowAutoAccount ? chooseTicketAccount(nextAccounts, previous) : nextAccounts.some((account) => account.accountId === previous) ? previous : undefined);
        } else if (isBrokerRateLimitedError(accountResult.reason)) {
          reportError(accountResult.reason);
        } else {
          setError("Broker accounts are unavailable. Reconnect in Brokers to try again.");
        }
        const nextPositions = positionResult.status === "fulfilled" ? { profile: instance, positions: positionResult.value, fetchedAt: Date.now() } : undefined;
        current.current.positions = nextPositions;
        setPositions(nextPositions);
        if (positionResult.status === "rejected" && !isBrokerRateLimitedError(positionResult.reason)) {
          setError("Current positions are unavailable. Check the account in your broker before ordering.");
        }
      }).catch((failure) => {
        if (isBrokerRateLimitedError(failure)) {
          nextDelayMs = Math.max(30_000, brokerRateLimitBackoffMs(1, failure) + 500);
        }
        if (active) reportError(failure);
      }).finally(() => {
        loading = false;
        schedule(nextDelayMs);
      });
    };
    refreshResources.current = refresh;
    refresh();
    return () => { active = false; if (timer !== undefined) clearTimeout(timer); if (refreshResources.current === refresh) refreshResources.current = () => {}; };
  }, [broker, instance, connected, visible, selectAccount, allowAutoAccount, statusVersion, getState]);
  // A new ticket's limit defaults to its side of the quote, from the first current quote that has a price,
  // asked for or streamed, until the trader sets one. A stop is the trader's: at the touch it would trigger at
  // once. A stale quote (before the open, the last session's book) is no price to trade at: the ticket shows
  // its age and waits for a current one, which a broker's stream brings within seconds.
  const pricePending = useRef(false);
  const prefillPrice = useCallback(() => {
    const latest = controller.getSnapshot();
    const currentDraft = latest.draft, q = latest.quote?.quote;
    // An OCO's limit is a target away from the market, never the touch.
    if (!pricePending.current || !currentDraft || !q || latest.quote?.stale !== false || latest.phase !== "editing" || latest.modifying || currentDraft.orderClass === "oco") return;
    const source = currentDraft.action === "BUY" && q.ask !== undefined ? "ask" : currentDraft.action === "SELL" && q.bid !== undefined ? "bid" : "last";
    try {
      if ((currentDraft.orderType === "LMT" || currentDraft.orderType === "STP LMT") && currentDraft.limitPrice === undefined) {
        controller.applyPriceDefault(source);
        setDefaultPriceLabel(`Broker ${source}. Editable.`);
      }
      pricePending.current = false;
    } catch {
      // Intentional ignore: an unusable quote cannot supply a default price; wait for the next quote.
    }
  }, [controller]);
  useEffect(() => { prefillPrice(); }, [state.quote, prefillPrice]);
  const quote = useCallback(async (prefill = false): Promise<number> => {
    if (prefill) pricePending.current = true;
    try {
      await controller.loadQuote();
      prefillPrice();
      return 15_000;
    } catch (error) {
      logFailure("broker-trading.pane", "Load broker ticket quote failed")(error);
      /* The controller owns safe error state. */
      return isBrokerRateLimitedError(error) ? Math.max(15_000, brokerRateLimitBackoffMs(1, error) + 500) : 15_000;
    }
  }, [controller, prefillPrice]);
  usePaneRefreshKey(() => { refreshResources.current(); if (accountId && ticketContract.symbol) void quote(); }, { focused, enabled: page === "ticket" && !busy });
  // The broker's own quote stream, where it has one, keeps the ticket's bid, ask and last current;
  // a broker without one is asked every 15 seconds (backing off on rate limits).
  const streamsQuotes = connected && !!broker.subscribeQuotes && broker.canStreamQuotes?.(instance) !== false;
  useEffect(() => {
    if (!visible || !connected || page !== "ticket" || !accountId || !ticketContract.symbol || state.phase !== "editing") return;
    let active = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const poll = (prefill: boolean) => {
      void quote(prefill).then((nextDelayMs) => {
        if (!active || streamsQuotes) return;
        timer = setTimeout(() => { timer = undefined; poll(false); }, nextDelayMs);
      }).catch(logFailure("broker-trading.pane", "Poll broker ticket quote failed"));
    };
    poll(true);
    return () => { active = false; if (timer !== undefined) clearTimeout(timer); };
  }, [connected, visible, page, accountId, contractKey, draft?.orderType, state.phase, quote, instance.id, statusVersion, focusRevision, streamsQuotes]);
  useEffect(() => {
    const latestDraft = controller.getSnapshot().draft;
    if (!visible || !streamsQuotes || page !== "ticket" || !latestDraft || !ticketContract.symbol) return;
    const symbols = BrokerTradingController.streamSymbols(latestDraft);
    const contracts = latestDraft.legs?.length ? latestDraft.legs.map((leg) => leg.contract) : [latestDraft.contract];
    const targets = contracts.map((value, index) => ({
      symbol: symbols[index]!, exchange: value.exchange ?? "", route: "broker" as const, surface: "detail" as const, visible: true, selected: true, weight: 100,
      context: { brokerId: broker.id, brokerInstanceId: instance.id, instrument: value },
    }));
    return broker.subscribeQuotes!(instance, targets, (target, value) => controller.applyStreamQuote(target.symbol, value));
  }, [broker, instance, controller, visible, streamsQuotes, page, contractKey]);
  // The app's order feed: the drawer, chart levels and this ticket's result follow it.
  const orderFeed = useBrokerOrderFeed(broker, instance, connected);
  // A fill changes the position a sell is sized against: the ticket reads it again then, not at its next 30 seconds.
  const fillsSeen = useRef(orderFeed.fills);
  useEffect(() => {
    if (orderFeed.fills === fillsSeen.current) return;
    fillsSeen.current = orderFeed.fills;
    refreshResources.current();
  }, [orderFeed.fills]);
  useFeedOrderResult(orderFeed, instance.id, state.result, controller.applyOrderUpdate);
  // Without pushed order changes, or while a change's outcome is unknown, the result is asked for every 10 seconds until it ends.
  const unknownResult = state.result?.status.toUpperCase() === "UNKNOWN" && state.result.orderId !== 0;
  useEffect(() => {
    if (!visible || !connected || (orderFeed.live && !unknownResult) || state.phase !== "result" || !state.result || ["FILLED", "CANCELLED", "CANCELED", "REJECTED", "EXPIRED", "SUPERSEDED"].includes(state.result.status.toUpperCase())) return;
    const timer = setInterval(() => { void controller.refreshResult().catch(logFailure("broker-trading.pane", "Poll broker ticket result failed")); }, 10_000);
    return () => clearInterval(timer);
  }, [visible, connected, orderFeed.live, unknownResult, state.phase, state.result?.orderId, state.result?.status, controller]);
  // A placed order says so in a toast here; its later fills and its end toast from the order feed, app-wide.
  const lastPhase = useRef(state.phase);
  useEffect(() => {
    const placed = lastPhase.current === "submitting" && state.phase === "result" && state.result;
    lastPhase.current = state.phase;
    if (!placed || !state.result) return;
    const order = state.result;
    brokerOrderFeed.note(instance.id, order);
    const status = brokerOrderStatus(order.status);
    if (status === "UNKNOWN") return;
    notify({ type: status === "Rejected" ? "error" : "success", desktop: "when-inactive",
      title: status === "Rejected" ? "Order rejected" : status === "Filled" ? "Order filled" : state.modifying ? "Order replaced" : "Order placed",
      body: orderToastBody(order) });
  }, [state.phase, state.result, state.modifying, notify, instance.id]);
  const onEdit = (field: TicketField, value: string | boolean) => {
    if (ordersBusy) return;
    if (field === "typedConfirmation") { setTyped(String(value)); return; }
    if (field === "confirmOrders") {
      try { controller.setConfirmOrders(value === true); setError(undefined); } catch (failure) { reportError(failure); }
      return;
    }
    const latestDraft = controller.getSnapshot().draft;
    if (!latestDraft) return;
    try {
      const next = editTicketDraft(broker, instance, latestDraft, field, value);
      // Controlled inputs can echo a programmatic value before React commits the next render.
      if (Object.entries(next).every(([key, nextValue]) => Object.is(nextValue, latestDraft[key as keyof typeof latestDraft]))) return;
      controller.setDraft(next);
      touched.current = true;
      setTyped(""); setError(undefined);
      if (field === "limitPrice" || field === "orderType") setDefaultPriceLabel(undefined);
      if (field === "limitPrice" || field === "stopPrice") pricePending.current = false;
    } catch (failure) { reportError(failure); }
  };
  const onAction = (action: TicketAction) => {
    void (async () => {
      try {
        setError(undefined);
        if (busy) return;
        if (action === "enable") {
          if (page !== "enable") { setPage("enable"); return; }
          const values = broker.getTradingConfigUpdate?.(instance, true);
          if (!values) throw new Error("This broker does not support enabling trading here. Open Brokers.");
          await updateBrokerInstance(instance.id, values);
          setPage("ticket");
        } else if (action === "back") {
          setPage("ticket"); setTyped(""); if (draft) controller.setDraft({ ...draft });
        } else if (action === "submit") await controller.submitFromEntry();
        else if (action === "review") await controller.review();
        else if (action === "confirm") await controller.confirm(typed);
        else if (action === "cancel") await controller.confirmCancel(true);
        else if (action === "refresh") { brokerOrderFeed.refresh(instance.id); await controller.refreshResult(); }
        else if (action === "all" || action === "quantity25" || action === "quantity50") {
          const latestDraft = controller.getSnapshot().draft;
          const held = latestDraft ? availableTicketPosition(current.current.positions, current.current.instance, current.current.accountId, latestDraft.contract) : undefined;
          if (!latestDraft) throw new Error("Enter an order first.");
          const capabilities = broker.getTradingCapabilities?.(instance, latestDraft.contract, latestDraft.orderType);
          if (!capabilities) throw new Error("This broker does not declare quantity constraints.");
          const account = current.current.accounts.find((value) => value.accountId === current.current.accountId);
          const quantity = quickTicketQuantity(latestDraft, capabilities, controller.getSnapshot().quote?.quote, account, held, action === "quantity25" ? 0.25 : action === "quantity50" ? 0.5 : 1);
          controller.setDraft({ ...latestDraft, quantity });
          touched.current = true;
          setTyped("");
        }
        else if (action === "priceBid" || action === "priceMid" || action === "priceAsk" || action === "priceLast") {
          const latestDraft = controller.getSnapshot().draft;
          if (!latestDraft || latestDraft.orderType === "MKT") throw new Error("Choose a limit or stop order before setting a price.");
          const source = ({ priceBid: "bid", priceMid: "mid", priceAsk: "ask", priceLast: "last" } as const)[action];
          controller.applyPriceDefault(source, latestDraft.orderType === "STP" ? "stopPrice" : "limitPrice");
          touched.current = true;
          setDefaultPriceLabel(`Broker ${source}. Editable.`); setTyped("");
        }
        else if (action === "orders") setPage("orders");
        else if (action === "new") {
          controller.reset();
          // After a spread, a new order is for the ticket's own instrument again.
          controller.setDraft(newTicketDraft(broker, instance, isStrategyOrder({ contract: ticketContract }) ? contract : ticketContract, accountId));
          touched.current = false;
          setTyped(""); setDefaultPriceLabel(undefined); setPage("ticket");
        }
      } catch (failure) { reportError(failure); }
    })();
  };
  const onAccountChange = (id: string) => { if (busy) return; try { selectAccount(id); } catch (failure) { reportError(failure); } };
  const onTicketAccountChange = (value: string) => {
    if (!accountChoices) { onAccountChange(value); return; }
    const choice = accountChoices.find((item) => item.value === value);
    if (!choice || busy) return;
    if (choice.profileId === instance.id) onAccountChange(choice.accountId);
    onChooseProfileAccount?.(choice);
  };
  const onModify = (order: BrokerOrder, edit?: { price: number; review: boolean; field?: "limitPrice" | "stopPrice" }) => {
    try {
      if (!order.accountId) throw new Error("This order has no account. Refresh it in your broker.");
      selectAccount(order.accountId);
      controller.beginModify(order);
      touched.current = false;
      if (edit) {
        const next = controller.getSnapshot().draft!;
        controller.setDraft({ ...next, [edit.field ?? (next.orderType === "STP" ? "stopPrice" : "limitPrice")]: edit.price });
        touched.current = true;
        if (edit.review) void controller.review().catch(reportError);
      }
      setTyped(""); setError(undefined); setPage("ticket"); setFocusReview(false);
      setFocusRevision((revision) => revision + 1);
    } catch (failure) { reportError(failure); }
  };
  // The chart beside the ticket moves its levels and picks its prices through these, with the latest state. A
  // draft price changes in the draft; a working order's line opens its change here. Review and confirm still decide.
  const chartEdits = useRef({ setPrice: (_field: string, _value: number) => {}, moveLevel: (_id: string, _value: number) => {} });
  const chartOrders = useRef<readonly BrokerOrder[]>([]);
  const dialog = useDialog();
  chartEdits.current.setPrice = (field, value) => {
    const snapshot = controller.getSnapshot();
    if (busy || snapshot.phase !== "editing" || !snapshot.draft) return;
    onEdit(field as TicketField, String(chartPriceOnTick(value, caps?.priceStep, caps?.priceDecimals)));
    setFocusReview(true); setChartFocusRevision((revision) => revision + 1);
  };
  chartEdits.current.moveLevel = (id, value) => {
    if (busy) return;
    const draftField = TICKET_LEVEL_FIELDS[id as keyof typeof TICKET_LEVEL_FIELDS];
    if (draftField) { chartEdits.current.setPrice(draftField, value); return; }
    // The orders the lines were drawn from: a confirmed change's latest terms, under the ID the broker gave it.
    const target = orderLevelTarget(id, chartOrders.current);
    if (!target) return;
    const snapshot = controller.getSnapshot();
    const changing = controller.modifyingOrder();
    if (changing && brokerOrderKey(changing) === brokerOrderKey(target.order) && snapshot.phase === "editing") {
      chartEdits.current.setPrice(target.field, value);
      return;
    }
    const price = chartPriceOnTick(value, caps?.priceStep, caps?.priceDecimals);
    const start = () => {
      if (trade && !trade.visible) trade.open();
      onModify(target.order, { price, review: false, field: target.field });
      setFocusReview(true);
    };
    // An order or change the person is still writing is theirs: another order's change replaces it only when asked.
    if (snapshot.phase !== "editing" || !touched.current) { start(); return; }
    void confirmDialog(dialog, {
      title: "Replace the ticket's order?",
      body: [changing ? "The ticket holds a change you have not sent." : "The ticket holds an order you have not sent.", `Change ${orderToastBody(target.order)} instead?`],
      confirmLabel: "Replace", cancelLabel: "Keep editing", width: 52, footer: "Enter replace · Esc keep editing",
    }).then((replace) => { if (replace) start(); });
  };
  useEffect(() => {
    if (!pendingModify) return;
    if (pendingModify.brokerInstanceId && pendingModify.brokerInstanceId !== instance.id) {
      setPendingModify(undefined); reportError(new Error("Choose this order's broker profile in the ticket to change it.")); return;
    }
    if (!accounts.some((account) => account.accountId === pendingModify.accountId)) return;
    setPendingModify(undefined);
    onModify(pendingModify);
  });
  // A spread has no position of its own; its legs' positions belong to each contract.
  const position = strategy ? undefined : ticketPositionContext(positions, instance, accountId, ticketContract);
  const mode = accounts.find((account) => account.accountId === accountId)?.tradingMode;
  useEffect(() => {
    // A spread's net premium is not a price on the underlying's chart.
    const listed = openOrders.filter((order) => !isStrategyOrder(order) && ticketOrderMatches(order, ticketContract, instance.id, accountId));
    const latestOrder = state.result && !isStrategyOrder(state.result) && ticketOrderMatches(state.result, ticketContract, instance.id, accountId) ? state.result : undefined;
    const orders = ticketLineOrders(listed, latestOrder);
    chartOrders.current = orders;
    const editing = state.phase === "editing" && trade?.visible !== false;
    // A working order's line moves where the broker changes it and the ticket is free to open its change.
    const free = !busy && (state.phase === "editing" || state.phase === "result") && page !== "enable" && !!broker.modifyOrder;
    const movable = (order: BrokerOrder) => free && orderLineMoves(order, broker.getTradingCapabilities?.(instance, order.contract, order.orderType as BrokerOrderRequest["orderType"]));
    const levels = ticketChartLevels({
      draft: strategy ? undefined : draft, editing, orders, modifying: state.modifying ? controller.modifyingOrder() : undefined, movable,
      avgCost: position?.avgCost, position: position?.quantity, colors, priceStep: caps?.priceStep, priceDecimals: caps?.priceDecimals,
    });
    // The prices a pick on the chart sets: the entry's first, then a bracket's exits.
    const priceFields = editing && draft && !strategy ? [
      ...(["LMT", "STP LMT"].includes(draft.orderType) ? [{ field: "limitPrice", label: "limit" }] : []),
      ...(["STP", "STP LMT"].includes(draft.orderType) ? [{ field: "stopPrice", label: "stop" }] : []),
      ...(draft.orderClass === "oco" ? [{ field: "stopLossPrice", label: "stop" }] : []),
      ...(draft.orderClass === "bracket" ? [{ field: "takeProfitPrice", label: "take profit" }, { field: "stopLossPrice", label: "stop loss" }] : []),
    ] : [];
    publish?.({ mode, busy, contract: ticketContract, levels, priceFields,
      setPrice: (field, value) => chartEdits.current.setPrice(field, value), moveLevel: (id, value) => chartEdits.current.moveLevel(id, value) });
  }, [publish, mode, busy, draft, strategy, trade?.visible, state.phase, state.result, state.modifying, page, openOrders, ticketContract, instance, broker, accountId, position?.avgCost, position?.quantity, colors, caps?.priceStep, caps?.priceDecimals, controller]);
  useEffect(() => () => publish?.({ levels: [] }), [publish]);
  // Review takes the focus for the step after a chart edit only: back from review ("Edit order"), a change's price does.
  useEffect(() => { if (state.phase !== "editing") setFocusReview(false); }, [state.phase]);
  // Docked, the open orders show only while this ticker has some, or when asked
  // for: o from the ticket shows and focuses them, o again (or Hide/Show orders) hides them.
  const tickerOrderCount = openOrders.filter((order) => ticketOrderMatches(order, ticketContract, instance.id, accountId) && !brokerOrderDone(order.status)).length;
  const [ordersPinned, setOrdersPinned] = useState<boolean>();
  // A review needs the room: unless asked for, the orders step aside until it is placed or edited.
  const reviewing = state.phase === "review" || state.phase === "submitting" || state.phase === "cancel-review";
  const ordersShown = !!docked && (page === "orders" || (ordersPinned ?? (tickerOrderCount > 0 && !reviewing)));
  const [drawerRows, setDrawerRows] = useState(1);
  const [drawerConfirming, setDrawerConfirming] = useState(false);
  const toggleOrders = useCallback(() => {
    if (ordersShown) { setOrdersPinned(false); if (page === "orders") setPage("ticket"); } else setOrdersPinned(true);
  }, [ordersShown, page]);
  const dialogOpen = useDialogState((dialog) => dialog.isOpen);
  useShortcut((event) => {
    if (event.targetEditable || event.defaultPrevented || event.propagationStopped || event.repeat || !isPlainKey(event, "o")) return;
    event.preventDefault(); event.stopPropagation(); toggleOrders();
  }, { enabled: focused && !!docked && page === "orders" && !busy && !dialogOpen, phase: "before", scope: "broker-ticket:orders-toggle" });
  usePaneMenuItems("broker-ticket:orders-toggle", () => focused && docked
    ? [{ id: "ticket-orders-toggle", label: ordersShown ? "Hide open orders" : "Show open orders", enabled: !busy,
      // o hides the orders from the orders; from the ticket it moves to them.
      ...(ordersShown && page !== "orders" ? {} : { accelerator: "o" }), onSelect: ordersShown ? toggleOrders : () => setPage("orders") }]
    : null, [focused, docked, ordersShown, page, busy, toggleOrders]);
  // The drawer is as tall as its rows, up to a third of the panel: one order is three lines, not a quarter of the screen.
  const rowHeight = native ? 1.6 : 1;
  const ordersHeight = ordersShown ? Math.min(Math.max(4, Math.floor(height / 3)), (native ? 2.6 : 2) + Math.max(1, drawerRows) * rowHeight) : 0;
  // On the desktop the ticket comes first: the drawer gives up its spare rows, down to its heading and one
  // row, before the ticket's last control is cut off. The terminal measures the ticket and sizes both.
  // A cancel question keeps its buttons in view: the ticket scrolls instead.
  const drawerFloor = native && !drawerConfirming ? Math.min(ordersHeight, 1.2 + rowHeight) : ordersHeight;
  const receipt = state.phase === "result" ? state.receipt : undefined;
  const ticketHeight = Math.min(height - drawerFloor - (ordersShown && !native ? 1 : 0), docked && !native ? ticketContentHeight ?? Infinity : Infinity);
  return <Box flexDirection="column" width={width} height={height}>
    <Box visible={docked || page !== "orders"} height={docked && native ? undefined : ticketHeight} maxHeight={ticketHeight} flexShrink={0}>
    <PaneFooterScope active={page !== "orders"}>
    <BrokerTicketView onContentHeight={setTicketContentHeight} blocked={ordersBusy} asking={drawerConfirming} width={width} height={ticketHeight} focused={focused && page !== "orders"} onCapture={onCapture} docked={docked} onClose={onClose} model={{
    // An adapter that fronts several brokers (signed in) names the one this profile connects.
    brokerName: broker.describeInstance?.(instance).brokerName ?? broker.name, symbol: orderInstrumentLabel(receipt?.request ?? draft ?? { contract: ticketContract }), accounts, accountId,
    accountChoices, accountChoiceValue: accountChoices && accountId ? ticketAccountChoiceKey(instance.id, accountId) : undefined,
    accountType: accounts.find((account) => account.accountId === accountId)?.accountType,
    quote: state.quote?.quote, quoteStale: state.quote?.stale, legQuotes: state.quote?.legs, quoteData: connection?.quoteData,
    phase: page === "enable" ? "enable" : state.phase, draft: receipt?.request ?? draft, preview: state.review?.preview ?? receipt?.preview, warnings: state.review?.warnings ?? [], result: state.result, resultQuantities: state.resultQuantities,
    error: connection?.state === "error" && connection.message ? connection.message
      : (error instanceof TicketValidationError ? ticketText(error.message, language) : error)
        ?? (state.clientError && state.error ? ticketText(state.error, language) : state.error)
        ?? (orderFeed.failed ? "Order status could not be read. Showing the last known orders." : undefined),
    reconnecting,
    position: position?.quantity, avgCost: position?.avgCost, positionPnl: position?.pnl, tradingEnabled: caps?.enabled === true,
    typedConfirmation: typed, connected, capabilities: caps, modifying: state.modifying, original: state.modifying ? controller.modifyingOrder() : undefined, defaultPriceLabel, confirmOrders: state.confirmOrders,
    initialFocus: focusReview ? "review" : state.modifying ? draft?.orderType === "STP" ? "stopPrice" : draft?.orderType === "TRAIL" ? "trailing" : "limitPrice" : focusRevision ? "review" : undefined,
    focusRevision: focusRevision + chartFocusRevision,
  }} onEdit={onEdit} onAction={onAction} onAccountChange={onTicketAccountChange}
    onPickPrice={trade?.docked && trade.visible && trade.pickPrice ? (field) => trade.pickPrice!(field) : undefined} />
    </PaneFooterScope>
    </Box>
    <Box visible={ordersShown || !docked && page === "orders"} onMouseDown={() => setPage("orders")} marginTop={ordersShown && !native ? 1 : 0}
      flexShrink={docked && native ? 1 : 0} minHeight={docked && native ? drawerFloor : undefined} height={docked ? ordersHeight : height}><PaneFooterScope active={page === "orders"}>
      <BrokerOrdersView broker={broker} instance={instance} accounts={accounts} accountId={accountId} onAccountChange={onAccountChange} onModify={onModify}
        compact={docked} contract={docked ? ticketContract : undefined} latestOrder={state.result} blocked={ticketBusy} onBusy={setOrdersBusy}
        onHide={docked ? toggleOrders : undefined} onContentRows={setDrawerRows} onConfirming={setDrawerConfirming} onOrders={setOpenOrders} onBack={ticketContract.symbol ? () => setPage("ticket") : undefined}
        width={width} height={docked ? ordersHeight : height} focused={focused && page === "orders"} active={trade?.visible !== false && (docked || page === "orders")} />
    </PaneFooterScope></Box>
  </Box>;
}

export function BrokerTradeTab({ width, height, focused, onCapture, docked, onClose }: TickerResearchTabProps & { docked?: boolean; onClose?: () => void }) {
  const identity = usePaneTickerIdentity();
  const config = usePaneAppConfig();
  const getState = useAppGetState();
  const visible = usePaneVisible();
  const { getBrokerAdapter } = usePluginBrokerActions();
  const { showPane } = usePluginAppActions();
  const [selectedBroker, setSelectedBroker] = useState<string>();
  const brokerControl = useRef<SelectControl>(null);
  const [selectedAccount, setSelectedAccount] = useState<ProfileAccountChoice>();
  const [accountChoices, setAccountChoices] = useState<ProfileAccountChoice[]>([]);
  const lastAccounts = useRef(new Map<string, BrokerAccount[]>());
  const [statusVersion, setStatusVersion] = useState(0);
  const profiles = useMemo(() => config.brokerInstances.filter((profile) => profile.enabled !== false && !!getBrokerAdapter(profile.brokerType)?.placeOrder), [config.brokerInstances, getBrokerAdapter]);
  const brokerTypes = useMemo(() => [...new Set(profiles.map((profile) => profile.brokerType))], [profiles]);
  usePaneFooter("broker-ticket-profile", () => focused && brokerTypes.length > 1 ? {
    hints: [{ id: "ticket-broker", key: "d", label: "Broker", onPress: () => brokerControl.current?.open() }],
  } : null, [focused, brokerTypes.length]);
  const brokerType = brokerTypes.includes(selectedBroker ?? "") ? selectedBroker : brokerTypes.length === 1 ? brokerTypes[0] : undefined;
  const groupProfiles = useMemo(() => profiles.filter((profile) => profile.brokerType === brokerType), [profiles, brokerType]);
  const instance = groupProfiles.find((value) => value.id === selectedAccount?.profileId) ?? groupProfiles.find((value) => value.id === identity.contract?.brokerInstanceId) ?? groupProfiles[0];
  const broker = instance ? getBrokerAdapter(instance.brokerType) : null;
  useEffect(() => {
    const dispose = groupProfiles.map((profile) => {
      const adapter = getBrokerAdapter(profile.brokerType);
      return adapter ? subscribeTradingStatus(adapter, profile, () => setStatusVersion((value) => value + 1)) : undefined;
    });
    return () => { for (const unsubscribe of dispose) unsubscribe?.(); };
  }, [groupProfiles, getBrokerAdapter]);
  useEffect(() => {
    if (!visible) return;
    let active = true;
    let pending = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const refresh = () => {
      if (pending) return;
      pending = true;
      let nextDelayMs = 30_000;
      void Promise.allSettled(groupProfiles.map(async (profile) => {
        const adapter = getBrokerAdapter(profile.brokerType);
        const state = adapter?.getStatus?.(profile).state;
        // A profile reconnecting keeps its accounts, so the ticket does not ask to choose one again.
        const accounts = state === "connected" ? accountsShownFor(getState().config, profile, await adapter!.listAccounts?.(profile) ?? []) : state === "connecting" ? lastAccounts.current.get(profile.id) ?? [] : [];
        lastAccounts.current.set(profile.id, accounts);
        return { profile, accounts };
      })).then((results) => {
        for (const result of results) {
          if (result.status === "rejected" && isBrokerRateLimitedError(result.reason)) {
            nextDelayMs = Math.max(nextDelayMs, brokerRateLimitBackoffMs(1, result.reason) + 500);
          }
        }
        if (active) setAccountChoices(buildTicketAccountChoices(results.flatMap((result) => result.status === "fulfilled" ? [result.value] : [])));
      }).finally(() => {
        pending = false;
        if (active) timer = setTimeout(() => { timer = undefined; refresh(); }, nextDelayMs);
      });
    };
    refresh();
    return () => { active = false; if (timer !== undefined) clearTimeout(timer); };
  }, [groupProfiles, getBrokerAdapter, visible, statusVersion, getState]);
  const resolution = useMemo(() => broker && instance ? resolveTicketContract(identity, broker, instance) : {}, [identity, instance?.id, broker]);
  // A refreshed ticker record resolves the same contract again; only another contract starts a new draft.
  const contractValue = JSON.stringify(resolution.contract ?? null);
  const contract = useMemo(() => resolution.contract, [contractValue]);
  if (!identity.symbol || identity.error) return <EmptyState title={identity.error ?? "Choose a ticker to trade."} />;
  if (!profiles.length) return <EmptyState title="Connect a broker to trade" message="Add a trading-capable broker profile in Brokers." actions={<Button label="Open Brokers" onPress={() => showPane("brokers")} />} />;
  return <Box flexDirection="column" flexGrow={1} minHeight={0}>
    {brokerTypes.length > 1 ? <Box paddingX={1}><SelectButton label="Broker" controlRef={brokerControl} emphasized={focused && !brokerType} value={brokerType ?? ""}
      options={[{ value: "", label: "Choose a broker", disabled: true }, ...brokerTypes.map((value) => ({ value, label: getBrokerAdapter(value)?.name ?? value }))]}
      onChange={(value) => { setSelectedBroker(value); setSelectedAccount(undefined); }} /></Box> : null}
    {broker && instance && contract
      ? <ProfileTicket key={`${instance.id}:${JSON.stringify(contract)}`} broker={broker} instance={instance} contract={contract} width={width} height={height - (brokerTypes.length > 1 ? 1 : 0)}
        focused={focused} onCapture={onCapture} docked={docked} onClose={onClose} accountChoices={accountChoices} onChooseProfileAccount={setSelectedAccount}
        selectedAccountId={selectedAccount?.profileId === instance.id ? selectedAccount.accountId : undefined} allowAutoAccount={groupProfiles.length === 1} />
      : <Box flexDirection="column">
        {accountChoices.length ? <BrokerAccountPicker accounts={accountChoices} value={selectedAccount?.value}
          onChange={(value) => setSelectedAccount(accountChoices.find((choice) => choice.value === value))} /> : null}
        <Notice tone={resolution.error ? "warning" : "muted"}>{resolution.error ?? "Choose the broker for this order."}</Notice>
      </Box>}
  </Box>;
}

/** Profiles the empty Orders body offers as buttons; past this the picker alone. */
const ORDER_PROFILE_BUTTONS = 4;

export function BrokerOrdersPane({ width, height, focused }: PaneProps) {
  const config = usePaneAppConfig();
  const { getBrokerAdapter } = usePluginBrokerActions();
  const { showPane } = usePluginAppActions();
  const [selected, setSelected] = useState<string>();
  const profileControl = useRef<SelectControl>(null);
  const profiles = config.brokerInstances.filter((instance) => instance.enabled !== false && !!getBrokerAdapter(instance.brokerType)?.listOpenOrders);
  usePaneFooter("broker-orders-profile", () => focused && profiles.length ? {
    hints: [{ id: "orders-profile", key: "d", label: "Broker profile", onPress: () => profileControl.current?.open() }],
  } : null, [focused, profiles.length]);
  const instance = profiles.find((value) => value.id === selected) ?? (profiles.length === 1 ? profiles[0] : undefined);
  const broker = instance ? getBrokerAdapter(instance.brokerType) : null;
  const contract = useMemo(() => ({ brokerId: broker?.id ?? "", brokerInstanceId: instance?.id, symbol: "", currency: "USD", secType: "STK" }), [broker?.id, instance?.id]);
  // Nothing to choose: the Brokers pane's own empty state, with the way to add one; a profile that
  // cannot list orders (off, or a broker without them) is changed in Brokers.
  if (!profiles.length) return config.brokerInstances.length === 0
    ? <PaneStatusBody empty emptyTitle={t("No broker profiles.")} actions={<Button label="Add Broker Account" onPress={startBrokerAdd} />} />
    : <PaneStatusBody empty emptyTitle="No enabled broker profile lists orders." actions={<Button label="Open Brokers" onPress={() => showPane("brokers")} />} />;
  return <Box flexGrow={1} flexDirection="column">
    <Box paddingX={1}><SelectButton label="Broker profile" controlRef={profileControl} emphasized={focused && !instance} value={instance?.id ?? ""}
      options={[{ value: "", label: "Choose a profile", disabled: true }, ...profiles.map((value) => ({ value: value.id, label: value.label }))]} onChange={setSelected} /></Box>
    {broker && instance
      ? <ProfileTicket key={instance.id} broker={broker} instance={instance} contract={contract} width={width} height={height - 1} focused={focused} ordersFirst />
      // The picker already asks; the body opens a profile in one press while they fit on a line.
      : <PaneStatusBody
          empty
          emptyTitle={`${profiles.length} broker profiles list orders.`}
          actions={profiles.length <= ORDER_PROFILE_BUTTONS
            ? <>{profiles.map((value) => <Button key={value.id} label={value.label} onPress={() => setSelected(value.id)} />)}</>
            : undefined}
        />}
  </Box>;
}
