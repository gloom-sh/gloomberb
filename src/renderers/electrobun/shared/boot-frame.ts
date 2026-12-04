/**
 * Where the main window's page finds the launch frame (dom/boot-frame.ts): the Bun process sets it in
 * the window's preload, before the page's own scripts run.
 */
export const DESKTOP_BOOT_FRAME_GLOBAL = "__gloomDesktopBootFrame";
