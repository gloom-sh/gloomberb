import { usePaneFocused } from "../../state/app/activity";
import { inactiveSelectedBg, inactiveSelectedText } from "../../theme/colors";
import { useThemeColors } from "../../theme/theme-context";

export interface SelectionFill {
  /** The chosen row's or tile's fill. */
  bg: string;
  /** The keys move this selection: the selected text colour goes with the fill. */
  lit: boolean;
  /**
   * A colour of the chosen item's own drawn on the fill: as it is under the lit selection (which draws
   * its own text colour where it has one), lifted where it would not read on the inactive fill.
   */
  ink(color: string): string;
}

/**
 * The fill of a list's, table's or grid's chosen item: the selection in the focused pane (and outside any
 * pane, a dialog's list), the inactive selection in a pane that does not have the keyboard, so only one
 * pane reads as the one the arrows move. The desktop's and the web's tables take the same two fills from
 * styles.css, which swaps `--gloom-selected` in an unfocused pane without drawing its rows again.
 */
export function useSelectionFill(): SelectionFill {
  const colors = useThemeColors();
  const paneFocused = usePaneFocused();
  const lit = paneFocused !== false;
  return {
    bg: lit ? colors.selected : inactiveSelectedBg(colors),
    lit,
    ink: (color) => (lit ? color : inactiveSelectedText(color, colors)),
  };
}
