import { once } from "node:events";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listenForWindowsLinks } from "./windows-deep-links";
import { describe, expect, test } from "bun:test";
import { createDeepLinkInbox, MAX_PENDING_DEEP_LINKS } from "./deep-link-inbox";

const LAUNCH_LINK = "gloomberb://ticker/NVDA%3AXNAS?tab=financials";

function mainWindow() {
  let ready = false;
  const opened: string[] = [];
  const logs: string[] = [];
  const inbox = createDeepLinkInbox({
    deliver: (url) => {
      if (!ready) return false;
      opened.push(url);
      return true;
    },
    log: (message) => logs.push(message),
  });
  return { inbox, opened, logs, ready: () => { ready = true; } };
}

describe("desktop deep link inbox", () => {
  test("drops anything but a gloomberb: link, and logs it without its text", () => {
    const { inbox, opened, logs, ready } = mainWindow();
    ready();
    // What a cold start handed over before the URL handler kept its string alive.
    const rejected = ["-sfsymbols-has-fill-images", "", "https://gloom.sh/t/NVDA", "gloomberb", undefined, 42];
    for (const raw of rejected) inbox.receive(raw);

    expect(opened).toEqual([]);
    expect(logs).toHaveLength(rejected.length);
    expect(logs.join("\n")).not.toContain("sfsymbols");
  });

  test("the link that started the app opens once the main window is ready, exactly once", () => {
    const { inbox, opened, logs, ready } = mainWindow();
    inbox.receive(LAUNCH_LINK);
    inbox.flush();
    expect(opened).toEqual([]);

    ready();
    inbox.flush();
    inbox.flush();
    expect(opened).toEqual([LAUNCH_LINK]);
    // The log names the kind of link, never its ticker or query.
    expect(logs.join("\n")).toContain("gloomberb://ticker");
    expect(logs.join("\n")).not.toContain("NVDA");

    inbox.receive("gloomberb://ticker/AAPL");
    expect(opened).toEqual([LAUNCH_LINK, "gloomberb://ticker/AAPL"]);
  });

  test("a held link is logged by its kind, or by the scheme alone when the app opens no such kind", () => {
    const { inbox, logs } = mainWindow();
    inbox.receive("gloomberb://Ticker/NVDA");
    inbox.receive("gloomberb:fn/DES");
    inbox.receive("gloomberb://jane.doe@example.com/inbox?token=x");
    expect(logs).toEqual([
      "[desktop] holding a gloomberb://ticker link until the main window is ready",
      "[desktop] holding a gloomberb://fn link until the main window is ready",
      "[desktop] holding a gloomberb: link until the main window is ready",
    ]);
  });

  test("links that wait open oldest first, and the oldest goes once too many wait", () => {
    const { inbox, opened, ready } = mainWindow();
    const links = Array.from({ length: MAX_PENDING_DEEP_LINKS + 2 }, (_, index) => `gloomberb://ticker/T${index}`);
    for (const link of links) inbox.receive(link);

    ready();
    inbox.flush();
    expect(opened).toEqual(links.slice(2));
  });
});

test("the Windows relay hands cold and warm links to the same inbox and acknowledges each once", async () => {
  const { inbox, opened, ready } = mainWindow();
  const pipe = process.platform === "win32" ? `\\\\.\\pipe\\gloom-test-${process.pid}` : join(tmpdir(), `gloom-${process.pid}.sock`);
  const server = listenForWindowsLinks(pipe, inbox.receive);
  async function send(line: string) {
    const client = connect(pipe);
    try {
      await once(client, "connect");
      client.write(line.slice(0, 5));
      client.write(line.slice(5) + "\n");
      const reply: number[] = [];
      for await (const chunk of client) reply.push(...chunk);
      return reply;
    } finally {
      client.destroy();
    }
  }
  try {
    if (!server.listening) await once(server, "listening");
    expect(await send(LAUNCH_LINK)).toEqual([1]);
    expect(opened).toEqual([]);
    ready();
    inbox.flush();
    const warm = "gloomberb://chat/channel/東京?message=123&source=email";
    expect(await send(warm)).toEqual([1]);
    expect(await send("https://gloom.sh")).toEqual([]);
    expect(await send(LAUNCH_LINK + "\n" + warm)).toEqual([]);
    expect(opened).toEqual([LAUNCH_LINK, warm]);
  } finally {
    server.close();
  }
});
