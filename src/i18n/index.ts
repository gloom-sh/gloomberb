import { es } from "./es";
import { ja } from "./ja";
import { ko } from "./ko";
import { zhCN } from "./zh-cn";
import { zhTW } from "./zh-tw";
import { createListenerSet } from "../utils/listeners";
import type { AppLanguage, LanguagePreference } from "./languages";

export type { AppLanguage, LanguagePreference } from "./languages";
export {
  LANGUAGE_DISPLAY_NAMES,
  resolveLanguageCommandPreference,
} from "./languages";

const DICTIONARIES: Record<Exclude<AppLanguage, "en">, Record<string, string>> = {
  es,
  "zh-CN": zhCN,
  "zh-TW": zhTW,
  ja,
  ko,
};

function normalizeLanguageTag(tag: string): AppLanguage | null {
  const normalized = tag
    .trim()
    .toLowerCase()
    .split(/[.@]/, 1)[0]
    ?.replaceAll("_", "-");
  if (!normalized) return null;
  const [language, ...variants] = normalized.split("-");
  if (language === "en") return "en";
  if (language === "es") return "es";
  if (language === "ja") return "ja";
  if (language === "ko") return "ko";
  if (language === "zh") {
    if (variants.length === 0) return "zh-CN";
    if (variants.includes("hant") || variants.includes("cht")) return "zh-TW";
    if (variants.includes("hans") || variants.includes("chs")) return "zh-CN";
    if (variants.some((variant) => variant === "tw" || variant === "hk" || variant === "mo")) return "zh-TW";
    if (variants.some((variant) => variant === "cn" || variant === "sg" || variant === "my")) return "zh-CN";
  }
  return null;
}

function getEnvironmentLanguageOverride(): AppLanguage | null {
  try {
    return typeof process !== "undefined" && process.env?.GLOOMBERB_LANG
      ? normalizeLanguageTag(process.env.GLOOMBERB_LANG)
      : null;
  } catch { /* Intentional ignore: Environment locale access is optional; language detection falls back to the browser or English. */ return null; }
}

function detectLanguage(): AppLanguage {
  try {
    if (typeof process !== "undefined" && process.env) {
      const env = process.env;
      const override = getEnvironmentLanguageOverride();
      if (override) return override;
      // Keep the test suite deterministic regardless of the host locale.
      if (env.NODE_ENV === "test") return "en";
      const locale = env.LC_ALL || env.LC_MESSAGES || env.LANG || "";
      const fromLocale = normalizeLanguageTag(locale);
      if (fromLocale) return fromLocale;
    }
  } catch { /* Intentional ignore: Environment locale access is optional; language detection falls back to the browser or English. */ }
  try {
    if (typeof navigator !== "undefined" && navigator.language) {
      const fromNavigator = normalizeLanguageTag(navigator.language);
      if (fromNavigator) return fromNavigator;
    }
  } catch { /* Intentional ignore: Browser locale access is optional; language detection falls back to English. */ }
  return "en";
}

let currentLanguage: AppLanguage = detectLanguage();
const languageListeners = createListenerSet();

let translationRevision = 0;

function notifyLanguageListeners(): void {
  translationRevision += 1;
  languageListeners.notify();
}

export function getTranslationRevision(): number {
  return translationRevision;
}

function updateLanguage(language: AppLanguage): void {
  if (currentLanguage === language) return;
  currentLanguage = language;
  notifyLanguageListeners();
}

export function getLanguage(): AppLanguage {
  return currentLanguage;
}

export function setLanguage(language: AppLanguage): void {
  updateLanguage(language);
}

export const subscribeLanguage = languageListeners.subscribe;

/** Applies the persisted `language` config field once the app config is available. */
export function applyLanguageFromConfig(config: { language?: string } | null | undefined): void {
  const override = getEnvironmentLanguageOverride();
  if (override) {
    updateLanguage(override);
    return;
  }
  const configured = config?.language;
  if (!configured || configured === "auto") {
    updateLanguage(detectLanguage());
    return;
  }
  const normalized = normalizeLanguageTag(configured);
  if (normalized) updateLanguage(normalized);
}

/** Applies an explicit user language choice at runtime (from the LANG command). */
export function applyLanguagePreference(preference: LanguagePreference): void {
  updateLanguage(
    getEnvironmentLanguageOverride()
      ?? (preference === "auto" ? detectLanguage() : preference),
  );
}

type TranslatedLanguage = keyof typeof DICTIONARIES;
const pluginTranslations = new Map<string, Map<TranslatedLanguage, Map<string, string>[]>>();
let disabledTranslationPlugins = new Set<string>();

export function setDisabledTranslationPlugins(pluginIds: readonly string[]): void {
  const next = new Set(pluginIds);
  const language = currentLanguage;
  const changed = language !== "en" && [...pluginTranslations].some(([pluginId, languages]) =>
    languages.has(language) && next.has(pluginId) !== disabledTranslationPlugins.has(pluginId));
  disabledTranslationPlugins = next;
  if (changed) notifyLanguageListeners();
}

/** Registers a plugin's own keys for one language. */
export function registerTranslations(
  pluginId: string,
  language: TranslatedLanguage,
  entries: Readonly<Record<string, string>>,
): () => void {
  if (!Object.hasOwn(DICTIONARIES, language)) {
    throw new Error(`Cannot register translations for unsupported language "${language}".`);
  }
  const table = new Map(Object.entries(entries));
  const languages = pluginTranslations.get(pluginId) ?? new Map<TranslatedLanguage, Map<string, string>[]>();
  const tables = languages.get(language) ?? [];
  tables.push(table);
  languages.set(language, tables);
  pluginTranslations.set(pluginId, languages);
  if (currentLanguage === language && !disabledTranslationPlugins.has(pluginId)) notifyLanguageListeners();
  return () => {
    const index = tables.indexOf(table);
    if (index < 0) return;
    tables.splice(index, 1);
    if (!tables.length) languages.delete(language);
    if (!languages.size) pluginTranslations.delete(pluginId);
    if (currentLanguage === language && !disabledTranslationPlugins.has(pluginId)) notifyLanguageListeners();
  };
}

/** Looks up only the specified plugin's key, falling back to the supplied text. */
export function tPlugin(pluginId: string, key: string, fallback: string): string {
  if (currentLanguage === "en" || disabledTranslationPlugins.has(pluginId)) return fallback;
  const tables = pluginTranslations.get(pluginId)?.get(currentLanguage);
  if (tables) {
    for (let index = tables.length - 1; index >= 0; index -= 1) {
      const value = tables[index]!.get(key);
      if (value !== undefined) return value;
    }
  }
  return fallback;
}

function lookup(language: TranslatedLanguage, key: string): string | undefined {
  const dictionary = DICTIONARIES[language];
  return Object.hasOwn(dictionary, key) ? dictionary[key] : undefined;
}

/** Translates a user-visible string. */
export function t(text: string): string {
  if (currentLanguage === "en") return text;
  return lookup(currentLanguage, text) ?? text;
}

/**
 * A user-visible string in every language the app ships, English first, each once: what a name typed
 * for it may be, whatever the app's language (`--tab Resumen` from a shell, beside the pane that shows `t(name)`).
 */
export function everyTranslation(text: string): string[] {
  const languages = Object.keys(DICTIONARIES) as TranslatedLanguage[];
  return [...new Set([text, ...languages.map((language) => lookup(language, text) ?? text)])];
}

/** Context-scoped translation for English homonyms (gettext msgctxt style). */
export function tc(context: string, text: string): string {
  if (currentLanguage === "en") return text;
  return lookup(currentLanguage, `${context}${text}`) ?? lookup(currentLanguage, text) ?? text;
}

/** Context-scoped lookup for a caller that already holds an explicit language. */
export function tcInLanguage(language: AppLanguage, context: string, text: string): string {
  if (language === "en") return text;
  return lookup(language, `${context}${text}`) ?? lookup(language, text) ?? text;
}

/**
 * Context-scoped lookup that never falls back to an unscoped word. Domains
 * whose labels share English spellings with unrelated controls use this so a
 * missing context key stays English instead of inheriting the wrong Chinese.
 */
export function tcStrict(context: string, text: string): string {
  if (currentLanguage === "en") return text;
  return lookup(currentLanguage, `${context}${text}`) ?? text;
}

/** Strict context lookup for a caller that already holds an explicit language. */
export function tcStrictInLanguage(language: AppLanguage, context: string, text: string): string {
  if (language === "en") return text;
  return lookup(language, `${context}${text}`) ?? text;
}

/**
 * Translates a template with `{placeholder}` params, e.g.
 * `tf("Published {date}", { date })`. The template (with placeholders intact)
 * is the dictionary key; params are substituted after lookup.
 */
export function tf(template: string, params: Record<string, string | number>): string {
  return formatTemplate(t(template), params);
}

/** Substitute parameters without translating the template, e.g. for report and export text. */
export function formatTemplate(template: string, params: Record<string, string | number>): string {
  return template.replace(/\{(\w+)\}/g, (match, key: string) => (
    key in params ? String(params[key]) : match
  ));
}
