# Checks by area

[Back to CONTRIBUTING](../CONTRIBUTING.md#checks)

Every change needs `typecheck`, `knip`, `check:floating-promises` and `test:changed`. If yours touches one of these areas, run its check too. CI runs them all except the one marked *local*, and a failed job names the command to run.

| You changed | Run |
|---|---|
| **Any file you add** | `./scripts/check-private-references.sh`<br>`./scripts/check-tracked-binaries.sh` |

Files stay under 1 MiB, and pictures go only in `assets/`, `docs/assets/`, `src/assets/`, `icon.iconset/` or `plugin-icons/`. Screenshots for a review go in the pull request description.

## Plugins

| You changed | Run |
|---|---|
| **A built-in plugin's id, name, panes or capabilities** | `bun run plugins:manifest:check`<br>Fix with `bun run plugins:manifest` |
| **What `gloom catalog` says about a function** | `bun test src/cli/pane-functions/catalog-snapshot.test.ts` |
| **A plugin in the web app, or its `hosts`** | `bun run web:proxy-hosts:check`<br>Fix with `bun run web:proxy-hosts` and `bun run plugins:manifest` |
| **The public plugin API** (`exports`) | `bun test src/public/public-api.test.ts`<br>`bun run plugins:registry:check` |

A new built-in plugin also goes in `src/plugins/catalog-lazy.ts`, and in `src/plugins/catalog-data.ts` if it brings market data or news. Before you remove or rename an export, read [plugin compatibility](../PLUGINS.md#plugin-compatibility).

## Builds

| You changed | Run |
|---|---|
| **Desktop view** | `bun run desktop:view:build` |
| **Web app, share page or Worker** | `bun run web:audit`<br>`bun run cloudflare:dry-run` |
| **Build scripts, terminal entry, dependencies or the modules plugins import** | `bun run build`<br>`bun run plugins:registry:packaged --terminal dist/gloomberb-<target>.gz --desktop-tui` |
| **The company report image** (`DES`), *local*, needs Chrome | `bun --no-env-file scripts/smoke-des-render.ts` |

## UI

| You changed | Run |
|---|---|
| **Anything drawn on desktop or web** | `bun run check:ui-tokens --only <function codes>`<br>`bun run ui:benchmark --base origin/main --only <function codes>` |
| **Pane title bars, dragging, the DOM renderer** | `bun run check:pane-chrome`<br>`bun run benchmark:pane-drag:compare --base <main checkout>` |

Name the functions you changed (`--only DOCS,LAY`): every pane takes over 20 minutes. CI checks the tokens on all of them, and the `ui-benchmark` label on a pull request makes the full sheet there. Attach the sheet from `ui:benchmark` to the pull request. It shows every pane your change moved: see [Holding the line](pane-conventions.md#holding-the-line).

## Speed

| You changed | Run |
|---|---|
| **Tables, rendering or market data stores** | `bun run benchmark:tui:compare --base <main checkout>`<br>`bun run benchmark:tui:memory`<br>Both need tmux |
| **Cloud sync, portfolio analytics or desktop messages** | `bun scripts/pane-chrome/sync-poll.ts --check`<br>Needs Playwright WebKit |
