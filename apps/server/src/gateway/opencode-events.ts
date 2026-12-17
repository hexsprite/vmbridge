import type { OpenCodeServer } from "../vm/opencode.ts";

/** Decode only server.connected. The same chunk may already contain part of the next UTF-8 character. */
async function handshake(body: ReadableStream<Uint8Array>) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return null;
    let start = 0;
    for (let end = value.indexOf(10); end >= 0; end = value.indexOf(10, start)) {
      text += decoder.decode(value.subarray(start, end + 1), { stream: true });
      start = end + 1;
      if (/\r?\n\r?\n$/.test(text)) {
        reader.releaseLock();
        return { body, text, rest: value.subarray(start) };
      }
    }
    text += decoder.decode(value.subarray(start), { stream: true });
  }
}

type Welcome = { type: string; data?: { stream?: string } };
export interface Subscriber {
  connected(event: Welcome): void;
  send(bytes: Uint8Array): void;
  ended(asleep: boolean): void;
}

/** A single unsubscribed OpenCode stream, shared only while readers want identical events. */
export class EventFeed {
  private readonly members = new Set<Subscriber>();
  private readonly stop = new AbortController();
  private welcome?: Welcome;
  private breaks = 2;
  private readonly ready = Promise.withResolvers<void>();

  constructor(
    readonly server: OpenCodeServer,
    private readonly unlist: () => void,
  ) {}

  get complete() {
    return this.breaks === 2;
  }

  join(reader: Subscriber) {
    if (this.members.has(reader)) return this.ready.promise;
    this.members.add(reader);
    if (this.welcome) reader.connected(this.welcome);
    return this.ready.promise;
  }

  leave(reader: Subscriber) {
    this.members.delete(reader);
    if (!this.members.size) {
      this.unlist();
      this.stop.abort();
    }
  }

  /** Once a client changes its subscriptions, no other client can join its feed. */
  claim() {
    if (this.members.size !== 1) return false;
    this.unlist();
    return true;
  }

  async run(open: (signal: AbortSignal) => Promise<Response>, slept: AbortSignal) {
    // Queue readers synchronously on sleep. A replacement server can accept a prompt before fetch finishes cancelling.
    const detach = () => {
      this.unlist();
      this.stop.abort();
      for (const reader of this.members) reader.ended(!!this.welcome && slept.aborted && this.complete);
      this.members.clear();
      this.ready.resolve();
    };
    slept.addEventListener("abort", detach, { once: true });
    try {
      const response = await open(this.stop.signal);
      const first = response.ok && response.body && (await handshake(response.body));
      if (!first || this.stop.signal.aborted) return;
      const event = JSON.parse(first.text.slice("data:".length)) as Welcome;
      if (event.type !== "server.connected") return;
      this.welcome = event;
      for (const reader of [...this.members]) reader.connected(event);
      this.ready.resolve();
      this.relay(first.rest);
      await first.body.pipeTo(new WritableStream({ write: (bytes) => this.relay(bytes) }), { signal: this.stop.signal });
    } catch {
      // A closed preview ends the subscription. Only sleep can transparently reconnect it.
    } finally {
      slept.removeEventListener("abort", detach);
      if (!slept.aborted) detach();
    }
  }

  private relay(bytes: Uint8Array) {
    if (!bytes.length) return;
    // Track only the trailing line breaks. Never join a reader or reconnect in a partial frame.
    let count = 0;
    for (let i = bytes.length - 1; i >= 0 && count < 2; i--) {
      if (bytes[i] === 10) count++;
      else if (bytes[i] !== 13) {
        this.breaks = 0;
        break;
      }
    }
    this.breaks = Math.min(2, this.breaks + count);
    for (const reader of this.members) reader.send(bytes);
  }
}

/** Concurrent subscription POSTs can share one handoff. Their cancellation is independent of the SSE reader. */
export function splitFeed(previous: EventFeed, next: EventFeed, reader: Subscriber, finish: (feed?: EventFeed) => void) {
  const waiting = new Set<(ok: boolean) => void>();
  let ready = false;
  const settle = (ok: boolean) => {
    if (!waiting.size) return;
    finish(ok ? next : undefined);
    if (ok) {
      previous.leave(reader);
      void next.join(reader);
    }
    next.leave(handoff);
    for (const resolve of waiting) resolve(ok);
  };
  const cancel = () => settle(false);
  const check = () => {
    if (ready && previous.complete && next.complete) settle(true);
  };
  const handoff: Subscriber = {
    connected() {
      ready = true;
      // Let the feed relay any bytes already following the welcome before changing its readers.
      queueMicrotask(check);
    },
    send() {
      if (next.complete) queueMicrotask(check);
    },
    ended: cancel,
  };
  void next.join(handoff);
  return {
    check,
    cancel,
    wait(signal: AbortSignal) {
      return new Promise<boolean>((resolve) => {
        const done = (ok: boolean) => {
          signal.removeEventListener("abort", abort);
          waiting.delete(done);
          resolve(ok);
        };
        const abort = () => {
          if (waiting.size === 1) cancel();
          else done(false);
        };
        waiting.add(done);
        signal.addEventListener("abort", abort, { once: true });
      });
    },
  };
}
