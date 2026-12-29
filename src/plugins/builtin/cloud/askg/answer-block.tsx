import type { ReactNode } from "react";
import { PaneHeader } from "../../../../components/layout/pane/header";
import { CARD_ACCENT_RULE } from "../../../../components/ui/card";
import { useThemeColors } from "../../../../theme/theme-context";
import { Box, Text, TextAttributes } from "../../../../ui";
import type { ASKGArtifactKpi } from "./protocol";

/**
 * How an answer's blocks are drawn on the desktop and the web. A pane the
 * answer holds (answer-pane.tsx) is the app's own pane in a frame; a chart or
 * a table Gloom worked out itself sits in the same frame under the same
 * header, so the two read as one kind of thing. The terminal keeps its own
 * drawing of each.
 */

/** The frame: one hairline with square corners, as a pane has in a layout, around a pane or a block alike. */
export const ANSWER_BLOCK_FRAME_STYLE = {
  border: "1px solid var(--gloom-hairline)",
  overflow: "hidden",
  boxSizing: "border-box",
} as const;

/** Cells the frame and the body's inset take from the width a block is given. */
export const ANSWER_BLOCK_INSET_CELLS = 3;

const BODY_STYLE = { padding: "var(--gloom-space-sm) var(--gloom-inset)", boxSizing: "border-box" } as const;
const FACE_STYLE = { fontFamily: "var(--gloom-font-mono)" } as const;

/** A block Gloom worked out, under a pane's header: what it is called, and what it is counted in at the right. */
export function AnswerBlock({
  title,
  meta,
  role,
  width,
  children,
}: {
  title: string;
  /** A word or two at the header's right end: a unit, a count of rows. */
  meta?: string | null;
  role: string;
  /** The cells the block was given, frame included. */
  width: number;
  children: ReactNode;
}) {
  const colors = useThemeColors();
  return (
    <Box flexDirection="column" paddingTop={1} flexShrink={0} data-gloom-role={role}>
      <Box flexDirection="column" flexShrink={0} data-gloom-role="askg-block" style={ANSWER_BLOCK_FRAME_STYLE}>
        <PaneHeader
          title={title}
          width={width}
          focused={false}
          trailing={meta ? <Text fg={colors.textMuted} selectable={false}>{meta}</Text> : undefined}
        />
        <Box flexDirection="column" style={BODY_STYLE}>{children}</Box>
      </Box>
    </Box>
  );
}

/** The box a table typed into an answer sits in: the frame, and the app's face, since it is laid out in characters. */
export const ANSWER_TABLE_STYLE = {
  ...FACE_STYLE,
  border: "1px solid var(--gloom-hairline)",
  boxSizing: "border-box",
  padding: "var(--gloom-space-sm) var(--gloom-inset)",
  fontSize: "var(--gloom-type-ui)",
  "--cell-h": "1.5em",
  overflow: "hidden",
} as const;

const TILE_MIN_CELLS = 20;
// One hairline around the tiles and between them: the strip draws its left and top, each tile its right and bottom.
const TILES_STYLE = {
  display: "grid",
  borderLeft: "1px solid var(--gloom-hairline)",
  borderTop: "1px solid var(--gloom-hairline)",
  boxSizing: "border-box",
} as const;
const TILE_STYLE = {
  ...FACE_STYLE,
  borderRight: "1px solid var(--gloom-hairline)",
  borderBottom: "1px solid var(--gloom-hairline)",
  padding: "var(--gloom-space-md)",
  gap: "var(--gloom-space-sm)",
  minWidth: 0,
  boxSizing: "border-box",
} as const;
const TILE_LABEL_STYLE = { display: "block", fontSize: "var(--gloom-type-caption)", letterSpacing: "0.08em", textTransform: "uppercase", lineHeight: 1.4 } as const;
const TILE_VALUE_STYLE = { display: "block", fontSize: "var(--gloom-type-heading)", lineHeight: 1.2 } as const;
const TILE_DELTA_STYLE = { display: "block", lineHeight: 1.2 } as const;

/** The headline figures as a row of tiles: what the figure is, the figure, and how it moved in the colour of the move. */
export function AnswerKpiTiles({ kpis, width, flush }: { kpis: readonly ASKGArtifactKpi[]; width: number; /** Whatever holds it sets the space above. */ flush?: boolean }) {
  const colors = useThemeColors();
  const shown = kpis.slice(0, 6);
  if (shown.length === 0) return null;
  const fits = Math.max(1, Math.floor(width / TILE_MIN_CELLS));
  // Six read as two rows of three; any other count takes one row where it fits.
  const columns = Math.min(shown.length === 6 || shown.length === 5 ? 3 : shown.length, fits);
  const spare = (columns - (shown.length % columns)) % columns;
  return (
    <Box paddingTop={flush ? 0 : 1} flexShrink={0} flexDirection="column" data-gloom-role="askg-placed-kpis">
      <Box style={{ ...TILES_STYLE, gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))` }}>
        {shown.map((kpi) => (
          <Box key={kpi.id} flexDirection="column" data-gloom-role="askg-kpi" style={TILE_STYLE}>
            <Text fg={colors.textMuted} wrapText style={TILE_LABEL_STYLE}>{kpi.label}</Text>
            <Text fg={colors.textBright} attributes={TextAttributes.BOLD} wrapText style={TILE_VALUE_STYLE}>{kpi.value}</Text>
            {kpi.delta ? (
              <Text fg={kpi.tone === "pos" ? colors.marketUp : kpi.tone === "neg" ? colors.marketDown : colors.textDim} wrapText style={TILE_DELTA_STYLE}>
                {kpi.delta}
              </Text>
            ) : null}
          </Box>
        ))}
        {Array.from({ length: spare }, (_, index) => <Box key={`spare:${index}`} style={TILE_STYLE} />)}
      </Box>
    </Box>
  );
}

/** The longest opening sentence drawn as the answer's lead; a longer opening is a paragraph like the rest. */
const LEAD_MAX_CHARACTERS = 320;
/** A line that opens a heading, a list, a table, a quote, code or a block's tag: not a sentence to lead with. */
const NOT_A_SENTENCE = /^\s*(?:#{1,6}\s|[-*+]\s|\d+[.)]\s|\||>|```|\[\[)/;

/**
 * The sentence an answer opens on, apart from what follows it: Gloom leads
 * with the answer, so the Ask tab sets that sentence off as the answer and
 * the rest as what bears it out. Null when the text opens on anything else,
 * or when nothing follows (`more` says blocks do), since a one-line answer
 * is all lead.
 */
export function answerLead(text: string, more: boolean): { lead: string; rest: string } | null {
  const breakAt = text.search(/\n[ \t]*\n/);
  const lead = (breakAt < 0 ? text : text.slice(0, breakAt)).trim();
  const rest = breakAt < 0 ? "" : text.slice(breakAt).replace(/^\s+/, "");
  if (!lead || lead.length > LEAD_MAX_CHARACTERS) return null;
  if (!rest && !more) return null;
  if (lead.split("\n").some((line) => NOT_A_SENTENCE.test(line))) return null;
  return { lead, rest };
}

/** The lead's card: the raised surface with a rule down its left edge in the colour of a finding. */
export const ANSWER_LEAD_STYLE = {
  fontFamily: "var(--gloom-font-reading)",
  fontSize: "var(--gloom-type-heading)",
  fontWeight: "var(--gloom-weight-bold)",
  "--cell-h": "1.5em",
  background: "var(--gloom-surface-raised)",
  borderLeft: `${CARD_ACCENT_RULE} solid var(--gloom-positive)`,
  borderRadius: "var(--gloom-radius-md)",
  padding: "var(--gloom-space-md) var(--gloom-space-lg)",
  boxSizing: "border-box",
} as const;
