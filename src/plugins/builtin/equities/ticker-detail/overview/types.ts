/**
 * The research function a figure opens: the Ticker Research tab that shows
 * it when this pane has one, otherwise the function's own pane.
 */
export interface OverviewFunctionLink {
  /** Named in the pane menu ("Open Holders"). */
  name: string;
  tabId?: string;
  templateId: string;
  benchmark?: string;
}

export interface StatField {
  label: string;
  value: string;
  valueColor?: string;
  /**
   * Muted context after the value (days to cover, days to go), shown whole or
   * not at all; a list offers shorter forms for narrow columns.
   */
  detail?: string | readonly string[];
  /** Descriptive context (a SIC title) that may be cut to fit instead. */
  clipDetail?: boolean;
  /** A qualification the grid should keep when choosing its column count. */
  keepDetail?: boolean;
  conversion?: { nativeValue: number; nativeCurrency: string; value: number; currency: string; fxRate: number; fxTime: string | null };
  link?: OverviewFunctionLink;
  /** A listing whose DES the figure opens (`1211:HKEX`), in place of a research function. */
  opens?: string;
  /** An address the value opens in the browser. */
  url?: string;
}

export interface PositionTableRow {
  account: string;
  qty: string;
  quantityUnit?: "face";
  avg: string;
  mark: string;
  /** Avg and Mark fitted to the narrow table's nine cells (NGN1250.0), where the whole ones (NGN1,250.00) leave no room. */
  compact: { avg: string; mark: string };
  cost: string;
  value: string;
  pnl: string;
  ret: string;
  pnlValue: number | null;
  pnlBasis: "quote-and-cost" | "broker-snapshot" | "mixed" | "unavailable";
}
