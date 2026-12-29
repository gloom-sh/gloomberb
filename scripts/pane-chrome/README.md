# Pane chrome checks

[Back to CONTRIBUTING](../../CONTRIBUTING.md#pane-chrome-checks)

These scripts open the real desktop interface in headless Chrome, on sample data and with no network, and use it with a real pointer and keyboard.

| Command | Checks |
|---|---|
| `bun run check:pane-chrome` | Dragging, layout, top bar, tables, reader, selection, colours, chat |
| `bun run check:pane-screenshot` | Copying a pane as a picture |
| `bun run check:chat-mentions` | Mentions in chat |
| `bun scripts/pane-chrome/chat-latency.ts --quick --check` | Chat scrolling and arrival, in Chromium and WebKit |
| `bun run check:ui-tokens` | Type, weights, corners and spacing in every pane |
| `bun run check:terminal-reach` | How much of each pane fits a 110x24 terminal |
| `bun scripts/pane-chrome/sync-poll.ts --check` | How long a cloud sync blocks the interface |

| Command | Compares with another version |
|---|---|
| `bun run ui:benchmark --base <ref>` | Pictures of every pane a change moved |
| `bun run benchmark:pane-drag:compare --base <checkout>` | Frame times while dragging and resizing |
| `bun run audit:ui`, `bun run audit:ui:compare` | A full interface audit, before and after |

**`check:pane-chrome` options:** `--only <text>` runs matching steps, `--repeat <n>` repeats them, `--root <checkout>` tests another checkout.

**Chrome:** the first run downloads a pinned version. Set `CHROME_PATH` to use yours.

**A failed step** saves a picture in `~/.cache/gloomberb-pane-chrome/failures`.

**To add a step,** put it in `checks.ts`, with its sample layout in `fixture.tsx`.
