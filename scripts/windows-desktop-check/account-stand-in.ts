import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { connect, createServer, type AddressInfo, type Socket } from "node:net";
import { join } from "node:path";

/**
 * A local stand-in for Gloom Cloud's accounts, for the steps that sign up: no
 * request of an app started with its `env` reaches the real service.
 *
 * The app's page always asks https://api.gloom.sh, through the app's own
 * process, so that process is given a proxy here: it hands that one host to a
 * TLS server on this machine, whose certificate is made for the run, and
 * refuses every other. What the process asks for itself comes over plain HTTP,
 * so a request that came through the proxy is known to be the page's.
 */

const API_HOST = "api.gloom.sh";

interface StandInRequest {
  at: number;
  method: string;
  path: string;
  /** Asked by the app's page, on the way its sign-up takes. */
  fromPage: boolean;
  body: Record<string, unknown> | null;
}

export interface AccountStandIn {
  /** What the app is started with. */
  env: Record<string, string>;
  requests: StandInRequest[];
  close(): Promise<void>;
}

/** A certificate for the API's host, signed by itself, that the app is told to trust. */
async function certificate(dir: string): Promise<{ cert: string; key: string }> {
  const openssl = Bun.which("openssl") ?? [
    "C:\\Program Files\\Git\\mingw64\\bin\\openssl.exe", "C:\\Program Files\\Git\\usr\\bin\\openssl.exe",
  ].find((path) => existsSync(path));
  if (!openssl) throw new Error("No openssl to make the stand-in's certificate with (Git for Windows brings one)");
  const config = join(dir, "openssl.cnf"), cert = join(dir, "cert.pem"), key = join(dir, "key.pem");
  await writeFile(config, [
    "[req]", "distinguished_name=name", "x509_extensions=extensions", "prompt=no",
    "[name]", `CN=${API_HOST}`,
    "[extensions]", "basicConstraints=critical,CA:TRUE", `subjectAltName=DNS:${API_HOST}`, "",
  ].join("\n"));
  const made = Bun.spawnSync([openssl, "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2", "-config", config, "-keyout", key, "-out", cert]);
  if (made.exitCode !== 0) throw new Error(`openssl made no certificate: ${made.stderr.toString().trim().slice(-300)}`);
  return { cert, key };
}

export async function startAccountStandIn(dir: string): Promise<AccountStandIn> {
  await mkdir(dir, { recursive: true });
  const { cert, key } = await certificate(dir);
  const requests: StandInRequest[] = [];
  const accounts = new Map<string, Record<string, unknown>>();

  const answer = (fromPage: boolean) => async (request: Request): Promise<Response> => {
    const path = new URL(request.url).pathname.replace(/^\/api(?=\/)/, "");
    const text = request.method === "GET" ? "" : await request.text();
    let body: Record<string, unknown> | null = null;
    try { body = JSON.parse(text); } catch { /* Not JSON: nothing the steps read. */ }
    requests.push({ at: Date.now(), method: request.method, path, fromPage, body });
    const token = request.headers.get("authorization")?.replace(/^Bearer /, "")
      ?? /session_token=([^;]+)/.exec(request.headers.get("cookie") ?? "")?.[1];
    const account = token ? accounts.get(decodeURIComponent(token)) : undefined;
    if (path === "/auth/sign-up/email") {
      const now = new Date().toISOString();
      const user = {
        id: `stand-in-${accounts.size + 1}`, email: body?.email, name: body?.name, username: body?.username,
        emailVerified: false, image: null, plan: "free", createdAt: now, updatedAt: now,
      };
      const session = `stand-in-session-${accounts.size + 1}`;
      accounts.set(session, user);
      return Response.json({ token: session, user }, {
        headers: { "set-cookie": `__Secure-gloomberb.session_token=${session}; Path=/; HttpOnly; Secure` },
      });
    }
    if (path === "/auth/get-session") {
      return Response.json(account
        ? { user: account, session: { id: "stand-in", userId: account.id, expiresAt: new Date(Date.now() + 86_400_000).toISOString() } }
        : null);
    }
    if (path === "/cloud/auth/send-verification") return Response.json({ sent: true });
    return Response.json({ message: "Not in the stand-in" }, { status: 404 });
  };

  const secure = Bun.serve({
    hostname: "127.0.0.1", port: 0, fetch: answer(true),
    tls: { cert: await readFile(cert, "utf8"), key: await readFile(key, "utf8") },
  });
  const plain = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: answer(false) });
  const sockets = new Set<Socket>();
  const track = (socket: Socket) => {
    sockets.add(socket);
    // An app that closes in the middle of a request resets its connections.
    socket.on("error", () => socket.destroy());
    socket.on("close", () => sockets.delete(socket));
    return socket;
  };
  const proxy = createServer((client) => {
    track(client).once("data", (head) => {
      if (!head.toString("latin1").startsWith(`CONNECT ${API_HOST}:443 `)) {
        client.end("HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n");
        return;
      }
      const server = track(connect(secure.port!, "127.0.0.1", () => {
        client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        client.pipe(server);
        server.pipe(client);
      }));
      client.on("close", () => server.destroy());
      server.on("close", () => client.destroy());
    });
  });
  await new Promise<void>((resolve, reject) => proxy.once("error", reject).listen(0, "127.0.0.1", resolve));

  return {
    env: {
      HTTPS_PROXY: `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`,
      NO_PROXY: "127.0.0.1,localhost",
      NODE_EXTRA_CA_CERTS: cert,
      GLOOMBERB_API_URL: `http://127.0.0.1:${plain.port}`,
    },
    requests,
    async close() {
      for (const socket of sockets) socket.destroy();
      proxy.close();
      await Promise.all([secure.stop(true), plain.stop(true)]);
    },
  };
}
