import { createElement, useEffect, useReducer, useState, type ReactNode } from "react";
import { PaneStatusBody } from "../../components/ui/status";

export const loadBuiltinComponent = Symbol("loadBuiltinComponent");

/**
 * A built-in pane or tab whose module is imported the first time it is drawn.
 *
 * Not `React.lazy`: React draws what that suspended in a retry lane, which every ordinary update
 * interrupts and which never expires. A pane whose first render takes longer than the gap between
 * updates (a spinner, live quotes) then never appeared. The wrapper holds the load state itself and
 * redraws with an ordinary update, which React finishes.
 */
export function lazyBuiltinComponent<Export extends string, Module extends Record<Export, (props: any) => ReactNode>>(
  importModule: () => Promise<Module>,
  name: Export,
) {
  let loaded: Module[Export] | undefined;
  let pending: Promise<{ default: Module[Export] }> | undefined;
  // One import shared by every caller. A failed one is forgotten, so the next mount tries again.
  const load = () => pending ??= importModule().then(
    (module) => ({ default: loaded = module[name] }),
    (error: unknown) => {
      pending = undefined;
      throw error;
    },
  );

  function LazyBuiltin({ props }: { props: Parameters<Module[Export]>[0] }) {
    const Component = loaded;
    const [failure, setFailure] = useState<{ error: unknown } | null>(null);
    const [, redraw] = useReducer((count: number) => count + 1, 0);
    useEffect(() => {
      if (Component) return;
      let mounted = true;
      load().then(
        () => { if (mounted) redraw(); },
        (error: unknown) => { if (mounted) setFailure({ error }); },
      );
      return () => { mounted = false; };
    }, [Component]);
    // Thrown while rendering, so it reaches the pane's error boundary.
    if (failure) throw failure.error;
    return Component ? createElement(Component, props) : createElement(PaneStatusBody, { loading: true });
  }

  return {
    component: (...[props]: Parameters<Module[Export]>) => createElement(LazyBuiltin, { props }),
    [loadBuiltinComponent]: load,
  };
}
