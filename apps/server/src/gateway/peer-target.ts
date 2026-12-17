import { createHash } from "node:crypto";
import { newToken } from "../auth/tokens.ts";
import { isBundleUpload, peerRequestBytes, targetOrigin } from "../vm/peer-agent.ts";
import { previewTarget } from "../vm/backend.ts";
import { maxUploadBytes } from "./attachments.ts";
import type { Hub } from "./hub.ts";
import { str, type Wire } from "./types.ts";

export const redirectUri = "http://127.0.0.1/t3code-peer-link";
export const softwareId = "t3code-peer-link";
export const challenge = (verifier: string) => createHash("sha256").update(verifier).digest("base64url");

interface Identity {
  vmId: string;
  environmentId: string;
}

// Approval is bound to the identity reported before sleep. It can only be exchanged once.
export type Approval = Identity & { sealed: null; manager: string };
type Credential = Identity & { sealed: string };
export type Target = Approval | Credential;

export function supported(environment: Wire | undefined) {
  const caps = environment?.capabilities as Wire | undefined;
  return caps?.mcpModeLimitHeader === true && caps.linkFence === true && caps.peerLinkPairingCodes === true && caps.linkThreadStream === true;
}

const context = (id: string, target: Identity) => JSON.stringify(["inbound", id, target.vmId, target.environmentId]);

/** Verify the live preview before sending a credential, even when the VM's cached config matches. */
export async function destination(hub: Hub, target: Target, signal: AbortSignal, wake = true) {
  const { vmId, environmentId } = target;
  signal.throwIfAborted();
  if (target.sealed === null && !hub.managesLinks(target.manager)) throw new Error();
  const state = hub.store.vmState(vmId);
  if (!state || state === "gone" || hub.nativeConfig(vmId)?.environment?.environmentId !== environmentId) throw new Error();
  const backend = wake ? await hub.fleet.ensure(vmId) : hub.fleet.backend(vmId);
  if (!backend || backend.vmId !== vmId) throw new Error();
  const preview = backend.peerPreview();
  const headers = new Headers(preview.headers);
  const tunnel = headers.has("authorization");
  const channel = tunnel ? await hub.inboundChannel?.(backend, environmentId) : undefined;
  if (tunnel && !channel) throw new Error();
  const check = () => {
    signal.throwIfAborted();
    if (hub.fleet.backend(vmId) !== backend || hub.nativeConfig(vmId)?.environment?.environmentId !== environmentId) throw new Error();
  };
  const send = (path: string, body?: string | URLSearchParams | ArrayBuffer, extra?: Headers) => {
    check();
    const requestHeaders = new Headers(channel ? undefined : headers);
    extra?.forEach((value, key) => requestHeaders.set(key, value));
    if (typeof body === "string") requestHeaders.set("content-type", "application/json");
    if (channel) {
      if (body instanceof URLSearchParams) requestHeaders.set("content-type", "application/x-www-form-urlencoded");
      const limit = isBundleUpload("POST", path, requestHeaders) ? maxUploadBytes : peerRequestBytes;
      if (body instanceof ArrayBuffer && body.byteLength > limit) throw new Error();
      return channel(path, body === undefined ? "GET" : "POST", requestHeaders, body instanceof URLSearchParams ? body.toString() : body, signal);
    }
    return fetch(previewTarget(preview, path), {
      method: body === undefined ? "GET" : "POST",
      body,
      headers: requestHeaders,
      redirect: "error",
      signal,
    });
  };
  const response = await send("/.well-known/t3/environment");
  if (!response.ok) throw new Error();
  const environment = (await response.json()) as Wire;
  check();
  if (environment.environmentId !== environmentId || !supported(environment)) throw new Error();
  return { backend, send, resource: (channel ? targetOrigin : new URL(preview.url).origin) + "/mcp" };
}

/** Mint only for the identity the manager approved, even if the VM has since restarted. */
export async function prepareTarget(hub: Hub, id: string, target: Approval, access: string, signal: AbortSignal, check?: () => void) {
  const { backend } = await destination(hub, target, signal, false);
  check?.();
  const result = await backend.json<Wire>("/api/auth/pairing-token", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ purpose: "peer-link", access, label: "VM Bridge link" }),
    signal,
  });
  const credential = str(result.credential);
  const expiresAt = Date.parse(str(result.expiresAt) ?? "");
  if (!credential || !(expiresAt > Date.now()) || result.purpose !== "peer-link" || result.access !== access) throw new Error();
  const sealed = hub.store.encryption.seal(credential, context(id, target));
  return { target: { vmId: target.vmId, environmentId: target.environmentId, sealed }, expiresAt };
}

/** Each VM registers a separate peer. Neither the outside bearer nor its PKCE verifier goes to a VM. */
export async function redeemTarget(hub: Hub, id: string, target: Credential, access: string, label: string, signal: AbortSignal, check?: () => void) {
  const { send, resource } = await destination(hub, target, signal, false);
  const post = async (path: string, body: Wire | URLSearchParams) => {
    check?.();
    const response = await send("/oauth/mcp/" + path, body instanceof URLSearchParams ? body : JSON.stringify(body));
    if (!response.ok) throw new Error();
    return (await response.json()) as Wire;
  };
  const client = await post("register", { client_name: label, redirect_uris: [redirectUri], software_id: softwareId });
  const clientId = str(client.client_id);
  if (!clientId) throw new Error();
  const verifier = newToken();
  const state = newToken();
  const { encryption } = hub.store;
  const decision = await post("decision", {
    authorization: {
      response_type: "code",
      client_id: clientId,
      redirect_uri: redirectUri,
      resource,
      state,
      code_challenge: challenge(verifier),
      code_challenge_method: "S256",
    },
    decision: { _tag: "pairing-code", access, code: targetBearer(hub, id, target) },
  });
  const redirect = new URL(String(decision.redirectTo));
  const code = redirect.searchParams.get("code");
  if (!code || redirect.searchParams.get("state") !== state) throw new Error();
  const issued = await post(
    "token",
    new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: redirectUri,
      client_id: clientId,
      code_verifier: verifier,
      resource,
    }),
  );
  const bearer = str(issued.access_token);
  if (!bearer || issued.token_type !== "Bearer" || typeof issued.expires_in !== "number" || !(issued.expires_in > 0)) throw new Error();
  return { target: { ...target, sealed: encryption.seal(bearer, context(id, target)) }, seconds: issued.expires_in };
}

export function targetBearer(hub: Hub, id: string, target: Credential) {
  return hub.store.encryption.open(target.sealed, context(id, target));
}
