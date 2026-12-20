# PR-1 Web replay record

## Current bundle and fixture correction

The original attempt loaded the audit snapshot bundle from `/private/tmp/gloomberb-visible-text-audit-ed50/dist/web`. That result was discarded and is not used as repair evidence. `checks/capture-pr1.ts` now serves the current worktree bundle at `/Users/lbm7/Workspace/studios/investment/projects/gloomberb/dist/web`, while retaining the isolated Chromium profile created by `launchBrowser` and the offline replay from `drafts/pr3514-main-ed50-20261220/readonly-current/replay`.

The first financials attempt used a command-bar query and waited for a translated FA result row. The current PR-1 baseline does not contain the PR-2 Chinese command parser, so that predicate could never be a valid PR-1 entry. The script now opens the real `financial-analysis` pane directly with a fixed `600519:SSE` binding. It also opens the real `dividend-yield` pane directly with a fixed `80700:HKEX` binding. This keeps the Web check within PR-1 and avoids depending on PR-2 command behavior.

## Current replay results

The current worktree bundle completed these real Chromium stages before the existing disclosure search predicate stopped the script:

- `overview-zh-CN`, `overview-zh-TW`
- `portfolio-zh-CN`, `portfolio-zh-TW`
- settings search and settings dialog in zh-CN
- empty command bar and Tencent search in zh-CN
- `fa-zh-CN` and `fa-zh-TW`
- `dvd-zh-CN` and `dvd-zh-TW`

Financials evidence shows `2026-09-30`, `2025-12-31`, `2024-12-31` and other period-end values in ISO form in both Chinese locales. The dividend footer now shows `价格截至 2026年12月18日, 14:46 Shanghai` in zh-CN and `價格截至 2026年12月18日, 14:46 Shanghai` in zh-TW.

The disclosure stage still stops because the offline replay does not expose the expected `3988:HKEX` search result through that command-bar route. No old-bundle capture is counted as a current PR-1 pass. The financials and dividend captures are current-bundle evidence.

## Evidence files

- `checks/capture-pr1.ts`
- `web-evidence/fa-zh-CN.txt` and `fa-zh-TW.txt`
- `web-evidence/dvd-zh-CN.txt` and `dvd-zh-TW.txt`
- matching PNG screenshots under `web-evidence/screens/`

## Remaining boundary

Disclosure route replay needs a direct pane entry or an expanded replay fixture. It is outside the requested financials and narrow-TUI repair and remains unverified in this pass.
