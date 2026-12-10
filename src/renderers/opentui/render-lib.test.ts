import { createTestRenderer } from "@opentui/core/testing";
import { afterEach, describe, expect, test } from "bun:test";
import { act, createElement, useState } from "react";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { StyledText } from "../../ui/host";
import { loadRenderLibWith, RenderLibUnavailableError, type RenderLibLoadOptions } from "./render-lib";
import { mapTextContent, plainTextChildren } from "./text-content";
import { anchoredDialogPlacement } from "./dialog-host";
import { dialogAnchorOf } from "../../ui/dialog-anchor";
import { Box, Input } from "../../ui";
import { createOpenTuiTestHarness } from "./test-utils";

const scratch: string[] = [];
const tui = createOpenTuiTestHarness({ width: 40, height: 8 });

test.each([false, true])("only user edits emit input in a controlled terminal form (Kitty: %s)", async (kittyKeyboard) => {
  const peerEdits: string[] = [];
  function Form() {
    const [name, setName] = useState("");
    return createElement(Box, { flexDirection: "column" },
      createElement(Input, { focused: true, value: name, onInput: setName }),
      createElement(Input, { value: name.toUpperCase(), onInput: (value: string) => peerEdits.push(value) }),
    );
  }
  await act(async () => { await tui.render(createElement(Form), { kittyKeyboard }); });
  const { renderer } = tui.setup();
  await act(async () => {
    const bytes = kittyKeyboard ? "\x1b[106u\x1b[107u\x1b[110u\x1b[32u\x1b[49u\x1b[0;;233u" : "jkn 1é";
    renderer.stdin.emit("data", Buffer.from(bytes));
  });
  await tui.waitForFrameToContain("JKN 1É");
  expect(renderer.currentFocusedEditor?.plainText).toBe("jkn 1é");
  expect(peerEdits).toEqual([]);
});

afterEach(() => {
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const LIBRARY = "binary contents of the render library";

/**
 * A standalone binary's folders: the library as it sits inside the binary,
 * Bun's temp folder and the native cache folder. `load` fails the way
 * @opentui/core does for the default library and loads any path it is given.
 */
function setup(defaultLoad: string | null = "/$bunfs/root/libopentui-new.so: cannot open shared object file") {
  const root = mkdtempSync(join(tmpdir(), "gloom-render-lib-"));
  scratch.push(root);
  const embeddedPath = join(root, "bunfs", "libopentui-new.so");
  mkdirSync(join(root, "bunfs"));
  writeFileSync(embeddedPath, LIBRARY);
  const tempDir = join(root, "tmp");
  mkdirSync(tempDir);
  const loaded: Array<string | undefined> = [];
  const options: RenderLibLoadOptions = {
    load(path) {
      if (!path && defaultLoad) throw new Error(`Failed to initialize OpenTUI render library: ${defaultLoad}`);
      loaded.push(path);
    },
    embeddedPath,
    tempDir,
    cacheDir: join(root, "native-cache"),
    readMaps: () => null,
    startedAtMs: Date.now() - 1_000,
  };
  return { root, options, loaded };
}

describe("loadRenderLibWith", () => {
  test("a temp folder that cannot take the library: one copy in the cache, reused until an upgrade replaces it", () => {
    const { options, loaded } = setup();
    const cached = join(options.cacheDir, "libopentui-new.so");

    loadRenderLibWith(options);
    expect(loaded).toEqual([cached]);
    expect(readFileSync(cached, "utf8")).toBe(LIBRARY);

    // Later launches load the copy as it is.
    const written = statSync(cached).ino;
    loadRenderLibWith(options);
    expect(statSync(cached).ino).toBe(written);

    // A copy cut short is written again.
    writeFileSync(cached, "binary");
    loadRenderLibWith(options);
    expect(readFileSync(cached, "utf8")).toBe(LIBRARY);

    // An upgrade's library has another name; the old copy goes.
    const upgraded = join(options.embeddedPath!, "..", "libopentui-next.so");
    writeFileSync(upgraded, `${LIBRARY}, next version`);
    loadRenderLibWith({ ...options, embeddedPath: upgraded });
    expect(readdirSync(options.cacheDir)).toEqual(["libopentui-next.so"]);
  });

  test("a noexec or full temp folder: the copies Bun wrote this launch are removed, nothing else", () => {
    const { options, loaded } = setup(`Failed to open library "/tmp/.fff9-00000001.so": failed to map segment from shared object`);
    const copy = (name: string, contents: string) => {
      const path = join(options.tempDir, name);
      writeFileSync(path, contents);
      return path;
    };
    const thisLaunch = [
      copy(".fff965fcfbf3f7ef-00000000.so", LIBRARY),
      copy(".fff965fcfbfbfff9-00000001.so", LIBRARY),
      // Cut off by a full folder.
      copy(".fff965fcfbfbfff8-00000002.so", LIBRARY.slice(0, 6)),
    ];
    const earlierLaunch = copy(".fff965fcfbfbfffa-00000000.so", LIBRARY);
    utimesSync(earlierLaunch, new Date(Date.now() - 3_600_000), new Date(Date.now() - 3_600_000));
    const anotherLibrary = copy(".fff965fcfbfbfffb-00000000.so", `${LIBRARY} and then some`);
    const notBuns = copy("libopentui.so", LIBRARY);

    loadRenderLibWith(options);
    expect(loaded).toEqual([join(options.cacheDir, "libopentui-new.so")]);
    expect(thisLaunch.filter(existsSync)).toEqual([]);
    expect([earlierLaunch, anotherLibrary, notBuns].filter(existsSync)).toHaveLength(3);
  });

  test("loaded from the temp folder: the copy this process mapped is removed", () => {
    const { options, loaded } = setup(null);
    const mapped = join(options.tempDir, ".fff965fedfbbf3fe-00000000.so");
    const unrelated = join(options.tempDir, "libother.so");
    writeFileSync(mapped, LIBRARY);
    writeFileSync(unrelated, LIBRARY);
    const maps = [
      `7f0a1c000000-7f0a1c200000 r--p 00000000 00:2a 1234 ${mapped}`,
      `7f0a1c200000-7f0a1c600000 r-xp 00200000 00:2a 1234 ${mapped}`,
      `7f0a1d000000-7f0a1d100000 r-xp 00000000 00:2a 1235 ${unrelated}`,
      "7f0a1e000000-7f0a1e021000 rw-p 00000000 00:00 0 [heap]",
    ].join("\n");

    loadRenderLibWith({ ...options, readMaps: () => maps });
    expect(loaded).toEqual([undefined]);
    expect(existsSync(mapped)).toBe(false);
    expect(existsSync(unrelated)).toBe(true);
    expect(existsSync(options.cacheDir)).toBe(false);
  });

  test("both folders failing ends in one line naming the temp folder; a library that loads nowhere fails later as before", () => {
    const { root, options } = setup();
    // A cache folder that cannot be created, even as root.
    writeFileSync(join(root, "file"), "");
    const blocked = { ...options, cacheDir: join(root, "file", "native-cache") };
    expect(() => loadRenderLibWith(blocked)).toThrow(RenderLibUnavailableError);
    expect(() => loadRenderLibWith(blocked)).toThrow(`the temp folder ${options.tempDir} nor`);

    const missingSymbol = setup("Error relocating /tmp/.fff9-00000000.so: getcontext: symbol not found");
    expect(() => loadRenderLibWith({ ...missingSymbol.options, cacheDir: blocked.cacheDir })).not.toThrow();

    // Run from a package or a checkout: nothing to copy, nothing written.
    const fromPackage = setup();
    expect(() => loadRenderLibWith({ ...fromPackage.options, embeddedPath: null })).not.toThrow();
    expect(existsSync(fromPackage.options.cacheDir)).toBe(false);
  });
});

// Text another person or a server wrote (a chat message, a headline, a share's
// title) is drawn through these. An OSC 52 clipboard write or a screen clear
// inside it must reach the terminal as text, never as a sequence it runs.
describe("terminal text", () => {
  test("no ESC, BEL or one-byte CSI reaches a cell from content, styled chunks or children; breaks, tabs and wide characters stay", () => {
    const dirty = "before\u001b]52;c;Zm9v\u0007mid\u001b[2Jafter\u009b2J";
    const clean = "before]52;c;Zm9vmid[2Jafter2J";
    expect(mapTextContent(dirty)).toBe(clean);

    const styled = mapTextContent(new StyledText([{ text: dirty, fg: "#ff0000" }, { text: "ok" }])) as { chunks: Array<{ text: string }> };
    expect(styled.chunks.map((chunk) => chunk.text)).toEqual([clean, "ok"]);

    const element = { type: "span", props: {} };
    expect(plainTextChildren(["by ", dirty, element, ["nested ", dirty]] as never)).toEqual(["by ", clean, element, ["nested ", clean]]);
    const untouched = ["a", "b"];
    expect(plainTextChildren(untouched)).toBe(untouched);

    expect(mapTextContent("日本 🚀\ttab\nnext line")).toBe("日本 🚀\ttab\nnext line");
  });
});

// Plugins tell the desktop app from the terminal by whether there is a
// `window`. A stand-in one left by the renderer passes that check, and the
// plugin's pane then fails on the DOM calls it makes (window.addEventListener).
describe("terminal globals", () => {
  test("a renderer leaves no window where there was none", async () => {
    const global = globalThis as { window?: unknown };
    const had = "window" in global;
    const kept = global.window;
    delete global.window;
    const { renderer } = await createTestRenderer({ width: 10, height: 2 });
    try {
      expect("window" in globalThis).toBe(false);
    } finally {
      renderer.destroy();
      if (had) global.window = kept;
    }
  });
});

// The heat map's List selector opened its choices in a dialog at the foot of the screen, away from the control
// clicked, and a second click on the control closed it. A select opened by a click opens beside that click.
describe("terminal dialogs opened from a control", () => {
  test("sit under the click, above it near the screen's foot, and centred where neither side has room", () => {
    const screen = { width: 120, height: 40 };
    expect(anchoredDialogPlacement({ x: 30, y: 5 }, screen, 40)).toEqual({ left: 30, top: 6, maxHeight: 33 });
    expect(anchoredDialogPlacement({ x: 100, y: 34 }, screen, 40)).toEqual({ left: 80, bottom: 6, maxHeight: 33 });
    expect(anchoredDialogPlacement({ x: 10, y: 5 }, { width: 120, height: 12 }, 40)).toBeNull();
    expect(anchoredDialogPlacement(undefined, screen, 40)).toBeNull();
    // A key press names no cell: its dialog stays centred.
    expect(dialogAnchorOf({ x: 12, y: 3, button: 0 })).toEqual({ x: 12, y: 3 });
    expect(dialogAnchorOf({ name: "return" })).toBeNull();
    expect(dialogAnchorOf(undefined)).toBeNull();
  });
});
