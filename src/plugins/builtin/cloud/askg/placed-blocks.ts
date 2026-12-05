import type { ASKGTurnArtifacts } from "./model";
import type {
  ASKGArtifactChart,
  ASKGArtifactExcerpt,
  ASKGArtifactKpi,
  ASKGArtifactTable,
} from "./protocol";

/**
 * An answer that places its own blocks.
 *
 * With the `placement` capability the answer's text names the charts, tables,
 * figures and quotes to draw, each in a tag where it belongs:
 *
 *   Revenue grew 94% on the year [3].
 *   [[chart:chart_1]]
 *
 * The answer is read here as a run of segments, text and blocks in the order
 * written, so every renderer draws one thing after another and none parses
 * tags. A ref that names nothing is dropped without a trace: the text around
 * it still reads, and a block is never drawn twice.
 *
 * With the `panes` capability a tag can also name a pane of the app, in the
 * words that open it (answer-panes.ts): `[[pane:GP NVDA --range 1Y]]`.
 */
export type ASKGAnswerSegment =
  | { kind: "text"; text: string }
  /** Headline figures side by side, as one strip. */
  | { kind: "kpis"; kpis: ASKGArtifactKpi[] }
  /** One chart, or several the answer set on one line to be read together. */
  | { kind: "charts"; charts: ASKGArtifactChart[] }
  | { kind: "table"; table: ASKGArtifactTable }
  | { kind: "excerpts"; excerpts: ASKGArtifactExcerpt[] }
  /** A pane of the app, by the words that open it; whoever draws it checks them. */
  | { kind: "pane"; words: string };

type BlockKind = "kpi" | "chart" | "table" | "excerpt";

/** A block tag, `[[chart:chart_1,chart_2]]`, or a pane tag, `[[pane:GP NVDA --range 1Y]]`. */
const BLOCK_TAG_SOURCE = String.raw`\[\[(?:(kpi|chart|table|excerpt):([a-zA-Z0-9_,\s-]{1,200})|pane:([^\[\]\n]{1,120}))\]\]`;
/** The start of a tag the stream has not finished: `[[`, `[[cha`, `[[chart:chart_1,ch`, `[[chart:chart_1]`, `[[pane:GP NV`. */
const OPEN_TAG_AT_END = /\[(?:\[(?:[a-z]{0,7}(?::[^\[\]\n]{0,200}\]?)?)?)?$/;

/** Whether an answer places any block. */
export function hasBlockTags(answer: string): boolean {
  return new RegExp(BLOCK_TAG_SOURCE, "i").test(answer);
}

/** An answer without its tags, for a view that draws no placed blocks and for the clipboard. */
export function withoutBlockTags(answer: string): string {
  // A tag goes with the space before it, so a sentence it sat in keeps single spaces.
  const tag = new RegExp(String.raw`[ \t]*${BLOCK_TAG_SOURCE}`, "gi");
  return answer
    .split("\n")
    .flatMap((line) => {
      const rest = line.replace(tag, "");
      if (rest === line) return [line];
      // A line that held nothing but tags goes with them.
      return rest.trim() ? [rest.trimStart()] : [];
    })
    .join("\n");
}

function refs(list: string): string[] {
  return list.split(",").map((ref) => ref.trim().toLowerCase()).filter(Boolean);
}

/**
 * The answer as text and blocks in the order written.
 *
 * `streaming` holds back a tag the stream has only begun, so its brackets
 * never flash as text before the block they become.
 */
export function answerSegments(
  answer: string,
  artifacts: ASKGTurnArtifacts | undefined,
  streaming = false,
): ASKGAnswerSegment[] {
  const source = streaming ? answer.replace(OPEN_TAG_AT_END, "") : answer;
  const byId = {
    kpi: new Map((artifacts?.kpis ?? []).map((entry) => [entry.id.toLowerCase(), entry])),
    chart: new Map((artifacts?.charts ?? []).map((entry) => [entry.id.toLowerCase(), entry])),
    table: new Map((artifacts?.tables ?? []).map((entry) => [entry.id.toLowerCase(), entry])),
    excerpt: new Map((artifacts?.excerpts ?? []).map((entry) => [entry.id.toLowerCase(), entry])),
  };
  const drawn = new Set<string>();
  const take = <T>(found: Map<string, T>, kind: BlockKind, list: string): T[] => refs(list).flatMap((ref) => {
    const entry = found.get(ref);
    const key = `${kind}:${ref}`;
    if (!entry || drawn.has(key)) return [];
    drawn.add(key);
    return [entry];
  });

  const segments: ASKGAnswerSegment[] = [];
  let text = "";
  const flushText = () => {
    // Blank lines around a block belong to neither side of it.
    const trimmed = text.replace(/^(?:[ \t]*\r?\n)+/, "").trimEnd();
    text = "";
    if (trimmed.trim()) segments.push({ kind: "text", text: trimmed });
  };

  const tag = new RegExp(BLOCK_TAG_SOURCE, "gi");
  let cursor = 0;
  for (const match of source.matchAll(tag)) {
    text += source.slice(cursor, match.index);
    cursor = match.index + match[0].length;
    const kind = (match[1] ?? "").toLowerCase() as BlockKind;
    const list = match[2] ?? "";
    const words = match[3]?.replace(/\s+/g, " ").trim();
    const blocks: ASKGAnswerSegment[] = [];
    if (words !== undefined) {
      const key = `pane:${words.toLowerCase()}`;
      if (words && !drawn.has(key)) {
        drawn.add(key);
        blocks.push({ kind: "pane", words });
      }
    } else if (kind === "kpi") {
      const kpis = take(byId.kpi, kind, list);
      if (kpis.length > 0) blocks.push({ kind: "kpis", kpis });
    } else if (kind === "chart") {
      const charts = take(byId.chart, kind, list);
      if (charts.length > 0) blocks.push({ kind: "charts", charts });
    } else if (kind === "table") {
      for (const table of take(byId.table, kind, list)) blocks.push({ kind: "table", table });
    } else {
      const excerpts = take(byId.excerpt, kind, list);
      if (excerpts.length > 0) blocks.push({ kind: "excerpts", excerpts });
    }
    if (blocks.length === 0) {
      // A tag that draws nothing leaves the sentence it sat in whole.
      if (/^[ \t]/.test(source.slice(cursor))) text = text.replace(/[ \t]+$/, "");
      continue;
    }
    flushText();
    segments.push(...blocks);
  }
  text += source.slice(cursor);
  flushText();
  return segments;
}
