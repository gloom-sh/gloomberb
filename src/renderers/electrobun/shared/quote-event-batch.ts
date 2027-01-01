import { instrumentIdentityKey } from "../../../utils/instrument-identity";
import { savedCopyAt } from "../../../data/saved-copies";
import { carriesOtherPrices, foldPendingTick, foldStreamTick, hasExpiredStreamReceipt, originalTickListing, type PendingTicks } from "../../../market-data/quotes/tick-range";
import type { Quote } from "../../../types/financials";

/**
 * Quote streams cross from the backend process to a window as one message per short interval holding
 * the latest tick per instrument and receipt, instead of one RPC message per tick.
 */
const QUOTE_EVENT_BATCH_KIND = "quote-batch";
const QUOTE_EVENT_BATCH_INTERVAL_MS = 40;

interface QuoteEventBatch {
  kind: typeof QUOTE_EVENT_BATCH_KIND;
  events: unknown[];
  /** The backend's measured server clock offset, which the window's freshness checks need too. */
  clockOffsetMs?: number;
}

/** Operations whose events are `{ target, quote }` (asset data) or `{ kind: "quote", target, quote }` (brokers). */
export function isBatchableQuoteOperation(operationId: string): boolean {
  return operationId === "subscribeQuotes" || operationId === "quotes";
}

function quoteEventInstrumentKey(event: unknown): string | null {
  if (!event || typeof event !== "object") return null;
  const { kind, target, quote } = event as {
    kind?: unknown;
    target?: { symbol?: unknown; exchange?: unknown; context?: Record<string, unknown> };
    quote?: unknown;
  };
  if (!quote || !target || typeof target.symbol !== "string" || (kind !== undefined && kind !== "quote")) return null;
  const context = target.context ?? {};
  return instrumentIdentityKey({
    symbol: target.symbol,
    exchange: typeof target.exchange === "string" ? target.exchange : "",
    brokerId: typeof context.brokerId === "string" ? context.brokerId : undefined,
    brokerInstanceId: typeof context.brokerInstanceId === "string" ? context.brokerInstanceId : undefined,
    instrument: context.instrument as Parameters<typeof instrumentIdentityKey>[0]["instrument"],
  });
}

function isQuoteEventBatch(event: unknown): event is QuoteEventBatch {
  return !!event && typeof event === "object"
    && (event as { kind?: unknown }).kind === QUOTE_EVENT_BATCH_KIND
    && Array.isArray((event as { events?: unknown }).events);
}

/** A window reads batched and single events the same way. */
export function unpackQuoteEvents(event: unknown): { events: unknown[]; clockOffsetMs?: number } {
  if (!isQuoteEventBatch(event)) return { events: [event] };
  return {
    events: event.events,
    ...(typeof event.clockOffsetMs === "number" && Number.isFinite(event.clockOffsetMs)
      ? { clockOffsetMs: event.clockOffsetMs }
      : {}),
  };
}

type QuoteEvent = { quote: Quote; ticks?: unknown };

/** Keep each source's original event envelope, including when the
 * instrument has only withdrawals and no price to send. */
function appendQuoteEvents(events: QuoteEvent[], { latest, ticks, books }: PendingTicks<QuoteEvent>): void {
  if (latest && ticks && carriesOtherPrices(ticks)) {
    const { quote: _quote, ...range } = ticks;
    events.push({ ...latest, ticks: range });
  } else if (latest) events.push(latest);
  if (!books) return;
  for (const { withdrawal } of books.values()) {
    if (withdrawal) events.push(withdrawal);
  }
}

/** Collects the quote events of one stream and sends them as a batch per interval. */
export class QuoteEventBatcher {
  private readonly pending = new Map<string, PendingTicks<QuoteEvent> & { receivedAt?: number }>();
  private completed: QuoteEvent[] = [];
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly send: (event: unknown) => void,
    private readonly readClockOffset: () => number | null = () => null,
    private readonly intervalMs = QUOTE_EVENT_BATCH_INTERVAL_MS,
  ) {}

  push(event: unknown): void {
    const key = quoteEventInstrumentKey(event);
    if (key === null) {
      this.flush();
      this.send(event);
      return;
    }
    const input = event as QuoteEvent;
    // JSON cannot carry the saved-copy marker to the window.
    if (savedCopyAt(input.quote) != null || hasExpiredStreamReceipt(input.quote)) return;
    // Carry the source listing and book time through JSON even when
    // another feed supplied the displayed bid and ask.
    const quote = originalTickListing(input.quote);
    const print = quote === input.quote ? input : { ...input, quote };
    let held = this.pending.get(key);
    // Different receipts can expire independently in transit. Keep their
    // ranges separate in the same message until the window drains them.
    if (held && held.receivedAt !== quote.receivedAt) {
      appendQuoteEvents(this.completed, held);
      this.pending.delete(key);
      held = undefined;
    }
    if (held?.latest && !held.ticks) held.ticks = foldStreamTick(null, held.latest.quote);
    const next = foldPendingTick(held, quote, print, !!held?.latest);
    if (!next || next === held) return;
    this.pending.set(key, { ...next, receivedAt: quote.receivedAt });
    this.timer ??= setTimeout(() => this.flush(), this.intervalMs);
  }

  flush(): void {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
    if (!this.completed.length && !this.pending.size) return;
    const events = this.completed;
    this.completed = [];
    for (const batch of this.pending.values()) appendQuoteEvents(events, batch);
    this.pending.clear();
    const clockOffsetMs = this.readClockOffset();
    const batch: QuoteEventBatch = {
      kind: QUOTE_EVENT_BATCH_KIND,
      events,
      ...(clockOffsetMs != null ? { clockOffsetMs } : {}),
    };
    this.send(batch);
  }

  dispose(): void {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
    this.pending.clear();
    this.completed = [];
  }
}
