import { Box, Span, Text, TextAttributes, useUiCapabilities } from "../ui";
import { useState } from "react";
import { InlineTickerBadge } from "./ticker/badge";
import { PaneLinkMarker } from "./ui/pane-link-chip";
import { tokenizeTickerText } from "../tickers/tokenizer";
import type { InlineTickerCatalogEntry } from "../state/hooks/inline-tickers";
import { colors } from "../theme/colors";
import { displayWidth } from "../utils/format";
import { wrapSegmentLines } from "../utils/text-wrap";
import { MARKDOWN_HEADING_RE, markdownListItem, parseInlineMarkdown, type MarkdownSegment } from "../utils/markdown";
import { moveFigures } from "../utils/move-tone";

export interface MarkdownTextProps {
  text: string;
  /** Columns the terminal wraps at, and the width tables are fitted to. */
  lineWidth?: number;
  /** Desktop and web: the space a blank line leaves between paragraphs, in CSS units; one line when unset. */
  paragraphGap?: string;
  /** Desktop and web: the size, weight and space of a heading line, such as a reader's section heading; the text's own when unset. */
  headingStyle?: Readonly<Record<string, string | number>>;
  /**
   * Desktop and web: the box a table sits in. A table is laid out in characters, so prose set in a
   * proportional face gives its tables the monospace one here, with whatever frame it draws them in.
   */
  tableStyle?: Readonly<Record<string, string | number>>;
  catalog?: Record<string, InlineTickerCatalogEntry>;
  textColor?: string;
  openTicker?: (symbol: string) => void;
  /** Reads `[label](href)` as a link: the label drawn underlined, and on the desktop and the web a click hands `href` here. */
  onOpenLink?: (href: string) => void;
  /** With `onOpenLink`, only the links whose href this accepts are read as links (Ask Gloom's citations of its sources). */
  readsLink?: (href: string) => boolean;
  /**
   * Links drawn as the lead square of a pane-link chip rather than as underlined text: Ask Gloom's
   * numbered citations, each the square of the source chip it opens.
   */
  linkChips?: boolean;
  /** With `linkChips`: whether a link opens anything. One that does not is drawn as a square that cannot be pressed. */
  linkOpens?: (href: string) => boolean;
  /** Draws company logo icons inside inline ticker badges on desktop and web. */
  badgeLogos?: boolean;
  /** Sets each figure that says a move (`+1.2%`, `fell 3%`, `0.6% lower`) in the colour of its direction. */
  colorMoves?: boolean;
  /** The colour of bold text, for prose whose bold lead-ins stand out of a softer body; the text's own when unset. */
  strongColor?: string;
  /** Desktop and web: the space over a list item that follows another line, in CSS units; none when unset. */
  listGap?: string;
}

type LinkReading = boolean | ((href: string) => boolean);

/** How a line's inline text is read: which links it holds, and what is coloured in it. */
interface InlineReading {
  links: LinkReading;
  moves?: boolean;
  strong?: string;
}

const PLAIN_READING: InlineReading = { links: false };
const LINKS_READING: InlineReading = { links: true };

/** A segment as drawn here: a heading or a table header has its own colour. */
interface StyledSegment extends MarkdownSegment {
  color?: string;
}

interface ParsedLine {
  segments: StyledSegment[];
  heading?: boolean;
  indent?: number;
}

/**
 * Each figure that says a move (move-tone.ts) in the colour of its direction.
 * A link and code keep their place in the line and are never read as figures.
 */
function toneMoves(segments: StyledSegment[]): StyledSegment[] {
  const line = segments.map((segment) => (segment.link || segment.code ? " ".repeat(segment.text.length) : segment.text)).join("");
  const figures = moveFigures(line);
  if (figures.length === 0) return segments;
  const toned: StyledSegment[] = [];
  let offset = 0;
  for (const segment of segments) {
    const end = offset + segment.text.length;
    let cursor = offset;
    for (const figure of figures) {
      if (figure.end <= cursor || figure.start >= end) continue;
      const from = Math.max(figure.start, cursor);
      const to = Math.min(figure.end, end);
      if (from > cursor) toned.push({ ...segment, text: segment.text.slice(cursor - offset, from - offset) });
      toned.push({ ...segment, text: segment.text.slice(from - offset, to - offset), color: figure.tone === "up" ? colors.marketUp : colors.marketDown });
      cursor = to;
    }
    if (cursor < end) toned.push({ ...segment, text: segment.text.slice(cursor - offset) });
    offset = end;
  }
  return toned;
}

function parseInline(text: string, reading: InlineReading = PLAIN_READING): StyledSegment[] {
  const parsed: StyledSegment[] = parseInlineMarkdown(text, { links: reading.links });
  const strong = reading.strong;
  const segments = strong
    ? parsed.map((segment) => (segment.bold && !segment.link && !segment.code ? { ...segment, color: strong } : segment))
    : parsed;
  return reading.moves ? toneMoves(segments) : segments;
}

function parseLine(line: string, links: InlineReading): ParsedLine {
  const headingMatch = line.match(MARKDOWN_HEADING_RE);
  if (headingMatch) {
    return {
      heading: true,
      segments: [{ text: headingMatch[2]!, bold: true, color: colors.borderFocused }],
    };
  }

  const item = markdownListItem(line);
  if (item) {
    return {
      indent: item.indent,
      segments: [
        { text: `${item.marker} `, bold: true, color: colors.borderFocused },
        ...parseInline(item.text, links),
      ],
    };
  }

  return { segments: parseInline(line, links) };
}

type TableAlign = "left" | "center" | "right";

interface MarkdownTable {
  header: string[];
  /** Null where the delimiter row sets no alignment. */
  align: Array<TableAlign | null>;
  rows: string[][];
}

type MarkdownBlock =
  | { kind: "line"; text: string }
  | { kind: "table"; table: MarkdownTable };

/** One rendered line of a table, already padded to its column widths. */
type TableLine = StyledSegment[];

/** The half blocks a citation chip's square is drawn between in the terminal (`PaneLinkMarker`). */
const CHIP_OPEN = "\u2590";
const CHIP_CLOSE = "\u258c";
const CHIP_ENDS = /[\u2590\u258c]/g;

const TABLE_DELIMITER_RE = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/;
const TABLE_GAP = 2;
/** A long word (a URL, a hyphenated compound) breaks rather than claiming a whole column. */
const TABLE_WORD_MIN = 16;

function splitTableRow(line: string): string[] {
  let body = line.trim();
  if (body.startsWith("|")) body = body.slice(1);
  if (body.endsWith("|") && !body.endsWith("\\|")) body = body.slice(0, -1);
  const cells: string[] = [];
  let current = "";
  for (let index = 0; index < body.length; index += 1) {
    const char = body[index]!;
    if (char === "\\" && body[index + 1] === "|") {
      current += "|";
      index += 1;
    } else if (char === "|") {
      cells.push(current.trim());
      current = "";
    } else {
      current += char;
    }
  }
  cells.push(current.trim());
  return cells;
}

function tableAlign(cell: string): TableAlign | null {
  const left = cell.startsWith(":");
  const right = cell.endsWith(":");
  if (left && right) return "center";
  if (right) return "right";
  return left ? "left" : null;
}

const NUMERIC_CELL_RE = /^[(+\-\u2212]?[$\u20ac\u00a3\u00a5]?\d[\d,.]*\s?(%|[kmbtx]|bn)?\)?$/i;

/** A column of figures reads right-aligned unless the table says otherwise. */
function columnAlign(table: MarkdownTable, column: number): TableAlign {
  const explicit = table.align[column];
  if (explicit) return explicit;
  const values = table.rows
    .map((row) => parseInline(row[column] ?? "").map((segment) => segment.text).join("").trim())
    .filter((value) => value !== "" && value !== "-" && value !== "\u2014");
  return values.length > 0 && values.every((value) => NUMERIC_CELL_RE.test(value)) ? "right" : "left";
}

/**
 * Splits text into plain lines and GFM tables. A table needs a header row and a
 * delimiter row with matching cell counts, so a streamed answer shows its
 * header as text until the delimiter arrives.
 */
function parseMarkdownBlocks(text: string): MarkdownBlock[] {
  const lines = text.split("\n");
  const blocks: MarkdownBlock[] = [];
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    const delimiter = lines[index + 1];
    if (line.includes("|") && delimiter?.includes("|") && TABLE_DELIMITER_RE.test(delimiter)) {
      const header = splitTableRow(line);
      const align = splitTableRow(delimiter).map(tableAlign);
      if (header.length === align.length) {
        const rows: string[][] = [];
        let next = index + 2;
        while (next < lines.length && lines[next]!.trim() !== "" && lines[next]!.includes("|")) {
          const cells = splitTableRow(lines[next]!).slice(0, header.length);
          while (cells.length < header.length) cells.push("");
          rows.push(cells);
          next += 1;
        }
        blocks.push({ kind: "table", table: { header, align, rows } });
        index = next - 1;
        continue;
      }
    }
    blocks.push({ kind: "line", text: line });
  }
  return blocks;
}

/**
 * The links a text reads as, in reading order, for a reader's pane menu: the
 * terminal cannot press part of a line.
 */
export function markdownLinks(text: string): Array<{ label: string; href: string }> {
  const links: Array<{ label: string; href: string }> = [];
  // A label with bold in it is several segments of one link.
  const read = (segments: StyledSegment[]) => {
    let previous: string | undefined;
    for (const { text: part, link } of segments) {
      if (link && link === previous) links[links.length - 1]!.label += part;
      else if (link) links.push({ label: part, href: link });
      previous = link;
    }
  };
  for (const block of parseMarkdownBlocks(text)) {
    if (block.kind === "line") read(parseLine(block.text, LINKS_READING).segments);
    else for (const cell of [block.table.header, ...block.table.rows].flat()) read(parseInline(cell, LINKS_READING));
  }
  return links;
}

function segmentsWidth(segments: StyledSegment[]): number {
  return segments.reduce((total, segment) => total + displayWidth(segment.text), 0);
}

/** Words keep their styling, and a word can span styles (`**QQQ**'s`). */
function cellWords(segments: StyledSegment[]): StyledSegment[][] {
  const words: StyledSegment[][] = [];
  let current: StyledSegment[] = [];
  for (const segment of segments) {
    for (const part of segment.text.split(/(\s+)/)) {
      if (!part) continue;
      if (/^\s+$/.test(part)) {
        if (current.length > 0) words.push(current);
        current = [];
      } else {
        current.push({ ...segment, text: part });
      }
    }
  }
  if (current.length > 0) words.push(current);
  return words;
}

interface StyledChar {
  char: string;
  source: StyledSegment;
}

function joinStyledChars(chars: StyledChar[]): StyledSegment[] {
  const segments: StyledSegment[] = [];
  let source: StyledSegment | null = null;
  for (const { char, source: next } of chars) {
    if (next === source) {
      segments[segments.length - 1]!.text += char;
    } else {
      segments.push({ ...next, text: char });
      source = next;
    }
  }
  return segments;
}

/** Breaks after a hyphen or slash when one fits, so "Nasdaq-100-oriented" splits at a dash. */
function breakWord(word: StyledSegment[], width: number): StyledSegment[][] {
  if (segmentsWidth(word) <= width) return [word];
  const chars = word.flatMap((source) => Array.from(source.text).map((char) => ({ char, source })));
  const pieces: StyledSegment[][] = [];
  let start = 0;
  while (start < chars.length) {
    let end = start;
    let used = 0;
    let softEnd = -1;
    while (end < chars.length) {
      const charWidth = displayWidth(chars[end]!.char);
      if (used > 0 && used + charWidth > width) break;
      used += charWidth;
      end += 1;
      if (chars[end - 1]!.char === "-" || chars[end - 1]!.char === "/") softEnd = end;
    }
    if (end < chars.length && softEnd > start) end = softEnd;
    pieces.push(joinStyledChars(chars.slice(start, end)));
    start = end;
  }
  return pieces;
}

function wrapCell(segments: StyledSegment[], width: number): TableLine[] {
  const lines: TableLine[] = [];
  let line: TableLine = [];
  let used = 0;
  for (const word of cellWords(segments)) {
    for (const piece of breakWord(word, width)) {
      const pieceWidth = segmentsWidth(piece);
      if (used > 0 && used + 1 + pieceWidth > width) {
        lines.push(line);
        line = [];
        used = 0;
      }
      if (used > 0) {
        line.push({ text: " " });
        used += 1;
      }
      line.push(...piece);
      used += pieceWidth;
    }
  }
  lines.push(line);
  return lines;
}

function padLine(line: TableLine, width: number, align: TableAlign): TableLine {
  const space = Math.max(0, width - segmentsWidth(line));
  const before = align === "right" ? space : align === "center" ? Math.floor(space / 2) : 0;
  const after = space - before;
  return [
    ...(before > 0 ? [{ text: " ".repeat(before) }] : []),
    ...line,
    ...(after > 0 ? [{ text: " ".repeat(after) }] : []),
  ];
}

/** Natural widths when they fit. */
function tableColumnWidths(cells: StyledSegment[][][], lineWidth: number | undefined): number[] | null {
  const count = cells[0]?.length ?? 0;
  const natural = new Array<number>(count).fill(0);
  const minimum = new Array<number>(count).fill(1);
  for (const row of cells) {
    row.forEach((cell, column) => {
      natural[column] = Math.max(natural[column]!, segmentsWidth(cell));
      for (const word of cellWords(cell)) {
        minimum[column] = Math.max(minimum[column]!, Math.min(TABLE_WORD_MIN, segmentsWidth(word)));
      }
    });
  }
  if (lineWidth == null) return natural;
  const room = lineWidth - TABLE_GAP * (count - 1);
  const sum = (widths: number[]) => widths.reduce((total, width) => total + width, 0);
  if (sum(natural) <= room) return natural;
  if (sum(minimum) > room) return null;

  const capped = (cap: number) => natural.map((width, column) => Math.max(minimum[column]!, Math.min(width, cap)));
  let cap = Math.max(...natural);
  while (cap > 0 && sum(capped(cap)) > room) cap -= 1;
  const widths = capped(cap);
  let spare = room - sum(widths);
  for (let column = 0; spare > 0 && column < count; column += 1) {
    const give = Math.min(spare, natural[column]! - widths[column]!);
    widths[column]! += give;
    spare -= give;
  }
  return widths;
}

function layoutTableRows(
  rows: StyledSegment[][][],
  widths: number[],
  align: TableAlign[],
  indent = 0,
): TableLine[] {
  const lines: TableLine[] = [];
  for (const row of rows) {
    const wrapped = row.map((cell, column) => wrapCell(cell, widths[column]!));
    const height = Math.max(...wrapped.map((cellLines) => cellLines.length));
    for (let lineIndex = 0; lineIndex < height; lineIndex += 1) {
      const line: TableLine = indent > 0 ? [{ text: " ".repeat(indent) }] : [];
      wrapped.forEach((cellLines, column) => {
        if (column > 0) line.push({ text: " ".repeat(TABLE_GAP) });
        line.push(...padLine(cellLines[lineIndex] ?? [], widths[column]!, align[column] ?? "left"));
      });
      lines.push(line);
    }
  }
  return lines;
}

function headerCell(text: string, links: LinkReading): StyledSegment[] {
  return parseInline(text, { links }).map((segment) => ({ ...segment, bold: true, color: colors.textDim }));
}

/** Lays a table out as padded lines that fit `lineWidth`. */
function layoutMarkdownTable(table: MarkdownTable, lineWidth?: number, reading: InlineReading = PLAIN_READING): TableLine[] {
  const header = table.header.map((cell) => headerCell(cell, reading.links));
  const body = table.rows.map((row) => row.map((cell) => parseInline(cell, reading)));
  const align = table.header.map((_, column) => columnAlign(table, column));
  const widths = tableColumnWidths([header, ...body], lineWidth);
  if (widths) return layoutTableRows([header, ...body], widths, align);

  const width = Math.max(1, lineWidth ?? 1);
  const fieldIndent = 2;
  const labels = header.slice(1);
  const labelWidth = Math.max(1, Math.min(
    Math.max(...labels.map(segmentsWidth)),
    Math.floor((width - fieldIndent) / 3),
  ));
  const valueWidth = Math.max(1, width - fieldIndent - labelWidth - TABLE_GAP);
  const lines: TableLine[] = [];
  for (const row of body) {
    const title = row[0]!.map((segment) => ({ ...segment, bold: true }));
    if (title.length > 0) lines.push(...wrapCell(title, width));
    const fields = labels.map((label, index) => [label, row[index + 1]!]);
    lines.push(...layoutTableRows(fields, [labelWidth, valueWidth], ["left", "left"], fieldIndent));
  }
  return lines;
}

function wrappedTextStyle() {
  return {
    minWidth: 0,
    whiteSpace: "pre-wrap",
    overflowWrap: "anywhere",
  } as const;
}

/**
 * A wrapped line on the desktop and the web: a list item's later lines hang under its text rather than
 * its marker, measured in characters of its own type.
 */
function nativeLineStyle(parsed: ParsedLine, gapAbove?: string) {
  const hang = nativeHang(parsed);
  return {
    ...wrappedTextStyle(),
    display: "block",
    ...(hang > 0 ? { paddingLeft: `${hang}ch`, textIndent: `-${hang}ch` } : {}),
    ...(gapAbove ? { marginTop: gapAbove } : {}),
  } as const;
}

/** The characters a list item's later lines hang by: its indent and its marker. None for any other line. */
function nativeHang(parsed: ParsedLine): number {
  const marker = parsed.segments[0]?.text ?? "";
  return parsed.heading || !/^([-*\u2022]|\d+\.) $/.test(marker) ? 0 : (parsed.indent ?? 0) + marker.length;
}

/**
 * Desktop and web: the box a list item's marker sits in, as wide as the hang
 * in characters. A proportional face draws `\u2022 ` narrower than two of its
 * characters, so without the box the first line would start left of the lines
 * that hang under it.
 */
function markerBoxStyle(indent: number, marker: string) {
  return {
    display: "inline-block",
    width: `${marker.length}ch`,
    marginLeft: indent > 0 ? `${indent}ch` : undefined,
    textIndent: 0,
    whiteSpace: "pre",
  } as const;
}

function wrappedInlineTextStyle() {
  return {
    ...wrappedTextStyle(),
    display: "inline",
  } as const;
}

/** Desktop and web: the width of the box the text sits in, beside a list marker too. */
const NATIVE_FILL = { width: "100%", flexShrink: 1, minWidth: 0 } as const;

/** Desktop and web: a ticker's badge inside a line of text, a hairline short of the line so two lines of them stay apart. */
const INLINE_BADGE_STYLE = {
  display: "inline-flex",
  verticalAlign: "middle",
  height: "calc(var(--cell-h) - 2px)",
  textIndent: 0,
  whiteSpace: "pre",
} as const;

function SegmentSpan({ segment, wrap = false, onOpenLink, linkChips = false, linkOpens }: {
  segment: StyledSegment;
  wrap?: boolean;
  onOpenLink?: (href: string) => void;
  linkChips?: boolean;
  linkOpens?: (href: string) => boolean;
}) {
  const { nativePaneChrome } = useUiCapabilities();
  const chipHref = linkChips && onOpenLink ? segment.link : undefined;
  if (chipHref) {
    const opens = linkOpens ? linkOpens(chipHref) : true;
    return <PaneLinkMarker label={segment.text} native={nativePaneChrome === true} onOpen={opens ? () => onOpenLink!(chipHref) : undefined} />;
  }
  const wrapProps = wrap
    ? {
        wrapText: true,
        wrapMode: "word",
        style: wrappedInlineTextStyle(),
      }
    : {};

  if (segment.code) {
    return <Span fg={colors.textDim} {...wrapProps}>{segment.text}</Span>;
  }
  const attrs =
    (segment.bold ? TextAttributes.BOLD : 0) |
    (segment.italic ? TextAttributes.ITALIC : 0) |
    // Struck text reads dim here.
    (segment.strike ? TextAttributes.DIM : 0) |
    (segment.link ? TextAttributes.UNDERLINE : 0);
  const href = segment.link;
  // The terminal cannot press part of a line; there the pane menu lists links.
  const linkProps = href && onOpenLink && nativePaneChrome && (linkOpens ? linkOpens(href) : true)
    ? {
        role: "link",
        style: { ...(wrap ? wrappedInlineTextStyle() : {}), cursor: "pointer" },
        onMouseDown: (event: { button?: number; preventDefault?: () => void; stopPropagation?: () => void }) => {
          if (event.button !== undefined && event.button !== 0) return;
          event.preventDefault?.();
          event.stopPropagation?.();
          onOpenLink(href);
        },
      }
    : {};
  return (
    <Span
      fg={segment.color ?? (href ? colors.textBright : undefined)}
      attributes={attrs || undefined}
      {...wrapProps}
      {...linkProps}
    >
      {segment.text}
    </Span>
  );
}

/**
 * Desktop and web: a heading in the readers' bright heading colour and a
 * bullet as the readers' dim dot (src/components/reader/reader-text.tsx), so
 * markdown reads as every other reader does. The terminal keeps its accent.
 */
function readerLine(parsed: ParsedLine): ParsedLine {
  if (parsed.heading) return { ...parsed, segments: parsed.segments.map((segment) => ({ ...segment, color: colors.textBright })) };
  const [marker, ...rest] = parsed.segments;
  if (parsed.indent === undefined || !marker || !/^[-*] $/.test(marker.text)) return parsed;
  return { ...parsed, segments: [{ text: "\u2022 ", color: colors.textDim }, ...rest] };
}

function MarkdownLine({
  parsed: sourceLine,
  lineWidth,
  catalog,
  textColor,
  openTicker,
  hoveredSymbol,
  onHover,
  onOpenLink,
  linkChips,
  linkOpens,
  badgeLogos,
  gapAbove,
}: {
  parsed: ParsedLine;
  lineWidth?: number;
  catalog: Record<string, InlineTickerCatalogEntry>;
  textColor: string;
  openTicker: (symbol: string) => void;
  hoveredSymbol: string | null;
  onHover: (symbol: string | null) => void;
  onOpenLink?: (href: string) => void;
  linkChips?: boolean;
  linkOpens?: (href: string) => boolean;
  badgeLogos?: boolean;
  /** Desktop and web: the space over the line. */
  gapAbove?: string;
}) {
  const { nativePaneChrome } = useUiCapabilities();
  const parsed = nativePaneChrome ? readerLine(sourceLine) : sourceLine;
  const indent = parsed.indent ?? 0;
  const indentStr = indent > 0 ? " ".repeat(indent) : "";
  // The desktop and the web always wrap, in CSS, across the box the text sits in.
  const shouldWrap = lineWidth != null || nativePaneChrome === true;
  const textWrapProps = shouldWrap
    ? {
        width: nativePaneChrome ? "100%" : lineWidth,
        wrapText: true,
        wrapMode: "word",
        style: nativePaneChrome ? nativeLineStyle(parsed, gapAbove) : wrappedTextStyle(),
        // The reading block's role (reader-text.tsx), which the pane chrome checks hold every reader to.
        ...(nativePaneChrome ? { "data-gloom-role": parsed.heading ? "reader-heading" : parsed.segments[0]?.text === "\u2022 " ? "reader-bullet" : parsed.indent === undefined ? "reader-paragraph" : undefined } : {}),
      }
    : {};

  // Check if any segment contains ticker symbols
  const fullText = parsed.segments.map((s) => s.text).join("");
  const tickerTokens = tokenizeTickerText(fullText);
  const hasTickers = tickerTokens.some((t) => t.kind === "ticker" && catalog[t.symbol]?.status !== "missing");

  if (!hasTickers && !nativePaneChrome && lineWidth != null) {
    // The terminal's own word wrap breaks after punctuation (`(0.` / `20.0)`), so
    // the line is laid out here at its spaces, as the reader kit lays out prose;
    // a list item's later lines hang under its text, as on the desktop.
    const marker = parsed.segments[0];
    const hang = parsed.heading || !marker || !/^([-*\u2022]|\d+\.) $/.test(marker.text) ? 0 : indent + displayWidth(marker.text);
    // A chip is measured as drawn (`[ 3 ]` is `▐3▌`), so a line holding one never runs over.
    const chips = linkChips && onOpenLink;
    const asDrawn = (segments: readonly StyledSegment[]) => chips
      ? segments.map((segment) => segment.link ? { ...segment, text: `${CHIP_OPEN}${segment.text.trim()}${CHIP_CLOSE}` } : segment)
      : segments;
    const lines = (hang > 0
      ? wrapSegmentLines(asDrawn(parsed.segments.slice(1)), Math.max(1, lineWidth - hang))
      : wrapSegmentLines([{ text: indentStr }, ...asDrawn(parsed.segments)], lineWidth)
    ).map((line) => chips ? line.map((segment) => segment.link ? { ...segment, text: segment.text.replace(CHIP_ENDS, "") } : segment) : line);
    return (
      <Box flexDirection="column" width={lineWidth}>
        {lines.map((line, lineIndex) => (
          <Text key={lineIndex} fg={textColor}>
            {hang > 0 ? (lineIndex === 0 ? indentStr : " ".repeat(hang)) : ""}
            {hang > 0 && lineIndex === 0 ? <SegmentSpan segment={marker!} onOpenLink={onOpenLink} linkChips={linkChips} /> : null}
            {line.map((segment, index) => (
              <SegmentSpan key={index} segment={segment} onOpenLink={onOpenLink} linkChips={linkChips} linkOpens={linkOpens} />
            ))}
          </Text>
        ))}
      </Box>
    );
  }

  if (!hasTickers || nativePaneChrome) {
    // One wrapped line of styled text. On the desktop and the web a ticker's
    // badge is set in it as a word is, so a sentence never breaks around one.
    const boxed = nativePaneChrome && nativeHang(parsed) > 0 ? parsed.segments[0]! : null;
    return (
      <Text fg={textColor} {...textWrapProps}>
        {boxed ? (
          <Span style={markerBoxStyle(indent, boxed.text)}><SegmentSpan segment={boxed} /></Span>
        ) : indentStr}
        {(boxed ? parsed.segments.slice(1) : parsed.segments).map((segment, i) => {
          if (!hasTickers) {
            return <SegmentSpan key={i} segment={segment} wrap={shouldWrap} onOpenLink={onOpenLink} linkChips={linkChips} linkOpens={linkOpens} />;
          }
          return tokenizeTickerText(segment.text).map((token, tokIdx) => {
            const entry = token.kind === "ticker" ? catalog[token.symbol] : undefined;
            if (token.kind === "text" || !entry || entry.status === "missing") {
              return token.value ? (
                <SegmentSpan key={`${i}:${tokIdx}`} segment={{ ...segment, text: token.value }} wrap onOpenLink={onOpenLink} linkChips={linkChips} linkOpens={linkOpens} />
              ) : null;
            }
            return (
              <Span key={`badge:${i}:${tokIdx}:${token.symbol}`} style={INLINE_BADGE_STYLE}>
                <InlineTickerBadge
                  symbol={token.symbol}
                  entry={entry}
                  showLogo={badgeLogos}
                  // The line's own spaces stand around the badge.
                  trailingGap={false}
                  hovered={hoveredSymbol === token.symbol}
                  onHoverStart={() => onHover(token.symbol)}
                  onHoverEnd={() => onHover(null)}
                  onOpen={openTicker}
                />
              </Span>
            );
          });
        })}
      </Text>
    );
  }

  // The terminal with tickers: a row of pieces, so a badge can sit among them.
  return (
    <Box flexDirection="row" flexWrap="wrap" {...(lineWidth != null ? { width: lineWidth } : {})}>
      {indentStr ? <Text fg={textColor}>{indentStr}</Text> : null}
      {parsed.segments.map((segment, segIdx) => {
        const tokens = tokenizeTickerText(segment.text);
        return tokens.map((token, tokIdx) => {
          if (token.kind === "text") {
            if (!token.value) return null;
            return (
              <Text
                key={`${segIdx}:${tokIdx}`}
                fg={textColor}
                {...(shouldWrap
                  ? { wrapText: true, wrapMode: "word", style: wrappedTextStyle() }
                  : {})}
              >
                <SegmentSpan segment={{ ...segment, text: token.value }} wrap={shouldWrap} onOpenLink={onOpenLink} linkChips={linkChips} linkOpens={linkOpens} />
              </Text>
            );
          }
          const entry = catalog[token.symbol];
          if (!entry || entry.status === "missing") {
            return (
              <Text
                key={`${segIdx}:${tokIdx}`}
                fg={textColor}
                {...(shouldWrap
                  ? { wrapText: true, wrapMode: "word", style: wrappedTextStyle() }
                  : {})}
              >
                <SegmentSpan segment={{ ...segment, text: token.value }} wrap={shouldWrap} onOpenLink={onOpenLink} linkChips={linkChips} linkOpens={linkOpens} />
              </Text>
            );
          }
          return (
            <InlineTickerBadge
              key={`badge:${segIdx}:${tokIdx}:${token.symbol}`}
              symbol={token.symbol}
              entry={entry}
              showLogo={badgeLogos}
              hovered={hoveredSymbol === token.symbol}
              onHoverStart={() => onHover(token.symbol)}
              onHoverEnd={() => onHover(null)}
              onOpen={openTicker}
            />
          );
        });
      })}
    </Box>
  );
}

export function MarkdownText({
  text,
  lineWidth,
  catalog = {},
  textColor = colors.text,
  openTicker = () => {},
  onOpenLink,
  readsLink,
  linkChips,
  linkOpens,
  badgeLogos,
  colorMoves,
  strongColor,
  listGap,
  paragraphGap,
  headingStyle,
  tableStyle,
}: MarkdownTextProps) {
  const { nativePaneChrome } = useUiCapabilities();
  const links: InlineReading = {
    links: onOpenLink === undefined ? false : readsLink ?? true,
    moves: colorMoves,
    strong: strongColor,
  };
  const [hoveredSymbol, setHoveredSymbol] = useState<string | null>(null);
  const blocks = parseMarkdownBlocks(text);

  return (
    // Rendered prose: the desktop and web let a person select and copy it.
    <Box flexDirection="column" data-gloom-selectable="true" {...(nativePaneChrome ? NATIVE_FILL : lineWidth != null ? { width: lineWidth } : {})}>
      {blocks.map((block, index) => {
        if (block.kind === "table") {
          return (
            <Box key={index} flexDirection="column" data-gloom-role="markdown-table" style={nativePaneChrome ? tableStyle : undefined}>
              {layoutMarkdownTable(block.table, lineWidth, links).map((line, lineIndex) => (
                <Text key={lineIndex} fg={textColor}>
                  {line.map((segment, segmentIndex) => (
                    <SegmentSpan key={segmentIndex} segment={segment} onOpenLink={onOpenLink} linkChips={linkChips} linkOpens={linkOpens} />
                  ))}
                </Text>
              ))}
            </Box>
          );
        }
        const line = block.text;
        if (line.trim() === "") {
          // Under a heading set in its own style, the heading's margin is the space: it sits with what it names.
          const previous = blocks[index - 1];
          if (nativePaneChrome && headingStyle && previous?.kind === "line" && MARKDOWN_HEADING_RE.test(previous.text)) return null;
          return nativePaneChrome && paragraphGap
            ? <Box key={index} flexShrink={0} style={{ height: paragraphGap }} />
            : <Text key={index}>{" "}</Text>;
        }
        const parsed = parseLine(line, links);
        // A list item sits a little apart from the line it follows; a blank line already sets them apart.
        const above = blocks[index - 1];
        const follows = above?.kind === "line" && above.text.trim() !== "";
        const markdownLine = (
          <MarkdownLine
            key={index}
            parsed={parsed}
            gapAbove={listGap && follows && parsed.indent !== undefined ? listGap : undefined}
            linkOpens={linkOpens}
            lineWidth={lineWidth}
            catalog={catalog}
            textColor={textColor}
            openTicker={openTicker}
            hoveredSymbol={hoveredSymbol}
            onHover={setHoveredSymbol}
            onOpenLink={onOpenLink}
            linkChips={linkChips}
            badgeLogos={badgeLogos}
          />
        );
        // A line's height comes from --cell-h, in em of its own size.
        return nativePaneChrome && headingStyle && parsed.heading
          ? <Box key={index} flexDirection="column" width="100%" style={{ ...headingStyle, "--cell-h": `${headingStyle.lineHeight ?? 1.35}em` }}>{markdownLine}</Box>
          : markdownLine;
      })}
    </Box>
  );
}
