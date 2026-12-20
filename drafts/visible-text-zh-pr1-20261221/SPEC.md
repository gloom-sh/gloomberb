# PR-1 规格：共享日期、时间与涨跌基准本地化

## 1. 目标与边界

本 PR 只处理共享日期/时间格式化与涨跌基准，不补业务词典，不改财报单位、不补繁体业务页面。对应审计条目为 T-01、T-02、T-03，共 3 个顶层条目（P1 2 项、P2 1 项）。实现目标是让所有共享显示函数在 zh-CN、zh-TW 下输出自然中文，同时保持 en 及其他语言、CLI/headless、CSV/JSON 与机器导出的稳定格式。

**范围：**

- 日期、星期、月份、相对时间与倒计时。
- `vs ... close`、`vs ... settle`、`vs prev close`、`vs mixed closes`、参考价、UTC 日、24 小时。
- 盘前/盘后/夜盘/延长时段与多时段前缀。
- 同步状态、Flex 状态、`price as of`、过期价格、未知参考时间。
- 运行时语言切换与格式化器缓存。

**不在范围：**

- PR-2/PR-3 的业务词典（P&L、Valuation、Filing、Results 等）。
- PR-6/PR-7 的繁体业务页面词典补全。
- 货币符号/金额精度/中文万、亿、萬、億、萬億的既有单位规则。
- 时区配置语义、交易所日历、交易日计算、DRI/财报数值计算。
- 公告正文、来源标题、法定名称、证券原名与 provider 原始错误文本。

## 2. 基线与证据

- 官方 `origin/main`：`ed50fe9e1ab96835f60ee03669a8c46b54a2088c`，2026-12-20 18:43:39 +08:00。
- 复用审计：`drafts/visible-text-zh-audit-20261221/README.md`、`findings.json`、`current-main/`、`scripts/`。
- 当前捕获：`overview-600519-zh-CN.txt`、`overview-600519-zh-TW.txt`、`portfolio-zh-CN.txt`、`portfolio-zh-TW.txt`、`dvd-zh-CN.txt`、`dvd-zh-TW.txt`、`fa-zh-TW.txt`、`disclosure-detail-zh-CN.txt`。
- 旧证据：`drafts/zh-user-journey-20261218/screens/`、`terminal/`、`README.md`、`findings.json`。
- 代码面：`datetime-format.ts`、`day-format.ts`、`utc-time.ts`、`change-basis.ts`、`quotes/time.ts`、`since-last-visit/model.ts` 与多个 UI/CLI 调用点。直接日期格式化调用点约 428 处，属于共享重构，风险高于单页词典补全。
- 本轮仅整理规格，没有修改产品源码。

## 3. 期望输出

### 3.1 日期与星期

| 语境 | zh-CN | zh-TW | en | 说明 |
|---|---|---|---|---|
| 完整日期（正文/页脚） | `2026年12月18日` | `2026年12月18日` | `18 Dec 2026` | 不用 `18 Dec` 英文月份 |
| 短日期（同年/紧凑正文） | `12月18日` | `12月18日` | `18 Dec` | 年份只在跨年或显式需要时显示 |
| 星期 + 日期 | `周五 12月18日` | `週五 12月18日` | `Fri 18 Dec` | 周一至周日 / 週一至週日 |
| 月份/年份（正文） | `2026年3月` | `2026年3月` | `Mar 2026` | 图表密集轴可用 `2026-03` |
| 密集财报/表格日期 | `2026-12-18` | `2026-12-18` | `2026-12-18` 或既有英文格式 | 表格与导出使用 ISO，宽度稳定 |
| 公告/申报日期列 | `2026-12-18` | `2026-12-18` | `18 Dec 2026` | 保留 ISO value，显示用 table mode |
| 相对日期 | `昨天 16:05`、`周三 16:05` | `昨天 16:05`、`週三 16:05` | `yesterday 16:05`、`Wed 16:05` | 保留时钟与存储 epoch |
| 相对年龄 | `刚刚`、`5分钟前`、`3小时前`、`2天前`、`从未`、`未知` | `剛剛`、`5分鐘前`、`3小時前`、`2天前`、`從未`、`未知` | `just now`、`5m ago`、`3h ago`、`2d ago`、`never`、`unknown` | 紧凑列可用 `5分`/`3時`/`2天` 并做宽度回归 |
| 倒计时 | `不到1分钟后`、`25分钟后`、`3小时20分钟后` | `不到1分鐘後`、`25分鐘後`、`3小時20分鐘後` | `in <1m`、`in 25m`、`in 3h 20m` | 财报电话会/经济日历 |

### 3.2 涨跌基准与状态

| 源文本/条件 | zh-CN | zh-TW | 备注 |
|---|---|---|---|
| `vs {date} close` | `较 {date} 收盘` | `較 {date} 收盤` | `{date}` 使用 T-01 本地化日期 |
| `vs {date} settle` | `较 {date} 结算价` | `較 {date} 結算價` | 期货结算价语义保留 |
| `vs prev close` | `较前收盘` | `較前收盤` | 不伪造日期 |
| `vs mixed closes` | `较多个收盘价` | `較多個收盤價` | 跨市场混合基准 |
| `vs {date} session reference` | `较 {date} 参考价` | `較 {date} 參考價` | TWSE 等参考价 |
| `vs {date} ex-dividend reference` | `较 {date} 除息参考价` | `較 {date} 除息參考價` | 除息参考价 |
| `since 00:00 UTC` | `自 UTC 00:00 起` | `自 UTC 00:00 起` | UTC 缩写保留 |
| `since {date} 00:00 UTC` | `自 {date} UTC 00:00 起` | `自 {date} UTC 00:00 起` | 日期遵循 T-01 |
| `24h` | `近24小时` | `近24小時` | 相对窗口 |
| `AH/PM/EXT vs ... close` | `盘后/盘前/多时段较 ... 收盘` | `盤後/盤前/多時段較 ... 收盤` | LAST 单元格的 `AH`/`PM` 紧凑标记可保留 |
| `Synced {date/time}` | `已同步 {date/time}` | `已同步 {date/time}` | Flex 品牌保留 |
| `Flex {date}` | `Flex {date}` | `Flex {date}` | 不翻译品牌 |
| `price as of {date/time}` | `价格截至 {date/time}` | `價格截至 {date/time}` | 日期遵循 T-01 |
| `Stale price` | `价格已过期` | `價格已過期` | 状态提示 |
| `Reference price time unavailable` | `参考价格时间不可用` | `參考價格時間不可用` | 缺失时间提示 |
| `{date} close` | `{date} 收盘` | `{date} 收盤` | 收盘线/收盘价 |
| `3-for-1 split {date}, close adjusted` | `3 拆 1，{date}，收盘价已调整` | `3 拆 1，{date}，收盤價已調整` | 拆股说明 |
| `{venue} closed {span}, holiday(s)` | `{venue} 于 {span} 休市（节假日）` | `{venue} 於 {span} 休市（假日）` | 保留交易所与日期跨度 |

## 4. API 与实现约束

1. `datetime-format.ts` 的显示函数按 `getLanguage()` 选择 `zh-CN`、`zh-TW` 或 `en-US` 格式。所有 formatter cache key 必须包含语言，避免 `LANG` 运行时切换后继续使用旧缓存。
2. `formatShortDate` 保持现有 options 形状，增加中文日期输出；`formatMonthYear` 在正文用中文年月，在图表密集轴可用 `YYYY-MM`；`formatWeekdayDay` 输出中文星期；`formatFilingDate` 支持正文/表格两种显示模式，表格模式输出 ISO。
3. `day-format.ts` 的 `formatDay`/`formatDaysInText`/`formatDayTime` 面向显示；`dayFromText`、`isoDaysInText`、`isoFromDayText` 继续解析既有英文/ISO 文本，不能因为显示中文而破坏导出 round-trip。
4. `utc-time.ts` 只本地化显示型函数（`formatReaderDayTime`、`formatReaderWeekdayTime`、`formatReaderStamp`、`formatReaderMoment`、`formatUtcDayTime` 等）。`formatReaderTime`、`formatReaderSeconds`、`formatReaderSpan` 保持现有 ISO-like 输出，供 CLI/headless/报告/测试使用；需要中文正文的调用点改用显示函数。
5. `change-basis.ts` 生成可翻译的结构化标签。`sessionDay`/`closeDayLabel`/`changeBasisLabel`/`combinedChangeBasisLabel`/`dayMoveBasisLabel`/`changeBasisNote` 使用本地化日期与中文比较短语；保留 `kind`、日期、venue、settled 等结构化字段不变。
6. `formatTimeAgo`、`formatRelativeAge`、`formatRelativeTime`、`formatCountdown` 使用 `tf` 模板或 locale helper；保留 `now` 参数、fallback、`short` 选项和现有边界行为。
7. `since-last-visit/model.ts` 的 `formatVisitTime` 使用中文星期/月份和“昨天”；不改变 seenAt 存储值。
8. `portfolio-list/summary/index.tsx` 的 `Synced`/`Flex` 使用模板和本地化日期，`Flex` 品牌不翻译；`dividend-yield/pane.tsx` 的 `price as of`/`Stale price`/未知时间使用新状态键并消费本地化日期。
9. 保持 en/es/ja/ko 现有输出与测试；英文仍为 `18 Dec 2026`、`vs Thu 17 Dec close` 等。中文之外的 locale 不得因 cache key 或默认语言变化产生回归。

## 5. 格式与来源边界

### 5.1 财报密集表格

- 财报期间期末、SEC Filed 列、密集表格使用 `YYYY-MM-DD`，简繁一致，避免 `31 Dec 2025` 与 `2026-09-30` 混用。
- 财报数值单位继续使用现有中文万/亿/萬/億/萬億规则，PR-1 不修改金额精度、币种符号或 compact unit。
- 图表密集轴可用 `YYYY-MM`；正文、tooltip、页脚与概览使用 `2026年3月`/`12月18日`。

### 5.2 CSV/JSON/API/CLI

- CSV、JSON、API、CLI headless 与报告中的机器日期保持 ISO 或现有稳定格式，不写入中文日期字符串。
- `TickerTableCell.value`、`SecFilingItem.filingDate`、行情 `lastUpdated` 等原始字段不变。
- 需要本地化显示的地方使用 display formatter；需要导出/解析的地方使用 raw ISO 或 table mode。
- `formatReaderTime`/`formatReaderSeconds`/`formatReaderSpan` 的现有测试期望保持不变。

### 5.3 时区缩写与城市回退

- `UTC`、`HKT`、`SGT`、`CST`、`JST`、`ET`、`CET`、`CEST` 等缩写保持大写，不做意译。
- 已知缩写优先显示缩写；只有无缩写而回退到城市名时，才在中文中显示已映射城市名（如 `Shanghai` → `上海`）。未映射城市保留来源名称，避免误译。
- 不改变 `config timezone` 的 IANA ID、交易所时区与 UTC 换算。

### 5.4 来源保留边界

- 公告正文/标题、公司法定名称、证券原名、交易所/表格代码、新闻正文、提醒规则、用户自定义名称、provider 原始错误文本保持来源原文。
- 日期本地化只作用于客户端显示文本，来源时间戳与原始字符串不变。

## 6. 文件与测试入口

**预计修改文件：**

- `src/utils/datetime-format.ts`
- `src/utils/day-format.ts`
- `src/utils/utc-time.ts`
- `src/market-data/market/change-basis.ts`
- `src/market-data/quotes/time.ts`（检查 NAV 与已有 locale-aware 路径）
- `src/app/since-last-visit/model.ts`
- `src/plugins/builtin/portfolio/portfolio-list/summary/index.tsx`（同步/价格状态）
- `src/plugins/builtin/equities/dividend-yield/pane.tsx`（价格截至/过期状态）
- 视审计结果调整 `formatDay`/`formatFilingDate` 的密集表格调用点，保持导出 ISO。

**现有测试入口：**

- `bun test src/market-data/market/change-basis.test.ts`
- `bun test src/plugins/builtin/portfolio/portfolio-list/metrics.test.ts`
- `bun test src/cli/result.test.ts`
- `bun test src/plugins/builtin/filings/disclosures/model.test.ts`
- `bun test src/plugins/builtin/equities/ticker-detail/overview/quote-labels.test.ts`

**建议新增测试：**

- `src/utils/datetime-format.test.ts`：zh-CN/zh-TW/en 日期、星期、月份、相对时间、倒计时、缓存切换。
- `src/utils/day-format.test.ts`：`formatDay`/`formatDaysInText`/`formatDayTime` 与 `dayFromText`/`isoDaysInText` round-trip。
- `src/utils/utc-time.test.ts`：UTC/HKT/SGT/城市回退、`formatReaderDayTime` 与 `formatReaderTime` 边界。
- `src/market-data/market/change-basis.test.ts`：close/settle/prev/mixed/reference/UTC/24h/extended/notes 简繁输出。

**真实入口：**

- 使用 `drafts/visible-text-zh-audit-20261221/scripts/capture-current.ts` 与 `capture-extra.ts` 的隔离 Web 回放，检查 DES 600519、PF/WL、DVD、FA、DISC 的 zh-CN/zh-TW。
- TUI 用 tmux、独立 `GLOOMBERB_HOME`、`GLOOMBERB_NO_TELEMETRY=1 DO_NOT_TRACK=1` 检查概览、组合摘要与 DVD 页脚。

## 7. 验收矩阵

见 `acceptance.csv`，共 12 个案例（P1-A01 至 P1-A12）。至少覆盖：

- 日期/星期/月份/相对时间/倒计时简繁输出。
- 财报密集表格与 SEC 日期列的 ISO 边界。
- `vs ... close`、settle、prev、mixed、reference、UTC、24h、extended、split/holiday。
- 同步状态、Flex、价格截至、过期、未知时间。
- en/es/ja/ko 不回归。
- 运行时 `LANG` 切换不读旧缓存。
- 真实 Web 捕获与旧终端证据复核。

## 8. 风险与未验项

- **高爆炸半径**：约 428 处直接调用日期格式化函数，需逐类确认显示、表格、CLI、导出与解析用途，避免把中文日期写进导出或破坏 round-trip。
- **缓存**：`shortDateFormatters`、`zonedDayFormatters`、`detailDateFormatters`、`weekdayDayFormatters` 等必须包含语言；否则运行时切换会显示旧语言。
- **宽度**：中文日期/涨跌基准比英文短或长取决于语境，需检查 320–1800 宽度、窄终端、摘要行、表格列和截断。
- **语义**：mixed closes、prev close、settle、盘前/盘后/夜盘、UTC 日与 24h 不能互相合并。
- **未验项**：本轮只整理规格，尚未实现或运行新增测试；真实 Web 仅使用当前 `main` 捕获，未重拍全部宽度；TUI/Electrobun 原生未复跑；非中文 locale 回归需在实现后执行。
