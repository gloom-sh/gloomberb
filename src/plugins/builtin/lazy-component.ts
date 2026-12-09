import { createElement, lazy, type ReactNode } from "react";

export const loadBuiltinComponent = Symbol("loadBuiltinComponent");

export function lazyBuiltinComponent<Export extends string, Module extends Record<Export, (props: any) => ReactNode>>(
  importModule: () => Promise<Module>,
  name: Export,
) {
  const load = () => importModule().then((module) => ({ default: module[name] }));
  const Component = lazy(load);
  return {
    component: (...[props]: Parameters<Module[Export]>) => createElement(Component, props),
    [loadBuiltinComponent]: load,
  };
}
