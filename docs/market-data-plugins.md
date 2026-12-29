# Bring your own market data

[Back to README](../README.md) · [Building plugins](../PLUGINS.md)

If you pay for a data feed, a small plugin can put it in Gloom. You write one provider, and every pane, chart and `gloom` command uses it.

```
your feed  ──►  your provider  ─┐
                                ├─►  data router  ──►  panes, charts, CLI
                 Gloom Cloud   ─┘
```

**Before you start,** check that your contract allows this use. A subscription to a charting site such as TradingView does not give you that right by itself. If you are signed in, some of what you load can sync to your account, so use a signed-out profile when that is not allowed. Keep keys and licensed data out of your code, logs and screenshots.

## One quote provider

This example works as it is, with an invented price. Make a folder `licensed-feed-demo` with two files.

`gloom.json`

```json
{ "id": "licensed-feed-demo", "name": "Licensed feed demo", "minGloom": "0.20.14" }
```

`index.ts`

```typescript
import { assetDataProvider } from "gloomberb/capabilities";
import { createProviderMiss } from "gloomberb/market-data";
import type { AssetDataProvider } from "gloomberb/types/data-provider";
import type { QuoteDataSource } from "gloomberb/types/financials";
import type { GloomPlugin } from "gloomberb/types/plugin";

const listing = { symbol: "ESZ26", exchange: "CME" };
const providerId = "licensed-feed-demo";
const supports = (symbol: string, exchange?: string) =>
  exchange === listing.exchange
  && (symbol === listing.symbol || symbol === `${listing.symbol}:${listing.exchange}`);

type FeedQuote = {
  symbol: string;
  exchange: string;
  price: number;
  previousClose: number;
  tradeTimeMs: number;
  retrievedAtMs: number;
  dataSource: QuoteDataSource;
};
type ReadQuote = (request: typeof listing) => Promise<FeedQuote | null>;

function unavailable(subject: string): never {
  const reason = `No entitled data for ${subject} from this adapter.`;
  throw createProviderMiss(reason, reason);
}

export function createProvider(readQuote: ReadQuote): AssetDataProvider {
  return {
    id: providerId,
    name: "Synthetic snapshot demo",
    priority: 50,
    canProvide: supports,
    async getQuote(symbol, exchange) {
      if (!supports(symbol, exchange)) return unavailable(`${symbol}:${exchange ?? "?"}`);
      const value = await readQuote(listing);
      if (!value) return unavailable(`${symbol}:${exchange}`);
      if (value.symbol !== listing.symbol || value.exchange !== listing.exchange) {
        throw new Error("Feed returned a different contract or venue.");
      }
      if (![value.price, value.previousClose, value.tradeTimeMs, value.retrievedAtMs].every(Number.isFinite)
        || value.previousClose <= 0 || value.tradeTimeMs <= 0 || value.retrievedAtMs <= 0) {
        throw new Error("Feed returned an invalid price, reference close or timestamp.");
      }
      return {
        symbol: listing.symbol,
        name: "Synthetic ES December 2026 snapshot",
        instrumentType: "FUTURE",
        providerId,
        exchangeName: listing.exchange,
        listingExchangeName: listing.exchange,
        currency: "USD",
        price: value.price,
        previousClose: value.previousClose,
        change: value.price - value.previousClose,
        changePercent: (value.price / value.previousClose - 1) * 100,
        lastUpdated: value.tradeTimeMs,
        lastTradePrice: value.price,
        lastTradeTime: value.tradeTimeMs,
        retrievedAt: value.retrievedAtMs,
        dataSource: value.dataSource,
        delivery: "poll",
      };
    },
    getTickerFinancials: async (symbol) => unavailable(`financials for ${symbol}`),
    getExchangeRate: async (currency) => unavailable(`FX ${currency}`),
    search: async () => [],
    getArticleSummary: async () => null,
    getPriceHistory: async (symbol) => unavailable(`history for ${symbol}`),
  };
}

const provider = createProvider(async (request) => ({
  ...request,
  price: 6251.25,
  previousClose: 6240,
  tradeTimeMs: Date.parse("2026-11-13T20:00:00Z"),
  retrievedAtMs: Date.parse("2026-11-13T20:00:02Z"),
  dataSource: "snapshot",
}));

export default {
  id: providerId,
  name: "Licensed feed demo",
  version: "1.0.0",
  capabilities: [assetDataProvider(provider)],
} satisfies GloomPlugin;
```

### Make it yours

**Replace the function passed to `createProvider` with a call to your feed.** Then follow these rules, so nobody reads a wrong price:

| Rule | Why |
|---|---|
| Match the exact contract and exchange | `ESZ26:CME` is one contract, not a continuous future |
| Return `null` when you have no data or no right to it | Gloom then tries the next source |
| Throw on a login, network or format error | The user sees what went wrong |
| Use a real previous close, in the same currency | The change in percent is computed from it |
| Keep the trade time and the fetch time apart, in milliseconds | Panes show how old a price is |
| Set `dataSource` to `live`, `delayed` or `snapshot`, as your feed says | Panes label it |

`delivery: "poll"` is right for a price you ask for. For a stream, add `subscribeQuotes`. Put the feed's address in `hosts` ([network access](../PLUGINS.md#network-access)).

## Try it

Use a throwaway profile:

```bash
export GLOOMBERB_HOME="$HOME/.cache/gloom-smoke/licensed-feed-demo"
export GLOOMBERB_NO_TELEMETRY=1
gloom plugin link ./licensed-feed-demo
gloom plugin doctor licensed-feed-demo
gloom quote ESZ26:CME
```

You should see `$6,251.25`. With `--json`, check `providerId`, `dataSource`, `lastTradeTime` and `retrievedAt`.

To call your provider directly, without the router:

```bash
gloom api invoke asset-data.licensed-feed-demo.getQuote '{"ticker":"ESZ26","exchange":"CME"}' --json
```

Try another exchange too, such as `NYMEX`: it must fail, not return a price. Restart Gloom after each edit.

### Which source wins

The lower `priority` is asked first. Yours is `50` and Gloom Cloud is `100`. When yours has nothing, the router asks the next one, and it may combine sources for a company's financials.

## Running without Gloom Cloud

```bash
gloom plugin disable gloomberb-cloud
```

Nothing goes to Gloom Cloud while it is off, crash reports and usage counts included. `gloom plugin enable gloomberb-cloud` turns it back on.

| | Without Gloom Cloud |
|---|---|
| **Works, from the public source** | Treasury auctions `AUCT` and daily statement `DTS`, primary dealers `PDLR`, Nasdaq halts `HALT`, bond trades `TRACE`, SEC comment letters `CLTR`, Fear & Greed `FNG` |
| **Works, on your computer** | Notes, the option calculator `OVME` |
| **Needs a plugin of yours or a broker** | Quotes, charts, options, news, financials, filings, economic series |

Until a plugin brings the data, a pane says that Gloom Cloud is off. Broker plugins such as IBKR use the same router.
