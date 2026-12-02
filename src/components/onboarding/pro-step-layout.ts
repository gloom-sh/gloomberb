import { wrapTextLines } from "../../utils/text-wrap";

function wrappedRows(text: string, width: number): number {
  return Math.max(1, wrapTextLines(text, Math.max(1, width)).length);
}

/**
 * Rows for each feature of a ranked list in `budget` rows: a title and its
 * wrapped description (`1 + descriptionRows[i]`), a title alone (1) or nothing
 * (0). As many features from the top keep their description as leave a row for
 * every one below them; when not even the titles fit, the lowest ranked drop.
 */
function planProFeatureRows(budget: number, descriptionRows: readonly number[]): number[] {
  const count = descriptionRows.length;
  if (budget < count) return descriptionRows.map((_, index) => (index < budget ? 1 : 0));
  let spare = budget - count;
  const rows = descriptionRows.map(() => 1);
  for (const [index, description] of descriptionRows.entries()) {
    if (description > spare) break;
    spare -= description;
    rows[index] = 1 + description;
  }
  return rows;
}

/**
 * Rows a row of buttons takes in `columns` cells when it wraps to the next row
 * instead of running off the card: `widths` are the buttons' cells in order,
 * with one cell between neighbours on a row. A button wider than the row still
 * gets a row of its own.
 */
function wrappedActionRows(widths: readonly number[], columns: number): number {
  let rows = 1;
  let used = 0;
  for (const width of widths) {
    if (used > 0 && used + 1 + width > columns) {
      rows += 1;
      used = width;
    } else {
      used += (used > 0 ? 1 : 0) + width;
    }
  }
  return rows;
}

export interface ProStepLayoutInput {
  /** Rows and columns inside the card's border and padding. */
  rows: number;
  columns: number;
  /** The line under the title. */
  note: string;
  /** Rows of controls under the note: the plans and Monthly/Yearly, or none once the account has a plan. */
  controls: number;
  /** A persistence error line above the actions, or null. */
  error: string | null;
  /** Cells each action button takes; a row that does not fit wraps and costs a row more. */
  actions: readonly number[];
  /** The feature descriptions of every list the step can show (one per plan on offer), each ranked. */
  lists: readonly (readonly string[])[];
  /** Which of `lists` is on screen. */
  shown: number;
}

export interface ProStepLayout {
  /** No blank rows around the note or above the controls: the card has none to spare. */
  compact: boolean;
  /** Rows for each feature of the list on screen. */
  featureRows: number[];
  /** Rows the list keeps whichever list is on screen: the tallest one's. */
  listRows: number;
  /** A blank row above the list. */
  gapAbove: boolean;
  /** A blank row between the list and the actions. */
  gapBelow: boolean;
  /** Rows the layout takes of the card. */
  rows: number;
}

/**
 * What the terminal plan step shows in a card of a given size: every list
 * whole, with the step's blank rows, while the longest fits. Otherwise the
 * rows around the note and the controls go (`compact`), each list degrades as
 * `planProFeatureRows` says, and what the lists leave goes back as the blank
 * rows around them, the one over the buttons first. The actions are never
 * part of the budget a list gets: they keep the rows they need, more than one
 * when the buttons wrap.
 *
 * One layout serves every list: the card is as tall as the tallest needs
 * (`rows`) and the list keeps that one's rows (`listRows`), so picking a plan
 * changes the lines and nothing else, and the buttons stay where they are.
 */
export function planProStep(input: ProStepLayoutInput): ProStepLayout {
  const { rows, columns, note, controls, error, actions, lists, shown } = input;
  const noteRows = wrappedRows(note, columns);
  const errorRows = error ? wrappedRows(error, columns) : 0;
  const actionRows = wrappedActionRows(actions, columns);
  const descriptionRows = lists.map((list) => list.map((description) => wrappedRows(description, columns - 2)));
  // Header, step and title lines, the note, the controls, the error, the actions.
  const around = (compact: boolean) => 1 + 2
    + (compact ? noteRows : 1 + Math.max(2, noteRows))
    + (controls > 0 ? controls + (compact ? 0 : 1) : 0)
    + errorRows + actionRows;
  const tallest = (plans: readonly number[][]) => Math.max(0, ...plans.map((plan) => plan.reduce((sum, feature) => sum + feature, 0)));

  const whole = descriptionRows.map((list) => list.map((description) => 1 + description));
  const wholeRows = tallest(whole);
  if (around(false) + 2 + wholeRows <= rows) {
    return {
      compact: false, featureRows: whole[shown] ?? [], listRows: wholeRows, gapAbove: true, gapBelow: true,
      rows: around(false) + 2 + wholeRows,
    };
  }
  const budget = rows - around(true);
  const planned = descriptionRows.map((list) => planProFeatureRows(budget, list));
  const listRows = tallest(planned);
  const spare = Math.max(0, budget - listRows);
  return {
    compact: true, featureRows: planned[shown] ?? [], listRows, gapAbove: spare >= 2, gapBelow: spare >= 1,
    rows: around(true) + listRows + Math.min(2, spare),
  };
}
