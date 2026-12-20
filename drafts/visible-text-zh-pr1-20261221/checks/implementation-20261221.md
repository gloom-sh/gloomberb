# PR-1 implementation check record

Date: 2026-12-21 Asia/Shanghai
Baseline: `ed50fe9e1ab96835f60ee03669a8c46b54a2088c`

## Implemented source files

- `src/utils/datetime-format.ts`
- `src/utils/day-format.ts`
- `src/utils/utc-time.ts`
- `src/market-data/market/change-basis.ts`
- `src/utils/datetime-format.test.ts`
- `src/market-data/market/change-basis.test.ts`
- `src/plugins/builtin/portfolio/portfolio-list/summary/index.tsx`
- `src/plugins/builtin/equities/dividend-yield/pane.tsx`
- `src/i18n/zh-cn.ts`
- `src/i18n/zh-tw.ts`

The formatter cache keys now include the active language. Simplified and Traditional Chinese display dates, weekdays, months, relative ages, countdowns, feed times, detail dates, reader day/time labels, filing dates and day/time cells. Machine-oriented reader dates, CSV/JSON values and raw source values retain ISO forms. Change-basis labels cover close, settle, previous close, session reference, ex-dividend reference, mixed closes, UTC-day, 24-hour and extended-session wording. Portfolio sync/Flex labels and dividend price-status labels now consume the Chinese dictionary and localized date output.

## Checks

- Focused tests for PR-1 and existing CLI date behavior: **94 passed, 0 failed** across 3 files.
- Full-suite comparison is recorded in `checks/full-test-comparison-20261221.md`. The clean PR-1 parent has **4,591 passed, 8 skipped, 0 failed**, and the current source-tree-only run has **4,462 passed, 8 skipped, 0 failed**. The current root full run has 8 failures because an ignored untracked `plugins/` tree adds 227 tests. None of those failures appears in the controlled `src` comparison.
- `bun run typecheck`: passed for OpenTUI, DOM, Cloudflare, scripts and plugin tests.
- `bun run knip`: completed without reported findings.
- `bun run check:floating-promises`: passed with no new floating promises.
- `bun run web:build`: passed.
- `bun run check:ui-tokens`: 580 views across 193 functions passed. It emitted 16 existing registry-plugin warnings and no failures.
- `git diff --check`: passed.

## Focused command

```bash
bun test --isolate --timeout 20000 \
  src/utils/datetime-format.test.ts \
  src/market-data/market/change-basis.test.ts \
  src/cli/result.test.ts
```

## Remaining verification

Current-bundle Web captures for financials and dividends are complete in both Chinese locales. The disclosure route still needs a direct pane entry or expanded replay fixture. Narrow TUI smoke is complete at 120×40, 110×24 and 80×24. The full-suite failures need separate baseline triage before they can be attributed to this change.
