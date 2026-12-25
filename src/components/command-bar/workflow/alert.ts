import { useEffect, useRef } from "react";
import { getLanguage, t, tf, type AppLanguage } from "../../../i18n";
import { useAppLanguage } from "../../../i18n/react";
import { zhOnlyText } from "../../../i18n/scoped-display";
import { displayFxRateBasis } from "../../../plugins/builtin/app/alerts/display";
import { AlertListingRefusal, resolveAlertListing } from "../../../cli/alert-listing";
import { extendedSessionLineLabel, getCompletedRegularSessionDisplay, getLatestPrintDisplay, quoteHeadlineTime, type SessionPriceDisplay } from "../../../market-data/market/status";
import type { ListingDeps } from "../../../tickers/listing-venues";
import type { Quote } from "../../../types/financials";
import { currencyMinorDigits, formatMarketPrice, isPenceQuotedLine, isSharePriceQuote, quoteFormatOptions } from "../../../market-data/market/format";
import { isCurrencyPairListing } from "../../../utils/fx-market-hours";
import { fxSymbolSpotRate } from "../../../market-data/depositary-pair";
import { EQUITY_SESSIONS, FX_SESSIONS } from "../../../plugins/builtin/app/alerts/session";
import { formatReaderMoment } from "../../../utils/utc-time";
import { isRegularSessionPrint } from "../../../market-data/quotes/tick-range";
import { coerceFieldString } from "../helpers";
import type {
  CommandBarFieldValue,
  CommandBarWorkflowField,
  CommandBarWorkflowRoute,
} from "./types";

/** Add Alert's form, the one whose symbol is checked as it is typed. */
const SET_ALERT_WORKFLOW_ID = "plugin-command:set-alert";

function isSetAlertWorkflow(route: CommandBarWorkflowRoute): boolean {
  return route.workflowId === SET_ALERT_WORKFLOW_ID && (!route.values.kind || route.values.kind === "price" || route.values.kind === "move");
}

function isPriceAlertKind(route: CommandBarWorkflowRoute): boolean {
  return !route.values.kind || route.values.kind === "price";
}

function normalizeAlertWorkflowSymbol(value: CommandBarFieldValue | undefined): string {
  return coerceFieldString(value).trim().toUpperCase();
}

/** Exact numeric target prefilled into `values.price` so an unchanged quote never triggers `above`/`below`. */
function formatAlertWorkflowTargetPrice(value: number, quote?: Quote): string {
  if (!Number.isFinite(value)) return "";
  if (quote && isPenceQuotedLine(quote)) return `${Number((value * 100).toPrecision(12))}p`;
  return String(value);
}

/** Human-readable display price for the helper line under Target Price, kept separate from the numeric threshold. */
function formatAlertWorkflowDisplayPrice(value: number, quote?: Quote): string {
  if (!Number.isFinite(value)) return "";
  if (!quote) return String(value);
  const fx = isCurrencyPairListing(quote.symbol, quote.listingExchangeName || quote.exchangeName);
  return formatMarketPrice(value, {
    ...quoteFormatOptions(quote),
    ...(fx ? { assetCategory: "CURRENCY" } : { minimumFractionDigits: Math.min(2, currencyMinorDigits(quote.currency)) }),
    ...(quote.currency ? { currency: quote.currency } : {}),
  });
}

/**
 * The price an alert is judged on, as the form shows it: the latest print, an extended-hours one named
 * by its session (158.78 After-Hours), as `quote` names it beside Last.
 */
function formatAlertWorkflowCurrentPrice(print: SessionPriceDisplay, quote: Quote, { regularClosed = false }: { regularClosed?: boolean } = {}): string {
  const price = isPenceQuotedLine(quote) ? `${Number((print.price * 100).toPrecision(12))}p`
    : [formatAlertWorkflowDisplayPrice(print.price, quote), quote.currency].filter(Boolean).join(" ");
  const session = regularClosed ? undefined : print.session;
  const stamp = regularClosed ? quoteHeadlineTime(quote) : quote.lastUpdated;
  const language = getLanguage();
  const time = Number.isFinite(stamp) && stamp > 0
    ? formatReaderMoment(stamp) : zhOnlyText("time unavailable", language);
  return [price, session ? extendedSessionLineLabel({ ...print, session }, t) : regularClosed ? zhOnlyText("(closed)", language) : "",
    `· ${time}`].filter(Boolean).join(" ");
}

/**
 * Computes the exact numeric target prefill and formatted helper description for Add Alert.
 * Outside regular hours with `regularOnly`, only a verified completed regular close is used.
 */
export function resolveAlertWorkflowPrice(
  quote: Quote,
  print: SessionPriceDisplay,
  regularOnly: boolean,
): { waiting: boolean; regularClosed: boolean; targetPrice: string; currentPriceText: string | null } {
  const regularFallback = regularOnly && !isRegularSessionPrint(quote) ? getCompletedRegularSessionDisplay(quote) : null;
  const regularClosed = regularOnly && !isRegularSessionPrint(quote) && regularFallback != null && Number.isFinite(regularFallback.price);
  const waiting = regularOnly && !isRegularSessionPrint(quote) && !regularClosed;
  const activePrint: SessionPriceDisplay = regularClosed
    ? { price: regularFallback!.price, change: regularFallback!.change, changePercent: regularFallback!.changePercent }
    : print;
  return {
    waiting,
    regularClosed,
    targetPrice: waiting ? "" : formatAlertWorkflowTargetPrice(activePrint.price, quote),
    currentPriceText: waiting ? null : formatAlertWorkflowCurrentPrice(activePrint, quote, { regularClosed }),
  };
}

function formatAlertWorkflowQuote(quote: Quote, language: AppLanguage = getLanguage()): string {
  const exchange = quote.fullExchangeName || quote.exchangeName || quote.listingExchangeName || "";
  const name = quote.name || quote.symbol;
  const fxControl = fxSymbolSpotRate(quote.symbol, quote.listingExchangeName || quote.exchangeName);
  const rateBasis = fxControl ? displayFxRateBasis(fxControl, language) : "";
  const source = quote.dataSource === "delayed" ? zhOnlyText("delayed", language)
    : quote.dataSource === "live" ? (language === "zh-CN" ? "实时" : quote.dataSource)
      : quote.dataSource === "snapshot" ? (language === "zh-CN" ? "快照" : quote.dataSource)
        : quote.dataSource || "";
  return [quote.symbol, name, exchange, rateBasis, source].filter(Boolean).join("  ");
}

function summarizeAlertWorkflowQuoteError(symbol: string, error: unknown): string {
  if (error instanceof AlertListingRefusal) return error.details ? `${error.reason} ${error.details}` : error.reason;
  if (error instanceof Error && error.message.trim()) return error.message;
  return tf('No quote found for "{symbol}".', { symbol });
}

/** How long typing rests before the symbol is read: a company's name is a search, not one quote. */
const ALERT_WORKFLOW_READ_DELAY_MS = 250;

/**
 * The fields with their lines under Symbol and Target Price. A pane that fills
 * the form in can add its own line under Target Price (`priceNote` in its
 * values: GEX's flip alert says the level is fixed), kept below the price's.
 */
function updateAlertWorkflowFieldDescriptions(
  fields: CommandBarWorkflowField[],
  descriptions: Partial<Record<"symbol" | "price", string | undefined>>,
  values: Record<string, CommandBarFieldValue>,
  quote?: Quote,
): CommandBarWorkflowField[] {
  const priceNote = coerceFieldString(values.priceNote).trim();
  const isFx = quote ? isCurrencyPairListing(quote.symbol, quote.listingExchangeName || quote.exchangeName) : false;
  const sessionOptions = isFx ? FX_SESSIONS : EQUITY_SESSIONS;
  return fields.map((field) => {
    if ((field.id === "price:session" || field.id === "move:session") && field.type === "select") {
      const same = field.options.length === sessionOptions.length
        && field.options.every((option, index) => option.value === sessionOptions[index]!.value && option.label === sessionOptions[index]!.label);
      return same ? field : { ...field, options: sessionOptions };
    }
    if (field.id !== "symbol" && field.id !== "price") return field;
    const own = descriptions[field.id];
    const description = field.id === "price" && priceNote ? [own, priceNote].filter(Boolean).join("\n") : own;
    const currency = quote && (isPenceQuotedLine(quote) ? "GBp" : quote.currency);
    const label = field.id === "price" ? `${t("Target Price")}${quote && currency ? ` (${currency}${isSharePriceQuote(quote) ? "/share" : ""})` : ""}` : field.label;
    return field.description === description && field.label === label ? field : { ...field, description, label };
  });
}

/**
 * Add Alert checks the symbol as it is typed, shows the quote under it and fills the target from the
 * current price until the user types their own.
 */
export function useAlertWorkflowQuoteSync({
  listingDeps,
  route,
  updateRoute,
}: {
  listingDeps: ListingDeps;
  route: CommandBarWorkflowRoute;
  updateRoute: (updater: (route: CommandBarWorkflowRoute) => CommandBarWorkflowRoute) => void;
}): void {
  const language = useAppLanguage();
  const quoteRequestRef = useRef(0);
  const alertWorkflowActive = isSetAlertWorkflow(route);
  const alertWorkflowSymbol = alertWorkflowActive
    ? normalizeAlertWorkflowSymbol(route.values.symbol)
    : "";

  useEffect(() => {
    if (!alertWorkflowActive) return;

    const requestId = quoteRequestRef.current + 1;
    quoteRequestRef.current = requestId;

    if (!alertWorkflowSymbol) {
      updateRoute((route) => {
        if (!isSetAlertWorkflow(route)) return route;
        return {
          ...route,
          fields: updateAlertWorkflowFieldDescriptions(route.fields, {
            symbol: zhOnlyText("Enter a symbol to validate it.", language),
            price: zhOnlyText("Target fills from the current price after the symbol resolves.", language),
          }, route.values),
          payloadMeta: {
            ...(route.payloadMeta ?? {}),
            alertQuoteSymbol: "",
            alertQuoteStatus: "idle",
          },
        };
      });
      return;
    }

    updateRoute((route) => {
      if (!isSetAlertWorkflow(route)) return route;
      if (normalizeAlertWorkflowSymbol(route.values.symbol) !== alertWorkflowSymbol) return route;
      return {
        ...route,
        fields: updateAlertWorkflowFieldDescriptions(route.fields, {
          symbol: tf("Checking {symbol}...", { symbol: alertWorkflowSymbol }),
          price: zhOnlyText("Target fills from the current price after the symbol resolves.", language),
        }, route.values),
        payloadMeta: {
          ...(route.payloadMeta ?? {}),
          alertQuoteSymbol: alertWorkflowSymbol,
          alertQuoteStatus: "checking",
        },
      };
    });

    const read = () => void resolveAlertListing(alertWorkflowSymbol, null, listingDeps)
      .then(({ quote, fate }) => {
        if (quoteRequestRef.current !== requestId) return;
        const print = getLatestPrintDisplay(quote);
        if (!quote || !print || !Number.isFinite(print.price)) {
          throw new Error(tf('No quote found for "{symbol}".', { symbol: alertWorkflowSymbol }));
        }

        updateRoute((route) => {
          if (!isSetAlertWorkflow(route)) return route;
          if (normalizeAlertWorkflowSymbol(route.values.symbol) !== alertWorkflowSymbol) return route;

          const currentPrice = coerceFieldString(route.values.price).trim();
          const previousAutoPrice = String(route.payloadMeta?.alertAutoPrice ?? "");
          const shouldPrefill = isPriceAlertKind(route) && (currentPrice.length === 0 || currentPrice === previousAutoPrice);
          const regularOnly = route.values["price:session"] === "regular";
          const { waiting, targetPrice: quotePrice, currentPriceText } = resolveAlertWorkflowPrice(quote, print, regularOnly);
          const nextValues = shouldPrefill
            ? { ...route.values, price: quotePrice }
            : route.values;

          return {
            ...route,
            values: nextValues,
            fields: updateAlertWorkflowFieldDescriptions(route.fields, {
              // What became of the symbol goes under its quote, which names the listing: FB is a fund now, and Meta trades as META.
              symbol: [formatAlertWorkflowQuote(quote, language), ...fate].join("\n"),
              price: waiting || !currentPriceText ? zhOnlyText("Enter a target. The alert waits for a regular-hours quote.", language)
                : tf("Current price {price}; edit to set the target.", { price: currentPriceText }),
            }, nextValues, quote),
            payloadMeta: {
              ...(route.payloadMeta ?? {}),
              alertQuoteSymbol: alertWorkflowSymbol,
              alertQuoteStatus: "valid",
              alertAutoPrice: quotePrice,
            },
          };
        });
      })
      .catch((error) => {
        if (quoteRequestRef.current !== requestId) return;
        const message = summarizeAlertWorkflowQuoteError(alertWorkflowSymbol, error);
        updateRoute((route) => {
          if (!isSetAlertWorkflow(route)) return route;
          if (normalizeAlertWorkflowSymbol(route.values.symbol) !== alertWorkflowSymbol) return route;
          return {
            ...route,
            fields: updateAlertWorkflowFieldDescriptions(route.fields, {
              symbol: message,
              price: undefined,
            }, route.values),
            payloadMeta: {
              ...(route.payloadMeta ?? {}),
              alertQuoteSymbol: alertWorkflowSymbol,
              alertQuoteStatus: "invalid",
              alertQuoteError: message,
            },
          };
        });
      });
    const timer = setTimeout(read, ALERT_WORKFLOW_READ_DELAY_MS);
    return () => clearTimeout(timer);
  }, [alertWorkflowActive, alertWorkflowSymbol, language, route.values["price:session"], listingDeps, updateRoute]);
}
