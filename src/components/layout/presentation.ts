import { useAppSelector } from "../../state/app/context";
import { useUiCapabilities } from "../../ui";

/** Which app chrome is on screen. */
export function useAppChromeShown(): { header: boolean; statusBar: boolean } {
  const { titleBarOverlay = false, nativeWindowChrome = true } = useUiCapabilities();
  const windowTitleBar = titleBarOverlay && nativeWindowChrome;
  const presentation = useAppSelector((state) => state.config.presentationMode === true);
  const commandBarOpen = useAppSelector((state) => state.commandBarOpen);
  const statusBarVisible = useAppSelector((state) => state.statusBarVisible);
  return {
    header: !presentation || commandBarOpen || windowTitleBar,
    statusBar: statusBarVisible && !presentation,
  };
}
