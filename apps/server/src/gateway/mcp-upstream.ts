import { hashToken } from "../auth/tokens.ts";
import { previewTarget } from "../vm/backend.ts";
import type { Hub } from "./hub.ts";
import { mcpRoutes } from "./mcp-routing.ts";
import { str } from "./types.ts";

export const mcpUpPrefix = "/mcp/up/";
const maxBytes = 8 * 1024 * 1024;

const invalid = () =>
  Response.json(
    { error: "invalid_mcp_credential", message: "A valid T3 Code MCP credential is required." },
    { status: 401, headers: { "www-authenticate": 'Bearer error="invalid_token"', "cache-control": "no-store" } },
  );

// T3 provider bearers and VM Bridge tokens are both 32 random bytes. Never send a bridge credential to a VM.
function bridgeToken(hub: Hub, token: string) {
  if (hub.store.vms().some((vm) => vm.t3Token === token || vm.opencodePassword === token)) return true;
  const hash = hashToken(token);
  if (hub.settings.get("inboundPeers").some((grant) => grant.hash === hash)) return true;
  const bearerHash = hashToken("Bearer " + token);
  if (hub.settings.get("peerRoutes").some((route) => route.bearerHash === bearerHash)) return true;
  return (
    hub.store.db.one(
      `SELECT 1 FROM clients WHERE token_hash = ?1
     UNION ALL SELECT 1 FROM admin_sessions WHERE token_hash = ?1
     UNION ALL SELECT 1 FROM pairing_links WHERE token_hash = ?1
     UNION ALL SELECT 1 FROM watch_links WHERE token_hash = ?1
     UNION ALL SELECT 1 FROM attachment_uploads WHERE token_hash = ?1 LIMIT 1`,
      hash,
    ) !== undefined
  );
}

/** A provider session authenticates directly to its own VM's T3. Only T3 can validate its opaque
 * bearer, route and MCP session id. Never probe other VMs or substitute Backend.http's admin bearer. */
export async function mcpUpstream(hub: Hub, request: Request, name: string) {
  if (request.headers.has("origin")) return new Response(null, { status: 403 });
  if (!/^[a-z][a-z0-9_-]{0,47}$/.test(name)) return new Response(null, { status: 404 });
  const { method, signal } = request;
  if (!["GET", "POST", "DELETE"].includes(method)) return new Response(null, { status: 405, headers: { allow: "GET, POST, DELETE" } });
  const token = request.headers.get("authorization")?.match(/^Bearer ([A-Za-z0-9_-]{43})$/i)?.[1];
  if (!token || bridgeToken(hub, token)) return invalid();
  const owner = mcpRoutes(hub, true).get(name);
  if (!owner) return invalid();
  const { vmId } = owner;
  const backend = hub.fleet.backend(vmId);
  const environmentId = str(hub.nativeConfig(vmId)?.environment?.environmentId);
  const enabled = () => hub.nativeConfig(vmId)?.settings?.mcpGatewayEnabled === true && hub.settings.get("t3Settings").mcpGatewayEnabled !== false;
  if (!backend || backend.vmId !== vmId || !enabled()) return invalid();
  const preview = backend.peerPreview();
  const provider = new Headers(preview.headers).get("authorization");
  if (provider?.replace(/^Bearer /i, "") === token) return invalid();
  const tunnel = provider !== null;
  const headers = new Headers(tunnel ? undefined : preview.headers);
  headers.set("authorization", `Bearer ${token}`);
  for (const [key, value] of request.headers) {
    if (["accept", "content-type", "last-event-id"].includes(key) || key.startsWith("mcp-")) {
      if (!headers.has(key)) headers.set(key, value);
    }
  }
  try {
    const chunks: Uint8Array<ArrayBuffer>[] = [];
    if (method === "POST" && request.body) {
      if (Number(request.headers.get("content-length")) > maxBytes) return new Response(null, { status: 413 });
      let size = 0;
      for await (const chunk of request.body) {
        size += chunk.byteLength;
        if (size > maxBytes) return new Response(null, { status: 413 });
        chunks.push(chunk);
      }
    }
    const path = mcpUpPrefix + owner.name;
    const body = method === "POST" ? await new Blob(chunks).arrayBuffer() : undefined;
    if (body && !headers.has("content-type")) headers.set("content-type", "application/json");
    // Only the authenticated tunnel carries a session through a proxy that needs Authorization.
    // Its loopback helper checks the environment before each request. Never fall back to the proxy.
    if (signal.aborted || hub.fleet.backend(vmId) !== backend) return invalid();
    const channel = tunnel && environmentId ? await hub.inboundChannel?.(backend, environmentId) : undefined;
    if (tunnel && !channel) return new Response(null, { status: 502 });
    const current = mcpRoutes(hub, true).get(name);
    if (signal.aborted || hub.fleet.backend(vmId) !== backend || !enabled()) return invalid();
    if (current?.vmId !== vmId || current.name !== owner.name || hub.nativeConfig(vmId)?.environment?.environmentId !== environmentId) return invalid();
    const result = channel
      ? await channel(path, method, headers, body, signal)
      : await fetch(previewTarget(preview, path), { method, headers, redirect: "error", signal, body });
    const output = new Headers({ "cache-control": "no-store, no-transform" });
    for (const [key, value] of result.headers) {
      if (key === "content-type" || key === "www-authenticate" || key.startsWith("mcp-")) output.set(key, value);
    }
    return new Response(result.body, { status: result.status, headers: output });
  } catch {
    // Fetch errors can include preview credentials.
    return new Response(null, { status: 502 });
  }
}
