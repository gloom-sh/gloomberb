import type { Portfolio } from "../types/ticker";
import { isManualPortfolio } from "./mutations";

const CURRENCY_CODE = /^[A-Z]{3}$/;

export function currencyCode(value: string | undefined): string | null {
  const code = value?.trim().toUpperCase() ?? "";
  return CURRENCY_CODE.test(code) ? code : null;
}

/** The currency a portfolio's totals, market values and P&L are in. */
export function resolvePortfolioTotalsCurrency(portfolio: Portfolio | null | undefined, baseCurrency: string): string {
  const base = currencyCode(baseCurrency) ?? "USD";
  if (!portfolio) return base;
  if (isManualPortfolio(portfolio) && !portfolio.fixedCurrency && base !== "USD") return base;
  return currencyCode(portfolio.currency) ?? base;
}
