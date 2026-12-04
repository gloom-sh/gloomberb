# Pane chrome checks

[Back to CONTRIBUTING](../../CONTRIBUTING.md#pane-chrome-checks)

`scripts/pane-chrome` drives the real desktop shell in headless Chrome over fixture layouts (`fixture.tsx`, `chat-fixture.tsx`, `layout-fixture.tsx`) with real pointer and keyboard input and no network.

## Commands

- `bun run check:pane-chrome` (`checks.ts`): runs pointer, layout, top bar, query bar, table spill, reader, selection, theme/paint, and chat checks. Supports `--only <text>`, `--repeat <n>`, and `--root <checkout>`.
- `bun run check:pane-screenshot` (`screenshot.ts`): checks clipboard screenshot capture.
- `bun run check:chat-mentions` (`chat-mentions.ts`) and `bun scripts/pane-chrome/chat-latency.ts --quick --check`: checks chat mention behavior and scroll/arrival latency in Chromium and WebKit.
- `bun run check:ui-tokens` (`ui-tokens.ts`): audits every built-in and bundled plugin view against design-system type scale, weights, radii, inset, and reach budgets (`src/architecture/ui-tokens-allowlist.json`).
- `bun run check:terminal-reach` (`terminal-reach.tsx`): audits terminal view reach at 110x24 cells on OpenTUI's test renderer.
- `bun run audit:ui` (`ui-audit.ts`) and `bun run audit:ui:compare` (`ui-audit-compare.ts`): full UI audit and before/after diff sheets.
- `bun run ui:benchmark` (`ui-benchmark.ts`): visual blast-radius comparison against a base ref.
- `bun run benchmark:pane-drag:compare --base <checkout>` (`frame-budget.ts`): compares pane drag/resize frame times and React commits against a base checkout.
- `bun scripts/pane-chrome/sync-poll.ts --check`: measures cloud sync main-thread blocking in Playwright WebKit.

## Notes

- First run downloads the pinned Chrome for Testing headless shell (`browser.ts`); override with `CHROME_PATH`.
- Failed checks save screenshots under `~/.cache/gloomberb-pane-chrome/failures`.
- To add a regression case, add a step to `checks.ts` driving real pointer or keyboard input on a fixture scenario in `fixture.tsx`.
