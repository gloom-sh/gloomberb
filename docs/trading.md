# Trading

[Back to README](../README.md) · [User guide](usage.md)

Gloom sends orders through a broker you connect in `BR`. Trading is off for every broker until you turn it on. It needs the desktop app or the terminal.

> [!IMPORTANT]
> Every account is marked **SIM** or **LIVE**. A live order is sent only after you type its symbol. Gloom never retries an order whose result is unknown: check **Open orders** first.

## Place an order

1. Open the ticket: press `t` on a ticker's **Chart** tab, on a contract in `OMON` or on a spread in `OSA`. Or type `BUY AAPL 10`, or `SELL AAPL 10 350` with a limit price.
2. Check the account, the price and the order type.
3. Press `r` to review. The broker's preview shows the cost, fees and warnings.
4. Confirm. Nothing is sent before this step.

## Order types

| Type | Notes |
|---|---|
| Market, limit, stop, stop limit | |
| Take profit and stop loss, OCO, trailing stop | Only where the broker runs them itself. Gloom does not imitate them. |
| Option spreads, two to four legs | Build them in `OSA`, where the broker supports them |

## Trade from the chart

With the ticket beside the chart, press `c` on a price field and click the chart to set it. Drag a dashed line to move a draft price, or a working order's line to change the order. Every change goes through review.

## Keys

| Where | Key | Does |
|---|---|---|
| Chart and ticket | `F6` | Move between them |
| | `<` `>` | Resize |
| Ticket | `b` `s` | Buy, sell |
| | `1` to `4` | Market, limit, stop, stop limit |
| | `5` `6` `7` | 25%, 50%, maximum |
| | `8` `9` `0` `p` | Bid, middle, ask, last price |
| | `a` `d` | Account, broker |
| | `t` `x` | Time in force, extended hours |
| | `r` `o` | Review, open orders |
| Orders (`ORD`) | `m` `c` | Change, cancel |
| | `v` | Switch between open orders and activity |
