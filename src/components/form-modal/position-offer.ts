import { getManualPortfolioPositionPrefill } from "../../portfolio/manual-lots";
import { isManualPortfolio } from "../../portfolio/mutations";
import { parseCollectionRef } from "../../team/collections";
import type { AppConfig } from "../../types/config";
import type { TickerRecord } from "../../types/ticker";
import { openFormModal } from "./request";

/**
 * A listing that has just joined a portfolio with no shares (from the PF add row, or a venue picked there) opens its
 * position form next, on Shares, so entering what is held is the obvious next step; Esc leaves it as it was added.
 * The AP form asks for them itself. Setup asks for holdings its own way, and team and broker books are left as they
 * were, as is a listing that already holds a lot there. True when the form opens.
 */
export function offerPortfolioPosition(config: AppConfig, ticker: TickerRecord, portfolioId: string): boolean {
  if (config.onboardingComplete !== true || config.onboardingProgress) return false;
  const portfolio = config.portfolios.find((entry) => entry.id === portfolioId);
  if (!portfolio || !isManualPortfolio(portfolio)) return false;
  if (portfolio.teamId || parseCollectionRef(portfolio.id).scope === "team") return false;
  if (getManualPortfolioPositionPrefill(ticker, portfolioId).lotCount > 0) return false;
  return openFormModal({ kind: "portfolio-position", ticker, portfolioId });
}
