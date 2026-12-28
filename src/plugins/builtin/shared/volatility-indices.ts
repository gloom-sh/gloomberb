/**
 * The volatility indices the VIX function reads: the curve's tenors, then the board's other rows. `measures` says what
 * an index covers where its own name is only its code.
 */
export const VOLATILITY_CURVE_INDICES = [
  { id: "vix9d", symbol: "^VIX9D", label: "VIX 9D", measures: "S&P 500 9 days", tenor: "9D", days: 9 },
  { id: "vix", symbol: "^VIX", label: "VIX", measures: "S&P 500 30 days", tenor: "30D", days: 30 },
  { id: "vix3m", symbol: "^VIX3M", label: "VIX 3M", measures: "S&P 500 3 months", tenor: "3M", days: 93 },
  { id: "vix6m", symbol: "^VIX6M", label: "VIX 6M", measures: "S&P 500 6 months", tenor: "6M", days: 184 },
  { id: "vix1y", symbol: "^VIX1Y", label: "VIX 1Y", measures: "S&P 500 1 year", tenor: "1Y", days: 366 },
] as const;
const VOLATILITY_BOARD_INDICES = [
  { id: "vvix", symbol: "^VVIX", label: "VVIX", measures: "The VIX itself" },
  { id: "skew", symbol: "^SKEW", label: "SKEW", measures: "S&P 500 tail risk" },
  { id: "move", symbol: "^MOVE", label: "MOVE", measures: "Treasuries" },
  { id: "vxn", symbol: "^VXN", label: "Nasdaq 100" },
  { id: "rvx", symbol: "^RVX", label: "Russell 2000" },
  { id: "ovx", symbol: "^OVX", label: "Oil" },
  { id: "gvz", symbol: "^GVZ", label: "Gold" },
  { id: "vxeem", symbol: "^VXEEM", label: "Emerging markets" },
  { id: "vxewz", symbol: "^VXEWZ", label: "Brazil" },
  // HSI Volatility Index (VHSI), published by Hang Seng Indexes and listed as ^HSIL; dated by Hong Kong's session.
  { id: "vhsi", symbol: "^HSIL", label: "Hang Seng" },
  { id: "vxapl", symbol: "^VXAPL", label: "Apple" },
  { id: "vxazn", symbol: "^VXAZN", label: "Amazon" },
  { id: "vxgog", symbol: "^VXGOG", label: "Alphabet" },
  { id: "vxgs", symbol: "^VXGS", label: "Goldman Sachs" },
  { id: "vxibm", symbol: "^VXIBM", label: "IBM" },
  // CBOE S&P 500 implied correlation: daily closes use CBOE history from the market backend.
  { id: "cor1m", symbol: "^COR1M", label: "S&P 500 corr 1M" },
  { id: "cor3m", symbol: "^COR3M", label: "S&P 500 corr 3M" },
] as const;
export const VOLATILITY_INDICES = [...VOLATILITY_CURVE_INDICES, ...VOLATILITY_BOARD_INDICES] as const;
