import type { TickerResearchTabDef } from "../../../types/plugin";
import { FinancialsResearchTab } from "./financials/pane";
import { OverviewResearchTab } from "./overview/pane";
import { AdrPairResearchTab } from "./adr-pair/tab";
import { ADR_PAIR_TAB_ID } from "./adr-pair/model";
import { listingDepositaryPair } from "../../../market-data/depositary-pair";
import { hasStatementFinancials } from "./financials/model";
import { isPharmaSignalsListing, PHARMA_SIGNALS_TAB_ID } from "./pharma-signals/eligibility";
import { PharmaSignalsResearchTab } from "./pharma-signals/tab";

/**
 * Tabs this module owns. They are registered through `setup()` like any other
 * contribution, and the pane also falls back to them in a host that has no
 * plugin registry bound, where an unresolved registry would otherwise leave the
 * body completely empty. Every shipping host binds one, so the fallback is a
 * backstop rather than a code path anything relies on.
 */
export const TICKER_RESEARCH_BUILTIN_TABS: TickerResearchTabDef[] = [
  {
    id: "overview",
    name: "Overview",
    order: 10,
    component: OverviewResearchTab,
    isVisible: ({ ticker }) => !!ticker,
  },
  {
    id: "financials",
    // Not "Financials": the group it opens is named that (FORMER_VIEW_NAMES).
    name: "Statements",
    order: 20,
    component: FinancialsResearchTab,
    isVisible: ({ financials }) => !!financials?.quote?.delisting || hasStatementFinancials(financials),
  },
  {
    // Shown for listings with a depositary receipt pair or China A/H/D multi-class lines.
    id: ADR_PAIR_TAB_ID,
    name: "Cross-Listings",
    order: 21,
    component: AdrPairResearchTab,
    isVisible: ({ financials, hasCrossListing }) => !!listingDepositaryPair(financials) || !!hasCrossListing,
  },
  {
    // A drug developer's add-on that is not built yet: a no-charge waitlist, on no other listing.
    id: PHARMA_SIGNALS_TAB_ID,
    name: "Signals",
    order: 36,
    component: PharmaSignalsResearchTab,
    instruments: ["equity"],
    isVisible: ({ financials, instrumentKind }) => isPharmaSignalsListing(instrumentKind, financials?.profile),
  },
];
