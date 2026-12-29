
export const MAX_TICKER_LIST_SIZE = 10;

/**
 * The most tickers a Quote Monitor shows, one cap for the pane, its settings,
 * the command bar's QQ and `fn QQ`: a shock view across oil, gold, defense
 * and an index or two runs past ten.
 */
export const QUOTE_MONITOR_MAX_TICKERS = 20;

function normalizeTickerToken(value: string): string {
  return value.trim().toUpperCase();
}

/** What separates the tickers of a typed list: blanks, a comma, or the full-width comma of a Chinese keyboard. */
export const TICKER_LIST_SEPARATOR = /[,，\s]+/;

export function parseTickerListInput(raw: string, maxTickers = MAX_TICKER_LIST_SIZE): string[] {
  const tokens = raw
    .split(TICKER_LIST_SEPARATOR)
    .map(normalizeTickerToken)
    .filter(Boolean);

  const unique: string[] = [];
  const seen = new Set<string>();

  for (const token of tokens) {
    if (seen.has(token)) continue;
    seen.add(token);
    unique.push(token);
  }

  if (unique.length === 0) {
    throw new Error("Enter at least one ticker.");
  }

  if (unique.length > maxTickers) {
    throw new Error(`You can compare up to ${maxTickers} tickers.`);
  }

  return unique;
}

export function formatTickerListInput(symbols: string[]): string {
  return symbols.join(", ");
}

/** One picker result. Keep the existing spelling and order when two keys name the same listing. */
export function appendPaneTicker(
  symbols: readonly string[], picked: string, maximum = MAX_TICKER_LIST_SIZE,
  key: (symbol: string) => string = (symbol) => symbol,
): string[] | null {
  const symbol = picked.trim().toUpperCase();
  if (!symbol || symbols.some((entry) => key(entry) === key(symbol))) return null;
  if (symbols.length >= maximum) throw new Error(`This pane accepts up to ${maximum} tickers.`);
  return [...symbols, symbol];
}
