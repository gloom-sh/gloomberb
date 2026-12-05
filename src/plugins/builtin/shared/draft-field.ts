import { useCallback, useEffect, useRef, useState } from "react";
import type { QueryBarFilter } from "../../../components";
import type { InputRenderable } from "../../../ui";

/**
 * A query bar field that edits a draft and applies it on Enter; leaving it
 * without Enter puts back what the pane shows.
 */
export function useDraftField(applied: string) {
  const [draft, setDraft] = useState(applied);
  const [active, setActive] = useState(false);
  const [focusToken, setFocusToken] = useState(0);
  const inputRef = useRef<InputRenderable>(null);
  useEffect(() => { if (!active) setDraft(applied); }, [active, applied]);
  const focus = useCallback(() => {
    setActive(true);
    setFocusToken((token) => token + 1);
  }, []);
  // The field shows its value from the start once it is left (`InputSearchBar`).
  const leave = useCallback(() => {
    setActive(false);
    inputRef.current?.blur?.();
  }, []);
  return { draft, setDraft, active, setActive, focusToken, focus, leave, inputRef };
}

/** A query bar field over a draft (`useDraftField`): typing edits the draft and Enter applies it. */
export function draftTextFilter(field: ReturnType<typeof useDraftField>, focused: boolean, id: string, label: string, placeholder: string,
  apply: (value: string) => void, applied: string): QueryBarFilter {
  return {
    id, kind: "text", label, value: field.draft, placeholder, width: 10, debounceMs: 0, focused,
    active: field.active, onActiveChange: field.setActive, focusToken: field.focusToken, inputRef: field.inputRef,
    // Clearing the chip (outside the field) turns it back to its default.
    onChange: (value: string) => {
      field.setDraft(value);
      if (!field.active && !value.trim() && applied) apply("");
    },
    onSubmit: apply,
  };
}
