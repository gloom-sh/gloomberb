/// <reference lib="dom" />

import { setScreenshotWatermarkVisible } from "../../../utils/screenshot-watermark";

/** How long the watermark stays after the last screenshot signal. */
const SCREENSHOT_WATERMARK_LINGER_MS = 10_000;

/** Grace after the window regains focus. */
const REFOCUS_GRACE_MS = 1_500;

type ScreenshotKeySignal = "show" | "hide" | "keep";

type ScreenshotKeyEventLike = Pick<KeyboardEvent, "key" | "metaKey" | "shiftKey">;

const MODIFIER_KEYS = new Set(["Alt", "AltGraph", "Control", "Fn", "Hyper", "Meta", "OS", "Shift", "Super"]);

/** Classify a keydown. */
function screenshotKeySignal(event: ScreenshotKeyEventLike): ScreenshotKeySignal {
  if (event.key === "PrintScreen" || event.key === "Snapshot") return "show";
  if (MODIFIER_KEYS.has(event.key)) {
    return event.metaKey && event.shiftKey ? "show" : "keep";
  }
  return "hide";
}

export function installScreenshotWatermark(target: Window = window): () => void {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let visible = false;
  let blurredWhileVisible = false;

  const clearTimer = () => {
    if (timer !== null) clearTimeout(timer);
    timer = null;
  };
  const hide = () => {
    clearTimer();
    visible = false;
    blurredWhileVisible = false;
    setScreenshotWatermarkVisible(false);
  };
  const hideAfter = (ms: number) => {
    clearTimer();
    timer = setTimeout(hide, ms);
  };
  const show = () => {
    visible = true;
    setScreenshotWatermarkVisible(true);
    hideAfter(SCREENSHOT_WATERMARK_LINGER_MS);
  };

  const onKeyDown = (event: KeyboardEvent) => {
    const signal = screenshotKeySignal(event);
    if (signal === "show") show();
    else if (signal === "hide") hide();
  };
  const onKeyUp = (event: KeyboardEvent) => {
    // Print Screen on Windows often only surfaces as keyup.
    if (screenshotKeySignal(event) === "show" && !MODIFIER_KEYS.has(event.key)) show();
  };
  // Pointer input means the user is back in the app; system capture overlays
  // keep their own mouse events.
  const onPointer = () => hide();
  // A capture app stealing focus is the screenshot in progress: hold the mark
  // for as long as it keeps focus, then let it fade once we are back.
  const onBlur = () => {
    if (!visible) return;
    blurredWhileVisible = true;
    clearTimer();
  };
  const onFocus = () => {
    if (blurredWhileVisible) hideAfter(REFOCUS_GRACE_MS);
  };

  target.addEventListener("keydown", onKeyDown, true);
  target.addEventListener("keyup", onKeyUp, true);
  target.addEventListener("mousedown", onPointer, true);
  target.addEventListener("wheel", onPointer, { capture: true, passive: true });
  target.addEventListener("blur", onBlur);
  target.addEventListener("focus", onFocus);
  return () => {
    hide();
    target.removeEventListener("keydown", onKeyDown, true);
    target.removeEventListener("keyup", onKeyUp, true);
    target.removeEventListener("mousedown", onPointer, true);
    target.removeEventListener("wheel", onPointer, { capture: true } as EventListenerOptions);
    target.removeEventListener("blur", onBlur);
    target.removeEventListener("focus", onFocus);
  };
}
