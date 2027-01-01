export const DEFAULT_API_URL = "https://api.gloom.sh";

/** A distinct wire path keeps a missing precondition from selecting the old protocol. */
export const BOUND_WEB_API_PATH = "/api/bound";

export function canonicalWebApiPath(pathname: string): string {
  return pathname.startsWith(BOUND_WEB_API_PATH + "/")
    ? "/api" + pathname.slice(BOUND_WEB_API_PATH.length)
    : pathname;
}

declare const __GLOOMBERB_API_URL__: string | undefined;

export interface CloudApiBaseUrlOptions {
  bundled?: string;
  envUrl?: string;
  pageOrigin?: string;
}

/**
 * Resolves the Gloom Cloud API base URL for the current runtime.
 * Browser builds replace `__GLOOMBERB_API_URL__` at build time (the hosted web
 * build uses the Worker's same-origin bound API path). CLI and desktop builds fall back to
 * `GLOOMBERB_API_URL` and then `DEFAULT_API_URL`.
 */
export function getCloudApiBaseUrl(options: CloudApiBaseUrlOptions = {}): string {
  // Browser bundles have no `process`; the build replaces `__GLOOMBERB_API_URL__`.
  const bundled = "bundled" in options
    ? options.bundled ?? ""
    : typeof __GLOOMBERB_API_URL__ === "string" ? __GLOOMBERB_API_URL__ : "";
  if (bundled) {
    const pageOrigin = "pageOrigin" in options
      ? options.pageOrigin
      : typeof location !== "undefined" ? location.origin : undefined;
    return pageOrigin && bundled === pageOrigin
      ? bundled + BOUND_WEB_API_PATH
      : bundled;
  }
  const envUrl = "envUrl" in options
    ? options.envUrl
    : typeof process === "undefined" ? undefined : process.env.GLOOMBERB_API_URL;
  return envUrl || DEFAULT_API_URL;
}
