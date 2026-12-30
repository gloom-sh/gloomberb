# Crash reports and usage counts

[Back to README](../README.md)

Gloom sends crash reports and usage counts unless you turn them off. The app contains no third-party analytics.

## Turn them off

| To stop | Do |
|---|---|
| Crash reports | **Crash Reports** in the command bar, or `gloom config set telemetry.crashReports false` |
| Usage counts | **Usage Counts** in the command bar, or `gloom config set telemetry.usage false` |
| Both, everywhere | Set `DO_NOT_TRACK=1` or `GLOOMBERB_NO_TELEMETRY=1` |
| Both, in the browser | Turn on Do Not Track or Global Privacy Control |
| Everything sent to Gloom Cloud | `gloom plugin disable gloomberb-cloud` |

The last one also stops market data, sync and sign-in. Update checks (`api.github.com`) and the plugin directory (`plugins.gloom.sh`) still work, since they are not part of Gloom Cloud.

## Never sent

No report includes your portfolios, watchlists, positions, layouts, settings, broker credentials or the tickers you research. There is one exception: when you are signed in, a finished command bar search is sent as you typed it, so it can contain a ticker.

Reports carry a random install id, kept in `install-id` in your data folder or in the browser's storage.

## Crash reports

They go to `api.gloom.sh`, which passes them to error tracking.

| Report | Contains |
|---|---|
| **Error:** a crash or a plugin that fails to load | Error type, message and stack trace with your home folder replaced by `~`, app version, system, terminal/desktop/web, and the plugin's id. Linked to your account only when you are signed in. |
| **Failed update,** at most once a day per version | A fixed reason such as `offline`, the step that failed, both versions, release channel, system and install method |
| **Freeze** of a second or more, at most once a day per version | How long, which process, the last measured step, how long the app had been running, app version, system, and rough processor load |

Freezes are also logged to `stall-log.txt` on your computer. That file is never uploaded.

In the browser, a plugin that fails to load also reports the browser's name and major version, and whether the page was in use. A page closed within ten seconds without a click or a key sends nothing.

## Usage counts

One switch, `telemetry.usage`, covers all of these.

| What | Sent | Linked to |
|---|---|---|
| **Functions opened** | Each code, such as `DES`, with how often it was opened, app version and system. Every 15 minutes and on exit. Functions from unofficial plugins are sent as `plugin`. | Install id, never your account |
| **Account form** | That the sign-up or log-in form was shown, sent or refused, or that browser sign-in was opened. Never what you type. | Install id, or a visitor id in the browser |
| **Command bar searches** (signed in only) | Finished searches: the text, the suggestions and the row you chose. Never single keystrokes. | Your account, and deleted with it |
| **Milestones** (signed in, or any visit to the browser app) | Broad steps once a session, such as "workspace opened", the research tab, setup choices, or which upgrade button was used. Never tickers or content. | Your account, or a visitor id |
| **How you arrived** (browser app, or a desktop app opened from a gloom.sh link) | The first page you opened, the site that sent you and any campaign name in the link, sent with the milestones. Kept for 30 days. | Your account, or a visitor id |
| **First-visit test** (browser app) | Asks whether this visit shows **Start here**, and which way it went. | Install id |

The visitor id is random too. The browser app makes one, and a gloom.sh link can pass it to the desktop app. The terminal app never has one.
