import { useCallback, useMemo } from "react";
import { useCloudDisplayScope } from "../../../../../api-client/plan-access";
import { useAsyncResource } from "../../../../../react/async-resource";
import { cachedValueForDisplay } from "../../../../../data/cached-query";
import type { CorporateActionsData, TickerFinancials } from "../../../../../types/financials";
import { measuresTrailingYield } from "../../../../../market-data/quotes/live-valuation";
import {
  distributionHistory,
  forwardDividendMayHaveLapsed,
  isFutureExDate,
  lapsedDividend,
  type DividendLapse,
} from "../../../../../utils/forward-dividend";
import { useAssetData } from "../../../../runtime";

/**
 * What the overview's dividend yield reads beside the fundamentals: whether a forward yield stands,
 * has stopped, or waits on the history that says, and the cash history a trailing yield is measured from.
 */
export interface OverviewDividendState {
  /** The history is still being read; the yield is held back rather than shown and then withdrawn. */
  pending: boolean;
  lapse: DividendLapse | null;
  /** Cash history for a trailing yield or declarations for an upcoming forward yield. */
  actions?: CorporateActionsData | null;
}

const CURRENT: OverviewDividendState = { pending: false, lapse: null };

/** The listing's distribution history as the overview's dividend yield reads it. */
export function useOverviewDividend(
  symbol: string | null,
  exchange: string,
  fundamentals: TickerFinancials["fundamentals"] | undefined,
  fund: boolean,
): OverviewDividendState {
  const dataProvider = useAssetData();
  const scope = useCloudDisplayScope();
  const forward = fundamentals?.dividendYieldBasis === "forward" && fundamentals.dividendYield != null;
  const trailing = measuresTrailingYield(fundamentals);
  const asOf = fundamentals?.exDividendDate;
  const readsDeclarations = forward && isFutureExDate(asOf);
  const readsHistory = !!symbol && !!dataProvider?.getCorporateActions && (fund || trailing || readsDeclarations || (forward && forwardDividendMayHaveLapsed(asOf)));
  const loader = useCallback(() => dataProvider!.getCorporateActions!(symbol!, exchange), [dataProvider, exchange, scope, symbol]);
  const cached = useMemo(() => readsHistory && scope !== null
    ? cachedValueForDisplay(dataProvider?.getCachedQuery?.("getCorporateActions", [symbol!, exchange]).getSnapshot().result)
    : null, [dataProvider, exchange, readsHistory, scope, symbol]);
  const resource = useAsyncResource(readsHistory ? loader : null, { initialData: () => cached });
  const actions = readsHistory ? resource.data ?? cached : null;
  if (trailing) return { pending: false, lapse: null, actions };
  if (!forward) return fund ? { ...CURRENT, actions } : CURRENT;
  if (readsDeclarations) return { pending: false, lapse: null, actions };
  if (!readsHistory) return { pending: false, lapse: lapsedDividend(asOf, null) };
  if (!actions && resource.loading) return { pending: true, lapse: null };
  return { pending: false, lapse: lapsedDividend(asOf, distributionHistory(actions)), actions };
}
