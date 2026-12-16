import { PaneFooterScope, PaneStatusBody } from "../../../../../components";
import type { PaneProps, TickerResearchTabProps } from "../../../../../types/plugin";
import { usePaneTicker } from "../../../../../state/app/context";
import { ResolvedFinancialsTab } from "./tab";

export function FinancialsResearchTab({ width, focused }: TickerResearchTabProps) {
  const { financials } = usePaneTicker();
  return (
    <ResolvedFinancialsTab
      width={width}
      focused={focused}
      financials={financials}
      allowArrowSubTabNavigation={false}
    />
  );
}

export function FinancialAnalysisPane({ width, focused }: PaneProps) {
  const { symbol, financials, error } = usePaneTicker();
  if (!symbol) return <PaneStatusBody empty emptyTitle="Select a ticker." />;
  if (error) return <PaneStatusBody error={error} />;
  return (
    <PaneFooterScope active>
      <ResolvedFinancialsTab
        width={width}
        focused={focused}
        financials={financials}
      />
    </PaneFooterScope>
  );
}
