import { jsxDEV } from "react/jsx-dev-runtime";
import { Fragment, jsx } from "react/jsx-runtime";

/** Keeps `jsxDEV` callable when React is its production build. */

type JsxFactory = (type: unknown, props: unknown, key?: unknown) => unknown;

const FALLBACK_NAME = "gloomberb-jsx-dev-fallback";
const JSX_DEV_RUNTIME = "react/jsx-dev-runtime";

let installed = false;

/**
 * The development factory's signature answered by the production one, which builds the same elements
 * without the development checks.
 */
export function jsxDevFromJsx(prodJsx: JsxFactory): JsxFactory {
  return (type, props, key) => prodJsx(type, props, key);
}

/**
 * When this process runs production React, answers `react/jsx-dev-runtime` for every module loaded
 * after this call with one whose `jsxDEV` works.
 */
export function installJsxDevFallback(): boolean {
  if (installed) return true;
  if (typeof jsxDEV === "function") return false;
  if (typeof Bun === "undefined" || typeof Bun.plugin !== "function") return false;
  Bun.plugin({
    name: FALLBACK_NAME,
    setup(build) {
      build.module(JSX_DEV_RUNTIME, () => ({
        exports: { Fragment, jsxDEV: jsxDevFromJsx(jsx as JsxFactory) },
        loader: "object",
      }));
    },
  });
  installed = true;
  return true;
}
