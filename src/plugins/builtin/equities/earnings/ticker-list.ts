import { useUpdateTickerListPane } from "../../../../state/app/context";
import { usePaneTickerList } from "../../shared/pane-ticker-list";
import { boardKey } from "./board-model";
import { earningsTitle } from "./model";
import { localizedUiError } from "../../../../utils/ui-error-text";

export function useEarningsTickerList(symbols: readonly string[] | null, selected?: string | null, onEdit?: () => void) {
  const update = useUpdateTickerListPane();
  usePaneTickerList(symbols && {
    symbols, selected, key: boardKey,
    errorText: localizedUiError,
    save: (next) => {
      onEdit?.();
      update({ symbols: next, title: earningsTitle(next) });
    },
  });
}
