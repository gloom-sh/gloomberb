/** HKEX code ranges, once the venue is known. A non-RMB line need not trade in HKD. */
export function hkexCurrencyConflict(code: string, currency?: string): boolean {
  if (!currency?.trim() || !/^\d{1,5}$/.test(code)) return false;
  const number = Number(code);
  const rmb = /^(CNY|CNH|RMB)$/i.test(currency.trim());
  if (number >= 80000 && number <= 89999) return !rmb;
  return rmb && ((number >= 1 && number <= 9999) || (number >= 40000 && number <= 69999));
}
