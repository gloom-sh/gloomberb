import { describe, expect, test } from "bun:test";
import type { BrokerAccount, BrokerOrderPreview, BrokerOrderRequest } from "../../../../types/trading";
import { ApiRequestError } from "../../../../api-client/errors";
import { BrokerTradingController, type BrokerOrderOutcome, type BrokerTradingContext } from "./controller";
import { brokerOrderFeed } from "./order-feed";
import { ticketWarnings } from "./display";
import { tickerSecType, ticketPositionContext } from "./pane-model";
import { createDemoBroker, DEMO_LIVE_ACCOUNT, DEMO_SIM_ACCOUNT, type DemoBrokerOptions } from "./test-fixture";

function setup(options: DemoBrokerOptions = {}) {
  let now = Date.parse("2026-10-10T14:00:00Z");
  const demo = createDemoBroker({ now: () => now, ...options });
  let accountId: string | undefined = demo.draft.accountId;
  let accounts = demo.accounts();
  let availablePosition: number | undefined = 25;
  const getContext = (): BrokerTradingContext => ({ adapter: demo.adapter, instance: demo.instance, accounts, accountId, availablePosition, connection: demo.adapter.getStatus!(demo.instance) });
  const controller = new BrokerTradingController({ getContext, now: () => now });
  controller.setDraft(demo.draft);
  return { demo, controller, getContext, setAccount: (value: string | undefined) => { accountId = value; },
    setAccounts: (value: BrokerAccount[]) => { accounts = value; }, advance: (ms: number) => { now += ms; },
    setPosition: (value: number | undefined) => { availablePosition = value; },
    count: (method: string) => demo.calls.filter((call) => call.method === method).length };
}

test.each(["working", "filled", "partial", "rejected", "unknown"] as const)("%s retains the consumed exact preview as a receipt, never as authorization", async (outcome) => {
  const f = setup({ realtime: true, quoteAgeMs: 0, outcome });
  await f.controller.review();
  const reviewed = f.controller.getSnapshot().review!;
  await f.controller.confirm();
  expect(f.controller.getSnapshot().review).toBeUndefined();
  expect(f.controller.getSnapshot().receipt).toEqual(reviewed);
  expect(Object.isFrozen(f.controller.getSnapshot().receipt?.preview)).toBe(true);
  await expect(f.controller.confirm()).rejects.toThrow();
  await f.controller.refreshResult();
  expect(f.controller.getSnapshot().receipt).toEqual(reviewed);
  expect(f.count("placeOrder")).toBe(1);
  if (outcome !== "unknown") {
    f.controller.setDraft(f.demo.draft);
    expect(f.controller.getSnapshot().receipt).toBeUndefined();
  }
});

test("a failed result read retains the order, reports stale quantities, and recovers without another mutation", async () => {
  const f = setup({ realtime: true, quoteAgeMs: 0 });
  await f.controller.review();
  await f.controller.confirm();
  const result = f.controller.getSnapshot().result!;
  f.demo.adapter.getOrderStatus = async () => { throw new Error("token=secret account=private"); };
  await expect(f.controller.refreshResult()).rejects.toThrow();
  expect(f.controller.getSnapshot()).toMatchObject({ result, resultQuantities: "last-known", error: "Order status could not be read. Showing the last known order." });
  // A successful request with no matching order still cannot confirm its outcome.
  f.demo.adapter.getOrderStatus = async () => null;
  await f.controller.refreshResult();
  expect(f.controller.getSnapshot().result).toEqual(result);
  expect(f.controller.getSnapshot().error).toBeDefined();
  f.demo.adapter.getOrderStatus = async () => result;
  await f.controller.refreshResult();
  expect(f.controller.getSnapshot()).toMatchObject({ result, resultQuantities: "confirmed", error: undefined });
  expect(f.count("placeOrder")).toBe(1);
  expect(f.count("cancelOrder")).toBe(0);
});

test("a refused cancel with a failed reconciliation reports both failures and keeps the original order", async () => {
  const f = setup();
  const original = f.demo.order(f.demo.draft);
  f.demo.adapter.cancelOrder = async () => { throw Object.assign(new Error("Cancel refused"), { refused: true }); };
  f.demo.adapter.getOrderStatus = async () => { throw new Error("private response"); };
  f.controller.requestCancel(original);
  await f.controller.confirmCancel(true);
  expect(f.controller.getSnapshot()).toMatchObject({ result: original, resultQuantities: "last-known", error: "Cancel refused. Order status could not be read. Showing the last known order." });
});

test("a failed result read cannot overwrite a newer streamed order", async () => {
  const f = setup({ realtime: true, quoteAgeMs: 0 });
  await f.controller.review();
  await f.controller.confirm();
  const pending = Promise.withResolvers<never>();
  f.demo.adapter.getOrderStatus = () => pending.promise;
  const read = f.controller.refreshResult();
  const filled = { ...f.controller.getSnapshot().result!, status: "FILLED", filled: 10, remaining: 0 };
  f.controller.applyOrderUpdate(filled);
  pending.reject(new Error("late failure"));
  await expect(read).rejects.toThrow();
  expect(f.controller.getSnapshot()).toMatchObject({ result: filled, resultQuantities: "confirmed", error: undefined });
});

test("a share saved with its type in search's words is the stock its broker holds", () => {
  const { demo } = setup();
  for (const category of ["STK", "stock", "Common Stock", "COMMON_STOCK", "Depositary Receipt", undefined]) {
    const contract = { ...demo.draft.contract, secType: tickerSecType(category) };
    expect(contract.secType).toBe("STK");
    expect(ticketPositionContext({ profile: demo.instance, positions: demo.positions(), fetchedAt: 0 }, demo.instance, DEMO_SIM_ACCOUNT, contract, 0)?.quantity).toBe(25);
  }
  expect(["ETF", "etf", "Option", "futures", "Currency", "OPT", "Mutual Fund"].map((category) => tickerSecType(category)))
    .toEqual(["ETF", "ETF", "OPT", "FUT", "CASH", "OPT", "MUTUAL FUND"]);
});

describe("entry submission", () => {
  const fresh = { realtime: true, quoteAgeMs: 0 };
  test("confirmation defaults on; SIM opt-in previews and places the identical immutable draft once", async () => {
    const { controller, demo, count } = setup(fresh);
    await controller.submitFromEntry();
    expect(controller.getSnapshot().phase).toBe("review");
    expect(count("placeOrder")).toBe(0);
    controller.setDraft(demo.draft);
    controller.setConfirmOrders(false);
    const original = demo.adapter.previewOrder!;
    demo.adapter.previewOrder = async (instance, request) => {
      const preview = await original(instance, request);
      request.quantity = 999; request.contract.symbol = "MUTATED";
      return preview;
    };
    await controller.submitFromEntry();
    expect(count("previewOrder")).toBe(2);
    expect(count("placeOrder")).toBe(1);
    expect(demo.calls.find((call) => call.method === "placeOrder")?.request).toEqual(demo.draft);
    await expect(controller.submitFromEntry()).rejects.toThrow();
    expect(count("placeOrder")).toBe(1);
  });

  test("opt-in never applies to LIVE/unknown, and does not survive switching away and back", async () => {
    const f = setup({ ...fresh, mode: "both" });
    f.controller.setConfirmOrders(false);
    f.setAccount(DEMO_LIVE_ACCOUNT); f.controller.syncContext();
    expect(f.controller.getSnapshot().confirmOrders).toBe(true);
    expect(() => f.controller.setConfirmOrders(false)).toThrow("Only simulation");
    f.controller.setDraft({ ...f.demo.draft, accountId: DEMO_LIVE_ACCOUNT });
    await f.controller.submitFromEntry();
    await expect(f.controller.confirm()).rejects.toThrow("Type AAPL");
    f.setAccount(DEMO_SIM_ACCOUNT); f.controller.syncContext();
    expect(f.controller.getSnapshot().confirmOrders).toBe(true);
    f.setAccounts(f.demo.accounts().map((account) => ({ ...account, tradingMode: undefined })));
    expect(() => f.controller.setConfirmOrders(false)).toThrow("Only simulation");
    expect(f.count("placeOrder")).toBe(0);
  });

  test.each(["warning", "errors", "delayed", "stale", "disclosure", "no impact"] as const)("fast mode still opens review for %s", async (risk) => {
    const f = setup({ ...fresh, realtime: risk !== "delayed", quoteAgeMs: risk === "stale" ? 70_000 : 0, previewError: risk === "errors" ? "Insufficient funds" : undefined });
    if (risk === "warning") f.demo.adapter.previewOrder = async () => ({ warnings: ["Review market risk"] });
    // A broker's terms for its figures, or for having none, are the user's to accept.
    if (risk === "disclosure") f.demo.adapter.previewOrder = async () => ({ impactSource: "broker", estimatedCost: 694.5, disclosure: "Estimated results." });
    if (risk === "no impact") f.demo.adapter.previewOrder = async () => ({ impactSource: "unavailable" });
    f.controller.setConfirmOrders(false);
    await f.controller.submitFromEntry();
    expect(f.controller.getSnapshot().phase).toBe("review");
    expect(f.count("placeOrder")).toBe(0);
  });

  test.each(["draft", "account", "mode", "config", "caps", "connection", "dispose"] as const)("a %s change during preview invalidates fast submission", async (change) => {
    const f = setup({ ...fresh, mode: "both" });
    const started = Promise.withResolvers<void>(), pending = Promise.withResolvers<BrokerOrderPreview>();
    f.demo.adapter.previewOrder = () => { started.resolve(); return pending.promise; };
    f.controller.setConfirmOrders(false);
    const action = f.controller.submitFromEntry();
    await started.promise;
    if (change === "draft") f.controller.setDraft({ ...f.demo.draft, quantity: 20 });
    if (change === "account") f.setAccount(DEMO_LIVE_ACCOUNT);
    if (change === "mode") f.setAccounts(f.demo.accounts().map((account) => ({ ...account, tradingMode: "live" })));
    if (change === "config") f.demo.instance.config.tradingEnabled = false;
    if (change === "caps") {
      const caps = f.demo.adapter.getTradingCapabilities!(f.demo.instance);
      f.demo.adapter.getTradingCapabilities = () => ({ ...caps, quantityStep: 100 });
    }
    if (change === "connection") f.demo.setConnected(false);
    if (change === "dispose") f.controller.dispose();
    pending.resolve({});
    await expect(action).rejects.toThrow("changed");
    expect(f.count("placeOrder")).toBe(0);
  });

  test("a stale quote request never reaches preview, and repeated entry actions cannot start parallel chains", async () => {
    const f = setup(fresh);
    const quote = Promise.withResolvers<ReturnType<typeof f.demo.quote>>();
    f.demo.adapter.getQuote = () => quote.promise;
    f.controller.setConfirmOrders(false);
    const pending = f.controller.submitFromEntry();
    await expect(f.controller.submitFromEntry()).rejects.toThrow("pending");
    await expect(f.controller.review()).rejects.toThrow("pending");
    f.controller.setDraft({ ...f.demo.draft, limitPrice: 300 });
    quote.resolve(f.demo.quote());
    await expect(pending).rejects.toThrow("changed");
    expect(f.count("previewOrder")).toBe(0);
    expect(f.count("placeOrder")).toBe(0);
  });

  test("fast UNKNOWN remains reconciliation-only, with no mutation retry or draft reset", async () => {
    const f = setup({ ...fresh, outcome: "unknown" });
    f.controller.setConfirmOrders(false);
    await f.controller.submitFromEntry();
    await expect(f.controller.submitFromEntry()).rejects.toThrow("Outcome unknown");
    expect(() => f.controller.setDraft(f.demo.draft)).toThrow("Outcome unknown");
    await f.controller.refreshResult();
    expect(f.controller.getSnapshot().result?.status).toBe("UNKNOWN");
    expect(f.count("placeOrder")).toBe(1);
  });

  test("quantity and price precision/increments block fast entry before any broker request", async () => {
    const f = setup(fresh);
    const caps = f.demo.adapter.getTradingCapabilities!(f.demo.instance);
    f.demo.adapter.getTradingCapabilities = () => ({ ...caps, fractionalQuantity: false, quantityStep: 2, priceStep: 0.05 });
    for (const patch of [{ quantity: 0 }, { quantity: 1.5 }, { quantity: 3 }, { limitPrice: 1.234 }, { limitPrice: 1.23 }, { orderType: "MKT" as const }]) {
      f.controller.setDraft({ ...f.demo.draft, ...patch });
      f.controller.setConfirmOrders(false);
      await expect(f.controller.submitFromEntry()).rejects.toThrow();
    }
    expect(f.count("getQuote") + f.count("previewOrder") + f.count("placeOrder")).toBe(0);
  });
});

describe("shared broker review and confirmation gate", () => {
  test("submission needs a broker preview of the exact current request and consumes it once", async () => {
    const { demo, controller, count } = setup();
    await expect(controller.confirm()).rejects.toThrow("Review");
    expect(count("placeOrder")).toBe(0);
    await controller.review();
    expect(count("previewOrder")).toBe(1);
    await controller.confirm();
    expect(count("placeOrder")).toBe(1);
    expect(demo.calls.find((call) => call.method === "placeOrder")?.request).toEqual(demo.draft);
    expect(controller.getSnapshot().result?.status).toBe("WORKING");
    await expect(controller.confirm()).rejects.toThrow("Review");
    expect(count("placeOrder")).toBe(1);
  });

  test.each([
    { quantity: 11 }, { limitPrice: 335 }, { tif: "GTC" }, { outsideRth: true }, { action: "SELL" },
  ] as Partial<BrokerOrderRequest>[])('an edit invalidates the preview: %j', async (patch) => {
    const { demo, controller, count } = setup();
    await controller.review();
    controller.setDraft({ ...demo.draft, ...patch });
    await expect(controller.confirm()).rejects.toThrow("Review");
    expect(controller.getSnapshot().review).toBeUndefined();
    expect(count("placeOrder")).toBe(0);
  });

  test("a mutable caller cannot change a reviewed snapshot without another preview", async () => {
    const { demo, controller } = setup();
    const request = structuredClone(demo.draft);
    controller.setDraft(request);
    request.quantity = 999;
    request.contract.symbol = "MSFT";
    await controller.review();
    expect(controller.getSnapshot().review?.request.quantity).toBe(10);
    expect(controller.getSnapshot().review?.request.contract.symbol).toBe("AAPL");
    expect(() => { controller.getSnapshot().review!.request.quantity = 999; }).toThrow();
    await controller.confirm();
    expect(demo.calls.find((call) => call.method === "placeOrder")?.request?.quantity).toBe(10);
  });

  test("an explicit account is required even when the broker exposes a default", async () => {
    const { controller, setAccount, count } = setup({ mode: "both" });
    setAccount(undefined);
    await expect(controller.review()).rejects.toThrow("Choose an account explicitly");
    expect(count("getQuote")).toBe(0);
    expect(count("previewOrder")).toBe(0);
    expect(count("placeOrder")).toBe(0);
  });

  test("LIVE and unknown accounts require typing the symbol", async () => {
    for (const unknown of [false, true]) {
      const { demo, controller, setAccounts, count } = setup({ mode: "live" });
      if (unknown) setAccounts(demo.accounts().map((account) => ({ ...account, tradingMode: undefined })));
      await controller.review();
      await expect(controller.confirm()).rejects.toThrow("Type AAPL");
      await expect(controller.confirm("10")).rejects.toThrow("Type AAPL");
      expect(count("placeOrder")).toBe(0);
      await controller.confirm("AAPL");
      expect(count("placeOrder")).toBe(1);
    }
  });

  test("turning trading off blocks preview, submission, modification and cancellation", async () => {
    const { demo, controller, count } = setup();
    await controller.review();
    const order = demo.order(demo.draft);
    demo.setTradingEnabled(false);
    await expect(controller.confirm()).rejects.toThrow("off");
    await expect(controller.review()).rejects.toThrow("off");
    expect(() => controller.beginModify(order)).toThrow("off");
    expect(() => controller.requestCancel(order)).toThrow("off");
    expect(count("placeOrder") + count("modifyOrder") + count("cancelOrder")).toBe(0);
  });

  test("a profile config, account or connection change invalidates review before submission", async () => {
    for (const change of ["config", "account", "connection"] as const) {
      const { demo, controller, setAccount, count } = setup({ mode: "both" });
      await controller.review();
      if (change === "config") demo.instance.config.clientSecret = "synthetic-changed-secret";
      if (change === "account") setAccount(DEMO_LIVE_ACCOUNT);
      if (change === "connection") demo.setConnected(false);
      await expect(controller.confirm()).rejects.toThrow();
      expect(controller.getSnapshot().review).toBeUndefined();
      expect(count("placeOrder")).toBe(0);
    }
  });

  test("late previews cannot authorize an edited request", async () => {
    const { demo, controller, count } = setup();
    const started = Promise.withResolvers<void>();
    const pending = Promise.withResolvers<BrokerOrderPreview>();
    demo.adapter.previewOrder = async () => { started.resolve(); return pending.promise; };
    const reviewing = controller.review();
    await started.promise;
    controller.setDraft({ ...demo.draft, quantity: 11 });
    pending.resolve(demo.preview(demo.draft));
    await expect(reviewing).rejects.toThrow("changed");
    await expect(controller.confirm()).rejects.toThrow("Review");
    expect(count("placeOrder")).toBe(0);
  });

  test("a newer review supersedes an earlier pending preview", async () => {
    const { demo, controller, count } = setup();
    const firstStarted = Promise.withResolvers<void>();
    const firstReply = Promise.withResolvers<BrokerOrderPreview>();
    let reads = 0;
    demo.adapter.previewOrder = async (_instance, request) => {
      if (++reads === 1) { firstStarted.resolve(); return firstReply.promise; }
      return demo.preview(request);
    };
    const first = controller.review();
    await firstStarted.promise;
    await controller.review();
    await controller.confirm();
    firstReply.resolve(demo.preview(demo.draft));
    await expect(first).rejects.toThrow("changed");
    expect(controller.getSnapshot().phase).toBe("result");
    expect(count("placeOrder")).toBe(1);
  });

  test("blocking preview errors never permit submission", async () => {
    const { controller, count } = setup({ previewError: "Insufficient buying power" });
    await controller.review();
    expect(controller.getSnapshot().review?.preview.errors).toEqual(["Insufficient buying power"]);
    await expect(controller.confirm()).rejects.toThrow("preview errors");
    expect(count("placeOrder")).toBe(0);
  });

  test("structured warnings replace legacy text, including an explicitly empty warning list", async () => {
    const { demo, controller } = setup();
    const legacy = "Legacy estimate and warning summary";
    for (const warnings of [["Structured warning"], [], undefined]) {
      demo.adapter.previewOrder = async () => ({ warnings, warningText: legacy });
      controller.setDraft(demo.draft);
      await controller.review();
      const result = controller.getSnapshot().review!.warnings;
      expect(result.includes(legacy)).toBe(warnings === undefined);
      expect(result.includes("Structured warning")).toBe(warnings?.length === 1);
    }
  });

  test("only adapter.getQuote can supply a price default", async () => {
    const { demo, controller, count } = setup();
    expect(() => controller.applyPriceDefault("ask")).toThrow("Load this broker");
    await controller.loadQuote();
    controller.applyPriceDefault("ask");
    expect(controller.getSnapshot().draft?.limitPrice).toBe(demo.quote().ask);
    expect(controller.getSnapshot().quote?.sourceLabel).toBe("Demo Broker, delayed");
    expect(count("getQuote")).toBe(1);
    controller.setDraft({ ...demo.draft, contract: { ...demo.draft.contract, symbol: "MSFT" } });
    expect(() => controller.applyPriceDefault("ask")).toThrow("Load this broker");
    // A sub-penny print takes the cent a stock above a dollar trades in, though the broker accepts five decimals.
    const capabilities = demo.adapter.getTradingCapabilities!;
    demo.adapter.getTradingCapabilities = (...args) => ({ ...capabilities(...args), priceDecimals: 5, priceStep: undefined });
    demo.adapter.getQuote = async (symbol) => ({ ...demo.quote(symbol), price: 336.4249 });
    controller.setDraft(demo.draft);
    await controller.loadQuote();
    controller.applyPriceDefault("last");
    expect(controller.getSnapshot().draft?.limitPrice).toBe(336.42);
  });

  test("review carries delayed, stale, market order and large order warnings", async () => {
    const { demo, controller } = setup({ quoteAgeMs: 15 * 60_000 });
    controller.setDraft({ ...demo.draft, orderType: "MKT", limitPrice: undefined, quantity: 30 });
    await controller.review();
    const warnings = controller.getSnapshot().review!.warnings.join(" ");
    expect(warnings).toContain("delayed");
    expect(warnings).toContain("stale");
    expect(warnings).toContain("market order");
    expect(warnings).toContain("25%");
  });

  test("review says a stop already through the market triggers at once, and not one beyond it", async () => {
    const { demo, controller } = setup({ quoteAgeMs: 0 });
    const stopWarning = async (action: "BUY" | "SELL", stopPrice: number) => {
      controller.setDraft({ ...demo.draft, action, orderType: "STP", limitPrice: undefined, stopPrice, quantity: 1 });
      await controller.review();
      return controller.getSnapshot().review!.warnings.join(" ").includes("triggers at once");
    };
    // The demo quote is 336.40 bid, 336.50 ask.
    expect(await stopWarning("BUY", 336.5)).toBe(true);
    expect(await stopWarning("BUY", 340)).toBe(false);
    expect(await stopWarning("SELL", 336.4)).toBe(true);
    expect(await stopWarning("SELL", 330)).toBe(false);
  });

  test("expired reviews and newly stale quotes need a new preview", async () => {
    const { controller, advance, count } = setup({ quoteAgeMs: 0 });
    await controller.review();
    advance(61_000);
    await expect(controller.confirm()).rejects.toThrow("expired");
    expect(count("placeOrder")).toBe(0);
  });

  test("a quote that ages during a slow preview is stale in the review warnings", async () => {
    const { demo, controller, advance } = setup({ quoteAgeMs: 0 });
    demo.adapter.previewOrder = async (_instance, request) => { advance(61_000); return demo.preview(request); };
    await controller.review();
    expect(controller.getSnapshot().quote?.stale).toBe(true);
    expect(controller.getSnapshot().review?.warnings.some((warning) => warning.includes("stale"))).toBe(true);
  });

  test("a broker without capability metadata stays read only", async () => {
    const { demo, controller, count } = setup();
    delete demo.adapter.getTradingCapabilities;
    await expect(controller.review()).rejects.toThrow("has not enabled");
    expect(count("previewOrder")).toBe(0);
  });

  test("broker capability combinations reject unsupported values before preview", async () => {
    const { demo, controller, count } = setup();
    const original = demo.adapter.getTradingCapabilities!;
    demo.adapter.getTradingCapabilities = (instance, contract, type) => ({ ...original(instance, contract, type), fractionalQuantity: false, extendedHours: false });
    for (const patch of [{ quantity: 0.5 }, { tif: "FOK" }, { outsideRth: true }, { limitPrice: 1.001 }, { quantity: NaN }]) {
      controller.setDraft({ ...demo.draft, ...patch });
      await expect(controller.review()).rejects.toThrow();
    }
    expect(count("previewOrder")).toBe(0);
  });

  test("extended hours obeys the broker's TIF constraints", async () => {
    const { demo, controller, count } = setup();
    const original = demo.adapter.getTradingCapabilities!;
    demo.adapter.getTradingCapabilities = (instance, contract, type) => ({ ...original(instance, contract, type), extendedHours: true, extendedHoursTif: ["DAY"] });
    controller.setDraft({ ...demo.draft, tif: "GTC", outsideRth: true });
    await expect(controller.review()).rejects.toThrow("time in force");
    expect(count("previewOrder")).toBe(0);
    controller.setDraft({ ...demo.draft, tif: "DAY", outsideRth: true });
    await controller.review();
    expect(count("previewOrder")).toBe(1);
  });

  test("sells require a known held quantity unless short selling is explicitly supported", async () => {
    const { demo, controller, setPosition, count } = setup();
    controller.setDraft({ ...demo.draft, action: "SELL", quantity: 26 });
    await expect(controller.review()).rejects.toThrow("exceeds the held position");
    setPosition(undefined);
    controller.setDraft({ ...demo.draft, action: "SELL" });
    await expect(controller.review()).rejects.toThrow("held quantity is unavailable");
    setPosition(-3);
    await expect(controller.review()).rejects.toThrow("exceeds the held position");
    expect(count("previewOrder")).toBe(0);
    const original = demo.adapter.getTradingCapabilities!;
    demo.adapter.getTradingCapabilities = (instance, contract, type) => ({ ...original(instance, contract, type), shortSelling: true });
    await controller.review();
    expect(count("previewOrder")).toBe(1);
  });

  test("changed holdings or account selection invalidates a reviewed sell", async () => {
    const { demo, controller, setPosition, setAccount, count } = setup({ mode: "both" });
    controller.setDraft({ ...demo.draft, action: "SELL" });
    await controller.review();
    setPosition(20);
    await expect(controller.confirm()).rejects.toThrow("Review");
    expect(count("placeOrder")).toBe(0);
    await controller.review();
    setAccount(DEMO_LIVE_ACCOUNT);
    setPosition(undefined);
    await expect(controller.confirm()).rejects.toThrow();
    expect(count("placeOrder")).toBe(0);
  });
});

describe("modification, cancellation and unknown outcomes", () => {
  test("a refused cancel or change says what became of the order instead of leaving its outcome unknown", async () => {
    const refused = (message: string) => Object.assign(new Error(message), { refused: true });
    const outcomes: BrokerOrderOutcome[] = [];
    const { demo, getContext } = setup({ realtime: true, quoteAgeMs: 0 });
    const controller = new BrokerTradingController({ getContext, onOutcome: (outcome) => outcomes.push(outcome) });
    const order = demo.order(demo.draft); demo.seedOrder(order);
    demo.adapter.cancelOrder = async () => { throw refused("Aries cannot find this order."); };
    const cancel = async () => { controller.requestCancel(order); await controller.confirmCancel(true); return outcomes.at(-1); };
    // It filled before the cancel arrived.
    demo.adapter.getOrderStatus = async () => ({ ...order, status: "FILLED", filled: order.quantity, remaining: 0 });
    expect(await cancel()).toMatchObject({ title: "Already filled", type: "info" });
    expect(controller.getSnapshot()).toMatchObject({ result: { status: "FILLED" }, error: undefined });
    // It was replaced elsewhere: a new native order at a new price, under the same handle.
    demo.adapter.getOrderStatus = async () => ({ ...order, brokerOrderId: "replacement", limitPrice: order.limitPrice! + 1 });
    expect(await cancel()).toMatchObject({ title: "Order changed in Demo Broker, refreshed", type: "info", order: { brokerOrderId: "replacement" } });
    // It stands as it was: the broker's reason, and the order can be cancelled again.
    demo.adapter.getOrderStatus = async () => structuredClone(order);
    expect(await cancel()).toMatchObject({ title: "Aries cannot find this order", type: "error" });
    expect(controller.getSnapshot().result?.status).toBe(order.status);
    expect(() => controller.requestCancel(order)).not.toThrow();
    // A refused change of an order as it was keeps the ticket on the change, with the reason in the form.
    controller.reset();
    demo.adapter.modifyOrder = async () => { throw refused("Aries refused the change."); };
    controller.beginModify(order);
    controller.setDraft({ ...controller.getSnapshot().draft!, limitPrice: order.limitPrice! - 1 });
    await controller.review(); await controller.confirm();
    expect(controller.getSnapshot()).toMatchObject({ phase: "editing", modifying: true, error: "Aries refused the change" });
    // A refused placement placed nothing.
    controller.reset();
    demo.adapter.placeOrder = async () => { throw refused("Aries rejected this order."); };
    controller.setDraft(demo.draft);
    await controller.review(); await controller.confirm();
    expect(controller.getSnapshot()).toMatchObject({ phase: "editing", result: undefined, error: "Aries rejected this order" });
    expect(outcomes).toHaveLength(3);
  });

  test("modification of price or quantity requires another exact review", async () => {
    const { demo, controller, count } = setup();
    const order = demo.order(demo.draft);
    demo.seedOrder(order);
    controller.beginModify(order);
    expect(controller.getSnapshot().modifying).toBe(true);
    controller.setDraft({ ...controller.getSnapshot().draft!, quantity: 12, limitPrice: 335 });
    expect(controller.getSnapshot().modifying).toBe(true);
    await expect(controller.confirm()).rejects.toThrow("Review");
    await controller.review();
    expect(controller.getSnapshot().review?.mode).toBe("modify");
    await controller.confirm();
    expect(count("modifyOrder")).toBe(1);
    expect(count("placeOrder")).toBe(0);
    expect(demo.calls.find((call) => call.method === "modifyOrder")?.request).toMatchObject({ quantity: 12, limitPrice: 335 });
    controller.reset();
    expect(controller.getSnapshot().modifying).toBe(false);
  });

  test("changing an instrument during modification cannot turn it into a new placement", () => {
    const { demo, controller } = setup();
    controller.beginModify(demo.order(demo.draft));
    expect(() => controller.setDraft({ ...demo.draft, contract: { ...demo.draft.contract, symbol: "MSFT" } })).toThrow("modification keeps");
  });

  test("a holdings refresh invalidates a sell modification review without turning it into a placement", async () => {
    const { demo, controller, setPosition, count } = setup();
    const request = { ...demo.draft, action: "SELL" as const };
    const order = demo.order(request); demo.seedOrder(order);
    controller.beginModify(order);
    await controller.review();
    setPosition(20);
    await expect(controller.confirm()).rejects.toThrow("Review");
    expect(controller.getSnapshot().modifying).toBe(true);
    await controller.review();
    await controller.confirm();
    expect(count("modifyOrder")).toBe(1);
    expect(count("placeOrder")).toBe(0);
  });

  test("order actions use that order's capabilities rather than the current ticket instrument", () => {
    const { demo, controller } = setup();
    const capabilities = demo.adapter.getTradingCapabilities!;
    demo.adapter.getTradingCapabilities = (instance, contract, orderType) => ({ ...capabilities(instance, contract, orderType), cancel: contract?.secType !== "OPT", modify: contract?.secType !== "OPT" });
    const option = demo.order({ ...demo.draft, contract: { ...demo.draft.contract, secType: "OPT" } });
    expect(() => controller.requestCancel(option)).toThrow("does not support cancelling");
    expect(() => controller.beginModify(option)).toThrow("does not support modifying");
  });

  test("an expired review says so after the ticket asks for a fresh quote", async () => {
    const { controller, advance } = setup();
    await controller.review();
    advance(61_000);
    await expect(controller.confirm()).rejects.toThrow("review expired");
    await controller.loadQuote();
    expect(controller.getSnapshot()).toMatchObject({ phase: "editing", error: "The review expired or the quote became stale. Review again." });
  });

  test("an order the broker is still replacing can be cancelled but not changed again", async () => {
    const { demo, controller, count } = setup();
    const order = demo.order(demo.draft, "PENDING_REPLACE"); demo.seedOrder(order);
    expect(() => controller.beginModify(order)).toThrow("has not taken the last change");
    controller.requestCancel(order);
    await controller.confirmCancel(true);
    expect(count("cancelOrder")).toBe(1);
  });

  test("cancel requires an explicit current-account confirmation and can be declined", async () => {
    const { demo, controller, setAccount, count } = setup({ mode: "both" });
    const order = demo.order(demo.draft); demo.seedOrder(order);
    await expect(controller.confirmCancel(true)).rejects.toThrow("Confirm cancellation");
    controller.requestCancel(order);
    await controller.confirmCancel(false);
    expect(count("cancelOrder")).toBe(0);
    controller.requestCancel(order);
    setAccount(DEMO_LIVE_ACCOUNT);
    await expect(controller.confirmCancel(true)).rejects.toThrow();
    expect(count("cancelOrder")).toBe(0);
    setAccount(DEMO_SIM_ACCOUNT);
    controller.requestCancel(order);
    await controller.confirmCancel(true);
    expect(count("cancelOrder")).toBe(1);
    expect(controller.getSnapshot().result?.status).toBe("PENDING_CANCEL");
  });

  test("concurrent confirms issue only one mutation", async () => {
    const { demo, controller } = setup();
    const pending = Promise.withResolvers<ReturnType<typeof demo.order>>();
    let placements = 0;
    demo.adapter.placeOrder = async () => { placements++; return pending.promise; };
    await controller.review();
    const placing = controller.confirm();
    await expect(controller.confirm()).rejects.toThrow("already pending");
    expect(() => controller.setDraft(demo.draft)).toThrow("already pending");
    pending.resolve(demo.order(demo.draft));
    await placing;
    expect(placements).toBe(1);
  });

  test("uncertain placement never retries or identifies another order by its symbol", async () => {
    const { controller, count } = setup({ outcome: "unknown" });
    await controller.review();
    await controller.confirm();
    expect(controller.getSnapshot().result?.status).toBe("UNKNOWN");
    expect(controller.getSnapshot().resultQuantities).toBe("unconfirmed");
    await expect(controller.confirm()).rejects.toThrow("Outcome unknown");
    expect(() => controller.reset()).toThrow("Outcome unknown");
    await controller.refreshResult();
    expect(controller.getSnapshot().result?.status).toBe("UNKNOWN");
    expect(count("placeOrder")).toBe(1);
  });

  test("an unknown placement stays the result through a reconnect, a refresh and an account change, and is never placed again", async () => {
    const { demo, controller, count, setAccount } = setup({ outcome: "unknown" });
    await controller.review();
    await controller.confirm();
    const unknown = controller.getSnapshot().result;
    expect(unknown?.status).toBe("UNKNOWN");
    demo.setOutcome("working");
    demo.setConnected(false);
    controller.syncContext();
    demo.setConnected(true);
    controller.syncContext();
    await controller.refreshResult();
    setAccount(DEMO_LIVE_ACCOUNT);
    controller.syncContext();
    expect(controller.getSnapshot()).toMatchObject({ phase: "result", result: unknown });
    await expect(controller.review()).rejects.toThrow("Outcome unknown");
    await expect(controller.submitFromEntry()).rejects.toThrow("Outcome unknown");
    expect(count("previewOrder")).toBe(1);
    expect(count("placeOrder")).toBe(1);
  });

  test("an acknowledgement for another account becomes unknown without another mutation", async () => {
    const { demo, controller } = setup();
    let placements = 0;
    demo.adapter.placeOrder = async (_instance, request) => { placements++; return demo.order({ ...request, accountId: DEMO_LIVE_ACCOUNT }); };
    await controller.review();
    await controller.confirm();
    expect(controller.getSnapshot().result).toMatchObject({ status: "UNKNOWN", accountId: DEMO_SIM_ACCOUNT });
    expect(placements).toBe(1);
  });

  test.each(["modify", "cancel"] as const)("lost %s acknowledgement keeps quantities last known until an actual status response", async (operation) => {
    const { demo, controller } = setup({ outcome: "unknown", realtime: true, quoteAgeMs: 0 });
    const order = demo.order(demo.draft, "PARTIALLY_FILLED");
    demo.seedOrder(order);
    if (operation === "modify") {
      controller.beginModify(order);
      controller.setDraft({ ...controller.getSnapshot().draft!, quantity: order.quantity + 2 });
      await controller.review();
      await controller.confirm();
    } else {
      controller.requestCancel(order);
      await controller.confirmCancel(true);
    }
    expect(controller.getSnapshot()).toMatchObject({ resultQuantities: "last-known", result: { status: "UNKNOWN", filled: order.filled, remaining: order.remaining } });
    demo.adapter.getOrderStatus = async () => null;
    demo.adapter.listOpenOrders = async () => [];
    await controller.refreshResult();
    expect(controller.getSnapshot().resultQuantities).toBe("last-known");
    demo.adapter.getOrderStatus = async () => ({ ...order, status: "FILLED", filled: order.quantity, remaining: 0 });
    await controller.refreshResult();
    expect(controller.getSnapshot()).toMatchObject({ resultQuantities: "confirmed", result: { filled: order.quantity, remaining: 0 } });
  });

  test("uncertain cancellation stays unknown when open orders no longer contains it", async () => {
    const { demo, controller, count } = setup({ outcome: "unknown" });
    const order = demo.order(demo.draft); demo.seedOrder(order);
    controller.requestCancel(order);
    await controller.confirmCancel(true);
    demo.adapter.listOpenOrders = async () => [];
    await controller.refreshResult();
    expect(controller.getSnapshot().result?.status).toBe("UNKNOWN");
    expect(() => controller.requestCancel(controller.getSnapshot().result!)).toThrow("Outcome unknown");
    expect(count("cancelOrder")).toBe(1);
  });

  test("explicit terminal lookup confirms cancellation but rejects an unrelated native identity", async () => {
    const { demo, controller, count } = setup();
    const order = demo.order(demo.draft); demo.seedOrder(order);
    controller.requestCancel(order);
    await controller.confirmCancel(true);
    demo.adapter.listOpenOrders = async () => [];
    demo.adapter.getOrderStatus = async () => null;
    await controller.refreshResult();
    expect(controller.getSnapshot().result?.status).toBe("PENDING_CANCEL");
    demo.adapter.getOrderStatus = async () => ({ ...order, status: "CANCELED", brokerOrderId: "unrelated" });
    await controller.refreshResult();
    expect(controller.getSnapshot().result?.status).toBe("PENDING_CANCEL");
    demo.adapter.getOrderStatus = async () => ({ ...order, status: "CANCELED" });
    await controller.refreshResult();
    expect(controller.getSnapshot().result?.status).toBe("CANCELED");
    expect(count("cancelOrder")).toBe(1);
  });
});

describe("spreads", () => {
  const leg = (strike: number, action: "BUY" | "SELL") => ({ action, ratio: 1, contract: { brokerId: "demo-broker", brokerInstanceId: "demo-simulation-profile", symbol: "AAPL",
    localSymbol: `AAPL261026C00${strike}000`, secType: "OPT", currency: "USD", lastTradeDateOrContractMonth: "20261026", right: "C" as const, strike, multiplier: "100" } });
  const spread = (draft: BrokerOrderRequest, changes: Partial<BrokerOrderRequest> = {}): BrokerOrderRequest => ({ ...draft, orderType: "LMT", quantity: 2, limitPrice: 0.3,
    contract: { ...draft.contract, secType: "BAG", exchange: "SMART", multiplier: "100" }, legs: [leg(345, "BUY"), leg(350, "SELL")], ...changes });

  test("a spread is priced from its legs at this broker, placed with them, and its short leg needs no stock held", async () => {
    const f = setup({ realtime: true, quoteAgeMs: 0 });
    f.setPosition(0);
    f.controller.setDraft(spread(f.demo.draft));
    await f.controller.review();
    // Debit side: buy the 345 at 2.85 and sell the 350 at 2.50 at once, or the reverse at the bids.
    expect(f.controller.getSnapshot().quote?.quote).toMatchObject({ bid: 0.15, ask: 0.35, price: 0.25 });
    expect(f.controller.getSnapshot().quote?.legs?.map((quote) => quote.symbol)).toEqual(["AAPL261026C00345000", "AAPL261026C00350000"]);
    await f.controller.confirm();
    expect(f.demo.calls.find((call) => call.method === "placeOrder")?.request?.legs?.map((value) => `${value.action} ${value.contract.strike}`)).toEqual(["BUY 345", "SELL 350"]);
    // A modification keeps the legs it was placed with.
    f.controller.beginModify(f.controller.getSnapshot().result!);
    expect(() => f.controller.setDraft({ ...f.controller.getSnapshot().draft!, legs: [leg(345, "BUY"), leg(355, "SELL")] })).toThrow("legs");
  });

  test("a spread whose legs stream reviews at the streamed net quote, without asking for a delayed one", async () => {
    const f = setup({ realtime: true, quoteAgeMs: 0 });
    f.setPosition(0);
    f.controller.setDraft(spread(f.demo.draft));
    for (const [symbol, bid] of [["AAPL261026C00345000", 2.7], ["AAPL261026C00350000", 2.5]] as const) {
      f.controller.applyStreamQuote(symbol, { ...await f.demo.adapter.getQuote!(symbol, f.demo.instance), bid, ask: bid + 0.1, delivery: "stream" });
    }
    const asked = f.count("getQuote");
    await f.controller.review();
    expect(f.count("getQuote")).toBe(asked);
    expect(f.controller.getSnapshot().quote?.quote).toMatchObject({ bid: 0.1, ask: 0.3 });
  });

  test("a spread the broker cannot take as one order does not reach review", async () => {
    const f = setup({ realtime: true, quoteAgeMs: 0 });
    for (const [legs, message] of [[[leg(345, "BUY")], "2 to 4 legs"], [[leg(345, "BUY"), leg(345, "SELL")], "only one leg"],
      [[leg(345, "BUY"), { ...leg(350, "SELL"), contract: { ...leg(350, "SELL").contract, symbol: "MSFT" } }], "underlying"]] as const) {
      f.controller.setDraft(spread(f.demo.draft, { legs: [...legs] }));
      await expect(f.controller.review()).rejects.toThrow(message);
    }
    expect(f.count("previewOrder")).toBe(0);
  });
});

describe("brackets, OCO pairs and trailing stops", () => {
  const fresh = { realtime: true, quoteAgeMs: 0 };
  test("a broker that does not declare one refuses it before any broker request, so no bare entry can be placed", async () => {
    const f = setup(fresh);
    const caps = f.demo.adapter.getTradingCapabilities!.bind(f.demo.adapter);
    f.demo.adapter.getTradingCapabilities = (instance, contract, type) => ({ ...caps(instance, contract, type), orderClasses: undefined, trailing: undefined, orderTypes: ["MKT", "LMT", "STP", "STP LMT"] });
    for (const draft of [
      { ...f.demo.draft, orderClass: "bracket", takeProfitPrice: 345, stopLossPrice: 330 },
      { ...f.demo.draft, action: "SELL", orderClass: "oco", limitPrice: 345, stopLossPrice: 330 },
      { ...f.demo.draft, orderType: "TRAIL", limitPrice: undefined, trailingAmount: 2 },
    ] as BrokerOrderRequest[]) {
      f.controller.setDraft(draft);
      await expect(f.controller.review()).rejects.toThrow(/does not (take|support)/);
    }
    expect(f.count("previewOrder")).toBe(0);
    expect(f.count("placeOrder")).toBe(0);
  });

  test.each([
    ["take profit at the entry", { takeProfitPrice: 336.5 }, /take profit must be above the entry/],
    ["stop loss above the entry", { stopLossPrice: 337 }, /stop loss must be below the entry/],
    ["no exit at all", {}, /take profit, a stop loss or both/],
  ] as const)("a buy bracket with a %s is refused", async (_name, exits, message) => {
    const f = setup(fresh);
    f.controller.setDraft({ ...f.demo.draft, orderClass: "bracket", ...exits });
    await expect(f.controller.review()).rejects.toThrow(message);
  });

  test("a sell bracket mirrors the sides, and a market entry checks its exits against each other", async () => {
    const f = setup(fresh);
    f.controller.setDraft({ ...f.demo.draft, action: "SELL", quantity: 10, orderClass: "bracket", takeProfitPrice: 330, stopLossPrice: 345 });
    await f.controller.review();
    f.controller.setDraft({ ...f.demo.draft, orderType: "MKT", limitPrice: undefined, orderClass: "bracket", takeProfitPrice: 330, stopLossPrice: 345 });
    await expect(f.controller.review()).rejects.toThrow(/take profit must be above the stop loss/);
  });

  test("a bracket places as one order with its exits, and review warns about a stop loss already through the market", async () => {
    const f = setup(fresh);
    f.controller.setDraft({ ...f.demo.draft, orderClass: "bracket", takeProfitPrice: 350, stopLossPrice: 336.45 });
    await f.controller.review();
    expect(f.controller.getSnapshot().review?.warnings).toContain("The stop loss is through the market, so it triggers as soon as the entry fills.");
    await f.controller.confirm();
    const placed = f.demo.calls.filter((call) => call.method === "placeOrder");
    expect(placed).toHaveLength(1);
    expect(placed[0]!.request).toMatchObject({ orderClass: "bracket", takeProfitPrice: 350, stopLossPrice: 336.45 });
  });

  test("an entry resting away from the market measures its exits from its own price, not the quote", async () => {
    const f = setup(fresh);
    // A buy limit at 320 fills at 320, under a take profit at 335, though 335 is under the bid now.
    f.controller.setDraft({ ...f.demo.draft, limitPrice: 320, orderClass: "bracket", takeProfitPrice: 335, stopLossPrice: 310 });
    await f.controller.review();
    expect(f.controller.getSnapshot().review?.warnings.filter((text) => /through the market/.test(text))).toEqual([]);
    // At the market, the same take profit fills as soon as the entry does.
    f.controller.setDraft({ ...f.demo.draft, orderType: "MKT", limitPrice: undefined, orderClass: "bracket", takeProfitPrice: 335, stopLossPrice: 310 });
    await f.controller.review();
    expect(f.controller.getSnapshot().review?.warnings).toContain("The take profit is through the market, so it fills as soon as the entry does.");
  });

  test("exits without a class, or a trailing unit the broker does not declare, are refused before any broker request", async () => {
    const f = setup(fresh);
    for (const exits of [{ takeProfitPrice: 345 }, { stopLossPrice: 330 }]) {
      f.controller.setDraft({ ...f.demo.draft, ...exits });
      await expect(f.controller.review()).rejects.toThrow(/Remove the take profit and stop loss, or make the order a bracket/);
    }
    const caps = f.demo.adapter.getTradingCapabilities!.bind(f.demo.adapter);
    f.demo.adapter.getTradingCapabilities = (instance, contract, type) => ({ ...caps(instance, contract, type), trailing: ["amount"] });
    f.controller.setDraft({ ...f.demo.draft, orderType: "TRAIL", limitPrice: undefined, trailingPercent: 2 } as BrokerOrderRequest);
    await expect(f.controller.review()).rejects.toThrow(/takes a trailing stop in price, not percent/);
    expect(f.count("previewOrder")).toBe(0);
  });

  test("an OCO pair is a limit beyond its stop on one side", async () => {
    const f = setup(fresh);
    f.controller.setDraft({ ...f.demo.draft, action: "SELL", quantity: 10, orderClass: "oco", limitPrice: 330, stopLossPrice: 340 });
    await expect(f.controller.review()).rejects.toThrow(/sell OCO's limit sits above its stop/);
    f.controller.setDraft({ ...f.demo.draft, action: "SELL", quantity: 10, orderClass: "oco", limitPrice: 350, stopLossPrice: 330 });
    await f.controller.review();
    expect(f.controller.getSnapshot().phase).toBe("review");
  });

  test("a trailing stop takes one distance in a unit the broker declares, and a change keeps its unit", async () => {
    const f = setup(fresh);
    const trail = { ...f.demo.draft, orderType: "TRAIL", limitPrice: undefined } as BrokerOrderRequest;
    f.controller.setDraft({ ...trail, trailingPercent: 100 });
    await expect(f.controller.review()).rejects.toThrow(/valid trailing distance/);
    f.controller.setDraft({ ...trail, trailingAmount: 1.5, trailingPercent: 2 });
    await expect(f.controller.review()).rejects.toThrow(/in price or in percent/);
    f.controller.setDraft({ ...trail, trailingPercent: 2 });
    await f.controller.review();
    await f.controller.confirm();
    const working = f.controller.getSnapshot().result!;
    f.controller.reset();
    f.controller.beginModify(working);
    expect(f.controller.getSnapshot().draft).toMatchObject({ orderType: "TRAIL", trailingPercent: 2 });
    expect(() => f.controller.setDraft({ ...f.controller.getSnapshot().draft!, trailingPercent: undefined, trailingAmount: 1 })).toThrow(/keeps the original/);
  });

  test("an account whose own brokerage runs a bracket takes one; another account of the same broker refuses it before any broker request", async () => {
    const f = setup({ ...fresh, mode: "both" });
    const caps = f.demo.adapter.getTradingCapabilities!.bind(f.demo.adapter);
    // An aggregator: no class for every account, each account's own on the account.
    f.demo.adapter.getTradingCapabilities = (instance, contract, type) => ({ ...caps(instance, contract, type), orderClasses: undefined });
    f.setAccounts(f.demo.accounts().map((account) => account.accountId === DEMO_SIM_ACCOUNT ? { ...account, orderClasses: ["bracket"] } : account));
    const bracket = { ...f.demo.draft, accountId: DEMO_SIM_ACCOUNT, orderClass: "bracket", takeProfitPrice: 350, stopLossPrice: 330 } as BrokerOrderRequest;
    f.controller.setDraft(bracket);
    await f.controller.review();
    expect(f.count("previewOrder")).toBe(1);
    f.controller.reset();
    f.controller.setDraft({ ...bracket, action: "SELL", quantity: 10, orderClass: "oco", limitPrice: 350, takeProfitPrice: undefined });
    await expect(f.controller.review()).rejects.toThrow(/does not take OCO orders/);
    f.setAccount(DEMO_LIVE_ACCOUNT);
    f.controller.syncContext();
    f.controller.setDraft({ ...bracket, accountId: DEMO_LIVE_ACCOUNT });
    await expect(f.controller.review()).rejects.toThrow(/does not take brackets/);
    expect(f.count("previewOrder")).toBe(1);
  });

  test("one order of a group the broker holds together is not changed alone", async () => {
    const f = setup(fresh);
    const caps = f.demo.adapter.getTradingCapabilities!.bind(f.demo.adapter);
    f.demo.adapter.getTradingCapabilities = (instance, contract, type) => ({ ...caps(instance, contract, type), linkedOrders: "group" });
    f.controller.setDraft({ ...f.demo.draft, orderClass: "bracket", takeProfitPrice: 350, stopLossPrice: 330 });
    await f.controller.review();
    await f.controller.confirm();
    const entry = f.controller.getSnapshot().result!;
    expect(entry.linkGroup).toBeDefined();
    f.controller.reset();
    expect(() => f.controller.beginModify(entry)).toThrow("The broker cannot change one order of a bracket or OCO pair. Cancel the group and place it again.");
    // An order of no group still changes, and so does a group's order where the broker changes each alone.
    f.controller.beginModify(f.demo.order(f.demo.draft));
    f.controller.reset();
    f.demo.adapter.getTradingCapabilities = caps;
    f.controller.beginModify(entry);
    expect(f.controller.getSnapshot().modifying).toBe(true);
  });

  test("a bracket the broker took before listing its orders is followed by its group to the entry it lists", async () => {
    const f = setup(fresh);
    const place = f.demo.adapter.placeOrder!.bind(f.demo.adapter);
    // The broker's answer names the group, not yet the entry's own id.
    f.demo.adapter.placeOrder = async (instance, request) => {
      const { brokerOrderId: _id, ...placed } = await place(instance, request);
      return { ...placed, orderId: 9_001, status: "PENDING_NEW" };
    };
    f.controller.setDraft({ ...f.demo.draft, orderClass: "bracket", takeProfitPrice: 350, stopLossPrice: 330 });
    await f.controller.review();
    await f.controller.confirm();
    const pending = f.controller.getSnapshot().result!;
    expect(pending).toMatchObject({ orderId: 9_001, status: "PENDING_NEW", linkRole: "entry" });
    const listed = await f.demo.adapter.listOpenOrders!(f.demo.instance);
    const exit = listed.find((order) => order.linkGroup === pending.linkGroup && order.linkRole === "takeProfit")!;
    expect(f.controller.applyOrderUpdate(exit)).toBe(pending);
    const entry = listed.find((order) => order.linkGroup === pending.linkGroup && order.linkRole === "entry")!;
    expect(f.controller.applyOrderUpdate(entry)).toMatchObject({ orderId: entry.orderId, brokerOrderId: entry.brokerOrderId, status: "WORKING" });
    expect(f.controller.getSnapshot().resultQuantities).toBe("confirmed");
  });

  test("order feed backs off for Retry-After on rate_limited without tight-looping on refresh, then recovers", async () => {
    const timers: Array<{ delay: number; fn: () => void; cleared: boolean }> = [];
    const origSetTimeout = globalThis.setTimeout;
    const origClearTimeout = globalThis.clearTimeout;
    const origNow = Date.now;
    let now = 100_000;
    Date.now = () => now;
    (globalThis as any).setTimeout = (fn: () => void, delay = 0) => {
      const entry = { delay, fn, cleared: false };
      timers.push(entry);
      return entry;
    };
    (globalThis as any).clearTimeout = (entry: any) => {
      if (entry && typeof entry === "object") entry.cleared = true;
    };
    brokerOrderFeed.clear();
    try {
      const demo = createDemoBroker();
      let calls = 0;
      let rateLimited = true;
      let releaseFirst!: () => void;
      const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
      demo.adapter.listOpenOrders = async () => {
        calls += 1;
        if (calls === 1) await firstGate;
        if (rateLimited) throw new ApiRequestError("SnapTrade is busy.", 503, 45_000, "rate_limited");
        return [];
      };
      const release = brokerOrderFeed.hold(demo.adapter, demo.instance);
      try {
        // Trigger a concurrent refresh while the first read is in flight (sets rereadAfter).
        brokerOrderFeed.refresh(demo.instance.id);
        releaseFirst();
        for (let i = 0; i < 6; i += 1) await Promise.resolve();

        // Must NOT immediately re-read on rate_limited, and must schedule >= 45_500ms away.
        expect(calls).toBe(1);
        expect(brokerOrderFeed.snapshot(demo.instance.id).failed).toBe(true);
        const activeTimer = timers.filter((entry) => !entry.cleared).at(-1);
        expect(activeTimer).toBeDefined();
        expect(activeTimer!.delay).toBeGreaterThanOrEqual(45_500);

        // Calling refresh() while inside the cooldown does not fire a network call.
        now += 10_000;
        brokerOrderFeed.refresh(demo.instance.id);
        for (let i = 0; i < 4; i += 1) await Promise.resolve();
        expect(calls).toBe(1);

        // Once the backoff timer fires and the broker answers, the feed recovers.
        now += 36_000;
        rateLimited = false;
        activeTimer!.fn();
        for (let i = 0; i < 6; i += 1) await Promise.resolve();
        expect(calls).toBe(2);
        expect(brokerOrderFeed.snapshot(demo.instance.id).failed).toBe(false);
      } finally {
        release();
        brokerOrderFeed.clear();
      }
    } finally {
      Date.now = origNow;
      globalThis.setTimeout = origSetTimeout;
      globalThis.clearTimeout = origClearTimeout;
    }
  });
});

test("a broker message identical to local quote validation keeps its origin", async () => {
  const f = setup();
  const message = "The broker returned no usable quote for this instrument.";
  f.demo.adapter.getQuote = async () => f.demo.quote("MSFT");
  await expect(f.controller.loadQuote()).rejects.toThrow(message);
  expect(f.controller.getSnapshot()).toMatchObject({ error: message, clientError: true });
  f.demo.adapter.getQuote = async () => { throw new Error(message); };
  await expect(f.controller.loadQuote()).rejects.toThrow(message);
  expect(f.controller.getSnapshot()).toMatchObject({ error: message, clientError: false });
  expect(f.count("placeOrder")).toBe(0);
});

test("a preview the broker refuses, blocks or warns about keeps its words, and the ticket's own checks stay the ticket's", async () => {
  const f = setup();
  const preview = f.demo.adapter.previewOrder!;
  // "Settings" is also a menu word in every dictionary; the other is the ticket's own fallback.
  for (const message of ["Settings", "The broker could not preview this order."]) {
    f.demo.adapter.previewOrder = async () => { throw Object.assign(new Error(message), { refused: true }); };
    await expect(f.controller.review()).rejects.toThrow(message);
    expect(f.controller.getSnapshot()).toMatchObject({ phase: "editing", error: message, clientError: false });
  }
  f.demo.adapter.previewOrder = async () => { throw { status: 403, body: "<html>private</html>" }; };
  await expect(f.controller.review()).rejects.toBeDefined();
  expect(f.controller.getSnapshot()).toMatchObject({ error: "The broker could not preview this order.", clientError: true });

  const delayed = "The broker quote is delayed.";
  f.demo.adapter.previewOrder = async (...args) => ({ ...await preview(...args), warnings: undefined, warningText: delayed, errors: ["Settings"] });
  await f.controller.review();
  const review = f.controller.getSnapshot().review!;
  expect(ticketWarnings(review.warnings, review.preview)).toEqual([delayed, "The broker quote is stale. Prices may have changed."]);
  expect(f.controller.getSnapshot()).toMatchObject({ error: "The broker preview has blocking errors.", clientError: true, review: { preview: { errors: ["Settings"] } } });
  await expect(f.controller.confirm()).rejects.toThrow("Resolve the broker preview errors before submitting.");
  expect(f.count("placeOrder")).toBe(0);
});
