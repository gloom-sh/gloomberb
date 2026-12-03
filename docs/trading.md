# Trading

[Back to README](../README.md) · [User guide](usage.md)

Place and manage orders through any connected broker profile that supports trading (`BR`). Trading is disabled per broker profile until you explicitly enable it.

## Opening the ticket

- Press `b` or `s` on the Chart or Overview tab in Research (`DES`), choose **Trade** from the pane menu, or run `BUY AAPL 10` / `SELL AAPL 10 150` from the command bar (`Ctrl+P`).
- The command bar pre-fills side, quantity, and optional limit price; it never previews or submits an order automatically.
- On wide viewports, Trade docks beside the Chart tab (`F6` switches focus, `<` / `>` resizes). On narrow screens, Trade fills the pane.

## Order types and spreads

- **Single-leg orders:** Market, Limit, Stop, Stop Limit, plus broker-native **Take profit / stop loss** (brackets), **OCO**, and **Trailing stop** where the broker supports them (never emulated client-side).
- **Option spreads:** Build 2-4 leg spreads in `OSA` and press `t` to load the legs into Trade as a single net debit/credit spread order (where supported by the broker).

## Review and confirmation

1. Check the selected account and `SIM` / `LIVE` badge, plus the live broker quote and any delayed/stale warning.
2. Press **Buy** or **Sell** to request a broker preview (estimated impact, fees, and warnings).
3. Review focuses **Edit order** first so accidental double-Enter cannot submit.
4. `SIM` orders confirm via Tab + Enter (optional one-click SIM mode resets on account/profile switch and always falls back to review on warnings).
5. `LIVE` orders always require typing the symbol to confirm. Unknown submission outcomes are never retried automatically; refresh and reconcile in Open Orders (`o`).

## Chart trading

With Trade docked beside Chart:

- Press `c` (or click **Chart**) to pick a price directly from the chart.
- Drag dashed draft lines to edit limit/stop/bracket prices, or drag a working order line to open a replacement review.
- Every chart edit goes through normal ticket review and confirmation.

## Key shortcuts

| Context | Key | Action |
|---|---|---|
| Chart / Overview | `b`, `s`, `t` | Open Buy / Sell / Trade |
| Docked Research | `F6`, `<`, `>` | Switch chart/ticket focus, resize split |
| Ticket | `1`-`4` | Market, Limit, Stop, Stop Limit |
| Ticket | `5`, `6`, `7` | 25%, 50%, Max quantity |
| Ticket | `8`, `9`, `0`, `p` | Bid, Mid, Ask, Last price |
| Ticket | `a`, `d`, `t`, `x` | Account, broker, time-in-force, extended hours |
| Ticket | `c`, `r`, `o` | Pick price on chart, open review, open orders |
| Orders | `m`, `c`, `v`, `r` | Modify, cancel, toggle Open/Activity, refresh |
