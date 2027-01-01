import { useMemo } from "react";
import { useAppLanguage } from "../../../i18n/react";
import { scopedText } from "../../../i18n/scoped-display";

/** Keep tab values and remote labels stable when the visible language changes. */
export function useMacroTabs(tabs: { value: string; label: string }[]) {
  const language = useAppLanguage();
  return useMemo(() => language === "zh-CN"
    ? tabs.map((tab) => ({ ...tab, label: scopedText("macro-nav:", tab.label, language), remoteLabel: tab.label, translate: false }))
    : tabs, [tabs, language]);
}
