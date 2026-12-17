import { message } from "../fleet.ts";
import type { Traffic } from "../traffic.ts";
import type { Backend } from "../vm/backend.ts";
import type { Hub } from "./hub.ts";
import { discoverMcp } from "./mcp-routing.ts";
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
  private readonly agentServers = new Map<string, { environmentId: unknown; servers: Wire[] }>();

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
    const current = () =>
      this.hub.store.threadVm(threadId) === vmId && (!saves || this.hub.store.threadVm(String(call.payload.conversationThreadId)) === conversationVm);
    return this.onOwner(call, vmId, current, () => fail("session-stopped"), saves || call.tag === "mcpApps.callTool");
  }

  /** Interrupting a shared wake drops only this request. Recheck placement before forwarding it. */
  private async onOwner(call: ToolCall, vmId: string, current: () => boolean, fail: () => void, lease = true) {
    if (!call.client.open()) return;
    const release = lease ? this.hub.fleet.lease(vmId) : () => {};
    const id = String(call.id);
    let interrupted = false;
    const interrupt = () => {
      interrupted = true;
      release();
    };
    call.client.cancels.set(id, interrupt);
    let backend: Backend;
    try {
      backend = this.hub.fleet.backend(vmId) ?? (await this.hub.fleet.ensure(vmId));
    } catch {
      release();
      if (!interrupted && call.client.open()) fail();
      return;
    } finally {
      if (call.client.cancels.get(id) === interrupt) call.client.cancels.delete(id);
    }
    if (interrupted || !call.client.open()) {
      release();
      return;
    }
    if (!backend || this.hub.fleet.backend(vmId) !== backend || !current()) {
      release();
      return fail();
    }
    this.send(call, vmId, backend, release);
  }

  /** Only the owner can resolve a thread's overrides, skills and project settings. */
  private toolsList(call: ToolCall) {
    const threadId = str(call.payload.threadId);
    const projectId = str(call.payload.projectId);
    const fail = (text: string) => refuse(call, { _tag: "AgentToolsListError", message: text });
    const owner = () => (threadId ? this.hub.store.threadVm(threadId) : projectId ? this.hub.routeOrNull({ projectId }) : this.hub.homeVm());
    const vmId = owner();
    const state = vmId && this.hub.store.vmState(vmId);
    if (!vmId || !state || state === "gone") {
      return fail(threadId ? `Couldn't read thread ${threadId}.` : "VM Bridge cannot tell which VM this is for. Use a project or an existing thread.");
    }
    return this.onOwner(
      call,
      vmId,
      () => owner() === vmId,
      () => fail("Couldn't read tools from this VM."),
    );
  }

  /** Agent configs are already redacted by T3. Reuse the last discovery while its VM sleeps. */
  private async agentMcpServers(call: ToolCall) {
    const answers = await discoverMcp<{ servers: Wire[] }>(this.hub, call);
    if (!answers) return;
    const servers = new Map<string, Wire & { sources: Wire[] }>();
    const active = new Set(
      this.hub.store
        .vms()
        .filter((vm) => vm.state !== "gone")
        .map((vm) => vm.id),
    );
    for (const id of this.agentServers.keys()) if (!active.has(id)) this.agentServers.delete(id);
    for (const vmId of active) {
      const environmentId = this.hub.nativeConfig(vmId)?.environment?.environmentId;
      const result = answers.get(vmId);
      if (result) this.agentServers.set(vmId, { environmentId, servers: result.servers });
      const found = this.agentServers.get(vmId);
      if (!found || found.environmentId !== environmentId) continue;
      for (const server of found.servers) {
        // A project's folder, as clients name it.
        const sources = ((server.sources ?? []) as Wire[]).map((source) =>
          typeof source.project === "string" ? { ...source, project: (this.hub.out({ cwd: source.project }, vmId) as Wire).cwd } : source,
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
        if (done) return;
        if (client.open()) client.send({ ...frame, requestId: call.id });
        if (frame._tag !== "Exit") return;
        done = true;
        release();
        client.cancels.delete(String(call.id));
        const ok = (frame.exit as Wire | undefined)?._tag === "Success";
        this.traffic.record({
          kind: "rpc",
          operation: call.tag,
          clientId: client.clientId,
          vmId,
          status: ok ? "ok" : "error",
          durationMs: Math.round(performance.now() - started),
        });
      });
    } catch (error) {
      release();
      throw error;
    }
    call.forwarded = true;
    if (!done) {
      client.cancels.set(String(call.id), () => {
        done = true;
        release();
        stop();
      });
    }
  }
}
