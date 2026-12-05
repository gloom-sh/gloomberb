import { useMemo, useRef, type RefObject } from "react";
import type { PaneHint, SelectControl } from "../../../components";

/** A pane's Lookback filter as its QueryBar has it. */
export interface LookbackChoice {
  value: string;
  options: readonly { value: string; disabled?: boolean }[];
  onChange: (value: string) => void;
}

/**
 * The key every pane with a Lookback filter gives it, so it works the same in
 * each: `y` opens the filter's picker and the footer says `[y]ears`. Put
 * `controlRef` on the QueryBar's Lookback filter and `hint` among the footer's
 * hints. A filter drawn inline as its few options has no picker to open, so
 * there `y` steps to the next one. The QueryBar also lists the filter in the
 * pane menu (`.`).
 */
export function useLookbackKey(choice: LookbackChoice): { controlRef: RefObject<SelectControl | null>; hint: PaneHint } {
  const controlRef = useRef<SelectControl>(null);
  const latest = useRef(choice);
  latest.current = choice;
  const hint = useMemo<PaneHint>(() => ({
    id: "lookback",
    key: "y",
    label: "ears",
    title: "Lookback",
    onPress: () => {
      if (controlRef.current) {
        controlRef.current.open();
        return;
      }
      const { value, options, onChange } = latest.current;
      const enabled = options.filter((option) => !option.disabled);
      const next = enabled[(enabled.findIndex((option) => option.value === value) + 1) % enabled.length];
      if (next && next.value !== value) onChange(next.value);
    },
  }), []);
  return { controlRef, hint };
}
