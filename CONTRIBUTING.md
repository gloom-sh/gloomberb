# Contributing

Gloom is one Bun and React codebase with three front ends: the terminal app ([OpenTUI](https://opentui.com/)), the desktop app (Electrobun), and the web client (`term.gloom.sh`). Almost every feature is a plugin drawn with a shared UI kit so the same pane runs across all three.

Bug reports and pull requests are welcome. Please follow the [code of conduct](CODE_OF_CONDUCT.md) and report security issues privately per [SECURITY.md](SECURITY.md). Join `#contributors` on [Discord](https://gloom.sh/discord) for questions.

## Running locally

Requires [Bun](https://bun.sh) 1.4.4 (`packageManager` in `package.json`).

```bash
git clone --filter=blob:none https://github.com/gloom-sh/gloomberb.git
cd gloomberb
bun install
bun run desktop:sync  # downloads Electrobun SDK into .hutch/devkit and applies patches
bun dev               # terminal app
bun run desktop:dev   # desktop app
```

Re-run `bun run desktop:sync` after any `electrobun` upgrade. On macOS, desktop builds also compile `src/renderers/electrobun/native/url-open-relay.c` with `clang` (Xcode Command Line Tools) for `gloomberb://` deep links. CI uses `bun run desktop:sync:pinned` against `scripts/electrobun-toolchain.json`.

Windows desktop builds compile `src/renderers/electrobun/native/windows-url-relay.cs` with the .NET Framework compiler included with Windows. Run `pwsh -File scripts/verify-windows-url.ps1` to test URL argument parsing locally. On a clean Windows CI runner the script also installs the app, opens two links and uninstalls it.

To develop against a throwaway profile without touching `~/.gloomberb` or sending telemetry:

```bash
GLOOMBERB_NO_TELEMETRY=1 GLOOMBERB_HOME=/tmp/gloomberb-dev bun dev
```

## Repository layout

| Path | Contents |
|---|---|
| `src/plugins/builtin/` | Built-in plugins and panes |
| `src/plugins/` | Plugin host, catalog, loader, registry, and external bundler |
| `src/layout/` | Dock tree, floating panes, and navigation |
| `src/components/`, `src/ui/` | Shared UI kit across terminal, desktop, and web |
| `src/sources/`, `src/market-data/` | Data provider adapters, router, request coordinator, hooks |
| `src/time-series/` | Chart series catalog, resolution, transforms, and studies |
| `src/data/` | SQLite persistence, config store, and plugin cache |
| `src/renderers/` | `opentui/` (terminal), `dom/` (shared web/desktop), `electrobun/` (desktop), `browser/`, `cloudflare/`, `share/` |
| `src/cli/` | `gloom <command>` CLI, headless `fn`, and `shot` captures |
| `src/public/`, `src/types/` | Public plugin API (`gloomberb/*` package exports) |
| `src/i18n/` | Translations |
| `src/test-support/` | Shared fixtures and test fakes |
| `scripts/`, `docs/` | Build/CI scripts and documentation |

For lazy built-in panes and Ticker Research tabs, use `...lazyBuiltinComponent(() => import("./pane"), "ExamplePane")` in the registration. This keeps the component out of startup and lets Bun load it even if a dependency uses top-level `await`. External plugins still register components through the public plugin API.

## Checks

Run these before pushing:

```bash
bun run typecheck                # terminal, desktop, browser, Worker, scripts
bun run knip                     # unused files, exports, and dependencies
bun run check:floating-promises  # unhandled promises in src/
bun run test
```

Area-specific checks (plugin manifests, UI tokens, web build, benchmarks) are listed in [docs/checks.md](docs/checks.md).

### Pane chrome checks

`bun run check:pane-chrome` drives the desktop shell in headless Chrome over fixture layouts with real pointer input (pane drag/resize, charts, text selection, top bar, UI token audit). Use `--only <text>` to filter steps. See [scripts/pane-chrome/README.md](scripts/pane-chrome/README.md).

## Tests

Tests run on `bun test` and sit beside the code they test as `*.test.ts`.

### What to test

- Be selective: test behavior that is easy to break silently and hard to catch in review.
- Good targets: parsers, financial math, command/symbol routing, state/cache/SQLite/sync/auth boundaries, plugin host contracts, and build/smoke checks.
- Skip: one-off ticket regression files, component snapshot/render tests (`.tsx`), CSS class pinning, copied UI text, or heavy `mock.module()` wiring tests.
- Prefer adding a focused case to an existing core test file over creating a new one, and trim nearby low-value tests when touching a file.
- `bunfig.toml` preloads `src/test-support/preload.ts`, `test-env.ts`, and `telemetry-guard.ts` so tests reset module state and never emit telemetry. Put shared fakes in `src/test-support/`.

## Code rules

### Host imports

Built-in code under `src/` imports host modules by relative path (`../../../ui`, `../../../components`, `../../../public/react`, `../../../theme/colors`). Reserve `gloomberb/*` for external plugins: Bun resolves self-references on Linux, but Windows desktop builds fail if built-in code uses them. `src/architecture/import-boundaries.test.ts` enforces this and prevents direct OpenTUI/Electrobun/DOM imports outside `src/renderers/`.

### Floating promises and errors

Handle every promise: await, return, attach `.catch(...)`, or pass to `fireAndForget(promise, label)`. `bun run check:floating-promises` checks `src/` against `src/architecture/floating-promise-allowlist.json` (`bun scripts/update-floating-promise-allowlist.ts` shrinks the allowlist after fixes). Record real errors with `src/utils/log-failure.ts` or surface them to the caller.

### Shared UI kit

Use the shared kit in `src/components/` and `src/ui/` for actions, lists/tables, tabs, fields, headings, labeled values, badges, dividers, and loading/error/empty states. Extend the kit for missing repeated patterns instead of writing pane-local versions. On desktop and web, draw shapes and overlays with DOM/CSS/canvas/SVG, never terminal cell characters. Keep Kitty graphics support working for terminal charts.

## Panes and plugins

See [PLUGINS.md](PLUGINS.md) for the plugin API and [docs/pane-conventions.md](docs/pane-conventions.md) for pane layout, footer rules, density, and checklists.

Only top-level product areas implement `GloomPlugin`. Larger built-ins compose internal `PluginModule` objects (using `{ module, stateId }` when moving modules so existing users keep state and caches). External plugins always export one `GloomPlugin`.

## Pull requests

- Keep each pull request focused on one change with a clear, plain title and summary.
- Verify relevant checks locally and attach screenshots to the PR description for visual changes (do not commit screenshots to the tree).
- Keep the README concise; put feature details in `docs/` or the website function catalog.
- Anything in `package.json` `exports` is public plugin API: deprecate with `@deprecated` before removing or renaming.

## Release and browser development

Stable releases publish from `v*` tags via `.github/workflows/release.yml` with build provenance attestations (`gh attestation verify <asset> --repo gloom-sh/gloomberb`).

For local web development:

```bash
bun run web:build
bunx wrangler dev
```

See [docs/browser.md](docs/browser.md) for browser capabilities and limits.
