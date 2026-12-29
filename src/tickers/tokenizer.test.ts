import { describe, expect, test } from "bun:test";
import { collectUniqueTickerSymbols, tokenizeTickerText } from "./tokenizer";

describe("tokenizeTickerText", () => {
  test("finds normal inline ticker symbols", () => {
    expect(tokenizeTickerText("Watching $TSLA and $NVDA")).toEqual([
      { kind: "text", value: "Watching " },
      { kind: "ticker", value: "$TSLA", symbol: "TSLA" },
      { kind: "text", value: " and " },
      { kind: "ticker", value: "$NVDA", symbol: "NVDA" },
    ]);
  });

  test("does not tokenize ticker-like text inside links", () => {
    expect(tokenizeTickerText("Read https://example.com/$TSLA before buying $NVDA")).toEqual([
      { kind: "text", value: "Read " },
      { kind: "text", value: "https://example.com/$TSLA" },
      { kind: "text", value: " before buying " },
      { kind: "ticker", value: "$NVDA", symbol: "NVDA" },
    ]);
  });

  test("keeps the caret in index tags and separates sentence punctuation", () => {
    expect(tokenizeTickerText("Watching ($^GSPC), $^VIX: and $^N225.")).toEqual([
      { kind: "text", value: "Watching (" },
      { kind: "ticker", value: "$^GSPC", symbol: "^GSPC" },
      { kind: "text", value: "), " },
      { kind: "ticker", value: "$^VIX", symbol: "^VIX" },
      { kind: "text", value: ": and " },
      { kind: "ticker", value: "$^N225", symbol: "^N225" },
      { kind: "text", value: "." },
    ]);
    expect(collectUniqueTickerSymbols(["https://example.com/$^GSPC $SPX", "$^GSPC $^GSPC!"])).toEqual(["SPX", "^GSPC"]);
  });

  test("keeps share classes and venue-qualified tags", () => {
    expect(collectUniqueTickerSymbols(["$DXY, $SPY, $BRK.B, $SPX:XETR, $SAN:EPA and $7203:TSE. $123"])).toEqual([
      "DXY", "SPY", "BRK.B", "SPX:XETR", "SAN:EPA", "7203:TSE",
    ]);
  });
});

describe("collectUniqueTickerSymbols", () => {
  test("ignores ticker-like text inside links", () => {
    expect(collectUniqueTickerSymbols([
      "Read https://example.com/$TSLA",
      "Watching $NVDA",
    ])).toEqual(["NVDA"]);
  });
});
