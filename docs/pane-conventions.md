# Pane conventions

[Back to README](../README.md) · [Plugins](../PLUGINS.md) · [Contributing](../CONTRIBUTING.md)

Every pane renders from one React component across terminal (OpenTUI), desktop (Electrobun), and web (`term.gloom.sh`). Follow these conventions whenever adding or editing a pane, tab, footer, or shared control.

## Principles

1. **One convention per element:** use the shared UI kit (`src/components/`, `src/ui/` for built-ins; `gloomberb/components`, `gloomberb/ui` for external plugins). Do not build pane-local buttons, tabs, tables, badges, inputs, or status banners.
2. **Tokens instead of raw values:** use theme colour roles and design tokens (`src/theme/ui-tokens.ts` / `--gloom-*` CSS variables), never hardcoded pixel sizes, weights, radii, or colours.
3. **Renderer parity without lowest-common-denominator hacks:** on desktop and web, draw charts, lines, and overlays with real DOM/CSS/SVG/canvas; reserve terminal cell characters for OpenTUI. Everything interactive must support both keyboard and mouse.
4. **Say each thing once:** never repeat a pane title, ticker name, or detail header inside the body. Put methodology and long explanations in `docs/`, not permanent pane chrome.

## Design system

Desktop and web views adhere to a fixed token scale enforced by CI:

- **Type scale & weights:** only `--gloom-type-*` sizes and the two allowed `--gloom-weight-*` weights (`regular`, `semibold`).
- **Spacing, radii & inset:** use `--gloom-space-*`, `--gloom-radius-*`, `--gloom-inset`, and `--gloom-elevation` tokens.
- **Kit page:** run `bun run kit:page` (`scripts/pane-chrome/kit-fixture.tsx`) to inspect every shared component family across themes and widths.
- **One floor:** every pane body is the page colour (`paneBg()`), as tables and charts are. Focus shows in the title bar and frame, never in the body's tint.
- **Text levels:** `textBright` for what a row is, `text` for figures and prose, `textDim` for labels and metadata, `textMuted` for hints. A theme keeps them four steps apart (`src/theme/themes.ts`), so pick by meaning, never to make something a little lighter.
- **Tones mean one thing:** `warning` asks for attention (stale, delayed, a limit close by, a mixed-up figure), `positive` and `negative` say which way a figure went. A chart's only line takes the accent (`borderFocused`), a figure that matters `textBright`, and series told apart by name the palette (`SERIES_COLORS`).
- **Motion:** state changes fade in about 110 ms and overlays in at most 180 ms, nothing loops at rest, and `prefers-reduced-motion` turns all of it off.
- **Selection:** the focused pane's chosen row is the selection at full strength; every other pane's is the quiet one. Tables get both from `--gloom-selected`; anything else drawing a selection uses `useSelectionFill`.
- **Literals check:** `src/architecture/ui-literals.test.ts` catches raw type/weight/radius/shadow/colour literals outside `src/architecture/ui-literals-allowlist.json`.

## Anatomy

A standard pane consists of:
1. **Pane chrome (host-owned):** title bar, focus/link indicator, pane menu, pop-out/close controls.
2. **Optional top strip:** `usePaneTabs` (tabs) and/or `QueryBar` (filters and inline search). Never add custom body toolbars that duplicate footer actions.
3. **Body:** `DataTableView`, `ChartTableHeader`, `ScrollBox` / `DetailScrollBody`, or `PaneStatusBody` (loading, error, empty states).
4. **Footer (`usePaneStatusFooter` / `usePaneNoticeFooter`):** one high-signal bottom row.

## What a footer says

The pane footer is the pane's most valuable row. Show ONLY what the reader needs there and cannot see elsewhere:

- **State:** loading/refreshing (mark progress-only segments with `progress: true` so desktop doesn't jump-insert a footer row during refreshes), errors, stale/cached indicator, or auth prompt.
- **Source attribution:** only when the data is NOT from Gloom Cloud (e.g. a connected broker, exchange, or outside publisher). Never display `"Gloom Cloud"` or internal provider ids (`provider:*`, raw feed slugs).
- **Data date:** only when the data is NOT from the reader's today (on their clock, see Times).
- **Plan / delay:** Pro preview/lock note, limits, and the upgrade shortcut (`CLOUD_PLAN_KEY`) when relevant. Register the delay clock (`delayedFooterSegment`) here too: the terminal draws it in the footer (`◷15m delayed`), the desktop and the web beside the pane's title, where a press opens the upgrade.
- **Pane actions:** preserve concise pane-specific shortcuts (`hints`) in the footer instead of body button bars.

**Never put in a footer:** `"Gloom Cloud"`, `"updated 2m ago"` / load ages, `"live"` or `"real-time"`, market open/closed status, today's date, fixed pane titles, row counts, or generic keyboard hints (`Esc`, `Enter`, `j/k`).

## Lists, tables, charts, and tabs

- **Tables:** use `DataTableView` with right-aligned numbers, `MISSING_VALUE` (`-`) for missing cells, keyboard + mouse selection, sortable headers, and `usePaneRefreshKey` for `r`.
- **Columns that say nothing go:** `omitWhenSame` hides a column whose rows all read alike, `omitWhenEmpty` one with nothing in it; exports keep both. Say the shared fact once instead: a unit in the figures' header (`unitInHeader`), a date or a period in the footer.
- **A listing in a cell:** set the cell's `listing` (`listingCell` does), so the desktop and the web show its price and year when the pointer rests on it. `TickerBadge` has it built in.
- **Moving prices:** a cell takes `tick` (`useQuoteFlashMap`) for the brief wash when its figure moves. Never animate a figure any other way.
- **Copy and menus:** on the desktop every table offers its cell and its row on a right click, and everywhere it copies its row on `Cmd+C` by itself. Add only what is the pane's own.
- **Chart over table:** use `ChartTableHeader` + `useChartTableSelection` so selecting a row highlights the chart point and vice versa.
- **Tabs:** use `usePaneTabs` (`dense: true` when compact). Keep tab state in `usePluginPaneState`.
- **Empty panes:** say what is missing in one line, offer the one action that fills it, and pass `example` (`TableExample`) where a new reader would not know what the pane is for: three made-up rows, dimmed, never in a capture or an export. A table that never had a row hides its header by itself.
- **Failures:** said once. When the body says why nothing loaded (`PaneStatusBody`, `EmptyState` with `status="error"`), a footer status with the same words is dropped by itself.
- **Trees:** a name's place is its leading blanks, two a level; a group's chevron stands at its own level, so its lines read under its name.
- **Names in a status:** the name the row shows (`DXY stale`), never the feed's symbol (`DX-Y.NYB`); see `quoteBoardStatus`.
- **Boards with a list of their own** open on it when no ticker is typed (`argOptional` without `openWithoutArg`), never on a form with nothing to fill.
- **Tooltips:** give a control `title`; the desktop and the web draw it in the app's own style. Never use the browser's.
- **Forms:** use `FieldRow`, `Input`, `Select`, `Button`, and `openFormModal` / `choiceDialog` / `textPromptDialog`. Never intercept printable keys while an input is focused (`useAppInputCapture`).

## One date format

A calendar day reads `21 Aug 2026`, or `21 Aug` where the year is plain: `formatDay`, `dayCell` in a table, `formatDaysInText` for a day inside a sentence. Stat grids, key-value rows, query bars, notices and footers write a raw `2026-08-21` this way by themselves. Exports keep the ISO day, and a day cell carries it as its `value`.

## Money

- **Panes** put the currency's sign first, after a minus: `$3.22T`, `HK$4.87B`, `-€77.30M` (`formatCompactMoney`), and `formatMarketPriceWithCurrency` for a price. A minor unit (pence, cents) keeps its code after the figure.
- **A column in one currency** names it in the header (`EPS USD`) and leaves the cells bare.
- **The CLI and exports** write the code (`3.22T USD`), as their text leaves the screen that says which dollar.

## Times

One clock everywhere: the `timezone` setting, else the system's zone (`readerClockZone()` in `src/utils/utc-time.ts`). Never print a bare UTC time or the host's clock unnamed.

- **Table columns:** set `clockLabel` (DataTable `ColumnConfig`) or `clockHeader` (headless text), and the header names the zone (`TIME SGT`); cells stay short (`formatReaderDayTime`, `formatReaderWeekdayTime`). Keep `label` / `header` as `X UTC` for exports.
- **A time standing alone** names its zone: `formatReaderClockLabel`, `formatReaderMoment`, `formatReaderStamp`, `formatReaderAt`, footer stamps (`footerStamp`).
- **Exports** (CSV, NDJSON, JSON) keep ISO UTC values.
- **Day definitions** stay in UTC and say so (`since 00:00 UTC`, a `00:00 UTC` bar, a UTC day), as do inputs that take UTC.
- **Venue clocks** stay where the venue's time is the point (a tape in exchange time, intraday chart axes); a 24-hour market's chart reads UTC, its day.
- **A calendar of scheduled releases** lists UTC with the reader's clock beside it (`readerClockBeside`).
- **Pictures** (`shot`) use the reader's clock, including the system zone when no zone is set.
- Panes that format at render subscribe with `useReaderClockZone()` so a change of setting redraws them.

## Stack

For list + detail drill-downs, use `PageStack` + `DetailScrollBody` so Backspace/Escape and the back header behave uniformly across panes. Every body taller than its container must sit inside a `ScrollBox` or `DetailScrollBody` so nothing clips unreachable off the bottom edge (enforced at 480 px desktop height and 110x24 terminal cells).

## Reserved keys

Do not override global shell shortcuts: `Ctrl+P` (command bar), `` ` `` (ticker search), `Alt+H/J/K/L` (pane focus), `Ctrl+W` (close pane), `F11` (fullscreen), `?` (pane docs), `,` (pane settings). Inside a focused pane without active text input: `j/k` or `Up/Down` navigate rows, `Enter` activates, `Escape`/`Backspace` steps back, `/` focuses search, `r` refreshes.

## Switching views

- `h` / `l` (also Left / Right) step through the pane's main tabs.
- `{` / `}` (or `Ctrl+Alt+PageUp` / `Ctrl+Alt+PageDown`) cycle the active tab's nested views. If there are no nested tabs, they cycle the pane's view switch or range instead.
- `(` / `)` (or `Alt+PageUp` / `Alt+PageDown`) cycle a third-level strip when one is present.
- `[` / `]` (or `Alt+Up` / `Alt+Down`) step through pane-specific items such as expiries, sort columns, or chart drawings. Use the shared pane-item actions for these, not literal key checks.
- Charts step instead of cycling, and stop at either end: `{` / `}` make the bars finer or coarser and `(` / `)` the range shorter or longer.
- In the terminal, a strip marks its open option with the pair that moves it, as the user has it bound: `{Statements}`, `(Annual)`. The main tabs, a strip no pair moves, and keys that are not a matching pair of brackets keep `[Overview]`. The shared strips draw this themselves; a pane that steps a `QueryBar` choice itself, as a chart does, names the pair with `navigation: "view"` or `"subview"`.

Rebind these Navigation actions in **Help → Shortcuts**. The pane menu (`.`) shows the current keys for pane actions, and F1 lists the navigation shortcuts. Footer hints, pane menus and the Help reference name only the first key of a pair (`navigationKeyLabel`, `navigationPairLabel`), so a hint reads `() range`, not every alternate; the alternates keep working and Help → Shortcuts lists them. Wrap the body of a nested tab in `NestedPaneTabs` and scope hidden bodies with `PaneFooterScope`, so only visible controls receive shortcuts. Use `QueryBar.view` for view and range switches, and `SegmentedControl` with `paneView` for standalone view switches, not form fields.

## Holding the line

Every UI change is verified across all panes and plugins:

- **`bun run check:ui-tokens`:** checks every rendered desktop view against the type, weight, radius, inset, and reach rules (480 px height, no unreachable clipped content). Justified exceptions go in `src/architecture/ui-tokens-allowlist.json` with a reason.
- **`bun run check:terminal-reach`:** opens every function in OpenTUI at 110x24 cells and fails on clipped unreachable rows.
- **`bun run ui:benchmark --base origin/main`:** diffs every view against `main` and reports `"N of M views changed"` so only intended views move. Attach blast-radius sheets to UI PRs.
- **`bun run check:pane-chrome`:** verifies real pointer drag/resize, charts, selection, and top bar in headless Chrome.

## New pane checklist

- Uses shared kit components and theme tokens (`bun run check:ui-tokens` passes).
- Works in terminal, desktop, and web with keyboard and mouse.
- Footer follows [What a footer says](#what-a-footer-says) (no provider ids, no `"Gloom Cloud"`, no load ages).
- No title/header duplication inside body; scrollable body (`ScrollBox` / `DetailScrollBody`) so nothing clips at 480 px or 110x24.
- Supports `r` refresh, `?` docs target (`src/plugins/builtin/app/docs/targets.ts`), and `headless` definition when applicable.
- Registered in `plugin-manifest.json` (`bun run plugins:manifest`) and covered by `src/cli/pane-functions/catalog-snapshot.test.ts`.
