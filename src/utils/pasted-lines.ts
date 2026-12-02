/**
 * How a one-line field takes a paste of several lines: `true` joins them as
 * words, each line break or tab a space (`AAPL MSFT`); `"list"` keeps each
 * line and each tab-separated cell an entry, joined with ", " (`Apple Inc,
 * Meta Platforms`), so a pasted column or sheet row of names or terminal codes
 * (`VOD LN`, `BARC LN`) stays one entry a line.
 */
export type PastedLines = boolean | "list";

/**
 * The characters a one-line field that reads a pasted list takes, past a
 * terminal field's stock thousand, which cut a column of 300 terminal codes
 * (about 5,000 characters) after its 67th line without a word.
 */
export const PASTED_LIST_MAX_LENGTH = 20_000;

/** A paste as the one line a field that reads a list takes (`PastedLines`). */
export function joinPastedLines(text: string, mode: Exclude<PastedLines, false>): string {
  if (mode === "list") return text.replace(/^[\s,]+|[\s,]+$/g, "").replace(/[ \t]*[\t\r\n][\s]*/g, ", ");
  return text.replace(/^[\r\n]+|[\r\n]+$/g, "").replace(/[ \t]*[\r\n]+[ \t]*/g, " ").replace(/\t+/g, " ");
}
