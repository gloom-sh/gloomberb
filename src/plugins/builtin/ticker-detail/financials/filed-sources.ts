import type { ChoiceDialogChoice } from "../../../../components";
import { formatDay } from "../../../../utils/day-format";
import {
  filedFigureText,
  filedLocationText,
  filedOperandPeriod,
  type FiledFigureSource,
} from "../../../../utils/filed-figure-source";

/** One figure of a line with its source, and the column it is in: its place among the periods and its name ("Q3 FY26"). */
export interface FiledFigureEntry {
  column: number;
  period: string;
  source: FiledFigureSource;
}

const capitalize = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/**
 * The Open Source choices of a line's filed figures, newest first: under each
 * period and its figure ("Q3 FY26 · -4,175,873,000"), the filing it was read
 * from, at its page, or for a quarter derived from two years to date the
 * later one and the earlier one subtracted from it, each with its figure
 * ("9 months to 30 Sep 2026 · 3,215,590,000", "− 6 months to 30 Jun 2026 ·
 * 7,391,463,000"). A choice opens its filing at the page; one the response
 * gives no link for still says what and where it is. `urls` maps a choice to
 * its link; a choice's id names its column, so two columns ending the same day
 * (a filled half beside a quarter) never share one.
 */
export function filedSourceChoices(entries: readonly FiledFigureEntry[]): { choices: ChoiceDialogChoice[]; urls: Map<string, string> } {
  const urls = new Map<string, string>();
  const choices = entries.flatMap(({ column, period, source }) => {
    const figure = ` · ${filedFigureText(source.value, source.field)}`;
    const derived = source.operands.length > 1;
    // A derivation the response words otherwise than two years to date is said as it comes.
    const unread = derived && source.operands.some((operand) => operand.months === null);
    const group = `${period}${figure}${unread && source.derived ? ` = ${source.derived}` : ""}`;
    return source.operands.map((operand, index): ChoiceDialogChoice => {
      const id = `${column}:${source.periodEnd}:${source.field}:${index}`;
      if (operand.filing?.url) urls.set(id, operand.filing.url);
      const words = filedOperandPeriod(operand, formatDay) || (operand.sign < 0 ? "earlier year to date" : "year to date");
      const value = derived && operand.value !== null ? ` · ${filedFigureText(operand.value, source.field)}` : "";
      const filing = operand.filing;
      const date = filing?.date ? ` ${filing.dateLabel} ${formatDay(filing.date)}` : "";
      return {
        id,
        group,
        label: `${operand.sign < 0 ? "− " : ""}${words}${value}`,
        detail: filedLocationText(operand.location) || undefined,
        ...(filing ? { description: `${capitalize(filing.name)}${date}${filing.title ? `: ${filing.title}` : ""}` } : {}),
      };
    });
  });
  return { choices, urls };
}
