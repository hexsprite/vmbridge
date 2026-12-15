import { hashToken } from "../auth/tokens.ts";
import { previewTarget } from "../vm/backend.ts";
import type { Hub } from "./hub.ts";
import { mcpOwners } from "./mcp-gateway.ts";

export const mcpUpPrefix = "/mcp/up/";
const maxBytes = 8 * 1024 * 1024;

const invalid = () => Response.json(
  { error: "invalid_mcp_credential", message: "A valid T3 Code MCP credential is required." },
  { status: 401, headers: { "www-authenticate": 'Bearer error="invalid_token"', "cache-control": "no-store" } },
);

// T3 provider bearers and VM Bridge tokens are both 32 random bytes. Never send a bridge credential to a VM.
function bridgeToken(hub: Hub, token: string) {
  if (hub.settings.get("inboundPeers").some((grant) => grant.hash === hashToken(token))) return true;
  return hub.store.db.one(
    `SELECT 1 FROM clients WHERE token_hash = ?1
     UNION ALL SELECT 1 FROM admin_sessions WHERE token_hash = ?1
     UNION ALL SELECT 1 FROM pairing_links WHERE token_hash = ?1
     UNION ALL SELECT 1 FROM watch_links WHERE token_hash = ?1
     UNION ALL SELECT 1 FROM attachment_uploads WHERE token_hash = ?1 LIMIT 1`,
    hashToken(token),
  ) !== undefined;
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
  const vmId = mcpOwners(hub, true).get(name);
  const backend = vmId && hub.fleet.backend(vmId);
  if (!vmId || !backend || hub.nativeConfig(vmId)?.settings?.mcpGatewayEnabled !== true) return invalid();
  const preview = backend.peerPreview();
  const headers = new Headers(preview.headers);
  if (headers.has("authorization")) return new Response(null, { status: 502 });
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
    if (signal.aborted || hub.fleet.backend(vmId) !== backend || mcpOwners(hub, true).get(name) !== vmId) return invalid();
    const result = await fetch(previewTarget(preview, mcpUpPrefix + name), {
      method, headers, redirect: "error", signal,
      body: method === "POST" ? new Blob(chunks, { type: headers.get("content-type") ?? "application/json" }) : undefined,
    });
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
