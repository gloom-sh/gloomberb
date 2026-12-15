import { formatDay } from "../../../../utils/day-format";
import { feedCardLine, type AskFeedCard } from "./signal-feed";
import { signalGraphic } from "./signal-graphic";

type Summary = { topic: string; figure: string; comparison: string } | { topic: string; quote: string };

/**
 * Compact only known, direct observations. Keep the units and comparison
 * from the published fact. Evidence order differs between datasets and
 * extra evidence (including paid breakdowns) isn't part of the preview.
 * A new format, an indirect story or an incomplete fact keeps its own line.
 */
export function signalSummary(card: AskFeedCard): Summary | undefined {
  const { research, line } = card;
  if (!research || card.locked || card.about || card.relation !== "direct") return;
  const kind = research.action?.kind;
  const [first, second] = research.evidence;
  if (kind === "calls" && first && line.endsWith(`“${first.value}”`)) {
    return { topic: first.label, quote: `“${first.value}”` };
  }
  if (kind === "jobs") {
    const jobs = /^New (.+) job postings in (.+) (?:rose|fell) from ([\d,]+) to ([\d,]+) across consecutive (\d+)-day periods\.$/.exec(line);
    if (jobs) return { topic: `New ${jobs[1]} job postings · ${jobs[2]}`, figure: jobs[4]!, comparison: `vs ${jobs[3]} in the prior ${jobs[5]} days` };
    const change = /^(.+ openings) (rose|fell) ([\d.]+%) in (\d+ days)\.$/.exec(line);
    if (change && !line.includes(" while ")) return {
      topic: change[1]!, figure: (change[2] === "rose" ? "+" : "−") + change[3], comparison: `in ${change[4]}`,
    };
  }
  if (kind === "guidance") {
    const result = /^(.+) was (.+), (above|below) guidance of (.+)\.$/.exec(line);
    if (result && first && second && result[2] === second.value && result[4] === first.value) {
      return { topic: result[1]!.replace("year over year", "YoY"), figure: second.value, comparison: `${result[3]} guidance of ${first.value}` };
    }
  }
  if (kind === "kpis") {
    const kpi = /^(.+) (rose|fell) ([\d,.]+)(%| percentage points) year over year\.$/.exec(line);
    if (kpi) return {
      topic: kpi[1]!.replace("year over year", "YoY"),
      figure: (kpi[2] === "rose" ? "+" : "−") + kpi[3] + (kpi[4] === "%" ? "%" : " pp"),
      comparison: "year over year",
    };
  }
  if (kind === "series") {
    const change = /^(.+) (?:rose|fell|climbed|slipped) from (.+) to (.+)\.$/.exec(line);
    if (change && first && second && change[3] === first.value && change[2] === second.value && /^\d{4}-\d{2}-\d{2}$/.test(second.label)) {
      const date = formatDay(second.label, second.label.slice(0, 4) === card.day.slice(0, 4) ? "no-year" : "full");
      return { topic: change[1]!, figure: first.value, comparison: `vs ${second.value} on ${date}` };
    }
  }
  if (kind === "positioning") {
    const position = /^(.+) held (net (?:short|long)) ([\d.,]+[mk]?) contracts, the (largest|smallest) \2 in the (\d+) years on record\.$/.exec(line);
    if (position) return { topic: `${position[1]} · ${position[4]} ${position[2]} in ${position[5]} years`, figure: position[3]!, comparison: "contracts" };
  }
  if (kind === "social") {
    const volume = /^(.+ mentions) reached ([\d.]+×) the (\d+-day median) on (\d{4}-\d{2}-\d{2})\.$/.exec(line);
    if (volume) return { topic: `${volume[1]} · ${formatDay(volume[4], "no-year")}`, figure: volume[2]!, comparison: `the ${volume[3]}` };
  }
}

/** A single line for alternative topics on Overview and the terminal. */
export function signalPreviewLine(card: AskFeedCard): string {
  const summary = signalSummary(card);
  if (!summary) {
    const graphic = signalGraphic(card, summary);
    if (graphic?.kind === "split") return "Openings · " + graphic.rows.map((row) => row.label + " " + row.value).join(" · ") + " · " + graphic.days + " days";
    return feedCardLine(card);
  }
  if ("quote" in summary) return summary.quote;
  if (summary.comparison === "year over year") return summary.topic + " " + summary.figure + " YoY";
  return `${summary.topic} · ${summary.figure} ${summary.comparison}`;
}
