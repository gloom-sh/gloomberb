import { formatTemplate, getLanguage, tcStrictInLanguage, type AppLanguage } from "../../../../i18n";
import { displayWidth, formatPercentileRank } from "../../../../utils/format";
import { formatShortDate } from "../../../../utils/datetime-format";
import type { DataTableColumn } from "../../../../components";

/**
 * Fixed Income display text. Context keys never fall back to an unscoped
 * word, because "Open", "Last", "Share" and "Spread" mean different things
 * in other panes. Reports, CSV and headless outputs keep their English values.
 */
export function fixedIncomeText(text: string, language: AppLanguage = getLanguage()): string {
  if (language !== "zh-CN") return text;
  return tcStrictInLanguage(language, "fixed-income:", text);
}

export function fixedIncomeTemplate(
  template: string,
  params: Record<string, string | number>,
  language: AppLanguage = getLanguage(),
): string {
  return formatTemplate(fixedIncomeText(template, language), params);
}

/** Keep a shared currency suffix (`Outstanding USD`, `Principal total (USD)`) while translating the label. */
export function fixedIncomeColumnLabel(label: string, language: AppLanguage = getLanguage()): string {
  if (language !== "zh-CN") return label;
  const direct = fixedIncomeText(label, language);
  if (direct !== label) return direct;
  const parenthesized = /^(.+) \(([A-Z]{3})\)$/.exec(label);
  if (parenthesized) {
    const base = fixedIncomeText(parenthesized[1]!, language);
    return base === parenthesized[1] ? label : `${base} (${parenthesized[2]})`;
  }
  const suffixed = /^(.+) ([A-Z]{3})$/.exec(label);
  if (suffixed) {
    const base = fixedIncomeText(suffixed[1]!, language);
    return base === suffixed[1] ? label : `${base} ${suffixed[2]}`;
  }
  return label;
}

/**
 * Localize visible headers without rewriting the raw column definitions used
 * by CSV, reports and sorting. `fixed-income:col:<id>` wins for labels that
 * share a spelling with a different Fixed Income table.
 */
export function localizeFixedIncomeColumns<C extends DataTableColumn>(
  columns: readonly C[],
  language: AppLanguage = getLanguage(),
): C[] {
  if (language !== "zh-CN") return [...columns];
  return columns.map((column) => {
    const existing = column.displayLabel?.trim();
    const byLabel = fixedIncomeColumnLabel(column.label, language);
    const byId = column.id
      ? tcStrictInLanguage(language, "fixed-income:col:", column.id)
      : "";
    const displayLabel = existing
      || (byLabel !== column.label ? byLabel : "")
      || (byId !== column.id ? byId : "")
      || column.label;
    const title = fixedIncomeColumnTitle(column.title, language);
    const labelChanged = displayLabel !== column.label || !!existing;
    const titleChanged = title !== column.title;
    if (!labelChanged && !titleChanged) return column;
    return {
      ...column,
      ...(labelChanged ? { displayLabel, width: Math.max(column.width, displayWidth(displayLabel)) } : {}),
      ...(titleChanged ? { title } : {}),
    };
  });
}

function fixedIncomeColumnTitle(title: string | undefined, language: AppLanguage): string | undefined {
  if (!title || language !== "zh-CN") return title;
  const direct = fixedIncomeText(title, language);
  if (direct !== title) return direct;
  const percentile = /^(.+) percentile against the tenor's last 24 auctions$/.exec(title);
  if (!percentile) return title;
  return fixedIncomeTemplate(
    "{subject} percentile against the tenor's last 24 auctions",
    { subject: fixedIncomeText(percentile[1]!, language) },
    language,
  );
}

export function localizeFixedIncomeColumn<C extends DataTableColumn>(
  column: C,
  language: AppLanguage = getLanguage(),
): C {
  return localizeFixedIncomeColumns([column], language)[0]!;
}

/** Keep the physical key hint while using Chinese words after the keycap. */
export function fixedIncomeHint(action: string, englishSuffix: string, language: AppLanguage = getLanguage()): string {
  if (language !== "zh-CN") return englishSuffix;
  const translated = fixedIncomeText(action, language);
  return translated === action ? englishSuffix : ` ${translated}`;
}

export function fixedIncomeHintWords(action: string, language: AppLanguage = getLanguage()): string {
  return language === "zh-CN" ? fixedIncomeText(action, language) : action;
}

/** `120.0bp 至 300.0bp`; every other language keeps the caller's English range. */
export function fixedIncomeRange(low: string, high: string, language: AppLanguage = getLanguage()): string {
  return language === "zh-CN" ? `${low} 至 ${high}` : `${low} to ${high}`;
}

/** `73 · 1年百分位`, keeping the shared English helper unchanged for reports. */
export function fixedIncomePercentile(
  percentile: number | null | undefined,
  window: string | undefined,
  language: AppLanguage = getLanguage(),
): string {
  const raw = formatPercentileRank(percentile, window);
  if (language !== "zh-CN") return raw;
  const rank = raw.replace(/ pctl.*$/, "");
  const years = window?.replace(/^(\d+)Y$/, "$1年");
  return years ? `${rank} · ${years}百分位` : `${rank} · 百分位`;
}

export function fixedIncomeMonths(value: number, language: AppLanguage = getLanguage()): string {
  return fixedIncomeTemplate("{count} months", { count: value }, language);
}

export function fixedIncomeCountOfTotal(value: string, total: string, language: AppLanguage = getLanguage()): string {
  return fixedIncomeTemplate("{value} of {total}", { value, total }, language);
}

function fixedIncomeAuctionHistoryPhrase(phrase: string, language: AppLanguage = getLanguage()): string {
  if (language !== "zh-CN") return phrase;
  const translated = fixedIncomeText(phrase, language);
  if (translated !== phrase) return translated;
  const days = /^the last (\d+) days$/.exec(phrase);
  return days ? `${days[1]} 天` : phrase;
}

function fixedIncomeAuctionSearchFields(market: "us" | "hk", language: AppLanguage = getLanguage()): string {
  if (language !== "zh-CN") {
    return market === "hk"
      ? "paper (EFB, HKGB), tenor (3M, 10Y), issue, HKD or RMB, or date (YYYY-MM-DD)"
      : "type, benchmark (10Y), term, CUSIP, or date (YYYY-MM-DD)";
  }
  return market === "hk"
    ? "债券类型（EFB、HKGB）、期限（3M、10Y）、发行编号、HKD 或 RMB，或日期（YYYY-MM-DD）"
    : "类型、基准（10Y）、期限、CUSIP 或日期（YYYY-MM-DD）";
}

/** `No matching tenders.` and `Searched ...; older ...` from the US and HK market shells. */
export function fixedIncomeAuctionEmpty(
  market: "us" | "hk",
  searched: boolean,
  phrase: string,
  hasOlderWindow: boolean,
  language: AppLanguage = getLanguage(),
  itemPlural?: string,
  searchFields?: string,
): { title: string; hint: string } {
  const fields = fixedIncomeAuctionSearchFields(market, language);
  if (language !== "zh-CN") {
    const items = itemPlural ?? (market === "hk" ? "tenders" : "auctions");
    const searchBy = searchFields ?? fields;
    return {
      title: searched ? `No matching ${items}.` : `No recent ${items}.`,
      hint: `${searched ? "Searched" : "Showing"} ${phrase}`
        + `${hasOlderWindow ? `; older ${items} are in the History window setting` : ""}. Search by ${searchBy}.`,
    };
  }
  const item = market === "hk" ? "招标" : "拍卖";
  return {
    title: searched ? `没有匹配的${item}。` : `近期没有${item}。`,
    hint: `${searched ? "已搜索" : "显示"} ${fixedIncomeAuctionHistoryPhrase(phrase, language)}`
      + `${hasOlderWindow ? "；更早记录可在“历史窗口”设置中查看" : ""}。可按${fields}搜索。`,
  };
}

/** Bond calculator errors stay English in the shared math/model APIs; map only their UI display. */
export function fixedIncomeBondError(message: string, language: AppLanguage = getLanguage()): string {
  if (language !== "zh-CN") return message;
  const exact: Record<string, string> = {
    "Use a valid YYYY-MM-DD date": "请使用有效的 YYYY-MM-DD 日期",
    "Select price or yield input": "请选择以价格或收益率作为输入",
    "Provide price or yield, not both": "请只提供价格或收益率之一，不要同时提供",
    "End of month must be a boolean": "月末付息选项必须为布尔值",
    "Maturity must follow settlement": "到期日必须晚于结算日",
    "Maturity must be within 100 years": "到期日须在 100 年内",
    "Coupon frequency must be annual, semiannual or quarterly": "付息频率必须为每年、每半年或每季度",
    "Coupon must be nonnegative": "票息不能为负",
    "Coupon must be a number": "票息必须为数字",
    "Yield must be a number": "收益率必须为数字",
    "Clean price must be a number": "净价必须为数字",
    "Unsupported day count": "不支持该计息规则",
    "End-of-month schedule requires a month-end maturity": "月末付息计划要求到期日为月末",
    "Price is outside the supported numeric range": "价格超出支持范围",
    "Clean price must be positive": "净价必须为正",
    "No yield in the supported numeric range": "支持范围内无法求出收益率",
  };
  if (exact[message]) return exact[message]!;
  const yieldFloor = /^Yield must exceed (.+)%$/.exec(message);
  if (yieldFloor) return `收益率必须高于 ${yieldFloor[1]}%`;
  const dottedNumber = /^(Coupon|Yield|Clean price) must be a number; use a dot: (.+)$/.exec(message);
  if (dottedNumber) return `${fixedIncomeText(dottedNumber[1]!, language)}必须为数字；请使用小数点：${dottedNumber[2]}`;
  const numberMatch = /^(Coupon|Yield|Clean price) must be a number: (.+)$/.exec(message);
  if (numberMatch) return `${fixedIncomeText(numberMatch[1]!, language)}必须为数字：${numberMatch[2]}`;
  const finite = /^(Coupon|Yield|Clean price) must be finite$/.exec(message);
  if (finite) return `${fixedIncomeText(finite[1]!, language)}必须是有限数值`;
  return message;
}

/** Known client notices whose parameters stay data; unknown provider errors pass through. */
export function fixedIncomeNotice(message: string, language: AppLanguage = getLanguage()): string {
  if (language !== "zh-CN" || !message) return message;
  const exact: Record<string, string> = {
    "The indexes carry different observation dates, so the spreads are not one session.":
      "各指数观测日期不同，这些利差来自不同交易时段。",
    "History limited to 3 years by the publisher.": "发布方仅提供最近 3 年历史。",
    "Screen results reached the result limit; narrow the thresholds.": "筛选结果达到上限；请收紧阈值。",
    "Treasury spread needs matching dated tenors bracketing remaining maturity. Older servers may lack observation dates.":
      "国债利差需要与剩余期限匹配且有日期的相邻期限；旧版服务器可能缺少观测日期。",
    "Treasury curve response is unavailable": "美国国债收益率曲线响应不可用",
    "Some Treasury points have an invalid response shape.": "部分美国国债收益率数据点的响应结构无效。",
    "Treasury curve includes cached observations after a source failure.": "数据源失败后，美国国债收益率曲线包含缓存观测值。",
    "Some Treasury observations are unavailable.": "部分美国国债收益率观测数据不可用。",
    "Some Treasury observation dates are missing or invalid.": "部分美国国债收益率观测日期缺失或无效。",
  };
  if (exact[message]) return exact[message]!;
  const coverage = /^FRED coverage: (.+) to (.+)\. Earlier dates are unavailable from this source\.(.*)$/.exec(message);
  if (coverage) {
    return `FRED 覆盖范围：${coverage[1]} 至 ${coverage[2]}。更早数据在该数据源不可用。${fixedIncomeNotice(coverage[3]!.trim(), language)}`;
  }
  if (message.startsWith("FRED coverage metadata does not match the returned observations; exact coverage dates are unavailable.")) {
    return `FRED 覆盖元数据与返回的观测不一致，无法确认准确覆盖日期。${fixedIncomeNotice(
      message.slice("FRED coverage metadata does not match the returned observations; exact coverage dates are unavailable.".length).trim(),
      language,
    )}`;
  }
  const partial = /^Cost proxy %: none for (.+)\.$/.exec(message);
  if (partial) {
    const reasons = partial[1]!.split(", ").map((part) => {
      const noExpense = /^(\d{4}-\d{2}-\d{2}) \(no annual interest expense reported\)$/.exec(part);
      if (noExpense) return `${noExpense[1]}（未报告年度利息费用）`;
      const dated = /^(\d{4}-\d{2}-\d{2}) \((.+)\)$/.exec(part);
      return dated
        ? `${dated[1]}（${fixedIncomeDebtCostText(dated[2], language) ?? dated[2]}）`
        : fixedIncomeDebtCostText(part, language) ?? part;
    });
    return `债务成本代理值缺失：${reasons.join("，")}。`;
  }
  return fixedIncomeText(message, language);
}

export function fixedIncomeError(message: string, language: AppLanguage = getLanguage()): string {
  if (language !== "zh-CN") return message;
  const multi = /^(.+) \((\d+) series\)$/.exec(message);
  if (multi) return `${fixedIncomeError(multi[1]!, language)}（${multi[2]} 个序列）`;
  const failed = /^(\d+) series failed$/.exec(message);
  if (failed) return `${failed[1]} 个序列失败`;
  const fr = /^([A-Z0-9]+): unexpected FRED metadata$/.exec(message);
  if (fr) return `${fr[1]}：FRED 元数据异常`;
  const empty = /^([A-Z0-9]+): no observations$/.exec(message);
  if (empty) return `${empty[1]}：没有可用观测`;
  if (message === "Bond tape response was not recognized") return "无法识别债券成交响应";
  return fixedIncomeNotice(message, language);
}

/** Spread history empty label (`No history for {label}`) without altering chart series labels. */
export function fixedIncomeHistoryEmpty(label: string, language: AppLanguage = getLanguage()): string {
  return fixedIncomeTemplate("No history for {label}", { label }, language);
}

/** A contract month as the Fixed Income desks name it (`2031年12月`). */
export function fixedIncomeContractMonth(maturity: string | null, english: string, language: AppLanguage = getLanguage()): string {
  if (language !== "zh-CN" || !maturity) return english;
  const date = new Date(`${maturity}T00:00:00Z`);
  return Number.isNaN(date.getTime()) ? english : `${date.getUTCFullYear()}年${date.getUTCMonth() + 1}月`;
}

/** ISO stays the stored/exported form; the Simplified Chinese detail may read it as a date. */
export function fixedIncomeDate(value: string, language: AppLanguage = getLanguage()): string {
  if (language !== "zh-CN" || !/^\d{4}-\d{2}-\d{2}/.test(value)) return value;
  return formatShortDate(value, { year: "numeric", day: "numeric", utc: true, language });
}

/** Partial-day wording from the raw prints and clock, leaving model defaults untouched. */
export function fixedIncomePartialDay(
  prints: number | null,
  raw: string,
  language: AppLanguage = getLanguage(),
): string {
  if (language !== "zh-CN") return raw;
  const clock = /last (.+)$/.exec(raw)?.[1];
  return [
    fixedIncomeText("so far", language),
    ...(prints == null ? [] : [fixedIncomeTemplate("{count} prints", { count: prints }, language)]),
    ...(clock ? [fixedIncomeTemplate("last {time}", { time: clock }, language)] : []),
  ].join("，");
}

/** A CDX spread percentile, including the price-inverted note. */
export function fixedIncomeSpreadRank(
  percentile: number | null,
  inverted: boolean,
  language: AppLanguage = getLanguage(),
): string {
  if (language !== "zh-CN") {
    const text = formatPercentileRank(percentile, "1Y");
    return inverted && percentile != null ? `${text}, price inverted` : text;
  }
  const rank = fixedIncomePercentile(percentile, "1Y", language);
  return inverted && percentile != null ? `${rank}（价格反向）` : rank;
}

export function fixedIncomeRecovery(percent: number, language: AppLanguage = getLanguage()): string {
  return language === "zh-CN" ? `回收率 ${percent}%` : `${percent}% recovery`;
}

export function fixedIncomeSovereignContractDetail(prints: number, reported: number, language: AppLanguage = getLanguage()): string {
  return language === "zh-CN"
    ? `${prints} 笔成交，其中 ${reported} 笔含利差`
    : `${prints} prints, ${reported} with spread`;
}

export function fixedIncomeSpreadEquivalentPercentile(label: string, language: AppLanguage = getLanguage()): string {
  return language === "zh-CN"
    ? `${label} 按等值利差计算的 1 年百分位`
    : `${label} pctl on spread eq`;
}

export function fixedIncomeSpreadEquivalentPercentileDetail(language: AppLanguage = getLanguage()): string {
  return language === "zh-CN" ? "按等值利差计算的 1 年百分位" : "pctl on spread eq";
}

export function fixedIncomeCreditBoardThrough(
  partial: boolean,
  changeDate: string | null,
  shownDate: string | null,
  language: AppLanguage = getLanguage(),
): string | undefined {
  if (!partial) return undefined;
  if (!changeDate || changeDate === shownDate) return fixedIncomeText("so far", language);
  return language === "zh-CN"
    ? `截至 ${fixedIncomeDate(changeDate, language)}`
    : `to ${changeDate}`;
}

/** Display wrapper for the model's Free-text `Not disclosed`/`Yes`/`No` values. */
export function fixedIncomeFactValueText(text: string, language: AppLanguage = getLanguage()): string {
  if (language !== "zh-CN") return text;
  const fixed = fixedIncomeText(text, language);
  if (fixed !== text) return fixed;
  const put = /^Put at (.+)%$/.exec(text);
  if (put) return fixedIncomeTemplate("Put at {percent}%", { percent: put[1]! }, language);
  return text;
}

export function fixedIncomeScreenSignal(signal: string, language: AppLanguage = getLanguage()): string {
  return fixedIncomeText(signal, language);
}

export function fixedIncomeQuoteMatch(mode: string, language: AppLanguage = getLanguage()): string {
  if (language !== "zh-CN") return mode;
  const match: Record<string, string> = {
    Exact: "精确匹配",
    "Whitespace normalized": "空白规范化",
    "Unicode and whitespace normalized": "Unicode 与空白规范化",
  };
  return fixedIncomeText(match[mode] ?? mode, language);
}

/** Client-generated covenant explanations; API sentences that do not match pass through. */
export function fixedIncomeCovenantReason(message: string, language: AppLanguage = getLanguage()): string {
  if (language !== "zh-CN" || !message) return message;
  let next = message;
  const replacements: Array<[RegExp, string]> = [
    [/No reported (.+?) to compare yet\./g, "尚无报告的 $1 可供比较。"],
    [/The filing doesn't say if exactly (.+?) passes\./g, "申报文件未说明正好 $1 时是否通过。"],
    [/Only tested once a trigger is met; the filing's trigger needs a read\./g, "只有在满足触发条件后才会测试；需审阅申报文件中的触发条件。"],
    [/The filing does not spell out how the ratio is adjusted\./g, "申报文件未明确说明该比率的调整方式。"],
    [/The reported figure is in other units than the limit\./g, "报告数值的单位与限值不一致。"],
    [/The reported figure is defined differently from the covenant's ratio\./g, "报告数值的定义与该契约比率不同。"],
    [/The latest comparable financials are over 190 days old\./g, "最近可比财务数据已超过 190 天。"],
    [/The comparable financials are dated in the future\./g, "可比财务数据的日期在未来。"],
    [/The reported period is not the covenant's test date\./g, "报告期间与契约测试日期不一致。"],
    [/Percentage headroom needs a limit above zero\./g, "计算百分比缓冲空间需要限值大于零。"],
    [/The (.+?) limit can step up to (.+?) after permitted acquisitions\./g, "在允许的收购后，$1 限值可分步上调至 $2。"],
    [/The (.+?) limit can step up to (.+?) under conditions in the filing\./g, "根据申报文件的条件，$1 限值可分步上调至 $2。"],
  ];
  for (const [pattern, replacement] of replacements) next = next.replace(pattern, replacement);
  return next;
}

export function fixedIncomeCovenantDetail(detail: string | undefined, language: AppLanguage = getLanguage()): string | undefined {
  if (!detail || language !== "zh-CN") return detail;
  return detail
    .split(", ")
    .map((part) => part === "strict" ? fixedIncomeText("strict", language)
      : part === "maximum" ? fixedIncomeText("maximum", language)
        : part === "minimum" ? fixedIncomeText("minimum", language)
          : part)
    .join("，");
}

export function fixedIncomePeriodEnd(date: string, language: AppLanguage = getLanguage()): string {
  return fixedIncomeTemplate("period end {date}", { date }, language);
}

export function fixedIncomeCharsRange(from: number, to: number, languageTag: string, language: AppLanguage = getLanguage()): string {
  return fixedIncomeTemplate("chars {from}–{to} · {language}", { from, to, language: languageTag }, language);
}

export function fixedIncomeTrackedSince(form: string, date: string, language: AppLanguage = getLanguage()): string {
  return fixedIncomeTemplate("Tracked since the {form} filed {date}.", { form, date: fixedIncomeDate(date, language) }, language);
}

export function fixedIncomeDebtPercentShare(percent: string, language: AppLanguage = getLanguage()): string {
  return fixedIncomeTemplate("{percent} of total", { percent }, language);
}

export function fixedIncomeDebtFiled(date: string, language: AppLanguage = getLanguage()): string {
  return fixedIncomeTemplate("filed {date}", { date }, language);
}

export function fixedIncomeDebtPeriod(start: string, end: string, language: AppLanguage = getLanguage()): string {
  return fixedIncomeTemplate("{start} to {end}", { start, end }, language);
}

export function fixedIncomeDebtMetricCaption(raw: string, language: AppLanguage = getLanguage()): string {
  if (language !== "zh-CN") return raw;
  const match = /^(.+) pctl 10Y(?: · (.*))?$/.exec(raw);
  if (!match) return raw;
  const rank = match[1]!.replace(/—$/, "—");
  return `${rank} · 10年百分位${match[2] ? ` · ${match[2]}` : ""}`;
}

export function fixedIncomeDebtBandScale(raw: string, language: AppLanguage = getLanguage()): string {
  if (language !== "zh-CN") return raw;
  const match = /^(.+) (billions|millions|thousands)(, scale not stated)?$/.exec(raw);
  if (match) {
    const units: Record<string, string> = { billions: "十亿", millions: "百万", thousands: "千" };
    return `${match[1]} ${units[match[2]!]!}${match[3] ? "，未注明单位量级" : ""}`;
  }
  return raw.replace(/, scale not stated$/, "，未注明单位量级");
}

export function fixedIncomeDebtCostText(raw: string | null | undefined, language: AppLanguage = getLanguage()): string | undefined {
  if (!raw || language !== "zh-CN") return raw ?? undefined;
  const exact: Record<string, string> = {
    "no annual interest expense reported": "未报告年度利息费用",
    "partial principal schedule": "本金表部分",
    "no schedule a year earlier to average": "没有一年前的计划可用于平均",
    "no principal to average": "没有可平均的本金",
  };
  if (exact[raw]) return exact[raw]!;
  const partialAt = /^partial principal schedule at (.+)$/.exec(raw);
  if (partialAt) return `${partialAt[1]} 的本金表部分`;
  const average = /^Interest over average principal since (.+)$/.exec(raw);
  if (average) return `自 ${average[1]} 起按平均本金计算的利息`;
  return fixedIncomeText(raw, language);
}

export function fixedIncomeDebtStandard(raw: string | null | undefined, language: AppLanguage = getLanguage()): string | undefined {
  if (!raw) return raw ?? undefined;
  if (language === "zh-CN" && raw === "China CAS") return "中国企业会计准则";
  return raw;
}

export function fixedIncomeAuctionViewLabel(view: "after" | "upcoming" | "results", language: AppLanguage = getLanguage()): string {
  return fixedIncomeText(view === "after" ? "After" : view === "upcoming" ? "Upcoming" : "Results", language);
}

export function fixedIncomeAuctionSearchPlaceholder(market: "us" | "hk", language: AppLanguage = getLanguage()): string | [string, string] {
  if (language !== "zh-CN") {
    return market === "hk" ? ["paper, 10Y, issue, or date", "search"] : "type, 10Y, CUSIP, or date";
  }
  return market === "hk" ? ["债券类型、10Y、发行编号或日期", "搜索"] : "类型、10Y、CUSIP 或日期";
}

export function fixedIncomeAuctionRateLabel(label: string, language: AppLanguage = getLanguage()): string {
  return fixedIncomeText(label, language);
}

export function fixedIncomeAuctionPercentileLabel(label: string, language: AppLanguage = getLanguage()): string {
  return language === "zh-CN" ? `${fixedIncomeText(label, language)} · 百分位` : `${label} pctl`;
}

export function fixedIncomeAuctionYieldMoveLabel(tenor: string, sessions: number, language: AppLanguage = getLanguage()): string {
  return language === "zh-CN" ? `${tenor} 收益率 +${sessions} 日` : `${tenor} yield +${sessions}d`;
}

export function fixedIncomeAuctionHKIssued(dateText: string, language: AppLanguage = getLanguage()): string {
  return language === "zh-CN" ? `发行日 ${dateText}` : `issued ${dateText}`;
}

export function fixedIncomeAuctionHKReopening(term: string, language: AppLanguage = getLanguage()): string {
  return language === "zh-CN" ? `${term} 债券续发` : `re-opening of a ${term} issue`;
}

export function fixedIncomeHKDate(date: string, language: AppLanguage = getLanguage(), showYear = true): string {
  if (date.length === 7) {
    const [year, month] = date.split("-");
    if (language === "zh-CN") return showYear ? `${year}年${Number(month)}月` : `${Number(month)}月`;
    const monthName = new Intl.DateTimeFormat("en-US", { month: "short", timeZone: "UTC" });
    const value = new Date(`${date}-01T00:00:00Z`);
    if (!Number.isFinite(value.getTime())) return date;
    return showYear ? `${monthName.format(value)} ${year}` : monthName.format(value);
  }
  if (language === "zh-CN") {
    return formatShortDate(date, { year: showYear ? "numeric" : false, day: "numeric", utc: true, language });
  }
  return formatShortDate(date, { year: showYear ? "numeric" : false, day: "numeric", utc: true, fallback: date });
}

export function fixedIncomeTraceSearchPlaceholder(language: AppLanguage = getLanguage()): string {
  return language === "zh-CN" ? "发行人、代码或 CUSIP" : "issuer, symbol or CUSIP";
}

export function fixedIncomeTraceTruncated(language: AppLanguage = getLanguage()): string {
  return language === "zh-CN" ? "仅显示最近成交优先的前 100 只债券。" : "First 100 issues, newest last sale first.";
}

export function fixedIncomeTraceNoPrints(
  query: { text: string },
  tradeDate: string | null,
  issuer: { name: string } | null,
  language: AppLanguage = getLanguage(),
): string {
  if (language !== "zh-CN") {
    const asked = issuer ? `${query.text} or ${issuer.name}` : query.text;
    return tradeDate ? `No prints for ${asked} on ${tradeDate}.` : `No prints for ${asked}.`;
  }
  const asked = issuer ? `${query.text} 或 ${issuer.name}` : query.text;
  return tradeDate ? `${asked} 在 ${fixedIncomeDate(tradeDate, language)} 暂无成交记录。` : `${asked} 暂无成交记录。`;
}

export function fixedIncomeTraceIssuerFallback(
  query: { text: string },
  issuer: { linked?: boolean; issuing?: boolean; company: string; name: string },
  language: AppLanguage = getLanguage(),
): string {
  if (language !== "zh-CN") {
    if (issuer.linked) return `Showing the bonds linked to ${issuer.company}.`;
    if (issuer.issuing) return `Showing the bonds of ${issuer.company}, which issues ${query.text}'s debt.`;
    return `Showing bonds for ${issuer.name} (${issuer.company}): none trade under ${query.text}.`;
  }
  if (issuer.linked) return `正在显示与 ${issuer.company} 关联的债券。`;
  if (issuer.issuing) return `正在显示 ${issuer.company} 的债券，其为 ${query.text} 的债务发行人。`;
  return `正在显示 ${issuer.name}（${issuer.company}）的债券：${query.text} 名下暂无成交。`;
}

export function fixedIncomeTraceHistoryRefusal(raw: string | null | undefined, language: AppLanguage = getLanguage()): string | null {
  if (!raw) return raw ?? null;
  if (language !== "zh-CN") return raw;
  if (raw === "Kept price history needs Gloom Pro.") return "保留价格历史需要 Gloom Pro。";
  if (raw === "No kept price history for this bond.") return "该债券暂无保留价格历史。";
  return raw;
}

export function fixedIncomeTraceNoHistory(
  keptSince: string | null,
  backfillPending: boolean,
  language: AppLanguage = getLanguage(),
): string | null {
  if (!backfillPending && !keptSince) return null;
  if (language !== "zh-CN") {
    return backfillPending
      ? "No kept prints yet; the source's earlier prints are still being read."
      : `No kept prints since ${keptSince}.`;
  }
  return backfillPending
    ? "尚无保留成交；正在读取来源更早的成交记录。"
    : `自 ${keptSince} 起无保留成交。`;
}

export function fixedIncomeTraceNoKeptPrints(language: AppLanguage = getLanguage()): string {
  return language === "zh-CN" ? "暂无保留成交。" : "No kept prints.";
}

export function fixedIncomeTraceSide(side: "buy" | "sell" | string | null | undefined, language: AppLanguage = getLanguage()): string {
  if (language !== "zh-CN") return side === "buy" ? "Buy" : side === "sell" ? "Sell" : "—";
  return side === "buy" ? "买入" : side === "sell" ? "卖出" : "—";
}

export function fixedIncomeCashLineLabel(label: string, language: AppLanguage = getLanguage()): string {
  return fixedIncomeText(label, language);
}

export function fixedIncomeSourceNotice(
  label: string,
  hasData: boolean,
  error: string,
  language: AppLanguage = getLanguage(),
): string {
  const name = fixedIncomeText(label, language);
  if (language !== "zh-CN") return `${label} ${hasData ? "refresh failed; showing saved data" : "unavailable"}: ${error}`;
  return `${name}${hasData ? "刷新失败，现显示已保存的数据" : "不可用"}：${fixedIncomeError(error, language)}`;
}

export function fixedIncomeDealerHistoryUnavailable(label: string, error: string, language: AppLanguage = getLanguage()): string {
  const name = fixedIncomeText(label, language);
  return language === "zh-CN"
    ? `${name} 历史数据不可用：${fixedIncomeError(error, language)}`
    : `History for ${label} is unavailable: ${error}`;
}

export function fixedIncomeDealerRowLabel(label: string, language: AppLanguage = getLanguage()): string {
  if (language !== "zh-CN") return label;
  const fails = /^(.+), fails to (deliver|receive)$/.exec(label);
  if (fails) {
    return fixedIncomeTemplate(
      fails[2] === "deliver" ? "{label}, fails to deliver" : "{label}, fails to receive",
      { label: fixedIncomeText(fails[1]!, language) },
      language,
    );
  }
  return fixedIncomeText(label, language);
}
