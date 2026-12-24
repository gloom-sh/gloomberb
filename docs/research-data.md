# How the numbers are calculated

[Back to README](../README.md) · [User guide](usage.md) · [Function guides](https://gloom.sh/docs/functions)

The formulas and rules behind Gloom's reports. Add `--explain` to any `gloom fn` command to print what its terms mean.

**Options:** [Greeks](#greeks-spot-and-time) · [Volatility](#shared-volatility-calculations) · [IV history](#implied-volatility-history) · [Pricing models](#options-valuation-models) · [Scenarios](#options-scenario-analysis) · [Collar](#collar) · [Cash-secured put](#cash-secured-put) · [Strategy screen](#options-strategy-screen) · [LEAPS](#leaps)
**Markets:** [VIX](#vix-curve-and-cross-asset-volatility-board) · [FX](#fx-matrix) · [Macro days](#macro-day-reaction) · [Seasonality](#seasonality)
**Companies:** [P/E band](#pe-band) · [Earnings ripple](#earnings-ripple) · [Short squeeze](#short-squeeze-watch-siw)

## General conventions

| Topic | Rule |
|---|---|
| Times | JSON and CSV use UTC in ISO 8601. A trading day keeps its exchange's own date. |
| Currency | Prices stay in the listing's currency until you ask for a conversion. A ratio needs both sides in one currency. |
| Splits and dividends | Price history is adjusted for splits. Returns leave dividends out unless the report says total return. |
| Missing data | A dash in the app, `null` in JSON. Never `0`. |
| Losses | A P/E on zero or negative earnings, and a payout ratio on a loss, stay empty. |
| Fiscal periods | As the company reports them, not moved to calendar quarters. |

**Bad bars.** When a source's open, high or low contradicts its close, Gloom keeps the close and volume, withholds the rest and says so. Returns use closes only.

**Continuous futures.** Daily `history` and `RETURN` mark the first bar on a new contract. `RETURN` never measures a move across a roll.

## Greeks, spot and time

How `OMON` and `gloom options` value a chain:

| Input | What is used |
|---|---|
| Spot | The session's official close when the chain is from that session, otherwise the latest price. The pane says which. |
| VIX options | The VX future that expires with them, not the index. |
| Implied volatility | Solved from the bid/ask midpoint of the out-of-the-money side, so a call and a put share one figure per strike. |
| Strikes with no usable quote | Filled in from the nearest solved strikes and marked `~`. |
| Rate | 4%, or the venue's own (0% for Deribit). |
| Dividend yield | The current yield, or 0% when none was paid or declared in the last 15 months. |
| Time | Calendar days to 16:00 New York on the expiry date, divided by 365. |

Theta is per calendar day. Vega is per volatility point and rho per rate point (1% each).

## Shared volatility calculations

**Realized volatility** (`HVG`, `HVT`) comes from daily bars over 10, 20, 30, 60, 90, 180 or 260 sessions. Pick one of five estimators:

| Estimator | Uses |
|---|---|
| Close-to-close (default) | Sample standard deviation of log returns |
| Parkinson | High and low |
| Garman-Klass | Open, high, low, close |
| Rogers-Satchell | Open, high, low, close, allowing for a trend |
| Yang-Zhang | The above plus the overnight gap |

A year is 252 sessions for exchanges, 260 for currency pairs and 365 for markets that never close, such as crypto.

**Implied volatility surface** (`OVDV`) solves each expiry against its put-call parity forward and Treasury rates, then fits an SVI smile. When SVI fits badly it uses a smooth curve through the points instead. Between expiries it interpolates total variance (`IV² × T`).

| Figure | Definition |
|---|---|
| Risk reversal | 25-delta call IV minus 25-delta put IV. Negative means puts cost more. |
| IV rank | `(now - low) / (high - low)` |
| IV percentile | Share of past readings below today's, with ties counted as half |

## Implied volatility history

`HIVG` charts one ticker's at-the-money IV at 30 days, 90 days and one year against its realized volatility. `VCA` ranks a list from rich to cheap.

- History starts in February 2024 for US underlyings.
- Rank and percentile compare the latest close with the 52 weeks before it. They need 120 earlier sessions, or 60 for one-year IV.
- Readings come from closing trades or from a quote snapshot taken near the close. The two are never mixed in one rank.
- A reading more than five sessions old is marked stale and left out.
- A ticker nobody has asked for before is queued. Its history usually arrives within ten minutes.

## Options valuation models

`OVME` prices one option with the model you pick:

| | European | American |
|---|---|---|
| Method | Black-Scholes-Merton | Cox-Ross-Rubinstein tree |
| Early exercise | No | Yes |
| Dividends | Continuous yield | Continuous yield, plus cash dividends on dates you enter |
| Steps | None | 400 by default, up to 2,000 |
| Greeks | Formula | Repricing on the same tree |

Implied volatility is found by bisection up to 500%. A price below intrinsic value has none, and the pane says so.

Enter a dividend once, as a yield or as cash dates. Entering both counts it twice.

## Options scenario analysis

`OSA` values a position of several legs across prices, dates and volatility. Every leg uses the European model.

- **Grid:** 21 prices, 30% either side of spot by default, plus every strike and break-even. Dates run from today to the first expiry.
- **Volatility shift:** the same number of points added to every leg.
- **P&L:** the position's value minus what it cost to open.
- **Break-evens, maximum profit and maximum loss:** exact at expiry when all legs expire together. Not reported for mixed expiries.
- **Hedge budget:** `--nav` and `--budget-bps` size a hedge in whole contracts, bought at the ask and sold at the bid.

Fees, margin and early assignment are not modelled.

## Collar

`OSA --strategy collar` holds shares, buys a put and sells a call on the same expiry. By default the put is near 10% below spot and the call near 10% above.

| Per share | Definition |
|---|---|
| Net premium | Call price - put price (a credit when positive) |
| Floor | Put strike + net premium |
| Cap | Call strike + net premium |

Example: 100 GLD at 381.30, a 345 put at 12.95 and a 420 call at 25.60. The credit is 12.65, the floor 357.65 and the cap 432.65.

## Cash-secured put

`OSA --strategy csp` sells one put and sets aside the cash to buy the shares.

| Figure | Definition |
|---|---|
| Cash secured | Strike × 100 per contract |
| Yield on cash | Premium / cash secured |
| Annualised yield | Yield on cash × 365 / days to expiry |
| Break-even | Strike - premium |
| Out of the money | (Spot - strike) / spot |

Figures use the quote midpoint, with the yield at the bid beside it, since the bid is what a seller can get at once. Interest on the cash is not included.

## Cash-secured put screen

`CSP JPM GS KO` finds one put per name, up to 20 names, and ranks them by annualised yield **at the bid**.

| Option | Default |
|---|---|
| `--delta` | 0.30 |
| `--days` | 30, the nearest listed expiry |
| `--max-spread` | 10% of the midpoint. Wider is marked `wide`, not dropped. |

Each row also shows the IV rank and whether earnings fall before expiry.

## Options strategy screen

`CSP --strategy <name>`, or the pane's tabs, runs the same screen for other trades. Legs are picked by delta.

| Strategy | Short or main leg | Wing | Ranked by |
|---|---|---|---|
| `covered-call` | 0.30 | | Return a year |
| `bull-put`, `bear-call` | 0.30 | 0.15 | Return a year |
| `iron-condor` | 0.20 | 0.10 | Return a year |
| `bull-call`, `bear-put` | 0.50 | 0.30 | Reward / risk |
| `calendar` | 0.50 | | Reward / risk |
| `short-straddle`, `long-straddle` | At the money | | IV rank |
| `short-strangle`, `long-strangle` | 0.20, 0.30 | | IV rank |

- **Return a year:** maximum gain / maximum loss × 365 / days. A short straddle or strangle has no maximum loss, so its credit is measured against the cash that would secure its put.
- **Probability of profit:** the model's chance of ending between the break-evens. It is not a forecast.

## LEAPS

`gloom options --leaps` ranks long-dated contracts across tickers.

| Figure | Definition |
|---|---|
| Extrinsic | Midpoint - intrinsic value |
| Extrinsic a year | Extrinsic / spot / years to expiry |
| `cost` | Midpoint × 100 |
| `breakeven` | Strike + midpoint for a call, strike - midpoint for a put |
| `carry-net` | Extrinsic a year after 4% financing on the strike and the dividend yield |

## VIX curve and cross-asset volatility board

`VIX` shows published index closes, not futures. For the futures curve use `CTM VIX`.

- **Curve:** Cboe's 9-day, 30-day, 3-month, 6-month and 1-year indices on one date. A missing tenor stays a gap.
- **Contango or backwardation:** the 3-month index above or below the 30-day index.
- **3M/30D ratio:** both closes come from the same publisher on the same date.
- **Board** (`VOLS`): VVIX, SKEW, MOVE, and volatility indices for the Nasdaq 100, Russell 2000, oil, gold, emerging markets, Hong Kong and single stocks, plus implied correlation. A one-year percentile needs at least 200 closes.

## P/E band

`PEB` draws the weekly price against lines at fixed multiples of trailing earnings, such as 15x, 20x and 25x.

- **Lines:** three or four round multiples covering the 5th to 95th percentile of the stock's own P/E, always including the ones either side of today's.
- **Trailing EPS:** the last four reported quarters. Each figure counts from the day it was published, not from the end of the quarter.
- **Percentile:** the share of weekly P/E readings at or below today's.
- **Foreign earnings:** converted at the exchange rate on the period's end date.

## Seasonality

`SEAS` uses closes in the listing's own currency. Dividends are left out, so a fund that pays out in October looks weaker that month.

| Tab | Shows |
|---|---|
| Returns | Each month's return, close to close, with every calendar month's average, median and share of up years |
| Overlay | Each year's path since the previous year-end, and the average of completed years |
| Weekdays | Average return by weekday over five years, and around the turn of the month (the last session and the next three) |

The current month and year are marked `*` and stay out of the averages until they end.

## Earnings ripple

`RIPL` lists the customers, suppliers and partners of your holdings that report earnings in the next 30 days.

- Links come from company filings and announcements, as in `SPLC`.
- The revenue share is shown only when a filing discloses one, and the row names whose revenue it is.
- **2 hops** (Pro) adds a supplier's supplier and a customer's customer.
- A company that is not listed here may still matter: many never name their customers.

## Macro-day reaction

`MDAY` compares a ticker's close-to-close move on release days with a normal day.

| Release | Days covered |
|---|---|
| US CPI, payrolls, FOMC decisions | From January 2021 |
| ECB, Bank of Japan, Brazil's IPCA | Listed apart and not counted as US releases |

- PCE and GDP are not covered, so those days count as normal days.
- Yields move in basis points, everything else in percent.
- A release that lands on the company's own earnings reaction is kept apart from both groups.
- **Hot** and **cool** mean above and below the forecast.

## FX matrix

`FXC` covers 45 currencies and starts with the eight majors.

- **Reading it:** one unit of the row currency buys the amount in the column currency.
- **Crosses:** calculated through the dollar, so EUR/JPY is EUR/USD ÷ JPY/USD.
- **Colour:** the move since the previous close, in steps at 0.05%, 0.15%, 0.3%, 0.6% and 1%.
- **Stale:** a rate more than an hour old, counting only the hours the FX market is open.

## Short squeeze watch (SIW)

`SIW` reads each US name's latest FINRA settlement.

| Column | Definition |
|---|---|
| % Float | Shares short / float |
| Days | Days of average volume needed to cover |
| SI Chg% | Change in shares short since the previous settlement |
| 1M% | Price change over a month |

A name is **Crowded** when at least 10% of the float is short, or when it takes five or more days to cover and at least 5% of the float is short. **Crowded, px up** also has a rising price. It is a screen, not a prediction.
