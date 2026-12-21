# PR-1 Web replay record

## Fixture correction

The first attempt loaded the audit snapshot bundle from `/private/tmp/gloomberb-visible-text-audit-ed50/dist/web`. That capture is excluded from PR-1 evidence. `checks/capture-pr1.ts` now serves the current worktree bundle at `/Users/lbm7/Workspace/studios/investment/projects/gloomberb/dist/web` with the isolated Chromium profile created by `launchBrowser` and the offline replay at `drafts/pr3514-main-ed50-20261220/readonly-current/replay`.

The command-bar financials and disclosure attempts were replaced with direct pane layouts. The script now opens these real pane ids with fixed listings or settings.

- `financial-analysis` with `600519:SSE`
- `dividend-yield` with `80700:HKEX`
- `disclosures` with `settings.arg = "3988:HKEX"`

This fixture change removes the dependency on PR-2 Chinese command parsing and uses the replay responses already present for financials, dividends and disclosures. The prior command-bar failure and the old-bundle capture are retained only as historical context and are excluded from pass counts.

## Current bundle results

Current Chromium replay completed the following routes in both requested Chinese locales where listed.

| Route | zh-CN | zh-TW | Evidence |
| --- | --- | --- | --- |
| Financial statements | passed | passed | `fa-zh-CN.txt`, `fa-zh-TW.txt` |
| Dividend price status | passed | passed | `dvd-zh-CN.txt`, `dvd-zh-TW.txt` |
| Disclosure list | passed | passed | `disclosures-zh-CN.txt`, `disclosures-zh-TW.txt` |
| Disclosure detail | passed | passed | `disclosure-detail-zh-CN.txt`, `disclosure-detail-zh-TW.txt` |

Financial statement periods remain ISO, including `2026-09-30` and `2025-12-31`. Dividend price status uses `价格截至` and `價格截至` with localized dates. Disclosure list dates use forms such as `12月18日 17:16` and day-only dates use `2026年12月11日`. Disclosure detail uses `2026年12月18日 17:16 HKT` in both Chinese locales. Source titles, company legal names, listing keys, HKEXnews and provider-owned categories remain unchanged.

The disclosure detail capture still contains source-owned English `Announcement` and `Results` labels. Those belong to the PR-3 terminology scope. The date and time rendering is covered by PR-1. The merged main convention uses ISO dates in zh-CN and Chinese prose dates in zh-TW.

## Evidence

- `checks/capture-pr1.ts`
- `web-evidence/fa-zh-CN.txt`, `fa-zh-TW.txt`
- `web-evidence/dvd-zh-CN.txt`, `dvd-zh-TW.txt`
- `web-evidence/disclosures-zh-CN.txt`, `disclosures-zh-TW.txt`
- `web-evidence/disclosure-detail-zh-CN.txt`, `disclosure-detail-zh-TW.txt`
- matching screenshots under `web-evidence/screens/`

No old-bundle capture is counted as current PR-1 evidence.
