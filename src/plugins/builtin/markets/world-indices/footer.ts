import { usePaneFooter, type PaneFooterSegment } from "../../../../components";
import { loadFailureNotice, usePaneRefreshKey } from "../../../../components/data-table/table-pane";
import { useQuoteDelayFooter } from "../../../cloud-ui";
import {
  boardErrorMessage,
  boardQuotes,
  quoteBoardFooterInfo,
  quoteBoardStatus,
  type BoardQuoteMap,
} from "../../shared/use-quote-board";
import { WORLD_INDICES } from "./indices";

const SHORT_NAMES = new Map(WORLD_INDICES.map((entry) => [entry.symbol, entry.shortName]));

export function useWorldIndicesFooter(quotes: BoardQuoteMap, onRefresh: () => void, focused: boolean) {
  const status = quoteBoardStatus(quotes, (symbol) => SHORT_NAMES.get(symbol));
  const errorMessage = boardErrorMessage(quotes);

  usePaneRefreshKey(onRefresh, { focused });
  // Signed out or free, the indices' quotes are delayed ones.
  const quoteDelay = useQuoteDelayFooter(boardQuotes(quotes), "indices-delay");

  usePaneFooter(
    "world-indices",
    () => {
      const info: PaneFooterSegment[] = quoteBoardFooterInfo(status);
      if (errorMessage) info.push({ id: "reason", notice: loadFailureNotice(errorMessage), parts: [{ text: errorMessage, tone: "warning" }] });
      if (quoteDelay) info.push(quoteDelay);
      return { info };
    },
    [errorMessage, focused, onRefresh, quoteDelay, status.latestTs, status.loading, status.savedAt, status.stale, status.staleSymbol, status.unavailable],
  );
}
