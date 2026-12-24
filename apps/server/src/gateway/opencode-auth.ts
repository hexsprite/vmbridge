import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type { Store } from "../store.ts";
import { worktreeName } from "../vm/opencode.ts";

export type Worktree = { vmId: string; name: string };
const daySeconds = 24 * 60 * 60;
/** For clients that keep the token they were given, such as OpenCode's phone app and `vb opencode`: they cannot be sent a new one. */
export const sessionSeconds = 400 * daySeconds;
/** A browser's session starts again as it is used (see `renewedSession`), so one left unused ends sooner. */
export const browserSessionSeconds = 30 * daySeconds;

const digest = (text: string) => createHash("sha256").update(text).digest();
const same = (given: string, expected: string) => timingSafeEqual(digest(given), digest(expected));

function sign(password: string, payload: string) {
  return createHmac("sha256", password)
    .update("vmbridge-opencode-session-v1:" + payload)
    .digest("base64url");
}

// A stock client can lose the entire path when it builds an absolute API URL. Keep its target in the
// credential, including across bridge restarts. Rotating the project password invalidates all sessions.
// `clientId` is the paired device it comes from, whose removal ends it, or null when it comes from the project password.
export function issueSession(password: string, projectId: string, worktree: Worktree | null, clientId: string | null, seconds = sessionSeconds) {
  const expires = Date.now() + seconds * 1000;
  const payload = Buffer.from(JSON.stringify({ projectId, worktree, expires, clientId })).toString("base64url");
  return `vmb1.${payload}.${sign(password, payload)}`;
}

/**
 * The valid browser session `token` with its time started again, and all else it says kept. Null when that was done within
 * the last day. One from when they lasted 400 days gets the shorter time.
 */
export function renewedSession(password: string, token: string) {
  const data = JSON.parse(Buffer.from(token.split(".")[1]!, "base64url").toString()) as { expires: number };
  const left = (data.expires - Date.now()) / 1000;
  if (left > browserSessionSeconds - daySeconds && left <= browserSessionSeconds) return null;
  const payload = Buffer.from(JSON.stringify({ ...data, expires: Date.now() + browserSessionSeconds * 1000 })).toString("base64url");
  return `vmb1.${payload}.${sign(password, payload)}`;
}

export function authenticate(store: Store, projectId: string | null, credential: string) {
  if (!credential.startsWith("vmb1.")) {
    if (projectId === null) return null;
    const password = store.openCodePassword(projectId);
    return password && same(credential, password) ? { projectId, worktree: null, expires: Infinity, clientId: null } : null;
  }

  const [, payload, mac, extra] = credential.split(".");
  if (!payload || !mac || extra !== undefined || payload.length > 1024) return null;
  try {
    const data = JSON.parse(Buffer.from(payload, "base64url").toString()) as {
      projectId: string;
      worktree: Worktree | null;
      expires: number;
      clientId?: string | null;
    };
    if (typeof data.projectId !== "string" || (projectId !== null && data.projectId !== projectId)) return null;
    const password = store.openCodePassword(data.projectId);
    if (!password || !same(sign(password, payload), mac) || data.expires <= Date.now()) return null;
    if (data.worktree && !worktreeName.test(data.worktree.name)) return null;
    // Sessions from before they named their device. One with a worktree can be a device's, removed or not.
    if (data.clientId === undefined && data.worktree) return null;
    if (data.clientId && !store.pairedDevice(data.clientId)) return null;
    return { ...data, clientId: data.clientId ?? null };
  } catch {
    return null;
  }
}

export const cookieName = (url: URL) => "vmb_opencode" + (url.port ? "_" + url.port : "");

export function sessionCookie(request: Request, url: URL) {
  const key = cookieName(url) + "=";
  return request.headers
    .get("cookie")
    ?.split(";")
    .map((item) => item.trim())
    .find((item) => item.startsWith(key))
    ?.slice(key.length);
}

// Validate the public origin here. OpenCode sees a provider preview host instead of the browser's host.
export function allowedOrigin(request: Request, url: URL) {
  const origin = request.headers.get("origin");
  if (!origin || origin === url.origin) return true;
  return (
    /^https:\/\/([a-z0-9-]+\.)*opencode\.ai$/.test(origin) ||
    /^http:\/\/(localhost|127\.0\.0\.1):\d+$/.test(origin) ||
    ["oc://renderer", "tauri://localhost", "http://tauri.localhost", "https://tauri.localhost"].includes(origin)
  );
}

// A wildcard DNS entry is optional. Project IDs can contain characters that are not legal in DNS labels.
export function openCodeDomain(domain?: string) {
  if (!domain || /[\s*:/?#@%\\]/.test(domain)) return;
  const host = URL.parse("https://" + domain)?.hostname.replace(/\.$/, "");
  // Leave space for the project label (oc- followed by 24 hex digits) and the dot.
  if (!host || host.length > 225 || /(?:^|\.)\d+$/.test(host) || !host.split(".").every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)))
    return;
  return host;
}

export const projectLabel = (id: string) => `oc-${digest(id).toString("hex").slice(0, 24)}`;

export function projectHost(id: string, domain: string) {
  const host = openCodeDomain(domain);
  if (!host) throw new Error("Invalid OpenCode domain");
  return `${projectLabel(id)}.${host}`;
}

/** Whether `url` is a project's own address: on the domain, or on this machine, where browsers open any name under localhost. */
export function dedicatedHost(url: URL, domain?: string) {
  const parent = /^oc-[a-f0-9]{24}\.(.+)$/.exec(url.hostname)?.[1];
  return !!parent && (parent === "localhost" || parent === openCodeDomain(domain));
}

/** An address of its own for `label`, for a browser that asked at `url`, or null when there is none that browser can open. */
export function ownOrigin(label: string, url: URL, domain?: string) {
  const parent = openCodeDomain(domain);
  if (parent) return `https://${label}.${parent}`;
  if (!["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) return null;
  return `${url.protocol}//${label}.localhost${url.port && `:${url.port}`}`;
}

/** The project's own address for a browser that asked at `url`, or null when it has none that browser can open. */
export const projectOrigin = (id: string, url: URL, domain?: string) => ownOrigin(projectLabel(id), url, domain);
