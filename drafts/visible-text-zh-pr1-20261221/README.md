# PR-1 中文可见文本规格包（2026-12-21）

本目录只包含 PR-1 的规格、修复清单、验收案例和说明，不含产品源码改动。PR-1 负责共享日期、时间与涨跌基准本地化，对应审计 T-01、T-02、T-03。PR-2/PR-3 的业务词典与 PR-6/PR-7 的繁体页面词典不在本目录范围。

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

## 未验项

本轮未修改源码、未运行新增测试、未推送、未创建公开 PR。真实 Web 当前证据来自 `current-main` 捕获；实现后仍需补跑 320–1800 宽度、TUI/Electrobun、CSV/JSON 导出与 en/es/ja/ko 回归。

## Implementation phase status

源码实现已获授权并完成第一阶段，当前改动仍只覆盖 PR-1 的共享日期、时间与涨跌基准模块。修改文件为 `src/utils/datetime-format.ts`、`src/utils/day-format.ts`、`src/utils/utc-time.ts`、`src/market-data/market/change-basis.ts`，新增测试为 `src/utils/datetime-format.test.ts`，并扩展 `src/market-data/market/change-basis.test.ts`。

已完成的清单项包括 T-01 的日期、星期、月份、相对时间、倒计时、时区缓存与显示入口，T-02 的 close、settle、previous close、session reference、ex-dividend reference、mixed closes、UTC day、24h 与延长时段标签，以及 T-03 的中文日期/时间状态基础。CSV/JSON/CLI 使用的 ISO 日期和原始字段边界保持不变。

验证记录见 `checks/implementation-20261221.md`。聚焦测试 94/94、五组 typecheck、Knip、floating-promises、Web build 和 UI tokens 检查均已完成。全量测试为 4,689 pass、8 skip、8 fail，失败集中在 PR-1 范围外的插件测试和独立工作树 registry 接口，未命中本次 PR-1 聚焦文件。由于未单独运行未改源码的基线，全量失败的“既有”属性尚未独立证明。

本阶段尚未推送或创建公开 PR。真实 Web 多页面回放、OpenTUI 狭窄宽度回归和全量测试失败的基线归因仍待完成。PR-2 与 PR-3 源码范围保持未修改。
