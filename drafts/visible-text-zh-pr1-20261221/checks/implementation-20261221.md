# PR-1 implementation check record

Date: 2026-12-21 Asia/Shanghai
Baseline reference: `ed50fe9e1ab96835f60ee03669a8c46b54a2088c`
Implementation history: `adccbeabfd4bf32ba60ee08529b8837df5ad1a2b` followed by `93d34b36e0a52ac88bb4e0b84c1229baf27324bc`, then latest-main integration

## Implemented source files

- `src/utils/datetime-format.ts`
- `src/utils/day-format.ts`
- `src/utils/utc-time.ts`
- `src/market-data/market/change-basis.ts`
- `src/plugins/builtin/portfolio/portfolio-list/summary/index.tsx`
- `src/plugins/builtin/equities/dividend-yield/pane.tsx`
- `src/plugins/builtin/filings/disclosures/model.ts`
- `src/i18n/zh-cn.ts`
- `src/i18n/zh-tw.ts`
- `src/utils/datetime-format.test.ts`
- `src/market-data/market/change-basis.test.ts`
- `src/plugins/builtin/filings/disclosures/model.test.ts`

T-01, T-02 and T-03 are implemented. Formatter cache keys include language. Simplified and Traditional Chinese dates, weekdays, months, relative ages, countdowns, feed times, detail dates, reader day/time labels, filing dates and day/time cells are localized. Machine-oriented reader dates, CSV/JSON values and raw source values retain ISO forms. Change-basis labels cover close, settle, previous close, session reference, ex-dividend reference, mixed closes, UTC-day, 24-hour and extended-session wording. Portfolio sync/Flex, dividend price status, and disclosure date/time displays consume the shared localized output.

## Final checks

- Final focused tests including disclosures, dates, change basis and CLI date behavior: **101 passed, 0 failed** across 4 files.
- Current integrated source-tree test: **4,849 passed, 8 skipped, 0 failed** across 308 files.
- Parent implementation baseline full test: **4,596 passed, 8 skipped, 0 failed**.
- Official main full test: **4,977 passed, 8 skipped, 0 failed**.
- Current root full test: **4,624 passed, 8 skipped, 16 failed, 14 errors**. The failures are caused by the ignored, untracked `plugins/` tree and repository scan timeouts. They do not reproduce in the clean parent or current `src/`-only run.
- `bun run typecheck`: passed for OpenTUI, DOM, Cloudflare, scripts and plugin tests.
- `bun run knip`: completed without findings.
- `bun run check:floating-promises`: passed with no new floating promises.
- `bun run web:build`: passed.
- `git diff --check`: passed.

## Real entry checks

- Current-bundle Chromium passed financials and dividend routes in zh-CN and zh-TW.
- Current-bundle Chromium passed disclosures list and detail routes in zh-CN and zh-TW after direct-pane fixture correction.
- Real tmux TUI smoke passed at 120×40, 110×24 and 80×24. The 80-column title uses an ellipsis while the shell, status and footer remain readable.

## Unverified boundaries

- Full-root test failures remain an environment boundary caused by ignored external plugin files. They are absent from the clean parent baseline and current `src/`-only run.
- Electrobun native windows were not replayed.
- The PR-1-only baseline cannot exercise PR-2 Chinese command parsing or a populated command-row change-basis flow.
- PR-2 and PR-3 source ranges remain unchanged.
- Latest-main merge proof is in `checks/merge-proof-final-20261221.txt`.
