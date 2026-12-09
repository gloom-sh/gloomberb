# Research data conventions

[Back to README](../README.md) · [User guide](usage.md) · [Online docs](https://gloom.sh/docs)

This document summarizes the shared conventions and mathematical formulas used across Gloom's analytical panes and headless reports. Per-function guides live at [gloom.sh/docs](https://gloom.sh/docs) and inside the app via `DOCS <function>`.

## General conventions

- **Timestamps:** API responses and JSON/CSV exports use UTC ISO-8601 timestamps. Exchange trading days keep the listing venue's calendar date.
- **Currencies and units:** prices and financial figures stay in their reporting or trading currency unless explicitly converted to your base currency (`baseCurrency`, set with **Base Currency** in the command bar). Multi-currency ratios (such as dividend payout over TTM diluted EPS) are computed only when numerator and denominator share a currency.
- **Corporate actions:** historical price series use split-adjusted OHLCV; total-return studies incorporate cash dividends where available.
- **Price history:** if reported prices contradict the range, history and charts retain close and volume but withhold and flag open, high, and low. Monthly `history` can restore those prices from daily bars. Close-based returns still use the reported closes. `history` can withhold drawdown when a large break occurs near a recorded split; the move's size alone does not establish a basis break.
- **Continuous futures:** daily `history` and `RETURN` mark the first bar on a different contract. Weekly and monthly marks identify the bar containing the change, not the trading date it rolled. `history` labels drawdowns over unattributed bars as continuous, with rolls not marked. `RETURN` does not measure moves across rolls or across gaps in contract attribution. When intraday bars lack contract attribution, `RETURN` measures moves within the same trading session and restarts totals at each session boundary.
- **Missing vs zero:** missing or unreportable figures render as `-` (`null` in JSON), never fabricated as `0`. Negative or non-positive denominators (such as negative EPS for P/E or negative net income for payout ratio) yield unavailable rather than misleading signs.
- **Financial statements:** fiscal periods follow company-reported fiscal quarters/years without relabeling calendar months as fiscal quarters. Net debt treats operating and finance lease liabilities consistently with balance-sheet reporting. Bank revenue reports net interest income plus non-interest income where SEC XBRL tags omit a standard top-line revenue fact.

## Greeks, spot and time

Options analytics compute Black-Scholes / Black-76 Greeks from a consistent spot reference, dividend yield, risk-free curve rate, and calendar time to expiry `T = max(secondsToExpiry, 60) / (365 * 86400)`:

- Spot uses the latest valid underlying trade or mid price.
- Continuous dividend yield `q` is inferred from trailing 12-month cash dividends over spot (capped to avoid stale special-dividend distortion), or implied from put-call parity when liquid ATM pairs exist.
- Risk-free rate `r` interpolates from the current Treasury/OIS yield curve matching `T`.
- Delta, gamma, vega (per 1% IV move), theta (per calendar day), and rho (per 1% rate move) are computed analytically for European models and by finite difference on binomial trees for American models.

## Shared volatility calculations

- **Realized (historical) volatility (`HV`):** annualized standard deviation of daily log returns `ln(C_t / C_{t-1})` using `sqrt(252)` trading days per year (close-to-close), plus Parkinson / Garman-Klass range estimators where OHLC bars are complete.
- **IV Rank:** `(currentIV - minIV) / (maxIV - minIV) * 100` over the lookback window (typically 252 trading days).
- **IV Percentile:** percentage of historical observations strictly below `currentIV`.
- **Skew and term structure:** interpolated at standardized deltas (25-delta put vs 25-delta call) and constant-maturity tenors (30D, 60D, 90D, 180D) via linear variance interpolation (`IV^2 * T`).

## Implied volatility history

`HVG`, `HVT`, and `IVH` compare constant-maturity implied volatility (30-day ATM interpolated from the two bracketing expiries by total variance) against realized volatility over matching horizons. Gaps in historical option snapshots remain blank rather than forward-filled across extended periods.

## Options valuation models

`OVM` and `OSA` support:

- **Black-Scholes-Merton (European):** closed-form pricing with continuous dividend yield `q` and constant rate `r`.
- **Cox-Ross-Rubinstein binomial tree (American):** discrete-time recombining tree supporting early exercise and discrete ex-dividend dates.
- **Implied volatility solver:** Newton-Raphson with Brent/bisection fallback bounded to `[0.001, 5.0]` until price error `< 1e-6`, returning unavailable when the option trades below intrinsic value.

## Options scenario analysis

`OSA` evaluates single- and multi-leg positions across a grid of underlying prices, implied volatility shifts (parallel or proportional), and forward evaluation dates up to earliest leg expiration:

- Expiry P&L uses intrinsic value minus net entry cost (credit positive, debit negative).
- Pre-expiry P&L re-prices each leg with the selected valuation model, carrying remaining time to expiry per leg so calendar/diagonal spreads value back-month legs accurately.
- Breakevens are solved numerically along the price grid at the chosen evaluation date.

## Options strategy screen

Screens candidate spreads and single-leg structures across liquid expiries and strikes using live bid/ask quotes (never stale zero-bid contracts):

- Liquidity filters check open interest, volume, and bid-ask spread width.
- Annualized return metrics divide max/expected credit or gain by capital at risk and scale by `365 / DTE`.
- Probability of profit (POP) uses risk-neutral lognormal probabilities (`N(d2)` / `N(-d2)`) at the breakeven price.

## Cash-secured put

`CSP` evaluates selling out-of-the-money puts fully collateralized by cash (`strike * 100` per contract):

- **Breakeven:** `strike - bid` (or selected fill assumption: bid/mid).
- **Downside cushion:** `(spot - breakeven) / spot`.
- **Annualized yield:** `(premium / strike) * (365 / DTE)`.
- **Assignment probability:** approximate risk-neutral `N(-d2)` (shown alongside delta).

## Cash-secured put screen

Ranks `CSP` candidates across a ticker list or watchlist by annualized yield, downside cushion, delta range, DTE band, and liquidity constraints while flagging upcoming earnings dates inside the option's life.

## Collar

`COLLAR` pairs an underlying long stock position with a protective OTM put and a covered OTM call:

- **Net debit / credit:** `putAsk - callBid` (or mid) per share.
- **Max loss:** `(entryPrice - putStrike) + netDebit` (floored only by the put strike).
- **Max gain:** `(callStrike - entryPrice) - netDebit`.
- Zero-cost collars solve for the call strike whose premium offsets the chosen put's cost within the same expiry.

## VIX curve and cross-asset volatility board

`VIX` displays the cash Cboe VIX tenor curve (`^VIX9D`, `^VIX`, `^VIX3M`, `^VIX6M`, `^VIX1Y` from 9D through 1Y), contango/backwardation state from the `3M/30D` ratio and spread in volatility points, historical `3M/30D` term ratio, and a cross-asset volatility board (ICE Data Indices `^MOVE`, Hang Seng Indexes `^VHSI`, and Cboe equity/commodity/dispersion indices `^VXN`, `^RVX`, `^VVIX`, `^SKEW`, `^OVX`, `^GVZ`). For VIX futures term structure and annualized roll yield across VX contract months, use `CTM VX`.

## Reverse DCF

`RDCF` solves for the implied multi-year free-cash-flow growth rate that equates the present value of projected cash flows plus terminal value to current enterprise value:

- Starts from trailing 12-month or normalized free cash flow, discounts at user-adjustable WACC, and applies a terminal perpetuity growth rate (`g_terminal < WACC`).
- Uses bisection to find the implied Stage-1 CAGR; reports unavailable when starting FCF is non-positive or no root exists in reasonable bounds.

## P/E band

`PEB` plots historical price against constant valuation multiples (mean, +/-1 standard deviation, and +/-2 standard deviation of trailing or forward P/E over the selected lookback window), excluding periods with negative or extreme outlier earnings so bands reflect normal operating history.

## Seasonality

`SEAS` reads a listing's closes in its own currency: price only, so dividends, distributions and currency moves are left out (a fund that pays out in October reads lower that month than its total return).

- **Returns** uses month-end closes: a month's return runs from the previous month's last close to its own. The lookback counts calendar years, the current one included. Where a listing's monthly bars start later than its daily history, the earlier month-ends are its daily closes.
- **By month** gives each calendar month's average, median and share of up years over the completed months in the lookback. The running year and its running month are shown, marked `*`, and left out of By month until the month ends.
- **Overlay** draws each year's return since the prior year-end at each month-end. Its average is the mean of the completed years only, named beside it (`Average 2017-2025`), so it can differ from By month, which counts the running year's finished months.
- **Weekdays** uses every daily close served, the last five years, whatever the lookback: each session's return from the session before, filed under its weekday. A session still trading is left out. Turn of month is a month's last session and the next month's first three. A session counts there only once its place in its month is known, so the sessions before the first whole month and the latest session are left out, and Turn of month and Other days hold fewer sessions than the weekdays.
- **As of**: a report is dated by the session close the running month runs to (`month to date, through Fri 4 Dec 2026`), or by the last month's close once it has ended. `gloom fn SEAS <ticker> --explain` prints these terms under the report.

## Earnings ripple

`ERIP` measures historical post-earnings price reactions around past earnings announcement dates:

- Aligns each announcement to the first trading session that reflects the release (same day for BMO, next session for AMC).
- Reports 1-day, 5-day, and 20-day abnormal and raw returns, implied vs realized move where options history exists, and beat/miss direction.

## Macro-day reaction

Measures asset returns around scheduled macro release dates (CPI, FOMC, NFP, PCE, GDP) using the same event-window methodology as earnings ripple, reporting average, median, dispersion, and directional hit rates across historical releases.

## FX matrix

`FXC` builds a cross-rate matrix across major and regional currencies using live/latest spot mid rates, cross-checking triangular consistency (`A/B = (A/USD) * (USD/B)` where direct crosses are unavailable) and showing 1D percentage change per pair.

## Short squeeze watch (SIW)

`SIW` combines exchange-reported bi-monthly short interest, float shares, average daily volume (days to cover = `shortInterest / ADV`), daily off-exchange short volume (`SIV`), fails-to-deliver (`FTD`), and borrow/options activity where available to rank crowding and squeeze risk across a watchlist or ticker set.
