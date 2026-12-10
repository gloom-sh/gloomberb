import { tf } from "../../../i18n";
import { tickerLinkActions } from "../../../layout/ticker-links";
import type { LayoutConfig } from "../../../types/config";
import type { ContextMenuItem } from "../../../types/context-menu";
import { getTickerLinkSourceTitle } from "../pane/title";

export function tickerLinkMenuItems({
  persistLayout,
  ...options
}: Parameters<typeof tickerLinkActions>[0] & {
  persistLayout: (nextLayout: LayoutConfig) => void;
}): ContextMenuItem[] {
  return tickerLinkActions(options).map(({ kind, source, sourceInstanceId, apply }) => {
    const title = source ? getTickerLinkSourceTitle(options.state, source.instance, source.def, options.panes, "menu") : "";
    return {
      id: `${kind}:${sourceInstanceId}`,
      label: !source ? "Unlink from Pane in Another Window" : kind === "link"
        ? tf("Link to {source}", { source: title })
        : tf("Unlink from {source}", { source: title }),
      onSelect: () => persistLayout(apply()),
    };
  });
}
