import type { PaneHint } from "../../../../components";
import { fixedIncomeHint, fixedIncomeText } from "../fixed-income/display";
import type { AuctionView } from "./after";
import type { AuctionMarket } from "./hk";

/**
 * The keys a market's table answers besides search and filter: `v` turns the
 * US table between Results and After, `m` between the US and Hong Kong, and
 * the pane-item binding steps the sort column.
 */
export function auctionViewHints(options: {
  view?: AuctionView | "upcoming";
  toggleView?: () => void;
  market: AuctionMarket;
  toggleMarket: () => void;
  nextSortKey?: string;
  cycleSort: (step: 1 | -1) => void;
}): PaneHint[] {
  const { view, toggleView, market, toggleMarket, nextSortKey, cycleSort } = options;
  return [
    ...(view && toggleView ? [view === "results" ? { id: "view", key: "v", label: fixedIncomeHint("After", " after"), title: fixedIncomeText("Show After"), onPress: toggleView }
      : view === "after" ? { id: "view", key: "v", label: fixedIncomeHint("Upcoming", " upcoming"), title: fixedIncomeText("Show Upcoming"), onPress: toggleView }
        : { id: "view", key: "v", label: fixedIncomeHint("Results", " results"), title: fixedIncomeText("Show Results"), onPress: toggleView }] : []),
    market === "hk"
      ? { id: "market", key: "m", label: fixedIncomeHint("US", " US"), title: fixedIncomeText("US Treasury Auctions"), onPress: toggleMarket }
      : { id: "market", key: "m", label: fixedIncomeHint("HK", " HK"), title: fixedIncomeText("Hong Kong Tenders"), onPress: toggleMarket },
    ...(nextSortKey ? [{ id: "sort", key: nextSortKey, navigationAction: "next-item" as const, label: fixedIncomeHint("Sort", "sort"), title: "Next Sort Column", onPress: () => cycleSort(1) }] : []),
  ];
}
