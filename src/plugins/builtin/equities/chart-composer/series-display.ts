import { getLanguage, tcInLanguage, type AppLanguage } from "../../../../i18n";

const CDS_SERIES = "5Y CDS spread";

/**
 * Display-only names for registered series whose registry definition stays English for CLI, reports,
 * search and saved chart specs. Prefixes added for a ticker (`AAPL · ...`, `AAPL ...`) are preserved.
 */
export function seriesDisplayName(name: string, language: AppLanguage = getLanguage()): string {
  if (language !== "zh-CN") return name;
  const translated = tcInLanguage(language, "series:", CDS_SERIES);
  if (name === CDS_SERIES) return translated;
  if (name.endsWith(` · ${CDS_SERIES}`)) return `${name.slice(0, -CDS_SERIES.length)}${translated}`;
  if (name.endsWith(` ${CDS_SERIES}`)) return `${name.slice(0, -CDS_SERIES.length)}${translated}`;
  return name;
}
