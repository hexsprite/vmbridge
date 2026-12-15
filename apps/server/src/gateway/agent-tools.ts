import { message } from "../fleet.ts";
import type { Traffic } from "../traffic.ts";
import type { Backend } from "../vm/backend.ts";
import type { Hub } from "./hub.ts";
import type { RpcClient } from "./rpc.ts";
import { str, type Wire } from "./types.ts";

/** What these handlers use of `Rpc`'s request. */
export interface ToolCall {
  readonly id: string | number;
  readonly tag: string;
  readonly payload: Wire;
  readonly client: RpcClient;
  /** Set once the request reaches a VM, which then records the traffic with the VM's timing. */
  forwarded?: boolean;
}

const exit = (call: ToolCall, result: Wire) => call.client.send({ _tag: "Exit", requestId: call.id, exit: result });
const answer = (call: ToolCall, value: unknown) => exit(call, { _tag: "Success", value });
const refuse = (call: ToolCall, error: Wire) => exit(call, { _tag: "Failure", cause: [{ _tag: "Fail", error }] });

/** A VM that runs, or is already being woken or reconnected. */
const running = new Set(["ready", "busy", "starting"]);

/**
 * Requests about what a thread's agent uses and shows: its MCP apps, the tools and MCP servers it loads, and images
 * sent with its messages. Each goes to the one VM its thread is on, as the client sent it.
 */
export class AgentTools {
  constructor(
    private readonly hub: Hub,
    private readonly traffic: Traffic,
  ) {}

  handlers(): Record<string, (call: ToolCall) => unknown> {
    return {
      "mcpApps.toolInfo": (call) => this.app(call),
      "mcpApps.readResource": (call) => this.app(call),
      "mcpApps.callTool": (call) => this.app(call),
      "mcpApps.updateModelContext": (call) => this.app(call),
      "tools.list": (call) => this.toolsList(call),
      "tools.agentMcpServers": (call) => this.agentMcpServers(call),
      // VM Bridge runs no MCP gateway and signs in to no MCP server: each VM's agents keep their own sign-ins.
      "mcpGateway.servers": (call) => answer(call, { enabled: false, servers: [] }),
      "mcpGateway.serverIcons": (call) => answer(call, { icons: {} }),
      "assets.persistChatAttachments": (call) => this.persist(call),
    };
  }

  /**
   * An MCP app's request, for its thread's VM. Tool arguments and results are the app's own, so nothing in them is
   * read, rewritten or routed by.
   *
   * T3 answers all but `updateModelContext` from the thread's live agent session, and a VM's sessions end when it
   * sleeps, so those do not wake a sleeping VM: T3 would only answer that the session stopped. They wait for a VM
   * that is already waking or reconnecting. `updateModelContext` saves a note for the thread's next turn, so it wakes
   * the VM. Calls and notes hold the VM awake until T3 answers.
   */
  private async app(call: ToolCall) {
    const threadId = str(call.payload.threadId);
    if (!threadId) throw new Error("This request names no thread.");
    const fail = (reason: string) => refuse(call, { _tag: "McpAppRequestError", threadId, reason });
    const vmId = this.hub.store.threadVm(threadId);
    const state = vmId ? this.hub.store.vm(vmId)?.state : undefined;
    if (!vmId || !state || state === "gone") return fail("not-an-app");
    const saves = call.tag === "mcpApps.updateModelContext";
    // T3 takes a note only for the app's thread or a fork of it, which T3 makes on the same VM.
    const conversationVm = saves ? this.hub.store.threadVm(String(call.payload.conversationThreadId)) : null;
    if (conversationVm && conversationVm !== vmId) return fail("not-an-app");
    if (!saves && !this.hub.fleet.backend(vmId) && !running.has(state)) return fail("session-stopped");
    const release = saves || call.tag === "mcpApps.callTool" ? this.hub.fleet.lease(vmId) : () => {};
    const id = String(call.id);
    let interrupted = false;
    const interrupt = () => {
      interrupted = true;
      release();
    };
    call.client.cancels.set(id, interrupt);
    let backend: Backend;
    try {
      backend = await this.hub.fleet.ensure(vmId);
    } catch (error) {
      release();
      // An interrupted request gets no answer, not even this failure.
      if (interrupted) return;
      throw error;
    } finally {
      if (call.client.cancels.get(id) === interrupt) call.client.cancels.delete(id);
    }
    if (interrupted || !call.client.open()) {
      release();
      return;
    }
    this.send(call, vmId, backend, release);
  }

  /**
   * What a thread's agents, or a new thread's in a project, load, from the VM that runs them. A read: a VM that is not
   * awake is not woken for it.
   */
  private toolsList(call: ToolCall) {
    const threadId = str(call.payload.threadId);
    const projectId = str(call.payload.projectId);
    const fail = (text: string) => refuse(call, { _tag: "AgentToolsListError", message: text });
    const vmId = threadId ? this.hub.store.threadVm(threadId) : projectId ? this.hub.routeOrNull({ projectId }) : null;
    if (!vmId) return fail(threadId ? `Couldn't read thread ${threadId}.` : "VM Bridge cannot tell which VM this is for. Use a project or an existing thread.");
    const backend = this.hub.fleet.backend(vmId);
    if (!backend) return fail("This VM is asleep. Sending a message wakes it.");
    this.send(call, vmId, backend);
  }

  /**
   * The MCP servers agents load from their own configs on every awake VM, merged: one several VMs' agents load is
   * listed once, with every place it came from. A read: sleeping VMs are not woken, so theirs are missing.
   */
  private async agentMcpServers(call: ToolCall) {
    const vmIds = this.hub.fleet.connected();
    const controller = new AbortController();
    const id = String(call.id);
    const interrupt = () => controller.abort();
    call.client.cancels.set(id, interrupt);
    const answers = await Promise.all(
      vmIds.map((vmId) =>
        this.hub.fleet
          .backend(vmId)
          ?.call<{ servers?: Wire[] }>(call.tag, {}, undefined, controller.signal)
          .catch(() => undefined),
      ),
    );
    if (call.client.cancels.get(id) === interrupt) call.client.cancels.delete(id);
    if (controller.signal.aborted || !call.client.open()) return;
    const servers = new Map<string, Wire & { sources: Wire[] }>();
    for (const [index, found] of answers.entries()) {
      for (const server of found?.servers ?? []) {
        // A project's folder, as clients name it.
        const sources = ((server.sources ?? []) as Wire[]).map((source) =>
          typeof source.project === "string" ? { ...source, project: (this.hub.out({ cwd: source.project }, vmIds[index]!) as Wire).cwd } : source,
        );
        const key = JSON.stringify([server.name, server.transport ?? null, server.unsupported ?? null]);
        const seen = servers.get(key);
        if (!seen) {
          servers.set(key, { ...server, sources });
          continue;
        }
        const known = new Set(seen.sources.map((source) => JSON.stringify(source)));
        seen.sources.push(...sources.filter((source) => !known.has(JSON.stringify(source))));
      }
    }
    answer(call, { servers: [...servers.values()] });
  }

  /**
   * Images a client sends inline, before the message that sends them. A thread on a connected VM gets them there. For
   * any other, such as a new thread before its launch picks a VM, VM Bridge holds them under the IDs T3 would give
   * them, and hands them to the VM the message goes to (see `ChatAttachments`).
   */
  private persist(call: ToolCall) {
    const threadId = str(call.payload.threadId);
    const vmId = threadId ? this.hub.store.threadVm(threadId) : null;
    const backend = vmId ? this.hub.fleet.backend(vmId) : undefined;
    if (vmId && backend) return this.send(call, vmId, backend, this.hub.fleet.lease(vmId));
    let attachments;
    try {
      attachments = this.hub.attachments.chat.hold(call.payload);
    } catch (error) {
      return refuse(call, { _tag: "PersistChatAttachmentsError", message: message(error) });
    }
    answer(call, { attachments });
    // The message comes next.
    if (threadId) this.hub.prewakeThread(threadId, "image attached");
  }

  /** Sends the request to the VM as it came, and passes on what T3 answers until the client interrupts. */
  private send(call: ToolCall, vmId: string, backend: Backend, release = () => {}) {
    const { client } = call;
    const started = performance.now();
    let done = false;
    let stop: () => void;
    try {
      stop = backend.request(call.tag, call.payload, (frame) => {
        client.send({ ...frame, requestId: call.id });
        if (frame._tag !== "Exit") return;
        done = true;
        release();
        client.cancels.delete(String(call.id));
        const ok = (frame.exit as Wire | undefined)?._tag === "Success";
        this.traffic.record({ kind: "rpc", operation: call.tag, clientId: client.clientId, vmId, status: ok ? "ok" : "error", durationMs: Math.round(performance.now() - started) });
      });
    } catch (error) {
      release();
      throw error;
    }
    call.forwarded = true;
    if (!done) {
      client.cancels.set(String(call.id), () => {
        release();
        stop();
      });
    }
  }
}
