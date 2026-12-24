import { useEffect, useRef, useState } from "react";
import type { LiveMessage, Overview, TrafficEvent } from "@vmbridge/contracts";

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

/** Listeners told when the session ends, so the app can show the login screen. */
const loggedOut = new Set<() => void>();
export const onLoggedOut = (listener: () => void) => {
  loggedOut.add(listener);
  return () => void loggedOut.delete(listener);
};

export async function api<T>(path: string, options: { method?: string; body?: unknown } = {}): Promise<T> {
  const response = await fetch(`/admin/api${path}`, {
    method: options.method ?? (options.body === undefined ? "GET" : "POST"),
    headers: { "content-type": "application/json" },
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
  const value = (await response.json().catch(() => ({}))) as T & { error?: string };
  if (!response.ok) {
    // A wrong password or setup link is not a lost session.
    if (response.status === 401 && path !== "/login" && path !== "/setup") for (const listener of loggedOut) listener();
    throw new ApiError(value.error ?? `Request failed (${response.status}).`, response.status);
  }
  return value;
}

/** The browser runs on the machine VM Bridge runs on, as far as its address tells. */
export const loopback = typeof location !== "undefined" && /^(localhost|127(\.\d+){3}|\[::1\])$/.test(location.hostname);

const trafficLimit = 300;

/** How long to wait before opening the event stream again after each failure in a row. */
const retryDelaysMs = [3_000, 5_000, 10_000, 15_000, 30_000];

/**
 * The latest `trafficLimit` RPC requests, HTTP requests and other events each, as VM Bridge keeps them: a burst of
 * requests cannot hide startup or a failure, nor busy sessions the failed request a device's warning comes from.
 */
export function trimTraffic(events: TrafficEvent[]) {
  let rpc = 0;
  let http = 0;
  let others = 0;
  const kept: TrafficEvent[] = [];
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i]!;
    const count = event.kind === "rpc" ? ++rpc : event.kind === "http" ? ++http : ++others;
    if (count <= trafficLimit) kept.push(event);
  }
  return kept.reverse();
}

/** The live overview and recent traffic, from the server's event stream. */
export function useLive() {
  const [overview, setOverview] = useState<Overview | null>(null);
  const [traffic, setTraffic] = useState<TrafficEvent[]>([]);
  const [online, setOnline] = useState(true);

  // A new version of VM Bridge has a new dashboard, so the page reloads once one is running, as after an update.
  const version = overview?.bridge.version;
  const firstVersion = useRef(version);
  useEffect(() => {
    firstVersion.current ??= version;
    if (version && version !== firstVersion.current) location.reload();
  }, [version]);

  useEffect(() => {
    let cancelled = false;
    let streaming = false;
    // Stream events that arrive while the traffic list loads, which the list may have been read before. Set only while
    // a load is under way.
    let arrived: TrafficEvent[] | undefined;
    let loads = 0;
    const loadTraffic = (onlyWhileWaiting: boolean) => {
      // A poll leaves a load still under way to finish. Otherwise polls every 5 seconds would each replace a slower one,
      // and none would ever count.
      if (onlyWhileWaiting && arrived) return;
      const load = ++loads;
      arrived = [];
      void api<TrafficEvent[]>("/traffic").then(
        (recent) => {
          // Only the latest load counts: an earlier one read an older list.
          if (cancelled || load !== loads) return;
          const during = arrived ?? [];
          arrived = undefined;
          if (onlyWhileWaiting && streaming) return;
          const last = recent.at(-1)?.id ?? 0;
          setTraffic(trimTraffic([...recent, ...during.filter((event) => event.id > last)]));
        },
        () => {
          if (load === loads) arrived = undefined;
        },
      );
    };
    const loadOverview = () => void api<Overview>("/overview").then((next) => !cancelled && !streaming && setOverview(next), () => {});
    loadTraffic(false);
    loadOverview();
    // Cloudflare's quick tunnels hold event streams back, so until the stream delivers, read the same data every few seconds.
    const polling = setInterval(() => {
      loadTraffic(true);
      loadOverview();
    }, 5_000);
    let source: EventSource | undefined;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let failures = 0;
    let opens = 0;
    const connect = () => {
      const stream = new EventSource("/admin/api/events");
      source = stream;
      stream.onopen = () => {
        setOnline(true);
        // The stream starts with the overview. Requests made while it was down, or before a first stream that took
        // several tries, come from the traffic list.
        if (opens++ > 0 || failures > 0) loadTraffic(false);
        failures = 0;
      };
      stream.onerror = () => {
        setOnline(false);
        // The browser retries a dropped connection by itself, but gives up for good on an error answer, such as
        // the tunnel's while VM Bridge restarts. Then open a new stream, waiting longer after each failure.
        if (stream.readyState !== EventSource.CLOSED) return;
        const delay = retryDelaysMs[Math.min(failures++, retryDelaysMs.length - 1)];
        if (!cancelled) retry = setTimeout(connect, delay);
        // It can also mean the session ended, such as after a password change elsewhere. Checked beside the retry, so
        // a check that never answers cannot hold the retry up.
        void api<{ authenticated: boolean }>("/auth").then(
          (auth) => {
            if (auth.authenticated) return;
            clearTimeout(retry);
            for (const listener of loggedOut) listener();
          },
          () => {},
        );
      };
      stream.onmessage = (event) => {
        streaming = true;
        clearInterval(polling);
        const live = JSON.parse(event.data as string) as LiveMessage;
        if (live.type === "overview") setOverview(live.overview);
        else if (live.type === "notice") {
          if (typeof Notification !== "undefined" && Notification.permission === "granted") new Notification(live.title, { body: live.body, tag: live.tag });
        } else {
          // Bounded like the list itself, in case the load takes a long time.
          if (arrived) arrived = trimTraffic([...arrived, live.event]);
          setTraffic((current) => trimTraffic([...current, live.event]));
        }
      };
    };
    connect();
    return () => {
      cancelled = true;
      clearInterval(polling);
      clearTimeout(retry);
      source?.close();
    };
  }, []);

  return { overview, traffic, online };
}

/** Re-renders every `ms`, for relative times and decaying request rates. */
export function useTick(ms: number) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(timer);
  }, [ms]);
  return now;
}

const clockFormat = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false });

/** Local wall-clock time with milliseconds, for log rows. */
export function clock(at: number) {
  return `${clockFormat.format(at)}.${String(at % 1000).padStart(3, "0")}`;
}

/** A request duration, readable at a glance. */
export function duration(ms: number) {
  if (ms < 1) return "<1 ms";
  if (ms < 1000) return `${ms} ms`;
  return `${(ms / 1000).toFixed(ms < 10_000 ? 2 : 1)} s`;
}

/** Time since `at` as a running clock, such as "42s" or "3m 05s". */
export function elapsed(at: number, now = Date.now()) {
  const seconds = Math.max(0, Math.floor((now - at) / 1000));
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, "0")}s`;
}

export function ago(at: number | null, now = Date.now()) {
  if (!at) return "never";
  const seconds = Math.max(0, Math.round((now - at) / 1000));
  if (seconds < 60) return `${seconds}s ago`;
  if (seconds < 3600) return `${Math.round(seconds / 60)} min ago`;
  if (seconds < 86_400) return `${Math.round(seconds / 3600)} h ago`;
  return `${Math.round(seconds / 86_400)} d ago`;
}
