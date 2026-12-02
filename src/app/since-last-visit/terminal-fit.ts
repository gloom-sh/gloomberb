import { displayWidth } from "../../utils/format";

/** Cells between the strip's lead and its chips, and between its two actions. */
export const STRIP_GAP = 2;

export interface TerminalFit {
  lead: string;
  chips: number;
  /** The first chip is cut to this many cells: it is a chip of words, alone and without room whole. */
  firstColumns?: number;
  /** Hide says its key. */
  hideKey: boolean;
  turnOff: boolean;
}

/**
 * What the terminal's one row has room for. The date of the last visit (the
 * short lead), Hide and one item always stay: a move without its date would
 * read as the day's. Turn off stays next, as long as an item fits beside it
 * (the command bar's Since Last Visit has it too); then as many items as fit,
 * in order; then Hide's key; then the lead in full. A first item of words
 * with no room whole (a long alert rule) is cut to the room there is, down to
 * `firstCutColumns`; null for a first item that is never cut (a move).
 */
export function fitTerminalStrip(
  width: number,
  [fullLead, shortLead]: readonly [string, string],
  chipColumns: readonly number[],
  hideColumns: { withKey: number; bare: number },
  turnOffColumns: number,
  firstCutColumns: number | null,
): TerminalFit {
  const fit = (option: Omit<TerminalFit, "chips">): { option: TerminalFit; room: number } => {
    // One cell of padding at each edge, a gap after the lead and before each action.
    let room = width - 2 - displayWidth(option.lead) - STRIP_GAP
      - STRIP_GAP - (option.hideKey ? hideColumns.withKey : hideColumns.bare)
      - (option.turnOff ? STRIP_GAP + turnOffColumns : 0);
    let chips = 0;
    for (const columns of chipColumns) {
      if (columns > room) break;
      room -= columns;
      chips += 1;
    }
    return { option: { ...option, chips }, room };
  };
  const withTurnOff = [
    fit({ lead: fullLead, hideKey: true, turnOff: true }),
    fit({ lead: shortLead, hideKey: true, turnOff: true }),
    fit({ lead: shortLead, hideKey: false, turnOff: true }),
  ].map(({ option }) => option);
  const whole = withTurnOff.find((option) => option.chips === chipColumns.length);
  if (whole) return whole;
  const most = withTurnOff.reduce((best, option) => (option.chips > best.chips ? option : best));
  if (most.chips > 0) return most;
  const { option: bare, room } = fit({ lead: shortLead, hideKey: false, turnOff: false });
  // Only one with no room whole is cut: the first may fit as it is once Turn off has gone.
  return bare.chips === 0 && firstCutColumns != null && room >= firstCutColumns ? { ...bare, chips: 1, firstColumns: room } : bare;
}
