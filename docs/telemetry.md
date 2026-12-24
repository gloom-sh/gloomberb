# Crash reports and usage counts

[Back to README](../README.md) · [User guide](usage.md)

Gloom sends crash reports and anonymous usage counts unless you turn them off. There are no third-party analytics SDKs in the client. Run `Crash Reports` or `Usage Counts` from the command bar, or turn both off from the CLI:

```bash
gloom config set telemetry.crashReports false
gloom config set telemetry.usage false
```

Environment and browser opt-outs:

- `GLOOMBERB_NO_TELEMETRY=1` or `DO_NOT_TRACK=1` turns all telemetry off (crash reports, function counts, milestones, command-bar search logging, and first-run install experiments).
- The browser app also respects Do Not Track and Global Privacy Control.
- To send Gloom Cloud nothing at all, run `gloom plugin disable gloomberb-cloud`, or switch Gloom Cloud off in the Plugins pane. While it is off, `api.gloom.sh` gets no request and no socket: market data, sync, sign-in, company logos, shares, crash reports and usage counts all stop, and an open app stops at once. Update checks (`api.github.com`) and the plugin directory (`plugins.gloom.sh`) are not Gloom Cloud and still work.

## What is never sent

Neither crash reports nor usage counts include tickers you research, command arguments, portfolios, watchlists, positions, broker credentials, layouts, or settings. Signed-out users never send command-bar search text. Crash reports and function counts carry a random install id stored locally in `install-id` inside your data folder (`~/.gloomberb`, or browser local storage).

## Crash reports

### Errors
- Uncaught errors, render crashes, and plugin load failures go to `api.gloom.sh`, which forwards them to error tracking.
- Payload: error type, message, stack trace (home directory masked as `~`), app version, OS, surface (`terminal`, `desktop`, `web`), and failing plugin id if applicable. Tied to your account only when signed in.
- Bundled web plugin load reports include the browser family and major version, OS family, and any download retry key, not the full user agent. The browser does not report failed downloads from clients that identify themselves as automated; it still retries the download and reports plugin execution errors.
- A failed plugin download is reported only once someone uses the page (a key, click, touch or scroll) or it has stayed in view for 10 seconds, and the report says which (`use=input` or `use=visible`). A page closed sooner, as crawlers close the pages they render, sends nothing.

### Failed updates
- Failed binary or desktop updates send a fixed reason code (such as `offline` or `interrupted`), the failing step, installed and target versions, release channel, platform/arch, and install method (at most once a day per app version).

### Freezes
- Freezes are logged locally to `stall-log.txt` (never uploaded verbatim).
- Freezes of 1 second or more send a bucketed summary at most once per day per version: duration bucket, process name, last measured step name, uptime bucket, app version, platform/arch, and coarse CPU/Windows counter buckets where supported.

## Usage counts

All items below share the single `telemetry.usage` off switch (and `DO_NOT_TRACK=1` / `GLOOMBERB_NO_TELEMETRY=1`).

### Functions
- Counts how often each function opens and which functions are open on launch.
- Sends each function mnemonic (such as `DES` or `GP`) with counts, surface, app version, and OS every 15 minutes and on exit.
- Third-party (non-official) plugin functions are anonymized as `plugin`.
- Counts are never tied to your account.

### Account form
- The desktop and terminal apps also count, in the same report and under the same install id, that the account form was shown for sign-up (`ACCOUNT-SIGNUP`) or for log-in (`ACCOUNT-LOGIN`), that a sign-up was sent (`ACCOUNT-SUBMIT`), and that sign-in through the browser was opened (`ACCOUNT-BROWSER`).
- Each is counted at most once each time the form opens. What you type, any error, and where in the app you opened it from are never sent. The browser app does not send these counts.

### Also covered by `telemetry.usage`
- **Command bar searches (signed-in only):** finished searches (text, suggestions, chosen row; never keystrokes) are saved with your account to improve search and deleted with your account. Never sent when signed out.
- **Product milestones (signed-in, or web/desktop sessions with an attribution id):** sent at most once per session for coarse product events (workspace opened, ticker-research tab id, onboarding desk picks, sign-in/upgrade placement id; never prompt copy, tickers, or workspace contents). Third-party tab ids are anonymized as `plugin`.
- **First-run install experiments:** on first run, asks `api.gloom.sh` which onboarding variant to show by install id (never tied to an account). With `telemetry.usage` off, `DO_NOT_TRACK=1`, or `GLOOMBERB_NO_TELEMETRY=1`, defaults apply and nothing is sent.
