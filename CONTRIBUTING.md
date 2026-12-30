# Contributing

Bug reports and pull requests are welcome. Ask in `#contributors` on [Discord](https://gloom.sh/discord), follow the [code of conduct](CODE_OF_CONDUCT.md), and report security problems in private ([SECURITY.md](SECURITY.md)).

Gloom is one Bun and React codebase with three front ends. Almost every feature is a plugin drawn with a shared UI kit, so the same pane runs in all of them.

```
                 panes and plugins
              src/plugins, PLUGINS.md
                        │
                  shared UI kit
             src/components, src/ui
        ┌───────────────┼───────────────┐
    terminal         desktop           web
    OpenTUI         Electrobun     term.gloom.sh
```

## Running locally

You need [Bun](https://bun.sh) 1.4.4.

```bash
git clone --filter=blob:none https://github.com/gloom-sh/gloomberb.git
cd gloomberb
bun install
bun run desktop:sync   # the desktop SDK; type checks and tests need it too
bun dev                # terminal app
bun run desktop:dev    # desktop app
```

To try things without touching your own data or sending usage counts, use a separate profile:

```bash
GLOOMBERB_NO_TELEMETRY=1 GLOOMBERB_HOME=/tmp/gloomberb-dev bun dev
```

Run `bun run desktop:sync` again after an `electrobun` upgrade.

<details>
<summary>Desktop builds on macOS and Windows</summary>

Both compile a small helper that opens `gloomberb://` links.

- **macOS:** needs `clang`, from the Xcode Command Line Tools.
- **Windows:** uses the .NET Framework compiler that comes with Windows. `pwsh -File scripts/verify-windows-url.ps1` tests it.

CI pins the SDK with `bun run desktop:sync:pinned`.

</details>

## Repository layout

| Path | Contents |
|---|---|
| `src/plugins/builtin/` | Built-in panes and functions |
| `src/plugins/` | Plugin host, loader, installer |
| `src/components/`, `src/ui/` | Shared UI kit |
| `src/layout/` | Docked and floating windows |
| `src/market-data/`, `src/sources/` | Data router and providers |
| `src/time-series/`, `src/series/` | Charts, studies, data catalog |
| `src/data/`, `src/sync/` | Local database, settings, cloud sync |
| `src/renderers/` | Terminal, desktop, web, web Worker |
| `src/cli/` | The `gloom` command |
| `src/public/`, `src/types/` | Public plugin API |
| `src/i18n/` | Translations |
| `src/test-support/` | Test fixtures and fakes |

## Checks

Run these before you push:

```bash
bun run typecheck
bun run knip                     # unused files, exports, dependencies
bun run check:floating-promises  # unhandled promises
bun run test:changed             # the tests your change can reach
```

CI picks the same tests for a pull request. `bun run test:ci` runs them all in parallel.

Some areas have a check of their own: see [checks by area](docs/checks.md).

### Pane chrome checks

`bun run check:pane-chrome` opens the desktop app in headless Chrome and uses it with a real pointer: drags panes, selects text, reads charts. `--only <text>` runs some of the steps. [More](scripts/pane-chrome/README.md)

## Tests

Tests use `bun test` and sit next to the code as `*.test.ts`.

### What to test

| Test | Skip |
|---|---|
| Parsers and financial math | One file per ticket |
| Symbol and command routing | Rendered components and snapshots (`.tsx`) |
| State, database, sync, login | CSS classes and copied UI text |
| The plugin API | Heavy `mock.module()` wiring |

Test what breaks silently and is hard to see in review. Add a case to an existing file before you make a new one, and cut weak tests you pass on the way. Shared fakes go in `src/test-support/`. Tests never send telemetry.

## Code rules

### Host imports

Code in `src/` imports by relative path (`../../../ui`). `gloomberb/*` is for external plugins: using it in `src/` breaks the Windows build. OpenTUI, Electrobun and DOM imports stay in `src/renderers/`. A test enforces both.

### Lazy panes

Register a built-in pane with `...lazyBuiltinComponent(() => import("./pane"), "ExamplePane")`, so it loads when it is opened and not at startup.

### Floating promises and errors

Every promise is awaited, returned, caught or passed to `fireAndForget(promise, label)`. Show a real error to the user or record it with `src/utils/log-failure.ts`. After you fix an old one, run `bun scripts/update-floating-promise-allowlist.ts`.

### Shared UI kit

Use the kit for buttons, tables, tabs, fields, headings and loading, empty and error states. If something is missing, add it to the kit, not to one pane. Draw with DOM, canvas or SVG on desktop and web; terminal characters are for the terminal. Charts in the terminal must still work with Kitty graphics.

## Panes and plugins

- [PLUGINS.md](PLUGINS.md): the plugin API.
- [Pane conventions](docs/pane-conventions.md): how a pane looks and behaves.

Built-in features are plugins too. A large one is split into `PluginModule` objects; keep the `stateId` when you move one, or people lose their saved state.

## Pull requests

- One change per pull request, with a plain title.
- Say what you ran. Add a screenshot to the description for anything visible, not to the repository.
- Keep the README short. Details go in `docs/`.
- What `package.json` exports is public API: mark it `@deprecated` before you remove or rename it.

## Release and browser development

A `v*` tag publishes a stable release through `.github/workflows/release.yml`. Check where a download came from with `gh attestation verify <file> --repo gloom-sh/gloomberb`.

To run the web app locally:

```bash
bun run web:build
bunx wrangler dev
```
