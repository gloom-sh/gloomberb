import { getLanguage, type AppLanguage } from "../../../../i18n";
import { formatShortDate } from "../../../../utils/datetime-format";
import { formatDay } from "../../../../utils/day-format";
import { feedCardLine, type AskFeedCard } from "./signal-feed";
import { signalGraphic } from "./signal-graphic";
import { signalTemplate, signalText } from "./signal-display";

type Summary = { topic: string; figure: string; comparison: string } | { topic: string; quote: string };

function shareMove(card: AskFeedCard, language: AppLanguage, localizedPhrase = false) {
  const row = card.research?.evidence.find((item) => item.label.startsWith("Share price · "));
  const period = row && /^Share price · (\d+ months?) to (\d{4}-\d{2}-\d{2})$/.exec(row.label);
  if (!row || !period || !/^(?:up|down) [\d,.]+%$/.test(row.value)) return;
  // The published line is always English; match that form, then format the reader's copy.
  const dateLanguage = language === "zh-CN" ? "zh-CN" : language === "zh-TW" ? "zh-TW" : "en";
  const sourceDay = formatShortDate(period[2], { year: false, day: "2-digit", utc: true, language: "en" });
  const day = formatShortDate(period[2], {
    year: false,
    day: language === "zh-CN" ? "numeric" : "2-digit",
    utc: true,
    language: dateLanguage,
  });
  const words = `Shares were ${row.value} over ${period[1]} to `;
  // The published line writes a day under ten without its zero.
  if (![sourceDay, sourceDay.replace(/^0/, "")].some((text) => card.line.endsWith(". " + words + text + "."))) return;
  if (localizedPhrase && language === "zh-CN") {
    return signalTemplate("Shares were {direction} {percent} over {period} to {date}", {
      direction: signalText(row.value.startsWith("down") ? "down" : "up", language),
      percent: row.value.replace(/^(?:up|down) /, ""),
      period: signalPeriod(period[1]!, language),
      date: day,
    }, language);
  }
  return `Shares ${row.value} over ${period[1]} to ${day}`;
}

function signalPeriod(period: string, language: AppLanguage): string {
  if (language !== "zh-CN") return period;
  const match = /^(\d+(?:\.\d+)?) (months?|weeks?|years?)$/.exec(period);
  if (!match) return period;
  const unit = match[2]!.startsWith("month") ? "个月" : match[2]!.startsWith("week") ? "周" : "年";
  return `${match[1]}${unit}`;
}

function signalDate(date: string, language: AppLanguage): string {
  if (language !== "zh-CN") return date;
  const parsed = new Date(`${date} UTC`);
  const dateLanguage = language === "zh-CN" ? "zh-CN" : language === "zh-TW" ? "zh-TW" : "en";
  return Number.isFinite(parsed.getTime()) ? formatShortDate(parsed, { year: "numeric", day: "numeric", utc: true, language: dateLanguage }) : date;
}

function cdsRarity(
  rarity: RegExpExecArray,
  language: AppLanguage,
  kind: "change" | "level",
): string {
  const scope = rarity[3]!;
  const since = /^since (.+)$/.exec(scope)?.[1];
  const record = /^in the (.+) on record$/.exec(scope)?.[1];
  if (language !== "zh-CN") {
    return kind === "change" ? `largest ${rarity[1]} ${scope}` : `at its ${rarity[2]} ${scope}`;
  }
  if (kind === "change") {
    const direction = signalText(rarity[1]!, language);
    return since
      ? signalTemplate("largest {direction} since {date}", { direction, date: signalDate(since, language) }, language)
      : signalTemplate("largest {direction} in the {period} on record", {
        direction, period: signalPeriod(record ?? "", language),
      }, language);
  }
  const extreme = signalText(rarity[2]!, language);
  return since
    ? signalTemplate("at its {extreme} since {date}", { extreme, date: signalDate(since, language) }, language)
    : signalTemplate("at its {extreme} in the {period} on record", {
      extreme, period: signalPeriod(record ?? "", language),
    }, language);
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
    const move = shareMove(card, language);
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
    const move = shareMove(card, language);
    if (trade[4] && !move) return;
    return { topic: `${first.label} ${trade[2]} · 90 days`, figure: trade[3]!, comparison: move ?? "in shares" };
  }
  if (kind === "cds" && first && second) {
    const fact = `5Y CDS spread ${first.value}, ${second.value}.`;
    const move = shareMove(card, language, true);
    if (line !== fact && !(move && line.startsWith(fact + " Shares were "))) return;
    // Wider or tighter, against a day or against the whole record.
    const rarity = /^the (?:largest (widening|tightening)|(widest|tightest)) (since \d{1,2} [A-Z][a-z]{2} \d{4}|in the [\d.]+ (?:months?|years?) on record)$/.exec(second.value);
    if (!rarity) return;
    const change = /^(widened|tightened) ([\d.]+bp) in (\d+ weeks?) to ([\d.]+bp) from [\d.]+bp$/.exec(first.value);
    if (change && rarity[1] === (change[1] === "widened" ? "widening" : "tightening")) {
      const rarityText = cdsRarity(rarity, language, "change");
      return {
        topic: language === "zh-CN"
          ? signalTemplate("5Y CDS spread · {period}", { period: signalPeriod(change[3]!, language) }, language)
          : "5Y CDS spread · " + change[3],
        figure: (change[1] === "widened" ? "+" : "−") + change[2],
        comparison: language === "zh-CN"
          ? signalTemplate("to {level}", { level: change[4]! }, language) + (move ? `，${move}` : `，${rarityText}`)
          : `to ${change[4]}` + (move ? ". " + move : `, ${rarityText}`),
      };
    }
    const level = /^stands at ([\d.]+bp)$/.exec(first.value);
    if (level && rarity[2]) return {
      topic: language === "zh-CN" ? signalText("5Y CDS spread", language) : "5Y CDS spread",
      figure: level[1]!,
      comparison: cdsRarity(rarity, language, "level") + (move ? (language === "zh-CN" ? `，${move}` : ". " + move) : ""),
    };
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
