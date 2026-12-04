/** Scheme validation for links handed to the operating system. */
export function safeExternalUrl(value: string | null | undefined): string | null {
  if (typeof value !== "string" || !value.trim()) return null;
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    // Intentional ignore: Malformed URLs are rejected by this validator.
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  return parsed.toString();
}

/**
 * The command that hands an http(s) link to the system's own opener, with the link as the last
 * argument, or null for any other link.
 */
export function systemOpenCommand(rawUrl: string, platform: NodeJS.Platform): string[] | null {
  const url = safeExternalUrl(rawUrl);
  if (!url) return null;
  if (platform === "darwin") return ["open", url];
  if (platform === "win32") return ["rundll32.exe", "url.dll,FileProtocolHandler", url];
  return ["xdg-open", url];
}
