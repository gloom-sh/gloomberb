/** @jsxImportSource react */
import { afterEach, expect, mock, test } from "bun:test";
import { Window } from "happy-dom";
import { act, createRef, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { MediaSurfaceHandle } from "../../../ui/host";
import { WebMediaSurface } from "./media-surface";

const origin = "https://www.youtube.com";
const source = `${origin}/embed/abcdefghijk?autoplay=1&mute=1`;

let activeCleanup: (() => Promise<void>) | null = null;
afterEach(async () => {
  await activeCleanup?.();
  activeCleanup = null;
});

async function embed(locationUrl: string) {
  const testWindow = new Window({ url: locationUrl });
  testWindow.happyDOM.settings.disableIframePageLoading = true;
  const prev = {
    window: globalThis.window,
    document: globalThis.document,
    HTMLElement: globalThis.HTMLElement,
    Node: globalThis.Node,
    IS_REACT_ACT_ENVIRONMENT: (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT,
  };
  Object.assign(globalThis, {
    window: testWindow,
    document: testWindow.document,
    HTMLElement: testWindow.HTMLElement,
    Node: testWindow.Node,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  const container = testWindow.document.createElement("div");
  testWindow.document.body.appendChild(container);
  let root: Root | null = null;
  activeCleanup = async () => {
    if (root) await act(async () => root!.unmount());
    await testWindow.happyDOM.close();
    Object.assign(globalThis, prev);
  };

  const states: string[] = [];
  const onError = mock();
  const media = createRef<MediaSurfaceHandle>();
  function Harness() {
    const [src] = useState(source);
    return (
      <WebMediaSurface
        src={src}
        autoPlay
        muted
        mediaHandleRef={media}
        onPlaybackStateChange={(state) => states.push(state)}
        onError={onError}
      >
        <a href="https://www.youtube.com/watch?v=abcdefghijk">Open in browser</a>
      </WebMediaSurface>
    );
  }
  await act(async () => {
    root = createRoot(container as unknown as Element);
    root.render(<Harness />);
  });
  const frame = container.querySelector("iframe")!;
  const postMessage = mock<(message: string, targetOrigin: string) => void>();
  const frameWindow = { postMessage } as unknown as typeof testWindow;
  Object.defineProperty(frame, "contentWindow", { value: frameWindow });
  const send = (
    event: string,
    info?: unknown,
    from = frameWindow,
    eventOrigin = origin,
    id = "gloom-media",
  ) =>
    act(async () => {
      testWindow.dispatchEvent(
        new testWindow.MessageEvent("message", {
          data: JSON.stringify({ event, info, id, channel: "widget" }),
          origin: eventOrigin,
          source: from,
        }),
      );
    });
  return { frame, postMessage, send, testWindow, get media() { return media.current!; }, pane: container, states };
}

test("desktop playback accepts the HTTPS bridge only from the current frame with the player id", async () => {
  const { frame, media, pane, states, send, postMessage, testWindow } = await embed("views://mainview/index.html");
  const bridge = "https://gloom.sh";
  expect(frame.src).toBe(`${bridge}/embed/tv/abcdefghijk?autoplay=1&mute=1`);
  expect(frame.getAttribute("sandbox")).toBe("allow-scripts allow-same-origin");
  await send("onStateChange", 1);
  await send("onStateChange", 1, testWindow, bridge);
  await send("onStateChange", 1, undefined, bridge, "wrong-player");
  expect(states).toEqual(["loading"]);
  await send("onReady", undefined, undefined, bridge);
  await send("onStateChange", 1, undefined, bridge);
  await act(async () => media.toggle());
  const [message, target] = postMessage.mock.calls.at(-1)!;
  expect(target).toBe(bridge);
  expect(JSON.parse(message)).toMatchObject({ func: "pauseVideo", id: "gloom-media", channel: "widget" });
  await send("onStateChange", 2, undefined, bridge);
  await send("onError", 153, undefined, bridge);
  expect(states).toEqual(["loading", "playing", "paused", "error"]);
  expect(pane.querySelector("a")?.textContent).toBe("Open in browser");
});
