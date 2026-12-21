import { dayCell } from "../../../components/ui/day-cell";
import { getLanguage, tc, tf } from "../../../i18n";

// Changes on these tables refer to positions, not market prices.
export const ownershipText = (text: string) => tc("ownership", text);

/** Keep the original action or amendment in exports and captured reports. */
export function ownershipCell(original: string, text = ownershipText(original)) {
  return text === original ? { text } : { text, value: original, reportText: original };
}

export function ownershipDay(value: string | null | undefined) {
  const cell = dayCell(value);
  return getLanguage() === "zh-CN" && typeof cell.value === "string" ? { ...cell, text: cell.value, reportText: cell.text } : cell;
}

/** The report keeps the original share-count note. */
export function ownershipStakeNote(note: string) {
  const dated = /^HELD on shares out (\d{4}-\d{2}-\d{2})$/.exec(note);
  return dated ? tf("HELD on shares out {date}", { date: dated[1]! }) : ownershipText(note);
}

/** The ranking API supplies one warning per incomplete filing as a sentence. */
export function ownershipWarning(message: string) {
  const incomplete = /^(.+): the (\d{4}-\d{2}-\d{2}) report is incomplete, so its actions are unknown\.$/.exec(message);
  if (!incomplete) return ownershipText(message);
  return tf("{fund}: the {period} report is incomplete, so its actions are unknown.", {
    fund: incomplete[1]!, period: incomplete[2]!,
  });
}

/** English hints can complete a word after its shortcut, e.g. [f]iling. */
export function ownershipHint(title: string, suffix: string) {
  const translated = ownershipText(title);
  return { title: translated, label: translated === title ? suffix : ` ${translated}` };
}
