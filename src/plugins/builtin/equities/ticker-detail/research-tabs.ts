import { lazyBuiltinComponent } from "../../lazy-component";
import type { TickerResearchTabDef } from "../../../../types/plugin";
import { FinancialsResearchTab } from "./financials/pane";
import { OverviewResearchTab } from "./overview/pane";
import { AdrPairResearchTab } from "./adr-pair/tab";
import { ADR_PAIR_TAB_ID } from "./adr-pair/model";
import { listingDepositaryPair } from "../../../../market-data/depositary-pair";
import { hasStatementFinancials } from "./financials/model";
import { isPharmaSignalsListing, PHARMA_SIGNALS_TAB_ID } from "./pharma-signals/eligibility";
import { PharmaSignalsResearchTab } from "./pharma-signals/tab";

/** Tabs this module owns. */
export const TICKER_RESEARCH_BUILTIN_TABS: TickerResearchTabDef[] = [
  {
    id: "overview",
    name: "Overview",
    order: 10,
    component: OverviewResearchTab,
    isVisible: ({ ticker }) => !!ticker,
  },
  {
    id: "historical-prices",
    name: "Price history",
    order: 17,
    ...lazyBuiltinComponent(() => import("./data-panes/historical-prices"), "HistoricalPricesPane"),
  },
  {
    id: "returns",
    name: "Returns",
    order: 18,
    ...lazyBuiltinComponent(() => import("./data-panes/returns-pane"), "ReturnsPane"),
  },
  {
    id: "contracts", name: "Contracts", order: 39, instruments: ["equity"],
    ...lazyBuiltinComponent(() => import("./company-activity"), "ContractsTab"),
  },
  {
    id: "app-activity", name: "App Activity", order: 40, instruments: ["equity"],
    ...lazyBuiltinComponent(() => import("./company-activity"), "AppActivityTab"),
  },
  {
    id: "hiring-trend", name: "Hiring Momentum", order: 38, instruments: ["equity"],
    ...lazyBuiltinComponent(() => import("./company-activity"), "HiringSummaryTab"),
  },
  {
    id: "social-mentions", name: "Social Mentions", order: 69, instruments: ["equity"],
    ...lazyBuiltinComponent(() => import("./company-activity"), "SocialMentionsTab"),
  },
  {
    id: "financials",
    // Not "Financials": the group it opens is named that (FORMER_VIEW_NAMES).
    name: "Statements",
    order: 20,
    component: FinancialsResearchTab,
    isVisible: ({ financials, instrumentKind }) =>
      instrumentKind === "equity" || !!financials?.quote?.delisting || hasStatementFinancials(financials),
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
