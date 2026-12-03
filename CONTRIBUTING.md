# Contributing

Gloom is one Bun and React codebase with three front ends: the terminal app, rendered with [OpenTUI](https://opentui.com/); the desktop app, built on Electrobun; and the web app at term.gloom.sh. Almost every feature is a plugin drawn with a shared UI kit, so the same pane runs in all three.

Bug reports and pull requests are welcome. Please follow the [code of conduct](CODE_OF_CONDUCT.md), and report security issues privately as described in [SECURITY.md](SECURITY.md). Questions or ideas: join #contributors on [Discord](https://gloom.sh/discord).

## Running locally

Requires [Bun](https://bun.sh) 1.3.14, the version CI runs (`packageManager` in `package.json`). Install it with `curl -fsSL https://bun.sh/install | bash -s "bun-v1.3.14"`, and recheck a test that fails only on another version against 1.3.14 before chasing it.

```bash
git clone --filter=blob:none https://github.com/gloom-sh/gloomberb.git
cd gloomberb
bun install
bun run desktop:sync  # Electrobun's SDK, for the desktop app, typecheck and tests
bun dev               # terminal app, restarted on save
bun run desktop:dev   # desktop app
```

`--filter=blob:none` makes the clone take seconds rather than minutes: it downloads every commit but only the files you check out, and fetches an older version of a file when a command needs it, so the first `git blame` of a file is slow.

Electrobun 2 keeps its SDK out of `node_modules`: `bun run desktop:sync` downloads the pinned release's into `.hutch/devkit` and applies our patch over it (`patches/electrobun-devkit@*.patch`). The desktop app, `bun run typecheck` and `bun test` read it from there. Run it again after `bun install` brings a new Electrobun version.

On a Mac the desktop build also compiles one C file with `clang` from the Xcode Command Line Tools: the handler for `gloomberb://` links (`src/renderers/electrobun/native/url-open-relay.c`), which copies each link before Electrobun's native code frees it. A dev build without `clang` only warns, and a link that starts that build then arrives unreadable; a canary or stable build fails.

CI runs `bun run desktop:sync:pinned` instead, which works the same way but runs no toolchain archive (Hutch, Bun, Cottontail, Electrobun's core and Chromium) whose sha256 is not in `scripts/electrobun-toolchain.json`, for the machines CI builds on: macOS on Arm, Linux x64, and Windows x64 and Arm. A bump of `electrobun` comes with new pins: run `bun scripts/electrobun-toolchain.ts pin` and commit the file it rewrites.

Both use your real profile (`~/.gloomberb`, or the XDG folders on a Linux install that never had one). To develop against a throwaway profile, point `GLOOMBERB_HOME` somewhere else:

```bash
GLOOMBERB_NO_TELEMETRY=1 GLOOMBERB_HOME=/tmp/gloomberb-dev bun dev
```

A throwaway profile counts as a new install in usage counts and crash reports; `GLOOMBERB_NO_TELEMETRY=1` (see [Crash reports and usage counts](docs/telemetry.md)) keeps it out of them.

## Agent skills

The project's own skills for coding agents live in `.agents/skills`. The third-party OpenTUI skill is not checked in; `skills-lock.json` records where it comes from. To install it into `.agents/skills/opentui` (ignored by git), run:

```bash
bunx skills experimental_install
```

This fetches the latest upstream version.

## Repository layout

| Path | Contents |
|---|---|
| `src/plugins/builtin/` | The built-in plugins: Portfolio, Ticker Research, News and every other product area |
| `src/plugins/` | The plugin host: catalog, loader, registry and the bundler for external plugins |
| `src/layout/` | The pane layout engine: the dock tree, floating windows, where a launched pane opens and which pane a ticker opens in |
| `src/components/`, `src/ui/` | The shared UI kit every pane is built from |
| `src/sources/` | Data provider adapters (Gloom Cloud, SEC EDGAR) and the router that picks a provider for each request |
| `src/market-data/` | What panes read market data through: the request coordinator, its React hooks, quote display and exchange session calendars |
| `src/time-series/` | Chart specs and the series they draw: the field catalog, resolving a spec into data, transforms and studies |
| `src/data/` | Persistence: SQLite, the resource store, the config store and the plugin cache |
| `src/renderers/opentui/` | The terminal renderer |
| `src/renderers/dom/` | The DOM renderer the desktop view and the web app share: host primitives, controls, data table, dialogs, toasts and the page build |
| `src/renderers/electrobun/` | The desktop app: `bun/` is the native process, `view/` the desktop-only parts of the web view, `shared/` the protocol and RPC codec both use |
| `src/renderers/browser/`, `src/renderers/cloudflare/` | The web app and the Cloudflare Worker that serves it |
| `src/renderers/share/` | Public share pages |
| `src/cli/` | `gloom <command>`, including the `fn` and `shot` pane reports |
| `src/public/`, `src/types/` | The public plugin API, published as `gloomberb/*` (the `exports` in package.json) |
| `src/i18n/` | Locale dictionaries |
| `src/test-support/` | Shared test fixtures and fakes |
| `scripts/` | Build, release and CI check scripts |
| `docs/` | The user guide, data methodology and [pane conventions](docs/pane-conventions.md) |

## Checks

CI runs these on every pull request. Run them before you push:

```bash
bun run typecheck                # terminal, desktop Bun process, desktop view, browser, Worker, scripts, built-in plugin tests
bun run knip                     # unused files, exports and dependencies
bun run check:floating-promises  # promises nothing awaits or handles
bun test
```

`bun run typecheck` uses `tsc` for the scripts project to catch DOM library errors that `bun check` can miss. It uses `bun check` for the other projects when available. Run `bun run scripts/typecheck-all.ts --tsc` to match the nightly check.

CI also runs the checks for the areas a change touches, such as the plugin manifest, the web build and the UI benchmark, and a failing job names the command to run locally. [Checks by area](docs/checks.md) lists every one, including the two you run yourself.

Try UI changes in the app as well. [`.agents/skills/tui-testing/SKILL.md`](.agents/skills/tui-testing/SKILL.md) shows how to drive the terminal app from tmux; give it a throwaway `GLOOMBERB_HOME`.

### Pane chrome checks

Unit tests press a pane's header with synthetic events, which is how v0.16.1 shipped panes that only moved from the grip and the title. `scripts/pane-chrome` drives the real desktop shell in headless Chrome with real pointer input instead, over fixture layouts with no network: pane drags and resizes, drop targets, charts, text selection, the top bar, pane layout and the UI token audit.

`bun run check:pane-chrome` runs every step once (`--only <text>` picks steps by name). The Pane chrome workflow runs them on pull requests that touch the paths under `pull_request` in `.github/workflows/pane-chrome.yml`, and a failed step fails the pull request. [scripts/pane-chrome/README.md](scripts/pane-chrome/README.md) describes every check, the benchmarks beside them, and how to add a case.

## Tests

Tests run on `bun test` and sit next to the code they cover as `*.test.ts` or `*.test.tsx`.

### What to test

- Be selective: add or keep a test only when it protects behavior that is easy to break and hard to catch in review.
- Good test targets: parser/math/state complexity, async/cache/persistence behavior, integration boundaries, and regressions with a concrete failure mode that could plausibly return.
- Weak test targets: static metadata, default props, simple pass-through wiring, copied UI text, or behavior that is obvious from reading the implementation.
- Bug-fix tests are not automatically worth keeping. Keep them only when the bug came from non-obvious behavior or a boundary likely to regress.
- Do not keep low-value tests just because they already exist or improve coverage counts.
- When touching a test file, trim nearby low-value tests if the cleanup is clear and low-risk.

### Test helpers

- `src/test-support/` is the home for shared fixtures and fakes: a data provider with quote and financials factories, ticker records, news articles, resolved chart series and points, a stand-in broker, a doubled plugin runtime, plugin persistence, market sessions, a static app store (`createStaticAppStore`), pane providers and the `TestPaneFrame` footer shell, headless and CLI contexts, a Cloud API WebSocket fake and temporary databases. Put a new shared fixture there instead of declaring it inline in another test. A fixture only one feature's tests share can sit next to them in a `test-fixture.ts` (or `test-harness.tsx` for render helpers), which the published package leaves out.
- Every test file runs in one process, so module state one file leaves behind reaches the next. `bunfig.toml` preloads `src/test-support/preload.ts`, which resets that state before every test (today the crash reporter's queue); add a reset there for new module-level state a test can leave behind.
- Tests never send crash reports or usage counts. `bunfig.toml` preloads `src/test-support/test-env.ts`, which sets `GLOOMBERB_NO_TELEMETRY` and `DO_NOT_TRACK` for the test process and every process a test starts, and `src/test-support/telemetry-guard.ts`, which fails the test that lets a telemetry request reach the real `fetch`. A test that checks telemetry itself calls `allowTelemetryInTests()` from the guard, which clears the two variables for the test, and stubs where the report goes (`setCloudApiFetchTransport`, the reporter host's `send`).
- App launches in test, smoke and benchmark scripts use `scripts/test-app-env.ts` to force both opt-outs after environment overrides. Workflows that exercise the app set both at workflow scope too. Browser QA sets the navigator's Do Not Track signal before loading the app; build output and normal user launches keep their runtime telemetry settings.
- For a pending result, use `Promise.withResolvers()` rather than a local `deferred()` helper.
- `src/renderers/opentui/test-utils.tsx` renders into a test terminal. `createOpenTuiTestHarness` mounts one renderer per test and destroys it after every test, with `frame`, `emitKeypress`, `renderFrames`, `waitForFrameToContain` and `clickFrameText` on the current renderer; `testRender`, `emitKeypress` and `settleFrame` remain for lower-level use.
- `src/renderers/dom/test-utils.tsx` renders the desktop and web view into happy-dom: `createDomTestHarness`.
- A few features keep a harness beside their code, such as the command bar (`src/components/command-bar/surface/test-harness.tsx`) and chat.
- Plugins in their own repositories get the same fakes and render harness from `gloomberb/test-support`.

## Code rules

### Host imports

Built-in code under `src/` imports the host by relative path (`../../../ui`, `../../../components`, `../../../public/react`, `../../../theme/colors`). The `gloomberb/*` specifiers are the external-plugin API: Bun on Linux resolves them as a package self-reference, so typecheck and tests pass, but the Windows desktop bundle cannot resolve them and the Windows verify workflow on `main` fails. `src/architecture/import-boundaries.test.ts` fails on a `gloom` or `gloomberb/*` import in built-in code.

Core code outside `src/plugins/builtin/` should not import a specific built-in plugin. `src/architecture/core-builtin-boundary.test.ts` checks runtime sources, including type imports and dynamic imports, against `src/architecture/core-builtin-allowlist.json` and fails on new or stale file/plugin pairs. Move shared code to `src/<area>/` or `src/plugins/builtin/shared`; run `bun scripts/update-core-builtin-allowlist.ts` after removing an edge so the allowlist shrinks. If a new edge is necessary, regenerate the allowlist and explain why in the PR.

### Silent catches and floating promises

Core catch handlers must record real failures through `src/utils/log-failure.ts` or the caller's existing error surface; intentional ignores carry an `Intentional ignore: <specific reason>` comment of at least four words inside the handler, and logging handlers must not carry that marker. `src/architecture/silent-catches.test.ts` checks empty and constant-fallback catch/`.then` rejection handlers, including straight-line constant assignments, property deletion and collection `.delete`/`.clear` cleanup; it excludes the built-in chat plugin, and rejects invalid markers, new silent catches and stale allowlist entries. Run `bun scripts/update-silent-catch-allowlist.ts` after removing an allowed site so the generated allowlist shrinks.

A promise must be handled: awaited, returned, ended with `.catch(handler)` or `.then(onFulfilled, onRejected)`, or handed to something that owns it, such as `fireAndForget(request, label)`, a `Promise.all` that is itself awaited, or a variable or field that is read later. `Promise.allSettled` never rejects, so it needs nothing. Any other promise floats: its failure is lost or ends as an unhandled rejection while the caller carries on as if it worked. `void` alone does not handle a promise (`void save()` floats, `void save().catch(logFailure(...))` does not), `.finally` passes the rejection on, and so does a `.then` without a rejection handler. An arrow that returns a promise to a caller typed to expect nothing back, such as `onPress={() => save()}` or `setTimeout(() => save())`, drops it the same way. `bun run check:floating-promises` finds these with the type checker in `src/`, tests and the built-in chat plugin excluded, and fails on a new one and on a stale entry in `src/architecture/floating-promise-allowlist.json`; run `bun scripts/update-floating-promise-allowlist.ts` after fixing an allowed site so the allowlist shrinks. It does not yet look at async functions or function references passed where the caller expects nothing back (`onPress={save}`).

### In-memory caches

A built-in plugin that keeps loaded data in memory for a while uses `createTtlCache` (`src/data/ttl-cache.ts`): one rule for a fresh value, a load already out, a forced reload and a failed load, instead of a `Map` of timestamped entries with its own TTL constant. A cache whose keys are open-ended (one per ticker a reader opens) sets `maxEntries`, and `dropExpired` where its values are never read stale. Data that must survive a restart, or fall back to the saved copy when a refresh fails, uses `createPluginCache`. `src/architecture/ttl-caches.test.ts` fails on a new hand-rolled cache in `src/plugins/builtin/`; a site that is not a cache of loaded data is listed with its reason in `src/architecture/ttl-caches-allowlist.json`.

### One component for every renderer

A pane is one component that renders in the terminal, the desktop app and the web. Import UI from the kit and the plugin runtime, never from OpenTUI, Electrobun or the DOM directly; `src/architecture/import-boundaries.test.ts` fails when a renderer package is imported outside `src/renderers/`. On the desktop and the web, draw lines, markers, shapes and overlays with real DOM, CSS, canvas or SVG; drawing with terminal cell characters is for the terminal renderer only. Never fix a chart by turning off the kitty graphics renderer: keep kitty support and fix the cause.

### Shared UI kit

Basic UI must use the shared kit: actions, selectable and expandable rows, fields, tabs, lists and tables, headings and sections, labeled values, badges, dividers, and loading, error and empty states. When a repeated pattern is missing, extend the kit and migrate its callers; do not write another pane-local version. `Box` and `ScrollBox` remain layout primitives, and raw `Text` and custom surfaces are fine for domain content, charts and specialized editors. External plugins use the same components through `gloomberb/components`.

## Panes and plugins

[PLUGINS.md](PLUGINS.md) is the guide to building a plugin and its APIs. [docs/pane-conventions.md](docs/pane-conventions.md) covers how a pane is put together: where actions, status and warnings go, detail stacks, load-more lists, tabs, forms, reserved keys, and a checklist for a new pane. The rules that come up most in review:

- The pane footer shows what changes (loading, error, stale, auth state), whose data it is when it is not Gloom Cloud's, its date when it is not today's, the delay clock and anything else that leads to Pro, and the pane's action keys. No Gloom Cloud, load ages, live or real-time words, fixed labels, row counts or generic keyboard hints there, and no button rows in the body. [What a footer says](docs/pane-conventions.md#what-a-footer-says) has the full rule.
- Never show internal provider or source identifiers in a pane (`provider:*`, raw feed names). Say what the data is instead: real-time, 15m delayed, settlement, as of a date. Gloom Cloud is the public market-data service.
- Say each thing once. When a pane title or detail header names the item, the body starts with metadata or content.
- Methodology, model assumptions and usage explanations go in `docs/`, not in always-visible pane text or new info buttons. Units, source dates and active data failures stay in context.
- Everything interactive works with the mouse and the keyboard.

### Built-in plugins

Only independently owned, registered product areas implement `GloomPlugin`. Larger built-ins may compose internal `PluginModule` objects for panes, commands, capabilities and lifecycle code, but those modules have no identity, toggle or version of their own, and smaller built-ins declare their contributions directly. A module persists under its plugin's state namespace, unless it moved from another plugin: its entry then keeps the namespace it had (`{ module, stateId }`), so its users keep their pane state, settings and caches. `PluginModule` is an internal organization tool, not a second plugin API: external plugins export one `GloomPlugin`.

## Pull requests

- Keep each pull request to one change, and send unrelated cleanups separately.
- Title it with a plain sentence saying what changes, such as "Pin the FX staleness test to a weekday".
- In the description, say why, list the changes, and say what you verified: the checks you ran and, for anything visible, a screenshot from the terminal or the desktop app, attached to the description rather than committed; coding agents use `scripts/pr-assets.sh` for theirs.
- Write the title, description, commit messages and branch name for an outside reader. Leave out internal tracker ids and links, private repositories and internal notes; when a change needs a server change too, say "needs the matching server change". The PR text check fails a title or description that does not, and the Tracked files check scans every file in the repository; `./scripts/check-private-references.sh` runs it locally.
- Keep user-visible behavior the same unless changing it is the point, and update `docs/` when it changes.
- The README is a short front door: what it is, how to install it, how to start. Do not add function lists, feature guides, privacy detail or release notes to it. A new function goes in the website's function catalog, and explanations go in `docs/`.
- Anything reachable from the `exports` in package.json is public API that external plugins depend on. Deprecate before removing or renaming it: mark it `@deprecated`, point at the replacement, and keep it working.

## Release workflows

Stable macOS signing and publication use the `release` environment, which accepts only `v*` tags. Nightly macOS signing and the manually dispatched Homebrew verification use `signing-main`, restricted to the `main` branch. Terminal web deployment uses `web-production`, also restricted to `main`.

The shared build accepts only the seven named Apple signing inputs. Environment secrets with those names take precedence over repository secrets, including after repository fallbacks are removed: callers still pass each name explicitly, and the macOS job selects the environment. This follows GitHub's [reusable workflow secret rules](https://docs.github.com/en/actions/how-tos/reuse-automations/reuse-workflows#using-inputs-and-secrets-in-a-reusable-workflow). Registry plugin checks do not receive those inputs. Cloudflare credentials are supplied only to the web deployment step, not installation or browser compilation.

The build jobs attest every file they upload with build provenance. They are the only jobs given `attestations: write`, and the registry plugin check gets neither that nor `id-token: write`. Release and Nightly publish a file only when an attestation from the same run names it with its digest (`scripts/check-built-files.ts`), so a release held back for a missing build still publishes after `gh run rerun <run> --failed`, and a file changed after its build fails the check. A downloaded release file can be checked the same way:

```bash
gh attestation verify gloomberb-linux-x64.gz --repo gloom-sh/gloomberb \
  --signer-workflow gloom-sh/gloomberb/.github/workflows/build-release-assets.yml
```

The npm package also carries `src/cli/pane-functions/catalog-snapshot.json`, which is not in git: what `gloom catalog` and `fn` read so they need not load every built-in plugin. The build workflow's `catalog-snapshot` job writes and attests it, and the release job copies it into the package once `check-built-files.ts` has matched it to that attestation, so the job that publishes still installs nothing. The standalone binaries and the desktop app's terminal write their own while they build (`scripts/build.ts`, `scripts/desktop-tui-bundle.ts`). Where the file is absent, a source checkout or the recovery publish below, the plugins are asked and print the same.

GitHub refuses a release, and the tag it creates, for a commit whose `.github/workflows` differ from the default branch's unless the token has the `workflows` permission, which the publish jobs do not have. A stable release tags main's head, so it is unaffected. Nightly picks the newest verified commit whose workflows match main's head (`scripts/nightly.ts plan` says which it passed over), and its publish job checks once more right before the draft: if main changed a workflow during the build, nothing is created, the run ends green with a notice, and the next run builds again.

To retry publishing `@gloom-sh/terminal` for an existing stable release, dispatch at that same tag, not at `main`:

```bash
gh workflow run release.yml --repo gloom-sh/gloomberb --ref v0.19.0 -f tag=v0.19.0
```

Use the actual release tag in both places. The tag must contain the workflow revision with this recovery path. The recovery job checks that the dispatch ref and requested tag match, then checks the package version. It does not build release assets, update Homebrew, or refresh screenshots. Publishing uses Node 22 and npm 11.21.2 for trusted publishing.

Both npm publishing jobs use the `release` environment. Check the package's existing [trusted publisher configuration](https://docs.npmjs.com/trusted-publishers/): repository `gloom-sh/gloomberb`, workflow filename `release.yml`, and `release` if its optional environment field is constrained. These fields are case-sensitive. The jobs retain `id-token: write`; npm requires CLI 11.5.1+ and Node 22.14.0+. No test publication is needed to review this configuration.

## Browser development

```bash
bun run web:build
bunx wrangler dev
```

Validate the public artifacts with `bun run web:audit` and `bun run cloudflare:dry-run`. The top level of `wrangler.jsonc` is the local configuration. After verification passes on `main`, GitHub Actions deploys `term.gloom.sh` with its `production` environment (`wrangler deploy --env production`). The private Gloom Cloud API is deployed separately.

Cloud REST and WebSocket traffic uses the same-origin `/api` path, which the Worker forwards only to `https://api.gloom.sh`; it is not an arbitrary network proxy. Public shares open under `/s/:id` in a separate slim bundle. Share creation and owner deletion use the signed-in Gloom Cloud session through the same API path; public reads require no account.

See the [browser guide](docs/browser.md) for account requirements and supported features.

## Localization

- Locale dictionaries live in [src/i18n](src/i18n), keyed by the original English UI text. Missing entries safely fall back to English.
- Shared render sinks call `t()` / `tf()` / `tc()` for pane titles, the command bar, menus, settings, tabs, help, and onboarding.
- Finance abbreviations such as BID, ASK, and CHG% intentionally remain in English for terminal conventions and fixed-width alignment.
- CJK wide characters and grapheme clusters are measured by [src/utils/format.ts](src/utils/format.ts) using terminal display-cell widths.
