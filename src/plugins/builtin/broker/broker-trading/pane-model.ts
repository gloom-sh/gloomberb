import { canonicalExchange, parsePublicTickerKey } from "../../../../utils/exchanges";
import { parseOptionTicker } from "../../../../utils/options";
import { normalizeAssetCategory } from "../../../../utils/asset-category";
import { classifyInstrumentType } from "../../../../tickers/instrument-kind";
import type { PaneTickerIdentity } from "../../../../state/hooks/pane-ticker";
import type { BrokerAdapter, BrokerPosition } from "../../../../types/broker";
import type { BrokerInstanceConfig } from "../../../../types/config";
import type { BrokerContractRef } from "../../../../types/instrument";
import type { Quote } from "../../../../types/financials";
import type { BrokerAccount, BrokerOrderRequest, BrokerTradingCapabilities } from "../../../../types/trading";
import type { BrokerAccountChoice } from "./account-picker";
import { reverseStrategy, strategyContract, strategyOrderLegs, type StrategyIntent } from "./strategy";
import { trailingUnit } from "./linked-orders";

/** Successful broker reads may publish status heartbeats. They must not schedule another read. */
export function subscribeTradingStatus(broker: BrokerAdapter, profile: BrokerInstanceConfig, onChange: () => void): () => void {
  const key = () => {
    const status = broker.getStatus?.(profile);
    return JSON.stringify([status?.state, status?.mode, status?.quoteData, status?.canTrade, status?.tradingOptInScope, status?.tradingOptInRevision]);
  };
  let previous = key();
  return broker.subscribeStatus?.(profile, () => {
    const next = key();
    if (next === previous) return;
    previous = next;
    onChange();
  }) ?? (() => {});
}

export interface ProfileAccountChoice extends BrokerAccountChoice { profileId: string; accountId: string }

export function ticketAccountChoiceKey(profileId: string, accountId: string): string { return JSON.stringify([profileId, accountId]); }

export function buildTicketAccountChoices(profiles: { profile: BrokerInstanceConfig; accounts: BrokerAccount[] }[]): ProfileAccountChoice[] {
  return profiles.flatMap(({ profile, accounts }) => accounts.map((account, index) => ({
    value: ticketAccountChoiceKey(profile.id, account.accountId), label: account.name || `Account ${index + 1}`, profileLabel: profile.label,
    tradingMode: account.tradingMode, profileId: profile.id, accountId: account.accountId,
  })));
}

export interface TicketPositionSnapshot {
  profile: BrokerInstanceConfig;
  positions: BrokerPosition[];
  fetchedAt: number;
}

/** A missing or expired snapshot is unknown, while a successful empty snapshot means zero. */
export function ticketPositionContext(
  snapshot: TicketPositionSnapshot | undefined, profile: BrokerInstanceConfig, accountId: string | undefined, contract: BrokerContractRef, now = Date.now(),
): { quantity: number; avgCost?: number; pnl?: number } | undefined {
  if (!snapshot || !accountId || snapshot.profile.id !== profile.id || snapshot.profile.config !== profile.config || now - snapshot.fetchedAt > 60_000 || !contract.symbol) return undefined;
  const normalize = (symbol: string) => symbol.replace(/^O:/, "").replace(/\s+/g, "").toUpperCase();
  const stock = (type: string | undefined) => !type || type === "STK" || type === "ETF";
  const matched = snapshot.positions.filter((position) => {
    if (position.accountId !== accountId) return false;
    const held = position.brokerContract;
    if (!held) return stock(contract.secType) && stock(position.assetCategory) && normalize(position.ticker) === normalize(contract.symbol);
    if (held.brokerId !== contract.brokerId || (held.brokerInstanceId && held.brokerInstanceId !== profile.id)) return false;
    if (held.conId !== undefined && contract.conId !== undefined) return held.conId === contract.conId;
    if (!(stock(held.secType) && stock(contract.secType)) && held.secType !== contract.secType) return false;
    if (held.localSymbol && contract.localSymbol && normalize(held.localSymbol) === normalize(contract.localSymbol) && (stock(contract.secType) || normalize(contract.localSymbol) !== normalize(contract.symbol))) return true;
    if (normalize(held.symbol) !== normalize(contract.symbol)) return false;
    if (stock(contract.secType)) return true;
    return !!contract.lastTradeDateOrContractMonth && held.lastTradeDateOrContractMonth === contract.lastTradeDateOrContractMonth && held.right === contract.right && held.strike === contract.strike && held.multiplier === contract.multiplier;
  });
  if (matched.some((position) => !Number.isFinite(position.shares))) return undefined;
  const quantity = matched.reduce((total, position) => total + (position.side === "short" ? -Math.abs(position.shares) : position.shares), 0);
  const weight = matched.reduce((total, position) => total + Math.abs(position.shares), 0);
  const avgCost = weight > 0 && matched.every((position) => position.avgCost !== undefined && Number.isFinite(position.avgCost)) ? matched.reduce((total, position) => total + position.avgCost! * Math.abs(position.shares), 0) / weight : undefined;
  const pnl = matched.length && matched.every((position) => position.unrealizedPnl !== undefined && Number.isFinite(position.unrealizedPnl)) ? matched.reduce((total, position) => total + position.unrealizedPnl!, 0) : undefined;
  return { quantity, avgCost, pnl };
}

export function availableTicketPosition(snapshot: TicketPositionSnapshot | undefined, profile: BrokerInstanceConfig, accountId: string | undefined, contract: BrokerContractRef, now = Date.now()): number | undefined {
  return ticketPositionContext(snapshot, profile, accountId, contract, now)?.quantity;
}

/** Quick sizing rounds down to the broker's allowed increment and never assumes margin. */
export function quickTicketQuantity(draft: BrokerOrderRequest, capabilities: BrokerTradingCapabilities, quote: Quote | undefined, account: BrokerAccount | undefined, held: number | undefined, fraction: number): number {
  let maximum: number;
  if (draft.action === "SELL") {
    if (held === undefined || !Number.isFinite(held) || held <= 0) throw new Error("Refresh the held position before choosing a sell quantity.");
    maximum = held;
  } else {
    const brokerPrice = quote?.ask ?? quote?.price;
    const multiplier = Number(draft.contract.multiplier ?? 1);
    const price = Math.max(brokerPrice ?? NaN, draft.limitPrice ?? 0, draft.stopPrice ?? 0);
    if (!Number.isFinite(price) || price <= 0 || !Number.isFinite(multiplier) || multiplier <= 0
      || account?.buyingPower === undefined || !Number.isFinite(account.buyingPower) || account.buyingPower <= 0) {
      throw new Error("Load the broker quote and buying power before choosing a buy quantity.");
    }
    maximum = account.buyingPower / (price * multiplier);
  }
  const step = capabilities.quantityStep ?? (capabilities.fractionalQuantity ? 0.000001 : 1);
  if (!Number.isFinite(step) || step <= 0 || !Number.isFinite(fraction) || fraction <= 0 || fraction > 1) throw new Error("This broker cannot calculate a valid quick quantity.");
  const target = maximum * fraction;
  let quantity = Number((Math.floor(target / step + 1e-10) * step).toFixed(8));
  if (!capabilities.fractionalQuantity && !Number.isInteger(quantity)) {
    quantity = Math.floor(quantity);
    for (let count = 0; count < 1000 && quantity > 0 && Math.abs(quantity / step - Math.round(quantity / step)) > 1e-8; count++) quantity--;
  }
  if (!Number.isFinite(quantity) || quantity <= 0 || quantity < (capabilities.minQuantity ?? 0) || quantity > maximum + 1e-8
    || Math.abs(quantity / step - Math.round(quantity / step)) > 1e-8) {
    throw new Error("The available amount is below the broker's minimum order quantity.");
  }
  return quantity;
}

const LISTING_SEC_TYPES: Record<string, string> = {
  ETF: "ETF", EXCHANGETRADEDFUND: "ETF", OPTION: "OPT", FUTURE: "FUT", FUTURES: "FUT", BOND: "BOND", CRYPTO: "CRYPTO", CURRENCY: "CASH", FOREX: "CASH",
};
/**
 * A ticker's category as a broker security type: a saved ticker carries one ("STK", "ETF"), a listing picked in search
 * its type in words ("stock", "Common Stock", "Depositary Receipt"). Every kind of share is a STK to a broker.
 */
export function tickerSecType(category: string | undefined, fallback = "STK"): string {
  if (!category) return fallback;
  return LISTING_SEC_TYPES[normalizeAssetCategory(category)]
    ?? (classifyInstrumentType(category) === "equity" ? "STK" : category.toUpperCase());
}

/**
 * Broker contract IDs are meaningful only inside their original broker
 * profile. A pane on another broker's or profile's contract (a search result
 * or position from it) trades here by its public listing, as a pane on a plain
 * listing does: its symbol, type, currency and venue, and an option's series.
 * The other broker's IDs never carry over.
 */
export function resolveTicketContract(identity: PaneTickerIdentity, broker: BrokerAdapter, instance: BrokerInstanceConfig): { contract?: BrokerContractRef; error?: string } {
  if (identity.error) return { error: identity.error };
  if (!identity.symbol) return { error: "Choose a ticker to trade." };
  const held = identity.contract ?? undefined;
  if (held && held.brokerId === broker.id && (!held.brokerInstanceId || held.brokerInstanceId === instance.id)) {
    return { contract: { ...held, brokerInstanceId: instance.id } };
  }
  const listing = parsePublicTickerKey(identity.symbol);
  const secType = held?.secType ? tickerSecType(held.secType) : tickerSecType(identity.ticker?.metadata.assetCategory);
  // A combination is its legs' IDs at the broker that built it, which name nothing here.
  if (secType === "BAG") return { error: `${broker.name} cannot trade ${listing.symbol}.` };
  const venue = [listing.exchange, identity.ticker?.metadata.exchange, held?.primaryExchange, held?.exchange].find((value) => !!value && canonicalExchange(value) !== "SMART");
  const series = secType === "OPT" && held ? Object.fromEntries(Object.entries({ lastTradeDateOrContractMonth: held.lastTradeDateOrContractMonth, right: held.right, strike: held.strike, multiplier: held.multiplier })
    .filter(([, value]) => value !== undefined)) as Partial<BrokerContractRef> : {};
  return { contract: { brokerId: broker.id, brokerInstanceId: instance.id, symbol: listing.symbol, localSymbol: listing.symbol,
    secType, currency: identity.ticker?.metadata.currency || held?.currency || "USD", exchange: venue,
    // A listed option's OCC symbol names a standard contract of 100 shares, which its costs count.
    ...(secType === "OPT" && parseOptionTicker(listing.symbol) ? { multiplier: "100" } : {}), ...series } };
}

export function chooseTicketAccount(accounts: BrokerAccount[], previous?: string): string | undefined {
  if (accounts.some((account) => account.accountId === previous)) return previous;
  return accounts.length === 1 && accounts[0]?.tradingMode === "simulation" ? accounts[0].accountId : undefined;
}

function defaultQuantity(capabilities: BrokerTradingCapabilities | undefined): number {
  const minimum = capabilities?.minQuantity;
  const start = Math.max(1, minimum && Number.isFinite(minimum) ? minimum : 1);
  const step = capabilities?.quantityStep;
  if (!step || !Number.isFinite(step) || step <= 0) return capabilities?.fractionalQuantity ? start : Math.ceil(start);
  const quantity = Number((Math.ceil(start / step - 1e-10) * step).toFixed(8));
  if (capabilities?.fractionalQuantity || Number.isInteger(quantity)) return quantity;
  // Some brokers combine a fractional increment with whole-quantity instruments.
  // Never prefill an invalid amount if those constraints cannot be reconciled.
  for (let integer = Math.ceil(start); integer <= Math.ceil(start) + 1000; integer++) {
    if (Math.abs(integer / step - Math.round(integer / step)) < 1e-8) return integer;
  }
  return NaN;
}

export function newTicketDraft(broker: BrokerAdapter, instance: BrokerInstanceConfig, contract: BrokerContractRef, accountId?: string, action: "BUY" | "SELL" = "BUY"): BrokerOrderRequest {
  const initial = broker.getTradingCapabilities?.(instance, contract);
  const orderType = initial?.orderTypes.includes("LMT") ? "LMT" : initial?.orderTypes[0] ?? "LMT";
  const capabilities = broker.getTradingCapabilities?.(instance, contract, orderType) ?? initial;
  const tif = capabilities?.tif.includes("DAY") ? "DAY" : capabilities?.tif[0];
  return { brokerInstanceId: instance.id, accountId, contract, action, orderType, quantity: defaultQuantity(capabilities), tif };
}

/**
 * A spread on the underlying this ticket trades, on the ticket's profile.
 * Throws when the broker takes no spread of this size or a leg is not a
 * listed contract of the underlying.
 */
export function newStrategyDraft(broker: BrokerAdapter, instance: BrokerInstanceConfig, underlying: BrokerContractRef, intent: StrategyIntent, accountId?: string): BrokerOrderRequest {
  if (underlying.secType && !["STK", "ETF"].includes(underlying.secType.toUpperCase())) throw new Error("Open the spread from its underlying stock or fund.");
  const contract = strategyContract({ ...underlying, brokerInstanceId: instance.id });
  const capabilities = broker.getTradingCapabilities?.(instance, contract);
  // Trading switched off still opens the spread, with the ticket's Enable trading; a broker that rejects the contract does not.
  if (capabilities && !capabilities.orderTypes.length && capabilities.disabledReason) throw new Error(capabilities.disabledReason);
  if (!capabilities || (capabilities.maxLegs ?? 0) < Math.max(2, intent.legs.length)) {
    throw new Error(capabilities?.maxLegs ? `${broker.name} takes spreads of 2 to ${capabilities.maxLegs} legs.` : `${broker.name} does not take multi-leg orders here.`);
  }
  const legs = strategyOrderLegs(intent.legs, contract, contract.currency);
  if (!legs) throw new Error(`Every leg must be a listed ${contract.symbol} option.`);
  const draft = newTicketDraft(broker, instance, contract, accountId, intent.action);
  return { ...draft, legs, quantity: intent.quantity };
}

export function editTicketDraft(broker: BrokerAdapter, instance: BrokerInstanceConfig, draft: BrokerOrderRequest, field: string, value: string | boolean): BrokerOrderRequest {
  // Switching a spread's side is the opposite trade: every leg turns over.
  // A debit is not a credit, so the price starts again from the quote.
  if (field === "action" && draft.legs?.length) {
    if (value === draft.action) return draft;
    const { limitPrice: _debit, ...reversed } = reverseStrategy(draft);
    return reversed;
  }
  // A bracket's exits come and go with it.
  if (field === "bracket") {
    const next = { ...draft };
    if (value === true) next.orderClass = "bracket";
    else { delete next.orderClass; delete next.takeProfitPrice; delete next.stopLossPrice; }
    return next;
  }
  // A trailing distance is in one unit at a time. A number in one unit means nothing in the other: $1.50 is not 1.5%,
  // so switching the unit clears it.
  if (field === "trailingUnit" || field === "trailing") {
    const current = trailingUnit(draft);
    const unit = field === "trailingUnit" ? value === "percent" ? "percent" : "amount" : current;
    const typed = field === "trailing" ? value === "" ? NaN : Number(value)
      : unit !== current ? NaN : current === "percent" ? draft.trailingPercent : draft.trailingAmount;
    const { trailingAmount: _amount, trailingPercent: _percent, ...rest } = draft;
    return { ...rest, [unit === "percent" ? "trailingPercent" : "trailingAmount"]: typed ?? NaN };
  }
  const numeric = ["quantity", "limitPrice", "stopPrice", "takeProfitPrice", "stopLossPrice"].includes(field);
  // OCO is a limit with a stop that cancels it: the ticket lists it as a type of its own.
  const oco = field === "orderType" && value === "OCO";
  const next = { ...draft, [field]: oco ? "LMT" : numeric ? value === "" ? field === "quantity" ? NaN : undefined : Number(value) : value };
  if (field === "orderType") {
    if (next.orderType !== "LMT" && next.orderType !== "STP LMT") delete next.limitPrice;
    if (next.orderType !== "STP" && next.orderType !== "STP LMT") delete next.stopPrice;
    // An OCO's stop is on its own side, a bracket's stop loss on the other: neither carries over.
    if (oco !== (draft.orderClass === "oco") || next.orderType === "TRAIL") { delete next.orderClass; delete next.takeProfitPrice; delete next.stopLossPrice; }
    if (oco) next.orderClass = "oco";
    if (next.orderType === "TRAIL" && draft.orderType !== "TRAIL") {
      const units = broker.getTradingCapabilities?.(instance, next.contract, "TRAIL")?.trailing;
      Object.assign(next, units?.[0] === "percent" ? { trailingPercent: NaN } : { trailingAmount: NaN });
    }
    if (next.orderType !== "TRAIL") { delete next.trailingAmount; delete next.trailingPercent; }
  }
  const capabilities = broker.getTradingCapabilities?.(instance, next.contract, next.orderType);
  if (capabilities && !capabilities.tif.includes(next.tif ?? "DAY")) next.tif = capabilities.tif[0];
  if (!capabilities?.extendedHours || (capabilities.extendedHoursTif && !capabilities.extendedHoursTif.includes(next.tif ?? "DAY"))) next.outsideRth = false;
  return next;
}
