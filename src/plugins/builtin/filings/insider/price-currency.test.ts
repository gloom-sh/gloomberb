import { expect, test } from "bun:test";
import { readFiledPrice } from "./price-currency";

/**
 * A Form 4 has no field for a price's currency; its footnotes say it. Each row
 * is a footnote, the price filed beside it, and the currency that price is in:
 * "?" where the note does not settle it, so that the line gets no dollar value.
 */
const ROWS: Record<string, Array<[note: string, price: number, currency: string]>> = {
  "a currency named for the price stands, whatever rate or other amount follows": [
    ["Price in Hong Kong dollars.", 33.4, "HKD"],
    ["The price is denominated in Japanese yen. The exchange rate applied on the transaction date was US$1.00 = JPY 150.", 2330, "JPY"],
    ["Price in Canadian dollars. The exchange rate applied on the transaction date was US$1.00 = C$1.37.", 12.5, "CAD"],
    ["The price is denominated in Hong Kong dollars. The exchange rate applied was US$1.00 = HK$7.80.", 43.7, "HKD"],
    ["Sold in New Israeli Shekels (ILS). The exchange rate in effect on the transaction date was 3.327 ILS to $1.000.", 142.39, "ILS"],
    ["Purchased in a private placement in Canadian dollars. Each unit is one share and one warrant exercisable at C$0.75.", 0.55, "CAD"],
    ["Sold in euros. The holder's average cost was EUR 9.80.", 10.5, "EUR"],
    ["Bought in pounds sterling. The award value was converted to U.S. dollars.", 9.63, "GBP"],
    ["Price in New Zealand dollars. Prices on earlier Form 4 filings were reported in U.S. dollars.", 7.07, "NZD"],
  ],
  "so does the currency of the price itself, or of the trades it averages": [
    ["The price is NT$2,330 per share.", 2330, "TWD"],
    ["Sold on the TSX at C$13.80 per share. The exchange rate was C$1.38 = US$1.", 13.8, "CAD"],
    ["Weighted average price in Canadian dollars of 1,000 shares sold at C$13.00 and 2,000 shares sold at C$12.00.", 12.33, "CAD"],
  ],
  "it is in dollars when the note gives it in them": [["Sold in Australian dollars, for US$41.93 per share.", 41.93, "USD"]],
  "or says that it was converted to them": [
    ["Sold in euros and converted to U.S. dollars at the day's rate.", 9.1, "USD"],
    ["The reported price has been converted from Canadian dollars using the exchange rate applied by the Bank of Canada, US$1.00 = C$1.37.", 9.12, "USD"],
  ],
  "or when the trade's own price converts to it": [
    ["Sold at C$13.70 per share, converted using the exchange rate of US$1.00 = C$1.37.", 10, "USD"],
    ["Sold at prices denominated in Hong Kong dollars ranging from HK$43.68 to HK$44.44, inclusive.", 5.63, "USD"],
    ["Sold at prices denominated in Hong Kong dollars ranging from 110.70 to 112.40, inclusive.", 14.24, "USD"],
  ],
  "a note that points both ways, or to neither, settles nothing": [
    ["Based on the exchange rate of US$1.00 = 1.37 Canadian dollars, the price is equivalent to US$9.12.", 12.5, "?"],
    ["The price is in yen. It was converted from euros to U.S. dollars.", 9.1, "?"],
    ["The price was paid in Swiss francs. Exchange rate used: CHF 0.80 per US$1.00.", 95, "?"],
    ["One share at $0.10 CDN per share with one warrant good for two years at $0.10 USD.", 0.1, "?"],
    // Total proceeds in the price column: neither the euro price nor its dollars.
    ["Sold at EUR 26.31 per share. Sale proceeds denominated in USD (conversion rate 1 EUR=$1.0707).", 56_340, "?"],
  ],
  "the ways to write a currency": [
    ["The price is denominated in HK dollars.", 43.68, "HKD"],
    ["The price is in NT dollars.", 2330, "TWD"],
    ["The price is in Taiwanese dollars.", 2330, "TWD"],
    ["The price is in NZ dollars.", 4.2, "NZD"],
    ["Sold in CAD Dollars.", 18, "CAD"],
    ["Purchased at Cdn$0.28 per unit.", 0.28, "CAD"],
    ["Sold on the TSX at CA$45.10.", 45.1, "CAD"],
    ["Sold at \u20a968,000 per share.", 68_000, "KRW"],
    ["Sold at \u20aa142.39 per share.", 142.39, "ILS"],
    ["Sold at \u20b9310 per share.", 310, "INR"],
    ["Sold in Tokyo at \u00a52,350.", 2350, "JPY"],
    ["Sold in yuan at \u00a588.20 per share.", 88.2, "CNY"],
    ["Sold at \u00a52,350 per share.", 2350, "?"],
  ],
  "a country's dollars that are not listed, and hundredths of a currency, have no value": [
    ["The price is in Jamaican dollars.", 40, "?"],
    ["Sold at 40.00 Barbados dollars.", 40, "?"],
    ["The price is in British pence.", 245, "?"],
    ["Sold at GBp 245.", 245, "?"],
    ["Sold at 245 GBX.", 245, "?"],
    // Pence as a par value are not the price's.
    ["Purchase of ordinary shares of 10 pence each in British Pounds Sterling (GBP) at GBP 2.8117 per share.", 2.8117, "GBP"],
  ],
  "digits that are no amount say nothing of the price": [
    ["Sold on the Toronto Stock Exchange in Canadian dollars pursuant to a Rule 10b5-1 plan.", 5.4, "CAD"],
    ["The shares were sold in Hong Kong dollars on June 29 and 30, 2026.", 3.8, "HKD"],
    ["Sold at prices in Canadian dollars, in lots ranging from 100 to 120 shares.", 80, "CAD"],
  ],
  "a note that names no other currency leaves the price in dollars": [
    ["A weighted average price, from $411.90 to $413.02.", 412.5, "USD"],
    ["Paid in whole dollars.", 12, "USD"],
    ["The price is in American dollars.", 12, "USD"],
    ["Denominated in the Company's common stock.", 12, "USD"],
    ["Conversion of Series A $25.00 preferred stock.", 25, "USD"],
    ["Price of a common share, par value CHF 1.50 per share, sold on a Swiss exchange.", 2, "USD"],
    // COP is ConocoPhillips' ticker, SVC the first word of a name.
    ["Executed in multiple trades at prices ranging from $10.00 to $10.50 for COP.", 10.2, "USD"],
    ["Phantom units that settle in COP common stock under the COP 2014 Omnibus Stock Plan.", 100, "USD"],
    ["Delivered on the terms set forth in the SVC Award.", 100, "USD"],
    ["Sold at COP 45,000 per share.", 45_000, "COP"],
  ],
};

for (const [rule, rows] of Object.entries(ROWS))
  test(rule, () => {
    for (const [note, price, currency] of rows) expect([note, readFiledPrice(note, price).currency ?? "?"]).toEqual([note, currency]);
  });

test("the reader says what made a price dollars", () => {
  const evidence = (note: string, price: number) => readFiledPrice(note, price).evidence;
  expect(evidence("Sold in Australian dollars, for US$41.93 per share.", 41.93)).toBe("usd-amount");
  expect(evidence("Sold in euros and converted to U.S. dollars at the day's rate.", 9.1)).toBe("said-converted");
  expect(evidence("Sold on the TSX at C$13.80 per share. The exchange rate was C$1.38 = US$1.", 10)).toBe("price-converted");
  expect(evidence("Sold at $10.00 per share.", 10)).toBeNull();
});
