import { ApiRequestError } from "../api-client/errors";
import { DataServiceUnreachableError } from "../utils/network-failure";
import { parseSharePayload, type SharePayload } from "./payload";

declare const __GLOOMBERB_API_URL__: string | undefined;

// The terminal reads shares from the API the rest of the app uses (GLOOMBERB_API_URL), as the
// desktop and web builds do from the URL bundled in; browser bundles have no `process`.
const bundledApiOrigin = typeof __GLOOMBERB_API_URL__ === "string" && __GLOOMBERB_API_URL__
  ? __GLOOMBERB_API_URL__
  : typeof process === "undefined" ? "" : process.env.GLOOMBERB_API_URL ?? "";
export const SHARE_API_ORIGIN = bundledApiOrigin
  ? typeof location !== "undefined" && bundledApiOrigin === location.origin
    ? `${bundledApiOrigin}/api`
    : bundledApiOrigin
  : "https://api.gloom.sh";
export const PUBLIC_SHARE_ORIGIN = "https://term.gloom.sh";
const SHARE_ID = /^[a-f0-9]{32}$/;
type ShareFetch = (input: string, init?: RequestInit) => Promise<Response>;

export type ShareRecord = SharePayload & {
  createdAt: string;
  expiresAt: string;
  ownedByViewer: boolean;
};

export interface CreatedShare {
  id: string;
  expiresAt: string;
}

function validDate(value: unknown): value is string {
  return typeof value === "string" && Number.isFinite(Date.parse(value));
}

/**
 * A request that never got an answer, in the words of whichever fetch made
 * it: a browser's ("Failed to fetch", Safari's "Load failed", Firefox's
 * "NetworkError ..."), Bun's ("Unable to connect ...", which the desktop
 * relays from its Bun process as a plain message), the Cloud client's
 * `DataServiceUnreachableError` for any of them, or a timeout.
 */
const NETWORK_FAILURE = /failed to fetch|load failed|networkerror|network connection was lost|appears to be offline|fetch failed|unable to connect|socket connection was closed|typo in the url or port|timed out/i;

function isNetworkFailure(error: unknown): boolean {
  if (error instanceof DataServiceUnreachableError) return true;
  if (!error || typeof error !== "object") return false;
  const { name, message } = error as { name?: unknown; message?: unknown };
  return name === "AbortError" || name === "TimeoutError" || (typeof message === "string" && NETWORK_FAILURE.test(message));
}

/** Anything else that stops a share, a bug included: no detail the person could act on. */
function shareFailed(cause: unknown): Error {
  return new Error("Could not create share.", { cause });
}

async function readJson(response: Response): Promise<unknown> {
  try { return await response.json(); } catch { throw new Error("The share service returned an invalid response."); }
}

/**
 * A service from before shares kept an item refuses one it does not know with
 * a 400: the share is made again without it, as that service would keep it.
 */
function withoutItem(payload: SharePayload): SharePayload | null {
  return payload.kind === "pane" && payload.item ? { kind: "pane", data: payload.data } : null;
}

export async function createShare(payload: SharePayload, fetchImpl?: ShareFetch, signal?: AbortSignal): Promise<CreatedShare> {
  signal?.throwIfAborted();
  const validated = parseSharePayload(payload);
  if (!validated) throw new Error("Invalid share payload.");
  let body: unknown;
  if (fetchImpl) {
    const post = (share: SharePayload) => fetchImpl(`${SHARE_API_ORIGIN}/shares`, {
      method: "POST",
      credentials: "include",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(share),
      signal,
    });
    let response = await post(validated);
    signal?.throwIfAborted();
    const plain = response.status === 400 ? withoutItem(validated) : null;
    if (plain) response = await post(plain);
    if (!response.ok) {
      if (response.status === 401) throw new Error("Sign in to Gloom Cloud to share.");
      if (response.status === 403) throw new Error("Verify your Gloom Cloud email to share.");
      throw new Error("Could not create share.");
    }
    body = await readJson(response);
  } else {
    // Public share pages only read/delete through fetch. Load the signed-in
    // client when an interactive app creates a share, not on every public view.
    const { apiClient } = await import("../api-client").catch((error: unknown) => { throw shareFailed(error); });
    signal?.throwIfAborted();
    try {
      try {
        body = await apiClient.createTerminalShare(validated, signal);
      } catch (error) {
        signal?.throwIfAborted();
        const plain = error instanceof ApiRequestError && error.status === 400 ? withoutItem(validated) : null;
        if (!plain) throw error;
        body = await apiClient.createTerminalShare(plain, signal);
      }
    } catch (error) {
      if (error instanceof ApiRequestError && error.status === 401) throw new Error("Sign in to Gloom Cloud to share.");
      if (error instanceof ApiRequestError && error.status === 403) throw new Error("Verify your Gloom Cloud email to share.");
      if (error instanceof ApiRequestError) throw error;
      if (isNetworkFailure(error)) throw new Error("Couldn't reach Gloom Cloud. Check your connection and try again.", { cause: error });
      throw shareFailed(error);
    }
  }
  signal?.throwIfAborted();
  if (!body || typeof body !== "object") throw new Error("The share service returned an invalid response.");
  const { id, expiresAt } = body as Record<string, unknown>;
  if (typeof id !== "string" || !SHARE_ID.test(id) || !validDate(expiresAt)) {
    throw new Error("The share service returned an invalid response.");
  }
  return { id, expiresAt };
}

export async function getShare(
  id: string,
  fetchImpl: ShareFetch = fetch,
  options?: { trackView?: boolean },
): Promise<ShareRecord | null> {
  if (!SHARE_ID.test(id)) return null;
  const purpose = options?.trackView === false ? "?purpose=open" : "";
  const response = await fetchImpl(`${SHARE_API_ORIGIN}/shares/${encodeURIComponent(id)}${purpose}`, {
    credentials: "include",
  });
  if (response.status === 404) return null;
  if (!response.ok) throw new Error("Could not load share.");
  const body = await readJson(response);
  if (!body || typeof body !== "object") return null;
  const object = body as Record<string, unknown>;
  const payload = parseSharePayload({ kind: object.kind, data: object.data, item: object.item });
  if (!payload || !validDate(object.createdAt) || !validDate(object.expiresAt)) return null;
  return {
    ...payload,
    createdAt: object.createdAt,
    expiresAt: object.expiresAt,
    ownedByViewer: object.ownedByViewer === true,
  };
}

export async function deleteShare(id: string, fetchImpl: ShareFetch = fetch): Promise<void> {
  if (!SHARE_ID.test(id)) throw new Error("Invalid share id.");
  const response = await fetchImpl(`${SHARE_API_ORIGIN}/shares/${encodeURIComponent(id)}`, {
    method: "DELETE",
    credentials: "include",
  });
  if (response.status !== 204) {
    throw new Error(response.status === 401 || response.status === 403
      ? "Only the signed-in owner can delete this share."
      : "Could not delete share.");
  }
}

export function openLiveShareUrl(id: string, origin = PUBLIC_SHARE_ORIGIN): string {
  if (!SHARE_ID.test(id)) throw new Error("Invalid share id.");
  return new URL(`/api/shares/${encodeURIComponent(id)}/open`, origin).toString();
}

export function parseShareId(pathname: string): string | null {
  const match = /^\/s\/([^/]+)\/?$/.exec(pathname);
  if (!match) return null;
  try {
    const id = decodeURIComponent(match[1] ?? "");
    return SHARE_ID.test(id) ? id : null;
  } catch { /* Intentional ignore: Malformed percent encoding is an invalid share id. */ return null; }
}
