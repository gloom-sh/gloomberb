/** `js`, made to run only in the page of the webview it was sent to. */
export function scriptForWebview(webviewId: number, js: string): string {
  if (!Number.isSafeInteger(webviewId)) throw new Error(`Not a webview id: ${webviewId}`);
  return `if (window.__electrobunWebviewId === ${webviewId}) {\n${js}\n}`;
}
