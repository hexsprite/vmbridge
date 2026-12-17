import { clientSessionMs, pairingLinkMs } from "../auth/clients.ts";
import { hashToken, newToken } from "../auth/tokens.ts";
import type { VmRow } from "../store.ts";
import type { Hub } from "./hub.ts";
import { PeerMcp } from "./peer-mcp.ts";
import {
  challenge,
  destination,
  prepareTarget,
  redeemTarget,
  redirectUri,
  softwareId,
  supported,
  targetBearer,
  type Approval,
  type Target,
} from "./peer-target.ts";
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

function candidate(hub: Hub, vm: VmRow, manager: string): Approval | undefined {
  const environment = hub.nativeConfig(vm.id)?.environment;
  const environmentId = str(environment?.environmentId);
  if (vm.state === "gone" || !environmentId || !supported(environment)) return;
  const preview = hub.fleet.backend(vm.id)?.peerPreview();
  if (preview) {
    if (!hub.inboundChannel && new Headers(preview.headers).has("authorization")) return;
  } else if (vm.state !== "sleeping" || !vm.sandboxId) return;
  return { vmId: vm.id, environmentId, sealed: null, manager };
}

/** Outside agents can only spend a manager's one-use approval. They cannot request a VM credential. */
export class InboundPeers {
  private readonly mcp: PeerMcp;
  private readonly activating = new Map<string, Promise<void>>();

  constructor(private readonly hub: Hub) {
    this.mcp = new PeerMcp(hub, (grant, target) => this.bearer(grant, target));
  }

  private grants() {
    return this.hub.settings.get("inboundPeers").filter((grant) => grant.expiresAt > Date.now());
  }

  private save(grant: Grant) {
    this.hub.settings.set("inboundPeers", [...this.grants().filter((row) => row.id !== grant.id), grant]);
  }

  private active(grant: Grant) {
    const current = this.grants().find((row) => row.id === grant.id && row.state === "active" && row.hash === grant.hash && row.access === grant.access);
    if (!current) throw new Error();
    return current;
  }

  /** Concurrent reads and tools share one native sign-in. A cancelled caller cannot cancel another's sign-in. */
  private async bearer(grant: Grant, target: Target) {
    const current = () => this.active(grant).targets.find((row) => row.vmId === target.vmId && row.environmentId === target.environmentId);
    const saved = current();
    if (!saved) throw new Error();
    if (saved.sealed !== null) return targetBearer(this.hub, grant.id, saved);
    await this.activate(grant, saved);
    const issued = current();
    if (!issued?.sealed) throw new Error();
    return targetBearer(this.hub, grant.id, issued);
  }

  private activate(grant: Grant, target: Approval, pin?: Pin, signal?: AbortSignal) {
    const key = JSON.stringify([grant.id, target.vmId]);
    const pending = this.activating.get(key);
    if (pending) {
      if (pin) throw new Error(); // A different manager request cannot spend an in-flight approval.
      return pending;
    }
    const task = this.issueTarget(grant, target, pin, signal).finally(() => this.activating.delete(key));
    this.activating.set(key, task);
    return task;
  }

  private async issueTarget(grant: Grant, target: Approval, pin?: Pin, signal = AbortSignal.timeout(30_000)) {
    const check = () => {
      const current = this.active(grant);
      const approved = current.targets.find((row) => row.vmId === target.vmId);
      if (!this.hub.managesLinks(target.manager)) throw new Error();
      if (pin) {
        if (approved || !this.hub.store.project(pin.projectId)?.vms.some((row) => row.vmId === pin.vmId && row.checkoutPath)) throw new Error();
      } else if (approved?.sealed !== null || approved.environmentId !== target.environmentId || approved.manager !== target.manager) throw new Error();
      return current;
    };
    check();
    const prepared = await prepareTarget(this.hub, grant.id, target, grant.access, signal, check);
    const started = Date.now();
    const added = await redeemTarget(this.hub, grant.id, prepared.target, grant.access, grant.label, signal, check);
    try {
      // Merge into the latest grant so a concurrent pin, launch or other VM's sign-in survives.
      const current = check();
      if (pin) {
        current.targets.push(added.target);
        current.pin = pin;
      } else current.targets = current.targets.map((row) => (row.vmId === target.vmId ? added.target : row));
      current.expiresAt = Math.min(current.expiresAt, started + added.seconds * 1000);
      if (current.expiresAt <= Date.now()) throw new Error();
      this.save(current);
      this.mcp.limitExpiry(current);
    } catch (error) {
      await this.endTarget(grant.id, added.target);
      throw error;
    }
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
      if (!grant || (input.access !== undefined && input.access !== grant.access)) return invalid();
      if (input.launchProjectId !== undefined) {
        // Extend only the grant that actually attempted this launch. A normal pin
        // would redirect an unrelated launch from the same source thread.
        const run = this.hub.settings.get("incomingRuns").find((row) => row.launchProjectId === input.launchProjectId &&
          row.requestedGrant === grant.id && row.manager === manager && row.expiresAt > Date.now());
        if (!run || run.vmId !== input.vmId || run.environmentId !== input.environmentId ||
            input.access !== grant.access || grant.access === "read-only" || grant.targets.some((row) => row.vmId === run.vmId)) return invalid();
        const vm = this.hub.store.vm(run.vmId);
        const target = vm && candidate(this.hub, vm, manager);
        if (!target || target.environmentId !== run.environmentId ||
            !this.hub.store.project(run.projectId)?.vms.some((row) => row.vmId === run.vmId && row.checkoutPath)) return invalid();
        this.save({ ...grant, targets: [...grant.targets, target] });
        return Response.json({ added: true });
      }
      const pin = pinFor(this.hub, input);
      const vm = this.hub.store.vm(pin.vmId);
      const target = vm && candidate(this.hub, vm, manager);
      if (!target) return invalid();
      const existing = grant.targets.find((row) => row.vmId === pin.vmId);
      if (existing && existing.environmentId !== target.environmentId) return invalid();
      if (!existing && this.hub.fleet.backend(pin.vmId)) {
        await this.activate(grant, target, pin, signal);
      } else {
        if (!existing) grant.targets.push(target);
        else if (existing.sealed === null) existing.manager = manager;
        this.save({ ...grant, pin });
      }
      return Response.json({ pinned: true });
    }
    const access = str(input.access);
    if (path !== "/api/auth/pairing-token" || input.purpose !== "peer-link" || !access || !accessLevels.has(access)) return invalid();
    const pin = input.pin === undefined ? undefined : pinFor(this.hub, input.pin as Wire);
    const id = crypto.randomUUID();
    // Freeze membership at approval. A future machine cannot join by waking or matching a sender.
    const awake: Approval[] = [];
    const sleeping: Approval[] = [];
    for (const vm of this.hub.store.vms()) {
      const target = candidate(this.hub, vm, manager);
      if (!target) continue;
      if (this.hub.fleet.backend(vm.id)) awake.push(target);
      else sleeping.push(target);
    }
    if (!awake.length && !sleeping.length) return invalid();
    if (pin && ![...awake, ...sleeping].some((target) => target.vmId === pin.vmId)) return invalid();
    const prepared = await Promise.all(awake.map((target) => prepareTarget(this.hub, id, target, access, signal)));
    const targets = [...prepared.map((entry) => entry.target), ...sleeping];
    if (!this.hub.managesLinks(manager)) return denied();
    const expiresAt = Math.min(Date.now() + pairingLinkMs, ...prepared.map((entry) => entry.expiresAt));
    const credential = Array.from(crypto.getRandomValues(new Uint8Array(12)), (byte) => alphabet[byte % alphabet.length]).join("");
    const label = str(input.label)?.trim().slice(0, 80) || "VM Bridge link";
    this.save({ id, manager, label, access, expiresAt, targets, pin, hash: hashToken(credential), state: "pairing" });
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
    const results = await Promise.allSettled(
      grant.targets.filter((target) => target.sealed !== null).map((target) => redeemTarget(this.hub, grant.id, target, grant.access, grant.label, signal)),
    );
    const issued = results.flatMap((result) => (result.status === "fulfilled" ? [result.value] : []));
    const targets = [...issued.map((entry) => entry.target), ...grant.targets.filter((target) => target.sealed === null)];
    if (
      issued.length !== results.length ||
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
    if (target.sealed === null) return;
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
