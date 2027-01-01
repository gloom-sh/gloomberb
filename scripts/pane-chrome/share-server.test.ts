import { expect, test } from "bun:test";
import { mkdtemp, rm } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import { BOUND_WEB_API_PATH } from "../../src/api-client/base-url";
import { EXPECTED_SESSION_BINDING_HEADER, SESSION_BINDING_HEADER } from "../../src/api-client/session-cookie";
import { sessionCookieBinding } from "../../src/renderers/cloudflare/session-binding";
import { startShareServer } from "./share-server";

test("the share fixture binds the page cookie and refuses unbound or stale shares", async () => {
  const root = await mkdtemp(join(tmpdir(), "share-server-"));
  const api = startShareServer(root);
  try {
    await Bun.write(join(root, "dist/web/index.html"), "<!doctype html>");
    const page = await fetch(api.url);
    const cookie = page.headers.getSetCookie()[0]!.split(";")[0]!;
    const base = api.url + BOUND_WEB_API_PATH;
    const request = new Request(base + "/auth/get-session", { headers: { cookie } });
    const session = await fetch(request);
    const binding = session.headers.get(SESSION_BINDING_HEADER)!;
    expect(binding).toMatch(/^[a-f0-9]{64}$/);
    expect(binding).toBe(await sessionCookieBinding(request));
    expect(session.headers.has("set-cookie")).toBe(false);
    expect(await session.json()).toMatchObject({ user: { emailVerified: true } });

    const post = (headers: Record<string, string>) => fetch(base + "/shares", { method: "POST", headers, body: "{}" });
    const refused: Record<string, string>[] = [
      { cookie },
      { cookie, [EXPECTED_SESSION_BINDING_HEADER]: "0".repeat(64) },
      { cookie: cookie + "-changed", [EXPECTED_SESSION_BINDING_HEADER]: binding },
    ];
    for (const headers of refused) {
      const response = await post(headers);
      expect(response.status).toBe(409);
      expect(await response.json()).toEqual({ error: "cookie_fence" });
    }
    expect(api.shares).toHaveLength(0);
    expect((await post({ cookie, [EXPECTED_SESSION_BINDING_HEADER]: binding })).status).toBe(200);
    expect(api.shares).toHaveLength(1);
  } finally {
    await api.server.stop(true);
    await rm(root, { recursive: true, force: true });
  }
});
