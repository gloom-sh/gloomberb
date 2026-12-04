/** The desktop app is Gloom. */
export const DESKTOP_APP_NAME = "Gloom";
export const LEGACY_DESKTOP_APP_NAME = "Gloomberb";

/** Kept through the rename. */
export const DESKTOP_APP_IDENTIFIER = "com.vincelwt.gloomberb";

/** The identifiers a build of this app carries: the one above, and the one a later release moves to. */
export const DESKTOP_APP_IDENTIFIERS: readonly string[] = [DESKTOP_APP_IDENTIFIER, "sh.gloom.desktop"];

/** Whether `identifier` is one a build of this app carries. */
export function isDesktopAppIdentifier(identifier: string | null | undefined): boolean {
  return !!identifier && DESKTOP_APP_IDENTIFIERS.includes(identifier);
}
