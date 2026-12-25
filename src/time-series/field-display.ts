import { getLanguage, tcStrictInLanguage, type AppLanguage } from "../i18n";
import { getTimeSeriesField, listTimeSeriesFields } from "./field-catalog";
import type { TimeSeriesFieldDefinition } from "./types";

const FIELD_BY_DISPLAY_NAME = new Map<string, TimeSeriesFieldDefinition>();
for (const field of listTimeSeriesFields()) {
  FIELD_BY_DISPLAY_NAME.set(field.label, field);
  FIELD_BY_DISPLAY_NAME.set(field.shortLabel, field);
}

/** Time-series field labels keep ids and search aliases untouched; only the drawn text changes. */
export function timeSeriesFieldDisplayLabel(
  field: Pick<TimeSeriesFieldDefinition, "id" | "label" | "shortLabel">,
  language: AppLanguage = getLanguage(),
  short = false,
): string {
  const fallback = short ? field.shortLabel : field.label;
  if (language !== "zh-CN") return fallback;
  return tcStrictInLanguage(language, "chart:field:", `${field.id}:${short ? "short" : "label"}`) || fallback;
}

export function timeSeriesFieldByDisplayName(value: string): TimeSeriesFieldDefinition | undefined {
  return FIELD_BY_DISPLAY_NAME.get(value) ?? getTimeSeriesField(value);
}

/** Translate one field label or short label in isolation; unknown source text stays as written. */
export function timeSeriesFieldTextDisplay(value: string, language: AppLanguage = getLanguage()): string {
  const field = timeSeriesFieldByDisplayName(value);
  return field ? timeSeriesFieldDisplayLabel(field, language, field.shortLabel === value) : value;
}
