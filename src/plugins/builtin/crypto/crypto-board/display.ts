import type { DataTableColumn } from "../../../../components";
import { getTableWidth, markHiddenTableColumns } from "../../../../components/ui/table-layout";
import { formatDay } from "../../../../components/ui/day-cell";
import { getLanguage, tc, tf } from "../../../../i18n";

export const cryptoText = (text: string) => tc("crypto", text);

export function cryptoOptions<T extends string>(options: readonly { value: T; label: string }[]) {
  return options.map(({ value, label }) => ({ value, label: cryptoText(label) }));
}

export function cryptoDay(day: string) {
  return getLanguage() === "zh-CN" ? day.slice(0, 10) : formatDay(day);
}

export function cryptoCell(original: string, text = cryptoText(original)) {
  return original === text ? { text } : { text, reportText: original, value: original };
}

export function venueCell(venue: string) {
  const delayed = /^(\d+)m delayed$/.exec(venue);
  if (delayed) return cryptoCell(venue, tf("{minutes}m delayed", { minutes: delayed[1]! }));
  const only = /^(.+) only$/.exec(venue);
  if (only) return cryptoCell(venue, tf("{venue} only", { venue: only[1]! }));
  const some = /^(\d+) of (\d+)$/.exec(venue);
  if (some) return cryptoCell(venue, tf("{matched} of {checked}", { matched: some[1]!, checked: some[2]! }));
  const all = /^all (\d+)$/.exec(venue);
  if (all) return cryptoCell(venue, tf("all {count}", { count: all[1]! }));
  return cryptoCell(venue);
}

// Measure the same headings the table draws, including the reader's zone. Keep
// the original labels on the columns that CSV and rendered reports receive.
export function fitCryptoColumns<C extends DataTableColumn>(
  specs: readonly (C & { optional?: number })[],
  width: number,
  maxNameWidth: number,
): C[] {
  const choices = specs.map(({ optional, ...spec }) => {
    const heading = spec.clockLabel ?? spec.label;
    const displayLabel = cryptoText(heading);
    const column = {
      ...spec,
      ...(displayLabel === heading ? {} : { displayLabel }),
      ...(spec.title ? { title: cryptoText(spec.title) } : {}),
    } as C;
    const drawn = spec.clockLabel ? { ...spec, clockLabel: displayLabel } : { ...spec, label: displayLabel };
    return { column, drawn, optional };
  });
  const priorities = new Set(specs.flatMap((column) => column.optional ?? []).sort((a, b) => b - a));
  let visible = choices;
  const remaining = () => width - getTableWidth(visible.map(({ drawn }) => drawn));
  for (const priority of priorities) {
    if (remaining() >= 0) break;
    visible = visible.filter(({ optional }) => optional !== priority);
  }
  const spare = Math.max(0, remaining());
  const shown = visible.map(({ column }) => column.id === "name"
    ? { ...column, width: Math.min(maxNameWidth, column.width + spare) }
    : column);
  return markHiddenTableColumns(choices.map(({ column }) => column), shown);
}
