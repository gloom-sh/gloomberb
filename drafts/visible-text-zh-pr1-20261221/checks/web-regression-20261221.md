# PR-1 Web replay record

The existing offline Chromium capture script was copied to `checks/capture-pr1.ts` and pointed at the PR-1 evidence directory. It used the isolated replay at `/Users/lbm7/Workspace/studios/investment/projects/gloomberb/drafts/pr3514-main-ed50-20261220/readonly-current/replay` and the Web bundle built from the current source tree.

The replay completed successfully and wrote 15 captures under `checks/web-evidence/`, including:

- `overview-zh-CN` and `overview-zh-TW`
- `portfolio-zh-CN` and `portfolio-zh-TW`
- `settings-search-zh-CN` and `settings-dialog-zh-CN`
- `commandbar-empty-zh-CN` and `search-tencent-zh-CN`
- `fa-zh-CN`, `ratios-zh-CN`, and `fa-zh-TW`
- `dvd-zh-CN` and `dvd-zh-TW`
- `disclosures-zh-CN` and `disclosure-detail-zh-CN`
- `onboarding-zh-CN`

The script exercised the existing DES, portfolio, command bar, financials, ratios, dividend, disclosures and onboarding routes. It completed without a browser or replay error. The capture is a route smoke regression. It does not replace the narrower formatter assertions because the current replay data does not expose every date/status branch.

The first replay attempt was initially pointed at the audit snapshot bundle and was discarded as stale evidence. A second attempt loaded the current worktree `dist/web`. It passed the shell, overview, portfolio, settings, command-bar and search stages, then stopped at the existing financials command-row predicate because the offline replay did not expose the expected FA row. That run is retained as a partial route smoke and is recorded as an environment/fixture boundary, not a product pass for the financials route.
