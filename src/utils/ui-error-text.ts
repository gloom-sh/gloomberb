import { formatTemplate, getLanguage, t, tcInLanguage, type AppLanguage } from "../i18n";
import { sentenceReader } from "../i18n/sentences";
import { localizeAmbiguousNumberMessage } from "./decimal-comma";

const NEWS_SOURCE_FAILURE = /(\d+) of (\d+) news sources unavailable\./g;
const RSS_FEED_FAILURE = /(\d+) of (\d+) RSS feeds unavailable\./g;
const COMPARE_TICKERS = /You can compare up to (\d+) tickers\./g;
const PANE_TICKERS = /This pane accepts up to (\d+) tickers\./g;

/** Errors that can share a status line with another source failure. */
const KNOWN_ERROR_SENTENCES = [
  "Story detail unavailable.",
  "Story detail identity mismatch.",
  "The earnings calendar is not available yet.",
  "Earnings history is not available yet.",
  "The server returned an invalid earnings calendar",
  "The server returned an invalid earnings history",
  "Gloom Cloud is off. Turn it on in Plugins to load this.",
] as const;

/** What a chart's series field and its settings answer, with what was typed in place; `rest` is a sentence of its own. */
const readChartError = sentenceReader([
  'Invalid chart series "{text}": no series between its separators. {rest}',
  'Invalid chart series "{text}". That is a Bloomberg code: write it {code}. {rest}',
  'Invalid chart series "{text}". That is a Bloomberg security: write the ticker alone (AAPL), or with its exchange (AAPL:NASDAQ). {rest}',
  'Invalid chart series "{text}". {code} reads as a currency pair: write it {pair}, or separate tickers with commas. {rest}',
  'Invalid chart series "{text}". Separate series with commas: {list}. {rest}',
  'Invalid chart series "{text}". {rest}',
  "Charts support up to {count} base series.",
  "Charts support up to {count} base series; {name} draws {lines}.",
  '"{text}" divides inside the formula. Divide the whole formula in brackets by a number or a series, as in {example}; chart a ratio of two series as A / B on its own.',
  '"{text}" is not a series. Use {forms}.',
  "A formula charts on its own, not in a list: chart {formula} by itself.",
  'The brackets in "{text}" do not pair up.',
  "Brackets go around the whole formula only, then divide or multiply it: {examples}.",
  'Expected a number or a series after "{before}", not "{text}".',
  'Expected a number or a series, not "{text}".',
  'Expected + or - after {before}, not "{text}".',
  'The formula ends with "{text}"; add the series it applies to.',
  "{text} is a number with no series: each term multiplies one series, such as {example}.",
  "{text} multiplies two series. Each term is one series times numbers, such as {example}.",
  "{text} appears twice. Write it once with its combined multiplier, such as {example}.",
  "{text} appears twice in the formula. Use each series once.",
  '"{text}" has no series to chart.',
  "Divide the whole formula in brackets by a number or a series, as in {example}.",
  "Divide the whole formula by a number or a series, such as {example} or {other}.",
  "Multiply the whole formula by a number or a series, such as {example} or {other}.",
  "Divide or multiply the whole formula in brackets, as in {example} or {other}.",
  'Unexpected "{text}" after the formula.',
  "A formula takes up to {count} series.",
  "Use a date as {formats}, such as {date}.",
  "Use a date as {formats}: {rest}.",
  "{text} is {first} or {second}; type {date} for {first} or {other} for {second}",
  'No series matching "{query}"',
]);

/**
 * Labels a known UI failure for Simplified Chinese. Raw provider messages and
 * every other language stay exactly as the caller supplied them.
 */
export function localizedUiError(text: string): string {
  return localizedUiErrorInLanguage(text, getLanguage());
}

/** Explicit-language form for pure display helpers and candidate probes. */
export function localizedUiErrorInLanguage(
  text: string,
  language: AppLanguage,
): string {
  if (!text || language !== "zh-CN") return text;
  const lookup = (value: string) => tcInLanguage(language, "", value);
  const fill = (template: string, params: Record<string, string | number>) => (
    formatTemplate(lookup(template), params)
  );
  const chartError = readChartError(text);
  if (chartError) {
    const { rest } = chartError.params;
    return fill(chartError.template, { ...chartError.params, ...(rest ? { rest: localizedUiErrorInLanguage(rest, language) } : {}) });
  }
  let next = text
    .replace(NEWS_SOURCE_FAILURE, (_match, failed: string, total: string) =>
      fill("{failed} of {total} news sources unavailable.", { failed: Number(failed), total: Number(total) }))
    .replace(RSS_FEED_FAILURE, (_match, failed: string, total: string) =>
      fill("{failed} of {total} RSS feeds unavailable.", { failed: Number(failed), total: Number(total) }))
    .replace(COMPARE_TICKERS, (_match, max: string) =>
      fill("You can compare up to {max} tickers.", { max: Number(max) }))
    .replace(PANE_TICKERS, (_match, maximum: string) =>
      fill("This pane accepts up to {maximum} tickers.", { maximum: Number(maximum) }));
  for (const sentence of KNOWN_ERROR_SENTENCES) next = next.split(sentence).join(lookup(sentence));
  next = localizeAmbiguousNumberMessage(next, language);
  next = localizeAlertClientError(next, language);
  next = localizeWorkflowClientError(next, language);
  return lookup(next);
}

/**
 * Client-owned command-bar workflow errors keep their original English text
 * in thrown errors and form state. Localize only the fixed wrapper here,
 * keeping quoted names, ticker input, paths and provider details untouched.
 */
function localizeWorkflowClientError(text: string, language: AppLanguage): string {
  let match: RegExpExecArray | null;
  if ((match = /^Unknown broker "(.+)"\.$/.exec(text))) return `未知券商“${match[1]}”。`;
  if ((match = /^Watchlist "(.+)" already exists\.$/.exec(text))) return `自选列表“${match[1]}”已存在。`;
  if ((match = /^Unknown pane template "(.+)"\.$/.exec(text))) return `未知面板模板“${match[1]}”。`;
  if ((match = /^Unknown pane "(.+)"\.$/.exec(text))) return `未知面板“${match[1]}”。`;
  if ((match = /^Can't create (.+) right now\.$/.exec(text))) return `当前无法创建 ${match[1]}。`;
  if ((match = /^No ticker match found for "(.+)"\.(?: (.+))?$/.exec(text))) {
    return `未找到“${match[1]}”的代码匹配。${match[2] ? ` ${match[2]}` : ""}`;
  }
  return text;
}

/**
 * Client-owned Alerts validation messages sit in a shared command parser that
 * also serves the CLI. Keep its English source untouched and localize only at
 * display time, preserving symbols, dates, numbers and raw provider suffixes.
 */
function localizeAlertClientError(text: string, language: AppLanguage): string {
  const lookup = (value: string) => tcInLanguage(language, "", value);
  const fill = (template: string, params: Record<string, string | number>) => (
    formatTemplate(tcInLanguage(language, "", template), params)
  );
  let match: RegExpExecArray | null;

  if ((match = /^A move is a percent from the previous close, above 0 and up to 100, not "(.+)"\.?$/.exec(text))) {
    return `涨跌幅是相对前收盘的百分比，范围大于 0 且不超过 100，不支持“${match[1]}”。`;
  }
  if ((match = /^An ATM IV level is in %, not vol points \("(.+)"\)\.?$/.exec(text))) {
    return `ATM IV 水平以 % 为单位，不能使用波动率点（“${match[1]}”）。`;
  }
  if ((match = /^A risk reversal is in vol points, not % \("(.+)"\)\.?$/.exec(text))) {
    return `风险逆转以波动率点为单位，不能使用 %（“${match[1]}”）。`;
  }
  if ((match = /^Name the benchmark of an RRG alert after it: (.+)\.$/.exec(text))) {
    return `请在 RRG 提醒名称后指定基准：${match[1]}。`;
  }
  if ((match = /^An RRG alert compares (.+) with another listing: (.+)\.$/.exec(text))) {
    return `${match[1]} 的 RRG 提醒需与另一上市标的比较：${match[2]}。`;
  }
  if ((match = /^A ratio alert takes above, below or crosses and a ratio: (.+)\.$/.exec(text))) {
    return `比率提醒需包含 above、below 或 crosses 以及比率：${match[1]}。`;
  }
  if ((match = /^A ratio alert divides one listing by another: (.+)\.$/.exec(text))) {
    return `比率提醒需用一个上市标的除以另一个：${match[1]}。`;
  }
  if ((match = /^A ratio alert takes a positive ratio: (.+)\.$/.exec(text))) {
    return `比率提醒的比率必须为正数：${match[1]}。`;
  }
  if ((match = /^(.+) is quoted in ([A-Z]{3}), not ([A-Z]{3})\. Set the target in ([A-Z]{3})\.(?: About (.+) \(([^()]+)\)\.)?$/.exec(text))) {
    const base = `${match[1]} 以 ${match[2]} 报价，不是 ${match[3]}。请以 ${match[2]} 设置目标价。`;
    return match[5] ? `${base}约为 ${match[5]}（${match[6]}）。` : base;
  }
  if ((match = /^Cannot verify the ([A-Z]{3}) target: the quote currency for (.+) is unavailable\.$/.exec(text))) {
    return `无法验证 ${match[1]} 目标价：${match[2]} 的报价币种不可用。`;
  }
  if ((match = /^(.+) trades in (.+); pence \(p\) only apply to London prices\.$/.exec(text))) {
    const currency = match[2] === "its own currency" ? "自身币种" : match[2];
    return `${match[1]} 以 ${currency} 交易；便士（p）仅适用于伦敦市场报价。`;
  }
  if ((match = /^(.+) is quoted in pounds \(GBP\), not pence: type (.+) for (.+)p\.$/.exec(text))) {
    return `${match[1]} 以英镑（GBP）报价，不使用便士：请输入 ${match[2]} 代替 ${match[3]}p。`;
  }
  if ((match = /^A target of (.+) is (more than 10 times|under 1\/10 of) (.+)'s last price of (.+)\. (.+)$/.exec(text))) {
    const relation = match[2] === "under 1/10 of" ? "低于" : "超过";
    const extent = match[2] === "under 1/10 of" ? "的十分之一" : "的 10 倍";
    const suffix = match[5] === "Check the price and the symbol." ? "请检查价格和代码。" : match[5];
    return `目标价 ${match[1]} ${relation} ${match[3]} 最新价 ${match[4]} ${extent}。${suffix}`;
  }
  if ((match = /^The quote for "(.+)" is stale\.$/.exec(text))) return `${match[1]} 的行情已过期。`;
  if ((match = /^No quote found for "(.+)"\.$/.exec(text))) return `未找到 ${match[1]} 的报价。`;
  if ((match = /^Alert price must be a number, got "(.+)"; type 81000 or 81k\.$/.exec(text))) {
    return `提醒价格必须为数字，收到“${match[1]}”；请输入 81000 或 81k。`;
  }
  if ((match = /^Waiting for the (\d{4}-\d{2}-\d{2}) (daily|weekly) close(?: of ([^.]+))?\.$/.exec(text))) {
    const close = match[2] === "weekly" ? "周收盘" : "日收盘";
    return match[3] ? `正在等待 ${match[3]} 于 ${match[1]} 的${close}。` : `正在等待 ${match[1]} 的${close}。`;
  }
  if ((match = /^Daily history is missing (\d{4}-\d{2}-\d{2})(?: for ([^.]+))?\.$/.exec(text))) {
    return match[2] ? `日线历史缺少 ${match[2]} 的 ${match[1]}。` : `日线历史缺少 ${match[1]}。`;
  }
  if ((match = /^No session before (\d{4}-\d{2}-\d{2})\.$/.exec(text))) return `在 ${match[1]} 之前没有交易时段。`;
  if ((match = /^No session in the week ending (\d{4}-\d{2}-\d{2})\.$/.exec(text))) return `截至 ${match[1]} 的一周没有交易时段。`;
  if ((match = /^Need (\d+) contiguous weekly closes\.$/.exec(text))) return `需要 ${match[1]} 个连续周收盘。`;
  if ((match = /^Completed daily history for ([^.]+) is required\.$/.exec(text))) return `需要 ${match[1]} 的完整日线历史。`;
  if ((match = /^Need (\d+) completed daily bars; only (\d+) available\.$/.exec(text))) {
    return `需要 ${match[1]} 根完整日线，目前仅有 ${match[2]} 根。`;
  }
  if ((match = /^Unexpected daily bar on (\d{4}-\d{2}-\d{2})\.$/.exec(text))) return `${match[1]} 出现了预期外的日线。`;
  if ((match = /^Earnings alerts follow US listings, such as CRWV or AAPL:NASDAQ\. (.+) is not one\.$/.exec(text))) {
    return `财报提醒仅适用于美股标的，例如 CRWV 或 AAPL:NASDAQ；${match[1]} 不在支持范围内。`;
  }
  if ((match = /^The economic calendar could not be loaded \((.+)\), so no alert was added\.$/.exec(text))) {
    return `无法加载经济日历（${match[1]}），未添加提醒。`;
  }
  if ((match = /^Earnings dates for (.+) could not be loaded \((.+)\), so no alert was added\. Check the symbol, or try again later\.$/.exec(text))) {
    return `无法加载 ${match[1]} 的财报日期（${match[2]}），未添加提醒。请检查代码，或稍后重试。`;
  }
  if ((match = /^The next (CPI release|FOMC decision) date could not be loaded \((.+)\), so no alert was added\.$/.exec(text))) {
    return `无法加载下一次${match[1] === "CPI release" ? " CPI 发布" : " FOMC 利率决议"}日期（${match[2]}），未添加提醒。`;
  }
  if ((match = /^The economic calendar lists no upcoming (.+), so no alert was added\.$/.exec(text))) {
    return `经济日历中没有即将到来的 ${match[1]}，未添加提醒。`;
  }
  if ((match = /^No upcoming earnings date is known for (.+), so no alert was added\.$/.exec(text))) {
    return `未知 ${match[1]} 的下一次财报日期，未添加提醒。`;
  }
  if ((match = /^No upcoming (CPI release|FOMC decision) date is known, so no alert was added\.$/.exec(text))) {
    return `未知下一次${match[1] === "CPI release" ? " CPI 发布" : " FOMC 利率决议"}日期，未添加提醒。`;
  }
  if ((match = /^Option chains cannot be read here to find (.+)\.$/.exec(text))) return `此处无法读取期权链以查找 ${match[1]}。`;
  if ((match = /^Not a benchmark listing: (.+)\.$/.exec(text))) return `基准标的无效：${match[1]}。`;
  if ((match = /^Compare (.+) with another listing\.$/.exec(text))) return `请将 ${match[1]} 与另一上市标的比较。`;
  if ((match = /^(.+) cannot be a benchmark: relative strength alerts compare two US listings\.$/.exec(text))) {
    return `${match[1]} 不能作为基准：相对强度提醒仅比较两个美股上市标的。`;
  }
  if ((match = /^A move is its own alert: (.+)$/.exec(text))) return `涨跌幅提醒是独立提醒：${match[1]}`;
  if ((match = /^A price level is its own alert: (.+)$/.exec(text))) return `价格提醒是独立提醒：${match[1]}`;
  if ((match = /^Not a live contract: (.+) expired on (\d{4}-\d{2}-\d{2})\. Its underlying's live expiries: (.+)$/.exec(text))) {
    return `合约已失效：${match[1]} 已于 ${match[2]} 到期。其标的的未到期合约：${match[3]}`;
  }
  if ((match = /^Use a valid OCC contract, such as (.+)\.$/.exec(text))) return `请输入有效的 OCC 合约，例如 ${match[1]}。`;
  if ((match = /^Option quotes for (.+) did not arrive within (\d+) s$/.exec(text))) {
    return fill("Option quotes for {symbol} did not arrive within {seconds} s", { symbol: match[1]!, seconds: Number(match[2]) });
  }
  if ((match = /^(?:OTC FX|Futures options) implied volatility is not served for (.+?)\.(?:\s+(.*))?$/.exec(text))) {
    const rawDetails = match[2] ?? "";
    let details = rawDetails
      .replace(
        / ?FXY options are listed ETF options, not spot FX\. Thin quotes may leave no usable 30-day IV reading\./g,
        lookup("FXY options are listed ETF options, not spot FX. Thin quotes may leave no usable 30-day IV reading."),
      )
      .replace(
        / ?([A-Z0-9.-]+) is a listed fund; its options do not measure IV on ([^.]+)\./g,
        "$1 是上市基金；其期权不能衡量 $2 的隐含波动率。",
      )
      .replace(
        / ?Inspect with gloom fn OVDV ([A-Z0-9.-]+) or gloom options ([A-Z0-9.-]+)\./g,
        "请使用 gloom fn OVDV $1 或 gloom options $2 检查。",
      )
      .replace(
        "IV level rules use supported listed options, not futures options.",
        lookup("IV level rules use supported listed options, not futures options."),
      );
    if (details !== rawDetails) details = details.trim();
    return `不提供 ${match[1]} 的${text.startsWith("OTC FX") ? "场外外汇" : "期货期权"}隐含波动率。${details}`;
  }
  if ((match = /^Saved (price|valuation and technical|relative strength|move) alerts could not be read: (.+)$/.exec(text))) {
    const kind = { price: "价位", "valuation and technical": "估值与技术指标", "relative strength": "相对强度", move: "涨跌幅" }[match[1]!]!;
    return `无法读取已保存的${kind}提醒：${match[2]}`;
  }
  if ((match = /^Saved (price|valuation and technical|relative strength|move) alerts contain an unreadable entry\. Original data has been kept\.$/.exec(text))) {
    const kind = { price: "价位", "valuation and technical": "估值与技术指标", "relative strength": "相对强度", move: "涨跌幅" }[match[1]!]!;
    return `已保存的${kind}提醒包含无法读取的条目，已保留原始数据。`;
  }
  if (text === "Saved alerts contain a rule in the wrong list. Original data has been kept.") {
    return "已保存的提醒包含位于错误列表的规则，已保留原始数据。";
  }
  return text;
}

/**
 * Existing EmptyState callers already pass text through `t()` in every
 * language. Keep that behavior outside zh-CN and add the dynamic zh-CN forms.
 */
export function translatedUiError(text: string): string {
  return getLanguage() === "zh-CN" ? localizedUiError(text) : t(text);
}
