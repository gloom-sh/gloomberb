import { PaneStatusBody } from "../../../../components";
import { usePaneTicker } from "../../../../state/app/context";
import type { TickerResearchTabProps } from "../../../../types/plugin";
import { loadEntityCdsActivity } from "./client";
import { useCdsCoverage } from "./coverage";
import { CDS_PANE_ID } from "./model";
import { CdsPane } from "./pane";

/** Ticker Research's CDS view: the tape and 5Y line of the covered entity behind the listing, never the market-wide list. */
export function CdsResearchTab({ width, height, focused }: TickerResearchTabProps) {
  const { ticker, financials } = usePaneTicker();
  const { coverage } = useCdsCoverage(ticker, financials);
  if (!coverage) return <PaneStatusBody loading width={width} height={height} loadingLabel="Loading CDS activity..." />;
  return (
    <CdsPane paneId={CDS_PANE_ID} paneType={CDS_PANE_ID} width={width} height={height} focused={focused}
      entity={coverage.issuer} loadActivity={loadEntityActivity} />
  );
}

const loadEntityActivity = (entity: string | null) => loadEntityCdsActivity(entity!);
