# Open source and Gloom Cloud

[Back to README](../README.md)

| Open source, [MIT](../LICENSE) | Hosted, not open source |
|---|---|
| Terminal app | Market data, news and filings |
| Desktop app | Ask Gloom |
| Browser app | Accounts, sync, chat and teams |
| Plugin API | |

You can switch Gloom Cloud off and use your own data: see [running without Gloom Cloud](market-data-plugins.md#running-without-gloom-cloud).

## Plans

| | Quotes | News | Research datasets |
|---|---|---|---|
| Free | 15 minutes delayed | 12 hours delayed | Some |
| Plus | Live US and Hong Kong stocks and ETFs, US options and indices | Live | Some |
| Pro | The same, plus CME futures and currencies | Live | All |

Free access has rate limits. Paid plans fund the project. See [pricing](https://gloom.sh/pricing).

## What it does not have

There is no fixed-income reference database and no direct exchange feeds.

## How it is built

One Bun and React codebase runs all three apps: the terminal on [OpenTUI](https://opentui.com/), the desktop on [Electrobun](https://electrobun.dev/), and the browser client. [Contributing](../CONTRIBUTING.md) has the map.
