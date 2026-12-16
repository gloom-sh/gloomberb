import { createServer } from "node:net";
import { dirname, join } from "node:path";
import { isGloomberbDeepLink } from "./deep-link-inbox";

/** One UTF-8 URL per connection. Acknowledge only after the inbox takes it. */
export function listenForWindowsLinks(pipe: string, receive: (url: string) => void) {
  const server = createServer((socket) => {
    let line = "";
    socket.setTimeout(10_000, () => socket.destroy());
    socket.on("error", () => socket.destroy());
    socket.setEncoding("utf8");
    socket.on("data", function read(chunk: string) {
      line += chunk;
      // Windows limits a command line to 32,767 UTF-16 code units.
      if (line.length > 32_768) return socket.destroy();
      if (!line.includes("\n")) return;
      socket.off("data", read);
      const url = line.slice(0, -1);
      if (!line.endsWith("\n") || /[\r\n]/.test(url) || !isGloomberbDeepLink(url)) return socket.destroy();
      receive(url);
      socket.end(Buffer.from([1]));
    });
  });
  server.on("error", (error) => console.error("[desktop] could not listen for Windows links", error));
  return server.listen(pipe).unref();
}

export function startWindowsDeepLinks(receive: (url: string) => void): void {
  const launcher = process.env.ELECTROBUN_LAUNCHER_PID;
  if (!launcher || !/^\d+$/.test(launcher)) return;
  listenForWindowsLinks(`\\\\.\\pipe\\gloom-url-${launcher}`, receive);

  // The launcher has just bootstrapped the uninstall entry, if needed.
  const relay = join(dirname(process.execPath), "gloom-url.exe");
  const child = Bun.spawn([relay, "--register"], { windowsHide: true, stdio: ["ignore", "ignore", "inherit"] });
  void child.exited.then((code) => {
    if (code !== 0) console.error(`[desktop] URL registration exited with ${code}`);
  }).catch((error) => console.error("[desktop] URL registration failed", error));
}
