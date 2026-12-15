import { clientSessionMs, pairingLinkMs } from "../auth/clients.ts";
import { hashToken, newToken } from "../auth/tokens.ts";
import type { Hub } from "./hub.ts";
import { PeerMcp } from "./peer-mcp.ts";
import { challenge, destination, prepareTarget, redeemTarget, redirectUri, softwareId, supported, targetBearer, type Target } from "./peer-target.ts";
import { str, type Wire } from "./types.ts";

const accessLevels = new Set(["read-only", "approval-required", "auto-accept-edits", "auto", "full-access"]);
const alphabet = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
const oauth = new Set(["/oauth/mcp/register", "/oauth/mcp/decision", "/oauth/mcp/token", "/oauth/mcp/revoke"]);
const reads = new Set(["/api/links/thread/stream", "/api/links/thread/item", "/api/links/thread/history"]);
export const peerPath = (path: string) => path === "/mcp" || oauth.has(path) || reads.has(path);
export const managerPath = (path: string) =>
  path === "/api/auth/pairing-token" ||
  path === "/api/auth/pairing-links/revoke" ||
  path === "/api/vmbridge/peer-links" ||
  path === "/api/vmbridge/peer-links/pin";

export interface Pin {
  vmId: string;
  projectId: string;
  senderThreadId?: string;
  senderEnvironmentId?: string;
}

export interface Grant {
  id: string;
  manager: string;
  label: string;
  access: string;
  expiresAt: number;
  targets: Target[];
  pin?: Pin;
  hash: string;
  state: "pairing" | "active" | "redeeming" | { client: string; challenge: string; resource: string };
}

const denied = () => Response.json({ error: "forbidden" }, { status: 403 });
const invalid = () => Response.json({ error: "invalid_request" }, { status: 400 });
const badGrant = () => Response.json({ error: "invalid_grant", error_description: "Invalid or expired grant." }, { status: 400 });
const json = async (request: Request) => (await request.json()) as Wire;

function pinFor(hub: Hub, input: Wire): Pin {
  const { vmId, projectId } = input;
  const senderThreadId = str(input.senderThreadId);
  const senderEnvironmentId = str(input.senderEnvironmentId);
  if (typeof vmId !== "string" || typeof projectId !== "string" || !hub.store.project(projectId)?.vms.some((row) => row.vmId === vmId && row.checkoutPath))
    throw new Error();
  if (input.senderThreadId === undefined && input.senderEnvironmentId === undefined) return { vmId, projectId };
  if (!senderThreadId || !senderEnvironmentId) throw new Error();
  return { vmId, projectId, senderThreadId, senderEnvironmentId };
}

/** Outside agents can only spend a manager's one-use approval. They cannot request a VM credential. */
export class InboundPeers {
  private readonly mcp: PeerMcp;

  constructor(private readonly hub: Hub) {
    this.mcp = new PeerMcp(hub);
  }

  private grants() {
    return this.hub.settings.get("inboundPeers").filter((grant) => grant.expiresAt > Date.now());
  }

  private save(grant: Grant) {
    this.hub.settings.set("inboundPeers", [...this.grants().filter((row) => row.id !== grant.id), grant]);
  }

  async manage(request: Request, path: string, manager: string) {
    if (!this.hub.managesLinks(manager)) return denied();
    if (path === "/api/vmbridge/peer-links" && request.method === "GET") {
      const links = this.grants().map(({ id, label, access, expiresAt, state, pin, targets }) => ({
        id,
        label,
        access,
        expiresAt: new Date(expiresAt).toISOString(),
        active: state === "active",
        pin,
        vms: targets.map((target) => target.vmId),
      }));
      return Response.json({ links });
    }
    if (request.method !== "POST") return invalid();
    const input = await json(request);
    if (!this.hub.managesLinks(manager)) return denied();
    if (path === "/api/auth/pairing-links/revoke") {
      const grant = this.grants().find((row) => row.id === input.id);
      if (grant) await this.revoke(grant);
      return Response.json({ revoked: Boolean(grant) });
    }
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(30_000)]);
    if (path === "/api/vmbridge/peer-links/pin") {
      const grant = this.grants().find((row) => row.id === input.id && row.state === "active");
      if (!grant) return invalid();
      const pin = pinFor(this.hub, input);
      if (!grant.targets.some((target) => target.vmId === pin.vmId)) {
        const prepared = await prepareTarget(this.hub, grant.id, pin.vmId, grant.access, signal);
        const added = await redeemTarget(this.hub, grant.id, prepared.target, grant.access, grant.label, signal);
        const current = this.grants().find((row) => row.id === grant.id);
        if (!current || !this.hub.managesLinks(manager) || current.targets.some((target) => target.vmId === pin.vmId)) {
          await this.endTarget(grant.id, added.target);
          return denied();
        }
        current.targets.push(added.target);
        current.expiresAt = Math.min(current.expiresAt, Date.now() + added.seconds * 1000);
        this.save({ ...current, pin });
      } else this.save({ ...grant, pin });
      return Response.json({ pinned: true });
    }
    const access = str(input.access);
    if (path !== "/api/auth/pairing-token" || input.purpose !== "peer-link" || !access || !accessLevels.has(access)) return invalid();
    const pin = input.pin === undefined ? undefined : pinFor(this.hub, input.pin as Wire);
    const id = crypto.randomUUID();
    // Snapshot awake peers only. Pairing never provisions, wakes a fleet, or trusts a future replacement.
    const vms = this.hub.fleet.connected().filter((vm) => {
      const preview = this.hub.fleet.backend(vm)?.peerPreview();
      return preview && (this.hub.inboundChannel || !new Headers(preview.headers).has("authorization")) && supported(this.hub.nativeConfig(vm)?.environment);
    });
    if (!vms.length || (pin && !vms.includes(pin.vmId))) return invalid();
    const prepared = await Promise.all(vms.map((vm) => prepareTarget(this.hub, id, vm, access, signal)));
    if (!this.hub.managesLinks(manager)) return denied();
    const expiresAt = Math.min(Date.now() + pairingLinkMs, ...prepared.map((entry) => entry.expiresAt));
    const credential = Array.from(crypto.getRandomValues(new Uint8Array(12)), (byte) => alphabet[byte % alphabet.length]).join("");
    const label = str(input.label)?.trim().slice(0, 80) || "VM Bridge link";
    this.save({ id, manager, label, access, expiresAt, targets: prepared.map((entry) => entry.target), pin, hash: hashToken(credential), state: "pairing" });
    return Response.json({ id, credential, label, expiresAt: new Date(expiresAt).toISOString(), purpose: "peer-link", access });
  }

  async handle(request: Request, url: URL) {
    const path = url.pathname;
    if (request.headers.has("origin")) return denied();
    if (request.method !== (reads.has(path) ? "GET" : "POST")) return invalid();
    if (oauth.has(path)) return this.authorize(request, url);
    const token = request.headers.get("authorization")?.match(/^Bearer (.+)$/)?.[1];
    const hash = token && hashToken(token);
    const grant = hash && this.grants().find((row) => row.state === "active" && row.hash === hash);
    if (!grant) return new Response(null, { status: 401 });
    return this.mcp.handle(grant, request, url);
  }

  private async authorize(request: Request, url: URL) {
    const { pathname: path, origin } = url;
    const resource = origin + "/mcp";
    if (path === "/oauth/mcp/register") {
      const input = await json(request);
      const label = str(input.client_name)?.trim().slice(0, 100);
      if (
        !label ||
        input.software_id !== softwareId ||
        !Array.isArray(input.redirect_uris) ||
        input.redirect_uris.length !== 1 ||
        input.redirect_uris[0] !== redirectUri
      ) {
        return Response.json({ error: "invalid_client_metadata", error_description: "Only T3 peer links are supported." }, { status: 400 });
      }
      // Stateless registration: an unauthenticated visitor cannot fill the database.
      const client = this.hub.store.encryption.seal(label, "peer-client:" + resource);
      return Response.json(
        {
          client_id: client,
          client_name: label,
          redirect_uris: [redirectUri],
          grant_types: ["authorization_code"],
          response_types: ["code"],
          token_endpoint_auth_method: "none",
        },
        { status: 201 },
      );
    }
    if (path === "/oauth/mcp/decision") {
      const { authorization: auth, decision } = (await json(request)) as { authorization: Wire; decision: Wire };
      const client = str(auth?.client_id);
      const proof = str(auth?.code_challenge);
      const code = str(decision?.code)?.trim().toUpperCase();
      const hash = code && hashToken(code);
      const grant = hash && this.grants().find((row) => row.state === "pairing" && row.hash === hash);
      if (
        !client ||
        !proof ||
        !/^[\w-]{43}$/.test(proof) ||
        auth.code_challenge_method !== "S256" ||
        auth.redirect_uri !== redirectUri ||
        auth.resource !== resource ||
        auth.response_type !== "code" ||
        !grant ||
        decision._tag !== "pairing-code" ||
        decision.access !== grant.access ||
        !this.hub.managesLinks(grant.manager)
      ) {
        return Response.json({ _tag: "AuthMcpApprovalError", message: "Invalid or expired peer pairing code." }, { status: 400 });
      }
      const label = this.hub.store.encryption.open(client, "peer-client:" + resource);
      const value = newToken();
      const state = { client, challenge: proof, resource };
      this.save({ ...grant, label, state, hash: hashToken(value), expiresAt: Math.min(grant.expiresAt, Date.now() + 60_000) });
      return Response.json({ redirectTo: redirectUri + "?" + new URLSearchParams({ code: value, state: str(auth.state) ?? "", iss: origin }) });
    }
    const form = new URLSearchParams(await request.text());
    if (path === "/oauth/mcp/revoke") {
      const hash = hashToken(form.get("token") ?? "");
      const grant = this.grants().find((row) => row.state === "active" && row.hash === hash);
      if (grant) await this.revoke(grant);
      return new Response(null);
    }
    const hash = hashToken(form.get("code") ?? "");
    const grant = this.grants().find((row) => row.hash === hash);
    if (!grant || typeof grant.state !== "object") return badGrant();
    const { state } = grant;
    this.save({ ...grant, hash: "", state: "redeeming" });
    const verifier = form.get("code_verifier") ?? "";
    if (
      form.get("grant_type") !== "authorization_code" ||
      form.get("redirect_uri") !== redirectUri ||
      form.get("client_id") !== state.client ||
      form.get("resource") !== resource ||
      state.resource !== resource ||
      !/^[\w.~\-]{43,128}$/.test(verifier) ||
      challenge(verifier) !== state.challenge ||
      !this.hub.managesLinks(grant.manager)
    ) {
      await this.revoke(grant);
      return badGrant();
    }
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(30_000)]);
    const started = Date.now();
    const results = await Promise.allSettled(grant.targets.map((target) => redeemTarget(this.hub, grant.id, target, grant.access, grant.label, signal)));
    const issued = results.flatMap((result) => (result.status === "fulfilled" ? [result.value] : []));
    const targets = issued.map((entry) => entry.target);
    if (
      targets.length !== results.length ||
      !this.hub.managesLinks(grant.manager) ||
      !this.grants().some((row) => row.id === grant.id && row.state === "redeeming")
    ) {
      await this.revoke({ ...grant, targets, state: "active" });
      return badGrant();
    }
    const token = newToken();
    const seconds = Math.min(clientSessionMs / 1000, ...issued.map((entry) => entry.seconds));
    this.save({ ...grant, targets, hash: hashToken(token), state: "active", expiresAt: started + seconds * 1000 });
    const scopes = ["orchestration:read"];
    if (grant.access !== "read-only") scopes.push("orchestration:operate");
    if (grant.access === "full-access") scopes.push("settings:write", "source-control:write");
    return Response.json({ access_token: token, token_type: "Bearer", expires_in: seconds, scope: scopes.join(" ") });
  }

  private async revoke(grant: Grant) {
    this.hub.settings.set(
      "inboundPeers",
      this.grants().filter((row) => row.id !== grant.id),
    );
    this.mcp.close(grant.id);
    if (grant.state === "active") await Promise.allSettled(grant.targets.map((target) => this.endTarget(grant.id, target)));
  }

  private async endTarget(id: string, target: Target) {
    const { send } = await destination(this.hub, target, AbortSignal.timeout(3000), false);
    await send("/oauth/mcp/revoke", new URLSearchParams({ token: targetBearer(this.hub, id, target) }));
  }

  expire() {
    this.mcp.expire();
  }

  close() {
    this.mcp.close();
  }
}
