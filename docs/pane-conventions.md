# Pane conventions

[Back to README](../README.md) · [Plugins](../PLUGINS.md) · [Contributing](../CONTRIBUTING.md)

One React component draws a pane in the terminal, on the desktop and on the web. These rules keep every pane looking and working the same.

```
┌─ GP NVDA ─────────────────────────────── ? … ─┐  title bar   drawn by the app
│ Overview  Chart  Financials                   │  tabs        usePaneTabs
│ Range 1Y   Bars Daily                         │  query bar   QueryBar
├───────────────────────────────────────────────┤
│                                               │
│  table, chart or text                         │  body        DataTableView, ScrollBox, …
│                                               │
├───────────────────────────────────────────────┤
│ ◷15m delayed                  [s]eries  More  │  footer      usePaneStatusFooter
└───────────────────────────────────────────────┘
```

## Principles

1. **Use the shared kit.** Built-in code takes components from `src/components/` and `src/ui/`, plugins from `gloomberb/components` and `gloomberb/ui`. Never write your own button, tab, table, badge or status banner.
2. **Use tokens.** No pixel sizes, weights, corner radii or colours of your own.
3. **Draw natively.** On the desktop and web use DOM, CSS, SVG or canvas. Cell characters are for the terminal.
4. **Keyboard and mouse.** Everything interactive works with both.
5. **Say each thing once.** No pane title, ticker or header repeated in the body. Long explanations go in `docs/`.

## Design system

Every shared component is drawn in [kit-fixture.tsx](../scripts/pane-chrome/kit-fixture.tsx), in each of its states.

### Tokens

Defined in `src/theme/ui-tokens.ts` and as CSS variables in `src/renderers/dom/styles.css`.

| Token | Value | Use |
|---|---|---|
| `--gloom-type-caption` | 10 px | Key caps only |
| `--gloom-type-ui` | 12 px | Tables, controls, tabs, labels |
| `--gloom-type-body` | 14 px | Text people read |
| `--gloom-type-heading`, `-title` | 16, 20 px | Headings, titles |
| `--gloom-weight-regular`, `-bold` | 400, 700 | The only two weights |
| `--gloom-space-xs` to `-xl` | 4, 8, 12, 16, 24 px | Gaps and padding |
| `--gloom-inset` | One cell, 8 px | Space around a pane's body |
| `--gloom-radius-sm`, `-md`, `-lg` | 3, 6, 8 px | Chips, controls, floating surfaces |
| `--gloom-hairline` | | Every dividing line |
| `--gloom-elevation` | | The one shadow, for floating surfaces only |
| `--gloom-raised`, `--gloom-sunk` | | Raised style only: a control that stands out, a value that sits in |

### Flat and Raised

New desktop and web profiles start in Raised, which separates controls and data with light and shadow. Flat uses lines. Existing profiles keep their style. Pick either in `TH` independently of the colour theme. The terminal always looks flat.

| In Raised | Which parts |
|---|---|
| Stands out | What can be pressed or moved: buttons, panes, menus, dialogs |
| Sits in | Data, typing and the chosen tab or value |
| Stays flat | The rest: key hints, labels, badges, rows |

Every part has the same size in both styles. The 4px between docked panes also runs round them in Raised, where Flat lets the outer ones meet the bars. A component does not ask which style is on: use the shared controls and the tokens, and the Raised section of `styles.css` does the rest. Look at a new control in both, on a dark theme and a light one.

### Colour

| Role | Means |
|---|---|
| `textBright` | What a row is |
| `text` | Figures and prose |
| `textDim` | Labels and metadata |
| `textMuted` | Hints |
| `warning` | Needs attention: stale, delayed, close to a limit |
| `marketUp`, `marketDown` | Which way a market figure went: gain or loss, buy or sell, call or put, beat or miss. People can turn them red up, green down, so use `priceColor` or the tones of the same names, never `positive` and `negative` |
| `positive`, `negative` | Good or bad news about a state: connected, saved, failed, breached |
| `borderFocused` | The accent: focus, and a chart's only line |
| `SERIES_COLORS` | Several lines on one chart |

A colour kept between renders, in a memoized chart line, a footer or a cell cache, names `useThemeColors()` among what it depends on. Otherwise it stays in the old colour until the next quote.

Every pane body is the page colour (`paneBg()`). Focus shows in the title bar and frame, never in the body.

### Motion and selection

State changes fade in about 110 ms and overlays in at most 180 ms. Nothing moves at rest, and `prefers-reduced-motion` turns it all off. The focused pane shows its chosen row at full strength, other panes show theirs faintly (`useSelectionFill`).

### Company and coin logos

A table of companies or coins shows each logo beside the name on the desktop and web (`withCompanyLogo`). The terminal and exports show the name only.

### Dialogs, menus and surfaces

Dialogs, menus, popovers and the command bar share one raised surface. Open them with `openFormModal`, `choiceDialog` or `textPromptDialog`.

## What a footer says

Only what the reader needs and cannot see elsewhere.

| Show | Leave out |
|---|---|
| Loading, an active state such as `paused`, an upgrade or sign-in prompt | "Live", "real-time", market open or closed |
| The source, when it is not Gloom Cloud | "Gloom Cloud", internal provider ids |
| The data's date, when it is not today | Today's date, "updated 2m ago" |
| The delay (`delayedFooterSegment`), a Pro lock | Row counts, the pane's title |
| The pane's own actions, as key hints | `Esc`, `Enter`, `j/k` |
| One `⚠` for everything wrong with the data | A warning in words |

Mark a loading message with `progress: true` so the footer does not jump.

The kit writes the row as a reader takes it in: it opens with a capital, a day within a year of today loses its year, and what an empty or failed body already says is not said again. Keep the pane's own words plain (`as of 2026-10-16`), since a capture and the CLI print them as they are.

A hint spells its function code in the terminal (`[d]es`). Give it `words` and the desktop says it whole (`overview`).

### Warnings

A pane has one `⚠`, at the end of its footer. It holds every warning (a data limitation, stale or saved data, a refresh that failed) and, after them, the notes that say how to read the pane.

Only a warning is yellow. The `⚠` is yellow until its warnings have been read, in the dialog a press or `!` opens or in its tooltip, then muted. It turns yellow again for a new warning, not for a count or a date that changed inside one already read. A note never lights it: a pane with notes alone has a muted `⚠` from the start, and its dialog is called Notes.

What is wrong with one listing's data is read for that listing alone: `Price history is out of date.` read on AAPL is unread on MSFT, and still read back on AAPL. A limit that holds for every listing (`No surprise shown: EPS and estimate may differ in basis.`) is read once for all of them.

- A segment is taken as the first kind: mark a limit `standing: true`.
- A notice from `usePaneNoticeFooter` is taken as the second kind: list those about this listing's data in `states` too (a failed refresh, a stale history, bars left out).
- The listing is the one the pane is bound to. A pane whose reader picks it inside the pane names it with `usePaneFooterSubject`, and a segment about another one with `about`.

The footer folds them itself, from however many registrations, and pictures, `gloom fn` and exports, which have no pointer, print the words:

| What the pane sends | In the `⚠` |
|---|---|
| A segment with a part in the `warning` or `negative` tone | A warning |
| A segment in a plain tone with a `notice` (`~ IV filled`) | A note |
| Notices from `usePaneNoticeFooter` | Warnings, except those also in `explains`: how the figures are made, never what is missing |
| A saved copy (`savedCopyFooterInfo`) | A note while its refresh runs, a warning once it failed. Pass `refreshing`, so that opening a pane never says that it could not refresh |

- Give a segment a `notice`: one plain sentence that stands alone and names what is affected (`Price history is out of date.`, not `stale`). `usePaneStatusFooter` takes `errorNotice` for its error.
- `row` is what stays in the footer beside the notice, such as the data's date.
- A sentence that asks the reader to sign in or upgrade, a server's too, leaves the part that asks in the footer, once, and is a note behind the `⚠`. Where the footer already asks, the whole of it is in the `⚠`: no prompt is dropped. `prompt` gives `usePaneNoticeFooter` a shorter form (`First 1,000 lines · Sign in for all`).
- An empty or failed body still says why, and a row's message stays on its row.

Words stay in the footer only when the segment says why, with `inWords`:

| `inWords` | For |
|---|---|
| `act-now` | What the reader must act on: a broker or account disconnected or signed out, a live connection that was up and dropped, orders that cannot be read or sent, their own work not saved |
| `plan` | An upgrade prompt, a Pro lock or a delay clock |
| `answer` | The reply to what was just typed or pressed (`AAPL not found`) |
| `state` | A state the reader chose or is waited for in (`paused`) |
| `figure` | No warning: a figure colored by its size |

A pane that shows a snapshot because its market is closed, or because there is no live feed for it, has lost nothing: that is a warning in the `⚠`. Time and Sales says `Tape disconnected` in words only when the tape was live and dropped while the market trades.

An `act-now` failure is said in the row even where a notice says it too, and the body never reads as an empty answer: a list of orders that could not be read is not "No open orders".

## Lists, tables, charts and tabs

- **Tables:** `DataTableView`, with numbers to the right, sortable headers and `MISSING_VALUE` for gaps.
- **Charts over tables:** `ChartTableHeader` with `useChartTableSelection`, so choosing a row marks its point.
- **Tabs:** `usePaneTabs`. Keep the open tab in `usePluginPaneState`.
- **Columns with nothing to say:** hide them with `omitWhenSame` and `omitWhenEmpty`. Exports keep them.
- **Listings:** set a cell's `listing` (`listingCell`) and the desktop shows its price card on hover.
- **Moving prices:** give the cell a `tick` from `useQuoteFlashMap`. Animate nothing else.
- **Forms:** `FieldRow`, `Input`, `Select`, `Button`. While a field has focus, letters belong to it (`useAppInputCapture`).
- **Tooltips:** give a control a `title`, and a column whose short header needs one (`30-90`: `IV30 minus IV90`) rather than a line of definitions under the table.
- **Company names:** `cleanListingName`, or `registeredName` for a name as a regulator files it (`BANK OF AMERICA CORP /DE/`).
- **Lines that are one drawing**, such as a trail made of edges: `plainLines`, or each gets a dash of its own.
- **Empty panes:** one line on what is missing, the one action that fills it, and a dimmed `example` where the pane's purpose is not obvious.
- **Names:** write what the row shows (`DXY stale`), never the feed's symbol (`DX-Y.NYB`).
- **Boards with a default list** open on it when no ticker is typed (`argOptional`).

### Columns in a narrow pane

Codes, dates and figures keep their full width. Names and sentences take the space that is left and are cut first. Set `flexGrow` on those columns.

### Row messages

What concerns one row is said on that row, not in the footer or a toast. Use `useRowNotes`: a short state in the status cell (`Sync failed`), the full reason in the row's detail. It stays until the next action on the row, or until the row's own state changes.

### One date format

A day reads `21 Aug 2026`, or `21 Aug` when the year is obvious: `formatDay`, `dayCell` in a table, `formatDaysInText` in a sentence. A month on its own reads `Aug '26` (`formatMonthYear`). Exports keep `2026-08-21`.

### Money

| Where | Form | Helper |
|---|---|---|
| Panes | `$3.22T`, `HK$4.87B`, `-€77.30M` | `formatCompactMoney`, `formatMarketPriceWithCurrency` |
| A column in one currency | Currency in the header, bare cells | `EPS USD` |
| CLI and exports | `3.22T USD` | |

### Times

One clock everywhere: the `timezone` setting, or the computer's zone (`readerClockZone()`).

| Where | Rule |
|---|---|
| Table columns | The header names the zone (`TIME SGT`) through `clockLabel` or `clockHeader`. Cells stay short. |
| A calendar in UTC (`ECO`) | The reader's clock beside UTC, and the reader's clock alone where only one fits. Exports keep UTC. |
| A time on its own | Names its zone: `formatReaderStamp`, `formatReaderMoment`, `footerStamp` |
| Exports | ISO UTC |
| Exchange tape and intraday charts | The exchange's own clock |

Panes that format times call `useReaderClockZone()` so they redraw when the setting changes.

## Stack

For a list that opens a detail, use `DataTableStackView` or `PageStackView`. Going back then works the same everywhere.

Anything taller than its box goes in a `ScrollBox` or `DetailScrollBody`. Nothing may be cut off out of reach at 480 px on the desktop, or 110 by 24 cells in a terminal.

## Keys

These belong to the app. A pane must not use them for something else.

| Key | App action |
|---|---|
| `Ctrl+P`, `` ` `` | Command bar, ticker search |
| `Tab`, `Shift+Tab` | Next or previous pane |
| `.`, `Ctrl+,` | Pane menu, pane settings |
| `?`, `F1` | Help, the pane's help card |
| `Ctrl+W`, `Ctrl+Z` | Close, undo |

These mean the same in every pane:

| Key | Does |
|---|---|
| `j` `k`, Up, Down | Move through rows |
| `Enter` | Open |
| `Esc`, `Backspace` | Go back |
| `/` | Search |
| `r` | Refresh (`usePaneRefreshKey`) |

### Switching views

| Keys | Step through |
|---|---|
| `h` `l` | Main tabs |
| `{` `}` | The tab's nested views. On a chart, bar size. |
| `(` `)` | A third level. On a chart, the range. |
| `[` `]` | Items: expiries, sort columns, drawings |

People can change these keys, so use the shared navigation actions, never a check for the letter. Name keys in hints with `navigationKeyLabel` and `navigationPairLabel`. Wrap a nested tab's body in `NestedPaneTabs`, and hidden bodies in `PaneFooterScope`, so only what is visible receives keys.

### Esc

`Esc` pressed twice closes a pane. If your pane uses `Esc` itself:

- Closing your own menu: call `keepEscapeFromClosing(event)`, so it does not count.
- Leaving an empty field: call `countEscapeTowardClose(event)`, so it does.
- Holding a draft or an answer still arriving: `usePaneUnsentWork`, and `Esc` never closes the pane.

## Holding the line

| Command | Fails when |
|---|---|
| `bun run check:ui-tokens` | A view uses a value outside the tokens, or cuts content off |
| `bun run check:terminal-reach` | Content is out of reach in a 110 by 24 terminal |
| `bun run check:pane-chrome` | Dragging, resizing, charts, selection or the top bar break |
| `bun run ui:benchmark --base origin/main` | Never. It shows which views your change altered. Attach the sheet to the pull request. |

A justified exception goes in `src/architecture/ui-tokens-allowlist.json` or `ui-literals-allowlist.json`, with a reason. `bun run test` also holds every use of `positive` and `negative` to `status-colors-allowlist.json`: run `bun scripts/update-status-colors-allowlist.ts` after you add one for a state, and take `marketUp` and `marketDown` for anything else.

## New pane checklist

- [ ] Shared components and tokens only
- [ ] Works in the terminal, desktop and web, by keyboard and mouse
- [ ] Footer follows [the table above](#what-a-footer-says)
- [ ] Nothing cut off at 480 px or 110 by 24 cells
- [ ] `r` refreshes, and `F1` has something to show (`src/plugins/builtin/app/docs/targets.ts`)
- [ ] A `headless` report, so `gloom fn` can run it, where that makes sense
- [ ] `bun run plugins:manifest` run after adding it
