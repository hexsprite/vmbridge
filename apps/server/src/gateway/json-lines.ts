import { message } from "../fleet.ts";

/**
 * How often an empty line goes out, so nothing between here and the terminal takes a quiet answer for a dead one: Bun
 * ends a connection idle for 60 seconds, and Cloudflare one idle for 100.
 */
const keepOpenMs = 15_000;

/**
 * Answers with a JSON line for each event `run` sends, as it is sent. When `run` throws, the last line is its `error`.
 * `gone` aborts once whoever asked has left.
 */
export function jsonLines<Event extends object>(request: Request, run: (send: (event: Event) => void, gone: AbortSignal) => Promise<void>) {
  const encoder = new TextEncoder();
  const left = new AbortController();
  const leave = () => left.abort();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const write = (line: string) => {
        if (left.signal.aborted) return;
        try {
          controller.enqueue(encoder.encode(`${line}\n`));
        } catch {
          leave();
        }
      };
      const keepOpen = setInterval(() => write(""), keepOpenMs);
      request.signal.addEventListener("abort", leave, { once: true });
      void run((event) => write(JSON.stringify(event)), left.signal)
        .catch((error: unknown) => write(JSON.stringify({ error: message(error) })))
        .finally(() => {
          clearInterval(keepOpen);
          request.signal.removeEventListener("abort", leave);
          if (!left.signal.aborted) controller.close();
        });
    },
    cancel: leave,
  });
  return new Response(stream, { headers: { "content-type": "application/x-ndjson", "cache-control": "no-store" } });
}
