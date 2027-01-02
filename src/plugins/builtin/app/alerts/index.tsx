import { alertQuoteError, alertVenue, quoteVenue } from "../../../../market-data/quotes/alert-listing";
import { lazyBuiltinComponent } from "../../lazy-component";
import { METRIC_CHOICES, benchmarkKey, metricWizardFields, namesTwoListings, parseMetricAlert } from "./metric-command";
import { firstDailyCheck, metricAvailabilityError, metricReadingFields, metricReadings } from "./metric-data";
import { displayPriceAlertError, duplicateAlertNotice, priceAlertNotice } from "./display";
import { alertLogRule } from "./alert-log";
import { closeBasis, isDailyMetric, isRelativeMetric, metricTrigger, validMetricRule } from "./metric-model";
import { startCatalystAlerts } from "./catalysts";
import { notTheCoinNote } from "../../../../cli/commands/crypto-hints";
import { alertChangeEntry, createFiredAlertRecorder, firedAlertTime, quoteSourceWords, type FiredAlertInput } from "./fired-log";
import { firedAlertAction } from "./fired-open";
import { checkIvLevelAlertsNow, startIvLevelAlerts } from "./iv-level";
import { logFailure } from "../../../../utils/log-failure";
import { RESEARCH_FORM_KINDS, RESEARCH_LABELS, researchWizardFields, createResearchAlert } from "./research-builder";
import { checkedOnlyWithPro, checksProRules, savedWithoutProNote } from "./pro-rules";
import { OCC_CONTRACT, parseLooseOptionContract, resolveLooseOptionContract } from "./option-contract";
import { apiClient } from "../../../../api-client";
import { getLanguage } from "../../../../i18n";
import { newYorkToday } from "../../equities/earnings/board-model";
import { checkScheduledEventAlertsNow, startScheduledEventAlerts } from "./scheduled-check";
import { scheduledEventSources } from "./scheduled-sources";
import {
  earningsUsOnlyMessage,
  eventDateUnavailableMessage,
  lookupScheduledDates,
  noUpcomingEventMessage,
  parseLeadDays,
  readScheduledRule,
  scheduledTargetKey,
} from "./scheduled";
import { isResearchAlertKind, MAX_LEAD_DAYS } from "./research-rules";
import { EVENT_ALERT_TEMPLATES, MAX_EVENT_ALERTS, createEventAlert, eventAlertStoreKey, readEventAlertStores, updateEventAlerts, type EventAlertRule } from "./events";
import { withEventAlertWriter, type EventAlertAddResult, type EventAlertWriter } from "./event-alert-writer";
import { AlertListingRefusal, resolveAlertListing } from "../../../../cli/alert-listing";
import { earningsListingVenue } from "./earnings-listing";
import { parseListingArg } from "../../../../cli/listing-arg";
import { notATickerSymbol } from "../../../../sources/provider-errors";
import type { Quote } from "../../../../types/financials";
import type { GloomPlugin } from "../../../../types/plugin";
import {
  createAlert,
  evaluateAlert,
  formatAlertDescription,
  levelAlreadyMet,
  sameLevelRule,
  tickTrigger,
} from "./alert-engine";
import {
  MOVE_KIND_CHOICE,
  moveWizardFields,
  parseAlertCommandValues,
  parseAlertShortcutValues,
  slashSpellsListing,
} from "./command";
import { ALERTS_PLUGIN_ID, POLL_INTERVAL_MS, POLL_SECONDS_KEY, PRICE_DELIVERY } from "./constants";
import { alertHistoryLockNote, alertsHeadless } from "./headless";
import { alertsCliCommand } from "./cli";
import {
  commodityFutureNote,
  createQuoteErrorMessage,
  displayOnlyQuoteAlertFields,
  farTargetMessage,
  levelInQuoteUnit,
  assertAlertCurrency,
  moveQuoteFields,
  printedBeforeLastCheck,
  lastAlertObservation,
  alertQuoteFreshnessError,
  acceptAlertListing,
  quoteAlertFields,
  quoteErrorAlertFields,
  alertQuote,
  alertQuoteObservationTime,
  resolveAlertQuote,
  resolveAlertQuotes,
} from "./quotes";
import { MOVE_CHECKS_KEY, moveChecksOf, readMoveChecks, withMoveChecks } from "./move-checks";
import {
  loadAlerts,
  saveAlerts,
} from "./storage";
import { alertInstrument, alertQuoteAtTick, createAlertQuoteStream, readStreamedAlertQuote, replayedAlertFrame, streamedAlertQuote, type AlertQuoteStream } from "./live";
import { buildQuoteKey } from "../../../../market-data/selectors";
import { originalTickListing, quoteAtStreamTick, replayTicksSince, type StreamTickRange } from "../../../../market-data/quotes/tick-range";
import { isPenceQuotedLine, isSharePriceQuote } from "../../../../market-data/market/format";
import { alertPriceWithCurrency, alertQuoteTime } from "./price-text";
import { judgeMove, moveBasisText, moveFiredText, MOVE_DELIVERY } from "./move";
import { acceptsAlertSession, alertSessionField, regularSessionAlertQuote } from "./session";
import { controlledSpotRateNote, fxSymbolSpotRate } from "../../../../market-data/depositary-pair";
import { MOVE_REARM, moveNowText, planMoveAlerts } from "./cli-move";
import { alertListing, formatMetricReading, readingSessionWords } from "./format";
import type { AlertRule } from "./types";
import { errorMessage } from "../../../../utils/errors";
import { formatReaderClockLabel } from "../../../../utils/utc-time";

let catalystAlertsStop: (() => void) | null = null;
let scheduledAlertsStop: (() => void) | null = null;
let ivLevelAlertsStop: (() => void) | null = null;
let pollGeneration = 0;
let pollTimer: ReturnType<typeof setTimeout> | null = null;
let alertStream: AlertQuoteStream | null = null;

/** Streamed checks judge every tick in memory. */
const STREAM_PERSIST_MS = 60_000;

/** A listing's final print can predate arming. Compare the arrival of its
 * last eligible price with the other listings, even when print times tie. */
function streamSeed(alert: AlertRule, range: StreamTickRange, now: number, since: number): Quote | null {
  const eligible = (quote: Quote | null) => quote && (alertQuoteObservationTime(quote) ?? 0) >= since
    && acceptsAlertSession(alert, quote);
  let seed: Quote | null = null;
  let arrival = -1;
  for (const part of [...(range.others ?? []), range]) {
    if (!part.quote) continue;
    const source = originalTickListing(part.quote);
    if (alertQuoteError(alert, source)) continue;
    const prints = part.prints ?? [];
    let i = prints.length - 1;
    let quote = streamedAlertQuote(source, now);
    if (!eligible(quote)) {
      for (; i >= 0; i--) {
        quote = streamedAlertQuote(quoteAtStreamTick(source, prints[i]!, since), now);
        if (eligible(quote)) break;
      }
      if (i < 0) continue;
    }
    // Older batches only preserve the order of the groups.
    const position = part.arrivals?.[i] ?? 0;
    if (position >= arrival) {
      arrival = position;
      seed = quote;
    }
  }
  return seed;
}

/** A single alert can follow several venues. Reassemble their prints by
 * observation time, keeping arrival order for prints with the same time. */
function interleaveAlertQuotes(groups: { quote: Quote; range: StreamTickRange }[], now: number, since: number): Quote[] {
  const readings: { quote: Quote; arrival: number }[] = [];
  for (const { quote, range } of groups) {
    // The group's resolved quote supplies its last print.
    const { prints, arrivals } = range;
    for (let i = 0; prints && i < prints.length - 1; i++) {
      const tick = alertQuoteAtTick(quote, prints[i]!, now, since);
      if (tick) readings.push({ quote: tick, arrival: arrivals?.[i] ?? 0 });
    }
    readings.push({ quote, arrival: arrivals?.at(-1) ?? 0 });
  }
  return readings.sort((a, b) =>
    (alertQuoteObservationTime(a.quote) ?? 0) - (alertQuoteObservationTime(b.quote) ?? 0)
    || a.arrival - b.arrival
  ).map(reading => reading.quote);
}

export const alertsPlugin: GloomPlugin = {
  id: ALERTS_PLUGIN_ID,
  name: "Alerts",
  version: "1.0.0",
  description: "Price, valuation, daily technical and event alerts",
  toggleable: true,
  cliCommands: [alertsCliCommand],

  setup(ctx) {
    const generation = ++pollGeneration;
    // A command (`gloom doctor`) loads the plugins and exits: an alert checked there would reach no one, and the
    // command could not save that it went off, so each run would fire it again. Only the app checks alerts.
    const checks = ctx.runtime !== "command";
    // Every alert the app fires is kept on this device, for History and `fn ALRT --tab history`.
    const recordFired = createFiredAlertRecorder(ctx.resume, logFailure("alerts.fired-log", "Record fired alert failed"));
    catalystAlertsStop?.();
    catalystAlertsStop = checks ? startCatalystAlerts(ctx) : null;
    scheduledAlertsStop?.();
    scheduledAlertsStop = checks ? startScheduledEventAlerts(ctx, scheduledEventSources(ctx.marketData), Date.now, recordFired) : null;
    ivLevelAlertsStop?.();
    ivLevelAlertsStop = checks ? startIvLevelAlerts(ctx, recordFired) : null;
    const notifyTriggered = (alert: AlertRule, quote: Quote, firedAt: number) => {
      const price = quote.price;
      // The price at the instrument's precision, as the quote that fired it says it (1.33702, 69.80p).
      const priced = { ...alert, ...quoteAlertFields(quote) };
      const entry: FiredAlertInput = {
        // The rule as every other entry of the log names it: the listing once, the level at its precision and in its unit.
        kind: "price", ruleId: alert.id, rule: alertLogRule(priced).rule,
        firedAt, value: price, ...(quote.currency ? { unit: quote.currency } : {}),
        quoteAt: firedAlertTime(alertQuoteObservationTime(quote)), source: quoteSourceWords(quote.dataSource),
        symbol: alert.symbol, ...(alert.exchange ? { exchange: alert.exchange } : {}),
      };
      recordFired(entry);
      ctx.notify({
        body: `${formatAlertDescription(priced)} triggered at ${alertPriceWithCurrency(priced, price)}`,
        type: "success",
        refId: `price:${alert.id}`,
        desktop: "always",
        persistent: true,
        sound: "Glass",
        action: firedAlertAction(ctx, entry),
      });
    };

    /**
     * A move rule judged on a quote, its fields updated in place: armed again in
     * a new session, and notified once when the move reaches it. Whether it went off.
     */
    const checkMove = (alert: AlertRule, quote: Quote, now: number): boolean => {
      const judged = judgeMove(alert, quote, now);
      Object.assign(alert, judged.alert, moveQuoteFields(quote, now, { regularHoursOnly: alert.regularHoursOnly }));
      if (!judged.fired || !judged.reading) return false;
      const reading = judged.reading;
      const listing = alertListing(alert);
      const priceAt = `${alertPriceWithCurrency(alert, quote.price)}${readingSessionWords(alert)}`;
      const body = moveFiredText(listing, reading, priceAt, now);
      ctx.log.info("move: TRIGGERED", { symbol: alert.symbol, percent: reading.percent });
      const entry: FiredAlertInput = {
        kind: "move", ruleId: alert.id, rule: formatAlertDescription(alert), firedAt: now, value: Number(reading.percent.toFixed(4)), unit: "%",
        detail: `at ${priceAt} · ${moveBasisText(reading.basis, now)}`, quoteAt: firedAlertTime(alertQuoteObservationTime(quote)), source: quoteSourceWords(quote.dataSource),
        symbol: alert.symbol, ...(alert.exchange ? { exchange: alert.exchange } : {}),
      };
      recordFired(entry);
      ctx.notify({
        body, type: "success", refId: `price:${alert.id}`, desktop: "always", persistent: true, sound: "Glass",
        action: firedAlertAction(ctx, entry),
      });
      return true;
    };

    // Move rules are judged with this device's readings of them, and their readings are kept here, never in the synced
    // list: five hundred rules checked every minute write nothing another device pulls.
    const loadJudgedAlerts = () => {
      const alerts = loadAlerts(ctx);
      return alerts.some((alert) => alert.move) ? withMoveChecks(alerts, readMoveChecks(ctx.resume.getState(MOVE_CHECKS_KEY))) : alerts;
    };
    const saveMoveChecks = (alerts: readonly AlertRule[]) => {
      if (!alerts.some((alert) => alert.move)) return;
      try {
        ctx.resume.setState(MOVE_CHECKS_KEY, moveChecksOf(alerts));
      } catch (failure) {
        ctx.log.warn("Move alert readings not kept", { error: String(failure) });
      }
    };

    const armingOf = (alert: AlertRule) => alert.armedAt ?? alert.createdAt;

    /** The quote at a tick a frame folded in that sets a move rule off, when the newest quote does not. */
    const movedTick = (alert: AlertRule, quote: Quote, ticks: StreamTickRange, now: number, since: number): Quote | null => {
      if (judgeMove(alert, quote, now).fired) return null;
      // Each print can have its own close. Even a low price can hold the
      // largest gain, so check both edges when an older range has no list.
      const readings = ticks.prints?.length ? ticks.prints : [ticks.high, ticks.low];
      for (const tick of readings) {
        const atTick = alertQuoteAtTick(quote, tick, now, since);
        if (atTick && acceptsAlertSession(alert, atTick) && judgeMove(alert, atTick, now).fired) return atTick;
      }
      return null;
    };

    /**
     * A check that found no quote newer than the alert's reading, which another device may have synced: the reading
     * stays and only the time moves on, so the synced copy still shows this one checking.
     */
    const noteCheckWithoutNews = (alert: AlertRule, now: number): boolean => {
      // A move rule's reading never leaves this device.
      if (alert.move) return false;
      alert.lastCheckedAt = now;
      return true;
    };

    // The last price each alert was judged on by the stream, and the arming
    // it was judged in. `crosses` needs it tick to tick, and writing it to the
    // store on every tick would churn the saved config. An alert with one also
    // judges every tick its symbol's frames folded in since, so a tick that
    // crossed and came back counts.
    const streamedBaselines = new Map<string, {
      price: number; armedAt: number; observedAt: number;
      symbol: string; listingExchangeName: string; currency: string;
    }>();
    const streamBaseline = (alert: AlertRule) => {
      const baseline = streamedBaselines.get(alert.id);
      if (!baseline) return undefined;
      // Sync can pin a different board or counter without rearming. Both
      // the price and the replay cutoff belong to the original quote.
      if (baseline.armedAt === armingOf(alert) && !alertQuoteError(alert, baseline)) return baseline;
      streamedBaselines.delete(alert.id);
      return undefined;
    };
    // The last streamed reading may be newer than the one written to the store.
    const replaySince = (alert: AlertRule, baseline = streamBaseline(alert)) =>
      Math.max(armingOf(alert), lastAlertObservation(alert), baseline?.observedAt ?? 0);
    const withLatestPrice = (alert: AlertRule, baseline: ReturnType<typeof streamBaseline>) =>
      alert.lastCheckedPrice != null && baseline && baseline.observedAt >= lastAlertObservation(alert)
        ? { ...alert, lastCheckedPrice: baseline.price } : alert;
    const rememberReading = (alert: AlertRule, quote: Quote) => {
      streamedBaselines.set(alert.id, {
        price: quote.price, armedAt: armingOf(alert), observedAt: lastAlertObservation(alert),
        symbol: quote.symbol, listingExchangeName: quoteVenue(quote), currency: quote.currency,
      });
    };
    let lastStreamPersistAt = 0;
    const evaluateStreamed = () => {
      if (generation !== pollGeneration) return;
      const frames = alertStream?.takeFrames();
      const alerts = loadJudgedAlerts();
      const now = Date.now();
      let persist = false;
      let touched = false;
      let movesTouched = false;
      const judge = (alert: AlertRule, latest: Quote, range?: StreamTickRange) => {
        const error = alertQuoteError(alert, latest);
        if (error) {
          if (alert.lastCheckError !== error) {
            Object.assign(alert, quoteErrorAlertFields(error, now));
            movesTouched ||= !!alert.move;
            persist = true;
          }
          return;
        }
        const baseline = streamBaseline(alert);
        const hasBaseline = baseline != null || alert.lastCheckedPrice != null;
        const since = replaySince(alert, baseline);
        if (range) range = replayTicksSince(range, since);
        let quote: Quote | null = latest;
        if (!acceptsAlertSession(alert, latest)) {
          const regular = range?.regular?.latest;
          quote = regular ? alertQuoteAtTick({ ...latest, marketState: "REGULAR", overnightPrice: undefined }, regular, now, since) : null;
        } else if ((hasBaseline || latest.overnightPriceKind === "mark") && printedBeforeLastCheck(alert, latest, since)) {
          // A delayed final tick can follow a valid crossing in the same frame.
          const last = hasBaseline && range?.prints?.at(-1);
          quote = last ? alertQuoteAtTick(latest, last, now, since) : null;
        }
        if (!quote || !acceptsAlertSession(alert, quote)) return;
        if (!alert.exchange || (!alert.listingCurrency && quote.currency) || alert.lastCheckError) persist = true;
        acceptAlertListing(alert, quote);
        // A quote older than the one the alert was last checked on is no news of its price.
        if (printedBeforeLastCheck(alert, quote)) {
          touched = noteCheckWithoutNews(alert, now) || touched;
          return;
        }
        // A creation or poll reading also establishes a baseline for later ticks.
        const ticks = alert.lastCheckedPrice != null ? (alert.regularHoursOnly ? range?.regular : range) : undefined;
        if (alert.move) {
          const status = alert.status;
          const atTick = ticks ? movedTick(alert, quote, ticks, now, since) : null;
          // Gone off at the tick, the rule still keeps the newest quote's reading.
          const firedAtTick = atTick ? checkMove(alert, atTick, now) : false;
          if (checkMove(alert, quote, now) || firedAtTick || alert.status !== status) persist = true;
          rememberReading(alert, quote);
          touched = true;
          movesTouched = true;
          return;
        }
        // A re-armed or new alert has no stored baseline: judge nothing on this
        // tick and store one at once, so `crosses` never compares against a
        // price from before the edit.
        if (alert.lastCheckedPrice == null) persist = true;
        const judged = withLatestPrice(alert, baseline);
        const firesNow = evaluateAlert(judged, quote.price);
        const tick = ticks && !firesNow
          ? tickTrigger(judged, ticks, touch => alertQuoteAtTick(quote, touch, now, since) != null) : null;
        // Noted at the price that crossed: the newest, or a tick that came back before its frame.
        const firedOn = firesNow ? quote : tick ? alertQuoteAtTick(quote, tick, now, since) : null;
        if (firedOn) {
          alert.status = "triggered";
          alert.triggeredAt = now;
          ctx.log.info("stream: TRIGGERED", { symbol: alert.symbol, price: firedOn.price });
          notifyTriggered(alert, firedOn, now);
          persist = true;
        }
        Object.assign(alert, quoteAlertFields(quote, now));
        rememberReading(alert, quote);
        touched = true;
      };
      for (const alert of alerts) {
        if (alert.metric || (alert.status !== "active" && !alert.move)) continue;
        const pending = frames?.get(buildQuoteKey(alertInstrument(alert)));
        if (!pending) continue;
        for (const { quote, range } of pending) {
          const latest = streamedAlertQuote(quote, now);
          const replay = range && (streamBaseline(alert) || alert.lastCheckedPrice != null);
          if (!replay && range && (!latest || alertQuoteError(alert, latest))) {
            // A retained snapshot or an unverified final quote can hide a
            // usable price. Seed once without replaying earlier crossings.
            const seed = streamSeed(alert, range, now, replaySince(alert));
            if (seed) judge(alert, seed);
            else if (latest) judge(alert, latest);
          } else if (!replay || (latest && !range.others?.length)) {
            if (latest) judge(alert, latest, range ?? undefined);
          } else {
            const since = replaySince(alert);
            const groups = [...(range.others ?? []), range].flatMap(part => {
              const frame = part === range && latest ? { quote: latest, range } : replayedAlertFrame(part, since, now);
              return frame && !alertQuoteError(alert, frame.quote) ? [frame] : [];
            });
            if (groups.length === 1) {
              const group = groups[0]!;
              judge(alert, group.quote, group.range);
            } else if (groups.length > 1) {
              for (const reading of interleaveAlertQuotes(groups, now, since)) judge(alert, reading);
            }
            if (latest && alertQuoteError(alert, latest) && alert.status === "active") judge(alert, latest);
          }
          if (alert.status !== "active" && !alert.move) break;
        }
      }
      if (!persist && !(touched && now - lastStreamPersistAt >= STREAM_PERSIST_MS)) return;
      lastStreamPersistAt = now;
      if (movesTouched) saveMoveChecks(alerts);
      void saveAlerts(ctx, alerts, "price").catch(logFailure("alerts.stream", "Save streamed price alerts failed"));
      if (persist) alertStream?.sync();
    };
    alertStream?.dispose();
    // Followed as judged: a move rule set by symbol alone learns its listing from this device's reading of it.
    alertStream = checks ? createAlertQuoteStream({ readAlerts: loadJudgedAlerts, onQuotes: evaluateStreamed }) : null;
    ctx.registerCommand({
      id: "set-alert",
      label: "Add Alert",
      description: "Create a price, move, valuation or daily technical alert",
      keywords: ["add", "set", "alert", "move", "previous close", "pe", "ps", "rsi", "moving average", "valuation", "price", "trigger", "notify", "alarm", "watch"],
      category: "data",
      shortcut: "SA",
      shortcutArg: {
        placeholder: "symbol condition price",
        kind: "ticker",
        parse: (input, context) => {
          try {
            const values = parseAlertShortcutValues(input, context);
            // A bare symbol can fill from its quote. A typed direction needs an explicit level.
            if (getLanguage() === "zh-CN" && values.condition && !values.price) {
              throw new Error("Use SA SYMBOL above|below|crosses PRICE.");
            }
            return values;
          } catch (error) {
            if (error instanceof Error && getLanguage() === "zh-CN" && error.message === "Use above, below, crosses, >, <, or x.") {
              throw new Error("Use above, below, crosses, >, <, or x, for example SA AAPL > 200.", { cause: error });
            }
            throw error;
          }
        },
      },
      wizardLayout: "form",
      wizard: [
        // A move from the previous close sits beside a price level: both are checked on the listing's quotes.
        { key: "kind", label: "Kind", type: "select", defaultValue: "price", options: [METRIC_CHOICES[0]!, MOVE_KIND_CHOICE, ...METRIC_CHOICES.slice(1)] },
        {
          key: "symbol",
          label: "Symbol",
          placeholder: "AAPL",
          type: "text",
        },
        {
          dependsOn: { key: "kind", value: "price" },
          key: "condition",
          label: "Condition",
          type: "select",
          options: [
            { label: "Above", value: "above" },
            { label: "Below", value: "below" },
            { label: "Crosses", value: "crosses" },
          ],
        },
        {
          dependsOn: { key: "kind", value: "price" },
          key: "price",
          label: "Target Price",
          placeholder: "200.00",
          type: "text",
        },
        alertSessionField("price"),
        ...moveWizardFields,
        alertSessionField("move"),
        ...metricWizardFields,
      ],
      async execute(values) {
        let input = parseAlertCommandValues(values);
        if (!input) throw new Error("Use a symbol, condition, and target price.");
        // Read as `alerts add` and `quote` read it (`resolveAlertListing`): 7203:TSE is the venue its symbol trades on,
        // "Singtel" is Z74:SGX, a listing that stopped trading is refused, and FB says Meta trades as META.
        const notes: string[] = [];
        const quoteFor = async (typed: string) => {
          const found = await resolveAlertListing(typed, null, { store: ctx.tickerRepository, dataProvider: ctx.marketData })
            .catch((error: unknown) => {
              if (error instanceof AlertListingRefusal) throw new Error(error.details ? `${error.message} ${error.details}` : error.message);
              throw error;
            });
          notes.push(...found.notes);
          const key = found.listing.key.toUpperCase();
          const condition = input?.metric || input?.move ? undefined : input?.condition;
          const error = alertQuoteError({ ...found.listing, condition }, found.quote);
          if (error) throw new Error(error);
          return { key, exchange: alertVenue(found.listing) || quoteVenue(found.quote), quote: alertQuote(found.quote, key) };
        };
        // META:NASDAQ/GOOGL, with a venue before the slash, is no listing: the ratio of two, as `alerts add` reads it.
        if (!input.metric && !input.move && namesTwoListings(input.symbol)) {
          input = parseMetricAlert(`${input.symbol} ratio ${input.condition} ${input.price}`)!;
        }
        let resolved: Awaited<ReturnType<typeof quoteFor>>;
        try {
          resolved = await quoteFor(input.symbol);
        } catch (error) {
          // XLK/SPY is a listing first; only one the service says is no ticker is the ratio of the two, as `alerts add` reads it.
          // A timeout stays a timeout, and BTC/USD, BRK/B or EUR/USD, one listing written with a slash, keeps its own answer.
          const pair = !input.metric && !input.move && /^[^/\s]+\/[^/\s]+$/.test(input.symbol) && notATickerSymbol(errorMessage(error))
            && !slashSpellsListing(input.symbol) ? parseMetricAlert(`${input.symbol} ratio ${input.condition} ${input.price}`) : null;
          if (!pair) {
            if (!input.metric && !input.move && error instanceof Error) {
              const shown = displayPriceAlertError(error.message);
              if (shown !== error.message) throw new Error(shown);
            }
            throw error;
          }
          input = pair;
          resolved = await quoteFor(pair.symbol);
        }
        const { key: symbol, quote } = resolved;
        const fxControl = fxSymbolSpotRate(quote.symbol || symbol, resolved.exchange || quote.listingExchangeName || quote.exchangeName);
        if (fxControl) {
          const controlNote = controlledSpotRateNote([fxControl.currency]);
          if (controlNote) notes.push(controlNote);
        }
        // A move from the previous close is made as `alerts add` makes one: its first reading is the quote it was read on.
        if (input.move) {
          const now = Date.now();
          const exchange = resolved.exchange;
          const saved = loadJudgedAlerts();
          const plan = planMoveAlerts({ kind: "move", symbols: [input.symbol], condition: input.condition, percent: input.price,
            ...input.regularHoursOnly ? { regularHoursOnly: true } : {} },
            [{ input: input.symbol, listing: { symbol, ...exchange ? { exchange } : {} }, quote }], saved, now);
          const existing = plan.existing[0]?.alert;
          if (existing) {
            throw new Error(`${formatAlertDescription(existing)} already exists (alert ${existing.id})${existing.status === "triggered"
              ? "; it went off this session and arms again in the next" : ""}. Nothing was added.`);
          }
          const alert = plan.added[0];
          if (!alert) throw new Error(plan.failed[0]?.error ?? "No move alert was added.");
          const alerts = [...saved, alert];
          await saveAlerts(ctx, alerts, "price");
          // Its readings stay on this device, beside the rules, as the checks keep them.
          saveMoveChecks(alerts);
          recordFired(alertChangeEntry("created", alertLogRule(alert)));
          alertStream?.sync();
          const reading = moveNowText(alert, now);
          ctx.notify({
            body: [`Alert set: ${formatAlertDescription(alert)} (${MOVE_REARM})${reading ? `, ${reading}` : ""}.`, MOVE_DELIVERY,
              ...notes.map((note) => /[.?!]$/.test(note) ? note : `${note}.`)].join(" "),
            type: "success",
          });
          return;
        }
        let metric = input.metric;
        if (metric && isRelativeMetric(metric)) {
          const { exchange: benchmarkExchange, quote: reference } = await quoteFor(benchmarkKey(metric));
          const exchange = resolved.exchange;
          const benchmark = reference.symbol || metric.benchmark;
          if (benchmark === (quote.symbol || symbol) && benchmarkExchange === exchange) throw new Error(`Compare ${benchmark} with another listing.`);
          metric = { ...metric, benchmark, ...(benchmarkExchange ? { benchmarkExchange } : {}) };
          // Never save a rule its own list would refuse to read back.
          if (!validMetricRule({ metric, condition: input.condition, targetPrice: input.price })) throw new Error(`${benchmark} cannot be a benchmark: relative strength alerts compare two US listings.`);
        }
        // A London line's level is in the pence its quote shows: 70p, or 70 where 70 in pounds is far off.
        if (!input.metric) {
          await assertAlertCurrency(input, quote, symbol, ctx.marketData);
          input = { ...input, price: levelInQuoteUnit(input, quote, symbol).price };
        }
        // A target ten times away is a slip or another instrument's price, such as bitcoin's on the BTC fund.
        // GOLD is Gold.com: a target at gold's price names the future, as `alerts add` does.
        const named = input.symbol.includes(":");
        const far = farTargetMessage(symbol, input.price, quote.price, named ? null : notTheCoinNote(input.symbol.toUpperCase(), quote) ?? commodityFutureNote(input.symbol, quote), isPenceQuotedLine(quote));
        if (!input.metric && far) throw new Error(far);

        const eligible = acceptsAlertSession(input, quote);
        const readingQuote = !metric ? (input.regularHoursOnly ? regularSessionAlertQuote(quote) : quote) : null;
        const alert: AlertRule = {
          ...createAlert(quote.symbol || symbol, input.condition, input.price, resolved.exchange),
          ...(!metric && quote.currency ? { listingCurrency: quote.currency } : {}),
          ...input.regularHoursOnly ? { regularHoursOnly: true } : {},
          ...(!metric && readingQuote
            ? eligible
              ? quoteAlertFields(readingQuote)
              : displayOnlyQuoteAlertFields(readingQuote)
            : {
              ...(metric ? { metric } : {}),
              ...quote.currency ? { lastQuoteCurrency: quote.currency } : {},
              ...(!metric && isPenceQuotedLine(quote) ? { lastQuotePence: true } : {}),
            }),
        };
        // A close not yet final is read once it is: the rule is kept and says when it is first judged.
        let firstCheck: string | null = null;
        if (metric) {
          const now = Date.now();
          if (isDailyMetric(metric)) {
            const check = firstDailyCheck(alert.exchange, now, metric.kind === "rrg");
            if (check) firstCheck = `first checked on the ${check.day} ${closeBasis(metric) === "weekly close" ? "weekly close" : "close"}, from ${formatReaderClockLabel(check.at)}`;
          }
          try {
            const reading = await metricReadings(ctx.marketData, now)(alert);
            Object.assign(alert, metricReadingFields(reading, now));
          } catch (error) {
            if (!isDailyMetric(metric) || metricAvailabilityError(alert)) throw error;
          }
        }
        const existing = loadAlerts(ctx);
        // The same rule on the same listing is one alert: adding it again names it and adds nothing.
        const duplicate = existing.find((entry) => sameLevelRule(entry, alert));
        if (duplicate) throw new Error(duplicateAlertNotice(alert, duplicate.id));
        existing.push(alert);
        await saveAlerts(ctx, existing, input.metric ? "metric" : "price");
        recordFired(alertChangeEntry("created", alertLogRule(alert)));
        alertStream?.sync();

        // A level the price is already past goes off at the next check, as `alerts add` says.
        const shownPrice = readingQuote?.price ?? quote.price;
        const localized = priceAlertNotice(alert, readingQuote?.price, isSharePriceQuote(quote), eligible);
        const met = !input.metric && readingQuote != null && levelAlreadyMet(alert.condition, shownPrice, alert.targetPrice)
          ? `, already ${alert.condition}, so it goes off at the next ${eligible ? "check" : "regular session"}` : "";
        // What delivers it and what became of the symbol, as `alerts add` says them.
        ctx.notify({
          body: [
            localized ?? [
              `Alert set: ${formatAlertDescription(alert)}${input.metric ? firstCheck ? `, ${firstCheck}` : "" : readingQuote ? `${isSharePriceQuote(quote) ? " per share" : ""} (current ${alertPriceWithCurrency(alert, shownPrice)}${readingSessionWords(alert)} · ${alertQuoteTime(alert.lastQuoteUpdatedAt)}${met})` : " (waiting for a regular-hours quote)"}.`,
              `${PRICE_DELIVERY.charAt(0).toUpperCase()}${PRICE_DELIVERY.slice(1)}.`,
            ].join(" "),
            ...notes.map((note) => /[.?!]$/.test(note) ? note : `${note}.`),
          ].join(" "),
          type: "success",
        });
      },
    });

    // Add Event Alert's checks and save: what its form adds, and each earnings alert ERN sets at once on a list.
    const addEventAlert = async (submitted: Record<string, string> | null | undefined): Promise<{ rule: EventAlertRule; notes: string[] }> => {
      let values = submitted ?? {};
      const event = values.event || "congress-watched";
      const readAll = () => readEventAlertStores((key) => ctx.configState.get<string>(key));
      const initial = readAll();
      if (initial.error) throw new Error(initial.error);
      if (initial.rules.length >= MAX_EVENT_ALERTS)
        throw new Error("Keep at most 40 event alerts.");
      const scheduled = event === "earnings_date" || event === "macro_event";
      const awaitsResults = event === "earnings_date" && values["earnings_date:when"] === "results";
      if (scheduled && !awaitsResults && parseLeadDays(values[`${event}:leadDays`]) == null)
        throw new Error(`Days before must be a whole number from 1 to ${MAX_LEAD_DAYS}.`);
      // A bare symbol is read as every alert reads it: D05 is on SGX, which earnings alerts do not follow, as `alerts add` says.
      const earningsSymbol = event === "earnings_date" ? String(values["earnings_date:symbol"] ?? "").trim() : "";
      if (earningsSymbol && (values["earnings_date:exchange"] ?? "US") === "US" && !parseListingArg(earningsSymbol).exchange) {
        const abroad = await earningsListingVenue(earningsSymbol, { store: ctx.tickerRepository, dataProvider: ctx.marketData }).catch((error: unknown) => {
          if (error instanceof AlertListingRefusal) throw new Error(error.details ? `${error.message} ${error.details}` : error.message);
          throw error;
        });
        if (abroad.exchange) throw new Error(earningsUsOnlyMessage(`${abroad.symbol}:${abroad.exchange}`));
      }
      // A contract typed loosely (`SPY 680C 11/19`) is the one listed contract it names, as `alerts add` reads it.
      const typedContract = event === "iv_spike" ? String(values["iv_spike:contract"] ?? "").trim() : "";
      const looseContract = typedContract && !OCC_CONTRACT.test(typedContract) ? parseLooseOptionContract(typedContract) : null;
      const notes: string[] = [];
      if (looseContract) {
        const getChain = ctx.marketData.getOptionsChain?.bind(ctx.marketData);
        if (!getChain) throw new Error(`Option chains cannot be read here to find ${typedContract}.`);
        const resolved = await resolveLooseOptionContract(typedContract, looseContract, (expiration) => getChain(looseContract.root, "", expiration), Date.now());
        values = { ...values, "iv_spike:contract": resolved.contract };
        if (resolved.readAs) notes.push(resolved.readAs);
      }
      let rule = isResearchAlertKind(event) ? createResearchAlert(event, values) : createEventAlert(event, values?.[event] || "");
      const target = scheduled ? readScheduledRule(rule)?.target : null;
      if (target) {
        const lookup = (await lookupScheduledDates([target], scheduledEventSources(ctx.marketData), newYorkToday()))
          .get(scheduledTargetKey(target));
        if (!lookup || "error" in lookup) throw new Error(eventDateUnavailableMessage(target, lookup?.error ?? "no answer"));
        if (lookup.date) rule = { ...rule, eventDate: lookup.date };
        else if (target.kind === "earnings") notes.push("Waiting for the next earnings date to be published.");
        else throw new Error(noUpcomingEventMessage(target));
      }
      // Read again: the lookup took a while and the rules may have changed meanwhile.
      const result = scheduled ? readAll() : initial;
      if (result.error) throw new Error(result.error);
      if (
        result.rules.some(
          (existing) =>
            existing.kind === rule.kind &&
            existing.target === rule.target &&
            existing.value.toLowerCase() === rule.value.toLowerCase(),
        )
      )
        throw new Error("This event is already followed.");
      // An IV level goes in its own list, which released versions never read.
      const key = eventAlertStoreKey(rule);
      await ctx.configState.set(key, updateEventAlerts(ctx.configState.get<string>(key), (rules) => [...rules, rule]));
      recordFired(alertChangeEntry("created", alertLogRule(rule)));
      return { rule, notes };
    };
    // A new earnings, macro or IV level rule is checked at once, not at the next check.
    const checkNewRules = (rules: readonly EventAlertRule[]) => {
      if (rules.some((rule) => rule.kind === "earnings_date" || rule.kind === "macro_event")) checkScheduledEventAlertsNow();
      if (rules.some((rule) => rule.kind === "iv_level")) checkIvLevelAlertsNow();
    };
    const eventAlertWriter: EventAlertWriter = {
      read: () => readEventAlertStores((key) => ctx.configState.get<string>(key)),
      async add(batch) {
        // One after another: each save reads the lists as the one before left them.
        const results: EventAlertAddResult[] = [];
        for (const values of batch) {
          try {
            results.push({ rule: (await addEventAlert(values)).rule });
          } catch (error) {
            results.push({ error: errorMessage(error) });
          }
        }
        checkNewRules(results.flatMap((result) => "rule" in result ? [result.rule] : []));
        return results;
      },
    };

    ctx.registerCommand(withEventAlertWriter(eventAlertWriter, {
      id: "set-event-alert",
      label: "Add Event Alert",
      description: "Create an alert before earnings, CPI or FOMC, when earnings results are out, or for filings, news, IPOs, IV levels, hiring and market moves",
      keywords: [
        "alert", "event", "congress", "13f", "fund", "member", "follow", "earnings", "cpi", "fomc", "days before",
        "filing", "filings", "sec", "8-k", "news", "keyword", "analyst", "52-week", "unusual volume", "volume",
        "short interest", "insider", "catalyst", "implied volatility", "iv spike", "iv level", "risk reversal", "skew", "options flow", "perps", "funding", "hiring", "jobs",
        "ipo", "going public", "listing", "disclosure", "disclosures", "asia", "hkex", "tdnet", "cninfo", "sgx", "hose", "idx", "pse",
      ],
      category: "data",
      wizardLayout: "form",
      wizard: [
        {
          key: "event",
          label: "Event",
          type: "select",
          // Earnings first, as the command describes itself: an alert anyone can add for any US listing.
          defaultValue: "earnings_date",
          options: [...RESEARCH_FORM_KINDS.map((value) => ({ value, label: checkedOnlyWithPro({ kind: value }) ? `${RESEARCH_LABELS[value]} (Pro)` : RESEARCH_LABELS[value] })),
            ...EVENT_ALERT_TEMPLATES.map(({ id, kind, label }) => ({ value: id, label: checkedOnlyWithPro({ kind }) ? `${label} (Pro)` : label }))],
        },
        ...EVENT_ALERT_TEMPLATES.filter((entry) => entry.field != null).map((entry) => ({
          key: entry.id,
          label: entry.field!,
          placeholder: entry.placeholder,
          type: "text" as const,
          required: true,
          dependsOn: { key: "event", value: entry.id },
        })),
        ...researchWizardFields,
      ],
      async execute(values = {}) {
        const { rule, notes } = await addEventAlert(values);
        // Saved without Pro, a Pro rule waits on it, as its form said and its row reads (Needs Pro).
        const signedIn = !!apiClient.getSessionToken() || !!apiClient.getCurrentUser();
        const waitsOnPro = checkedOnlyWithPro(rule) && !checksProRules(signedIn, apiClient.getCurrentUser());
        ctx.notify({ body: [`Event alert saved.${waitsOnPro ? savedWithoutProNote(rule) : ""}`, ...notes].join(" "), type: "success" });
        checkNewRules([rule]);
      },
    }));

    // The poll carries whatever the stream does not: symbols the feed has not
    // delivered lately, and every symbol while the app is hidden.
    const hasLiveQuote = (alert: AlertRule) => {
      const quote = readStreamedAlertQuote(alert);
      return quote && acceptsAlertSession(alert, quote) && !alertQuoteError(alert, quote)
        && !printedBeforeLastCheck(alert, quote, replaySince(alert));
    };
    const pollLevels = async (metrics: boolean) => {
      alertStream?.sync();
      // A move rule that went off is asked for too: the next session's quote arms it again.
      const pending = loadJudgedAlerts().filter((alert) => Boolean(alert.metric) === metrics && (alert.status === "active" || alert.move) && !hasLiveQuote(alert));
      if (pending.length === 0) return;

      ctx.log.info("poll", { active: pending.length });

      // One batched pass over the distinct symbols: the alerts pane reads the same
      // persisted store, so this is the only place that talks to the provider.
      const keyOf = (alert: AlertRule) => {
        const { symbol, exchange } = alertInstrument(alert);
        return `${symbol}\0${exchange ?? ""}`;
      };
      // Move rules, up to five hundred from one bulk add, are asked a hundred listings to a request.
      const moveKeys = [...new Set(pending.filter((alert) => alert.move).map(keyOf))];
      const quoteKeys = [...new Set(pending.filter(alert => !alert.metric && !alert.move).map(keyOf))].filter((key) => !moveKeys.includes(key));
      const moveQuotes = moveKeys.length === 0 ? [] : await resolveAlertQuotes(ctx.marketData, moveKeys.map((key) => {
        const [symbol = "", exchange = ""] = key.split("\0");
        return { symbol, exchange };
      }));
      const results = await Promise.all(quoteKeys.map(async (key): Promise<[string, Quote | string]> => {
        const [symbol, exchange = ""] = key.split("\0");
        try {
          return [key, await resolveAlertQuote(ctx.marketData, symbol ?? "", exchange)];
        } catch (err) {
          ctx.log.warn("poll: no quote", { symbol, exchange, error: String(err) });
          return [key, createQuoteErrorMessage(symbol ?? "", err)];
        }
      }));
      const readMetric = metricReadings(ctx.marketData);
      const readings = new Map<string, { armedAt: number; reading: Awaited<ReturnType<typeof readMetric>> | string }>();
      for (const alert of pending.filter(a => a.metric)) {
        try { readings.set(alert.id, { armedAt: alert.armedAt ?? alert.createdAt, reading: await readMetric(alert) }); }
        catch (error) { readings.set(alert.id, { armedAt: alert.armedAt ?? alert.createdAt, reading: errorMessage(error) }); }
      }
      if (generation !== pollGeneration) return;
      const quotes = new Map<string, Quote | string>([...results, ...moveKeys.map((key, index) => [key, moveQuotes[index]!] as [string, Quote | string])]);

      // Read the store again: the stream or the pane may have changed an alert
      // while the quotes were in flight, and an alert must trigger only once.
      const alerts = loadJudgedAlerts().filter(alert => Boolean(alert.metric) === metrics);
      let changed = false;
      for (const alert of alerts) {
        if (alert.status !== "active" && !alert.move) continue;
        if (alert.metric) {
          const result = readings.get(alert.id);
          if (!result || result.armedAt !== (alert.armedAt ?? alert.createdAt)) continue;
          const reading = result.reading;
          if (typeof reading !== "string" && reading.day && reading.day === alert.lastDailyClose && !alert.lastCheckError) continue;
          if (typeof reading === "string" && reading === alert.lastCheckError) continue;
          if (typeof reading === "string") Object.assign(alert, quoteErrorAlertFields(reading));
          else {
            if (metricTrigger(alert, reading)) {
              const firedAt = Date.now();
              alert.status = "triggered"; alert.triggeredAt = firedAt;
              const description = formatAlertDescription(alert);
              const readingText = formatMetricReading(alert.metric, reading);
              const entry: FiredAlertInput = { kind: alert.metric.kind, ruleId: alert.id, rule: description, firedAt, value: reading.value,
                unit: alert.metric.kind === "pe" || alert.metric.kind === "ps" ? "x" : undefined,
                // An RRG quadrant is two readings; the figure is strength, the detail says both.
                ...(alert.metric.kind === "rrg" ? { detail: readingText } : {}),
                quoteAt: firedAlertTime(reading.at), source: closeBasis(alert.metric) ?? quoteSourceWords(reading.quoteSource),
                symbol: alert.symbol, exchange: alert.exchange };
              recordFired(entry);
              ctx.notify({ body: alert.metric.kind === "rrg" ? `${description} triggered: ${readingText}` : `${description} triggered at ${readingText}`, type: "success",
                refId: `price:${alert.id}`, desktop: "always", persistent: true, sound: "Glass",
                action: firedAlertAction(ctx, entry) });
            }
            Object.assign(alert, metricReadingFields(reading, Date.now()));
          }
          changed = true;
          continue;
        }
        if (hasLiveQuote(alert)) continue;
        const answer = quotes.get(keyOf(alert));
        if (answer === undefined) continue;
        // A session can change while other requests or batch chunks finish.
        const now = Date.now();
        const quote = typeof answer === "string" ? answer
          : alertQuoteFreshnessError(answer, alert.symbol, now) ?? alertQuoteError(alert, answer) ?? answer;
        if (typeof quote === "string") {
          Object.assign(alert, quoteErrorAlertFields(quote, now));
          changed = true;
          continue;
        }
        // A stream check can overtake the poll without writing its reading to the store.
        const baseline = streamBaseline(alert);
        const mark = quote.overnightPriceKind === "mark";
        const hasBaseline = baseline != null || alert.lastCheckedPrice != null;
        const since = hasBaseline || mark ? replaySince(alert, baseline) : undefined;
        if (printedBeforeLastCheck(alert, quote, since)) {
          if (!mark) changed = noteCheckWithoutNews(alert, now) || changed;
          continue;
        }
        if (!alert.exchange || (!alert.listingCurrency && quote.currency)) changed = true;
        acceptAlertListing(alert, quote);
        if (!acceptsAlertSession(alert, quote)) {
          // Outside regular hours, never trigger a `--session regular` rule or set its trigger baseline;
          // populate only a display-only verified regular close when neither a checked nor display price exists.
          if (alert.regularHoursOnly && alert.lastCheckedPrice == null && alert.lastDisplayPrice == null) {
            const regularQuote = regularSessionAlertQuote(quote);
            if (regularQuote) {
              Object.assign(alert, alert.move
                ? moveQuoteFields(regularQuote, now, { regularHoursOnly: true })
                : displayOnlyQuoteAlertFields(regularQuote, now));
              changed = true;
            }
          }
          continue;
        }

        if (alert.move) {
          checkMove(alert, quote, now);
          changed = true;
          continue;
        }
        if (evaluateAlert(withLatestPrice(alert, baseline), quote.price)) {
          alert.status = "triggered";
          alert.triggeredAt = now;
          ctx.log.info("poll: TRIGGERED", { symbol: alert.symbol, price: quote.price });
          notifyTriggered(alert, quote, alert.triggeredAt);
        }
        streamedBaselines.delete(alert.id);
        Object.assign(alert, quoteAlertFields(quote, now));
        changed = true;
      }

      if (changed) {
        if (!metrics) saveMoveChecks(alerts);
        await saveAlerts(ctx, alerts, metrics ? "metric" : "price");
        // A rule set by symbol alone now knows the listing its quotes stream on.
        if (!metrics) alertStream?.sync();
      }
    };

    // Metric work may span a poll, but cannot delay the next price check or overlap itself.
    let metricPoll: Promise<void> | null = null;
    const poll = () => {
      metricPoll ??= pollLevels(true).catch(logFailure("alerts.metrics", "Check metric alerts failed")).finally(() => { metricPoll = null; });
      return pollLevels(false);
    };

    // Re-armed each cycle so a change to the pane's Check interval setting takes
    // effect on the next tick without a restart.
    const scheduleNextPoll = () => {
      if (generation !== pollGeneration) return;
      const seconds = Number(ctx.paneSettings?.get<string>("alerts", POLL_SECONDS_KEY));
      const delay = Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : POLL_INTERVAL_MS;
      pollTimer = setTimeout(() => {
        void poll().catch(logFailure("alerts.poll", "Check price alerts failed")).finally(scheduleNextPoll);
      }, delay);
    };

    if (checks) void poll().catch(logFailure("alerts.poll", "Check price alerts failed")).finally(scheduleNextPoll);

    ctx.registerPane({
      id: "alerts",
      reportFreshness: { source: "Your alerts", status: "not-a-feed", basis: "your alert rules" },
      reportLockNote: alertHistoryLockNote,
      name: "Alerts",
      icon: "A",
      ...lazyBuiltinComponent(() => import("./pane"), "AlertsPane"),
      defaultPosition: "right",
      defaultMode: "floating",
      defaultFloatingSize: { width: 82, height: 20 },
      settings: {
        title: "Alerts Settings",
        fields: [
          {
            key: POLL_SECONDS_KEY,
            label: "Check interval",
            description: "How often active alerts are re-quoted.",
            type: "select",
            options: [
              { value: "15", label: "15 seconds" },
              { value: "30", label: "30 seconds" },
              { value: "60", label: "1 minute" },
              { value: "300", label: "5 minutes" },
            ],
          },
        ],
      },
    });

    ctx.registerPaneTemplate({
      id: "alerts-pane",
      paneId: "alerts",
      label: "Alerts",
      description: "Price, valuation, daily technical and event alerts",
      keywords: [
        "alerts", "alert", "price", "valuation", "pe", "ps", "rsi", "moving average", "trigger", "alarm", "watch", "notify", "notification",
        "earnings", "cpi", "fomc", "filing", "filings", "sec", "8-k", "13f", "news", "keyword",
        "analyst", "upgrade", "downgrade", "52-week", "unusual volume", "volume", "short interest",
        "insider", "congress", "catalyst", "implied volatility", "iv spike", "options flow", "perps", "funding",
      ],
      shortcut: { prefix: "ALRT" },
      headless: alertsHeadless,
    });
  },

  dispose() {
    catalystAlertsStop?.();
    catalystAlertsStop = null;
    scheduledAlertsStop?.();
    scheduledAlertsStop = null;
    ivLevelAlertsStop?.();
    ivLevelAlertsStop = null;
    pollGeneration += 1;
    alertStream?.dispose();
    alertStream = null;
    if (pollTimer) {
      clearTimeout(pollTimer);
      pollTimer = null;
    }
  },
};
