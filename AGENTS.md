Stack: Bun + React + OpenTUI + Electrobun

[CONTRIBUTING.md](CONTRIBUTING.md) has the setup, the repository map, the code rules and the pull request rules. The points that go wrong most often:

- **Setup:** run `bun run desktop:sync` after `bun install`. Type checks, tests and desktop builds need the SDK it fetches.
- **Before you push:** `bun run typecheck`, `bun run knip`, `bun run check:floating-promises` and `bun run test:changed`, plus `bun run check:ui-tokens --only <function codes>` for UI changes and any [check for the area](docs/checks.md).
- **Tests:** test parsers, math, state, sync, login and the plugin API. No one-off ticket files, rendered component or snapshot tests, CSS tests or heavy `mock.module()` ([what to test](CONTRIBUTING.md#what-to-test)).
- **Terminal app:** never start `gloom`, `bun start` or `bun dev` without a TTY. Use tmux, a throwaway `GLOOMBERB_HOME` and `GLOOMBERB_NO_TELEMETRY=1 DO_NOT_TRACK=1` ([how](.agents/skills/tui-testing/SKILL.md)).
- **Imports:** code in `src/` imports by relative path (`../../../ui`). `gloomberb/*` is for external plugins and breaks the Windows build when used in `src/`.
- **Panes:** follow [the pane conventions](docs/pane-conventions.md) and use the shared kit (`src/components/`, `src/ui/`). Everything works with both keyboard and mouse. Draw with DOM, canvas or SVG on desktop and web, never terminal characters; keep Kitty graphics working in the terminal.
- **Footers:** only what matters now: the active state, a source other than Gloom Cloud, a date other than today, a delay, the pane's keys. Never show an internal provider id (`provider:*`) or repeat the title in the body.
