import { t, tf } from "../../../../i18n";
import { liveTrailingPE } from "../../../../market-data/quotes/live-valuation";
import type { TickerFinancials } from "../../../../types/financials";
import { fundamentalsEpsCurrency } from "../../../../utils/fundamentals";
import { formatDay } from "../../../../utils/day-format";
import type { RatioTableModel } from "./financials/ratios";

type Figures = Pick<TickerFinancials, "quote" | "fundamentals" | "financialCurrency">;

/** Use the router's attribution after it has checked the listing, currency and share basis. */
export function overviewEpsNote({ quote, fundamentals, financialCurrency }: Figures): string | undefined {
  if (!fundamentals || fundamentals.scopedEarnings !== undefined || fundamentals.commonShareFiguresUnavailable
    || fundamentals.notMeaningful?.eps || !Number.isFinite(fundamentals.eps)) return undefined;
  const end = fundamentals.trailingEpsPeriodEnd;
  if (fundamentals.trailingEpsSource === "filed-quarters" && end) {
    return tf("Overview EPS comes from financial statements through {date}.", { date: formatDay(end) });
  }
  if (fundamentals.trailingEpsSource === "served" && fundamentals.source === "gloom") {
    if (fundamentals.notMeaningful?.trailingPE && quote?.currency && financialCurrency
      && !fundamentalsEpsCurrency({ quote, fundamentals, financialCurrency })) {
      return tf("Gloom Cloud supplied the trailing EPS. Its currency is unconfirmed. The quote is in {price} and statements are in {reporting}.", {
        price: quote.currency, reporting: financialCurrency,
      });
    }
    return t("Overview uses trailing EPS supplied by Gloom Cloud. FA checks diluted EPS in the financial statements separately.");
  }
  return undefined;
}

/** A missing denominator is different from a missing price or a loss. */
export function valuationEpsNote(table: Pick<RatioTableModel, "cells">, financials: Figures): string | undefined {
  const latest = table.cells.get("pe")?.[0];
  if (latest?.inputs[1] !== "not-reported" && latest?.inputs[1] !== "short-history") return undefined;
  const pe = liveTrailingPE(financials.quote, financials.fundamentals);
  if (typeof pe !== "number" || pe <= 0) return undefined;
  return latest.inputs[1] === "short-history"
    ? t("FA needs a full year of statements for the latest P/E. Overview can show a trailing P/E separately.")
    : t("FA lacks usable diluted EPS for the latest P/E. Overview can show a trailing P/E separately.");
}
