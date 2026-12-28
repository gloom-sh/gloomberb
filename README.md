<div align="center">

<img src="src/assets/gloomberb-logo.svg" alt="Gloomberb logo" width="76" />

# Gloomberb

**Open-source market research. Fast, keyboard-driven, and extensible.**

<a href="#install"><strong>Install</strong></a>
&nbsp;&middot;&nbsp;
<a href="https://gloom.sh/download/desktop"><strong>Desktop app</strong></a>
&nbsp;&middot;&nbsp;
<a href="https://term.gloom.sh"><strong>Try it in the browser</strong></a>
&nbsp;&middot;&nbsp;
<a href="https://gloom.sh/discord">Discord</a>
&nbsp;&middot;&nbsp;
<a href="README.zh-CN.md">简体中文</a>
&nbsp;&middot;&nbsp;
<a href="README.ja.md">日本語</a>
&nbsp;&middot;&nbsp;
<a href="README.tr.md">Türkçe</a>

<br />
<br />

<img src="docs/assets/gloom-desktop.webp" alt="Gloom showing a chart, an options chain, company details and analyst ratings for NVDA." width="840" />

<sub>Backed by <a href="https://adjacent.markets/?ref=gloomberb"><img src="docs/assets/adjacent.svg" alt="" width="12" height="12" /> Adjacent</a></sub>

</div>

Quotes, charts, financials, filings, options, news and your portfolio in one workspace you drive from the keyboard. It runs in your terminal, as a desktop app, and in the browser.

## Install

macOS or Linux:

```bash
curl -fsSL gloom.sh/install | bash
```

Windows, in PowerShell:

```powershell
irm https://gloom.sh/install.ps1 | iex
```

macOS or Linux, with [Bun](https://bun.sh):

```bash
bun install -g @gloom-sh/terminal
```

Then run `gloom`. On Apple Silicon the script also installs the desktop app. Homebrew, npm, the Windows desktop installer and manual downloads are in the [installation guide](docs/installation.md).

## Start

Press `Ctrl+P` and type a function:

| Type | Get |
|---|---|
| `DES AAPL` | Company overview |
| `GP NVDA` | Price chart |
| `FA MSFT` | Financial statements |
| `OMON SPY` | Options chain |
| `ERN` | Earnings calendar |
| `MOST` | Today's biggest movers |
| `ALRT` | Alerts |
| `HELP` | Every command and shortcut |

There are over 100 more in the [function catalog](https://gloom.sh/docs/functions). The [user guide](docs/usage.md) covers keys, layouts, portfolios and brokers.

| `HM` market heat map | `OVDV NVDA` volatility surface |
|---|---|
| <img src="docs/assets/heatmap.webp" alt="Heat map of US stocks by sector, green for gains and red for losses." width="420" /> | <img src="docs/assets/volatility-surface.webp" alt="3D implied volatility surface for NVDA by expiry and delta." width="420" /> |

## In a terminal

<img src="docs/assets/gloom-terminal.webp" alt="Gloom in a terminal: an NVDA chart, yield curves, an options chain, market movers and world indices." width="840" />

Charts draw as sharp images in terminals with Kitty graphics, such as Ghostty, Kitty and WezTerm, and as text everywhere else.

Functions also run from your shell. Add `--json` or `--csv` for scripts:

```bash
gloom quote AAPL
gloom fn FA MSFT --json
```

## Data and privacy

- **Free data is delayed:** quotes by 15 minutes, news by 12 hours. Paid plans make it real time.
- **The app is MIT licensed. The data service is not:** market data and Ask Gloom come from [Gloom Cloud](https://gloom.sh/cloud), which is hosted and closed source. You can [turn it off](docs/market-data-plugins.md#running-without-gloom-cloud) and bring your own data.
- **Crash reports and usage counts** are on by default. See [what is sent and how to turn them off](docs/telemetry.md).

## Plugins and contributing

Plugins add panes, data sources, brokers and commands. Install one with `gloom install gloom-sh/gloom-tv`, or [write your first pane](PLUGINS.md#your-first-pane) in a few minutes.

To work on Gloom itself, read [CONTRIBUTING.md](CONTRIBUTING.md).

[MIT licensed](LICENSE). Built with [OpenTUI](https://opentui.com/). [Sponsor Gloom](https://gloom.sh/sponsor).
