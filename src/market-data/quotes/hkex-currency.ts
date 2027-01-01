/** Only the RMB range establishes a single currency from the code alone. */
export function isHkexRmbCounter(code: string): boolean {
  return /^8\d{4}$/.test(code);
}

/** HKEX code ranges, once the venue is known. A non-RMB line need not trade in HKD. */
export function hkexCurrencyConflict(code: string, currency?: string): boolean {
  if (!currency?.trim() || !/^\d{1,5}$/.test(code)) return false;
  const number = Number(code);
  const rmb = /^(CNY|CNH|RMB)$/i.test(currency.trim());
  if (isHkexRmbCounter(code)) return !rmb;
  return rmb && ((number >= 1 && number <= 9999) || (number >= 40000 && number <= 69999));
}
