# PR-1 TUI smoke record

Used tmux session `visible-text-pr1` with an isolated profile at `$HOME/.cache/gloom-smoke/visible-text-pr1-20261221`, `GLOOMBERB_HOME` set to that profile, `GLOOMBERB_LANG=zh-CN`, `GLOOMBERB_NO_TELEMETRY=1`, and `DO_NOT_TRACK=1`. The profile config set `onboardingComplete: true` and its `dataDir` pointed to the same isolated directory.

The real OpenTUI app launched at 120x40. The captured frame showed Simplified Chinese in the shared shell and portfolio empty-state route, including the search prompt, Help, market closed/open status, main portfolio, watchlist, linked state, empty state and import actions. The captured frame is in `tui-zh-CN.txt`.

This smoke did not contain a populated holding or a dated change-basis row, so it verifies startup and visible Chinese shell behavior. Formatter-specific date and change-basis coverage remains in the focused tests. The tmux session was killed after capture and no test session was left running.
