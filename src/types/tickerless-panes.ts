/**
 * Ticker panes that also have a view without a ticker, which an unbound instance shows: INS alone
 * ranks the market's insider buying. Any other unbound ticker pane is waiting for a ticker.
 */
export const TICKERLESS_VIEW_PANE_IDS: ReadonlySet<string> = new Set(["insider"]);
