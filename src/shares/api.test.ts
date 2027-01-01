import { describe, expect, test } from "bun:test";
import { SESSION_BINDING_HEADER } from "../api-client/session-cookie";
import { getPublicMarketplaceLayout } from "../layout-marketplace/api";
import { installTestWebSocket, verifiedUser } from "../test-support/cloud-api";
import type { AppNotificationRequest } from "../types/plugin";
import { createShare, deleteShare, getShare, openLiveShareUrl, SHARE_API_ORIGIN } from "./api";
import { sharePaneLink, type PaneShareHost } from "./flow";
import { parseSharePayload } from "./payload";

const article = { kind: "article", data: { title: "AAPL", text: "Research", sourceUrl: "https://example.com/a" } } as const;
const portablePane = {
  kind: "pane",
  data: {
    version: 2,
    title: "AAPL Price",
    layout: {
      schemaVersion: 2,
      sourceConfigVersion: 13,
      layout: {
        dockRoot: null,
        instances: [{ instanceId: "p1", paneId: "graph-price", binding: { kind: "fixed", symbol: "AAPL" } }],
        floating: [{ instanceId: "p1", x: 0, y: 0, width: 100, height: 30 }],
        detached: [],
      },
      paneState: {},
    },
  },
} as const;
const shareId = "0123456789abcdef0123456789abcdef";

describe("pane link clipboard delivery", () => {
  test.each(["resolve", "reject", "late click", "retry resolve", "retry reject", "capture error"])(
    "retires the previous account's copy action on session loss (%s)", async outcome => {
      const { apiClient, setCloudApiFetchTransport } = await import("../api-client");
      const socket = globalThis.WebSocket;
      installTestWebSocket();
      const notices: AppNotificationRequest[] = [];
      const started = Promise.withResolvers<void>();
      const clipboard = Promise.withResolvers<void>();
      let copies = 0;
      let dismissed = 0;
      const fallback = outcome.startsWith("retry") || outcome === "late click";
      const host: PaneShareHost = {
        notify: notice => {
          notices.push(notice);
          return { toastVisible: true, desktopRequested: false, dismiss: () => { dismissed++; } };
        },
        promptDialog: async () => undefined,
        readShareView: async () => {
          if (outcome === "capture error") {
            apiClient.waitForCookieIdentity();
            throw new Error("Capture failed");
          }
          const sharePayload = parseSharePayload(portablePane);
          if (sharePayload?.kind !== "pane") throw new Error("Invalid pane fixture");
          return { sharePayload, personalData: null };
        },
        copyText: () => {
          copies++;
          if (fallback && copies === 1) return Promise.reject(new Error("Clipboard unavailable"));
          started.resolve();
          return clipboard.promise;
        },
      };
      try {
        apiClient.setCookieSessionMode(true);
        apiClient.restoreCachedUser(verifiedUser);
        setCloudApiFetchTransport(async () => Response.json({ id: shareId, expiresAt: "2027-09-20T00:00:00Z" }));
        const sharing = sharePaneLink(host, "chart");
        if (outcome === "capture error") {
          await sharing;
          expect(notices).toHaveLength(0);
          return;
        }
        if (fallback) {
          await sharing;
          expect(notices[0]?.action?.label).toBe("Copy link");
          if (outcome !== "late click") notices[0]!.action!.onClick();
        }
        if (outcome !== "late click") await started.promise;
        apiClient.waitForCookieIdentity();
        if (outcome === "late click") notices[0]!.action!.onClick();
        if (outcome.endsWith("reject")) clipboard.reject(new Error("Clipboard unavailable"));
        else clipboard.resolve();
        await sharing;
        expect(copies).toBe(outcome.startsWith("retry") ? 2 : 1);
        expect(notices.map(n => n.body)).toEqual(fallback ? ["Link ready"] : []);
        expect(dismissed).toBe(fallback ? 1 : 0);
      } finally {
        apiClient.dispose();
        apiClient.setCookieSessionMode(false);
        setCloudApiFetchTransport(null);
        globalThis.WebSocket = socket;
      }
    },
  );
});

describe("share API client", () => {
  test("chart viewport dates require real calendar dates and explicit timestamp zones", () => {
    const payload = (start: string, end = start) => ({ kind: "chart", data: {
      title: "Window", viewport: { start, end }, series: [{ name: "A", points: [{ x: start, y: 1 }] }],
    } });
    for (const date of ["2024-02-29", "2000-02-29", "2026-09-10T12:30Z", "2026-09-10T12:30:45.123+02:00"]) {
      expect(parseSharePayload(payload(date))).not.toBeNull();
    }
    for (const date of ["2026-02-30", "2026-02-29", "1900-02-29", "2026-04-31", "2026-00-01", "2026-01-00",
      "09/10/2026", "2026-9-1", "2026-09-10T12:30:00", "2026-02-30T12:00:00Z", "2026-09-10T24:00:00Z",
      "2026-09-10T12:60:00Z", "2026-09-10T12:30:60Z", "2026-09-10T12:30:00+24:00", "2026-09-10T12:30:00+02:60"]) {
      expect(parseSharePayload(payload(date))).toBeNull();
    }
    expect(parseSharePayload(payload("2026-09-10T03:00:00+02:00", "2026-09-10T00:30:00Z"))).toBeNull();
  });

  test("validates strict payloads and http(s)-only source URLs", () => {
    expect(parseSharePayload(article)).toEqual(article);
    expect(parseSharePayload({ ...article, data: { ...article.data, sourceUrl: "javascript:alert(1)" } })).toBeNull();
    expect(parseSharePayload({ kind: "table", data: { title: "x", columns: [], rows: [] } })).toBeNull();
    expect(parseSharePayload({
      kind: "pane",
      data: { version: 1, templateId: "graph-price-pane", title: "AAPL Price", data: { symbol: "AAPL" } },
    })?.kind).toBe("pane");
    expect(parseSharePayload({
      kind: "pane",
      data: { version: 1, templateId: "../private", title: "Private", data: {} },
    })).toBeNull();
    expect(parseSharePayload(portablePane)).toEqual(portablePane);
    expect(parseSharePayload({
      ...portablePane,
      data: {
        ...portablePane.data,
        layout: {
          ...portablePane.data.layout,
          layout: {
            ...portablePane.data.layout.layout,
            instances: [],
            floating: [],
          },
        },
      },
    })).toBeNull();
  });

  test("creates and deletes through api.gloom.sh with credentials", async () => {
    const calls: Array<[string, RequestInit | undefined]> = [];
    const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push([String(url), init]);
      return init?.method === "DELETE"
        ? new Response(null, { status: 204 })
        : Response.json({ id: shareId, expiresAt: "2026-09-20T00:00:00.000Z" });
    }) as typeof fetch;
    const created = await createShare(article, fetchImpl);
    await deleteShare(created.id, null, fetchImpl);
    expect(calls[0]).toEqual([`${SHARE_API_ORIGIN}/shares`, expect.objectContaining({ method: "POST", credentials: "include" })]);
    expect(calls[1]).toEqual([`${SHARE_API_ORIGIN}/shares/${shareId}`, expect.objectContaining({ method: "DELETE", credentials: "include" })]);
  });

  test("share creation lazily uses the configured signed-in client without changing its credential", async () => {
    const { apiClient, setCloudApiFetchTransport } = await import("../api-client");
    const originalToken = apiClient.getSessionToken();
    const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
    apiClient.setSessionToken("share-creation-credential");
    setCloudApiFetchTransport(async (url, init) => {
      calls.push({ url, init });
      return Response.json({ id: shareId, expiresAt: "2026-09-20T00:00:00.000Z" });
    });
    try {
      expect(await createShare(article)).toEqual({ id: shareId, expiresAt: "2026-09-20T00:00:00.000Z" });
      expect(calls).toHaveLength(1);
      expect(new URL(calls[0]!.url).pathname).toBe("/shares");
      expect(new Headers(calls[0]!.init?.headers).get("Cookie")).toContain("share-creation-credential");
      expect(JSON.parse(String(calls[0]!.init?.body))).toEqual(article);
    } finally {
      setCloudApiFetchTransport(null);
      apiClient.setSessionToken(originalToken);
    }
  });

  test("explains when a Cloud account still needs email verification", async () => {
    const fetchImpl = (async () => Response.json(
      { error: "Email verification required" },
      { status: 403 },
    )) as typeof fetch;
    await expect(createShare(article, fetchImpl)).rejects.toThrow(
      "Verify your Gloom Cloud email to share.",
    );
  });

  test("loads public shares with optional owner credentials and builds current-origin URLs", async () => {
    let init: RequestInit | undefined;
    const urls: string[] = [];
    const fetchImpl = (async (url: string | URL | Request, options?: RequestInit) => {
      urls.push(String(url));
      init = options;
      return Response.json({
        ...article,
        createdAt: "2026-08-21T00:00:00Z",
        expiresAt: "2026-09-20T00:00:00Z",
        ownedByViewer: true,
      });
    }) as typeof fetch;
    const share = await getShare(shareId, fetchImpl);
    await getShare(shareId, fetchImpl, { trackView: false });
    expect(share?.kind).toBe("article");
    expect(share?.ownedByViewer).toBe(true);
    expect(share?.ownerSessionBinding).toBeNull();
    expect(init?.credentials).toBe("include");
    expect(urls).toEqual([
      `${SHARE_API_ORIGIN}/shares/${shareId}`,
      `${SHARE_API_ORIGIN}/shares/${shareId}?purpose=open`,
    ]);
    expect(openLiveShareUrl(shareId)).toBe(`https://term.gloom.sh/api/shares/${shareId}/open`);
  });

  test("only a valid response header on an owned share can supply the deletion binding", async () => {
    const binding = "a".repeat(64);
    for (const [ownedByViewer, header, expected] of [
      [true, binding, binding],
      [false, binding, null],
      [true, "absent", null],
      [true, "invalid", null],
    ] as const) {
      const share = await getShare(shareId, async () => Response.json({
        ...article, ownedByViewer, ownerSessionBinding: "b".repeat(64),
        createdAt: "2026-08-21T00:00:00Z", expiresAt: "2026-09-20T00:00:00Z",
      }, { headers: { [SESSION_BINDING_HEADER]: header } }));
      expect(share?.ownerSessionBinding).toBe(expected);
    }
  });

  test("the public layout page reads without ambient account credentials", async () => {
    const layout = await getPublicMarketplaceLayout(shareId, async (url, init) => {
      expect(url).toBe(`${SHARE_API_ORIGIN}/layouts/${shareId}`);
      expect(init?.credentials).toBe("omit");
      return new Response(null, { status: 404 });
    });
    expect(layout).toBeNull();
  });

  test("a pane share keeps its item beside its data, reads one back, and drops one it cannot read", async () => {
    const item = { pane: "Top News", title: "Iran reviewing proposals", excerpt: "Negotiators are reviewing proposals." };
    expect(parseSharePayload({ ...portablePane, item })).toEqual({ ...portablePane, item });
    // Anything else in an item, or an item where a pane has none, leaves the share as it was.
    expect(parseSharePayload({ ...portablePane, item: { ...item, url: "https://example.com" } })).toEqual(portablePane);
    expect(parseSharePayload({ ...portablePane, item: { pane: "Top News", title: "" } })).toEqual(portablePane);
    expect(parseSharePayload({ ...article, item })).toEqual(article);

    const fetchImpl = (async () => Response.json({
      ...portablePane,
      item,
      createdAt: "2026-08-21T00:00:00Z",
      expiresAt: "2026-09-20T00:00:00Z",
    })) as unknown as typeof fetch;
    const share = await getShare(shareId, fetchImpl);
    expect(share?.kind === "pane" ? share.item : null).toEqual(item);
  });

  test("a share service from before items refuses one with a 400, and the share is made again without it", async () => {
    const bodies: unknown[] = [];
    const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      bodies.push(body);
      return "item" in body
        ? Response.json({ error: "Invalid share payload." }, { status: 400 })
        : Response.json({ id: shareId, expiresAt: "2026-09-20T00:00:00.000Z" });
    }) as typeof fetch;
    const item = { pane: "Top News", title: "Iran reviewing proposals" };
    expect(await createShare({ ...portablePane, item } as never, fetchImpl)).toEqual({ id: shareId, expiresAt: "2026-09-20T00:00:00.000Z" });
    expect(bodies).toEqual([{ ...portablePane, item }, portablePane]);
    // A share without an item that the service refuses is not sent twice.
    bodies.length = 0;
    await expect(createShare({ ...portablePane, data: { ...portablePane.data, title: "item" } } as never, (async (_url: string | URL | Request, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)));
      return Response.json({ error: "Invalid share payload." }, { status: 400 });
    }) as typeof fetch)).rejects.toThrow("Could not create share.");
    expect(bodies).toHaveLength(1);
  });
});
