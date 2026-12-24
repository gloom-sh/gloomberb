import type { AppLanguage } from "../../../../i18n";
import { formatDay } from "../../../../utils/day-format";
import type { AskFeedCard } from "./signal-feed";
import type { signalSummary } from "./signal-summary";
import { signalText } from "./signal-display";

interface Point {
  label: string;
  value: string;
  ratio: number;
}

type Graphic =
  | { kind: "bars"; figure: string; caption: string; prior: Point; latest: Point }
  | { kind: "revision"; title: string; zero: number; rows: Point[] }
  | { kind: "split"; days: string; rows: Point[] }
  | { kind: "target"; guide: string; low: number; high: number; actual: number; edge: number }
  | { kind: "record"; period: string; extreme: string; side: string };

type Summary = ReturnType<typeof signalSummary>;

// Only compare matching, non-negative quantities. Keep currencies, scales,
// percent signs and count units distinct. Ranks have no meaningful zero.
function amount(value: string) {
  const match = /^([A-Z]{3} |[$€£¥])?(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d+))?(%|bn|tn|bp|m|k|×| shares| reviews| vehicles)?$/.exec(value);
  if (!match || value.length > 24) return;
  const n = Number(match[2]!.replaceAll(",", "") + "." + (match[3] ?? "0"));
  if (!Number.isFinite(n) || n > Number.MAX_SAFE_INTEGER) return;
  return { n, unit: (match[1] ?? "") + (match[4] ?? ""), places: match[3]?.length ?? 0 };
}

function bars(prior: string, latest: string, before: string, after: string, caption: string, change?: string): Graphic | undefined {
  const a = amount(prior);
  const b = amount(latest);
  if (!a || !b || a.unit !== b.unit || a.n === b.n) return;
  const max = Math.max(a.n, b.n);
  // Only derive a difference from exact counts or displayed percentages.
  // For rounded financial figures use the change reported by the company.
  if (!change && a.unit !== "%" && (a.unit || a.places || b.places)) return;
  if ((change?.startsWith("+") && a.n > b.n) || (change?.startsWith("−") && a.n < b.n)) return;
  const places = Math.max(a.places, b.places);
  if (!change && (places > 2 || !Number.isSafeInteger(Math.round(max * 10 ** places)))) return;
  const delta = (b.n > a.n ? "+" : "−") + Math.abs(b.n - a.n).toFixed(places) + (a.unit === "%" ? " pp" : "");
  return {
    kind: "bars", figure: change ?? delta, caption,
    prior: { label: before, value: prior, ratio: a.n / max },
    latest: { label: after, value: latest, ratio: b.n / max },
  };
}

/** A target and an observation are marks on a shared interval, not lengths from zero. */
function target(guide: string, reported: string): Graphic | undefined {
  const bounds = guide.split(" to ");
  if (bounds.length > 2) return;
  const low = amount(bounds[0]!);
  const high = amount(bounds[1] ?? bounds[0]!);
  const actual = amount(reported);
  if (!low || !high || !actual || low.unit !== high.unit || high.unit !== actual.unit || low.n > high.n) return;
  const left = Math.min(low.n, actual.n);
  const span = Math.max(high.n, actual.n) - left;
  if (!span || (actual.n >= low.n && actual.n <= high.n)) return;
  const at = (n: number) => 0.1 + 0.8 * (n - left) / span;
  return { kind: "target", guide, low: at(low.n), high: at(high.n), actual: at(actual.n), edge: at(actual.n > high.n ? high.n : low.n) };
}

// The filing preview labels losses in words. Keep those labels visible and
// compare the amounts on one scale even when a revision goes from m to bn.
function forecastValue(text: string) {
  if (text === "operating break-even" || text === "break-even") {
    return { n: 0, basis: text === "break-even" ? "net" : "operating", value: "Break-even" };
  }
  const parts = /^(¥[\d,.]+(?:m|bn|tn)?)(?: (operating|net) (profit|loss))?$/.exec(text);
  if (!parts) return;
  const [, figure, basis, result] = parts;
  const parsed = amount(figure!);
  if (!parsed) return;
  const n = parsed.n * (parsed.unit === "¥tn" ? 1e12 : parsed.unit === "¥bn" ? 1e9 : parsed.unit === "¥m" ? 1e6 : 1);
  if (!(n > 0 && n <= Number.MAX_SAFE_INTEGER)) return;
  return { n: result === "loss" ? -n : n, basis, value: result ? figure + " " + result : text };
}

function revision(card: AskFeedCard, before: string, after: string): Graphic | undefined {
  const prior = forecastValue(before);
  const latest = forecastValue(after);
  if (!prior || !latest || prior.basis !== latest.basis || prior.n === latest.n) return;
  const up = latest.n > prior.n;
  if (card.direction !== (up ? "up" : "down")) return;
  let title: string;
  if (prior.basis) {
    if (card.line !== `Full-year outlook · ${before} → ${after}`) return;
    title = prior.basis === "operating" ? "Full-year operating outlook" : "Full-year net income outlook";
  } else {
    const topic = /^Full-year (?:operating profit|net income|revenue) forecast/.exec(card.line)?.[0];
    if (!topic || card.line !== `${topic} ${up ? "rose" : "fell"} from ${before} to ${after}.`) return;
    title = topic;
  }
  // Zero is inside the plot on a sign change and at the edge otherwise.
  const low = Math.min(0, prior.n, latest.n);
  const span = Math.max(0, prior.n, latest.n) - low;
  return {
    kind: "revision", title, zero: Math.abs(low) / span,
    rows: [
      { label: "Previous", value: prior.value, ratio: prior.n / span },
      { label: "Revised", value: latest.value, ratio: latest.n / span },
    ],
  };
}

/** No extra requests. The same dated rows the person can inspect feed the graphic. */
export function signalGraphic(card: AskFeedCard, summary: Summary, language: AppLanguage = "en"): Graphic | undefined {
  if (!card.research || card.locked || card.about || card.relation !== "direct") return;
  const [first, second] = card.research.evidence;
  const kind = card.research.action?.kind;
  if (!first) return;
  if (kind === "series" && card.research.family === "Guidance revision"
      && first.label === "Previous forecast" && second?.label === "New forecast") {
    return revision(card, first.value, second.value);
  }
  if (kind === "jobs" && second && !summary) {
    const split = /^(.+) openings (rose|fell) (\d+)% while (.+) openings (rose|fell) (\d+)% in (\d+) days\.$/.exec(card.line);
    if (!split || split[1] !== first.label || split[4] !== second.label || split[2] === split[5]) return;
    const max = Math.max(Number(split[3]), Number(split[6]));
    if (!max || !Number.isSafeInteger(max)) return;
    const row = (label: string, direction: string, value: string) => ({
      label, value: (direction === "rose" ? "+" : "−") + value + "%",
      ratio: (direction === "rose" ? 1 : -1) * Number(value) / max,
    });
    return { kind: "split", days: split[7]!, rows: [row(first.label, split[2]!, split[3]!), row(second.label, split[5]!, split[6]!)] };
  }
  if (!summary || "quote" in summary) return;
  if (kind === "cds") {
    const levels = / to ([\d.]+bp) from ([\d.]+bp)$/.exec(first.value);
    // The bars carry the levels, so the words under the figure do not repeat them.
    const caption = summary.comparison.replace(/^(?:to|至) [\d.]+bp(?:[,.]|，)\s*/, "");
    return levels ? bars(levels[2]!, levels[1]!, signalText("Prior", language), signalText("Latest", language), caption, summary.figure) : undefined;
  }
  if (kind === "social") return bars("1×", summary.figure, "Median", "Latest", summary.comparison.replace(/^the /, "vs "), summary.figure);
  if (kind === "jobs") {
    const count = /^([\d,]+) → ([\d,]+)$/.exec(first.value);
    if (count && summary.topic === first.label + " openings") {
      return bars(count[1]!, count[2]!, "Prior", "Latest", summary.comparison, summary.figure);
    }
  }
  if (!second) return;
  if (kind === "jobs") {
    const days = /^Prior (\d+) days$/.exec(first.label)?.[1];
    if (days && second.label === `Latest ${days} days` && second.value === summary.figure && card.line.includes(`from ${first.value} to ${second.value} across consecutive ${days}-day periods`)) {
      return bars(first.value, second.value, "Prior", "Latest", `vs prior ${days} days`);
    }
  }
  if (kind === "kpis" && summary.topic.startsWith(second.label + " ")) {
    const year = /^(.*?)(\d{4}|\d{2})$/.exec(second.label);
    if (!year || first.label !== year[1]! + (Number(year[2]) - 1)) return;
    return bars(first.value, second.value, "Year ago", "Latest", summary.comparison, summary.figure);
  }
  if (kind === "series" && first.value === summary.figure && /^\d{4}-\d{2}-\d{2}$/.test(first.label) && first.label > second.label) {
    const form = first.label.slice(0, 4) === second.label.slice(0, 4) ? "no-year" : "full";
    const daily = Date.parse(first.label) - Date.parse(second.label) === 86_400_000;
    return bars(second.value, first.value, formatDay(second.label, form), formatDay(first.label, form), daily ? "day over day" : "period change");
  }
  if (kind === "guidance" && second.value === summary.figure) {
    const chart = target(first.value, second.value);
    if (chart?.kind === "target" && summary.comparison.startsWith(chart.actual > chart.high ? "above " : "below ")) return chart;
  }
  if (kind === "positioning") {
    const record = /^the (largest|smallest) (net (?:short|long)) in the (\d+) years on record$/.exec(second.value);
    if (record && card.line.includes(second.value)) return { kind: "record", period: record[3]! + "Y", extreme: record[1] === "largest" ? "HIGH" : "LOW", side: record[2]! };
  }
}
