import type { DataTableColumn, SelectButtonOption } from "../../../../../../components";
import type { Letter, LetterDateBasis, LetterKind } from "../../../../../../api-client/letters";
import { getLanguage, tc } from "../../../../../../i18n";

export const LETTERS_UNREADABLE_ERROR = "The server returned unreadable letters";
export const LETTERS_UNAVAILABLE_ERROR = "Letters are not available right now.";

const KNOWN_LETTER_ERRORS = new Set([LETTERS_UNREADABLE_ERROR, LETTERS_UNAVAILABLE_ERROR]);

/** Letters-only vocabulary, in Simplified Chinese alone: some of these words (Date, Title) are in other dictionaries. */
export function lettersText(text: string): string {
  return getLanguage() === "zh-CN" ? tc("letters", text) : text;
}

/** A label cell in the reader's language; a report or CSV of the pane keeps the English label. */
function lettersCell(label: string): { text: string; value?: string; reportText?: string } {
  const text = lettersText(label);
  return text === label ? { text } : { text, value: label, reportText: label };
}

/** Localize an error this pane raised. Unknown provider messages stay verbatim. */
export function lettersErrorText(message: string): string {
  return getLanguage() === "zh-CN" && KNOWN_LETTER_ERRORS.has(message) ? lettersText(message) : message;
}

export const LETTER_KIND_LABELS: Record<LetterKind, string> = {
  shareholder_letter: "Letter",
  memo: "Memo",
  commentary: "Commentary",
  annual_report: "Annual report",
};

/** What the Kind filter can show. */
export const LETTER_KIND_VIEWS = {
  no_annual_reports: { label: "All but annual reports", kinds: ["shareholder_letter", "memo", "commentary"] },
  shareholder_letter: { label: "Shareholder letters", kinds: ["shareholder_letter"] },
  memo: { label: "Memos", kinds: ["memo"] },
  commentary: { label: "Commentary", kinds: ["commentary"] },
  annual_report: { label: "Annual reports", kinds: ["annual_report"] },
  everything: { label: "Everything", kinds: null },
} as const satisfies Record<string, { label: string; kinds: readonly LetterKind[] | null }>;
export type LetterKindView = keyof typeof LETTER_KIND_VIEWS;
export const DEFAULT_KIND_VIEW: LetterKindView = "no_annual_reports";

const LETTER_KIND_OPTIONS: SelectButtonOption[] = (
  Object.entries(LETTER_KIND_VIEWS) as [LetterKindView, { label: string }][]
).map(([value, view]) => ({ value, label: view.label }));

/** The Kind filter's options for the current language, built at render time. */
export function letterKindOptions(): SelectButtonOption[] {
  return LETTER_KIND_OPTIONS.map((option) => ({ ...option, label: lettersText(option.label) }));
}

/** What each date is. A file's last change is not when the letter came out. */
export const DATE_BASIS_LABELS: Record<LetterDateBasis, string> = {
  published: "Published",
  filed: "Filed",
  file_modified: "File updated",
};

/** Own keys only: `constructor` or `__proto__` name nothing here. */
export const isOwnKey = <T extends object>(record: T, key: unknown): key is keyof T =>
  typeof key === "string" && Object.prototype.hasOwnProperty.call(record, key);

/** The view a saved filter names. */
export function letterKindView(value: unknown): LetterKindView {
  return isOwnKey(LETTER_KIND_VIEWS, value) ? value : DEFAULT_KIND_VIEW;
}

/** Below this width the table has no Date basis column and the footer names the selected row's. */
export const BASIS_COLUMN_MIN_WIDTH = 48;

type LetterColumnId = "date" | "basis" | "entity" | "title" | "kind";
export type LetterColumn = DataTableColumn & { id: LetterColumnId };

/** Narrow panes drop the kind first, then the entity, then the date basis (the footer then names it). */
export function letterColumns(width: number): LetterColumn[] {
  const withDisplayLabel = (column: LetterColumn): LetterColumn => {
    const displayLabel = lettersText(column.label);
    return displayLabel === column.label ? column : { ...column, displayLabel };
  };
  return [
    withDisplayLabel({ id: "date", label: "Date", width: 10, align: "left" }),
    ...(BASIS_COLUMN_MIN_WIDTH <= width ? [withDisplayLabel({ id: "basis" as const, label: "Date basis", width: 12, align: "left" as const })] : []),
    ...(width >= 66 ? [withDisplayLabel({ id: "entity" as const, label: "From", width: 26, align: "left" as const })] : []),
    withDisplayLabel({ id: "title", label: "Title", width: 20, align: "left", flexGrow: 1 }),
    ...(width >= 104 ? [withDisplayLabel({ id: "kind" as const, label: "Kind", width: 13, align: "left" as const })] : []),
  ];
}

export const letterKindCell = (letter: Letter) => lettersCell(LETTER_KIND_LABELS[letter.kind]);
export const letterDateBasisCell = (letter: Letter) => lettersCell(DATE_BASIS_LABELS[letter.date_basis]);
