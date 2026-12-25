import type { PaneHint } from "../../../../components";
import { getLanguage, type AppLanguage } from "../../../../i18n";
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
  language?: AppLanguage;
}): PaneHint[] {
  const { view, toggleView, market, toggleMarket, nextSortKey, cycleSort, language = getLanguage() } = options;
  return [
    ...(view && toggleView ? [view === "results"
      ? { id: "view", key: "v", label: fixedIncomeHint("Show After", " after", language), title: fixedIncomeText("Show After", language), onPress: toggleView }
      : view === "after"
        ? { id: "view", key: "v", label: fixedIncomeHint("Show Upcoming", " upcoming", language), title: fixedIncomeText("Show Upcoming", language), onPress: toggleView }
        : { id: "view", key: "v", label: fixedIncomeHint("Show Results", " results", language), title: fixedIncomeText("Show Results", language), onPress: toggleView }] : []),
    market === "hk"
      ? { id: "market", key: "m", label: fixedIncomeHint("US", " US", language), title: fixedIncomeText("US Treasury Auctions", language), onPress: toggleMarket }
      : { id: "market", key: "m", label: fixedIncomeHint("HK", " HK", language), title: fixedIncomeText("Hong Kong Tenders", language), onPress: toggleMarket },
    ...(nextSortKey ? [{ id: "sort", key: nextSortKey, navigationAction: "next-item" as const, label: fixedIncomeText("sort", language), title: fixedIncomeText("Next Sort Column", language), onPress: () => cycleSort(1) }] : []),
  ];
}
