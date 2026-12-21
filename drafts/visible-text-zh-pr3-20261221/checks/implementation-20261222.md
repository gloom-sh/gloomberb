# PR-3 首批实现记录

- 工作树：`.worktrees/cn-native-visible-text-pr3`
- 分支：`feat/cn-visible-text-pr3-filings`
- 当前候选提交：`67292cf8b`
- 基线：`origin/main`，本轮重新核对为 `c3b207b1ed72683a3130b0e666af6c7fbcac61fd`
- 目标：FA-02、DVD-01/02、FIL-01/02/03/04 的低冲突简体中文可见文本首批实现
- 实际运行时：Bun `1.4.4`
- 环境：`TMPDIR=/private/tmp`、`GLOOMBERB_NO_TELEMETRY=1`、`DO_NOT_TRACK=1`

## 本批改动

- 财报交易所表格的期间、截至日期、Metric、每股标签和来源导出日期
- 分红加载、空态、历史不可用、现金分红、分红日程、支付日和概览字段
- SEC 列表字段、申报筛选、加载/空态、原始申报动作和详情元数据
- 公告分类 `Results` 使用 `disclosure:` 上下文译为“业绩”，通用 `Results` 保持“结果”
- 机器字段、来源名称、证券代码、法定名称、表单代码、CIK、accession、URL 和公告正文边界未改
- `src/i18n/zh-tw.ts` 未修改

## 验证

- `bun test src/plugins/builtin/filings/disclosures/model.test.ts src/utils/datetime-format.test.ts`：15 pass / 0 fail
- `bun run typecheck`：本次改动未产生类型错误。当前环境基线仍有 19 个 Electrobun 类型声明/隐含类型错误，详见 `checks/typecheck-20261222.log`
- `bun run knip`：命令成功，未产生源码改动。日志：`checks/knip-20261222.log`
- `bun run check:floating-promises`：通过，417 条既有 allowlist，日志：`checks/floating-promises-20261222.log`
- `bun run check:ui-tokens`：阻塞于工作树依赖缺少 `node_modules/gloom-alt-data`，不是词条或源码错误，日志：`checks/ui-tokens-20261222.log`
- 首批纯词条探针：见 `checks/probe-first-batch.ts`，将在提交前运行并保存输出

## 未验边界

- 真实 Web/TUI 财报、分红、SEC 入口尚未在本批运行
- UI tokens 需要补齐当前工作树的 web 插件依赖后重跑
- Electrobun 原生入口仍受基线类型声明问题影响
- 未修改 PR-2 工作树、未推送、未创建 PR-3 公开工单
