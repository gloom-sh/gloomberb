import { useId, useRef } from "react";
import { serializeKeyChord, useKeybindings, type NavigationAction } from "../../../app/keybindings";
import { t } from "../../../i18n";
import type { ContextMenuItem } from "../../../types/context-menu";
import { useOptionalDialog } from "../../../ui/dialog";
import { choiceDialog } from "../../ui/choice-dialog";
import { usePaneFooter, usePaneViewKeys } from "./footer/registration";
import { useNestedTabsDepth } from "./header-tabs";
import { adjacentPaneView, type ViewKeyClaim } from "./view-navigation";

export const PANE_NAVIGATION_MENU_PREFIX = "pane-navigation:";

const navigationPairs = {
  tab: ["left", "right"],
  view: ["prev-view", "next-view"],
  subview: ["prev-subview", "next-subview"],
} as const satisfies Record<string, readonly NavigationAction[]>;

interface ViewChoices {
  value: string | null;
  options: readonly { label: string; value: string; disabled?: boolean }[];
  onChange: (value: string) => void;
  label?: string;
}

export function usePaneTabActions(enabled: boolean, step: (direction: -1 | 1) => void): void {
  useNavigationActions(enabled ? "tab" : null, "Tab", step);
}

export function usePaneViewNavigation(choices: ViewChoices | null, kind: ViewKeyClaim["kind"], picker = false): void {
  const latest = useRef(choices);
  latest.current = choices;
  const depth = useNestedTabsDepth();
  const dialog = useOptionalDialog();
  const available = !!choices && choices.options.filter((option) => !option.disabled).length > 1;
  const slot = usePaneViewKeys(available, depth, kind);
  const level = slot === 0 ? "view" : slot === 1 ? "subview" : null;
  const label = choices?.label ?? (level === "subview" ? "Sub-view" : "View");
  useNavigationActions(level, label, (direction) => {
    const current = latest.current;
    if (!current) return;
    const next = adjacentPaneView(current.options, current.value, direction);
    if (next !== undefined) current.onChange(next);
  });
  const pickerId = `pane-view-picker:${useId()}`;
  usePaneFooter(pickerId, () => !picker || !available || level || !dialog ? null : {
    menu: [{
      id: pickerId,
      label: `${t(label)}…`,
      onSelect: async () => {
        const current = latest.current;
        if (!current) return;
        const next = await choiceDialog(dialog, {
          title: t(label),
          selectedChoiceId: current.value ?? undefined,
          choices: current.options.map((option) => ({ id: option.value, label: t(option.label), disabled: option.disabled })),
          logSource: "pane.view-navigation",
          logMessage: "Choose pane view failed",
        });
        const shown = latest.current;
        if (shown && next !== undefined && next !== shown.value && shown.options.some((option) => option.value === next && !option.disabled)) shown.onChange(next);
      },
    }],
  }, [available, dialog, label, level, picker]);
}

function useNavigationActions(
  level: keyof typeof navigationPairs | null,
  label: string,
  step: (direction: -1 | 1) => void,
): void {
  const bindings = useKeybindings();
  const id = `${PANE_NAVIGATION_MENU_PREFIX}${useId()}`;
  const latestStep = useRef(step);
  latestStep.current = step;
  usePaneFooter(id, () => {
    if (!level) return null;
    const actions = navigationPairs[level].map((action, index) => ({
      id: `${id}:${action}`,
      chord: bindings.actionsById.get(`navigate-${action}`)?.chords.map((chord) => {
        const text = serializeKeyChord(chord);
        return /^[A-Z]$/.test(text) ? chord.key : text;
      }).join("/") ?? "",
      title: `${t(index === 0 ? "Previous" : "Next")} ${t(label)}`,
      step: () => latestStep.current(index === 0 ? -1 : 1),
      action,
    }));
    const menu: ContextMenuItem[] = actions.map((action) => ({
      id: action.id, label: action.title, accelerator: action.chord || undefined, onSelect: action.step,
    }));
    return {
      order: 50 + (level === "tab" ? 0 : level === "view" ? 1 : 2),
      menu,
      keys: level === "tab" ? [] : actions.map((action) => ({
        id: action.id, key: action.chord, label: "", navigationAction: action.action, onPress: action.step,
      })),
    };
  }, [bindings, label, level]);
}
