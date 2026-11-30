import { describe, expect, test } from "bun:test";
import { arrangementKey, type DesktopDisplay, type Rect } from "./geometry";
import { MAIN_WINDOW_ID, emptyScreenSetup, placementFor } from "./screen-setup";
import { DesktopWindowController } from "./window-controller";
import type { DesktopWindowHost, NativeWindowEvent, NativeWindowState, OpenWindowSpec } from "./window-host";

/** A shell in memory: windows are frames and flags, and the system's own moves are `move`. */
class FakeHost implements DesktopWindowHost {
  canPlaceWindows = true;
  canFullscreen = true;
  readonly windows = new Map<string, NativeWindowState>();
  private readonly displayListeners = new Set<(displays: DesktopDisplay[]) => void>();
  private readonly windowListeners = new Set<(event: NativeWindowEvent) => void>();

  constructor(public displays: DesktopDisplay[]) {}

  listDisplays() { return this.displays; }
  openWindow(spec: OpenWindowSpec) {
    this.windows.set(spec.id, { frame: spec.frame, maximized: false, fullscreen: false, minimized: false });
  }
  closeWindow(id: string) { this.windows.delete(id); }
  hasWindow(id: string) { return this.windows.has(id); }
  getWindowState(id: string) {
    const window = this.windows.get(id);
    return window ? { ...window } : null;
  }
  setFrame(id: string, frame: Rect) { this.update(id, { frame }); }
  setMaximized(id: string, maximized: boolean) { this.update(id, { maximized }); }
  setFullscreen(id: string, fullscreen: boolean) { this.update(id, { fullscreen }); }
  setTitle() {}
  focusWindow() {}
  onDisplaysChanged(listener: (displays: DesktopDisplay[]) => void) {
    this.displayListeners.add(listener);
    return () => { this.displayListeners.delete(listener); };
  }
  onWindowEvent(listener: (event: NativeWindowEvent) => void) {
    this.windowListeners.add(listener);
    return () => { this.windowListeners.delete(listener); };
  }

  /** The shell noticed the displays changed (it polls them). */
  setDisplays(displays: DesktopDisplay[]) {
    this.displays = displays;
    for (const listener of this.displayListeners) listener(displays);
  }

  /** The person or the system moved a window, or changed its mode. */
  move(id: string, frame: Rect, flags: Partial<NativeWindowState> = {}) {
    this.update(id, { frame, ...flags });
  }

  private update(id: string, change: Partial<NativeWindowState>) {
    const window = this.windows.get(id);
    if (!window) return;
    Object.assign(window, change);
    for (const listener of this.windowListeners) listener({ type: "frame", id });
  }
}

function display(id: string, bounds: Rect, primary = false): DesktopDisplay {
  return { id, bounds, workArea: { ...bounds, y: bounds.y + 25, height: bounds.height - 25 }, scaleFactor: 2, primary };
}

const LAPTOP = display("1", { x: 0, y: 0, width: 1512, height: 982 }, true);
const EXTERNAL = display("2", { x: 1512, y: 0, width: 2560, height: 1440 });
const WINDOWED = { x: 100, y: 100, width: 1200, height: 800 };
const LAPTOP_ZOOMED = { x: 0, y: 25, width: 1512, height: 957 };
/** Ten minutes asleep: no timer ran, the clock moved on. */
const SLEEP_MS = 10 * 60_000;

function setup(host: FakeHost) {
  const store = { current: emptyScreenSetup() };
  const timers = new Map<number, { at: number; run: () => void }>();
  let nextTimer = 1;
  const clock = { now: 1_000 };
  const controller = new DesktopWindowController({
    host,
    store: { load: () => store.current, save: (next) => { store.current = next; } },
    minSize: { width: 640, height: 400 },
    defaultMainFrame: WINDOWED,
    now: () => clock.now,
    setTimer: (run, ms) => {
      timers.set(nextTimer, { at: clock.now + ms, run });
      return nextTimer++;
    },
    clearTimer: (handle) => { timers.delete(handle as number); },
  });
  /** The clock runs `ms` awake, and the timers with it. */
  const awake = (ms = 6_000) => {
    const end = clock.now + ms;
    while (clock.now < end) {
      clock.now = Math.min(end, clock.now + 100);
      for (const [id, timer] of [...timers]) {
        if (timer.at > clock.now || !timers.has(id)) continue;
        timers.delete(id);
        timer.run();
      }
    }
  };
  return { controller, store, clock, awake };
}

describe("desktop window controller after a sleep", () => {
  test("a maximized window the system takes out of maximized on waking is maximized again, and stays saved as maximized", () => {
    const host = new FakeHost([LAPTOP]);
    const { controller, store, clock, awake } = setup(host);
    controller.openWindow(MAIN_WINDOW_ID);
    host.move(MAIN_WINDOW_ID, LAPTOP_ZOOMED, { maximized: true });
    awake();
    expect(placementFor(store.current, arrangementKey([LAPTOP]), MAIN_WINDOW_ID)?.maximized).toBe(true);

    clock.now += SLEEP_MS;
    // Waking, the system lays the window out again as a plain window of its own size.
    host.move(MAIN_WINDOW_ID, { x: 40, y: 60, width: 1400, height: 880 }, { maximized: false });
    awake();

    const window = host.windows.get(MAIN_WINDOW_ID)!;
    expect(window.maximized).toBe(true);
    const saved = placementFor(store.current, arrangementKey([LAPTOP]), MAIN_WINDOW_ID)!;
    expect(saved.maximized).toBe(true);
    // A restore still returns to the frame the person left, not the one the system gave it.
    expect(saved.frame).toEqual(WINDOWED);

    // Awake, the person's own restore is theirs to keep.
    host.move(MAIN_WINDOW_ID, WINDOWED, { maximized: false });
    awake();
    expect(host.windows.get(MAIN_WINDOW_ID)!.maximized).toBe(false);
    expect(placementFor(store.current, arrangementKey([LAPTOP]), MAIN_WINDOW_ID)?.maximized).toBe(false);
  });

  test("a full screen window whose display was gone on waking folds onto the one left, still full screen, and goes back with its display", () => {
    const host = new FakeHost([LAPTOP, EXTERNAL]);
    const { controller, clock, awake } = setup(host);
    controller.openWindow(MAIN_WINDOW_ID);
    host.move(MAIN_WINDOW_ID, { x: 1700, y: 100, width: 1600, height: 900 });
    awake();
    host.move(MAIN_WINDOW_ID, EXTERNAL.bounds, { fullscreen: true });
    awake();

    clock.now += SLEEP_MS;
    // The external display has not come back yet; the system already moved the window off it, out of full screen.
    host.displays = [LAPTOP];
    host.move(MAIN_WINDOW_ID, { x: 200, y: 100, width: 1200, height: 800 }, { fullscreen: false });
    awake();
    const folded = host.windows.get(MAIN_WINDOW_ID)!;
    expect(folded.fullscreen).toBe(true);
    expect(folded.frame.x + folded.frame.width).toBeLessThanOrEqual(LAPTOP.bounds.width);

    host.setDisplays([LAPTOP, EXTERNAL]);
    awake();
    const back = host.windows.get(MAIN_WINDOW_ID)!;
    expect(back.fullscreen).toBe(true);
    expect(back.frame.x).toBeGreaterThanOrEqual(EXTERNAL.bounds.x);
  });

  test("awake, a display unplugged after the system took the window out of maximized folds it maximized", () => {
    const host = new FakeHost([LAPTOP, EXTERNAL]);
    const { controller, awake } = setup(host);
    controller.openWindow(MAIN_WINDOW_ID);
    host.move(MAIN_WINDOW_ID, { x: 1700, y: 100, width: 1600, height: 900 });
    awake();
    host.move(MAIN_WINDOW_ID, { x: 1512, y: 25, width: 2560, height: 1415 }, { maximized: true });
    awake();

    // The system moves the window off the display before the shell reports it gone.
    host.displays = [LAPTOP];
    host.move(MAIN_WINDOW_ID, { x: 300, y: 100, width: 1000, height: 700 }, { maximized: false });
    awake();
    expect(host.windows.get(MAIN_WINDOW_ID)!.maximized).toBe(true);
  });
});
