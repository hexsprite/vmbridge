import { bundleUpload } from "../vm/peer-agent.ts";
import { hashToken } from "../auth/tokens.ts";
import type { Hub } from "./hub.ts";
import type { Grant, Pin } from "./inbound-peers.ts";
import { launchPrefix } from "./peer-runs.ts";
import { destination, type Target } from "./peer-target.ts";
import { str, type Wire } from "./types.ts";

const protocol = "2025-06-18";
const initialize = {
  jsonrpc: "2.0",
  id: 0,
  method: "initialize",
  params: { protocolVersion: protocol, capabilities: {}, clientInfo: { name: "t3code-peer", version: "1" } },
};
const initialized = { jsonrpc: "2.0", method: "notifications/initialized" };
const invalid = () => new Response(null, { status: 400 });
const missing = () => new Response(null, { status: 404 });
const unknownThread = () => Response.json({ error: "thread_not_found" }, { status: 404 });
const message = (data: Wire) => Response.json({ jsonrpc: "2.0", ...data });
const toolResult = (value: Wire): Wire & { structuredContent: Wire } => ({
  content: [{ type: "text", text: JSON.stringify(value) }],
  structuredContent: value,
});

function matchesSender(pin: Pin, headers: Headers) {
  if (!pin.senderThreadId) return true;
  const [env, thread] = headers.get("t3-sender-thread")?.split("/") ?? [];
  return env && thread && decodeURIComponent(env) === pin.senderEnvironmentId && decodeURIComponent(thread) === pin.senderThreadId;
}

export async function decode(response: Response) {
  const raw = await response.text();
  const text = response.headers.get("content-type")?.includes("text/event-stream")
    ? raw
        .split("\n")
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).trim())
        .join("")
    : raw;
  return JSON.parse(text) as { result?: Wire & { structuredContent?: Wire }; error?: Wire };
}

/** One outside session, independent native T3 sessions. No tool or linked read uses the VM's admin connection. */
export class PeerMcp {
  private readonly sessions = new Map<string, { controller: AbortController; native: Map<string, string>; expiresAt: number }>();

  constructor(
    private readonly hub: Hub,
    private readonly bearer: (grant: Grant, target: Target) => Promise<string>,
  ) {}

  close(id?: string) {
    for (const [key, session] of this.sessions) {
      if (id && id !== key) continue;
      this.sessions.delete(key);
      session.controller.abort();
    }
  }

  limitExpiry(grant: Grant) {
    const session = this.sessions.get(grant.id);
    if (session) session.expiresAt = Math.min(session.expiresAt, grant.expiresAt);
  }

  expire() {
    for (const [id, session] of this.sessions) if (session.expiresAt <= Date.now()) this.close(id);
  }

  async handle(grant: Grant, request: Request, url: URL) {
    const session = this.sessions.get(grant.id) ?? { controller: new AbortController(), native: new Map<string, string>(), expiresAt: grant.expiresAt };
    session.expiresAt = grant.expiresAt;
    this.sessions.set(grant.id, session);
    const signal = AbortSignal.any([session.controller.signal, request.signal]);
    if (url.pathname !== "/mcp") {
      const thread = url.searchParams.get("thread");
      if (!thread || url.searchParams.getAll("thread").length !== 1) return invalid();
      const owner = this.hub.store.threadVm(thread);
      const target = grant.targets.find((row) => row.vmId === owner);
      if (!target) return unknownThread();
      const { send } = await destination(this.hub, target, signal);
      const headers = new Headers({ authorization: "Bearer " + (await this.bearer(grant, target)) });
      if (this.hub.store.threadVm(thread) !== owner) return unknownThread();
      const response = await send(url.pathname + url.search, undefined, headers);
      return new Response(response.body, { status: response.status, headers: { "content-type": response.headers.get("content-type") ?? "application/json" } });
    }

    const envelope = (await request.json()) as Wire;
    signal.throwIfAborted();
    const { id, method } = envelope;
    const limit = request.headers.get("t3-mode-limit");
    if (!limit || !/^(approval-required|auto-accept-edits|auto|full-access)\/(default|plan)$/.test(limit) || envelope.jsonrpc !== "2.0") return invalid();
    const sessionId = this.hub.store.encryption.fingerprint("peer-session:" + grant.hash);
    if (method === "initialize") {
      if ((envelope.params as Wire)?.protocolVersion !== protocol) return invalid();
      const response = message({ id, result: { protocolVersion: protocol, capabilities: { tools: {} }, serverInfo: { name: "VM Bridge", version: "1" } } });
      response.headers.set("mcp-session-id", sessionId);
      return response;
    }
    if (request.headers.get("mcp-session-id") !== sessionId) return missing();
    if (request.headers.get("mcp-protocol-version") !== protocol) return invalid();
    if (method === "notifications/initialized") return new Response(null, { status: 202 });
    const params = envelope.params as Wire;
    const name = str(params?.name);
    const args = (params?.arguments ?? {}) as Wire;
    if (method !== "tools/call" || !name || typeof args !== "object" || Array.isArray(args) || args.environmentId !== undefined) return invalid();
    const invoke = (target: Target, input: Wire) => this.call(grant, target, session.native, request.headers, name, input, signal);
    if (name === "t3_project_list" || name === "t3_thread_list") return this.list(grant, id, name, args, invoke);

    const owner = "peer:" + grant.id;
    if (name === "t3_attachment_prepare_upload") {
      const upload = args.upload as Wire;
      if (grant.access === "read-only" || upload?.type !== "file" || upload.mimeType !== "application/x-git-bundle") return invalid();
      return message({ id, result: toolResult(this.hub.attachments.mint(upload, owner)) });
    }

    const target = this.route(grant, name, args, request.headers);
    if (target === "approval") {
      const failure = { _tag: "OrchestratorMcpFailure", code: "invalid_request",
        message: "This link does not cover the prepared VM. Call vmbridge_prepare_run again with the same runId for approval, then retry this launch." };
      return message({ id, result: { isError: true, content: [{ type: "text", text: JSON.stringify(failure) }] } });
    }
    if (!target) return missing();
    if (name === "t3_thread_import" && args.bundle) {
      const bundle = args.bundle as Wire;
      const held = str(bundle.attachmentId);
      if (grant.access === "read-only" || !held) return invalid();
      const native = await this.hub.attachments.sendBundle(held, owner, target.vmId, async (upload, file) => {
        const prepared = await this.call(grant, target, session.native, request.headers, "t3_attachment_prepare_upload", { upload }, signal);
        if (prepared instanceof Response || prepared.result?.isError) throw new Error();
        const slot = prepared.result?.structuredContent;
        const path = str(slot?.relativeUrl);
        const attachment = str(slot?.attachmentId);
        if (!attachment || !path || !bundleUpload.test(path)) throw new Error();
        const { send } = await destination(this.hub, target, signal);
        const result = await send(path, await file.arrayBuffer(), new Headers({ "content-type": file.type }));
        if (result.status !== 204) throw new Error();
        return attachment;
      });
      if (!native) return missing();
      args.bundle = { ...bundle, attachmentId: native };
    }
    const result = await invoke(target, args);
    if (result instanceof Response) return result;
    const value = result.result?.structuredContent;
    if (value && !result.result?.isError) {
      const thread = str(value.threadId);
      if ((name === "t3_thread_launch" || name === "t3_thread_import") && thread && !this.hub.store.claimThread(thread, target.vmId)) return missing();
      if (thread && typeof value.runId === "string" && this.hub.store.threadVm(thread) === target.vmId) {
        this.hub.store.saveCommand("peer-run:" + hashToken(value.runId), target.vmId, "", thread);
      }
    }
    return message({ id, ...result });
  }

  private route(grant: Grant, name: string, args: Wire, headers: Headers) {
    const { store } = this.hub;
    const thread = str(args.threadId);
    const project = str(args.projectId);
    const run = str(args.runId);
    const owner = thread && store.threadVm(thread);
    if (args.threadId !== undefined && !owner) return;
    if (args.projectId !== undefined && !project) return;
    const knownRun = run ? store.command("peer-run:" + hashToken(run)) : undefined;
    if (knownRun && thread && knownRun.threadId !== thread) return;
    const launch = name === "t3_thread_launch" || name === "t3_thread_import";
    const handoff = name === "t3_thread_import" ? str((args.source as Wire | undefined)?.handoffId) : undefined;
    const key = handoff ? "peer-import:" + hashToken(JSON.stringify([grant.id, handoff]))
      : launch && str(args.clientRequestId) ? "peer-launch:" + hashToken(JSON.stringify([grant.id, args.clientRequestId])) : undefined;
    const previous = key ? store.command(key) : undefined;
    if (previous && previous.fingerprint !== (project ?? "")) return;
    // Read again after the request body: a simultaneous launch can spend a pin only once.
    const grants = this.hub.settings.get("inboundPeers");
    const current = grants.find((row) => row.id === grant.id && row.expiresAt > Date.now());
    if (!current) return;
    const pending = this.hub.settings.get("incomingRuns");
    if (project?.startsWith(launchPrefix)) {
      if (name !== "t3_thread_launch" || !key || current.access === "read-only" || thread || run || args.scratch) return;
      const choice = pending.find((row) => row.launchProjectId === project && matchesSender(row, headers));
      if (!choice || choice.expiresAt <= Date.now() || !this.hub.managesLinks(choice.manager)) return;
      const spent = store.command(project);
      if (spent && (spent.fingerprint !== key || spent.vmId !== choice.vmId)) return;
      if (previous && previous.vmId !== choice.vmId) return;
      if (!store.project(choice.projectId)?.vms.some((row) => row.vmId === choice.vmId && row.checkoutPath)) return;
      const target = current.targets.find((row) => row.vmId === choice.vmId);
      if (!target) {
        choice.requestedGrant = current.id;
        this.hub.settings.set("incomingRuns", pending);
        return "approval" as const;
      }
      if (target.environmentId !== choice.environmentId) return;
      store.db.transaction(() => {
        if (!spent) store.saveCommand(project, choice.vmId, key, null);
        if (!previous) store.saveCommand(key, choice.vmId, project, null);
      });
      args.projectId = choice.projectId;
      return target;
    }
    const incoming = !previous && launch && project ? pending.find((row) =>
      !row.launchProjectId && row.expiresAt > Date.now() && row.projectId === project && matchesSender(row, headers)) : undefined;
    if (incoming && (!this.hub.managesLinks(incoming.manager) ||
        !current.targets.some((row) => row.vmId === incoming.vmId && row.environmentId === incoming.environmentId))) return;
    const prepared = incoming ?? (current.pin && matchesSender(current.pin, headers) ? current.pin : undefined);
    const pin = !previous && launch && prepared?.projectId === project ? prepared : undefined;
    let vmId: string | undefined;
    try {
      if (thread || project || run) {
        const registered = project ? store.project(project) : undefined;
        const primary = registered?.vms.find((row) => row.checkoutPath && current.targets.some((target) => target.vmId === row.vmId) &&
          (!launch || this.hub.mayHold(registered, row.vmId)));
        if (registered && !primary) return;
        const selected = previous?.vmId ?? pin?.vmId ?? knownRun?.vmId;
        vmId = this.hub.route(
          { threadId: thread, projectId: project, runId: run, workspaceStrategy: args.workspaceStrategy },
          selected ?? (thread || run ? undefined : primary?.vmId),
        );
        if (registered && !registered.vms.some((row) => row.vmId === vmId && row.checkoutPath)) return;
      } else if (["orchestrator_capabilities", "t3_project_create", "t3_project_clone"].includes(name) || (launch && args.scratch === true)) {
        vmId = previous?.vmId ?? (name === "orchestrator_capabilities" ? prepared?.vmId : undefined) ??
          current.targets.find((target) => name === "orchestrator_capabilities" || this.hub.mayHold(undefined, target.vmId))?.vmId;
      }
    } catch {
      return;
    }
    const target = current.targets.find((row) => row.vmId === vmId);
    if (!target) return;
    if (key && !previous) store.saveCommand(key, target.vmId, project ?? "", null);
    if (incoming) {
      this.hub.settings.set("incomingRuns", pending.filter((row) => row !== incoming && row.expiresAt > Date.now()));
    } else if (pin) {
      delete current.pin;
      this.hub.settings.set("inboundPeers", grants);
    }
    return target;
  }

  /** Keep T3's own visibility filters. Only a read-only list is fanned out, never a launch or a message. */
  private async list(
    grant: Grant,
    id: unknown,
    name: string,
    args: Wire,
    invoke: (target: Target, input: Wire) => Promise<Response | Awaited<ReturnType<typeof decode>>>,
  ) {
    const projects = name === "t3_project_list";
    const field = projects ? "projects" : "threads";
    const cursor = Number(args.cursor ?? 0);
    const limit = Number(args.limit ?? (projects ? 20 : 10));
    if (!Number.isSafeInteger(cursor) || cursor < 0 || !Number.isSafeInteger(limit) || limit <= 0 || limit > 100) return invalid();
    const rows = new Map<string, Wire>();
    const projectId = projects || args.allProjects === true ? undefined : str(args.projectId);
    if (!projects && !projectId && args.allProjects !== true) return invalid();
    const project = projectId ? this.hub.store.project(projectId) : undefined;
    let targets = grant.targets;
    if (project) {
      targets = targets.filter((target) => project.vms.some((row) => row.vmId === target.vmId && row.checkoutPath));
    } else if (projectId) {
      const owner = this.hub.routeOrNull({ projectId });
      targets = targets.filter((target) => target.vmId === owner);
    }
    if (!targets.length) return missing();
    let total = 0;
    let more = false;
    for (const target of targets) {
      // Only T3 can filter peer-visible rows. Skip offline VMs instead of exposing cached admin data.
      if (!this.hub.fleet.backend(target.vmId)) continue;
      let offset = 0;
      do {
        const page = { cursor: offset, limit: 100 };
        const { statuses, titleContains, settled, snoozed, includeSubagents } = args;
        const result = await invoke(
          target,
          projects
            ? page
            : {
                ...page,
                projectId,
                allProjects: args.allProjects,
                statuses,
                titleContains,
                settled,
                snoozed,
                includeSubagents,
              },
        );
        if (result instanceof Response) return result;
        const value = result.result?.structuredContent;
        if (result.result?.isError || !value) return message({ id, ...result });
        for (const row of value[field] as Wire[]) {
          const key = str(projects ? row.id : row.threadId);
          if (!key || (!projects && !this.hub.store.claimThread(key, target.vmId))) continue;
          if (!rows.has(key)) rows.set(key, row);
        }
        if (!projects && offset === 0) total += Number(value.total);
        const next = value.nextCursor;
        if (typeof next !== "number" || next <= offset) break;
        if (rows.size >= cursor + limit) {
          more = true;
          break;
        }
        offset = next;
      } while (true);
      if (projects && (more || rows.size > cursor + limit)) break;
    }
    const items = [...rows.values()].slice(cursor, cursor + limit);
    const nextCursor = more || rows.size > cursor + limit ? cursor + limit : null;
    return message({
      id,
      result: toolResult({ [field]: items, nextCursor, ...(projects ? {} : { total, projectId: projectId ?? null, currentThreadId: null }) }),
    });
  }

  private async call(grant: Grant, target: Target, sessions: Map<string, string>, incoming: Headers, name: string, args: Wire, signal: AbortSignal) {
    const release = this.hub.fleet.lease(target.vmId);
    try {
      const list = name === "t3_project_list" || name === "t3_thread_list";
      const { send } = await destination(this.hub, target, signal, !list);
      const headers = new Headers({ authorization: "Bearer " + (await this.bearer(grant, target)), accept: "application/json, text/event-stream" });
      for (const key of ["t3-mode-limit", "t3-sender-thread", "t3-link-label"]) {
        const value = incoming.get(key);
        if (value) headers.set(key, value);
      }
      const post = (data: Wire) => send("/mcp", JSON.stringify(data), headers);
      const tool = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: this.hub.into(args, target.vmId) } };
      const existing = sessions.get(target.vmId);
      const attach = (id: string) => {
        headers.set("mcp-session-id", id);
        headers.set("mcp-protocol-version", protocol);
      };
      const start = async () => {
        headers.delete("mcp-session-id");
        headers.delete("mcp-protocol-version");
        const response = await post(initialize);
        const session = response.headers.get("mcp-session-id");
        await response.body?.cancel();
        if (!response.ok || !session) return new Response(null, { status: response.ok ? 502 : response.status });
        attach(session);
        const ready = await post(initialized);
        await ready.body?.cancel();
        if (!ready.ok) return new Response(null, { status: ready.status });
        sessions.set(target.vmId, session);
        return post(tool);
      };
      if (existing) attach(existing);
      let response = existing ? await post(tool) : await start();
      // T3 returns 404 for a session lost across restart, before dispatching the tool.
      if (existing && response.status === 404) {
        await response.body?.cancel();
        response = await start();
      }
      if (!response.ok) {
        await response.body?.cancel();
        return new Response(null, { status: response.status });
      }
      const { result, error } = await decode(response);
      signal.throwIfAborted();
      if (error) return { error };
      if (!result) throw new Error();
      const translated = this.hub.out(result, target.vmId) as typeof result;
      if (translated.structuredContent && !translated.isError) return { result: toolResult(translated.structuredContent) };
      return { result: translated };
    } finally {
      release();
    }
  }
}
