import { afterAll, describe, expect, test } from "bun:test";
import { CString, dlopen, FFIType, JSCallback, suffix, type Pointer } from "bun:ffi";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join, resolve } from "path";
import { buildDesktopApplicationMenu } from "./application-menu";
import { applicationMenuCommand } from "./application-menu/click";

const RELAY = resolve(import.meta.dir, "..", "native", "url-open-relay.c");

/** Hands a handler its string the way AppKit does: once the handler is back, the memory is something else's. */
const NATIVE_CALLER = `
#include <stdint.h>
#include <stdio.h>
#include <string.h>
static char text[256];
static void set(const char *value) { snprintf(text, sizeof text, "%s", value); }
static void reuse(void) { memset(text, '#', sizeof text - 1); }
void click_item(void (*handler)(uint32_t, const char *), const char *action) { set(action); handler(0, text); reuse(); }
void open_url(void (*handler)(const char *), const char *url) { set(url); handler(text); reuse(); }
`;

const dir = mkdtempSync(join(tmpdir(), "gloomberb-menu-relay-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** The relay ships on macOS only, but any C compiler builds it. CI has one, so there it never skips. */
const canBuildRelay = process.platform !== "win32" && (Bun.which("cc") !== null || !!process.env.CI);

describe("a click in a native menu", () => {
  test.skipIf(!canBuildRelay)("reaches JavaScript whole when it is read after the native side let its text go", async () => {
    const caller = join(dir, "caller.c");
    const library = join(dir, `relay.${suffix}`);
    writeFileSync(caller, NATIVE_CALLER);
    const built = Bun.spawnSync(["cc", "-shared", "-fPIC", "-o", library, RELAY, caller], { stderr: "pipe" });
    expect(built.exitCode, built.stderr.toString()).toBe(0);

    const { symbols: native } = dlopen(library, {
      url_open_relay_set_target: { args: [FFIType.function], returns: FFIType.void },
      url_open_relay_handler_address: { args: [], returns: FFIType.ptr },
      menu_click_relay_set_targets: { args: [FFIType.function, FFIType.function], returns: FFIType.void },
      application_menu_relay_handler_address: { args: [], returns: FFIType.ptr },
      context_menu_relay_handler_address: { args: [], returns: FFIType.ptr },
      url_open_relay_free: { args: [FFIType.ptr], returns: FFIType.void },
      click_item: { args: [FFIType.ptr, FFIType.cstring], returns: FFIType.void },
      open_url: { args: [FFIType.ptr, FFIType.cstring], returns: FFIType.void },
    });
    const received: string[] = [];
    const all = Promise.withResolvers<void>();
    const take = (from: string, copy: Pointer) => {
      received.push(`${from} ${new CString(copy)}`);
      native.url_open_relay_free(copy);
      if (received.length === 4) all.resolve();
    };
    const menuTarget = (from: string) => new JSCallback((_id: number, copy: Pointer) => take(from, copy),
      { args: [FFIType.u32, FFIType.ptr], returns: FFIType.void, threadsafe: true });
    const targets = [menuTarget("menu bar"), menuTarget("context menu"),
      new JSCallback((copy: Pointer) => take("link", copy), { args: [FFIType.ptr], returns: FFIType.void, threadsafe: true })];
    native.menu_click_relay_set_targets(targets[0]!, targets[1]!);
    native.url_open_relay_set_target(targets[2]!);

    // The callbacks wait for this turn to end, as they do while the app's thread waits on the one an open menu holds.
    const text = (value: string) => Buffer.from(`${value}\0`);
    native.click_item(native.context_menu_relay_handler_address()!, text("watchlist:move-down"));
    native.click_item(native.context_menu_relay_handler_address()!, text("watchlist:move-up"));
    native.click_item(native.application_menu_relay_handler_address()!, text("quit"));
    native.open_url(native.url_open_relay_handler_address()!, text("gloomberb://ticker/AAPL"));
    expect(received).toEqual([]);
    await all.promise;
    expect(received).toEqual([
      "context menu watchlist:move-down", "context menu watchlist:move-up", "menu bar quit", "link gloomberb://ticker/AAPL",
    ]);
    for (const target of targets) target.close();
  });

  test("runs a menu bar item's command every time, from its action alone", () => {
    const commands = buildDesktopApplicationMenu("darwin").flatMap((menu) => ("submenu" in menu && menu.submenu) || [])
      .flatMap((item) => ("action" in item && item.action ? [[item.label, item.action] as const] : []));
    // Electrobun hands over an item's `data` with its first click only.
    const commandOf = (action: string) => applicationMenuCommand({ data: { action, data: undefined } });
    for (const [label, action] of commands) expect(commandOf(action), label).not.toBeNull();
    expect(commandOf(new Map(commands).get("Change Theme...")!)).toEqual({ type: "open-command-bar", query: "TH " });
    expect(commandOf(new Map(commands).get("Quit Gloom")!)).toEqual({ type: "quit" });
    expect(commandOf("gloom.application-menu.select:%7Bquit")).toBeNull();
    expect(commandOf("gloom.context-menu.select:1:quit")).toBeNull();
  });
});
