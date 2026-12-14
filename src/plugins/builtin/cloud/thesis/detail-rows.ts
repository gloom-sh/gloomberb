import type { CloudThesis, ThesisSignal } from "../../../../api-client";
import { displayWidth, truncateToDisplayWidth } from "../../../../utils/format";
import { daysSince, latestReviewSummary, openSignals } from "./model";

export type DetailSection = "pillars" | "kills" | "catalysts" | "signals" | "review";

/** The sections a person writes into; `n` on one of their rows adds to it. */
export type AddableSection = "pillars" | "kills" | "catalysts";

export type DetailRow =
  | { kind: "heading"; id: string; label: string; section: DetailSection }
  | { kind: "pillar"; id: string; section: DetailSection; item: CloudThesis["document"]["pillars"][number] }
  | { kind: "kill"; id: string; section: DetailSection; item: CloudThesis["document"]["killConditions"][number] }
  | { kind: "catalyst"; id: string; section: DetailSection; item: CloudThesis["document"]["catalysts"][number] }
  | { kind: "signal"; id: string; section: DetailSection; item: ThesisSignal }
  | { kind: "text"; id: string; section: DetailSection; text: string; dim?: boolean }
  | { kind: "empty"; id: string; section: DetailSection; text: string };

const SECTION_LABEL: Record<DetailSection, string> = {
  pillars: "Pillars",
  kills: "Kill conditions",
  catalysts: "Catalysts",
  signals: "Signals",
  review: "Latest review",
};

/** What one new entry of a section is called: "new kill condition". */
export const ADD_NOUN: Record<AddableSection, string> = {
  pillars: "pillar",
  kills: "kill condition",
  catalysts: "catalyst",
};

export function relative(iso: string | null | undefined): string {
  const days = daysSince(iso ?? null);
  if (days === null) return "";
  if (days === 0) return "today";
  return `${days}d ago`;
}

/**
 * Word-wraps text into at most `maxLines` lines of `width` cells. Text that
 * does not fit ends the last line: the terminal cuts it there with an
 * ellipsis, the desktop and the web keep the rest of the text on that line
 * for CSS to end where its box does.
 */
export function wrap(text: string, width: number, maxLines: number, nativePaneChrome?: boolean): string[] {
  const words = text.replace(/\s+/g, " ").trim().split(" ");
  const lines: string[] = [];
  const starts: number[] = [];
  let current = "";
  let start = 0;
  for (const [index, word] of words.entries()) {
    const candidate = current ? `${current} ${word}` : word;
    if (displayWidth(candidate) <= width) {
      current = candidate;
    } else {
      if (current) {
        lines.push(current);
        starts.push(start);
      }
      current = word;
      start = index;
      if (lines.length === maxLines) break;
    }
  }
  if (current && lines.length < maxLines) {
    lines.push(current);
    starts.push(start);
  }
  if (lines.length === maxLines && words.join(" ").length > lines.join(" ").length) {
    lines[maxLines - 1] = nativePaneChrome
      ? words.slice(starts[maxLines - 1]).join(" ")
      : truncateToDisplayWidth(`${lines[maxLines - 1]}…`, width);
  }
  return lines;
}

export function buildDetailRows(thesis: CloudThesis, signals: readonly ThesisSignal[], width: number, nativePaneChrome?: boolean): DetailRow[] {
  const document = thesis.document;
  const rows: DetailRow[] = [];
  const open = openSignals(signals);
  rows.push({ kind: "heading", id: "h:signals", label: `${SECTION_LABEL.signals}${open.length ? ` (${open.length} open)` : ""}`, section: "signals" });
  if (open.length === 0) {
    rows.push({ kind: "empty", id: "e:signals", section: "signals", text: "Nothing to rule on." });
  }
  for (const signal of open) rows.push({ kind: "signal", id: `s:${signal.id}`, section: "signals", item: signal });

  rows.push({ kind: "heading", id: "h:pillars", label: SECTION_LABEL.pillars, section: "pillars" });
  if (document.pillars.length === 0) rows.push({ kind: "empty", id: "e:pillars", section: "pillars", text: "No pillars yet." });
  for (const pillar of document.pillars) rows.push({ kind: "pillar", id: `p:${pillar.id}`, section: "pillars", item: pillar });

  rows.push({ kind: "heading", id: "h:kills", label: SECTION_LABEL.kills, section: "kills" });
  if (document.killConditions.length === 0) rows.push({ kind: "empty", id: "e:kills", section: "kills", text: "No kill conditions. What would make you sell?" });
  for (const condition of document.killConditions) rows.push({ kind: "kill", id: `k:${condition.id}`, section: "kills", item: condition });

  rows.push({ kind: "heading", id: "h:catalysts", label: SECTION_LABEL.catalysts, section: "catalysts" });
  if (document.catalysts.length === 0) rows.push({ kind: "empty", id: "e:catalysts", section: "catalysts", text: "No dated expectations." });
  for (const catalyst of document.catalysts) rows.push({ kind: "catalyst", id: `c:${catalyst.id}`, section: "catalysts", item: catalyst });

  const review = latestReviewSummary(signals);
  if (review) {
    rows.push({ kind: "heading", id: "h:review", label: `${SECTION_LABEL.review} (${relative(review.createdAt)})`, section: "review" });
    for (const [index, line] of wrap(review.reason, width - 3, 6, nativePaneChrome).entries()) {
      rows.push({ kind: "text", id: `r:${index}`, section: "review", text: line, dim: true });
    }
  }
  return rows;
}

function isAddable(section: DetailSection): section is AddableSection {
  return section === "pillars" || section === "kills" || section === "catalysts";
}

/**
 * Items and open signals take the cursor, and so does the placeholder of an
 * empty section a person writes into, so that section can be filled whatever
 * the others hold.
 */
export function isSelectableRow(row: DetailRow): boolean {
  if (row.kind === "empty") return isAddable(row.section);
  return row.kind === "pillar" || row.kind === "kill" || row.kind === "catalyst" || row.kind === "signal";
}

/** The section `n` adds to on this row; null asks which (an open signal). */
export function addSectionFor(row: DetailRow | null | undefined): AddableSection | null {
  return row && isSelectableRow(row) && isAddable(row.section) ? row.section : null;
}

/** The selectable row `delta` rows from the selected one; the selected one at either end. */
export function stepSelection(rows: readonly DetailRow[], selectedId: string | null, delta: 1 | -1): string | null {
  const from = rows.findIndex((row) => row.id === selectedId);
  for (let index = from + delta; index >= 0 && index < rows.length; index += delta) {
    if (isSelectableRow(rows[index]!)) return rows[index]!.id;
  }
  return selectedId;
}

/**
 * Where the cursor sits after the rows change. Until the person moves it, it
 * follows the most urgent row: an open signal, else the first item, else the
 * first empty section. A picked row that is gone (deleted, or the placeholder
 * a new first item replaced) leaves the cursor in its section.
 */
export function settleSelection(
  rows: readonly DetailRow[],
  selectedId: string | null,
  options: { userPicked: boolean; section: DetailSection | null },
): string | null {
  const first = rows.find((row) => isSelectableRow(row) && row.kind !== "empty") ?? rows.find(isSelectableRow);
  if (!options.userPicked) return first?.id ?? selectedId;
  if (selectedId && rows.some((row) => row.id === selectedId && isSelectableRow(row))) return selectedId;
  const inSection = options.section ? rows.find((row) => row.section === options.section && isSelectableRow(row)) : undefined;
  return (inSection ?? first)?.id ?? null;
}
