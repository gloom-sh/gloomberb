# User guide

[Back to README](../README.md) · [How do I...](https://gloom.sh/docs/how-do-i) · [Every function](https://gloom.sh/docs/functions) · [All shortcuts](https://gloom.sh/docs/layout-shortcuts)

Press `Ctrl+P`, type a function and a ticker, press Enter:

```
DES AAPL      company overview
GP NVDA       price chart
OMON SPY      options chain
ERN           earnings calendar
```

Plain words work too: type `yield curve` if you don't know the code. `DOCS OMON` opens the guide to a function inside the app.

## Keys

On a Mac, the desktop app uses `Cmd` where this table says `Ctrl`. Only `Ctrl+P` stays the same.

| Key | Does |
|---|---|
| `Ctrl+P` or `Ctrl+K` | Command bar |
| `` ` `` | Change the ticker of the focused pane |
| `Tab`, `Shift+Tab` | Next or previous pane |
| `Ctrl+1` to `Ctrl+9` | Switch layout |
| `j` `k` `h` `l` or arrows | Move through rows and tabs |
| `[` `]` | Previous or next expiry, sort column or note |
| `/` | Search in the pane |
| `r` | Refresh |
| `.` | Pane menu: every action the pane has, with its key |
| `Ctrl+,` | Pane settings |
| `Ctrl+Shift+F` | Fill the window with the pane |
| `Ctrl+Shift+E` | Export the table as CSV |
| `Ctrl+W`, `Ctrl+Z` | Close a pane, undo |
| `F1` | What this pane shows, its keys and how fresh its data is |
| `?` | Help, and where to change any key |

> [!TIP]
> In tmux and some terminals, `Ctrl+Shift` and `Ctrl+number` never reach the app. Use `Alt` instead: `Alt+F` fills the window, `Alt+1` switches layout.

## Functions

| To | Try |
|---|---|
| Research a company | `DES` overview, `FA` financials, `SEC` filings, `CALLS` earnings calls, `ANR` analysts, `HDS` holders, `INS` insiders, `SPLC` suppliers |
| Compare and chart | `GP` price, `CMP` performance, `RV` valuation, `CORR` correlation, `G` any series together |
| Trade options | `OMON` chain, `OSA` scenarios, `OVDV` volatility surface, `CSP` strategy screen, `OVME` calculator |
| Watch markets | `MOST` movers, `WEI` indices, `HM` heat map, `FXC` currencies, `CTM` futures curve, `SCAN` live scanner |
| Follow the economy | `ECO` calendar, `GC` yield curves, `WIRP` rate path, `AUCT` Treasury auctions, `TRACE` corporate bonds |
| Follow the news | `TOP` top stories, `N` everything, `CN` one ticker, `DISC` exchange filings across Asia |
| Find ideas | `EQS` screener, `CATL` catalysts, `ASKG` ask a question in your own words |

## Layouts

Layouts save as you go. Drag a pane by its title, or drag an edge to resize.

- **Tidy up:** run **Tidy Windows** to tile everything.
- **Link panes:** open the pane menu (`.`) and choose **Link to**. Picking a ticker in a watchlist then updates the linked chart.
- **Name or switch layouts:** `LAY`.
- **Change the theme:** `TH`, or `TH amber`. **Match system** follows your computer's light or dark mode.
- **Show gains in red and losses in green:** **Market Colors**, or `gloom config set marketDirectionColors red-up-green-down`. Every quote, chart, heat map and table follows; `theme` goes back to the default. Themes made for color blindness and high contrast keep their own colors.
- **Fit more or less on screen:** **Row Height** and `FONT+` / `FONT-` on the desktop and the web.

## Watchlists and portfolios

| To | Do |
|---|---|
| Watch a ticker | `AW NVDA`, or press `a` in a watchlist and paste a list |
| Name one listing | Add its exchange: `7203:JPX`, `0700:HKEX` |
| Watch a ratio or a spread | `AW RSP/SPY`, or `AW CL=F - BZ=F` with a space on both sides of the minus |
| Put rows in your own order | Drag them, or `Shift+K` and `Shift+J` |
| Add a holding | `AP NVDA` |
| Import holdings | In `PF`, pane menu, **Import Positions…** (a broker's CSV or Excel file) |
| Import a TradingView watchlist | In a personal watchlist, open the pane menu (`.`) and choose **Import from TradingView**. Paste the contents of a TradingView text export, review matches and save a new list. Desktop and terminal also accept shared links. Lists stay independent. |
| Connect a broker | `BR` |
| Rebalance | Set target weights with `t` in `PF` |
| Change currency | **Base Currency** |

More in [Portfolios and rebalancing](https://gloom.sh/docs/portfolio) and [Trading](trading.md).

## Charts

| Key | Does |
|---|---|
| `1` to `8` | Range, from one day to everything |
| `b` | Bar size |
| `i` | Add an indicator |
| `+`, `-`, `0` | Zoom in, out, reset |
| `Shift+M` | Measure a move |
| `Shift+D` | Draw a trend line |

`GR AAPL SPY` charts one ticker divided by another. Charts are sharpest in terminals with Kitty graphics, such as Ghostty, Kitty and WezTerm.

## Alerts

```
SA AAPL above 250
SA QQQ moves 5%
```

`ALRT` lists them and adds the rest: earnings dates, filings, insider trades, news, options flow and more.

| Alert | Who checks it |
|---|---|
| Price, move, valuation, technical | The running app. With Cloud sync on, Gloom Cloud checks too and reaches your phone. |
| Earnings, economic releases, IV levels | The running app. Earnings also reach your phone. |
| Everything else | Gloom Cloud, for a signed-in account, sent to your phone |

## Command line

Functions run from your shell too, without opening the app:

```bash
gloom quote AAPL MSFT                   # prices
gloom fn FA AAPL --period annual --csv  # any function, as text, CSV or JSON
gloom shot GP NVDA --out nvda.png       # any function, as a picture
gloom catalog options                   # find a function and its options
gloom alerts add AAPL above 250
gloom config set timezone Asia/Tokyo
gloom doctor                            # check the install
```

`gloom help <command>` shows each command's options. If your spreadsheet uses decimal commas, run `gloom config set csvDecimal comma`.

## How current a report is

The last line of every report says how fresh the data is, and a pane's footer names its date, source or delay when that matters:

```
Source: Gloom Cloud · US Wed 23 Dec 2026 close · 15 min delayed · US opens 09:30 ET
```

| Status | Meaning |
|---|---|
| `live` | Real time |
| `delayed` | Held back by the feed, shown as `◷15m` in a pane |
| `stale` | Older than it should be, usually because a refresh failed |
| `not-a-feed` | Filings, financial statements and other published data, dated by their period |
| `unreported` | The source gives no time |

When something is wrong with a pane's data, its footer shows a `⚠`: press it, or `!`, to read what. It is yellow until you have, and gray where it only holds notes on how to read the pane. Reports and pictures print the same warnings in words.

With `--json`, the same facts are in `metadata.freshness`, including whether the market is `open`, `lunch`, `pre-market`, `after-hours` or `closed`, and when it reopens. A partial report also carries `complete: false`.

## AI assistants

- **In the app:** `ASKG` answers questions with links to the panes it used. It needs a free account.
- **Your own key:** `gloom install gloom-sh/gloom-byok-ai` adds an assistant that runs on your OpenAI, Anthropic or Google key.
- **Claude Code, Codex, Cursor:** `MCP` in the command bar connects them to Gloom's research tools ([setup](https://gloom.sh/docs/mcp)).
- **Scripts:** `gloom remote help` reads and drives a running Gloom window on your own computer.

## Plugins

`PL` lists plugins. Install one with `gloom install gloom-sh/gloom-tv`, or [write your own](../PLUGINS.md#your-first-pane).
