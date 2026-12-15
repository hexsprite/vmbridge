import { newToken } from "../auth/tokens.ts";
import { previewTunnelPath } from "../gateway/preview.ts";
import type { Box } from "../providers/types.ts";
import type { Backend } from "../vm/backend.ts";
import { peerProgram } from "../vm/peer-agent.ts";
import { runProgram } from "../vm/runtime.ts";

interface Reply {
  id: number;
  headers?: Record<string, string>;
  status?: number;
  data?: string;
  end?: boolean;
  failed?: boolean;
}

interface Message extends Reply {
  proof?: string;
  pong?: boolean;
  path: string;
  method: string;
  body: string;
  cancel?: boolean;
}

export type PeerFetch = (path: string, method: string, headers: Headers, body: string | ArrayBuffer | undefined, signal: AbortSignal) => Promise<Response>;

type Endpoint = { port: number; receive(request: Request): Promise<Response> } | { environmentId: string };

const unavailable = () => new Error("The private VM channel is unavailable.");

/** Multiplex bounded requests and streaming replies over a single T3 loopback tunnel.
 * A source can only invoke its own relay. A destination can only answer pending requests. */
export async function peerChannel(box: Box, backend: Backend, endpoint: Endpoint, lifetime: AbortController): Promise<PeerFetch> {
  const secret = newToken();
  const proof = newToken();
  const { signal } = lifetime;
  const source = "port" in endpoint ? endpoint : undefined;
  const program = peerProgram(secret, proof, source?.port ?? 0, "environmentId" in endpoint ? endpoint.environmentId : "");
  const port = Number(await runProgram(box, program, "Starting a private channel", 15_000).catch(() => ""));
  if (signal.aborted || !Number.isInteger(port) || port < 1 || port > 65535) throw unavailable();
  const socket = await backend.media(previewTunnelPath, new URLSearchParams({ port: String(port) })).catch(() => { throw unavailable(); });
  if (signal.aborted || socket.readyState !== WebSocket.OPEN) {
    socket.close();
    throw unavailable();
  }
  socket.binaryType = "arraybuffer";
  const ready = Promise.withResolvers<void>();
  const requests = new Map<number, AbortController>();
  const replies = new Map<number, (message: Reply) => void>();
  let next = 0;
  let authenticated = false;
  let last = Date.now();
  const close = () => lifetime.abort();
  function send(value: object) {
    if (signal.aborted) return;
    try {
      const bytes = Buffer.from(JSON.stringify(value) + "\n");
      if (socket.bufferedAmount + bytes.length > 32 * 1024 * 1024) return close();
      for (let i = 0; i < bytes.length; i += 65536) socket.send(bytes.subarray(i, i + 65536));
    } catch {
      close();
    }
  }
  const timer = setInterval(() => {
    if (Date.now() - last > 25_000 || !authenticated) close();
    else send({ ping: true });
  }, 10_000);
  signal.addEventListener("abort", () => {
    clearInterval(timer);
    ready.reject(unavailable());
    socket.close();
    for (const request of requests.values()) request.abort();
    for (const [id, reply] of replies) reply({ id, failed: true });
  }, { once: true });
  socket.addEventListener("close", close);
  socket.addEventListener("error", close);

  async function receive({ id, path, method, headers, body, cancel }: Message) {
    if (cancel) return requests.get(id)?.abort();
    if (!source || requests.has(id) || requests.size >= 64 || !path.startsWith("/")) return close();
    const controller = new AbortController();
    requests.set(id, controller);
    try {
      const request = new Request("http://127.0.0.1:" + source.port + path, {
        method, headers: { ...headers, host: "127.0.0.1:" + source.port },
        body: method === "POST" ? Buffer.from(body, "base64") : undefined, signal: controller.signal,
      });
      const result = await source.receive(request);
      send({ id, status: result.status, headers: Object.fromEntries(result.headers) });
      if (result.body) for await (const data of result.body) send({ id, data: Buffer.from(data).toString("base64") });
      send({ id, end: true });
    } catch {
      send({ id, failed: true });
    } finally {
      requests.delete(id);
    }
  }

  const decoder = new TextDecoder();
  let buffer = "";
  socket.addEventListener("message", ({ data }) => {
    if (signal.aborted) return;
    try {
      buffer += decoder.decode(data, { stream: true });
      if (buffer.length > 32 * 1024 * 1024) return close();
      let index;
      while ((index = buffer.indexOf("\n")) !== -1) {
        const message = JSON.parse(buffer.slice(0, index)) as Message;
        buffer = buffer.slice(index + 1);
        last = Date.now();
        if (!authenticated) {
          if (message.proof !== proof) return close();
          authenticated = true;
          ready.resolve();
        } else if (!message.pong) {
          if (source) void receive(message).catch(close);
          else replies.get(message.id)?.(message);
        }
      }
    } catch {
      close();
    }
  });
  send({ secret });
  await ready.promise;
  return async (path, method, headers, body, abort) => {
    if (source || signal.aborted || abort.aborted || replies.size >= 64) throw unavailable();
    const id = ++next;
    const response = Promise.withResolvers<Response>();
    let stream: ReadableStreamDefaultController<Uint8Array> | undefined;
    const finish = () => {
      replies.delete(id);
      abort.removeEventListener("abort", cancel);
    };
    const cancel = () => {
      if (!replies.has(id)) return;
      finish();
      send({ id, cancel: true });
      response.reject(unavailable());
      stream?.error(unavailable());
    };
    abort.addEventListener("abort", cancel, { once: true });
    replies.set(id, (message) => {
      if (message.failed) return cancel();
      if (message.status) {
        const empty = [204, 205, 304].includes(message.status);
        const readable = empty ? null : new ReadableStream<Uint8Array>({
          start(controller) { stream = controller; },
          cancel,
        }, new ByteLengthQueuingStrategy({ highWaterMark: 16 * 1024 * 1024 }));
        response.resolve(new Response(readable, { status: message.status, headers: message.headers }));
      }
      if (message.data) {
        if (!stream || !stream.desiredSize || stream.desiredSize < 0) return cancel();
        stream.enqueue(Buffer.from(message.data, "base64"));
      }
      if (message.end) {
        finish();
        stream?.close();
      }
    });
    const payload = typeof body === "string" ? Buffer.from(body) : body && Buffer.from(body);
    send({ id, path, method, headers: Object.fromEntries(headers), body: payload?.toString("base64") ?? "" });
    return response.promise;
  };
}
