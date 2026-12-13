import { usePaneFooter } from "../../../components";
import { confirmDialog } from "../../../components/ui";
import { useUpdatePaneSettings } from "../../../state/app/context";
import { appendPaneTicker, formatTickerListInput } from "../../../tickers/list";
import { useOptionalDialog } from "../../../ui/dialog";
import { displayTickerKey } from "../../../utils/exchanges";
import { logFailure } from "../../../utils/log-failure";
import { usePluginAppActions } from "../../runtime";

interface PaneTickerList {
  symbols: readonly string[];
  selected?: string | null;
  maximum?: number;
  minimum?: number;
  key?: (symbol: string) => string;
  save: (symbols: string[]) => void;
}

/** Footer hints also supply the pane menu and key bindings. Only an explicit member can be removed. */
export function usePaneTickerList(list: PaneTickerList | null) {
  const dialog = useOptionalDialog();
  const { notify } = usePluginAppActions();
  usePaneFooter("pane-ticker-list", () => {
    if (!list || !dialog) return null;
    const { symbols, selected, maximum, minimum = 0, key, save } = list;
    const add = async () => {
      const { pickPaneTicker } = await import("../portfolio/portfolio-list/quick-add");
      const picked = await pickPaneTicker(dialog, notify);
      if (!picked) return;
      try {
        const next = appendPaneTicker(symbols, picked, maximum, key);
        if (next) save(next);
        else notify({ type: "info", body: `${displayTickerKey(picked)} is already in this pane.` });
      } catch (error) {
        notify({ type: "error", body: error instanceof Error ? error.message : "Could not add ticker." });
      }
    };
    const remove = async (symbol: string) => {
      const confirmed = await confirmDialog(dialog, {
        title: `Remove ${displayTickerKey(symbol)}?`,
        body: "This changes only the ticker list in this pane.",
        confirmLabel: "Remove",
      });
      if (confirmed) save(symbols.filter((entry) => entry !== symbol));
    };
    return {
      hints: [
        { id: "add-ticker", key: "a", label: "dd", title: "Add ticker",
          onPress: () => { add().catch(logFailure("pane-ticker-list", "Add ticker failed")); } },
        ...(selected && symbols.length > minimum && symbols.includes(selected) ? [
          { id: "remove-ticker", key: "d", label: "elete", title: `Remove ${displayTickerKey(selected)}`,
            onPress: () => { remove(selected).catch(logFailure("pane-ticker-list", "Remove ticker failed")); } },
        ] : []),
      ],
    };
  }, [dialog, list, notify]);
}

/** Screens whose custom universe is a text setting. A preset or linked collection stays read-only. */
export function useCustomTickerList(list: Omit<PaneTickerList, "save"> | null) {
  const updateSettings = useUpdatePaneSettings();
  usePaneTickerList(list && { ...list, save: (symbols) => updateSettings({ symbols: formatTickerListInput(symbols) }) });
}
