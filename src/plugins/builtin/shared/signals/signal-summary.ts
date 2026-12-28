import { getLanguage, tcInLanguage, type AppLanguage } from "../../../../i18n";
import { formatShortDate } from "../../../../utils/datetime-format";
import { formatDay } from "../../../../utils/day-format";
import { feedCardLine, type AskFeedCard } from "./signal-feed";
import { signalGraphic } from "./signal-graphic";
import { signalTemplate, signalText } from "./signal-display";

type Summary = { topic: string; figure: string; comparison: string } | { topic: string; quote: string };

/**
 * The share move the published line ends with, `Shares down 17% over 1 month to 07 Dec`: one language throughout.
 * The line is published in English, so its day is matched in English whatever the reader's language.
 */
function shareMove(card: AskFeedCard, language: AppLanguage = "en") {
  const row = card.research?.evidence.find((item) => item.label.startsWith("Share price · "));
  const period = row && /^Share price · (\d+ months?) to (\d{4}-\d{2}-\d{2})$/.exec(row.label);
  const move = row && /^(up|down) ([\d,.]+%)$/.exec(row.value);
  if (!row || !period || !move) return;
  const day = formatShortDate(period[2], { year: false, day: "2-digit", utc: true, language: "en" });
  const words = `Shares were ${row.value} over ${period[1]} to `;
  // The published line writes a day under ten without its zero.
  if (![day, day.replace(/^0/, "")].some((text) => card.line.endsWith(". " + words + text + "."))) return;
  if (language !== "zh-CN") return words.replace("were ", "") + day;
  return signalTemplate("Shares {direction} {percent} over {period} to {date}", {
    direction: signalText(move[1]!, language),
    percent: move[2]!,
    period: signalPeriod(period[1]!, language),
    date: formatShortDate(period[2], { year: false, utc: true, language }),
  }, language);
}

/** `4 weeks`, `1 month`, `1.9 years`. */
function signalPeriod(period: string, language: AppLanguage): string {
  const match = language === "zh-CN" && /^([\d.]+) (week|month|year)s?$/.exec(period);
  return match ? signalTemplate(`{count} ${match[2]}s`, { count: match[1]! }, language) : period;
}

/** How rare the move or the level is: `largest widening since 12 Mar 2026`, `at its widest in the 1.9 years on record`. */
function cdsRarity([, direction = "", extreme = "", scope = ""]: readonly (string | undefined)[], language: AppLanguage): string {
  const what = direction ? "largest {direction}" : "at its {extreme}";
  const words = { direction: signalText(direction, language), extreme: signalText(extreme, language) };
  const since = /^since (.+)$/.exec(scope)?.[1];
  if (since) {
    const date = language === "zh-CN" ? formatShortDate(new Date(`${since} UTC`), { utc: true, language, fallback: since }) : since;
    return signalTemplate(`${what} since {date}`, { ...words, date }, language);
  }
  const period = signalPeriod(scope.replace(/^in the (.+) on record$/, "$1"), language);
  return signalTemplate(`${what} in the {period} on record`, { ...words, period }, language);
}

/**
 * Compact only known, direct observations. Keep the units and comparison
 * from the published fact. Evidence order differs between datasets and
 * extra evidence (including paid breakdowns) isn't part of the preview.
 * A new format, an indirect story or an incomplete fact keeps its own line.
 */
export function signalSummary(card: AskFeedCard, language: AppLanguage = "en"): Summary | undefined {
  if (card.about || card.relation !== "direct") return;
  return signalObservation(card, language);
}

/** For a row that already identifies the subject and its relationship. */
export function signalObservation(card: AskFeedCard, language: AppLanguage = "en"): Summary | undefined {
  const { research, line } = card;
  if (!research || card.locked) return;
  const kind = research.action?.kind;
  const [first, second] = research.evidence;
  // The issuer's sales and its stock can move in opposite directions.
  // Keep the dated price window when the published line includes one.
  if (kind === "monthly" && first && second) {
    const sales = /^([A-Z][a-z]+ \d{4}) sales were (up|down) ([\d,.]+%) on the year([,.] .+\.)$/.exec(line);
    if (!sales || first.value !== `${sales[2]} ${sales[3]} on the year`) return;
    const topic = sales[1] + " sales · YoY";
    const figure = (sales[2] === "up" ? "+" : "−") + sales[3];
    const move = shareMove(card);
    if (move) return { topic, figure, comparison: move };
    const history = /^the (largest|smallest) (rise|fall) on the year (since .+|in the [\d.]+ years? on record)$/.exec(second.value);
    if (!history || sales[4] !== ", " + second.value + "." || (sales[2] === "up") !== (history[2] === "rise")) return;
    const high = history[1] === "largest";
    const record = history[2] === "rise" ? (high ? "Fastest growth" : "Slowest growth") : (high ? "Steepest drop" : "Smallest drop");
    return { topic, figure, comparison: record + " " + history[3]!.replace(/^in the (.+) on record$/, "in $1") };
  }
  if (kind === "insider" && first) {
    const trade = /^(.+) (bought|sold) (\$[\d,.]+[mkbn]*) in shares over 90 days\.(.*)$/.exec(line);
    if (!trade || first.label !== trade[1] || first.value !== trade[3] + " over 90 days") return;
    const move = shareMove(card);
    if (trade[4] && !move) return;
    return { topic: `${first.label} ${trade[2]} · 90 days`, figure: trade[3]!, comparison: move ?? "in shares" };
  }
  if (kind === "cds" && first && second) {
    const fact = `5Y CDS spread ${first.value}, ${second.value}.`;
    const move = shareMove(card, language);
    if (line !== fact && !(move && line.startsWith(fact + " Shares were "))) return;
    // Wider or tighter, against a day or against the whole record.
    const rarity = /^the (?:largest (widening|tightening)|(widest|tightest)) (since \d{1,2} [A-Z][a-z]{2} \d{4}|in the [\d.]+ (?:months?|years?) on record)$/.exec(second.value);
    if (!rarity) return;
    const chinese = language === "zh-CN";
    const topic = tcInLanguage(language, "series:", "5Y CDS spread");
    const rare = cdsRarity(rarity, language);
    const change = /^(widened|tightened) ([\d.]+bp) in (\d+ weeks?) to ([\d.]+bp) from [\d.]+bp$/.exec(first.value);
    if (change && rarity[1] === (change[1] === "widened" ? "widening" : "tightening")) return {
      topic: `${topic} · ${signalPeriod(change[3]!, language)}`, figure: (change[1] === "widened" ? "+" : "−") + change[2],
      comparison: `${chinese ? signalText(change[1]!, language) : "to"} ${change[4]}${chinese ? "，" : move ? ". " : ", "}${move ?? rare}`,
    };
    const level = /^stands at ([\d.]+bp)$/.exec(first.value);
    if (level && rarity[2]) return { topic, figure: level[1]!, comparison: rare + (move ? (chinese ? "，" : ". ") + move : "") };
    return;
  }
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
    if (first && second?.label === "Approx. share of market cap" &&
      (line === `Reported buybacks totaled ${first.value}, about ${second.value} of market cap.` ||
        line === `Buyback update · ${first.value}, about ${second.value} of market cap.`)) {
      return { topic: "Buybacks · " + first.label, figure: first.value, comparison: "≈ " + second.value + " of market cap" };
    }
    const change = /^(.+) (?:rose|fell|climbed|slipped) from (.+) to (.+)\.$/.exec(line);
    if (change && first && second && change[3] === first.value && change[2] === second.value && /^\d{4}-\d{2}-\d{2}$/.test(second.label)) {
      const date = formatDay(second.label, second.label.slice(0, 4) === card.day.slice(0, 4) ? "no-year" : "full");
      const topic = change[1] === "Aggregated reportable short position value" && research.source.startsWith("Hong Kong SFC")
        ? "Hong Kong · Reportable short positions" : change[1]!;
      return { topic, figure: first.value, comparison: `vs ${second.value} on ${date}` };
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
  const language = getLanguage();
  const summary = signalSummary(card, language);
  if (!summary) {
    const graphic = signalGraphic(card, summary, language);
    if (graphic?.kind === "split") return "Openings · " + graphic.rows.map((row) => row.label + " " + row.value).join(" · ") + " · " + graphic.days + " days";
    return feedCardLine(card);
  }
  if ("quote" in summary) return summary.quote;
  if (summary.comparison === "year over year") return summary.topic + " " + summary.figure + (summary.topic.includes("YoY") ? "" : " YoY");
  return `${summary.topic} · ${summary.figure} ${summary.comparison}`;
}
