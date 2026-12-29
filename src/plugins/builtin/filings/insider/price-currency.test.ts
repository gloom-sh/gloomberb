import { expect, test } from "bun:test";
import { FORM4_CURRENCY, readFiledPrice } from "./price-currency";

/**
 * A Form 4 has no field for a price's currency; its footnotes say it. Each row
 * is a footnote, the price filed beside it, and the currency that price is in:
 * "?" where the note does not settle it, so that the line gets no dollar value.
 */
const ROWS: Record<string, Array<[note: string, price: number, currency: string]>> = {
  "a currency named for the price stands, whatever rate or other amount the note mentions": [
    ["Price in Hong Kong dollars.", 33.4, "HKD"],
    ["The price is denominated in Japanese yen. The exchange rate applied on the transaction date was US$1.00 = JPY 150.", 2330, "JPY"],
    ["Price in Canadian dollars. The exchange rate applied on the transaction date was US$1.00 = C$1.37.", 12.5, "CAD"],
    ["The price is denominated in Hong Kong dollars. The exchange rate applied was US$1.00 = HK$7.80.", 43.7, "HKD"],
    ["Sold in New Israeli Shekels (ILS). The exchange rate in effect on the transaction date was 3.327 ILS to $1.000.", 142.39, "ILS"],
    ["Purchased in a private placement in Canadian dollars. Each unit is one share and one warrant exercisable at C$0.75.", 0.55, "CAD"],
    ["Sold in euros. The holder's average cost was EUR 9.80.", 10.5, "EUR"],
    ["Bought in pounds sterling. The award value was converted to U.S. dollars.", 9.63, "GBP"],
    ["Sold at EUR 9.63 per share. For purposes of this Form 4, a conversion rate of EUR 0.85 = US$1.00 was used for the option exercise price.", 9.63, "EUR"],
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
    ["The U.S. dollar price is based on the exchange rate of C$1.37 on the trade date.", 9.1, "USD"],
    ["The reported price has been converted from Canadian dollars using the exchange rate applied by the Bank of Canada, US$1.00 = C$1.37.", 9.12, "USD"],
  ],
  "or that it was converted at a rate, or that a rate was used for the form": [
    ["The price was converted using the Bank of Canada exchange rate for March 3, 2020 of C$1.3363 = US$1.00.", 1.721, "USD"],
    [
      "The price reported in column 4 is a weighted average price. The price was converted using the Bank of Canada exchange rate for September 18, 2023 of C$1.3491 = US$1.00.",
      0.38,
      "USD",
    ],
    [
      "The reporting person acquired 13 Ordinary Shares as a participant in a UK Share Incentive Plan at a purchase price of GBP11.91276, which was converted to USD for purposes of this report by multiplying the original price in GBP by the closing foreign exchange rate as of the transaction date (March 27, 2026).",
      15.807,
      "USD",
    ],
    [
      "For purposes of this Form 4, a conversion rate of USD $0.00622 for each JPY 1.00, being the Wall Street Journal rate on December 1, 2026, was used.",
      26.92,
      "USD",
    ],
    ["For purposes of this Form 4, a conversion rate of $0.00630 for each JPY 1.00 was used.", 22.61, "USD"],
    ["For purposes of this Form 4, a conversion rate of BRL 5.0380 for each USD 1.00 was used.", 12.55, "USD"],
    [
      "This transaction was carried out in Mexican pesos. For purposes of this Form 4, a conversion rate of MXN 17.3627 for each USD $1.00 was used.",
      10.7909,
      "USD",
    ],
    [
      "The price was paid in New Israeli Shekel. For purposes of this Form 4, a conversion rate of NIS 3.142 for each USD $1.00 was used, which was the closing foreign exchange rate on the date immediately preceding the date of the transaction.",
      887.4,
      "USD",
    ],
    [
      "The SDRs were purchased using Swedish Krona. For the purposes of this Form 4, a conversion rate of USD 1.00 for each SEK 10.5843 was used for all transactions.",
      79.4,
      "USD",
    ],
    ["Stock purchased on the Toronto Stock Exchange. The exchange rate used here is CAD $1.3971 to USD $1.00.", 16.95, "USD"],
    ["The conversion price reflects the approximate conversion rate of Rand 16.0548 per U.S Dollar as of June 14, 2022.", 0.38, "USD"],
  ],
  "or when the trade's own price converts to it": [
    [
      "The reporting person entered into a cash-settled total return swap pursuant to which it will receive any increase in, and pay any decrease in, the price of 372,478 Brazilian Depositary Receipts, from an initial price per Brazilian Depositary Receipt of BRL126.33.",
      22.7618,
      "USD",
    ],
    ["Sold at C$13.70 per share, converted using the exchange rate of US$1.00 = C$1.37.", 10, "USD"],
    ["Sold at prices denominated in Hong Kong dollars ranging from HK$43.68 to HK$44.44, inclusive.", 5.63, "USD"],
    ["Sold at prices denominated in Hong Kong dollars ranging from 110.70 to 112.40, inclusive.", 14.24, "USD"],
    // At the note's own rate, whatever dollars it gives beside it.
    [
      "These shares were sold in multiple transactions ranging from C$6.589 to C$6.660, inclusive. The weighted average price reported above was converted from the Canadian weighted average price of C$6.639 to USD$4.57, using an exchange rate of USD$1.00 = C$0.705.",
      4.69,
      "USD",
    ],
  ],
  "a note that points both ways, or to neither, settles nothing": [
    ["The price is denominated in Japanese yen. For purposes of this Form 4, a conversion rate of US$1.00 = JPY 150 was used.", 2330, "?"],
    ["Price in Canadian dollars. For purposes of this Form 4, an exchange rate of C$1.37 for each US$1.00 was used.", 12.5, "?"],
    ["Sale price reported in Canadian dollars. For purposes of this Form 4, the exchange rate used was US$1.00 = C$1.37.", 12, "?"],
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
    ["Sold at 68,000 won per share.", 68_000, "KRW"],
    ["Sold at 250 rand per share.", 250, "ZAR"],
    ["Sold at NT $2,330 per share.", 2330, "TWD"],
    ["Sold at hk$43.68 per share.", 43.68, "HKD"],
    // One note's end can run into the next one's start.
    ["Price in HKD The reporting person will provide, on request, full information on each price.", 43.68, "HKD"],
  ],
  "a code counts in any case beside its figure": [
    ["Sold at Rmb 10.50 per share.", 10.5, "CNY"],
    ["Sold at Cad $1.25 per share.", 1.25, "CAD"],
    ["Sold at Hkd 43.68 per share.", 43.68, "HKD"],
    ["Sold at 43.68 hkd per share.", 43.68, "HKD"],
    ["Sold at Gbp 8.20 per share.", 8.2, "GBP"],
  ],
  "a currency or a country's dollars that are not listed, and hundredths of a currency, have no value": [
    ["Purchased at 25,000 dong each.", 25_000, "?"],
    ["Purchased for Forty Barbados Dollars.", 40, "?"],
    ["The price is in Jamaican dollars.", 40, "?"],
    ["Sold at 40.00 Barbados dollars.", 40, "?"],
    ["The price is in British pence.", 245, "?"],
    ["Sold at GBp 245.", 245, "?"],
    ["Sold at 245 GBX.", 245, "?"],
    ["Sold at a GBX price of 245.", 245, "?"],
    // Pence as a par value are not the price's.
    ["Purchase of ordinary shares of 10 pence each in British Pounds Sterling (GBP) at GBP 2.8117 per share.", 2.8117, "GBP"],
  ],
  "a word that can only be a currency is never read as dollars, though nothing says which one it is": [
    ["Sold at Won 68,000 per share.", 68_000, "?"],
    ["Sold at Dong 25,000 per share.", 25_000, "?"],
    ["Price in cad.", 1.25, "?"],
    ["All prices are hkd.", 43.68, "?"],
    ["Sale price (won).", 68_000, "?"],
    ["Paid in cad. The price is reported in U.S. dollars.", 0.91, "USD"],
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
    // GBX is Greenbrier's as well as pence.
    ["Weighted average price for GBX shares sold at prices ranging from $55.00 to $55.40.", 55.2, "USD"],
    ["The closing GBX price that day was $55.20.", 55.2, "USD"],
    ["Purchased for Ten Dollars and other consideration.", 10, "USD"],
    ["The purchase price was $1.00 (One Dollar) per share.", 1, "USD"],
    ["The award is denominated in a dollar amount.", 10, "USD"],
    ["The award is denominated in dollar terms.", 10, "USD"],
  ],
  "a person's name or another word that a currency has too": [
    ["Represents shares sold for Mr. Yuan.", 70, "USD"],
    ["Held by Anna S. Yuan and sold under a Rule 10b5-1 plan.", 70, "USD"],
    ["Sold for Mrs. Yen and Ms. Rand.", 70, "USD"],
    ["Sold for Dr. Won.", 70, "USD"],
    ["Sold by Lee Rand, Wei Dong and the Won Family Trust.", 70, "USD"],
    ["The RHD Trust sold 2,000 shares in a single trade.", 56.65, "USD"],
    ["Shares sold by the Rand Family Trust at $12.00.", 12, "USD"],
    ["The reporting person won the shares in an auction at $5.00.", 5, "USD"],
    ["Weighted average Price Yuan 10.50 per share.", 10.5, "CNY"],
  ],
};

for (const [rule, rows] of Object.entries(ROWS))
  test(rule, () => {
    for (const [note, price, currency] of rows) expect([note, readFiledPrice(note, price).currency ?? "?"]).toEqual([note, currency]);
  });

test("no spelling of another currency reads as dollars", () => {
  const title = (text: string) => text.replace(/\b[a-z]/g, (letter) => letter.toUpperCase());
  const words =
    "NT $|TWD|yen|Japan Yen|JPY|yuan|CNY|RMB|HK $|HKD|CAD|Canadian dollars|AUD|BRL|EUR|euros|GBP|pounds|CHF|INR|KRW|won|MXN|ZAR|NIS|SGD|SEK|dong|local currency".split(
      "|",
    );
  const notes = [
    "Sold at # 2,330 per share.",
    "Sold at 2,330 # per share.",
    "The price is in #.",
    "Price in #",
    "All prices are #.",
    "Represents #.",
    "Sale price (#).",
    "Weighted average # price.",
    "Sold for # on the exchange.",
  ];
  const wrong = words
    .flatMap((word) => [word, word.toLowerCase(), word.toUpperCase(), title(word)])
    .flatMap((word) => notes.map((note) => note.replaceAll("#", word)))
    .flatMap((note) => [note, title(note)])
    .filter((note) => readFiledPrice(note, 2330).currency === FORM4_CURRENCY);
  expect(wrong).toEqual([]);
});

test("the reader says what made a price dollars", () => {
  const evidence = (note: string, price: number) => readFiledPrice(note, price).evidence;
  expect(evidence("Sold in Australian dollars, for US$41.93 per share.", 41.93)).toBe("usd-amount");
  expect(evidence("Sold in euros and converted to U.S. dollars at the day's rate.", 9.1)).toBe("said-converted");
  expect(evidence("Sold on the TSX at C$13.80 per share. The exchange rate was C$1.38 = US$1.", 10)).toBe("price-converted");
  expect(evidence("Sold at $10.00 per share.", 10)).toBeNull();
});
