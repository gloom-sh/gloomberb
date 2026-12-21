const root = process.env.CANDIDATE_WORKTREE!;
const outFile = process.env.OUT_FILE!;
const {
  formatCountdown,
  formatDetailDate,
  formatFilingDate,
  formatMonthYear,
  formatRelativeAge,
  formatRelativeTime,
  formatShortDate,
  formatTimeAgo,
  formatWeekdayDay,
} = await import(`${root}/src/utils/datetime-format.ts`);
const { formatDayTime } = await import(`${root}/src/utils/day-format.ts`);
const {
  formatReaderDayTime,
  formatReaderSeconds,
  formatReaderSpan,
  formatReaderTime,
  formatReaderStamp,
  readerZoneLabel,
  setReaderClockZone,
} = await import(`${root}/src/utils/utc-time.ts`);
const {
  changeBasisJson,
  changeBasisLabel,
  changeBasisNote,
  combinedChangeBasisLabel,
  dayMoveBasisLabel,
} = await import(`${root}/src/market-data/market/change-basis.ts`);
const { getLanguage, setLanguage, t, tf } = await import(`${root}/src/i18n/index.ts`);
const { formatDisclosureFullLocalTime, formatDisclosureLocalTime } = await import(`${root}/src/plugins/builtin/filings/disclosures/model.ts`);

const checks: Array<{ name: string; ok: boolean; actual?: unknown; expected?: unknown }> = [];
function check(name: string, actual: unknown, expected: unknown) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  checks.push({ name, ok, actual, ...(ok ? {} : { expected }) });
}
const date = "2026-12-18T04:05:00Z";
const now = Date.parse("2026-12-18T05:05:00Z");
const previous = getLanguage();
setReaderClockZone("UTC");
try {
  setLanguage("zh-CN");
  check("zhcn.short-full", formatShortDate(date), "2026年12月18日");
  check("zhcn.short-no-year", formatShortDate(date, { year: false }), "12月18日");
  check("zhcn.weekday", formatWeekdayDay(date), "周五 12月18日");
  check("zhcn.month-year-prose", formatMonthYear("2026-03"), "2026年3月");
  check("zhcn.filing-iso", formatFilingDate("2026-12-18"), "2026-12-18");
  check("zhcn.day-time", formatDayTime(date, "UTC"), "2026年12月18日 04:05");
  check("zhcn.reader-day-time", formatReaderDayTime({ time: Date.parse(date), dateOnly: false }, now), "周五 12月18日 04:05");
  check("zhcn.relative-time", formatRelativeTime(date, now), "1小时");
  check("zhcn.relative-age", formatRelativeAge(now - 3 * 3600000, now), "3小时前");
  check("zhcn.countdown", formatCountdown(25 * 60000), "25分钟后");
  check("zhcn.never", formatRelativeAge(undefined, now), "从未");
  check("zhcn.time-ago-recent", formatTimeAgo(new Date(Date.now() - 5 * 60000), { short: true }), "5分钟");
  check("zhcn.machine-reader-time-iso", formatReaderTime(Date.parse(date)), "2026-12-18 04:05 UTC");
  check("zhcn.machine-reader-seconds-iso", formatReaderSeconds(Date.parse(date)), "2026-12-18 04:05:00 UTC");
  check("zhcn.machine-reader-span-iso", formatReaderSpan(Date.parse("2026-12-18T04:05:00Z"), Date.parse("2026-12-18T05:35:00Z")), "2026-12-18 04:05–05:35 UTC");

  setLanguage("zh-TW");
  check("zhtw.weekday", formatWeekdayDay(date), "週五 12月18日");
  check("zhtw.relative-age", formatRelativeAge(now - 5 * 60000, now), "5分鐘前");
  check("zhtw.countdown", formatCountdown(25 * 60000), "25分鐘後");
  check("zhtw.countdown-hours", formatCountdown(125 * 60000), "2小時5分鐘後");
  check("zhtw.change-close", changeBasisLabel({ kind: "close", date: "2026-10-16" }, Date.parse("2026-10-21T01:30:00Z")), "較 週五 10月16日 收盤");
  setLanguage("zh-CN");

  check("zhcn.change-close", changeBasisLabel({ kind: "close", date: "2026-10-16" }, Date.parse("2026-10-21T01:30:00Z")), "较 周五 10月16日 收盘");
  check("zhcn.change-settle", changeBasisLabel({ kind: "settle", date: "2026-10-15" }, Date.parse("2026-10-21T01:30:00Z")), "较 周四 10月15日 结算价");
  check("zhcn.change-prev", changeBasisLabel({ kind: "previous close" }, now), "较前收盘");
  check("zhcn.change-mixed", combinedChangeBasisLabel([{ kind: "close", date: "2026-10-16" }, { kind: "close", date: "2026-10-15" }], Date.parse("2026-10-21T01:30:00Z")), "较多个收盘价");
  check("zhcn.change-session-ref", changeBasisLabel({ kind: "session reference", date: "2026-10-16" }, Date.parse("2026-10-21T01:30:00Z")), "较 周五 10月16日 参考价");
  check("zhcn.change-exdiv-ref", changeBasisLabel({ kind: "ex-dividend reference", date: "2026-10-16" }, Date.parse("2026-10-21T01:30:00Z")), "较 周五 10月16日 除息参考价");
  check("zhcn.change-utc-day", changeBasisLabel({ kind: "utc day", day: "2026-10-20" }, Date.parse("2026-10-21T01:30:00Z")), "自 周二 10月20日 UTC 00:00 起");
  check("zhcn.change-24h", changeBasisLabel({ kind: "24h" }, now), "近24小时");
  check("zhcn.daymove-post", dayMoveBasisLabel([{ kind: "close", date: "2026-10-16" }], ["POST"], { now: Date.parse("2026-10-21T01:30:00Z") }), "盘后 较 周五 10月16日 收盘");
  check("zhcn.daymove-pre", dayMoveBasisLabel([{ kind: "close", date: "2026-10-16" }], ["PRE"], { now: Date.parse("2026-10-21T01:30:00Z") }), "盘前 较 周五 10月16日 收盘");
  check("zhcn.daymove-mixed", dayMoveBasisLabel([{ kind: "close", date: "2026-10-16" }], ["PRE", "POST"], { now: Date.parse("2026-10-21T01:30:00Z") }), "多时段 较 周五 10月16日 收盘");
  check("zhcn.split-note", changeBasisNote({ kind: "close", date: "2026-10-16", split: { exDate: "2026-10-19", priceFactor: 1 / 3 } }, Date.parse("2026-10-21T01:30:00Z")), "3 拆 1，10月19日，收盘价已调整");
  check("zhcn.holiday-single-note", changeBasisNote({ kind: "close", date: "2026-10-16", venue: "HKEX", closed: ["2026-10-19"] }, Date.parse("2026-10-21T01:30:00Z")), "HKEX 于 周一 10月19日 休市（节假日）");
  check("zhcn.holiday-two-note", changeBasisNote({ kind: "close", date: "2026-10-16", venue: "HKEX", closed: ["2026-10-19", "2026-10-20"] }, Date.parse("2026-10-21T01:30:00Z")), "HKEX 于 周一 10月19日至周二 10月20日 休市（节假日）");

  // Time zone abbreviations stay canonical; the mapped Shanghai city should localize in Chinese.
  check("zhcn.zone-utc", formatDetailDate(date, "--", "UTC"), "2026年12月18日, 04:05 UTC");
  check("zhcn.zone-hkt", formatDetailDate(date, "--", "Asia/Hong_Kong"), "2026年12月18日, 12:05 HKT");
  check("zhcn.zone-sgt", formatDetailDate(date, "--", "Asia/Singapore"), "2026年12月18日, 12:05 SGT");
  check("zhcn.zone-et", formatDetailDate(date, "--", "America/New_York"), "2026年12月17日, 23:05 ET");
  setReaderClockZone("Asia/Shanghai");
  check("zhcn.reader-zone-city", readerZoneLabel(Date.parse(date)), "上海");
  check("zhcn.detail-zone-city", formatDetailDate(date), "2026年12月18日, 12:05 上海");
  check("zhcn.reader-stamp-zone-city", formatReaderStamp(Date.parse(date), now), "12:05 上海");
  setReaderClockZone("UTC");

  // Disclosure date formatting used by DISC list and detail.
  const disclosure = { publishedAt: "2026-11-27T06:30:00Z", marketTimezone: "Asia/Tokyo", datePrecision: "minute", country: "JP" };
  check("zhcn.disclosure-list-date", formatDisclosureLocalTime(disclosure, new Date("2026-11-27T16:00:00Z")), "11-27 15:30");
  check("zhcn.disclosure-detail-date", formatDisclosureFullLocalTime(disclosure), "2026-11-27 15:30 JST");
  setLanguage("zh-TW");
  check("zhtw.disclosure-detail-date", formatDisclosureFullLocalTime(disclosure), "2026年11月27日 15:30 JST");
  setLanguage("zh-CN");

  // Real portfolio status branch using the exported resolver with a minimal broker account snapshot.
  setReaderClockZone("Asia/Shanghai");
  const { resolvePortfolioAccountState } = await import(`${root}/src/plugins/builtin/portfolio/portfolio-list/summary/index.tsx`);
  const portfolio = { id: "pf:1", name: "Cloud book", currency: "CNY", brokerInstanceId: "b1" } as any;
  const state = { config: { brokerInstances: [{ id: "b1", brokerType: "ibkr", label: "IBKR" }], portfolios: [portfolio] }, brokerAccounts: { b1: [] } } as any;
  const cloudState = { ...state, brokerAccounts: { b1: [{ accountId: "1", name: "Cloud book", source: "cloud", updatedAt: Date.parse("2026-12-17T01:30:00Z") }] } };
  const flexState = { ...state, brokerAccounts: { b1: [{ accountId: "1", name: "Cloud book", source: "flex", asOfDate: "2026-12-17" }] } };
  setLanguage("zh-CN");
  check("zhcn.portfolio-cloud-status", resolvePortfolioAccountState(portfolio, cloudState, { status: null, accounts: [] } as any)?.sourceLabel, "已同步 12月17日");
  check("zhcn.portfolio-flex-status", resolvePortfolioAccountState(portfolio, flexState, { status: null, accounts: [] } as any)?.sourceLabel, "Flex 12月17日");
  setLanguage("zh-TW");
  check("zhtw.portfolio-cloud-status", resolvePortfolioAccountState(portfolio, cloudState, { status: null, accounts: [] } as any)?.sourceLabel, "已同步 12月17日");
  check("zhtw.portfolio-flex-status", resolvePortfolioAccountState(portfolio, flexState, { status: null, accounts: [] } as any)?.sourceLabel, "Flex 12月17日");
  setLanguage("zh-CN");
  setReaderClockZone("UTC");

  // Status dictionaries consumed by PR-1 surfaces.
  check("zhcn.status-price-as-of", t("price as of"), "价格截至");
  check("zhcn.status-stale", t("Stale price"), "价格已过期");
  check("zhcn.status-unknown-time", t("Reference price time unavailable"), "参考价格时间不可用");
  check("zhcn.status-synced", t("Synced"), "已同步");
  check("zhcn.status-synced-time", tf("Synced {time}", { time: "09:30" }), "已同步 09:30");
  check("zhcn.status-synced-date", tf("Synced {date}", { date: "12月18日" }), "已同步 12月18日");
  check("zhcn.status-flex-date", tf("Flex {date}", { date: "12月17日" }), "Flex 12月17日");
  setLanguage("zh-TW");
  check("zhtw.status-price-as-of", t("price as of"), "價格截至");
  check("zhtw.status-stale", t("Stale price"), "價格已過期");
  check("zhtw.status-unknown-time", t("Reference price time unavailable"), "參考價格時間不可用");
  setLanguage("zh-CN");

  // Machine-facing JSON keeps raw fields and ISO dates; display label follows selected language.
  const jsonValue = changeBasisJson({ kind: "close", date: "2026-10-16", venue: "HKEX", closed: ["2026-10-19"] }, Date.parse("2026-10-21T01:30:00Z"));
  check("zhcn.change-json-kind", jsonValue?.kind, "close");
  check("zhcn.change-json-date-raw", jsonValue?.date, "2026-10-16");
  check("zhcn.change-json-closed-raw", jsonValue?.closed, ["2026-10-19"]);

  setLanguage("en");
  check("en.short", formatShortDate(date), "18 Dec 2026");
  check("en.change-close", changeBasisLabel({ kind: "close", date: "2026-10-16" }, Date.parse("2026-10-21T01:30:00Z")), "vs Fri 16 Oct close");
  check("en.relative-age", formatRelativeAge(now - 3 * 3600000, now), "3h ago");
  check("en.countdown", formatCountdown(25 * 60000), "in 25m");
} finally {
  setLanguage(previous);
}
const failed = checks.filter((item) => !item.ok);
await Bun.write(outFile, JSON.stringify({ checks: checks.length, passed: checks.length - failed.length, failed, results: checks }, null, 2) + "\n");
console.log(`PR-1 probe ${checks.length - failed.length}/${checks.length} passed`);
for (const item of failed) console.log("FAIL", item.name, JSON.stringify(item.actual), "expected", JSON.stringify(item.expected));
