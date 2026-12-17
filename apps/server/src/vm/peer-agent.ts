import { maxUploadBytes } from "../gateway/attachments.ts";
import { quote, root, t3Port } from "./runtime.ts";

export const bundleUpload = /^\/api\/attachments\/upload\/[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/;
export const peerRequestBytes = 16 * 1024 * 1024;
export const bundleChunkBytes = 1024 * 1024;
export const bundleType = "application/x-git-bundle";

export function isBundleUpload(method: string, path: string, headers: Headers) {
  return method === "POST" && bundleUpload.test(path) && headers.get("content-type") === bundleType;
}

export const descriptor = "/.well-known/t3/environment";
export const publicPosts = new Set(["/oauth/mcp/register", "/oauth/mcp/decision", "/oauth/mcp/token", "/oauth/mcp/revoke"]);
export const reads = new Set(["/api/links/thread/stream", "/api/links/thread/item", "/api/links/thread/history"]);
export const posts = new Set(["/mcp", "/api/peer-link/client-pairing"]);
export const requestHeaders = ["accept", "content-type", "authorization", "mcp-session-id", "mcp-protocol-version", "t3-mode-limit", "t3-link-label", "t3-sender-thread"];
export const responseHeaders = ["content-type", "mcp-session-id", "mcp-protocol-version", "t3-link-expires-at"];
export const targetOrigin = "http://127.0.0.1:" + t3Port;

/**
 * One end of a directional link. The bridge dials this process over a T3 media tunnel.
 * Only the initial authenticated connection can control it. Losing that connection
 * ends the process, including any HTTP streams and the source's loopback listener.
 */
const agent = String.raw`
const fs = require("node:fs");
const net = require("node:net");
const http = require("node:http");
const { once } = require("node:events");
const { secret, proof, port, environmentId } = JSON.parse(fs.readFileSync(0, "utf8"));
const host = "127.0.0.1";
const limit = ${peerRequestBytes};
const isUpload = (method, path, type) => method === "POST" && ${bundleUpload}.test(path) && type === "${bundleType}";
const pending = new Map();
const exit = () => process.exit(0);
const startup = setTimeout(exit, 30000);
let next = 0;
function headers(input, names) {
  const result = {};
  for (const name of names) if (input[name] != null) result[name] = input[name];
  return result;
}
const server = net.createServer(socket => {
  socket.setTimeout(30000, () => socket.destroy());
  let connected = false;
  let buffer = "";
  function send(message) {
    if (socket.writableLength > 2 * limit) exit();
    return socket.write(JSON.stringify(message) + "\n");
  }
  async function receive(req, res) {
    if (pending.size >= 64 || req.headers.host !== host + ":" + port || req.headers.origin !== undefined ||
        !/^\/(?![\/\\])/.test(req.url) || !["GET", "POST"].includes(req.method)) return res.writeHead(403).end();
    const upload = isUpload(req.method, req.url, req.headers["content-type"]);
    const max = upload ? ${maxUploadBytes} : limit;
    if (Number(req.headers["content-length"]) > max) return res.writeHead(413).end();
    const id = ++next;
    pending.set(id, res);
    res.on("close", () => { if (pending.delete(id)) send({ id, cancel: true }); });
    const start = { id, path: req.url, method: req.method,
      headers: headers(req.headers, upload ? ["content-type"] : ${JSON.stringify(requestHeaders)}) };
    if (upload) send({ ...start, upload: true });
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      if (!pending.has(id)) return;
      size += chunk.length;
      if (size > max) return res.writeHead(413).end();
      if (!upload) chunks.push(chunk);
      else if (!send({ id, chunk: chunk.toString("base64") })) await once(socket, "drain");
    }
    if (pending.has(id)) send(upload ? { id, end: true } : { ...start, body: Buffer.concat(chunks).toString("base64") });
  }
  async function forward(message) {
    const { id, method, path, body } = message;
    const controller = new AbortController();
    const request = { abort: () => controller.abort() };
    pending.set(id, request);
    const { signal } = controller;
    try {
      const origin = "${targetOrigin}";
      const url = new URL(path, origin);
      const allowed = method === "GET" ? ${JSON.stringify([descriptor, ...reads])} : ${JSON.stringify([...publicPosts, ...posts])};
      const upload = isUpload(method, path, message.headers["content-type"]);
      // Destination only. The source listener's peer paths and headers stay unchanged.
      const upstream = ["GET", "POST", "DELETE"].includes(method) && /^\/mcp\/up\/[a-z][a-z0-9_-]{0,47}$/.test(path) &&
        /^Bearer [A-Za-z0-9_-]{43}$/.test(message.headers.authorization);
      if (url.origin !== origin || (!upstream && !upload && !allowed.includes(url.pathname))) throw Error();
      const info = await fetch(origin + "${descriptor}", { redirect: "error", signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]) });
      if (!info.ok || (await info.json()).environmentId !== environmentId) return send({ id, status: 403, end: true });
      const allowedHeaders = upstream ? ["accept", "content-type", "authorization", "last-event-id",
        ...Object.keys(message.headers).filter(name => name.startsWith("mcp-"))] : upload ? ["content-type"] : ${JSON.stringify(requestHeaders)};
      const outgoing = headers(message.headers, allowedHeaders);
      let payload;
      if (upload) {
        let remaining = message.size;
        if (!Number.isSafeInteger(remaining) || remaining < 0 || remaining > ${maxUploadBytes}) throw Error();
        outgoing["content-length"] = String(remaining);
        // Only pull a chunk when the single native POST can accept more bytes.
        payload = new ReadableStream({
          start(stream) { if (!remaining) stream.close(); },
          pull(stream) {
            request.chunk = data => {
              request.chunk = undefined;
              const bytes = Buffer.from(data, "base64");
              if (!bytes.length || bytes.length > ${bundleChunkBytes} || bytes.length > remaining) throw Error();
              remaining -= bytes.length;
              stream.enqueue(bytes);
              if (!remaining) stream.close();
            };
            send({ id, pull: true });
          },
          cancel() { request.chunk = undefined; },
        }, { highWaterMark: 0 });
      } else if (method === "POST") {
        payload = Buffer.from(body, "base64");
        if (payload.length > limit) throw Error();
      }
      const result = await fetch(url, { method, headers: outgoing, body: payload, duplex: "half", redirect: "error", signal });
      const incoming = upstream ? ["content-type", "www-authenticate",
        ...Array.from(result.headers.keys()).filter(name => name.startsWith("mcp-"))] : ${JSON.stringify(responseHeaders)};
      send({ id, status: result.status, headers: headers(Object.fromEntries(result.headers), incoming) });
      if (result.body) for await (const data of result.body) send({ id, data: Buffer.from(data).toString("base64") });
      send({ id, end: true });
    } catch {
      if (!signal.aborted) send({ id, failed: true });
    } finally {
      pending.delete(id);
    }
  }
  function handle(message) {
    if (!connected) {
      if (message.secret !== secret || !server.listening) return socket.destroy();
      connected = true;
      server.close();
      clearTimeout(startup);
      const ready = () => send({ proof });
      if (port) http.createServer((req, res) => receive(req, res).catch(() => res.destroy())).listen(port, host, ready);
      else ready();
      return;
    }
    if (message.ping) return send({ pong: true });
    const current = pending.get(message.id);
    if (!port) {
      if (message.cancel) current?.abort();
      else if (message.chunk !== undefined) current?.chunk?.(message.chunk);
      else if (!current) void forward(message);
    } else if (current) {
      if (message.failed) return current.destroy();
      if (message.status) {
        current.writeHead(message.status, message.headers);
        current.flushHeaders();
      }
      if (message.data) {
        if (current.writableLength > limit) return current.destroy();
        current.write(Buffer.from(message.data, "base64"));
      }
      if (message.end) {
        pending.delete(message.id);
        current.end();
      }
    }
  }
  socket.on("error", () => socket.destroy());
  socket.on("close", () => { if (connected) exit(); });
  socket.setEncoding("utf8").on("data", data => {
    buffer += data;
    if (buffer.length > (connected ? 2 * limit : 1024)) return socket.destroy();
    let i;
    while ((i = buffer.indexOf("\n")) !== -1) {
      try { handle(JSON.parse(buffer.slice(0, i))); } catch { return socket.destroy(); }
      buffer = buffer.slice(i + 1);
    }
  });
});
server.listen(0, host, () => fs.writeFileSync(process.argv[1], String(server.address().port)));
`;

/** Secrets travel on stdin, never through argv, the process environment or a log. */
export function peerProgram(secret: string, proof: string, port: number, environmentId: string) {
  return `export PATH="${root}/node/bin:$PATH"
ready=$(mktemp)
setsid nohup node -e ${quote(agent)} "$ready" >/dev/null 2>&1 <<'INPUT' &
${JSON.stringify({ secret, proof, port, environmentId })}
INPUT
for _ in $(seq 50); do [ -s "$ready" ] && break; sleep 0.1; done
cat "$ready"
rm -f "$ready"`;
}
