Stack: Bun + React + OpenTUI + Electrobun

See [CONTRIBUTING.md](CONTRIBUTING.md) for setup, checks, test policy, and pull request guidelines.

Key rules:
- **Setup:** Run `bun run desktop:sync` after `bun install` so Electrobun's SDK is in `.hutch/devkit` (required for `bun run typecheck`, `bun test`, and desktop builds).
- **Checks:** Run `bun run typecheck`, `bun run knip`, `bun run check:floating-promises`, and `bun run test` before pushing. Keep `bun run check:ui-tokens` green for UI changes.
- **Tests:** Strategic testing only (see [CONTRIBUTING.md#what-to-test](CONTRIBUTING.md#what-to-test)). Test parsers, financial math, state/persistence/sync/auth boundaries, plugin contracts, and core smoke checks. Avoid one-off ticket files, `.tsx` snapshot/render tests, CSS-pinning tests, or heavy `mock.module()` wiring tests.
- **TUI testing:** Never launch bare `gloom`, `bun start`, or `bun dev` without a TTY. Run interactive TUI checks in tmux with a throwaway `GLOOMBERB_HOME` and `GLOOMBERB_NO_TELEMETRY=1 DO_NOT_TRACK=1`.
- **Host imports:** Built-in code under `src/` must import host modules by relative path (`../../../ui`, `../../../components`, `../../../public/react`, `../../../theme/colors`). Reserve `gloomberb/*` for external plugins (Windows desktop builds fail if built-in code imports `gloomberb/*`).
- **UI & panes:** Follow [docs/pane-conventions.md](docs/pane-conventions.md) and [PLUGINS.md](PLUGINS.md). Use the shared UI kit (`src/components/`, `src/ui/`). Use real DOM/CSS/canvas/SVG on desktop/web (cell characters are terminal-only), preserve Kitty graphics support for terminal charts, and make all interactive elements work with both keyboard and mouse.
- **Footers & density:** Keep pane footers minimal (active state, non-Gloom-Cloud source attribution, non-today date, delay/Pro status, pane action keys). Never show raw internal provider identifiers (`provider:*`) or duplicate titles/headers in pane bodies.
