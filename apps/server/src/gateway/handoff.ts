import type { Exit } from "../vm/backend.ts";
import type { ToolCall } from "./agent-tools.ts";
import { offersHandoff } from "./capabilities.ts";
import type { Hub } from "./hub.ts";
import { migrateWorkspace, recoverStart } from "./migration.ts";
import { str, type Wire } from "./types.ts";

const methods = ["threadHandoff.options", "threadHandoff.start", "threadHandoff.cancel", "threadHandoff.adopt"];

function failure(call: ToolCall, message: string, reason = "refused") {
  const error = call.tag === "threads.moveWorkspace" ? { _tag: "OrchestrationDispatchCommandError", message } : { _tag: "ThreadHandoffError", message, reason };
  call.client.send({ _tag: "Exit", requestId: call.id, exit: { _tag: "Failure", cause: [{ _tag: "Fail", error }] } });
}

/** The source owns the grant, the request card and the move. A destination project ID
 * is in the peer's namespace, even when a project here has the very same ID. */
export class ThreadHandoffs {
  constructor(private readonly hub: Hub) {}

  handlers() {
    return Object.fromEntries(methods.map((tag) => [tag, (call: ToolCall) => this.handle(call)]));
  }

  async handle(call: ToolCall, destination?: string) {
    const { client, id, tag, payload } = call;
    const threadId = str(payload.threadId);
    const source = threadId && this.hub.store.threadVm(threadId);
    if (!source || this.hub.store.vmState(source) === "gone") return failure(call, "Thread not found.", "not_found");
    const controller = new AbortController();
    const { signal } = controller;
    const key = String(id);
    const release = this.hub.fleet.lease(source);
    let stop: (() => void) | undefined;
    const cancel = () => {
      controller.abort();
      stop?.();
    };
    client.cancels.set(key, cancel);
    const connected = () => !signal.aborted && client.open();
    const current = () => connected() && this.hub.store.threadVm(threadId) === source;
    try {
      const backend = await this.hub.fleet.ensure(source);
      if (!connected()) return;
      if (tag === "threadHandoff.start" || destination) {
        await this.hub.afterHeld(source, payload);
        if (!connected()) return;
      }
      if (tag === "threadHandoff.start") {
        const route = this.hub.settings.get("peerRoutes").find((row) => row.source === source && row.environmentId === payload.environmentId && row.bearerHash);
        const project = this.hub.store.project(str(this.hub.vmThreads(source).find((row) => row.id === threadId)?.projectId) ?? "");
        if (route && route.target !== "local" && !this.hub.mayHold(project, route.target)) return failure(call, "This thread's repository may not go on that VM.");
      }
      if (!current()) return failure(call, "The thread changed VMs. Reopen it and try again.");
      if (!offersHandoff(this.hub.nativeConfig(source))) return failure(call, "This VM does not support linked environments.");
      if (destination) {
        const value = await migrateWorkspace(this.hub, backend, destination, payload, signal, current);
        if (connected()) client.send({ _tag: "Exit", requestId: id, exit: { _tag: "Success", value } });
        return;
      }
      // Preserve native tagged errors, request IDs and the cancellation fence (handoffId).
      const frame = await new Promise<Exit>((resolve, reject) => {
        stop = backend.request(tag, payload, (frame) => {
          if (frame._tag === "Exit") resolve(frame as Exit);
        });
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
      if (!connected()) return;
      stop = undefined;
      const { exit } = frame;
      if (exit._tag === "Success" && tag === "threadHandoff.options") {
        const { options } = exit.value as { options: Wire[] };
        const value = { options: options.map((option) => this.option(source, option)) };
        client.send({ ...frame, requestId: id, exit: { ...exit, value } });
        return;
      }
      if (tag === "threadHandoff.start") {
        let value = exit._tag === "Success" ? exit.value : undefined;
        if (exit._tag === "Failure" && Array.isArray(exit.cause) && exit.cause[0]?.error?._tag === "ThreadHandoffError") {
          value = await recoverStart(this.hub, backend, payload, signal).catch(() => undefined);
        }
        if (!connected()) return;
        if (value) {
          client.send({ ...frame, requestId: id, exit: { _tag: "Success", value: this.hub.out(value, source) } });
          return;
        }
      }
      client.send({ ...frame, requestId: id });
    } catch (error) {
      if (connected()) failure(call, destination && error instanceof Error ? error.message : "The thread's VM could not complete the handoff.", "failed");
    } finally {
      if (client.cancels.get(key) === cancel) client.cancels.delete(key);
      release();
    }
  }

  private option(source: string, option: Wire) {
    if (!option.projectChoices) return option;
    const route = this.hub.settings.get("peerRoutes").find((row) => row.source === source && row.environmentId === option.environmentId && row.bearerHash);
    if (!route || this.hub.nativeConfig(route.target)?.environment?.environmentId !== option.environmentId) return option;
    return { ...option, projectChoices: this.hub.out(option.projectChoices, route.target) };
  }
}
