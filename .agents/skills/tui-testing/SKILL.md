---
name: tui-testing
description: >-
  Testing Gloomberb in the terminal: CLI commands for data and logic, bun test
  for core code, and tmux for the full terminal app. Use it to verify a
  terminal feature or smoke-test the terminal app. Not for work that only
  touches the desktop or web view, which scripts/pane-chrome covers.
---

# Testing Gloomberb in the terminal

Start with the simplest level that covers the change.

| You changed | Use |
|---|---|
| Data, config, a report | [A CLI command](#1-cli) |
| Parsing, math, state, sync, the plugin API | [A unit test](#2-unit-tests) |
| Layout, keys, focus, anything across panes | [The app in tmux](#3-the-app-in-tmux) |

## Always

**Never touch the real profile (`~/.gloomberb`).** Use a throwaway one, on disk and not under `/tmp`: one profile is about 29,000 files.

```bash
export SMOKE_HOME=$HOME/.cache/gloom-smoke/my-change
mkdir -p "$SMOKE_HOME"
printf '{ "dataDir": "%s", "onboardingComplete": true }\n' "$SMOKE_HOME" > "$SMOKE_HOME/config.json"
```

- Pass `GLOOMBERB_HOME=${SMOKE_HOME:?}` on every launch. An empty value opens the real profile, and `:?` stops that. A new shell needs `SMOKE_HOME` set again.
- Pass `GLOOMBERB_NO_TELEMETRY=1 DO_NOT_TRACK=1` too, or the run counts as a new user.
- If you copy a real config, change its `dataDir` first. The app writes wherever that points.

**Never open the `TV` pane.** It starts a video player that outlives the app.

**Never read a log without a limit.** Use `head -c 200000 file | grep ...`, not a stream.

**Stop what you started,** also when a test fails, and check:

```bash
tmux kill-session -t smoke
ps -Ao pid,%cpu,etime,command | grep -E "mpv|yt-dlp|ffmpeg|src/cli/entry.ts" | grep -v grep
rm -rf "${SMOKE_HOME:?}"
```

## 1. CLI

The fastest check: real data, no interface.

```bash
export GLOOMBERB_HOME=${SMOKE_HOME:?} GLOOMBERB_NO_TELEMETRY=1 DO_NOT_TRACK=1
bun start help              # every command
bun start ticker AAPL       # quote, fundamentals, positions
bun start fn FA AAPL --json # any function's report
bun start shot GP AAPL --out chart.png
```

If the data you need has no command, consider adding one. Core commands are in `src/cli/commands/`; a plugin adds its own with `cliCommands`.

## 2. Unit tests

```bash
bun test src/path/to/file.test.ts
bun test -t "part of a test name"
```

[What to test](../../../CONTRIBUTING.md#what-to-test) decides whether a change needs one. Do not add tests that render a component or compare a snapshot. The few that exist use `createOpenTuiTestHarness` from `src/renderers/opentui/test-utils.tsx`; when you have to touch one, wait with `waitForFrameToContain`, not a fixed number of frames.

## 3. The app in tmux

```bash
tmux new-session -d -s smoke -x 160 -y 45 \
  "GLOOMBERB_NO_TELEMETRY=1 DO_NOT_TRACK=1 GLOOMBERB_HOME=${SMOKE_HOME:?} bun start 2>&1"
tmux pipe-pane -o -t smoke "cat > $SMOKE_HOME/smoke.log"
sleep 10                                # the first launch installs plugins

tmux send-keys -t smoke C-p             # command bar
sleep 0.5
tmux send-keys -t smoke -l 'GP NVDA'    # -l sends text as it is
sleep 1
tmux send-keys -t smoke Enter
sleep 2
tmux capture-pane -t smoke -p           # add -e for colours
```

Wait half a second or more after each key. Views that load data need longer. Some key combinations do not reach the app through tmux: use the command bar instead, or `gloom remote help` to drive the window.

**Then look for trouble in the log:**

```bash
head -c 2000000 "$SMOKE_HOME/smoke.log" | grep -aE \
  "MaxListeners|Maximum update depth|Invalid hook|Rendered (more|fewer) hooks|\[ERROR\]" | head
```

For a change to layouts, charts, subscriptions or hooks, also switch between two layouts a few times and compare the app's memory before and after (`ps -o rss= -p <pid>`). A short run shows a fast leak, not a slow one, so say which you checked.
