import { EmptyState, PaneStatusBody } from "../../../../components";
import { useAppLanguage } from "../../../../i18n/react";
import { usePaneTicker } from "../../../../state/app/context";
import type { TickerResearchTabProps } from "../../../../types/plugin";
import { loadEntityCdsActivity } from "./client";
import { useCdsCoverage } from "./coverage";
import { CDS_PANE_ID } from "./model";
import { CdsPane } from "./pane";
import { cdsText } from "./display";

/** Ticker Research's CDS view: the tape and 5Y line of the covered entity behind the listing, never the market-wide list. */
export function CdsResearchTab({ width, height, focused }: TickerResearchTabProps) {
  const language = useAppLanguage();
  const { ticker, financials } = usePaneTicker();
  const { coverage, loading } = useCdsCoverage(ticker, financials);
  if ((loading && !coverage) || !ticker) return <PaneStatusBody loading width={width} height={height} loadingLabel="Loading CDS activity..." />;
  if (!coverage) return <EmptyState title={cdsText("CDS coverage unavailable.", language)} />;
  return (
    <CdsPane paneId={CDS_PANE_ID} paneType={CDS_PANE_ID} width={width} height={height} focused={focused}
      entity={coverage.issuer} loadActivity={loadEntityActivity} />
  );
}

const loadEntityActivity = (entity: string | null) => loadEntityCdsActivity(entity!);
