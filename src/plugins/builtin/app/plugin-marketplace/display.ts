import { formatTemplate, getLanguage, tcInLanguage, type AppLanguage } from "../../../../i18n";
import { localizeScopedColumns, scopedHint, scopedTemplate, scopedText } from "../../../../i18n/scoped-display";
import { sentenceReader } from "../../../../i18n/sentences";
import type { DataTableColumn } from "../../../../components";
import { SECTION_LABELS, type MarketplaceSection, type MarketplaceStatus, type MarketplaceStatusKind } from "../../../marketplace/model";
import type { StarterPack } from "../../../marketplace/packs";

const SCOPE = "plugins:";

/** The marketplace's own words, in Simplified Chinese; every other language keeps the English passed in. */
export function pluginsText(text: string, language: AppLanguage = getLanguage()): string {
  return scopedText(SCOPE, text, language);
}

export function pluginsTemplate(
  template: string,
  params: Record<string, string | number>,
  language: AppLanguage = getLanguage(),
): string {
  return scopedTemplate(SCOPE, template, params, language);
}

/** The starter packs' words, which every language has. */
export function packText(text: string, language: AppLanguage = getLanguage()): string {
  return tcInLanguage(language, SCOPE, text);
}

export function packTemplate(
  template: string,
  params: Record<string, string | number>,
  language: AppLanguage = getLanguage(),
): string {
  return formatTemplate(packText(template, language), params);
}

export function pluginsHint(
  action: string,
  englishSuffix: string,
  language: AppLanguage = getLanguage(),
): string {
  return scopedHint(SCOPE, action, englishSuffix, language);
}

export function localizePluginColumns<C extends DataTableColumn>(
  columns: readonly C[],
  language: AppLanguage = getLanguage(),
): C[] {
  return localizeScopedColumns(SCOPE, columns, language);
}

export function displayPluginSection(section: MarketplaceSection, language: AppLanguage = getLanguage()): string {
  return pluginsText(SECTION_LABELS[section], language);
}

/** Sentences the marketplace's model writes for the command line and the desktop alike. */
const readSentence = sentenceReader([
  "needs {version}",
  "errors ({count})",
  "{name} runs with your full permissions. It is not sandboxed.",
  "Source: github.com/{repo} at {ref} ({commit})",
  "Source: github.com/{repo} ({commit})",
  "Source: github.com/{repo} at {ref}",
  "Source: github.com/{repo}",
  "Declares access to {hosts}.",
]);

function pluginsSentence(text: string, language: AppLanguage): string {
  const exact = pluginsText(text, language);
  if (language !== "zh-CN" || exact !== text) return exact;
  const read = readSentence(text);
  return read ? pluginsTemplate(read.template, read.params, language) : text;
}

export function displayPluginStatus(status: MarketplaceStatus, language: AppLanguage = getLanguage()): string {
  return pluginsSentence(status.text, language);
}

type PluginFailureMessage =
  | { code: "needs-gloom"; name: string; required: string }
  | { code: "install-failed" | "installed-not-loaded" | "update-failed" | "updated-not-loaded" | "remove-failed"; name: string; error: string }
  | { code: "remove-failed-after-removal" | "remove-failed-after-stop"; name: string };

export interface PluginActionFailure {
  status: string;
  /** Why, without the plugin's name, which the row has. */
  reason: string;
  text: string;
  /** STATUS's tone; a failure by default. */
  kind?: MarketplaceStatusKind;
  /** What `text` says, so it can be drawn from the dictionary. */
  message: PluginFailureMessage;
}

const FAILURE_TEMPLATES: Record<Exclude<PluginFailureMessage["code"], "needs-gloom">, string> = {
  "install-failed": "Could not install {name}: {error}",
  "installed-not-loaded": "{name} installed but did not load: {error}",
  "update-failed": "Could not update {name}: {error}",
  "updated-not-loaded": "{name} updated but did not load: {error}",
  "remove-failed": "Could not remove {name}: {error}",
  "remove-failed-after-removal": "Could not remove {name}. Removal failed. Restart and try again.",
  "remove-failed-after-stop": "Could not remove {name}. Plugin could not be stopped. Files kept. Restart before removing it.",
};

export function displayPluginFailure(
  failure: PluginActionFailure,
  language: AppLanguage = getLanguage(),
): { reason: string; text: string } {
  if (language !== "zh-CN") return { reason: failure.reason, text: failure.text };
  const { message } = failure;
  if (message.code === "needs-gloom") {
    const params = { name: message.name, version: message.required };
    return {
      reason: pluginsTemplate("Needs Gloom {version}. Update Gloom first.", params, language),
      text: pluginsTemplate("{name} needs Gloom {version}. Update Gloom first.", params, language),
    };
  }
  const removalNotice = message.code === "remove-failed-after-removal" || message.code === "remove-failed-after-stop";
  const reason = removalNotice ? pluginsText(failure.reason, language) : failure.reason;
  return { reason, text: pluginsTemplate(FAILURE_TEMPLATES[message.code], { name: message.name, error: reason }, language) };
}

export function displayPackName(pack: StarterPack, language: AppLanguage = getLanguage()): string {
  return pluginsText(pack.name, language);
}

export function displayPackTagline(pack: StarterPack, language: AppLanguage = getLanguage()): string {
  return pluginsText(pack.tagline, language);
}

/** The install dialog; names, repositories, versions, commits and hosts stay as they are. */
export function displayInstallConsent(
  consent: { title: string; body: readonly string[] },
  name: string,
  language: AppLanguage = getLanguage(),
): { title: string; body: string[] } {
  return {
    title: pluginsTemplate("Install {name}?", { name }, language),
    body: consent.body.map((line) => pluginsSentence(line, language)),
  };
}
