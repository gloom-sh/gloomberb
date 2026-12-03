# Pane conventions

Every product area is a pane built from the same kit, so a user who learned
one pane has learned them all. New work drifts in the same ways each time: a
button row in the body, a fixed footer label, a row count, a list that stops
at page one, a warning paragraph above a chart, a title repeated in the body.
This file says what the app does instead. [PLUGINS.md](../PLUGINS.md) has
the APIs.

## Principles

These come first. Each is one rule, and a change that breaks one is wrong,
not the rule. Details follow below.

1. **One element, one look.** Every kind of element (button, tab, chip,
   input, table, heading, empty or locked state, notice) has exactly one
   convention, defined once in the shared kit. A pane never has its own.
2. **Same role, same size.** Type size, weight, colour, spacing, radius and
   borders come from tokens by role (body, heading, metadata, label,
   positive, negative). No raw px, hex or font-size in pane or plugin code.
3. **Levels differ on purpose.** Neighbouring levels differ by at least about
   15% in size, or by weight, colour and space. A step of 1 or 2 px reads as
   a mistake.
4. **Extend the kit, never fork it.** If the kit lacks what a pane needs, add
   it to the kit for every pane and migrate the callers. Never a pane-local
   variant.
5. **Plugins are panes.** Built-in and external plugins follow every rule
   here and use the same components. No plugin ships its own look.
6. **Change the class, test the whole app.** A UI change is made in the
   shared component and checked against all panes and plugins before it
   merges: before and after sheets of every view, not only the pane that
   prompted it. A change that moves views it should not touch is wrong.
7. **Look next to the neighbours.** A pane must look like it belongs beside
   the news reader, a table pane and a form pane at the same width. If you
   can tell it apart by its style rather than its content, fix it.
8. **Exceptions are written down.** A real deviation (a dense table, a chart
   axis) goes in the allowlist with a reason a reviewer accepted. No reason,
   no exception.
9. **The browser lays out the desktop and web.** Flex, wrapping and ellipsis,
   not cell counts. The terminal keeps its own cell layout, byte for byte.

A UI change says in its description what it was checked against: all views,
both themes, a narrow and a wide pane. CI enforces rules 2, 6 and 8 ("Holding
the line", below): every UI change is benchmarked across all panes and
plugins, and its blast-radius sheet is attached to the pull request.

## Design system (desktop and web)

The conventions below are the principles in numbers. Each family is one
shared component; a pane that needs something else extends the component.
The terminal keeps its own cell layout and takes none of these values.

### Tokens

Defined once: CSS variables in `src/renderers/dom/styles.css` (on `body`)
and TS constants in `src/theme/ui-tokens.ts` (`TYPE`, `WEIGHT`, `SPACE`,
`RADIUS`). Colour roles are set per theme by `src/theme/colors.ts`.
Style with `var(--gloom-…)`, never a number of your own.

| Token | Value | Use |
|---|---|---|
| `--gloom-type-caption` | 10px | key caps only |
| `--gloom-type-ui` | 12px | everything that is not reading text: chrome, tables, controls, tabs, footers, labels, metadata |
| `--gloom-type-body` | 14px, line height 1.6 | reading text in a reader column |
| `--gloom-type-heading` | 16px bold | a heading in reading text |
| `--gloom-type-title` | 20px bold | a reader's title, a pane's lead figure |
| `--gloom-weight-regular`, `-bold` | 400, 700 | the only two weights |
| `--gloom-space-xs/sm/md/lg/xl` | 4, 8, 12, 16, 24px | gaps, padding, margins |
| `--gloom-inset` | one cell (8px) | a pane body's inset on every side |
| `--gloom-radius-sm/md/lg/full` | 3, 6, 8, 999px; bars and tables 0 | small marks (key caps, chips); controls; floating surfaces; dots |
| `--gloom-hairline` | text at 14% | every rule inside the app: bars, footer, status bar, menus, dividers |
| `--gloom-hover-fill` | bright text at 8% | the pointer over a control, a menu item, a hint |
| `--gloom-band` | bright text at 3.5% | the query bar, stack header and figure bands |
| `--gloom-elevation` | `0 12px 32px` bg at 48% | the one shadow, for floating surfaces and floating panes only |
| `--gloom-surface-raised` | panel toward bg | dialogs, menus, popovers, toasts, the command bar, cards |
| `--gloom-surface-sunken` | bg | inside a field, a select, a checkbox |
| `--gloom-control-border` | border toward the accent | buttons, fields, selects, floating surfaces |
| `--gloom-accent` | border-focused | focus, the active tab's underline, a chosen control |
| `--gloom-link`, `--gloom-link-hover` | text, bright text | links |
| `--gloom-error` | negative | errors |
| `--gloom-locked` | dim text | the lock of a locked or Pro state |
| `--gloom-placeholder` | muted text, kept at the subtle-text contrast on its surface | the placeholder of every field, the command bar's prompt included |

Levels step by at least about 15% in size (12, 14, 16, 20) or differ by
weight and colour. 14 to 16 is 14%, so a reading heading is also bold,
bright and set off by space; the lead is the body size, bright. A reader
column under 480px steps every reading level down together (13.2px body).

### Families

| Family | The convention (component) |
|---|---|
| Buttons (`Button`, `IconButton`) | Four kinds, one radius (`md`), no shadow. Primary: accent fill, bold. Danger: the same in negative. Secondary: 1px control border, regular. Ghost (`ghost`, `plain`): text that takes the hover fill. Icon: 20×18, hover fill; a tab's close mark and a chart's tool are icon buttons. Height one row (18px), a bar's controls the bar's 20px. A chosen button takes the selection fill. What a settings row does when pressed is a secondary button; its current value is a chip. |
| Tabs, segmented choices (`Tabs`, `SegmentedControl`, query bar choices) | One look: 12px text, 8px padding, no box and no radius; inactive dim, hover the text colour, active bright and bold on a 2px accent underline. Sub-tabs, the query bar's choices and segmented choices are the same. Title-bar tabs (a pane's primary strip, drawn in its title bar) are the same text and spacing in boxes instead of underlines: the active tab is a box with `md` top corners, open at the bottom, its top and sides the title bar's rule (the accent while the pane is focused), filled with the surface under it and reaching a pixel past the rule so it opens into the pane; an inactive one ends on the rule and takes the hover fill in that shape. Their labels sit on the title's centre line. A strip wider than its pane scrolls and keeps the active tab whole and clear of the fades at its edges. |
| Chips (`Badge`, ticker chips) | 16px in an 18px row, `sm` radius, 8px padding, a subtle fill, the tone in the text. Regular weight; tickers bold. A label's lowercase letters sit in the middle of the fill, and an icon in front of it centres with them. A chip that is chosen (a filter that is on) is the solid tone with the background colour in its text. A chip is a mark: a word drawn without a fill or a border is text, and a pressable one is a ghost button. |
| Key caps | 14px tall, caption size, `sm` radius, a 1px ring and a faint fill mixed from the text colour around it. A key named outside a button is a `KeyHint`: a keycap before the whole words, the words `textMuted` and the keycap `textDim`, regular weight, 12px between two. A pane footer's hints, a dialog's (`KeyHints`) and the command bar prompt's keys are all one. A pressable one (a footer hint) brightens both under the pointer, with no fill. The terminal keeps its own forms: a footer's `[a]dd`, not bold, and a dialog's footer line. |
| Fields and selects (`TextField`, `SelectField`, `SelectButton`) | One row tall, sunken fill, 1px control border, `md` radius, 8px padding, the placeholder in the placeholder colour; focused or open, the accent border (`fieldFrameStyle` for a field a pane frames itself, such as a text area). In a query bar they are its segments. A select in a form is `SelectButton variant="form"`: the label bold above the field, as a text field's. A search strip (`InputSearchBar` `strip`) is the band with the field's text at the inset. A block of code to copy is sunken too, `md` radius, 8 by 12px inside. |
| Checkbox | 14px, `sm` radius, control border, sunken fill; checked, the accent. |
| Links (`ExternalLinkText`) | The text around them, underlined; bright under the pointer or focus. |
| Toolbars (`QueryBar`) | The band: 20px, hairline under it, segments split by hairlines with 8px padding, the first one at the inset. In the terminal a row too narrow for every control draws each one whole or leaves it out, the last first, behind a dim `+N` that opens the ones left out, as the pane menu does (`Delta 0.30`, never `Delta 0`). |
| Tables (`DataTable`) | Header 20px, bold dim on a fill; rows 18px, cell padding 0 8px; hover fill on rows; selection fill on the chosen row. No zebra. A table inside a column of prose (HELP's Basics) drops its cell padding so its rows line up with the text. |
| Key-value rows (`KeyValueRow`, `StatGrid`, `FieldGrid`) | 18px rows, label dim, value regular or bold; no rule between rows. Grid bands keep their hairline below and between cells. |
| Section headings (`SectionHeading`) | 12px bold bright in data panes; 16px in readers. |
| Cards (`Card`, `cardSurfaceStyle`) | Raised surface, 1px hairline, `md` radius, 8px inside; chosen, the accent border. For a unit of content (a quote tile, a flow step, a company to pick), never for rows. A card that belongs to a colour (a relationship's role, a series) takes `accent`: a 2px rule down its left edge and the fill tinted toward it. A card that must be its own positioned box (a diagram node) draws `cardSurfaceStyle` and keeps its own rows. |
| Quotes (`quoteBlockStyle`) | A quoted passage (a filing, a disclosure, the question an Ask Gloom answer replies to): the 2px rule of the colour it belongs to (the accent by default), a faint tint of it, 4 by 12px inside. The terminal draws the rule as a heavy line down the first column over the same tint (`terminalAccentTint`), as a chat announcement does. |
| Tooltips (`TOOLTIP_SURFACE_STYLE`) | What the pointer is over on a chart, map or heat map: the floating surface at its small size, raised fill, control border, `lg` radius, the elevation, 4 by 8px inside, 12px text. It never takes the pointer. A key that belongs to a chart (a legend's) is the same surface without the elevation (`FLAT_SURFACE_STYLE`). |
| Lists (`ListView`) | Rows 18px, `md` radius, 8px padding, hover fill. The chosen row is filled; a list a dialog's keyboard walks also rings it in the accent (`selection="frame"`, the default), one inside the command bar is filled alone, as the command bar's rows are (`selection="fill"`). |
| States (`EmptyState`, `PaneStatusBody`, `Spinner`, `Notice`, walls) | At the inset (8px from each edge); the message dim, an error in negative, actions under it. Loading is the one spinner and "Loading …". A line among text that is read saying what is happening now (an answer still coming in) takes the same spinner in the text colour (`emphasized`), so it does not pass for the metadata around it. Locked: the lock in the locked colour, the action bright. An `EmptyState` that finds itself flush with its pane's edge (a tab body with no padding of its own) takes the inset itself, so a pane that already pads it is not padded twice. |
| Pane chrome | Title bar 20px, title 12px bold whatever the focus (focus changes colour, never weight), 8px inset, hairline below (accent when focused); title-bar tabs are boxes on that rule (see Tabs). Footer 20px, 12px, hairline above; hints are ghost buttons: key bright, word dim. Detail back row: the band, Back as its first segment. |
| Shell | App header and status bar at 12px, theme text roles (no greys of their own); status bar items are ghost buttons. |
| Dialogs, menus, popovers, toasts, command bar | One floating surface: raised fill, 1px control border, `lg` radius, the elevation shadow; 16px inside a dialog, 4px inside a menu; menu items a row with 4px above and below (26px), `md` radius, hover fill. |
| Readers (`ArticleReader`, `DetailReader`, Docs, `MarkdownText`) | One column, centred at 66ch of the reading size, the pane's inset on each side, 12px above and 16px below; title 20, headings 16 bold bright (a list's label too), body and lead 14 at line height 1.6, metadata and label and value facts 12. One paragraph gap (0.9em) after every block; a section heading 0.9em of its size above and 0.4em below. Every prose bullet (an article's key facts and lists, markdown and Docs lists) is body text: 14, a dim dot, the text hanging 2ch in, no space between items. The pane chrome check `readers:` holds the three to this. |
| Chart chrome | Legends and axes 12px dim, except that every value axis besides a chart's first (a right-hand scale, a lower panel's) takes its lines' colour where they are drawn in one, so each line is read against the axis in its colour; a legend over a map or chart sits at the inset. A chart drawn as a stretched SVG puts its labels in HTML over it, so they keep the app's type. Labels a heat map, treemap or map fits to its own shapes are allowed to size themselves. Stacked panels that are a fixed set of scales (a chart you cannot pan) are split by a hairline across the plot and both gutters, and each panel's axis reads in its own unit (`x` on a ratio, `%`, `K`); the chart composer, whose panels the user arranges, has its resize line instead. A time-axis tag on the desktop and the web reads as the axis's end labels do (`Nov 3 2026`). A scatter has values on both axes and names each at its own axis: x at the end of the axis row (`AMD returns (%) →`), y above its values at the right (`NVDA returns (%) ↑`), as Relative Rotation does. |

### Exceptions

A value written out instead of taken from a token (a font size, a weight
other than 400 and 700, a corner radius, a drop shadow, padding, a margin or a
gap in pixels, and in DOM-only code a grey) is counted per file by
`src/architecture/ui-literals.test.ts`. A file
may keep what `src/architecture/ui-literals-allowlist.json` records for it,
and every entry says why:

```json
"src/plugins/builtin/gpu/ladder.tsx": {
  "literals": { "radius": 4 },
  "why": "Ladder rungs, ranges and markers are data marks."
}
```

The count can only go down: `bun scripts/update-ui-literals-allowlist.ts`
lowers it after a cleanup and lists files that still need a reason. A
reviewer accepts a reason when the value belongs to the data rather than to
the chrome: data marks (bars, swatches, flags, markers), labels fitted to a
chart's shapes, pages drawn without the app's styles. Every pane is on the
kit; chat has its own owner and its entries say so.

### Seeing it

`bun run kit:page` serves the kit page: every family in every state, in the
white and paper themes, at any width (`scripts/pane-chrome/kit-page.ts`;
`--shots` writes one picture per family at 640 and 1280px). It is the
benchmark a UI change is compared against; `bun run audit:ui` measures the
whole app against it and `bun run audit:ui:compare --before <run> --after <run>`
says how far two runs differ, family by family (CONTRIBUTING.md).

### Holding the line

**Every UI change is benchmarked across all panes and plugins, and its
blast-radius sheet is attached to the pull request.** Two checks hold the
system in CI, and both run locally:

- **Tokens** (`bun run check:ui-tokens`, the UI tokens workflow, every pull
  request; it fails). Every function's views, the bundled and registry
  plugins' panes and the shell, docked at 640 and 1280 px on the real web
  build, with their details and tabs, measured by the UI audit. It fails on a
  text size off the type scale (10, 12, 14, 16, 20px), a weight other than
  400 and 700, a kit element's corner off 0, 3, 6, 8 and 999px, and pane-body
  text closer than the inset (8px) to the pane's left edge. Labels a chart
  fits to its shapes, a chart's axes and legends, and a spinner's turning
  glyph are left out. It fails as well on content out of reach: with the
  window 480 px tall, text, a chart or a picture past the bottom of a box
  that cuts it off (`overflow: hidden` or the window) with no scroll box
  between the two (`scripts/pane-chrome/reach-measure.ts`). A separate step
  runs `bun run check:terminal-reach`, which opens the function views in the
  terminal at 110 by 24 cells on the same snapshot and fails on rows past the
  bottom of a box with nothing to scroll them into view, and opens a Hiring
  company on invented data. Its taller tabs must reach the end by End and
  the wheel, and return to the start by Home. A deliberate exception is an
  entry in `src/architecture/ui-tokens-allowlist.json` (the function, the measure, the
  value, the component, and why). The page reads Gloom Cloud only from a
  snapshot kept in the Actions cache, so a pull request is measured on the
  same data every time; with no snapshot every pane draws its offline state
  and that is what is held. Main records the week's snapshot (`--record`:
  every view once live, then checked offline from what it kept, as a pull
  request reads it), and with it pins each registry plugin to the commit its
  ref points to, so a plugin author's push reaches the check only with the
  next snapshot. A value off the tokens in a registry plugin's view fails only
  when the recording did not have it: the plugin's code and data are the
  same, so the change under check made it. The plugin's own values are
  warnings for its author, including research tabs a registry plugin adds
  to a built-in pane. Bundled plugins (pinned by `bun.lock`) fail like
  built-in panes. Branch protection requires the one job named UI tokens,
  which passes when both full-sweep shards (or the single scoped job) do.
  In the code, `src/architecture/ui-literals.test.ts`
  (Verify) counts type sizes, weights, radii, drop shadows, greys and pixel
  spacing written out instead of taken from the tokens, per file, against
  `src/architecture/ui-literals-allowlist.json`; the count only goes down.
- **Blast radius** (`bun run ui:benchmark`, the UI benchmark workflow, on pull
  requests that touch the DOM renderer, components, `src/ui`, plugin code,
  layouts, the theme or styles.css; it reports and never fails). Every view
  pictured on the base and on the head at 640 and 1280 px in Chromium, pane
  bodies compared pixel by pixel, both sides from the same data (the week's
  snapshot, or one fetch by the base). A view that moved is pictured on each
  side a second time; one whose two pictures of the same code differ (a 3D
  surface's labels, a value read from the clock) is named as unsteady and left
  out of the count. A shard that did not finish, a view pictured on one side
  only and a view that did not open are named above the count, which then
  says it is incomplete. The base is the commit the pull request left main
  at, pictured once: every push to main pictures its commit and the Actions
  cache keeps the pictures, keyed by everything they depend on (the commit,
  the pinned Chrome, the snapshot, the fonts and the scripts that take them),
  so a pull request pictures only its head, in eight shards at once. When
  main has not pictured that commit, the pull request pictures it first and
  keeps the pictures for its next push. One comment on the pull
  request (the workflow bot's, found by its marker), edited on every run, says
  how many of how many views changed and lists them; the `ui-benchmark`
  artifact has the sheets: before, after and the difference of every view that
  moved, and a sheet per family. Locally,
  `bun run ui:benchmark --base origin/main` writes the same under
  `~/.cache/gloomberb-pane-chrome/ui-benchmark/run` (`--only T,MAP` for a few
  functions while working).

Read the sheet before asking for review: every view that moved is one the
change meant to move. A view that moved and should not have is a regression,
however small. Attach the sheet (or the comment's count and the views you
looked at) to the pull request, with the neighbours you compared.

Not covered by the checks, so the reviewer still looks: the right edge and
vertical spacing (a wrapped line's box and a table that scrolls sideways reach
the edge on purpose), colours (the audit's report lists them), hover and focus
states, WebKit (Linux WebKit crashes on several panes; the local audit
pictures it), signed-in and Pro panes beyond their walls (except the reach
checks on a Hiring company with invented data), and the terminal's look (its
own frames, held byte for byte by the terminal tests; the reach check reads
only what can be scrolled to).

Where a chip's icon and letters sit is measured from their ink, in the font
in question, not judged from font metrics: `bun run ui:badge-ink` pictures
the badge specimens (`scenario=badge-ink`) at 2x in Chromium and WebKit, and
on a Mac in the system WebKit with SF Mono (`--engines wkwebview`), and
gives each chip's icon, x-height letters and capitals against the centre of
its fill in device pixels. Half a pixel is the line between centred and not.

## 1. Anatomy

**App chrome** (the shell's, never a pane's): the header holds the command
bar prompt, update notices and the market summary; the status bar at the
bottom holds layout tabs, Tidy Windows, the connection note (in the warning
tone, only while the data service gives no answer at all), the `status:widget`
slot and Feedback. A plugin puts a widget there only for app-wide state
that matters outside its pane (unread count, account verification). Pane data
never goes there. Its right side stays short for someone new: the account
(`Log in`, or the chat's `@name`), the plan (`◷ 15m delayed` signed out or on
Free, pressed for the upgrade; `Pro trial 5d` or `Plus trial 5d` on a trial;
nothing on Plus or Pro) and
Feedback. Sign-in and the upgrade never take a chip each. The version and the
changelog are in Help's Basics tab (About), and so is the desktop download in
the browser, which the command bar also lists (Download Desktop App).
Continuing in the desktop app is a command too (Open in Desktop App, listed
signed in on a Mac with a ticker on screen), never a chip or a
banner.

**Pane chrome**, one per instance:

- Header: the title (pane def, template `createInstance`, or `usePaneTitle`
  for content-derived titles). The only place the pane names itself. Quick
  settings (`quickSettings`) sit beside it as a glyph each, which says what
  it toggles in every pane: `⚡` (`zap`) is live data and nothing else, `⍾`
  (`bell`) the pane notifies you of something new, `⌖` (`marker`) a reading
  drawn over the data, `√` (`sqrt`) square-root sizing. A toggle none of them
  names stays in the pane's settings rather than borrowing a glyph
  ([PLUGINS.md](../PLUGINS.md#pane-quick-settings) has the table). The glyph
  takes no label beside it, since that width is the title's: the desktop
  names it and its state in its tooltip, the terminal in a label over the
  header row while the pointer is on it, and the pane menu lists it. The
  `...` menu opens settings, lock, share, close. In a pane that shows one
  ticker (see `tickerFollower`) the host draws the ticker in the title as a
  ghost button with a chevron on the desktop and the web; it opens ticker
  search for the pane (`layout/ticker-retarget.ts`). The terminal says the
  key in the footer.
- Body: content only. Tabs, tables, details, forms, charts.
- Header zone: the top of the body, in this order and nothing else: the
  `QueryBar` (search, filters, view), then a `StatGrid` of summary figures,
  then content. The title-bar tabs, the bar and the figures read as one
  surface: the active tab opens into the bar under it and takes its fill,
  the bands share one fill.
  No loose text lines, blank rows or button rows above or between them.
- Footer, registered with `usePaneFooter`: `info` on the left (changing
  status), `hints` on the right (pane actions with their keys, visible only
  while focused). When AGENTS.md says "pane status bar" it means this footer.

## 2. Where does it go

| You have | It goes | Use |
|---|---|---|
| A pane action (add, edit, open source, sync, save search) | Footer hint | `usePaneFooter({ hints })` |
| Changing status (loading, error, stale, saving, the data's date when it is not today's) | Footer info, only what [a footer says](#what-a-footer-says) | `usePaneStatusFooter`, `loadingErrorFooterInfo` |
| A message about one row of a list (a broker profile, an account, an alert, a plugin, an order, a team member, a name a screen could not price): its state, an action running on it, what that action came to | On that row: a short state in its status cell, the full reason in its detail. Never the footer, never a toast | [Row messages](#row-messages), `useRowNotes`, `RowNote`, a settings action's `setRowNote` |
| Summary figures for the whole pane or an open detail (VWAP, spread, percentile, range) | Header zone, under the query bar | `StatGrid` |
| A control that changes what the pane shows (range, window, scope, level) | Query bar, never a cycling footer hint | `QueryBar` |
| Non-blocking data limitation (missing period, fallback dates, partial source) | One amber `⚠` in the footer, `!` or click opens details; once opened it is muted, and a new or changed warning is amber again | `usePaneNoticeFooter` |
| Data a source delivers late (`15m delayed`, delayed options, a delayed feed) | One yellow clock in the footer, the detail in its tooltip; the terminal, which has no tooltip, draws `◷15m` | `delayedFooterSegment`, `DELAYED_SEGMENT`, `splitDelayedStatus` for a `15m delayed · …` status |
| A price an account without Pro sees late, signed out included | Said once per screen, never beside every price: the status bar's note (`◷ 15m delayed`) for the app, the footer clock for a pane's prices. A price outside a footer, such as a quote's headline, carries the mark, the clock and the delay in the dim tone of the meta text around it, only where the note is not on screen: the status bar hidden (presentation mode, `SB`) or a capture of the pane alone. Onboarding's preview, which covers the status bar, always does. The header's market never does, whether or not the status bar is shown. The delay is the quote's own feed delay where it states one (`20m` on SGX, as its status says), else the free tier's `15m`; a pane's clock says the longest of its prices'. Pro and trial accounts see none of them | `useQuoteDelayFooter`, `DelayedMark` with `useDelayedMarkMinutes` (`useFreeQuoteDelay` where nothing else can say it) |
| Nothing can render yet (first load, hard failure, no data) | Body, replacing content below the tab strip and query bar, which stay | `PaneStatusBody`, a table's `status` |
| No ticker, no selection, empty result | Body | `EmptyState` |
| Refresh failed but last data exists | Keep the data, failure in footer info | `loading={loading && !data}`, `error={!data ? error : null}` |
| Limitation on content still worth reading | Inline beside that content | `Notice` |
| Account state blocks the pane (signed out, unverified, plan) | Body | `SignInWall`, `ProWall` (`cloud/auth-actions.tsx`) |
| What a wall's ticker can read without the account or plan | One line on the wall, `Free: ...`, from the lock the pane's `fn` note uses; never a second sentence written in the pane. A ticker no plan reads anything for gets a plain empty state, no wall | the walls' `lock` (`shared/pro-lock-note.ts`) |
| Plan gating that only degrades the pane (delayed data, upgrade hint) | Footer, shared wording | `useCloudAccessFooter` (`shared/cloud-upgrade.ts`) |
| Retry (or look again) from an empty or failed state | Inside that state, first, so it answers Enter | `PaneStatusBody`/`EmptyState` `retry` |
| Upgrade or start button on an empty or failed state | Inside that state | `PaneStatusBody`/`EmptyState` `actions` |
| An operation finished (saved, exported, failed), with no row to say it on | Toast | `notify` |
| Destructive or irreversible decision | Dialog | `ConfirmDialog`, `tone: "danger"` |
| Per-instance configuration | Pane settings via the `...` menu | `settings` on the pane def, `usePaneSettingValue` |
| Methodology, assumptions, how to use the pane | `docs/*.md` | never body text or an info button |

Nowhere: a row count as its own line, in the footer, in a tab label, or as "showing N of M";
the pane's own name; fixed labels; generic key hints (`j/k`, `Enter to open`,
`r to refresh`, a sidebar's `<`/`>`, a key that focuses a message field Enter
already focuses); explanatory paragraphs; the data provider.

**The data provider is invisible.** Never show which vendor or internal
route served the data: no `provider:gloomberb-cloud`, `gloomberb-cloud`,
raw feed names or `entry.source` values
in a footer, status line, header meta, table column, legend, tooltip or
headless report column. Say what the data is instead: `real-time`,
`15m delayed`, `settlement`, `daily closes`, `trade closes since …`, `as of`
date, `stale`. `QueryEntry.source` and `providerId` are for routing, caches
and tests, never for display. Two things are not providers and may appear:
the user's own account or imported source (a broker account, a statement
file), and the official publisher of a statistic in a detail view or its
`o` link (a FRED series id, BIS, CFTC report type, SEC form). Gloom Cloud is
named only for account and plan state (sign in, verify, upgrade), never as
the origin of a number. The one count the kit draws is the
`Label (n)` of a sectioned table header, and that is the kit's, not yours.

## 3. Footer

### What a footer says

The footer is the pane's most valuable row: everything on it is something
the reader needs at that spot and cannot see elsewhere on the screen. One
rule for every pane and plugin, in the terminal, the desktop and the web.

It says:

- a state: loading, saving, an error, `stale`, `partial`, a saved copy, a
  warning (`⚠`);
- whose data it is when it is not Gloom Cloud's: an outside publisher
  (`DTCC`, `... via FRED`, `SEC EDGAR`), a broker, an exchange, another
  listing's company data;
- the data's date when it is not today's (`Fri 27 Nov close`, `Mon 9 Nov`,
  `Sep 2026`), unless the pane always dates it where it shows it (DES's
  quote headline); a column a narrow pane can hide does not count;
- what the figures cannot be read without that the pane says nowhere else
  (the session an option chain's open interest is from, a currency);
- the pane's action hints;
- anything that leads to Pro, exactly as it is: the delay clock (`◷15m`),
  `Pro preview`, a lock, a limit, the upgrade key.

It never says:

- Gloom Cloud, which is where the data is from unless the footer names
  someone else;
- how long ago the data loaded or was checked (`fetched just now`, `updated
  5m ago`, `checked 14:02`): a date says when it is not today's, `stale`
  says when it is too old. The footer leaves out a segment marked `age`;
- that a feed is live or real-time, or its delay in words beside the clock;
- where the market stands (`markets closed`, `regular session opens ...`):
  the header says it;
- today's date or time, or `as of` a moment of today;
- a full count (`130/130 priced`), a fixed label (`via USD`), what kind of
  data it is (`not a live feed (daily levels)`), when it is published, or
  how it is computed: those are the report's (`gloom fn` ends with the full
  line) and the docs'.

`paneFooterLineVariants` (`cli/pane-functions/freshness.ts`) builds a
report-dated pane's line by this rule, and `reportFooterInfo`,
`quoteSourceFooterSegment` and `useShownObservationFooter` draw it; a line
with nothing to say draws nothing. `reportFooterInfo` adds the clock when
the report reads its data as delayed (`paneFooterDelay`), so a delay the
line leaves out is never lost; a pane that draws the clock itself
(`useQuoteDelayFooter`, `DELAYED_SEGMENT`) draws it once. A word for how
quotes arrive (`polling`, `mixed`) is said only on a real-time list, where
it means the stream is not delivering. `observationFooterSegment` and
`timestampFooterSegment` give no segment for today's data. Today is the UTC
day everywhere in a footer, and a past stamp is given in UTC. A date or
stamp inside any other footer segment or notice is written the same way,
never as the raw ISO string: `footerDate` (`27 Nov 2026`, `27 Nov 2026,
21:59 UTC`) for a date shown whatever its day (`since`, `known by`, a
range), `footerStamp` for the data's date, none when it is today's. Text reports,
captures' status lines, exports, citations and the `report-freshness`
metadata keep the full line for their readers.

### Registering a footer

- `usePaneFooter(registrationId, factory, deps)` returns `{ order?, info?, hints? }`;
  several registrations in one pane merge by `order`, then id. Wrappers:
  `usePaneStatusFooter` (loading, error, stale), `usePaneStatusLinkFooter` (plus an
  `o` hint opening the current item's URL), `usePaneNoticeFooter` (warnings).
- Info is what changes. If a segment reads the same on every render of every
  instance, delete it.
- A segment that only says work is under way (`loading`, `refreshing`,
  `loading more`) is marked `progress`. It shows in a row the rest of the
  footer keeps and never adds one: the desktop and the web draw no row for
  an empty footer, so a refresh of data already on screen would otherwise
  add the row and take it away again, moving the body each time.
  `usePaneStatusFooter` and `loadingErrorFooterInfo` mark theirs.
- Static pane captures print warning text instead of an icon that opens a
  dialog: the first note in full, wrapped separately from the status line,
  and how many more there are (`+3 more`), which the app opens from the ⚠.
  The status line still steps down to its shorter forms first, and as a last
  resort drops whole words from its middle (`Newest filing Fri 6 Nov …
  (Form 4 filings)`). `usePaneNoticeFooter` supplies the notices (`notes`).
  Warnings remain visible with `--no-status` too. A pane whose capture
  segments already say what some notices explain at length (what its
  numbers leave out) passes the rest as `captureNotes`; the dialog still
  lists every notice.
- A note is plain words for a reader: never a reason code (`node_limit`,
  `UPSTREAM_ERROR`), a CLI flag (`--spot`) or a back-end term
  (`quarantined`). Say what is missing and, where it helps, what to do in
  the pane. A note about one row is that row's, not the footer's
  ([Row messages](#row-messages)).
- The footer sets info segments apart with a muted ` · ` (`PANE_FOOTER_SEPARATOR`),
  and an icon (`⚠`, `◷15m`) with one column, so two segments never read as one
  sentence. A pane neither adds its own `·` between segments nor starts one
  with it; what reads as one fact (`close 2026-09-25`) is one segment. A row
  too narrow cuts from its end. A status it cuts keeps its date and what
  qualifies the data (a delay, `not a live feed`, `2 stale`, `saved copy from
  14:37`) whole and gives up the words before them first (`Sun 22 Nov`, never
  `IMF PortWatch…`): `statusLineCuts` in `src/utils/status-line-fit.ts`, the
  same cuts a capture's status line takes.
- A short status (up to 24 cells, as much as a warning keeps) is never cut
  against the hints: the hints that no longer fit go under More first. A
  longer one gives way to the hints. This is the footer's own layout
  (`layoutPaneFooterHintRow`); a pane does not shorten its status for it.
- Data shown from a saved copy, while it refreshes on open or after a failed refresh, says so with
  `savedCopyFooterInfo` (or `savedCopyFooterSegment`): `saved copy from
  14:37`. The footer draws it first, wherever the pane registers it, and
  once: the oldest copy when a list and the report it opens each show one.
  After a failure the copy answers only one that asking again may get past (no connection,
  a timeout, 408, 429, 5xx, `isTransientFailure`), and a reply saying its
  source did not answer this time (a board's `unavailable`,
  `sourceDidNotAnswer`). A permanent reason (a route not served yet, an
  unsupported symbol or series, sign-in or entitlement) and a reply that
  fails validation are the pane's error, saved copy or not.
- Hints are actions with keys. `label` is what the terminal writes after
  `[key]`: the rest of the word when the key is its first letter
  (`{ key: "a", label: "dd" }` is `[a]dd`), and a space and the words when it
  is not (`{ key: "x", label: " remove" }` is `[x] remove`). A key that is
  not one letter is followed by its words: `{ key: "Ctrl+S", label: "save" }`
  is `[Ctrl+S]save`, and `[⌃S]save` on a Mac. The desktop and the web draw
  every hint the same way (`KeyHint`, the one key hint with the dialogs' and
  the command bar's): the key in a keycap before the whole words (`a` add,
  `x` remove), the words muted and the keycap a step brighter, nothing bold,
  brighter under the pointer. `keyHintWords` reads the words from the
  label; a hint written another way (`{ key: "m", label: "re-arm" }`) needs
  a `title` or `id` that names it (`title: "Re-arm"`), or it reads `mre-arm`.
  Every hint is clickable. Hints follow the selection: a different array when a row is
  selected, a detail is open, a tab changes. A hint with no target is omitted
  or `disabled`, never a no-op.
- A key that only repeats what Enter already does, or that adjusts the
  layout rather than acting on what the pane shows, is not drawn: it goes in
  `keys`, which binds it, and in `menu` with its `accelerator`, which lists
  it. `PaneSidebar` does this for `<` and `>`; Chat does it for Compose.
- `r` refreshes every pane. No per-pane refresh hint (PR #589). Built-in
  panes bind it with `usePaneRefreshKey(reload, { focused })`, or with
  `handleRefreshKey` inside a table's key handler.
- Tabs scope the footer: wrap each tab body in `PaneFooterScope active`, and
  pass `enabled: false` to wrappers for mounted but inactive views.
- Forms leave the footer alone. When the form shows Save and Cancel, the
  footer does not repeat them; Enter submits, Esc cancels. It keeps `saving`
  and the last result message.
- No toolbars in the body. A row of buttons above a table is a set of footer
  hints. Query controls are the exception: search, filters and sort go in one
  `QueryBar` in `rootBefore` (chart range and interval pickers sit above the
  plot). A body `Button` belongs only to a form (Save, Cancel) or to an empty
  or failed state's `actions`; never full width, never beside a heading. A
  toggle that acts on click looks like one (`Checkbox`, a query bar toggle).

## 4. Information density

- Say each thing once. The header names the pane; the body does not. A
  detail's `detailTitle` names the item; the detail body starts with metadata
  or content. If the footer leads with the ticker, its freshness segment
  (`Fri 27 Nov close`) does not repeat it.
- Units, dates and failures stay in context: currency and as-of beside the
  value, a failed input as a footer warning or a chart gap, not a paragraph.
- No standing explanations; docs are linked from README and Help.
- No count lines. The table shows the rows; scrolling shows the rest.
- Summary figures are a `StatGrid`, not stacked `KeyValueRow`s or `Text`
  lines: a short label, the value, muted `detail` (percentile, date,
  window). Drop sample sizes ("252 obs"), dates the footer already carries,
  and anything the title, the active tab or the selected row shows.
- A figure that spans its row (a `wide` one, or any in a one-column band)
  and does not fit one line takes a second, never more: the detail under the
  value, cut where it has no date, so a date is never what gives way. A pane
  that sizes the content below by `statGridRows` passes the same `maxLines`
  to both, the rows that content's least leaves, so a wrap never spills it.
- Compact controls: `Button compact` with `displayLabel`, `Tabs dense` in
  narrow panes, `KeyValueRow`, `Badge` for a state word.
- Empty states are one line plus an optional `hint`.

## 5. Lists and tables

### Row messages

What concerns one row of a list is said on that row, not in the pane's
footer and not as a toast: the footer is for the whole pane, and a toast
for the app. A broker profile that is turned off, needs a new sign-in or
failed to sync, a plugin that failed to install, an alert that got no quote:
each is that row's.

- The status cell gets a short state in a warning or error tone: `Disabled`,
  `Sign-in needed`, `Sync failed`, `install failed`. While an action runs on
  the row, the cell says so (`Syncing…`, `removing`).
- The full reason goes in the row's own detail, where the app already shows
  the row (the stack detail Enter opens, the inspector): the broker's words,
  the step that failed. A table with no detail says it under the table while
  the row is selected (`rootAfter`, a `Notice`), as Orders does; a list of
  rows with their own buttons says it under the row while one of its
  buttons has focus, as Team does. Name the step that failed, not the
  action the user asked for: enabling a profile that then fails to sync
  says it was enabled and that the sync failed.
- The state stands until the next action on the row, or until the row's own
  status really changes (its state, its message, a sync), never on a
  timestamp a poll can bump. A success the row's cells already show
  (Connected, synced now) needs no message.
- What stops a form from saving is the form's, not the row's: it goes beside
  the form's Save, where it is in view, and goes with the form.
- Only when the row is gone (removed, left the list) is what became of it a
  toast. A failure of the whole pane (its feed is down, it is signed out)
  goes in its footer.

The same holds for what the data says about one row of a list of names
(a screen, a comparison, a portfolio's holdings): a name the screen could
not price, a peer whose fundamentals are stale, a holding whose evidence has
gaps. The row says it in a few words (`no price` in its first column with
room, `Estimated 3 gaps`, its symbol in the warning colour), and the whole
reason goes in its detail or under the table while the row is selected
(DataTableView's and MarketBoardStack's `rowNote`, drawn as `RowNote`). A
pane that is no table says it where its selection is: a correlation cell's
symbols under the matrix, a series' limitation above its chart. The
footer's notes are the pane's: what concerns every row, and names with no
row of their own (a ticker with no trades in the window). A payload that
repeats its rows' notes among its own (EXPO's `AAPL: …`) is filtered before
the footer. CSP, EXPO, RV, VIX, PORT, BI, RRG, BTMM, CBR, VAL, CORR, WEI,
CAT and PF do this.

`useRowNotes` (`gloomberb/components`) keeps the notes: `setNote(key,
note)` after an action, `noteFor(row)` in the status cell and the detail.
Give it the row's `signature` (its state and message, never a timestamp)
and a note goes once the row moves past it. A pane settings action row says
it with `context.setRowNote` (PLUGINS.md, Pane settings).

Reference: Brokers (`broker-manager/pane-actions.tsx`, `table.ts`
`brokerRowStatus`), Plugins (`plugin-marketplace/pane.tsx` `rowStatus`),
Orders (`broker-trading/orders.tsx`) and Team (`cloud/team/pane.tsx`).

Table header labels are uppercased by the kit; write them in any case.
Section headings read in title case, bright and bold: the kit capitalises
lower-case words, so write acronyms in capitals and never a whole heading in
capitals. Pass `onHeaderClick` only when the table sorts (without it headers
are not interactive), and `selection={{ kind: "none" }}` for a static table.
A section header can carry one quiet `action` at its right end for the whole
group, such as the preset its rows are set to (the Plugins pane's starter
pack); it is a setting you apply, not a filter, and it also gets a footer key.
Never build a table from padded `Text` rows: the kit gives the header band,
gutters and fill to the footer. On the desktop and the web its columns follow
a pane resize to the pixel: the table keeps the columns it had when the
resize began, so columns sized from the pane's width take their new widths
when the pointer lets go. A few rows of figures inside a section (an
overview's positions, a quote book, label and value pairs in columns) are a
`ColumnGrid`: the terminal sets the columns at the cells you give them, and
the desktop lays them out as one CSS grid counted in characters, so they
follow a resize to the pixel and line up with their header. Text that can be
wider than its track (a column that shrinks to `growFrom`) is clipped at the
track at every frame of a resize, ending in an ellipsis.

Pick by interaction: `DataTableView` (sortable columns, cursor, Enter opens),
`DataTableStackView` (same, detail in the pane), `FeedDataTableStackView`
(dated items with read state), `TickerListTableView` (the user's own
columns), `ListView` (short single-column choice), `ActionRow` (summary row
with one action or a disclosure), `buildSectionedRows` (grouped rows). Every
table has `columns`, `items`, `getItemKey`, `renderCell`, a `selection`, and
`onActivate`; header clicks sort; `tableExport: true` on the pane def adds
CSV. A table that colors its cells passes `selectedTextOverridesCellColor`
so the selected row reads in the selection color without each cell checking
`rowState.selected`; a cell whose tone must survive the selection sets
`keepColorWhenSelected`. Custom `content` still takes its colors from
`rowState`. Artwork before a label on the desktop and web, such as a flag,
goes in a cell's `leading` or a column's `headerLeading`: the terminal skips
it, the text keeps its own selection color, and exports read only the text.

**Moving columns.** Every kit table's columns move. A header dragged
sideways (past a few pixels on the desktop and the web, two cells in the
terminal; a click still sorts, on the release) drops its column where the
accent line shows,
a `│` in the terminal's header row, and the pane keeps the order in its
settings (`pane.columnOrder`), saved and synced with the layout. "Move Column…"
in the pane menu does the same from the keyboard, and "Reset Columns" puts
the pane's own order back. The columns that name the row stay first: the
first column, with a narrow mark before it (a status dot, a rank). Exports
and reports read the columns in the reader's order. A pane does nothing for
this, except:

- Columns that are one ordered axis or a fixed format keep their order:
  `columnReorder={false}`. Today that is FA's fiscal periods and ratios,
  revenue breakdown's quarters, SEAS's months, the FX matrix, OMON's calls and
  puts around the strike, the option scenario's dates, the rate path's
  targets, OVDV's grids, reverse DCF's and Kelly's sensitivity grids, 13F's
  quarterly returns, the world curves' maturities and PERP's depth by
  distance. A tool's answer in Ask Gloom keeps the tool's columns too: it is
  read once, not a layout to keep with the pane.
- A pane whose settings choose and order its columns (an ordered-multi-select,
  PF's and FUT's Columns) passes them as `columnReorder={{ control }}`, so a
  drag rewrites that setting and Settings lists the columns as the table
  shows them. Back in the pane's default order, the setting goes, so columns
  added to the defaults later still show.
- `anchored` keeps more leading columns in place (the session mark and
  symbol in FUT and WEI); `key` separates two tables in one pane that name
  their rows with the same column but are otherwise unrelated.

**Columns in a narrow pane.** A table never draws a column cut at its edge.
On the desktop and the web a table too narrow for its columns draws whole
columns only: a column set to grow gives up length first, then the least
needed leave, a line above the header names them
(`2 hidden · FY2023, FY2022`), and More on that line, Shift+Right or "Show All
Columns" in the pane menu draws them all as set in a table that scrolls
sideways (Shift+Left at its start, or "Fit Columns", fits them again). The terminal
gives up the blank in its columns first, draws the whole ones and scrolls to
the rest (`more ⇧→`). Exports, `fn` reports and automation keep every column
at any width. A pane does nothing for this, except say what matters:

- With no order given the trailing columns leave first, so put what the row
  is read for first: FA gives up its oldest periods, ATS its trade counts,
  HVT its sample count. A column headed "As of" is the exception: it leaves
  after the others, since a figure is misread without its date.
- Set `flexGrow` on the column that holds a name, a title or a sentence. It
  is the one that takes up a change in the pane's width, so it narrows (to
  half its set width, never under 12 cells or its header) before any column
  leaves, and "Full Column Widths" in the pane menu, or Shift+Right, draws it
  as set again. A figure, a date or a ticker is never narrowed: cut short it
  reads as another one. A pane that knows what its names need (BI's fixed
  list of sectors) sets `fitFloor` on that column: the least needed columns
  then leave before a name is cut.
- Where a later column outranks an earlier one, pass `columnDropOrder`, least
  needed first. Give up a name that repeats its ticker, a second way of
  saying a figure and wording the row's detail holds, before an identifier,
  the figures the pane is for, or the date a figure is as of: RV gives up the
  name and the day's move before a multiple, MDAY the prior and the forecast
  before the move, ALRT the session before the quote's time.
- An entry of several ids is a set that means little apart: it leaves whole,
  and stays whole while one of it is kept. OMON's call and put of a field
  are one set wherever Settings put the field, and VCA's HV, its date and
  IV/HV all stay while the table is sorted by one of them.
- Sets that share a column the table draws are one set, kept or not. List a
  date with each figure it dates, in a set of its own: VCA's risk reversal
  and its percentile each list the skew's date, so where that date is drawn
  the three leave or stay together and neither figure is read against the
  IV's date. Where the dates agree and the pane draws no skew date, nothing
  is shared and the percentile leaves before the reversal.
- The columns that name the row and the sorted column never leave, whatever
  the order says and wherever the reader moved the columns. The leading
  columns name the row by default (`anchored`); where another does (OMON's
  strike, between the calls and the puts), mark it `identifiesRow`.
- A row is never left with its name alone or beside nothing but a date: its
  last figure stays. Where what must stay does not fit, the table leaves
  nothing out and scrolls sideways with every column, as it always did.
- The fit measures the headers as they are drawn: translated and in the
  table's one case. A longer translation makes a column leave sooner, never
  a cut one. Exports keep the raw labels.
- `dropColumnsToFit` in the pane is for a column that leaves in the terminal
  too, by the pane's own width (PF's valuation columns, AUCT's). The table's
  fit then covers what that order did not, and the line tells the two apart:
  `1 hidden · AVG COST` beside More, which draws it, and `3 need a wider
  pane · AS OF UTC, 1M, COST (USD)` for the pane's own, which More cannot
  (the menu entry then reads "Show More Columns").
- A table set not to scroll sideways (`showHorizontalScrollbar={false}`: a
  list read down, such as TRIAL or the news wire) narrows its columns to the
  pane instead and leaves none out.
- Size a column that takes what the pane has left by the table's own measure
  (`width - getTableWidth(columns)`), never by a constant: one that forgets
  the gaps makes the table wider than its pane at every width, and its last
  column is the one that leaves.
- A cell the pane draws itself (`content`) says how wide it draws whole
  (`contentWidth`), so the terminal fits its column to it, and lays itself
  out in the width its column is given. Where the terminal's edge still cuts
  that column, the cell is made again with the cells that show as the
  column's width, so it gives up a piece whole rather than have the edge cut
  it, and in a column left no cells it draws nothing. DVD's source cell
  links the notice and the schedule where both fit whole and the notice
  alone in less: the pane sizes that column to its width by the table's own
  measure, and the schedule stays on the selected row's menu.

`shot` names a column a capture cut in a warning (`cutColumns`), which does
not fail `--strict`; a table drawn outside the kit owes the same fit.

**Unavailable table columns.** Check the source before treating an empty column
as missing coverage: fix a dropped field rather than hiding it. A value every
row can be waiting on, such as reported EPS and its basis before earnings, uses
`DataTableColumn.mayBeBlank`, which exempts the whole column from a strict
capture's blank-column check. Where only some rows wait on the value or are of
a kind that has none (ECO's ACTUAL before the release, the terms of a deal
still in talks), mark those cells with `DataTableCell.mayBeBlank` and leave the
column unmarked, so the capture still fails when the rows that owe the value
have none. Decide it from what else the row says (its status, its kind, its
time), never from the cell: a null is not thereby optional, and words in the
value's place are not the value. The capture leaves a marked cell out whatever
it shows, so mark a row of a kind that has no value even where its cell says
something else (an event's label under a call's PERIOD, "Created" under an
alert's Value), and never mark a row that owes the value: its figure, zero
included, is what fills the column. Where the
row cannot say whether its null is a value lost (a deal's undisclosed terms, a
fill with no commission), leave the cell unmarked and write the limit down
beside the rule and in `docs/usage.md`. For structurally unavailable coverage, opt that
column into `omitWhenEmpty: true`: it leaves the pane only while every data row
renders a missing value, and returns as soon as any row has one. Zero and N/M
are values, not missing data. A chronological history with coverage only in
older reports can use `omitWhenEmpty: "visible"`, so scrolling into those
reports restores their column. This changes presentation only; JSON reports
and CSV exports retain the fields and missing values.

**No filler columns.** A column whose value is the same on every row, or
blank on every row, says nothing a row needs: drop it, or say its value once
in the header meta (a figure above the table, a column label such as
`EPS USD` or `Obligated USD`, a section heading, a title), never down every
row. Judge on what the view holds, not on one row: a lone row or a section
header keeps its columns, and so does one page of a paged feed whose next
page may differ.

- `DataTableColumn.omitWhenSame` leaves a column out while every data row
  (two or more) renders the same text, blank included; set it only where the
  rows are all the view holds (a complete list, or a query that fixes the
  value: a docket list, a ticker's awards, a period every holder filed for).
  `omitWhenEmpty` is its blank-only sibling. Both are presentation only:
  CSV and JSON keep the field, and the text report follows the pane through
  `HeadlessPaneColumn.omitWhenSame` and `omitWhenEmpty`.
- A value the query or the view already names (NI MNA's M&A category, ECO's
  High impact, a searched drug and its labeler, a ticker's company on its own
  CALLS) is blank on the rows that share it, with the field's `value` kept for
  export, and the column goes when every row does.
- A code that is the same nearly everywhere (USD on ERN's board) is written
  only where it differs, next to its figure (`7.21 CNY`), with no column.
- Rows of different kinds that would share a column meaning different things
  (CRDOC's notes and credit lines, coupon against margin) get their own
  columns or sections.
- Colour carries meaning only where it differs between rows. A status every
  row has (HALT's RESUMED), the side a whole board is filtered to (INS's
  buys), or a filter's own value is plain text; tone stays for what goes
  against the rest (a holding cut on a buy board, a breach).

**One precision per column.** Every figure in a column has the same number of
decimals, so the column reads and lines up: distribution amounts share the
finest one needs (`distributionAmountsDigits`: Haier's 0.89151 over 0.26920),
compact figures keep theirs (below), and a cell built as a string formats with
the column's precision, not its own. A financial statement column (FA,
Statements), whose rows are different line items, keeps its magnitude tiers
(`formatFinancialAmount`: one decimal from 100, two from 1, three below): its
figures are not one quantity.

**One date format.** Every table writes a calendar day the same way: day
first (`02 Nov 2026`), through `dayCell` (`components/ui/day-cell.ts`), which
keeps the ISO day as the cell's `value`, so CSV and JSON still read
`2026-11-02`. A column short of room drops the year (`02 Nov`), never the
order, and a time beside a day follows it (`02 Nov 2026 13:21`, `formatDayTime`)
with its zone in the header. A day inside a cell's words (`ended 19 Nov 2026`,
a period `25 Nov 2026 / 31 Mar 2027`) is written the same way, and so is the
date beside a figure or labeled value over a table (`NAV $718.51 24 Nov 2026`,
`formatDaysInText` for a dated detail). A text report prints what its pane
shows (`formatDay` in the column's `format`); a figure an agency names in its
own text (a contract title) stays as written.

**Country flags.** Wherever a row or a field names a country (ECO's country,
a balance's or a board's country or jurisdiction, a venue's market, an IPO's
exchange, a filing's country), the desktop and the web lead it with the
country's flag (`components/ui/country-flag.tsx`). A table cell goes through
`withCountryFlag(cell, value, desktop)`, which takes a code (`GB`, `GBR`), the
euro area (`EU`, "Euro area") or an English name, and keeps the flag's room
blank for a value with no flag so a column's text stays in line; the column
widens by `COUNTRY_FLAG_CELLS` on the desktop (`withFlagRoom`). A board row sets
`MarketBoardRow.country`; a `KeyValueRow` sets `country`; any other label
puts `CountryFlagLead` before its text. A flag is drawn in
`country-flag-art.tsx`, 30 by 20, in the same flat style as its neighbours; a
country without art keeps its text alone. The terminal draws none of them and
its output does not change.

**Broker logos.** Wherever a list names a broker or an account at one (Add
Broker Account, the Brokers pane's profiles, a portfolio's tab and its
overflow menu, the first-run guide's brokers), the desktop and the web lead the
name with the broker's logo: `LogoMark` (`components/ui/logo-mark.tsx`) with
the image from `brokers/logos.ts`, which takes the icon of the plugin that
registered the broker and falls back to Gloom's own mark for a broker it
connects for you, then to the broker's initial on a tile. It goes in a table
cell's `leading`, a `ListView` item's `leading`, or a tab's or menu item's
`leading`; the terminal draws none of them and keeps its rows as they were. A
row tile is one line tall. A choice whose row is two lines (`rowDescriptions`:
its name, then one muted line under it on how it connects) is drawn by
`ListRowLines` (`components/ui/list-row-lines.tsx`), and so is any other
two-line row with a logo (the first-run guide's): each line's box runs from its
capitals to its baseline, the lines are `--gloom-space-sm` apart, and the
`lead` tile is a square exactly as tall as the two, so the name's capitals
start at the logo's top edge and the second line sits on its bottom edge. A
row does not set its own line gap or tile size.

**Company and coin logos.** A table that lists companies or coins (ERN, MOST,
EQS, CRYP) leads each row's name cell with the company's or the coin's logo
on the desktop and the web: `withCompanyLogo` (`components/company-logo.tsx`)
puts a row-size `CompanyLogoMark` in the cell's `leading`, the same
`LogoMark` tile as a broker's, with the logo Gloom Cloud serves for the
ticker (`CRYPTO` reads the coin's), on a white plate since logos are drawn for
a light page (a black coin mark on a clear field would vanish on a dark
theme). The plate is drawn only behind a logo that has loaded: until then, and
for a company with no logo or a logo that failed to load, the tile shows the
initial, so a missing or late logo moves nothing and no row shows a blank white
square on a dark theme. A logo that failed to load is not asked for again while
the app runs. The logo sits in the name cell, not
the ticker's: the ticker column keeps its width and the name gives up the
tile's room, so no column moves and no row grows. The terminal draws none and
gets the cell as it was. Lists of people, funds, indices and sectors, and
columns of securities without a company behind them (options, cash), have no
logo.

**A logo tile's initial.** A tile shows a letter while its logo loads and when
there is none, and every tile sets that letter the same way, whatever draws
it: a `LogoMark`, the research pane's header logo (`CompanyLogo`), the company
picker's tiles. A tile up to one row tall takes `--gloom-type-caption` and a
taller one `--gloom-type-ui`, bold, centred by its capitals; every tile gets
this from `LogoInitial` (`components/ui/logo-mark.tsx`). No tile works the
letter's size out from its own pixels: that lands between the steps of the
type scale, where only a run that measures before the logo has loaded sees it.
The letter is drawn, never written: `LogoInitial` sets it as generated
content, so it is in none of the page's text. A tile stands beside the name
it stands for, and a letter written as text is read as the start of that name
by whatever reads the page (a capture's rows said `A Apimeds Pharmaceuticals`,
and so did Ask Gloom's reading of the pane). No tile puts its letter in a
`Text` child.

**A ticker column and its name.** A table that lists a company beside its ticker gives the ticker its own fixed column of `TickerBadgeList` chips and lets the name column take the spare width (`flexGrow`), so a name is cut only when the pane is out of room, never beside blank columns. Every row of the ticker column has one look: a chip for each symbol that resolves to a listing the app can look up and open, plain bold text for one it cannot. A number-only listing (`2330`) reads as money, so a source that names the venue passes the listing through `listings` (`{ "2330": "2330:TWSE" }`) and the chip shows the symbol as written and opens the listing; a source that names none passes `null` and gets plain text, never a chip of another look.

**A ticker column's width.** A ticker column written as plain text is set for a US symbol (8 cells) and fitted to its rows by `fitTickerColumn`, or `useTickerColumn` in a pane that sets its columns apart from its rows (`plugins/builtin/shared/column-fit.ts`), so a listing with its venue (`SIE:XETRA`, `0700:HKEX`) shows whole instead of being cut beside a name with cells to spare. One rule for every pane, none of its own: the column grows to its longest ticker in the whole list (not the rows in view), up to `TICKER_COLUMN_MAX` (14 cells), and never narrows under the width the pane set. The cells come first from what the pane has past the set widths, then from the name (the text column that grows, or the one the pane names where it sizes the name itself), down to the floor a fit narrows it to. No price, weight or return gives a cell, the table is no wider than it was, and a pane too narrow for it gives up the same columns in the same order as before with the ticker at its set width. The desktop and the web need this because a fixed column is exactly its set width there; the terminal already fits a column to what it shows. A column already set for venue keys (`PORT`, `RV`), a chip column and a fixed-format code column (a CCASS id, an option contract) keep their own widths.

**A table set inline.** A short table that sits in a page between prose (keys in Help, a plan comparison) takes `fitRows` with `virtualize={false}`: the terminal gives it its rows, the desktop and the web make it exactly as tall as its header and rows, where a count of rows is short by the taller header bar. Its box takes no height there either.

**The body under a bar.** What sits under a pane's tabs, query bar and figures takes the rest of the pane by flex on the desktop and the web: spread `FILL_REST` (`components/ui/fill.ts`) on its box, and on the pane's own root box, instead of the rows the terminal counts. A chrome bar is taller than a row there, so a body given `height - 1` rows runs past the footer by the difference. Tables, charts and the 3D surface in that box fill it to the footer. `SeriesListDetail` does this for a series list beside its detail. A pane that shows other panes as views under its own bars (Fixed Income) puts each in a box with `data-gloom-role="nested-pane-content"`, and the view's root takes that box the way a pane's root takes the pane.

**Text that may not fit.** One line that can run past its room (a name in a table cell, a heading) is `ClippedText`, or `SectionHeading` with a `width`: the terminal cuts it at a count of cells, the desktop and the web at the box's edge in CSS with an ellipsis. Siblings that must stay whole (a ticker, a kind badge) keep their room and the text gives way. Never pass a string already cut with `truncateToDisplayWidth` to a DOM render. `ClippedText` takes the caller's own terminal cut (`cut={truncateWithEllipsis}`) so the terminal frame stays as it was, a `lead` kept whole before the text, `keepEnd` for the end that tells it apart from its neighbours (an undisclosed customer's number or letter: "Cus… 1"), kept whole in both renderers while what comes before it is cut, and `wrap` for a message or description the desktop should wrap rather than cut. An optional item that shows only when it fits beside the rest (a ticker after a name) goes in a row with `flexWrap: "wrap"`, one line tall and clipped: the browser moves what does not fit to the hidden line, as the terminal's count of columns dropped it.

The kit pieces that lay a label out cut it the same way, so a caller passes them the whole string on the desktop and the web and keeps its terminal cut in the terminal's branch (`nativePaneChrome ? label : truncateWithEllipsis(label, width)`): `Button` and `ActionRow` labels, `FieldLabel`, `SectionHeading`, `ExternalLinkText` with a `width`, `SnippetText` with a `width`, and a wrapped `StatGrid` cell, whose line keeps a date at its end whole. `ActionRow` takes `keepEnd` for an end the row keeps (a count: "Your layo… (12)"), a `Badge` takes `maxWidth` for the most a chip may run, and a heat map tooltip line takes `{ text, keepEnd }`. A column of text in a row of fixed cells (a label before its value) is a box of those cells, padded on the desktop where the terminal leaves its last cell as the gap. `src/architecture/dom-text-cuts.test.ts` counts the cuts to a count of cells left where the desktop and the web draw them (`bun scripts/update-dom-text-cuts-allowlist.ts --list` lists them), and its allowlist says for every file why they stay: a length cap on data (a share excerpt, an error, a notification), padding that cuts nothing, a cut CSS cannot make (a legend that gives up whole words), or a layout kept on the cell grid by design (the supply chain flow and graph).

A table cell's optional `note` adds muted context after its `text`, such as a reference contract and price. It appears whole only when both fit; otherwise the primary text keeps its room and normal ellipsis. Use it through `DataTableCell` or `TickerTableCell`, so the terminal, desktop and web share the same behavior. It does not change the exported cell value.

**A cut name beside a short figure.** A left-aligned text its column cuts goes on into the blank the right-aligned text after it leaves in the same row, up to one blank before that text, and is cut there if it is longer still: "RatingDog Manufacturing PMI —" where the column alone gave "RatingDog Manufacturin… " and six blank cells before the dash. Each row reads only its own blank, so no column moves while scrolling and a long figure in another row takes nothing from it. `DataTable` does this in every renderer (`tableCellSpill`): the terminal moves the edge between the two cells, the desktop and the web let the text's cell span the next column. Only plain text spills or is spilled into: a cell that draws `content`, `leading` art, a `note`, its own fill or its own press keeps its cells, and so do columns the viewport or a frozen first column cuts. A pane gives the name column its width first (`narrowColumnsForName`); the spill is for the rows whose figures leave blank past that.

A cell's optional `keepEnd` names the end of its `text` that a column too narrow for it keeps whole, such as a contract's month: the cut shortens what comes before it, so the FUT board reads "Brent Crude Oil Last Day… Jan 2027" rather than losing the month. The terminal, the desktop and the web cut it that way; exports and reports read the whole `text`.

**Figures in a column.** A right-aligned column is a column of figures, and its compact numbers keep their decimals so they line up: 12.00M over 10.73M, 10.0k over 12.5k. `DataTable` formats every right-aligned cell inside `inFigureColumn`, where `formatCompact` keeps them unless the caller passes `fixedDecimals: false` (a bracket label such as $1k-15k). Prose, figures above the table and labels keep the short 12M. A cell built before the table renders it (a row of strings) passes `fixedDecimals: true` itself. A column measured to the short figures keeps the short one wherever the decimals would not fit, rather than cut it; measure in `inFigureColumn` to give it the room.

**Against the right edge.** On the desktop and the web, whatever sits against a row's right edge (a track between two figures, a hint at the end of the footer, a figure at the end of a line) is placed by CSS in the box the row gives it. A box sized in cells keeps the cells its pane last rendered at until the next catch-up, so its right edge stays where the pane's was, past the new edge or short of it, for up to a tenth of a second of a resize, and the row jumps then. `RangeTrack` takes `fill` for a track that takes the room of its box; short pairs that wrap (a return strip) are a row with `flexWrap: "wrap"`, not rows packed by a count of cells. `check:pane-chrome` steps jump a pane's edge in one move and fail on a piece that is not where CSS puts it on the first frame.

**Table + detail.** `DataTableStackView` is the "list, then open one" shape:
Enter or click calls `onActivate`, the pane sets the open item, the stack
shows `← Back` plus `detailTitle` and the detail. Esc, Backspace, the mouse
back button or clicking Back pops it. The title is one line at any width: a
long one ends in an ellipsis (the desktop's tooltip holds the whole title), so
write it to lead with what names the item. Rules:

- The open item is keyed by a stable id (symbol + date, accession, id),
  never an index, and lives in `usePluginPaneState` with the selected row so
  a reload or a shared layout lands on the same row.
- Footer hints change when the detail is open; notice footers describing the
  list get `enabled: !detailOpen`.
- `prefetchDetail` warms the cache once the cursor rests; it never mutates.
- A detail read as text sits in a `DetailScrollBody` whose ref is the
  stack's `detailScrollRef`, so j/k step it a line at a time and the next
  item starts at the top. An item's facts and text read through
  `DetailReader` (`src/components/reader/detail-reader.tsx`): label and value
  pairs, then the text in short paragraphs in the reader's type, in the one
  reader column on the desktop and the web. `FeedDataTableStackView` takes the
  facts as `detailFacts`; the Changelog and Trials details are the reference.
- Reading text on the desktop and the web (the article reader, `DetailReader`,
  Docs) takes one type scale and one column, from
  `src/components/reader/reader-text.tsx` (Design system, Readers): metadata,
  facts, tables and coverage at the app's own size (12px) and dimmer; body and
  lead 14px at line height 1.6, the lead brighter; section headings 16px bold
  and bright with space above them; a title 20px bold. In a column under 480px
  the body is 13.2px and the levels above it follow. A pane does not set its
  own reading size or column.
- Long prose a pane sets in the app's own type (a call's transcript and
  summary, an Ask Gloom answer, a 10-K's risk factors) reads in
  `ReaderMeasure` from the same file: the same 66 characters a line, centred,
  measured in that type, and the pane's full width once the pane is narrower.
  A table in it is laid out to that measure. Feeds, data tables and controls
  keep the pane's width; a header row beside the prose (a speaker and role, a
  risk's tag and group) wraps rather than clips. The terminal keeps its body
  width. The pane chrome check `layout: a call's transcript` holds the four to
  this.
- Any other scrolling body is a `ScrollBox`. Leaving `scrollY` out means it
  scrolls vertically, with the wheel and, while the pane is focused, with the
  arrows, j/k, PageUp, PageDown, Home and End; `scrollY={false}` turns that off.
  A body does not bind those keys itself unless it wants to step by a line.
- Whatever a pane draws can be read in a short pane. A tab or detail that can
  outgrow its box (bar lists, label and value rows, sections one under
  another) sits in a `DetailScrollBody` or a `ScrollBox`, never in a `Box`
  that cuts it off. A band that keeps its height beside a chart shows the rows
  that fit and ends in a rest row (`5 more`, the rows it leaves out summed),
  not a row cut in half, and the whole list reads in a body below that
  scrolls (Hiring's age band and its Seniority tab, where the summed row is
  labeled “older”).
  The UI tokens check holds this on the web and in the terminal (Holding the
  line). It leaves two cuts alone: a one-line row that wraps, so a ticker that
  does not fit beside a long name drops, and a map's places outside the part
  it shows, which a pan brings in.
- A detail the user reads and comes back from is the stack, not a dialog or
  a floating pane. A new pane (`pinTicker`, `createPaneFromTemplate`) is for
  something kept beside the list.
- A row that is shown but does not apply right now (an exited holder, a story
  or print after the tab's pinned moment) reads in `textMuted` and plain
  weight across the row, its value colours included, and stays selectable.
  The table draws it: `isRowMuted` on `DataTableView` mutes every cell, and
  content a cell draws itself (ticker badges) reads `useDataTableRowMuted`,
  so a pane never mutes cell by cell.
- A list of rows out at an instant follows the tab's pinned crosshair through
  `usePinnedList` (a chart over a table gets it from
  `useChartTableSelection`): it selects the row out by the pinned moment when
  the pin moves, mutes the later rows, and names the pin in its footer on one
  labelled clock. Give it the selected id as the list stores it, null when
  nothing is picked, not the row it falls back to showing, and select by id,
  so a row streaming in above never takes the selection. Pass `order` when
  rows are finer than milliseconds (the tape's nanoseconds), and
  `enabled: false` while an item is open over the list, which also holds the
  selection still until it closes. A list dated by day leaves it out
  (`FeedDataTableTimeColumn` without `instant`): a day cannot say whether it
  came before a moment in it.
- A board row whose figures are not the market now says so in a word beside
  its date, in `MarketBoardStack`'s as-of column, never by colour alone:
  `stale` (warning colour) for an observation too old to be current, `so far`
  for a day still trading. The column widens for the word and the name column
  gives way first, so the date and the word are never cut.
- A row's DES (`d`, a menu entry, a linked ticker) opens through
  `useOpenDescription` (`shared/open-description.ts`), which brings forward
  the DES already open for that listing instead of opening a second one.

**Long lists.** A paged or cursored source appends on scroll and never shows
page numbers or a Load more button. An offset-paged source loads through
`usePagedRows(loadPage, { getId })`, whose loader takes `{ offset, signal,
force }` and returns `{ rows, hasMore, nextOffset }`. It aborts and ignores
superseded requests, appends by id, keeps what is loaded when a page fails,
and starts over when the loader changes (a new query, sort or filter); the
pane changes `resetScrollKey` with it. Its `loadMore` goes to
`useTableLoadMore(scrollRef, hasMore && !detailOpen, loadMore)` in
`onBodyScrollActivity`, which fires within 8 rows of the end. The footer
shows `loading more` while a page is in flight. Restoring a persisted open
item past the first page expands to that page first. Client-side "reveal
more of what is loaded" uses the same scroll helper.

## 5b. A chart over a table

The pane that shows figures, a chart and the rows behind it (daily short
volume, credit spreads, a futures curve, a CDS spread) has one layout, built
with `ChartTableHeader` in the table's `rootBefore`. Never split rows between
a chart and a table by hand.

**Order.** Query bar, figures (`StatGrid`), chart, table. Range and window
controls go in the query bar and govern the chart and the table together.

**The chart says what it plots.** The legend row is the caption: each series
is named in the table's words (`Short %`, `US HY OAS`, `5Y spread`) and shows
its value, the latest one until the cursor moves. Units live in the axis
labels. No loose title line above a chart, no `yAxisLabel` row, no unnamed
single line. A chart that follows the selected row names that row. When the
legend compacts multi-company series of the same metric, the metric stays
once at its start (`Revenue`, then each company's value), never only in
tooltips. Different metrics stay whole in their own entries instead of
sharing a caption. `ResolvedSeries.legendContext` supplies that context;
security series carry their field's label through resolution, including
unavailable and hidden series. Custom labels are left as authored. A wide
legend keeps the full names. Compact company names use the available row
width together: keep every company name when they all fit; otherwise use
clean tickers for all of them, never a mix of names and ticker ellipses.
If even the wrapped legend cannot fit every series, its last scrolling line
ends on a whole entry and counts the ones past it (`+3`), which the wheel and
the series keys bring into view; no drawn series disappears silently and no
value is cut through. Each line of a chart that draws several has its own
dash and weight on a bitmap plot, its own mark in cells, and that sample in
the legend, for as many series as a chart holds: no two are told apart by
colour alone.
Static captures give the legend the space of its hidden add-series control.
Values, units and the shared metric stay visible. When the
legend runs short of width, a curve's caption gives way before any series
name does. A series read against the right axis of a panel whose other
series read against the left says so after its value, dim: `51.57 USD / troy
oz -2.13% (right axis)`; names lose words before the note goes, and it gives
way, to the tooltip, only where every name is down to its first word. A
price axis leads each label with its currency's sign (`$5K`, `HK$12`), so
two scales in different currencies tell themselves apart without the note
or their colours; a currency whose sign is its code (CHF) stays bare. A line
drawn beside candles shows a line in the legend, not the candles' dot. In G, prices in one unit an order of magnitude apart (silver beside
gold) take an axis each: the smaller goes right, with what is drawn in its
price. Each is read at the median of its loaded bars, and the split is kept
for that set of prices, so the axes never trade places on a new high or a
pan.

An open-ended date window ends at its latest observation, not the viewer's
clock. A comparison ends at the last close its legs share, where its lines
stop, not on a day only some venues have traded (Hong Kong's Thursday before
New York opens). An explicit end date or a panned viewport keeps its
requested bounds.

**The chart earns its rows.** It shows what the table cannot: a trend, a
curve's shape, how a level moved (look-back curves, trails). The table adds
what the chart cannot: dates, events, per-row detail. When every table row is
just a point of the chart, give the table a change column or fold the chart
into an inline bar column instead of drawing the same numbers twice. Two
points are not a trend: below three, leave the band to the table.

**The read under the chart.** The plain sentence a row carries (`read`) goes under the axis in `ChartRead`, never in a `ClippedText` of its own: the terminal wraps it at words onto up to three rows, so the whole sentence reads at 80 columns, and the desktop and the web keep one row and cut it by CSS. The pane gives the longest read's rows to the chart's `minRows` (`useChartReadRows(rows.map((row) => row.read), width)`, on top of the legend, four plot rows and the axis), so the band does not flip to a strip as the selection moves, and the chart draws in the rows `ChartRead` leaves.

**One selection.** The table's selected row is the chart's cursor (a time
series), the chart's series (a board of instruments) or the curve's point.
`useChartTableSelection` wires it: Left and Right step through time from the
table in the direction the chart reads, whatever the sort; hovering the chart
previews without moving the selection; clicking it selects the nearest row.
From a row with no point on the chart, Left and Right step to the nearest row
that has one. Inside this layout the chart takes no keys of its own and is
never `navigable`. In a tabbed pane a focused tab strip keeps Left and Right;
Up and Down still move the table's selection and the chart follows it.

**Every size.** `chartTableLayout` decides, so every pane shrinks and grows
the same way:

| Pane body | Figures | Band | Table |
|---|---|---|---|
| Room for the chart (six rows: legend, four plot rows, axis) and the table's header plus four rows | required figures, optional figures up to a quarter of the body | the chart, 40% of what the figures leave, or all the rows a short table does not need | the rest; all its rows when they fit |
| Less room, but the whole table fits with four rows to spare | required figures first | a compact chart in the spare rows | all its rows |
| Too short for either | required figures before optional ones | one row: `● label` sparkline value | the rest |
| Shorter still, or narrower than 24 columns | figures that fit above the table's header and one row | none | the rest |

- Figures are optional by default. Only figures marked `essential: true` are
  required: they take room from the chart before the table, which keeps its
  header and at least one row. Optional figures never push the table below its
  header and four rows.
- Figures are listed most important first. When even required figures cannot fit,
  captures report the missing figures and do not certify the picture complete.
  The strip leaves out what the remaining figures already say.
- A short table never leaves a blank band: the chart grows into its spare rows.
- Custom charts (curves, scatters) pass their own `minRows` and a `strip`;
  content with a natural height (a few bars) passes `maxRows` and the table
  takes the rest.
- Pass the table's columns (`tableColumns`) so a horizontal scrollbar row is
  counted and never hides the last row. A `MarketBoardStack` fits its columns
  to the width, so its `rootBefore` can be a function that receives them.
- The desktop uses the same rows for the band and lets the table fill below.

**Axis.** Tick labels never repeat and take their decimals from the plotted
range (`formatBpAxis`, `formatPercentAxis`, `spanAxisFormatter`). A daily
series shorter than two weeks still spans two weeks, so the axis reads days.
A series' value under the cursor sits on its axis in a box in the series colour, as a chart level's label does; a bare tick or dash beside a number reads as its sign.

**Loading and failure.** While a separate history request loads, the band
holds its rows (`loading`) so the table does not jump, and figures that come
with the history hold their place with `--`. A chart that follows the
selected row keeps its band on a row without history and says so (`empty`),
so moving through the table never makes it jump. A failed history is a footer
notice and the band collapses; the table stays.

**Export.** The table exports what it shows. A column left out only to save
room (a quote time every row shares) goes into `getExportMetadata`; a column
drawn only as graphics (an inline bar) is left out of the CSV by itself.
Numbers export as numbers: a right-aligned column whose cells all read as one
unit (`+1.25%`, `1.20B`, `$12.50`, `21.4x`, `12bp`) writes bare numbers and
names the unit in its header, and dashes become empty cells. Give a cell
`value` when the text rounds or shortens what it shows (compact volumes, a
date without its year, a time of day): the full number in the unit the cell
shows (3.45 for `+3.45%`), or an ISO date.

**Details.** A stack detail that shows a chart and a table uses the same
header, with the detail's height.

## 6. Tabs

- `Tabs` is the only tab strip: controlled, mouse, `h`/`l` and arrows while
  focused, `underline` for pane sections, `pill` for layout tabs, `bare`.
  A pane's primary strip is `usePaneTabs` (above any early return): the
  desktop draws it in the pane title bar and `strip` is null; the terminal
  draws `strip` as the first row of the body. Subtract `rows`. Never in the
  footer. The strip is chrome: registered from the first frame and drawn
  above every body state, so a tab switch, a filter change, a refresh, a
  failed load or an empty answer never takes it away. Register `null` only
  while there is nothing to choose between: a sign-in or plan wall, no
  ticker or portfolio yet, or a detail that replaces the tabs by design.
  A conditional strip is listed with its reason in
  `src/architecture/pane-tabs-allowlist.json`, which a test holds.
- In the terminal the active tab and the chosen segment are written between
  brackets (`[DeFi]`, `[1Y]`) besides their weight and colour, so a plain
  copy of the screen or a screen reader says which is open. `Tabs` and
  `SegmentedControl` do it, a row of `Button`s offering a choice does it
  with `selected`, and a pressed `IconButton` reads `[+1]`; a pane drawing
  its own choice row does the same. The brackets take the cells of the
  blanks either side of the label, so a strip, dense or not, never moves
  when the choice does.
- A tab or filter change that reloads keeps the query bar and figures where
  they are; only the body below them waits. Pass the state to the table
  (`DataTableView`/`DataTableStackView` `status`) instead of wrapping the
  table, and its `rootBefore`, in `PaneStatusBody`. A pane that keeps the
  last rows while a search refines (`keepPreviousRows`, `keepPreviousData`)
  keeps doing so.
- A chart you pan and draw on sits one level below a tab strip: the strip
  keeps Left, Right, `h` and `l`; Down, Enter, a click or a chart tool moves
  into the chart, and Esc or Up hands the keys back, with `[Esc]tabs` in the
  footer while inside. `Tabs` and `CompositeChart` do this; a pane adds nothing.
- A strip inside content that already has a title-bar strip (a Ticker
  Research tab, a stack detail) becomes a `QueryBar` view (`usePaneTabs`
  with `queryBarWidth`) or inline filter on the desktop; the terminal keeps
  its `Tabs` row. Right under the title bar (a research tab's views, a Fixed
  Income section's) the view starts its bar, where the terminal's row
  starts; a level deeper (Holders' Table and Chart under Ownership's views)
  it is the view's own switch and sits at the right. A stack detail takes
  the pane's place (`NestedPaneTabs detail`), so its strip is the view's
  own, and one under it is that strip's choices. `{` and `}` walk the
  choices of the outermost focused strip inside `NestedPaneTabs`, either
  kind; the pane adds nothing. Their `[{}]view` hint joins the pane's own
  hints and never adds a footer row of its own.
- The active tab is `usePluginPaneState`. A user-configurable tab set is a
  pane setting, with `hideTabs` for panes locked to one view.
- Content, one of two ways: one body reloaded per tab when tabs are views
  over the same data (market movers), or lazy mount and keep mounted with
  `visible={false}` plus `PaneFooterScope` when tabs are different surfaces
  (Ticker Research). Never mount every tab up front.
- Labels are translated nouns.
- A Ticker Research tab is shown only for tickers it can have data for:
  `instruments` on the tab def (`["equity"]` for company filings,
  `["equity", "fund"]` for distributions and ownership), `isVisible` for
  narrower rules such as a US listing. Never ship a tab that opens on
  "not available for this instrument".
- `SegmentedControl` is a mode inside a form or dialog, not a tab strip.
- Tabs and stacks compose: strip on top, stack below, strip stays while the
  detail is open.

## 6b. Query bar, menus, detail header

- `QueryBar` is the one row above a list: `search`, `filters` and one `view`.
  A `select` filter takes a `defaultValue` when it narrows (the chip shows a
  reset while it differs); omit it when it picks what is shown. `inline` for
  four or fewer short exclusive options, `multi`, `toggle`, `text` for a second
  field. One terminal row. Status never goes in the bar. The date the data is
  as of goes in `asOf`, its own segment that never shrinks; other context
  (units, a growth basis) goes in `meta`, which gives way first. On the
  desktop, when the controls no longer fit, the bar gives way in one order
  and no control is ever drawn over another: inline filters drop their label
  ("Range"), toggles take their `short` label, the `view` folds into its menu
  chip, then inline filters fold into theirs (bringing the view back while it
  fits). Only a bar too narrow even for that scrolls sideways. A long list
  that is meant to run past the edge (an option chain's expiries) sets
  `scrolls` and is a strip that scrolls by itself instead of folding; it keeps
  its label and its chosen choice whole, and the rest of the bar gives way
  before it narrows past that. Name the `view` with `label` ("Interval"), the
  name a screen reader and its folded menu give it.
  The inline filter or view that picks a chart's range sets `chartRange`:
  choosing the selected range again sends the pane's charts back to it, as `0`
  does, so every chart's range strip behaves the same. Bind the range's number
  keys the same way (`useSeriesList` does for a list beside a detail chart).
- `useQueryBarSearch()` holds whether the search owns the keyboard; spread its
  `searchProps` into `search`. The bar already binds `/`, so a pane binds it
  again only to add a condition.
- A stack detail whose content starts with a `QueryBar` gets Back and the item
  title as the bar's first segments automatically; do not add a second row.
- Every menu, dropdown and pop-up list is `MenuPopover`/`Menu` in the kit
  `Popover`. No positioned boxes, no native `<select>`.
- Calculators and sizers: mode switches in the `QueryBar` (inline filters),
  inputs in a `FieldGrid`. Icon-only actions are `IconButton`s from the shared
  icon set. A long strip of choices above content (expiries, chart ranges) is
  an inline filter in the bar (`scrolls` for expiries), not a raw `Tabs` row; `Tabs` stays for a
  pane's primary strip and for section switches inside content.
- On the desktop, pane headers, query bars, detail bars and table header rows
  share one chrome height (`chromeRowPx()`, `--chrome-h`). Tables and details
  fill to the pane footer; do not size them with terminal row arithmetic.

## 7. Tabs with forms

- Kit fields only: `TextField`, `NumberField`, `SelectButton`, `Checkbox`,
  `SegmentedControl`, `MultiSelectDialogButton`, each with a `label`. A raw
  `Input` is not a field.
- One `activeField` names the focused input; Tab and Shift+Tab (and `j`/`k`
  outside a text input) move the ring; a click focuses. `useFieldRing` is
  that ring, with Enter and Space actions and scroll into view. Pass the
  field's `active` to `TextField` (and `labelWidth` for a label column beside
  it), or use `FieldLabel`, so the terminal marks it; the desktop's focus ring
  already does. Capture input while a text field is focused so global
  shortcuts do not eat typing.
- Submit lives with the form: `Save` (`variant="primary"`) and `Cancel`
  (`secondary`) on one row at the bottom of the section they save. Enter in
  any field submits, Esc cancels. Several forms in several tabs means one
  Save per form, never one global Save. `Ctrl+S` in the footer is optional,
  for the primary form only, and never replaces the button.
- `saving` in footer info while in flight; the last result as a footer
  segment with `positive` or `negative` tone. A `Notice` under the form only
  for a field error the user must fix.
- Fixed metadata (email, plan, visibility) is body, not footer.
- A reactive form whose result updates as the user types (Kelly sizer) has no
  Save; drafts persist with `usePluginPaneState`.
- Destructive actions ask with `confirmDialog` (a `ConfirmDialog`) from a
  `variant="danger"` button or a footer hint, never a bare button that acts
  on first press.
- A dialog's keys: the terminal names them in the `DialogFrame` footer line;
  the desktop and the web put each on its button as a keycap
  (`desktopShortcut`), put keys no button has and a note such as a deadline
  beside the buttons (`DialogActions` `hints`), and draw no footer line
  (`desktopFooter={null}`).
- A form inside a stack detail follows the same rules; Back is the navigation
  Cancel and the footer goes empty while editing.

## 8. Sidebars, loading, input

- A list of conversations, channels or documents beside the selected one is
  `PaneSidebar` on the left (`PaneSidebarRow`, `PaneSidebarAction`,
  `ActionRow` section headers), width persisted and drag-resizable,
  `<` and `>` bound to its width and listed in the pane menu (not the
  footer), `shouldShowPaneSidebar` deciding whether the pane is big enough. Sidebar
  when the user switches items many times a session; stack when they open
  one, read, and go back.
- Loading: `useAsyncResource` + `useAutoRefresh` + `useUpdatedAgo`, seeded
  from `createPluginCache`. First load shows `loadingText(subject)`, a hard
  failure `unavailableText(subject)` plus the message; once data exists a
  refresh never blanks it. Start `loading` at `true` when the first frame
  would otherwise claim an empty result. `useAutoRefresh` follows the
  configured interval; pass `{ intervalMs }` only for data that moves
  faster (a delayed curve in session). Live quotes go through
  `gloomberb/quotes` and `LIVE_STREAMING_QUICK_SETTING`. Fetching lives in
  `client.ts`, projection in `view.ts`/`model.ts`, shared with the `headless`
  definition.
- Docking, floating, stacking or fullscreening a pane draws it in another
  place in the tree, so it mounts again. Its first frame after must show what
  the last one did, with the same selection, open item, draft and scroll
  target. What the user chose belongs in pane state (`usePluginPaneState`,
  `usePaneSettingValue`), never component state. An effect that clears or
  moves the selection acts on a loaded list only: rows that have not come in
  yet (they load after every mount) say nothing about it. What cannot be
  saved with the pane or travel in a shared layout (a live conversation with
  an answer coming in, a transcript, a draft) goes in `usePaneSession` or
  `usePaneSessionState` (`src/state/pane-session.ts`): in memory, per pane,
  released a moment after the pane closes. Another layout taking the screen
  unmounts the pane and releases that memory too, so work that must outlive a
  layout change (an answer coming in, the tool calls it runs) reports itself
  with `SET_PANE_BUSY` while it runs: the layout change then takes the pane
  along (`src/core/state/app/busy-panes.ts`), and only closing it ends the work.
  The same report keeps the pane mounted under another pane made fullscreen
  (`keepsPaneLayer`), and on the desktop keeps a popped-out pane's window open
  whatever tab the main window shows (`keepBusyPopOuts`).
- Live data: gate timers, polls and streams on `usePaneVisible()` (app
  visible and pane not covered), not on focus; `useAppVisible()` is for work
  that must continue while the pane is covered. A covered pane keeps its
  quote subscriptions at the off-screen cadence instead of dropping them.
  `useTickerFinancialsMap` is passive and only moves while another pane
  streams the symbol; a pane showing a price uses `useLiveTickerFinancials`
  or `useLiveTickerFinancialsMap` (`visible: false` for totals and weights).
  A pane that only needs the symbol uses `usePaneTickerIdentity`, not
  `usePaneTicker`, which re-renders on every tick. Tables fed by ticks keep
  `renderCell` stable (read data through refs) and pass `getRowVersion`, so
  one symbol's tick redraws one row. A table that need not rerender its parent
  for a tick can instead use `rowSource` to subscribe each visible row; keep
  row identity, order, geometry and `omitWhenEmpty` changes in `items`.
- Everything interactive works by mouse and keyboard through the kit.
  Pane-local keys are single unmodified letters declared as hints, and a
  hint is the binding: the footer presses it while the pane is focused, so
  do not bind a hinted key again (if a handler must, it calls
  `preventDefault()` when it acts). Reserved: `j`/`k`/arrows move, Enter
  opens, Esc/Backspace back, `r` refresh, `Shift+R` refresh all, `!`
  warnings, `o` open source, `/` search, `.` pane menu, Tab/Shift+Tab next
  pane or field, Ctrl+PageDown/Ctrl+PageUp a stack's tabs, `h`/`l` tabs, `{`/`}` a nested strip's views, `<`/`>` the width of a resizable sidebar, `?` help, F1 the pane's help card, `` ` `` ticker search (changes the focused pane's ticker), `q` quit (terminal),
  `u` restart into a downloaded update or retry a failed one, `$` Pro upgrade, Ctrl+P command bar. `q`, `u`, `r`,
  `Shift+R`, `?` and `` ` `` reach the app before any pane. Table keys go
  through `onRootKeyDown` and `onDetailKeyDown` (return `true` when handled);
  global shortcuts through `registerShortcut` so Help lists them. These are
  default navigation keys: shared controls honour the configurable `navigate-*`
  actions. Custom controls use `useNavigationKey`
  from `gloomberb/react` rather than checking the default letters directly.
- A key held down repeats, and an action should run once per press. The
  shortcut registry drops the repeats (`event.repeat`) of command chords
  (Ctrl, Cmd or Super with a key), Esc, function keys and the menu key before
  any handler runs. The shell's own actions (pane keys, help, refresh, the
  command bar) also refuse a repeat and any second trigger within 600 ms,
  which covers a terminal that cannot say a key is a repeat and a native menu
  accelerator. Plain keys still repeat, as movement keys must (arrows, page
  keys, `j`/`k`, `+`/`-`), and a footer hint repeats only for those; a pane
  key that opens a dialog, writes the clipboard, downloads or sends ignores
  `event.repeat` itself.
- Esc Esc closes the focused pane, and focus moves to the next floating
  pane. Any Esc counts as the first press, whatever the pane did with it
  (back out of a detail, clear a selection, leave a chart), so a quick
  second Esc closes a pane that could still go back. Three never count: an
  Esc in a text field or while the pane is editing, unless it leaves an
  empty field (call `countEscapeTowardClose(event)`, as the chat composer
  does) and so no typed draft is lost; an Esc while a menu, dialog or
  overlay is open, and one that closes a menu or popover of the pane's own
  (call `keepEscapeFromClosing(event)`); and a held Esc, which closes one
  pane. Closing pane after pane has no wait: the desktop app and the web
  tell a held key from separate presses with `event.repeat`, and a terminal
  that cannot say ignores only the Esc that follows another within 110 ms
  right after a close, which is a held key's repeat. A scoped `before` handler (a form,
  key capture) runs ahead of the counting, so its Esc never counts. An
  unscoped `before` handler can run ahead of it too (a pane restored at
  launch), so one that goes back calls `countEscapeTowardClose(event)`
  itself.
- One Esc closes a focused floating window, as it does a dialog, when
  nothing took it: no handler called `preventDefault()` or
  `stopPropagation()`, and no `keepEscapeFromClosing(event)`. Focus goes to
  the next floating window, or back where it was. A locked window stays, and
  the Esc that follows at a double press's pace closes nothing more, so Esc
  Esc still closes one window. A pane keeps its Esc by handling it: backing
  out of a detail, closing its own menu (then also
  `keepEscapeFromClosing(event)`, so it does not count toward Esc Esc),
  leaving a field.
- No Esc, one or two, closes a pane that holds work Esc would throw away: a
  draft that lives only as long as the pane, an answer still coming in. The
  pane says so with `usePaneUnsentWork(holds)` (Ask Gloom passes its draft
  and its running answer); Ctrl+W, the close button and the pane menu still
  close it. A draft saved elsewhere (the chat composer's, saved with its
  channel), a note saved when editing ends and a form that takes Esc as
  Cancel have nothing to report. `countEscapeTowardClose`,
  `keepEscapeFromClosing` and `usePaneUnsentWork` come from
  `gloomberb/react`.
- The pane menu (`.`, Shift+F10, the `...` button) is where the keyboard
  finds everything: it lists the footer hints with their keys, what kit
  controls add (table sort, query-bar filters, tab add/close/move, empty-state
  actions), quick settings and the pane actions. An action with no key of its
  own goes there with `usePaneMenuItems`, never in a body button row. Set a
  hint's `title` when its key is not the action's first letter. A pane that
  shows one ticker sets `tickerFollower` on its `PaneDef`, and the menu gains
  "Link to" each visible list, scanner, or other single-ticker pane and "Unlink from" the one it follows;
  the title then reads `OPX NVDA  ⧉ Linked to Watchlist`, and once the link is
  cut (an unlink, the list closing) `OPX NVDA  ⧉ Unlinked`, the host's only
  link-state marks. Such a pane changes
  ticker while mounted, so it keys its view by symbol and keeps saved
  per-ticker choices (expiry, strike) per symbol.
- One component renders in the terminal, the desktop app and the web. Import
  only `gloomberb/ui`, `gloomberb/components`, `gloomberb/react`; detect the
  target with `getCurrentPluginTarget()`, not `window` or `location`. Never
  draw chrome with cell characters on the desktop (bars, chevrons, markers);
  `useUiCapabilities().nativePaneChrome` tells the renderers apart, and
  `jobs/share-bars.tsx` and `sectors/move-bar.tsx` show the terminal-only
  branch for a bar. Prefer `flexGrow`/`flexBasis={0}`/`overflow="hidden"`
  to hard heights; subtract the tab strip and `rootBefore` rows before passing
  `rootHeight`.
- The desktop app and the web are an app, not a document: Ctrl/Cmd+A, a double
  or triple click and a drag across panes select no text. Text people copy by
  hand opts in: `<Text selectable>` for a run, `data-gloom-selectable="true"`
  on the `Box` around a block (articles, answers, logs, code; `MarkdownText`
  and the reader already do). Fields keep their own selection. Anything else
  people need out of a pane is a copy action or an export, not a selection.
  The terminal selects with the mouse as it always did.

## 8b. Opening a function twice

Opening a function that is already open focuses its window; a window is added
only when none is open. That holds for every way in: the command bar, a
notification or alert, a deep or share link, a shortcut, `pane.show` and
`pane.createFromTemplate` from the Remote API, and an "Open" action in another
pane. The host decides it in `createPaneTemplateOrThrow` from what the
template's `createInstance` returns:

- **One window per function** (Plugins, Unread, a board that takes no
  argument): return no `instanceId` or a stable one (`"unread-inbox"`). Settings
  the user changes later do not make it another window.
- **One window per ticker or per query**: key the id by the argument
  (`financial-analysis:AAPL`, `jobs:home`), put the ticker in `binding` and the
  query in `settings`. The host also finds a pane that shows that ticker or
  query under another id, such as one unlinked from a list.
- **A window the user switches inside** (Chat changes channel in place) cannot
  be named by an id: the id says what it was opened on, not what it shows. Its
  `createInstance` reads `context.layout` and `context.focusedPaneId` and
  returns the `instanceId` of the pane to reuse: the one already showing the
  thing, else the focused one, else the one in front (`pickChatPaneToReuse`).
  Only with none open does it return a new id.
- **The spec holds identity, not preferences.** Binding, params and the
  settings that say what the window shows (`channelId`, `symbols`, `board`);
  never a view preference (live streaming, a range). The host matches a pane by
  what the spec names and ignores the settings it leaves out, so a pane the user
  has tuned is still found.
- **Two functions on one pane type** (ERN and EVTS, MA and DIST, POWER and
  EPWR, BI and THEM) tell their windows apart by binding, params and settings.
  Declare the settings that name a window as `identitySettings` on the pane def
  (`["board", "symbols", "symbolsText"]`; `[]` when binding and params say it
  all). A window that picked up any other setting is still found, and a window
  carrying an identity setting the function does not set is left to the function
  that does. This reads what the window stores, so panes saved before the
  declaration are found too. Without it a bare spec only matches a window with no
  settings at all, because the host cannot tell whose settings are whose.
- **New on purpose**: a blank form that builds something (`VIEW`), a function
  that creates a list (`PF`), "Open in new pane" (`forceNewPane`) and Duplicate
  Pane. Charts and quotes for different tickers are different specs, so they
  are different windows.

`workflow/pane-reuse.test.ts` opens every function in the catalog twice, after
its pane picked up a setting, and lists the ones that still add a window with
the reason. A new function that lands on that list fails the test: fix the
template, or add it with its reason.

## 9. Checklist for a new pane or tab

1. The title is the only place the pane names itself; the body starts with the header zone (query bar, figures) or content.
2. Every pane action is a footer hint with a key (or a `usePaneMenuItems` entry) and works by mouse; no button row in the body; nothing is mouse-only.
3. Footer info is changing state only: no labels, counts, generic hints, `r`.
4. Warnings via `usePaneNoticeFooter`; blocking states via `PaneStatusBody`/`EmptyState`; refresh failures keep the last data.
5. Lists use the kit tables; details open in the stack, keyed by a stable id, persisted with `usePluginPaneState`.
6. Paged sources load more on scroll, abort stale pages, reset on a new query.
7. Tabs use `Tabs`, persist the active tab, scope their footers, mount lazily.
8. Forms use kit fields, one Save per form at its bottom, Enter/Esc, busy and result in the footer, destructive actions confirmed. What concerns one row of a list is said on that row ([Row messages](#row-messages)).
9. Per-instance configuration is a pane setting; important toggles are `quickSettings`, each with the glyph that means what it does (`⚡` only for live streaming), or none in the header when no glyph does.
10. Methodology and usage text is in `docs/`.
11. Data panes have a `headless` definition; fetching is in `client.ts`. It declares `freshness` (source, status, schedule) wherever "Gloom Cloud" and the status read from the rows would be wrong, so the report's source, as-of and status line is true. A pane of the user's own state (notes, connections, documentation, an account) adds `local: true` to its `reportFreshness`: a `gloom shot` of it draws no status line, since it has no market or feed to date, and a capture of any pane with nothing loaded (a sign-in wall, an empty state) draws none either.
12. No `@opentui`, Electrobun or DOM imports; no cell-drawn chrome on the desktop.
13. A missing repeated pattern went into the kit with its callers migrated, not into the pane.
14. On the desktop and the web nothing is sized in cells: boxes fill with flex, percentages or CSS units, text wraps in CSS at the width it sits in (a reading measure is a CSS `max-width` in `ch`), and sizes are read from the laid-out page. Nothing ends in a dead band above the footer or a gap at the right edge. `bun run check:pane-layout` measures every function; `src/architecture/dom-cell-metrics.test.ts` keeps cell metrics out of DOM-only code, and its allowlist says for every file why the uses left stay (a shared API that speaks cells to every renderer, or a size the terminal shares by design). Text that may not fit is cut where its box ends, in CSS, never passed in already cut to a count of cells: `src/architecture/dom-text-cuts.test.ts` holds that ("Text that may not fit", under [Row messages](#row-messages)).
15. A chart with a table uses `ChartTableHeader`: named series, one shared selection, `chartTableLayout` at every size, no repeated numbers.
16. Opening the function again focuses its window (8b): identity in the spec, preferences out of it, a stable `instanceId` for a one-window function.
17. Nothing animates while its box is being resized. Motion tied to the layout (a glide, a fade, a pulse) reads `resizing` from `useSettledLayoutSize` (`src/ui/resize-settle.ts`), the one signal for a pane resize, a divider, a maximise or restore and a window resize; content placed in percentages of its box holds its layout while the size changes and is laid out once the size settles, as the heat map's tiles are (`useHeatTreemapScene`). `bun run check:pane-chrome --only "market heat map"` drags, resizes the window and maximises with real input and fails on a relayout per move or a tile animating.

## Reference implementations

All under `src/plugins/builtin/` unless noted.

| Pattern | File |
|---|---|
| Table + stack, persisted open item | `earnings/index.tsx` |
| Feed stack with read state, restore past page one | `sec/index.tsx` |
| Load more on scroll, abort, dedupe, density comments | `research-search/pane.tsx` |
| Paged shelf with keyed first-page identity | `jobs/pane.tsx`, `jobs/pages.ts` |
| Tabs, lazy mount, `PaneFooterScope`, `hideTabs`, header tabs | `ticker-detail/pane.tsx` |
| Query bar: search, selects, toggle, header tabs | `cot/pane.tsx`, `congress-trades/filters.tsx` |
| Query bar: multi, text field, inline, view | `research-search/pane.tsx` |
| Query bar + stat grid over a table, per-tab figures | `time-sales/pane.tsx` |
| Tabs as a query over one table | `market-movers/index.tsx` |
| Tabs with forms, Save per form, Ctrl+S | `account-management/pane.tsx`, `footer.ts` |
| Form in a stack detail, empty footer while editing | `broker-manager/detail.tsx`, `footer.ts` |
| Hints that follow selection and tab | `congress-trades/footer.ts` |
| Notice footer beside status footer | `dividend-yield/pane.tsx` |
| Failure in footer, not repeated in the empty body | `cds/pane.tsx` |
| Sidebar + content | `chat/sidebar.tsx`, `cloud/askg/sidebar.tsx` |
| Footer model and rendering | `src/components/layout/pane/footer/` |
| Status, notice, empty state | `src/components/ui/status.tsx` |
| Load-more helpers | `src/components/table-view-shared.tsx`, `src/components/paged-rows.ts` |
| Stack | `src/components/data-table/stack-view.tsx`, `ui/page-stack-view.tsx` |
| Item detail: facts, then the text across the pane | `clinical-trials/pane.tsx`, `changelog/index.tsx`, `src/components/reader/detail-reader.tsx` |
| Figures, chart and table, selection drives the cursor | `short-volume/pane.tsx` |
| Board whose chart follows the selected row | `credit-conditions/index.tsx` |
| Chart over table layout, strip, selection | `src/components/chart-table/` |
| Rationale in prose | `docs/research-data.md` intro, `PLUGINS.md` UI guidelines |
