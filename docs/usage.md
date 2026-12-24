# User guide

[Back to README](../README.md) · [Function catalog](https://gloom.sh/docs/functions)

Run `HELP` inside the app for a searchable index of every command and shortcut, or `DOCS <function>` (for example `DOCS OMON`) for per-function help.

## Navigation and keyboard

- `Ctrl+P` opens the command bar. Type a function code (`DES AAPL`, `GP NVDA`, `OMON SPY`, `FA MSFT`, `EQS`) or search by keyword.
- `` ` `` opens quick ticker search (supports exchange qualification like `7203:JPX` or `0700:HKEX`, crypto pairs, futures, and FX).
- `Alt+H/J/K/L` (or arrow keys) moves focus between panes; `Ctrl+W` closes a pane; `F11` toggles fullscreen on the focused pane.
- Press `?` inside any pane to open its documentation; press `r` to refresh; press `,` for pane settings.
- Use `Alt+Up` / `Alt+Down` instead of `[` / `]` for pane items (such as expiries or sort columns), `Ctrl+Alt+PageUp` / `Ctrl+Alt+PageDown` instead of `{` / `}` for nested views, and `Alt+PageUp` / `Alt+PageDown` instead of `(` / `)` for third-level views. Press `.` for the focused pane's menu, or rebind the pairs under **Help → Shortcuts → Navigation**.
- Link panes by colour group from the pane header so picking a ticker in a watchlist or screener updates linked charts and research panes together.
- Closing a pane shows **Undo** for a few seconds; it brings the pane back where it was.
- `Cmd+C` (`Ctrl+C` on Windows, Linux and the web, `Ctrl+Shift+C` or `Alt+C` in a terminal) copies a table's selected row, ready to paste into a sheet. In the desktop app, right-click a cell to copy just that one.
- The command bar shows a ticker's price, move and year beside the list as you walk it. On the desktop and the web, rest the pointer on a ticker in any table for the same card.
- **Row Height** in the command bar (desktop and web) switches every table and pane between compact and roomy rows.
- Run **Tidy Windows** from the command bar to tile floating panes cleanly, or `LAY` to save and switch named workspace layouts.
- In tmux, or any terminal without the kitty keyboard protocol, `Ctrl+Shift` shortcuts arrive as plain `Ctrl`, so each also answers to `Alt` and the same letter (`Alt+G` tidies windows, `Alt+F` fills the window with the focused pane). The status bar and pane menus show that form there.

## Themes

`TH` in the command bar shows every theme in its own colours and previews the one you are on across the app; Enter keeps it, Esc goes back. **Phosphor** is one theme in seven colours: Left and Right (or a click on a dot) pick the colour, and `TH green` goes straight to one. **Match system**, the first row, shows a dark theme while your system is dark and a light one while it is light; a theme you pick after that takes its own look's place. It works in terminals that report their colours, too, and `gloom config set systemThemes on` turns it on from the shell. `gloom config themes` lists the ids.

## Core workflows

- **Company research (`DES`, `FA`, `ANR`, `FIL`, `INS`, `HDS`, `ERN`, `RV`, `SPLC`):** overview, financial statements, analyst estimates, SEC/global filings, insider trades, institutional holders, earnings transcripts, peer comps, and supply chain.
- **Period order:** tables with a column per fiscal period (`FA` on every tab, annual and quarterly, DES's Financials tab, and the earlier quarters' returns in `13F`'s performance list) put the newest period on the left. Run **Period Columns** from the command bar (or `gloom config set newestPeriod right`) to run them oldest to newest with the newest on the right. A table too wide for its pane then opens on its newest periods, and `Shift+Left` steps back to older ones. `SEG`'s quarters already run oldest to newest and also open on the newest with the setting on. Pane CSV exports and the text and CSV output of `gloom fn FA` and `gloom fn 13F` follow the setting; their JSON keeps each row's periods newest first.
- **Charts (`GP`, `GIP`, `COMP`, `RRG`, `SEAS`):** multi-series overlays, custom ratios (`AAPL/SPY`), technical studies, horizontal alerts, drawings, and Kitty-protocol crisp graphics in supported terminals.
- **Chart keys (`GP`, `GIP`, `G`):** `(` / `)` or `Alt+PageUp` / `Alt+PageDown` step the range shorter or longer, down to the newest hour (`1H`) or four hours (`4H`) of the session. `{` / `}` or `Ctrl+Alt+PageUp` / `Ctrl+Alt+PageDown` step the bars finer or coarser. `[` / `]` or `Alt+Up` / `Alt+Down` pick a legend series, drawing, or level. `1`–`8` pick 1D to ALL and `b` lists every bar size. A 1D chart of 1-minute candles opens on as much of the session as it draws at a readable width; pan, zoom out with `-`, or press `0` to come back.
- **Options and volatility (`OMON`, `OSA`, `OVDV`, `HVG`, `VIX`, `CSP`, `COLLAR`):** live chains, scenario P&L, skew/term-structure surfaces, realized vs implied volatility, and strategy screens.
- **Markets and macro (`MOST`, `WEI`, `GC`, `AUCT`, `TRACE`, `CTM`, `FXC`, `ECON`, `ECO`):** movers, global equity indices, Treasury yield curves and auctions, corporate bonds, futures curves, FX matrix, and economic calendar.
- **Screening and portfolio risk (`EQS`, `SCAN`, `PORT`, `MARS`):** fundamental/technical screener, live scanners, and portfolio risk/attribution.
- **News and disclosures (`N`, `DISC`, `CATL`):** market and ticker news, Asia/global exchange filings, and upcoming catalysts.
  - On desktop and terminal, `N` merges Gloom Cloud news with enabled RSS feeds. Run **Add News Feed** from the command bar to add a custom RSS or Atom feed, or **Manage News Feeds** (also available from **News Feed Settings**, `,`) to list default and custom feeds, enable or disable any feed, and edit or delete custom feeds.

## Editing a pane’s ticker list

In `ERN`, press `a` or choose **Add ticker** from the pane menu (`.`). Type a ticker, check the listing and press Enter. Press Esc to cancel. Press `d` to remove the selected ticker after confirmation. Edits affect only this pane. Use `,` → **Earnings Scope** → **Tickers** to replace the whole list.

On the market board, the first add opens that company’s report history. Add a second ticker to see both on the board. Removing the last ticker returns to the market board. Press `y` for Analysts. `EVTS` keeps its market view and its `a` shortcut for Analysts.

The same edit keys work in `QQ`, `RIPL`, `CORR`, `CSP`, multi-ticker `INS`, and the custom lists in `RRG`, `SIW` and `VCA`. In `RIPL`, remove the holding on the selected row. In `CORR`, remove the row ticker. `CORR` and multi-ticker `INS` keep at least two names, and `QQ` and `RRG` keep at least one.

## Watchlists, portfolios, and brokers

- Add tickers to a watchlist (`AW AAPL` or press `a` in a watchlist pane; paste comma- or newline-separated lists directly).
- Put a watchlist in your own order: drag a row, press `Shift+K` / `Shift+J`, or use **Move Up** / **Move Down** in its menu. Clicking a header still sorts; clearing the sort brings your order back, and **Reset to Alphabetical** drops it. On the command line, `gloom watchlist move Core NVDA --first`.
- Pasted lists skip prices and dates, and aliases of the same listing add only one row. Use `SYMBOL:EXCHANGE` to choose a specific listing.
- A watchlist also takes a ratio or a spread of listings as its own row: `AW RSP/SPY`, `AW CL=F - BZ=F` (a minus needs a space on both sides, since `BTC-USD` is a symbol), a longer formula such as `(2*42*RB=F + 42*HO=F - 3*CL=F)/3`, or **Add to Watchlist...** in the menu (`.`) of a `G` chart of two listings. From the shell: `gloom watchlist add Macro RSP/SPY`.
  - **Last** is the formula at the listings' prices, in the unit `G` charts it in, and the change is measured from the formula at their previous closes. A spread whose previous value was zero or below shows its change with no percent.
  - When one market is closed while another trades, the row is dimmed and dated by the older price. When the listings' prices are of different sessions, it shows the last session they share, with no change.
  - Enter opens the chart. The row sorts, moves, groups and syncs as any other and is left out of the list's averages. Columns that describe one company (market cap, P/E, volume) stay blank. Portfolios and team watchlists hold listings only.
- A watchlist's **As of** column dates each price separately, even when markets close at different times.
- Track holdings in manual portfolios (`PF`) or connect brokerages in `BR` (SnapTrade, Interactive Brokers, Public, Robinhood, SimpleFIN, and external broker plugins).
- Import positions from broker CSV exports or 13F filings via the portfolio pane menu.
- Multi-currency portfolios convert into your base currency, track cash, dividends/DRIP, short positions, and target-weight rebalancing. Set it with **Base Currency** in the command bar or the portfolio pane menu (or `gloom config set baseCurrency EUR`); totals switch at once. **New Portfolio** can give a portfolio its own currency instead (`gloom portfolio create Thai --currency THB`).
- See [Trading](trading.md) for placing and managing broker orders.

## CLI

Every major function also runs headlessly from the shell for scripts and agents:

```bash
gloom quote AAPL MSFT                # live or delayed quotes
gloom quote AAPL --json              # machine-readable JSON
gloom fn DES NVDA                    # company research report
gloom fn FA AAPL --period annual --csv
gloom shot GP NVDA --out nvda.png    # render a pane to PNG
gloom catalog                        # list all functions and options
gloom config list                    # view settings
gloom config set timezone Asia/Tokyo
gloom doctor                         # verify config, DB, and plugins
```

Pass `--json` or `--csv` to any command (`gloom config set csvDecimal comma` switches CSV exports to semicolon-delimited decimal-comma format for European spreadsheets).

## How current a report is

Every CLI report (`gloom quote`, `gloom fn`) and pane footer surfaces freshness explicitly rather than hiding stale data:

- **Live / real-time:** current session data with timestamp in UTC (plus your configured `timezone` in CLI text output).
- **Delayed:** marked with `◷15m` (or source delay) when using the free delayed feed.
- **Closed / settlement:** prior close or exchange settlement price with its trading date.
- **Stale / cached:** clearly flagged when an upstream refresh failed and a saved copy is shown instead.
- **Incomplete / preview:** `complete: false` in JSON output and a lock/preview note in text output whenever a dataset is partial or requires a higher plan.

For Shanghai and Shenzhen cash equities, the regular session ends at 15:00 Shanghai time. On covered trading days from July 6, 2026, the market header and reports for identified A-shares and ETFs show a separate 15:05–15:30 after-hours session. Those trades match at the regular closing price; the after-hours label does not establish that a trade has occurred.

During the midday break in Shanghai and Shenzhen (11:30 to 13:00) and Hong Kong (12:00 to 13:00), on trading days the app has the exchange's published calendar for, reports say `lunch` with the reopening time on your clock and the exchange's (`lunch · reopens 05:00 UTC, 13:00 HKT`). In `--json` output, `metadata.freshness.market.state` (and `state` in `metadata.freshness.markets` for a report that mixes markets) is then `lunch`, next to `open`, `pre-market`, `after-hours` and `closed`, with `reopensAt`, `reopensOn` and `reopensTimeZone` for the reopening. Hong Kong's half days close after the morning session, so they have no lunch.

## Gloom Cloud, Chat, Teams, and AI

- **Gloom Cloud (`ACM`):** optional account for cloud workspace sync, higher free rate limits, Plus (real-time quotes and news), and Pro (extended research datasets). See [Open source and Gloom Cloud](open-source.md).
- **Chat (`CHAT`) and Teams (`TEAM`):** real-time rooms, direct messages, and team-shared layouts, watchlists, and research theses (`THESIS`).
  - Mute a direct message or group chat with `m`, or with the speaker icon in the chat list. It then counts as unread and alerts you only when someone mentions or replies to you; its row in the chat list still turns bold for new messages. Public and team channels alert only for mentions and replies until you unmute them.
- **Ask Gloom (`ASKG`):** research assistant backed by Gloom's function tools; or install `gloom-sh/gloom-byok-ai` to use your own OpenAI/Anthropic/Google API keys.
  - Press `Esc` to leave the composer. In the conversation, `j`/`k` select rows, `Home` jumps to the top, `End` jumps to the latest message, and `PageUp`/`PageDown` scroll a page. Switching layouts and back keeps your place.
  - Leaving a conversation while Ask Gloom is still answering (by starting a new conversation with `n` / `Cmd+N` or opening another) lets that answer finish in the background and save to your conversation list, where it shows as `answering` and then `done`. To ask questions side by side, open another Ask Gloom pane (`Shift+Enter` on `ASKG` in the command bar, or **Duplicate Pane**).
  - Press `←` to open the conversation list and `/` to search conversations by title and message text (`Down` or `Enter` moves into results, `Esc` clears the search).
  - For suggested follow-up questions (`1`, `2`, `3`), press the number outside the composer to ask it right away, or type just the number in an empty composer and press `Tab` to fill the full question before sending.
  - Press `Shift+C` (capital `C`) or choose **Copy Answer** in the pane menu (`.`) to copy the selected answer, or the newest if nothing is selected, once it finishes. This copies plain text without sharing anything. For answers that cite panes, **Copy Answer with Source Links** creates public links to those panes.
  - On desktop, the Ask tab gives it the whole window and lists signals in your names, then in the main markets and the largest companies, which fill the page until your own names do; the app still opens on your layout, and `Hide Ask Tab` removes the tab. Signals from Gloom's data (insider dealing, buybacks, positioning, fund flows) are looked up by ticker, as quotes are: the app sends the symbols and exchanges of your holdings and watched names, of the tickers you opened last and those you asked about in the last month, never share counts, cost or list names, and nothing from a broker account you keep on this device. `Turn Off Data Signals` stops it and forgets the tickers your questions were about; signals from prices are found on your device and stay. `What Ask Sends`, and the information button on the tab, list what leaves for signals and for a question.
- **MCP (`MCP`) and Remote Control (`gloom remote help`):** expose Gloom's research tools to Claude Code, Codex, Cursor, or scripts, or inspect and drive a running terminal/desktop window locally.
  - To link panes as in the pane menu (`.`), read `instanceId` and `binding` in `gloom remote get app://panes --json` (or `app://snapshot`). A `follow` binding names the source as `sourceInstanceId`.
  - Use `gloom remote call pane.link '{"paneId":"<follower instanceId>","sourcePaneId":"<source instanceId>"}'` to follow an eligible list, scanner, or single-ticker pane. Use `gloom remote call pane.unlink '{"paneId":"<follower instanceId>"}'` to keep the follower on the ticker it currently shows. Both calls follow the pane menu's eligibility rules.

## Plugins and configuration

- Open the plugin directory (`PLUGINS`) or run `gloom install <owner/repo>` to add community or official plugins (such as `gloom-sh/gloom-tv`, `gloom-sh/gloom-polls`, `gloom-sh/gloom-prediction-markets`).
- Disable any toggleable built-in or external plugin from `PLUGINS` or via `disabledPlugins` in `config.json`.
- See [Installation](installation.md) for data directory locations (`GLOOMBERB_HOME`) and [Telemetry](telemetry.md) for turning off crash reports or usage counts.
