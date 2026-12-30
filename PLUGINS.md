# Building plugins

[Back to README](README.md) · [Pane conventions](docs/pane-conventions.md) · [Market data plugins](docs/market-data-plugins.md) · [Contributing](CONTRIBUTING.md)

A plugin adds panes, functions, data or brokers to Gloom. You write it once in React with Gloom's own UI kit, and the same code runs in the terminal and on the desktop.

[**Your first pane**](#your-first-pane) · [What a plugin can add](#what-a-plugin-can-add) · [Settings and state](#settings-and-state) · [Publish it](#publish-it) · [Official plugins](#official-plugins-that-need-git)

## Your first pane

**1.** Make a folder with two files.

`hello-pane/gloom.json`

```json
{
  "id": "hello-pane",
  "name": "Hello Pane",
  "version": "1.0.0",
  "description": "Minimal example pane plugin",
  "entry": "index.tsx",
  "minGloom": "0.20.0"
}
```

`hello-pane/index.tsx`

```tsx
import { Box, Text } from "gloomberb/ui";
import { SectionHeading } from "gloomberb/components";
import { useThemeColors } from "gloomberb/react";
import type { GloomPlugin, PaneProps } from "gloomberb/types/plugin";

function HelloPane({ width, height }: PaneProps) {
  const colors = useThemeColors();
  return (
    <Box width={width} height={height} flexDirection="column" padding={1}>
      <SectionHeading title="Hello" />
      <Text fg={colors.text}>Running across terminal, desktop, and web.</Text>
    </Box>
  );
}

const plugin: GloomPlugin = {
  id: "hello-pane",
  name: "Hello Pane",
  version: "1.0.0",
  panes: [{
    id: "hello",
    name: "Hello",
    icon: "H",
    component: HelloPane,
    defaultPosition: "right",
  }],
  paneTemplates: [{
    id: "hello-pane",
    paneId: "hello",
    label: "Hello",
    description: "Open the Hello pane",
    shortcut: { prefix: "HELLO" },
    createInstance: () => ({ placement: "floating" }),
  }],
};

export default plugin;
```

**2.** Link the folder, check it and start Gloom.

```bash
gloom plugin link ./hello-pane
gloom plugin doctor hello-pane
gloom
```

**3.** Press `Ctrl+P`, type `HELLO` and press Enter.

After an edit, restart Gloom. `gloom remove hello-pane` takes the link away and leaves your folder alone.

For a complete plugin to copy from, see [gloom-hackernews](https://github.com/gloom-sh/gloom-hackernews).

## Developing a plugin

- **Import only from `gloomberb/*`**, never from OpenTUI, Electrobun or the DOM. That is what lets one plugin run everywhere.
- **List `gloomberb` and `react` as `peerDependencies`.** Gloom serves its own copies. Add `gloomberb` as a dev dependency too, so your editor and tests find the types.
- **Fetch with `httpFetch`** from `gloomberb/utils`. A plain `fetch` to another site is blocked by the browser rules of the desktop and web apps.
- **Run `gloom plugin doctor`** before you publish. It checks the entry, the id, the imports, the declared hosts and the desktop build, and exits with an error when one fails, so it works in CI.

| Import | For |
|---|---|
| `gloomberb/ui`, `gloomberb/components` | Layout, text, tables, tabs, fields |
| `gloomberb/react` | Hooks for data, settings, state and navigation |
| `gloomberb/types/*` | `GloomPlugin`, `PaneProps` and the data types |
| `gloomberb/capabilities`, `gloomberb/market-data` | Data providers |
| `gloomberb/time-series` | Chart series |
| `gloomberb/i18n` | Translations |
| `gloomberb/test-support` | Fakes and test helpers |

The rest are under `exports` in [package.json](package.json), and the plugin type itself is in [plugin-definition.ts](src/types/plugin-definition.ts).

**Colours:** take them from `useThemeColors()`, so a pane follows the theme. A figure that went up or down, a buy or a sell takes `priceColor(value, colors)` from `gloomberb/theme` (or `colors.marketUp` and `colors.marketDown`, and the `marketUp` and `marketDown` tones of the shared components): some people read red as a gain and turn the two around. `positive` and `negative` are for states such as connected or failed, which never turn. A chart line or a cell you keep between renders lists those `colors` among what it is made from, so it is redrawn when they change.

**Footer:** `usePaneFooter` and `usePaneNoticeFooter` from `gloomberb/components`. A footer part in the `warning` or `negative` tone goes behind the pane's one `⚠` by itself; give the segment a `notice` to say it as a full sentence there (in a plain tone it is a note, which leaves the `⚠` muted), and `inWords` for the few cases whose words stay in the footer ([which ones](docs/pane-conventions.md#warnings)).

## What a plugin can add

Declare these on the plugin object:

| Field | Adds |
|---|---|
| `panes` | A pane. With a `headless` definition it also answers `gloom fn` and Ask Gloom |
| `paneTemplates` | The function that opens it: `shortcut: { prefix: "HELLO" }` |
| `capabilities` | Data: `assetDataProvider`, `newsProvider` or `chartSeriesProvider` ([guide](docs/market-data-plugins.md)) |
| `series` | Lines in the data catalog ([below](#data-catalog-series)) |
| `broker` | A broker account: positions, orders, quotes |
| `cliCommands` | A `gloom` command |
| `configSchema` | Settings the plugin needs before it works, such as an API key |
| `slots` | `status:widget`, an item in the status bar |

Register these in `setup(ctx)`, and clean up in `dispose()`:

| Call | Adds |
|---|---|
| `ctx.registerCommand` | A command in the command bar |
| `ctx.registerTickerResearchTab` | A tab in a company's research pane (`DES`) |
| `ctx.registerColumn` | A column in watchlists and portfolios |
| `ctx.registerTickerAction` | An action on a ticker |
| `ctx.registerShortcut` | A keyboard shortcut |
| `ctx.registerContextMenuProvider` | Items in a right-click menu |

### Data catalog series

A series shows up in the data catalog (`CAT`) and can be charted next to any other.

```typescript
import { defineSeries } from "gloomberb/time-series";
import { httpFetch } from "gloomberb/utils";

export const containerRate = defineSeries({
  id: "shipping:container-rate",
  name: "Container freight rate",
  unit: "USD",
  frequency: "weekly",
  async load({ signal }) {
    const response = await httpFetch("https://api.example.com/rates", { signal });
    const rows: Array<{ day: string; usd: number }> = await response.json();
    return rows.map((row) => ({ date: row.day, value: row.usd }));
  },
});
```

Put it in the plugin's `series`, or call `ctx.registerSeries` for a list you load first. When there is nothing to return, throw an `Error` that says why: the chart shows that sentence. A plugin that reads its own CSV files can use `parseSeriesCsv` from the same import.

## Settings and state

| What to keep | Use |
|---|---|
| A choice the user sets on one pane | `settings` on the pane, read with `usePaneSettingValue(key, fallback)` |
| Where the user was: tab, sort, search | `usePluginPaneState(key, fallback)` |
| A setting for the whole plugin | `configSchema`, read with `ctx.configState.get(key)` |
| A secret | `promptSecret`, then your own credential store |

`Ctrl+,` opens a pane's settings. Fields can be a toggle, text, a select, a multi-select or an action button. `quickSettings` puts a toggle next to the pane's title.

`promptSecret` is on an action button's context. It shows a masked field and gives the value to your action only: Gloom does not save or log it. Older versions of Gloom lack it, so list the button only when `canPromptSecret` is true. Never keep a secret in a text field, a plugin setting or your code.

## Network access

List every host your plugin talks to, in `gloom.json` and on the plugin object. People see the list before they install.

```json
{ "id": "my-feed", "hosts": ["api.example.com"] }
```

A parent domain covers its subdomains.

## Where plugins run

| | Runs your plugin | Installs plugins |
|---|---|---|
| Terminal | Yes | Yes |
| Desktop app | Yes | Yes |
| [Web app](https://term.gloom.sh) | Only the ones built into it | No |

A plugin is code that runs with your session, and a browser page has no safe place to put it. So the web app carries [a fixed list](src/plugins/web-bundled.ts) instead.

To add one there, open a pull request that puts it in that list and in `devDependencies`, then run `bun run web:proxy-hosts` and `bun run plugins:manifest`. The plugin needs `"web"` in `targets`, all its `hosts`, and its pane ids under `contributes.panes` in `gloom.json`, so its panes stay open with a reload button if the code cannot load.

## Publish it

Put the plugin in a public GitHub repository and give it the topic `gloom-plugin`. It then appears at [gloom.sh/plugins](https://gloom.sh/plugins) and in the Plugins pane (`PL`). Anyone can also install it by name:

```bash
gloom install your-name/your-plugin
```

An `icon.svg` next to the entry file becomes its logo.

## Plugin compatibility

Everything under `exports` in `package.json` is public API. We mark an export `@deprecated` before we remove it, and test the plugins in the directory against each change.

- Set `minGloom` in `gloom.json` to the oldest version of Gloom your plugin works with.
- To call Gloom Cloud, use `cloudRequest` from `gloomberb/cloud` in a client of your own, not `ctx.apiClient`.

## Plugin translations

`t` and `tf` from `gloomberb/i18n` translate words Gloom already has. For your own, register them in `setup`, and call the function you get back in `dispose`:

```typescript
import { registerTranslations, tPlugin } from "gloomberb/i18n";

const stop = registerTranslations("hello-pane", "es", { ready: "Listo" });
const label = () => tPlugin("hello-pane", "ready", "Ready");
```

## Official plugins that need Git

These live in their own repositories. During setup, Gloom uses Git to install the recommended plugins you select in the background. After an upgrade, Gloom can also restore plugins that used to be built in.

| Plugin | Functions |
|---|---|
| [TV](https://github.com/gloom-sh/gloom-tv) | `TV` |
| [Substack](https://github.com/gloom-sh/gloom-substack) | `SUB` |
| [X Feed](https://github.com/gloom-sh/gloom-twitter) | `TWIT` |
| [Polls](https://github.com/gloom-sh/gloom-polls) | `POLL` |
| [Prediction Markets](https://github.com/gloom-sh/gloom-prediction-markets) | `PM` |
| [World Map](https://github.com/gloom-sh/gloom-map) | `MAP` |
| [Bio & FDA](https://github.com/gloom-sh/gloom-bio) | `TRIAL` `FDA` |
| [Government Awards & Congress](https://github.com/gloom-sh/gloom-gov) | `AWARDS` `CG` |
| [Alternative Data Feeds](https://github.com/gloom-sh/gloom-alt-data) | `HIRE` `APPS` `BUZZ` `STORES` `AKPI` |
| [Power & Grid](https://github.com/gloom-sh/gloom-power) | `POWER` `EPWR` |
| [TheBuildout](https://github.com/gloom-sh/gloom-buildout) | `TBO` `TBOC` |
| [BYOK AI](https://github.com/gloom-sh/gloom-byok-ai) | `AGENT` `AI` |
| [Interactive Brokers](https://github.com/gloom-sh/gloom-ibkr), [IBKR Gateway](https://github.com/gloom-sh/gloom-ibkr-gateway) | `IBKR` |
| [Public](https://github.com/gloom-sh/gloom-public), [Robinhood](https://github.com/gloom-sh/gloom-robinhood), [SimpleFIN](https://github.com/gloom-sh/gloom-simplefin) | Account sync |

[Backtest](https://github.com/gloom-sh/gloom-backtest) (`BT` `BTST`) and [Reverse DCF](https://github.com/gloom-sh/gloom-reverse-dcf) (`RDCF`) are offered when you type their code.

Each installs at an exact commit we reviewed. Without Git or a connection, Gloom starts normally and tries again at the next launch; `gloom doctor` names what is missing. Turn off or remove any of them in the Plugins pane (`PL`).
