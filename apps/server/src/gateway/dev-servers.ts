import type { Preview } from "@opencoredev/sandbox-sdk";
import { previewTarget } from "../vm/backend.ts";

// Requests to a dev server on a VM, for `vb opencode`'s sidebar and for the dashboard's links to open ports.

/**
 * Not sent on to the VM: credentials are VM Bridge's to check and the VM's to get, hop-by-hop headers belong to this
 * connection, and the VM answers uncompressed so nothing here has to tell a decoded body from its encoding.
 */
export const droppedRequestHeaders = [
  "authorization",
  "cookie",
  "host",
  "connection",
  "keep-alive",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "content-length",
  "accept-encoding",
];
/** A cookie from the VM's server would be its credential. The rest describe the VM's connection, not this one. */
export const droppedResponseHeaders = ["set-cookie", "content-encoding", "content-length", "transfer-encoding", "connection", "keep-alive"];

/** The cookie that signs a browser in to one port of one VM (see vm-ports.ts). */
export const portCookie = "vmb_port";
const ownCookie = new RegExp(`^(?:vmb_opencode(?:_\\d+)?|${portCookie}|(?:__Host-)?vmbridge_session)=`);

/** The app's own cookies, without VM Bridge's. */
export function appCookies(request: Request) {
  const cookies = request.headers
    .get("cookie")
    ?.split(";")
    .filter((item) => !ownCookie.test(item.trim()));
  return cookies?.length ? cookies.join(";") : null;
}

/**
 * Relays a request to a dev server through the provider's preview of it. Unlike OpenCode's, its cookies pass both ways,
 * as its app may sign in with them, except the preview's own credentials. Throws when nothing answers. The error could
 * name the preview's address, so it is not for showing.
 */
export async function fetchDevServer(request: Request, preview: Preview, path: string, signal: AbortSignal): Promise<Response> {
  const target = previewTarget(preview, path);
  const own = Object.entries(preview.headers ?? {});
  const headers = new Headers(request.headers);
  // The app's own credentials pass. Basic auth is VM Bridge's password, which the sidebar sends as `auth_token`
  // instead so an app's own `Authorization` reaches it.
  const ownAuthorization = headers.get("authorization");
  for (const name of droppedRequestHeaders) headers.delete(name);
  const cookies = appCookies(request);
  if (cookies) headers.set("cookie", cookies);
  if (ownAuthorization && !/^Basic\s/i.test(ownAuthorization)) headers.set("authorization", ownAuthorization);
  headers.set("accept-encoding", "identity");
  for (const [name, value] of own) {
    const theirs = name.toLowerCase() === "cookie" ? headers.get("cookie") : null;
    headers.set(name, theirs ? `${value}; ${theirs}` : value);
  }
  const hasBody = request.method !== "GET" && request.method !== "HEAD" && request.body !== null;
  const upstream = await fetch(target, {
    method: request.method,
    headers,
    ...(hasBody ? { body: request.body, duplex: "half" } : {}),
    redirect: "manual",
    signal,
  });
  const answer = new Headers(upstream.headers);
  for (const name of droppedResponseHeaders) answer.delete(name);
  const previewCookies = new Set(
    own.filter(([name]) => name.toLowerCase() === "cookie").flatMap(([, value]) => value.split(";").map((cookie) => cookie.split("=")[0]!.trim())),
  );
  for (const cookie of upstream.headers.getSetCookie()) if (!previewCookies.has(cookie.split("=")[0]!.trim())) answer.append("set-cookie", cookie);
  // A redirect to the preview's own address stays here, at the same path.
  const location = answer.get("location");
  const to = location ? URL.parse(location, target.href) : null;
  if (to?.origin === target.origin) answer.set("location", `${to.pathname}${to.search}${to.hash}`);
  return new Response(upstream.body, { status: upstream.status, statusText: upstream.statusText, headers: answer });
}
