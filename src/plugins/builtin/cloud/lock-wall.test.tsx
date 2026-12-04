import { afterEach, expect, setSystemTime, test } from "bun:test";
import { act, useState } from "react";
import { createOpenTuiTestHarness } from "../../../renderers/opentui/test-utils";
import { PaneInViewProvider } from "../../../state/app/activity";
import { createTestDataProvider } from "../../../test-support/data-provider";
import { createTestPluginRuntime } from "../../../test-support/plugin-runtime";
import type { DataProvider } from "../../../types/data-provider";
import { PluginRenderProvider } from "../../runtime";
import { useLockWall } from "./lock-wall";
import type { ProLock } from "../shared/pro-lock-note";

const tui = createOpenTuiTestHarness({ width: 20, height: 2 });
afterEach(() => { setSystemTime(); });

const LINE = "Free: EVT lists earnings dates.";
const NONE = "ALL:ASX has nothing here.";

/** A lock with one checked route, whose check the test answers, and every ask it was given. */
function lockFixture() {
  const state = { asks: 0, answer: (async () => true) as () => Promise<boolean | null> };
  const lock: ProLock = {
    token: "TEST", does: "it tests", shows: "it",
    free: [{ text: () => "", wall: () => "EVT lists earnings dates", answers: () => { state.asks += 1; return state.answer(); } }],
    noneFor: (ticker) => `${ticker} has nothing here.`,
  };
  return { lock, state };
}

interface StageProps {
  lock: ProLock;
  symbol: string;
  /** The pane is on screen. */
  inView: boolean;
  marketData: DataProvider | null;
  /** A new instance is a wall mounted anew, as a tab switched back to is. */
  instance: number;
  /** Draws the same wall again. */
  draw: number;
}

/** What each draw of the wall showed, and a way to draw it again with other props without mounting it anew. */
async function mountWall(initial: Pick<StageProps, "lock"> & Partial<StageProps>) {
  const seen: string[] = [];
  let update: (next: Partial<StageProps>) => void = () => {};
  function Probe({ lock, symbol }: Pick<StageProps, "lock" | "symbol">) {
    const wall = useLockWall(lock, "sign-in", symbol);
    seen.push(wall.pending ? "loading" : wall.none ?? wall.free ?? "wall");
    return null;
  }
  function Stage() {
    const [props, setProps] = useState<StageProps>({ symbol: "ALL:ASX", inView: true, marketData: createTestDataProvider(), instance: 0, draw: 0, ...initial });
    update = (next) => setProps((was) => ({ ...was, ...next }));
    return (
      <PluginRenderProvider pluginId="test" runtime={createTestPluginRuntime({ getMarketData: () => props.marketData })}>
        <PaneInViewProvider value={props.inView}>
          <Probe key={props.instance} lock={props.lock} symbol={props.symbol} />
        </PaneInViewProvider>
      </PluginRenderProvider>
    );
  }
  await tui.render(<Stage />);
  /** Lets asks out and their answers land, until `done` or for a few turns more than any ask takes. */
  const settle = async (done: () => boolean = () => false) => {
    for (let turn = 0; turn < 25 && !done(); turn += 1) await act(async () => { await Bun.sleep(1); });
  };
  const redraw = async (next: Partial<StageProps>) => {
    await act(async () => { update(next); });
    await settle();
  };
  return { seen, settle, redraw, last: () => seen.at(-1) };
}

test("a wall waits for its lock's first answer, hidden asks nothing, and asks a failing route three times at most", async () => {
  // Hidden, the wall asks nothing; shown, it waits for the answer and then says it.
  const { lock, state } = lockFixture();
  let answer: (has: boolean) => void = () => {};
  state.answer = () => new Promise((resolve) => { answer = resolve; });
  const wall = await mountWall({ lock, inView: false });
  await wall.settle();
  expect([state.asks, wall.last()]).toEqual([0, "loading"]);
  await wall.redraw({ inView: true });
  expect([state.asks, wall.last()]).toEqual([1, "loading"]);
  await act(async () => { answer(true); });
  await wall.settle(() => wall.last() === LINE);
  expect([state.asks, wall.last()]).toEqual([1, LINE]);
  expect(new Set(wall.seen)).toEqual(new Set(["loading", LINE]));

  // A route that cannot be read: the wall stands as it was after the first ask, and asks twice more behind it.
  const failing = lockFixture();
  failing.state.answer = async () => { throw new Error("offline"); };
  const unread = await mountWall({ lock: failing.lock });
  await unread.settle(() => failing.state.asks >= 3);
  await unread.settle();
  expect([failing.state.asks, unread.last()]).toEqual([3, "wall"]);
  expect(unread.seen.indexOf("wall")).toBe(unread.seen.lastIndexOf("loading") + 1);
  // The service back, a wall drawn anew asks again and is told there is nothing to read.
  failing.state.answer = async () => false;
  await unread.redraw({ instance: 1 });
  expect([failing.state.asks, unread.last()]).toEqual([4, NONE]);
});

test("a wall that has shown its answer never goes back to loading: not when the answer runs out, nor when market data comes late", async () => {
  const { lock, state } = lockFixture();
  const first = await mountWall({ lock });
  await first.settle(() => first.last() === LINE);
  expect(state.asks).toBe(1);

  // Mounted anew it draws from the kept answer at once, asking nothing.
  first.seen.length = 0;
  await first.redraw({ instance: 1 });
  expect([state.asks, new Set(first.seen)]).toEqual([1, new Set([LINE])]);

  // The answer runs out and the pane draws again: the line stays while the route is asked behind it.
  setSystemTime(new Date(Date.now() + 6 * 60_000));
  await first.redraw({ draw: 1 });
  expect([state.asks, new Set(first.seen)]).toEqual([2, new Set([LINE])]);

  // It runs out again with the route unreadable: asked three times, and what a whole answer said stays.
  state.answer = async () => { throw new Error("offline"); };
  setSystemTime(new Date(Date.now() + 6 * 60_000));
  await first.redraw({ draw: 2 });
  await first.settle();
  expect([state.asks, new Set(first.seen)]).toEqual([5, new Set([LINE])]);

  // With no market data yet the wall stands as it is; when some arrives, the answer replaces it with no wait between.
  const late = lockFixture();
  late.state.answer = async () => false;
  const wall = await mountWall({ lock: late.lock, marketData: null });
  await wall.settle();
  expect([late.state.asks, new Set(wall.seen)]).toEqual([0, new Set(["wall"])]);
  await wall.redraw({ marketData: createTestDataProvider() });
  expect([late.state.asks, wall.last()]).toEqual([1, NONE]);
  expect(wall.seen).not.toContain("loading");
});
