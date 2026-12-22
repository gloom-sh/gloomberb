import { useId, useRef } from "react";
import { navigationKeyLabel, useKeybindings, type NavigationAction } from "../../../app/keybindings";
import { t } from "../../../i18n";
import type { ContextMenuItem } from "../../../types/context-menu";
import { usePaneFocused } from "../../../state/app/activity";
import { useOptionalAppSelector } from "../../../state/app/context";
import { useUiCapabilities } from "../../../ui";
import { useOptionalDialog } from "../../../ui/dialog";
import { choiceDialog } from "../../ui/choice-dialog";
import { usePaneFooter, usePaneViewKeys, usePaneViewMarker } from "./footer/registration";
import { useNestedTabsDepth } from "./header-tabs";
import { adjacentPaneView, type ViewKeyClaim, type ViewMarkerClaim } from "./view-navigation";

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

/**
 * Whether its pane lets a strip have the keys, as last seen with the pane focused and no field taking the
 * typing: a detail open over the strip's list holds them back, the focus being elsewhere does not.
 */
function useStripAnswers(focused: boolean): boolean {
  const paneFocused = usePaneFocused();
  const typing = useOptionalAppSelector((state) => state.inputCaptured, false);
  const answers = useRef(true);
  if (paneFocused && !typing) answers.current = focused;
  return answers.current;
}

/**
 * Registers a strip with the pane's view keys, which it has only while `focused`. Returns its claim for
 * `useStripMarker`, null for a strip the keys would not move.
 */
export function usePaneViewNavigation(
  choices: ViewChoices | null,
  kind: ViewKeyClaim["kind"],
  { focused = true, picker = false }: { focused?: boolean; picker?: boolean } = {},
): ViewKeyClaim | null {
  const latest = useRef(choices);
  latest.current = choices;
  const depth = useNestedTabsDepth();
  const dialog = useOptionalDialog();
  const steps = !!choices && choices.options.filter((option) => !option.disabled).length > 1;
  const available = steps && focused;
  const { slot, claim } = usePaneViewKeys(available, depth, kind);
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
  return useStripAnswers(focused) && steps ? claim : null;
}

/** What the terminal draws either side of a strip's open option. */
export type StripMarker = "[]" | "{}" | "()" | "<>";

/**
 * The marker for a strip's open option: the pair that moves it, as the user has it bound, so the strip shows
 * its key. Square brackets for a strip no pair moves, and for keys that are not a matching pair of brackets.
 */
export function useStripMarker(claim: ViewMarkerClaim | null): StripMarker {
  // Only the terminal draws a marker.
  const { nativePaneChrome } = useUiCapabilities();
  const level = usePaneViewMarker(nativePaneChrome ? null : claim);
  const bindings = useKeybindings();
  if (!level) return "[]";
  const [previous, next] = navigationPairs[level].map((action) => navigationKeyLabel(bindings, action) ?? "");
  const pair = `${previous}${next}`;
  return pair === "{}" || pair === "()" || pair === "<>" ? pair : "[]";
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
      chord: navigationKeyLabel(bindings, action) ?? "",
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
