# Crash reports and usage counts

[Back to README](../README.md) · [User guide](usage.md)

Gloom sends crash reports and anonymous usage counts unless you turn them off. Run `Crash Reports` or `Usage Counts` from the command bar, or use the CLI:

```bash
gloom config set telemetry.crashReports false
gloom config set telemetry.usage false
```

Environment and browser opt-outs:

- `GLOOMBERB_NO_TELEMETRY=1` or `DO_NOT_TRACK=1` turns all telemetry off.
- The browser app also respects Do Not Track and Global Privacy Control.

Neither crash reports nor function usage counts include workspace data (no tickers, arguments, portfolios, watchlists, layouts, or settings). Both carry a random install id stored in `install-id` inside your data folder (`~/.gloomberb`, or browser local storage).

## Crash reports

### Errors
- Uncaught errors, render crashes, and plugin load failures go to `api.gloom.sh`, which forwards them to error tracking.
- Payload: error type, message, stack trace (home directory masked as `~`), app version, OS, surface (`terminal`, `desktop`, `web`), and failing plugin id if applicable. Tied to your account only when signed in.

### Failed updates
- Failed binary or desktop updates send a fixed reason code (such as `offline` or `interrupted`), the failing step, installed and target versions, release channel, platform/arch, and install method (at most once a day per app version).

### Freezes
- Freezes are logged locally to `stall-log.txt` (never uploaded verbatim).
- Freezes of 1 second or more send a bucketed summary at most once per day per version: duration bucket, process name, last measured step name, uptime bucket, app version, platform/arch, and coarse CPU/Windows counter buckets where supported.

## Usage counts

### Functions
- Counts how often each function opens and which functions are open on launch.
- Sends each function mnemonic (such as `DES` or `GP`) with counts, surface, app version, and OS every 15 minutes and on exit.
- Third-party (non-official) plugin functions are anonymized as `plugin`.
- Counts are never tied to your account.

### Also covered by the usage setting
- **Command bar searches (signed-in only):** finished searches (text, suggestions, chosen row; never keystrokes) are saved with your account to improve search and deleted with your account.
- **Product milestones:** workspace/tab opens, onboarding steps, and upgrade clicks (feature/tab ids, attribution, referrer, experiment assignment; never tickers or workspace contents).
- **Install experiments:** on first run, asks `api.gloom.sh` which onboarding variant to show by install id (never tied to an account). With usage counts off, defaults apply and nothing is sent.
