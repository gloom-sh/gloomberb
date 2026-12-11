/**
 * The figures in a line of prose that say something moved, and which way, so
 * a reader can set each in the colour of its direction. A figure counts when
 * the line itself says the direction: by a sign (`+1.2%`, `-0.6%`), by the
 * word before it (`fell 2.1%`, `up nearly 3%`) or by the word after it
 * (`0.6% lower`, `a 12% drop`). A level (`rose to 5.2%`, `up to 5%`), a range
 * (`3-5%`) and a move of zero are left alone.
 */
export interface MoveFigure {
  /** Where the figure starts in the line, sign included. */
  start: number;
  end: number;
  tone: "up" | "down";
}

const FIGURE = String.raw`\d[\d,]*(?:\.\d+)?\s?(?:%|percent\b|bps?\b|basis points?\b|pp\b|pts?\b|points?\b)`;

const UP_WORDS = "up|rose|rises|rise|rising|gained|gains|gaining|gain|climbed|climbs|climbing|jumped|jumps|jumping|surged|surges|surging|soared|soars|rallied|rallies|added|adds|advanced|advances|higher|increased|increases|increase|grew|grows|grown|risen|rebounded|rebounds|rebound|jump|surge|rally";
const DOWN_WORDS = "down|fell|falls|fall|falling|dropped|drops|dropping|lost|loses|losing|declined|declines|declining|slipped|slips|slipping|slid|slides|sliding|sank|sinks|tumbled|tumbles|plunged|plunges|shed|sheds|eased|eases|dipped|dips|retreated|retreats|lower|decreased|decreases|decrease|shrank|shrinks|shrunk|fallen|sunk|slumped|slumps|slump|decline|drop|loss|slide|plunge";
/** What may stand between the word and its figure: `fell by about 2%`, `a drop of 12%`. */
const BRIDGE = String.raw`(?:\s+(?:by|of|about|around|nearly|almost|roughly|over|some|another|a further|more than|as much as|just|only))*`;

const UP_AFTER = "higher|gain|rise|jump|rally|increase|surge|rebound|advance|upside";
const DOWN_AFTER = "lower|drop|decline|fall|slide|loss|plunge|decrease|slump|pullback|drawdown|downside";

// A sign reads as one only where a figure can start: not inside a range or a word.
const SIGNED_RE = new RegExp(String.raw`(?<![\w.,%])([+\-\u2212])\s?(${FIGURE})`, "gi");
const LED_RE = new RegExp(String.raw`\b(${UP_WORDS}|${DOWN_WORDS})${BRIDGE}\s+(${FIGURE})`, "gi");
const FOLLOWED_RE = new RegExp(String.raw`(?<![\w.,+\-\u2212])(${FIGURE})\s+(${UP_AFTER}|${DOWN_AFTER})\b`, "gi");

const UP_WORD = new Set(`${UP_WORDS}|${UP_AFTER}`.split("|"));

function isZero(figure: string): boolean {
  const value = Number.parseFloat(figure.replace(/,/g, ""));
  return !Number.isFinite(value) || value === 0;
}

export function moveFigures(line: string): MoveFigure[] {
  const found: MoveFigure[] = [];
  const taken = (start: number, end: number) => found.some((figure) => start < figure.end && end > figure.start);
  for (const match of line.matchAll(SIGNED_RE)) {
    if (isZero(match[2]!)) continue;
    found.push({ start: match.index, end: match.index + match[0].length, tone: match[1] === "+" ? "up" : "down" });
  }
  for (const match of line.matchAll(LED_RE)) {
    const figure = match[2]!;
    const start = match.index + match[0].length - figure.length;
    if (isZero(figure) || taken(start, start + figure.length)) continue;
    found.push({ start, end: start + figure.length, tone: UP_WORD.has(match[1]!.toLowerCase()) ? "up" : "down" });
  }
  for (const match of line.matchAll(FOLLOWED_RE)) {
    const figure = match[1]!;
    if (isZero(figure) || taken(match.index, match.index + figure.length)) continue;
    found.push({ start: match.index, end: match.index + figure.length, tone: UP_WORD.has(match[2]!.toLowerCase()) ? "up" : "down" });
  }
  return found.sort((a, b) => a.start - b.start);
}
