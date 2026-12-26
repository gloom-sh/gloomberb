import { getLanguage, type AppLanguage } from "../../../../i18n";
import { scopedTemplate, scopedText } from "../../../../i18n/scoped-display";
import type { BrokerOrderPreview } from "../../../../types/trading";

export function ticketText(text: string, language: AppLanguage = getLanguage()): string {
  return scopedText("broker-ticket:", text, language);
}

export function ticketAge(raw: string, language: AppLanguage = getLanguage()): string {
  if (language !== "zh-CN") return raw;
  const age = /^(?:(\d+)h )?(\d+)([ms]) old$/.exec(raw);
  if (!age) return ticketText(raw, language);
  const [, hours, amount, unit] = age;
  if (hours) return scopedTemplate("broker-ticket:", "{h}h {m}m old", { h: hours, m: amount! }, language);
  return scopedTemplate("broker-ticket:", unit === "s" ? "{s}s old" : "{m}m old", { s: amount!, m: amount! }, language);
}

export function ticketWarnings(warnings: readonly string[], preview?: BrokerOrderPreview): string[] {
  const provider = new Set(preview?.warnings ?? (preview?.warningText ? [preview.warningText] : []));
  const shown = [...new Set(warnings)];
  const delayed = "The broker quote is delayed.";
  const stale = "The broker quote is stale. Prices may have changed.";
  const simplified = getLanguage() === "zh-CN";
  if (shown.includes(delayed) && shown.includes(stale) && !(simplified && (provider.has(delayed) || provider.has(stale)))) {
    shown.splice(shown.indexOf(delayed), 1);
    shown[shown.indexOf(stale)] = "Delayed, stale broker quote. Execution prices may differ.";
  }
  return shown.map((warning) => provider.has(warning) ? warning : ticketText(warning));
}
