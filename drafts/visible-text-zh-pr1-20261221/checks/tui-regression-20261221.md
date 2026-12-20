# PR-1 TUI narrow-column regression

## Smoke setup

The script `checks/tui-narrow-smoke.py` ran the current worktree with Bun 1.4.4 in tmux using a fresh `GLOOMBERB_HOME` under `$HOME/.cache/gloom-smoke/`, `GLOOMBERB_LANG=zh-CN`, `GLOOMBERB_NO_TELEMETRY=1`, and `DO_NOT_TRACK=1`. Each case used a separate profile and the profile was removed after capture.

## Results

| Size | Shell and command bar | Footer/status | Loading or empty state | Clipping observation |
| --- | --- | --- | --- | --- |
| 120×40 | Passed | Passed | Passed | No key shell/footer clipping observed |
| 110×24 | Passed | Passed | Passed | No key shell/footer clipping observed |
| 80×24 | Passed | Passed | Passed | `主投资组合` is abbreviated to `主投资…`, while the footer and status remain readable |

Evidence is in `tui-evidence/120x40-smoke.txt`, `110x24-smoke.txt`, `80x24-smoke.txt`, matching command-bar captures, and `narrow-smoke-summary.json`.

The earlier command-row attempt using `添加自选 贵州茅台` was intentionally not used as a PR-1 pass. Chinese command parsing belongs to PR-2 and is absent from the current baseline. Its failed match is recorded as a scope boundary in the implementation notes.

The smoke starts the real app and checks shell, status and narrow layout behavior. It does not provide a populated change-basis or synced-price row because the PR-1-only baseline profile has no persisted holding and PR-2 command behavior is outside this change. Formatter and change-basis behavior remains covered by the 94 focused tests.
