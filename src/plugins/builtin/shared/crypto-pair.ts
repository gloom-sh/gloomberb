/** The coin a USD crypto pair names: BTC-USD gives BTC. */
export function cryptoPairCoin(ticker: string): string | null {
  return /^([A-Z0-9]{2,10})-USD$/.exec(ticker.trim().toUpperCase())?.[1] ?? null;
}

/** `BTC=F`: the spelling of a futures contract, which no equity shares. */
export function isFuturesSymbol(ticker: string): boolean {
  return ticker.trim().toUpperCase().endsWith("=F");
}
