import { getLanguage, type AppLanguage } from "../../../../i18n";
import {
  localizeScopedColumns,
  scopedExistingTemplate,
  scopedExistingText,
  scopedHint,
  scopedTemplate,
  scopedText,
} from "../../../../i18n/scoped-display";
import type { DataTableColumn } from "../../../../components";
import { SECTION_LABELS, type MarketplaceSection, type MarketplaceStatus, type MarketplaceStatusKind } from "../../../marketplace/model";
import type { StarterPack } from "../../../marketplace/packs";

const PLUGINS_CONTEXT = "plugins:";

export function pluginsText(text: string, language: AppLanguage = getLanguage()): string {
  return scopedText(PLUGINS_CONTEXT, text, language);
}

/** Preserve copy that already used global `t()` outside zh-CN. */
export function pluginsExistingText(text: string, language: AppLanguage = getLanguage()): string {
  return scopedExistingText(PLUGINS_CONTEXT, text, language);
}

export function pluginsTemplate(
  template: string,
  params: Record<string, string | number>,
  language: AppLanguage = getLanguage(),
): string {
  return scopedTemplate(PLUGINS_CONTEXT, template, params, language);
}

export function pluginsExistingTemplate(
  template: string,
  params: Record<string, string | number>,
  language: AppLanguage = getLanguage(),
): string {
  return scopedExistingTemplate(PLUGINS_CONTEXT, template, params, language);
}

export function pluginsHint(
  action: string,
  englishSuffix: string,
  language: AppLanguage = getLanguage(),
): string {
  return scopedHint(PLUGINS_CONTEXT, action, englishSuffix, language);
}

export function localizePluginColumns<C extends DataTableColumn>(
  columns: readonly C[],
  language: AppLanguage = getLanguage(),
): C[] {
  return localizeScopedColumns(PLUGINS_CONTEXT, columns, language);
}

export function displayPluginSection(section: MarketplaceSection, language: AppLanguage = getLanguage()): string {
  return pluginsText(SECTION_LABELS[section], language);
}

export function displayPluginStatus(status: MarketplaceStatus, language: AppLanguage = getLanguage()): string {
  if (language !== "zh-CN") return status.text;
  if (status.kind === "needs-gloomberb") {
    const match = /^needs (.+)$/.exec(status.text);
    if (match) return `需要 ${match[1]}`;
  }
  if (status.kind === "errors") {
    const match = /^errors \((\d+)\)$/.exec(status.text);
    if (match) return `错误（${match[1]}）`;
  }
  if (status.kind === "unsupported") {
    const labels: Record<string, string> = {
      "unavailable here": "Not available here",
      "not on web": "Not on web",
      "desktop only": "Desktop only",
      "terminal only": "Terminal only",
    };
    const key = labels[status.text.toLowerCase()];
    if (key) return pluginsText(key, language);
  }
  return pluginsText(status.text, language);
}

type PluginFailureMessage =
  | { code: "needs-gloom"; name: string; required: string }
  | { code: "install-failed"; name: string; error: string }
  | { code: "installed-not-loaded"; name: string; error: string }
  | { code: "update-failed"; name: string; error: string }
  | { code: "updated-not-loaded"; name: string; error: string }
  | { code: "remove-failed"; name: string; error: string }
  | { code: "remove-failed-after-removal"; name: string }
  | { code: "remove-failed-after-stop"; name: string };

export interface PluginActionFailure {
  status: string;
  reason: string;
  text: string;
  kind?: MarketplaceStatusKind;
  message?: PluginFailureMessage;
}

export function displayPluginFailure(
  failure: PluginActionFailure,
  language: AppLanguage = getLanguage(),
): { reason: string; text: string } {
  if (language !== "zh-CN" || !failure.message) return { reason: failure.reason, text: failure.text };
  const message = failure.message;
  switch (message.code) {
    case "needs-gloom":
      return {
        reason: pluginsTemplate("Needs Gloom {version}. Update Gloom first.", { version: message.required }, language),
        text: pluginsTemplate("{name} needs Gloom {version}. Update Gloom first.", {
          name: message.name,
          version: message.required,
        }, language),
      };
    case "install-failed":
      return {
        reason: message.error,
        text: pluginsTemplate("Could not install {name}: {error}", { name: message.name, error: message.error }, language),
      };
    case "installed-not-loaded":
      return {
        reason: message.error,
        text: pluginsTemplate("{name} installed but did not load: {error}", { name: message.name, error: message.error }, language),
      };
    case "update-failed":
      return {
        reason: message.error,
        text: pluginsTemplate("Could not update {name}: {error}", { name: message.name, error: message.error }, language),
      };
    case "updated-not-loaded":
      return {
        reason: message.error,
        text: pluginsTemplate("{name} updated but did not load: {error}", { name: message.name, error: message.error }, language),
      };
    case "remove-failed":
      return {
        reason: message.error,
        text: pluginsTemplate("Could not remove {name}: {error}", { name: message.name, error: message.error }, language),
      };
    case "remove-failed-after-removal":
      return {
        reason: "移除失败。请重启后重试。",
        text: pluginsTemplate("Could not remove {name}. Removal failed. Restart and try again.", { name: message.name }, language),
      };
    case "remove-failed-after-stop":
      return {
        reason: "无法停止该插件。已保留文件。请先重启再移除。",
        text: pluginsTemplate("Could not remove {name}. Plugin could not be stopped. Files kept. Restart before removing it.", { name: message.name }, language),
      };
  }
}

export function displayPackName(pack: StarterPack, language: AppLanguage = getLanguage()): string {
  return pluginsText(pack.name, language);
}

export function displayPackTagline(pack: StarterPack, language: AppLanguage = getLanguage()): string {
  return pluginsText(pack.tagline, language);
}

/** Keep plugin names, repos, refs, commits and hosts raw; translate only fixed consent copy. */
export function displayInstallConsent(
  consent: { title: string; body: readonly string[] },
  language: AppLanguage = getLanguage(),
): { title: string; body: string[] } {
  if (language !== "zh-CN") return { title: consent.title, body: [...consent.body] };
  const title = /^Install (.+)\?$/.exec(consent.title);
  const body = consent.body.map((line) => {
    const runs = /^(.+) runs with your full permissions\. It is not sandboxed\.$/.exec(line);
    if (runs) return `${runs[1]} 以完整权限运行，未做沙箱隔离。`;
    const source = /^Source: (github\.com\/[^\s]+)(?: at (\S+))?(?: \(([0-9a-f]{7,})\))?$/.exec(line);
    if (source) {
      const [, repo, ref, commit] = source;
      const pin = [ref ? `版本 ${ref}` : "", commit ? `提交 ${commit}` : ""].filter(Boolean).join("，");
      return `来源：${repo}${pin ? `（${pin}）` : ""}`;
    }
    if (line === "Published by Gloom.") return "由 Gloom 发布。";
    if (line === "Reviewed by Gloom.") return "由 Gloom 审核。";
    if (line === "Community plugin, not reviewed.") return "社区插件，未经审核。";
    const hosts = /^Declares access to (.+)\.$/.exec(line);
    if (hosts) return `声明访问 ${hosts[1]}。`;
    return line;
  });
  return { title: title ? `安装 ${title[1]}？` : consent.title, body };
}
