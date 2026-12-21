# Browser app

[Back to README](../README.md) · [User guide](usage.md)

[term.gloom.sh](https://term.gloom.sh) opens a starter workspace with no account. It shares its layout and panes with the desktop app, and keeps your configuration, tickers, layouts and plugin state in the browser. On a phone, upright or on its side, each starter tab opens as one stack of tabs at the full width, the company's research in front; the chevron in the pane's title bar lists every pane in the stack, and the pane's own tabs (a company's Overview, Chart, Financials and the rest) sit in a row of their own under the title bar, which scrolls sideways. Tidy Windows on a wider screen tiles them again.

## Accounts and data

- Many functions open signed out, including Market Movers (`MOST`), 13F funds (`13F`), earnings (`ERN`, `EVTS`), institutional holders (`HDS`), Treasury auctions (`AUCT`), the bond tape (`TRACE`), trading halts (`HALT`), Fear & Greed (`FNG`), comment letters (`CLTR`), prediction markets (`PM`) and polls (`POLL`). Free access has rate limits, higher when signed in. The Gaps tab in Market Movers requires Pro.
- Some panes, such as filings and insider transactions, need a free, verified Gloom Cloud account; others need Pro. Chat needs a free account and is read-only until its email is verified.
- Log in or sign up with an email and a password, or with **Continue with Google** or **Continue with GitHub** over the form. Those leave for gloom.sh, sign you in there (or make the account when that email has none) and bring you back to the app, on the company and tab in the address when it names them. An account made with Google or GitHub has no password, so the buttons are its way in; in the desktop app and the terminal it uses **Sign in with the browser instead** on the same form. The buttons never join an email that already has an account with a password: you come back to the Log in form to use that password, and can connect Google or GitHub from your account page afterwards.
- Free data is delayed: equity and options quotes by 15 minutes, news by 12 hours. Plus adds real-time data and Pro adds additional datasets.

## Links

- A function link opens one function, as typing it would: `term.gloom.sh/?fn=ERN&arg=NVDA` opens NVDA's earnings. The argument is one word: a symbol, a comma list, or what the function shows (`?fn=PERP&arg=BTC` opens Bitcoin's perpetuals). A link to a function that acts on its text, such as Ask Gloom (`?fn=ASKG&arg=...`), Theses or Chat, waits for you to click Run on the notice that shows the command. `?ticker=NVDA&tab=news` opens the research pane on a tab.
- A share link opens the shared pane as the sender saw it, with a chart's drawings and zoom or a news pane's open story. Opening one needs no account, though panes served by Gloom Cloud ask the receiver to sign in. Creating one needs a verified account.
- When you’re signed in on macOS or Windows, **Open in Desktop App** in the command bar opens the focused pane’s ticker in the desktop app on the same research tab. If that pane has no ticker, the command uses the research pane’s ticker. The notice that follows offers a [download](https://gloom.sh/download) if you need the app. The command stays hidden on phones, tablets and Linux, and when no ticker is on screen.

## Plugins

Every plugin that runs on the web is compiled into the build, so Polls and Prediction Markets are there on first load. Disable any of them from the plugin directory.

The browser app does not install plugins: a plugin is code that would run with your session and the app's own modules, so there is nothing to sandbox it with. The desktop app and the terminal install them. The plugin directory still lists every plugin and says where each one runs.

## Not in the browser

Brokers and native integrations, filesystem notes, local AI, plugin installation, the updater and debug tools, application menus, native window controls and context menus, pop-out windows, custom RSS feeds and Substack, and TV.

For local development and deployment, see [Contributing](../CONTRIBUTING.md#browser-development).
