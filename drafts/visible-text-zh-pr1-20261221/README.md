# PR-1 中文可见文本规格包（2026-12-21）

本目录包含 PR-1 的规格、修复清单、验收案例、源码实现记录和真实入口证据。PR-1 负责共享日期、时间与涨跌基准本地化，对应审计 T-01、T-02、T-03。PR-2/PR-3 的业务词典与 PR-6/PR-7 的繁体页面词典不在本目录范围。

## 基线

- 官方 `origin/main`：`ed50fe9e1ab96835f60ee03669a8c46b54a2088c`。
- 复用审计：`drafts/visible-text-zh-audit-20261221/`，旧证据：`drafts/zh-user-journey-20261218/`。
- 本轮 02:40 CST 复核本地 `origin/main` 仍为同一提交；远程 `git fetch` 遇到 TLS 连接失败，未获得新的远端引用。

## 文件

- `SPEC.md`：PR-1 技术规格、简繁输出表、API 约束、格式/来源边界、文件与测试入口。
- `fix-list.tsv`：19 条可执行修复项，含优先级、现有文本/API、建议 API/key、简繁译文、格式边界、文件、验收编号。
- `findings.json`：从审计清单选取的 3 个顶层条目 T-01、T-02、T-03，并补充 PR-1 范围、风险、依赖与验收编号。
- `acceptance.csv`：12 个验收案例，覆盖单元、集成、导出边界、真实 Web、运行时语言切换和回归。

## 统计

- 顶层审计条目：3 项（P1 2 项，P2 1 项）。
- 修复清单行：19 行。
- 验收案例：12 项。
- 预计主要文件：`datetime-format.ts`、`day-format.ts`、`utc-time.ts`、`change-basis.ts`，以及 `quotes/time.ts`、`since-last-visit/model.ts`、组合摘要与 DVD 页脚调用点。

## 关键决策

- 正文/页脚用中文日期，密集财报与 SEC 日期列用 ISO `YYYY-MM-DD`，CSV/JSON/API/CLI headless 保持机器格式。
- `formatReaderTime`/`formatReaderSeconds`/`formatReaderSpan` 的 ISO-like 输出保持不变，显示型函数单独本地化。
- UTC/HKT/SGT 等时区缩写保留；只有城市回退在已映射时显示中文城市名。
- `Synced`/`Flex`/`price as of`/`Stale price` 等状态在 PR-1 统一处理，PR-3 只消费其输出。
- 所有 formatter cache key 必须包含语言，运行时 `LANG` 切换不能读旧缓存。

## 实现阶段未验项

源码已在本地实现并提交，未推送或创建公开 PR。公告入口的离线 replay 搜索匹配仍未修复。财报和分红当前 bundle 回放已完成，CSV/JSON 导出、完整 320–1800 宽度矩阵、Electrobun 原生窗口和 en/es/ja/ko 端到端回归仍未在本阶段补跑。

## Implementation phase status

源码实现已获授权并完成第一阶段，当前改动仍只覆盖 PR-1 的共享日期、时间与涨跌基准模块。修改文件包括共享 formatter、涨跌基准、组合摘要、分红页和简繁字典。新增测试为 `src/utils/datetime-format.test.ts`，并扩展 `src/market-data/market/change-basis.test.ts`。

已完成的清单项包括 T-01 的日期、星期、月份、相对时间、倒计时、时区缓存与显示入口，T-02 的 close、settle、previous close、session reference、ex-dividend reference、mixed closes、UTC day、24h 与延长时段标签，以及 T-03 的中文日期/时间状态基础。CSV/JSON/CLI 使用的 ISO 日期和原始字段边界保持不变。

验证记录见 `checks/implementation-20261221.md`。聚焦测试 94/94、五组 typecheck、Knip、floating-promises、Web build 和 UI tokens 检查均已完成。上一阶段全量测试为 4,689 pass、8 skip、8 fail，失败集中在 PR-1 范围外的插件测试和独立工作树 registry 接口，未命中本次 PR-1 聚焦文件。由于未单独运行未改源码的基线，全量失败的“既有”属性尚未独立证明。本轮针对新增状态文案再次完成 94 个聚焦测试、五组 typecheck、Knip 和 floating-promises。

本阶段尚未推送或创建公开 PR。PR-2 与 PR-3 源码范围保持未修改。

## Follow-up Web and TUI phase

The Web replay fixture was corrected to serve the current worktree `dist/web` and to open the `financial-analysis` and `dividend-yield` panes directly with fixed listings. Current Chromium captures now cover financials in zh-CN/zh-TW and dividend price-status text in zh-CN/zh-TW. Financial statement periods remain ISO, while the dividend footer shows localized `价格截至`/`價格截至` with localized dates. The disclosure command-bar route remains blocked by a replay search fixture and is recorded as unverified.

The narrow TUI smoke covers 120×40, 110×24 and 80×24. All three sizes start in an isolated profile, retain the shell, command bar, market status and footer, and clean their profiles afterward. At 80×24 the portfolio title is abbreviated with an ellipsis. The footer remains readable. The PR-1-only baseline cannot exercise the Chinese command-row or a populated change-basis row because those require PR-2 command parsing or persisted market fixtures.

## Final release readiness summary

T-01、T-02、T-03 已实现并完成最终材料整理。当前 bundle 的真实 Web 回放已通过财报、分红、公告列表和公告详情的 zh-CN/zh-TW 入口。120×40、110×24、80×24 的真实 TUI smoke 已通过，80 列下标题使用省略号，底部状态保持可读。

最终 focused tests 为 101/101。当前 `src/` 对照为 4,463 pass、8 skip、0 fail。干净的 PR-1 父实现基线 `adccbeab...` 为 4,596 pass、8 skip、0 fail。官方 `main` detached 基线 `ed50fe9e...` 为 4,977 pass、8 skip、0 fail。

当前根目录完整测试为 4,624 pass、8 skip、16 fail、14 errors。失败来自当前根目录 Git 忽略的外部 `plugins/` 目录和仓库扫描超时，干净父基线与当前 `src/` 对照均没有失败。因此 PR-1 源码没有在受控源码测试中引入失败，但完整根目录环境仍保留一个未清理的测试边界。最终交验时应将该环境边界一并复验。

最终检查和摘要见 `checks/implementation-20261221.md`、`checks/full-test-final-comparison-20261221.md`、`checks/web-regression-20261221.md`、`checks/tui-regression-20261221.md`。本地归档校验见 `SHA256SUMS`。

## Latest main integration

Independent acceptance identified a conflict with the latest official main in the disclosure model API and seven locale-edge failures. The frozen `313d958` remains an ancestor. The working tree now integrates official `origin/main` `ed50fe9e...` in a new commit. The disclosure formatter accepts the explicit mainline `language` parameter, city fallback localizes `Shanghai` to `上海`, overview date bases and chart axes use shared formatters, and Traditional Chinese countdowns use `後`.

The final probe is 65/65. The current Web bundle no longer shows English month/date countdown residuals in the bound zh-CN/zh-TW overview. The remaining English `Announcement`, `Results`, and source-owned titles are PR-3 or source boundaries.
