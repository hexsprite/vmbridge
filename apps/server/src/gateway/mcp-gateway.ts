import { hashToken } from "../auth/tokens.ts";
import type { Backend, Exit } from "../vm/backend.ts";
import type { ToolCall } from "./agent-tools.ts";
import type { Hub } from "./hub.ts";
import { str, type Wire } from "./types.ts";

interface Discovery {
  enabled?: boolean;
  servers?: { name: string }[];
  icons?: Record<string, string>;
}

interface McpSettings {
  mcpServers?: Wire;
  projectSettingsOverrides?: Record<string, { mcpServers?: Wire }>;
}

/** T3 keys grants by name on one server. Even identical URLs on two VMs can have different accounts.
 * Include sleeping VMs in collision checks so a sleep never makes a duplicate look unique. */
export function mcpOwners(hub: Hub, includeProjects = false) {
  const owners = new Map<string, string | null>();
  for (const vm of hub.store.vms()) {
    if (vm.state === "gone") continue;
    const settings = hub.nativeConfig(vm.id)?.settings as McpSettings | undefined;
    if (!settings) continue;
    const add = (name: string) => {
      const owner = owners.get(name);
      owners.set(name, owner === undefined || owner === vm.id ? vm.id : null);
    };
    for (const name of Object.keys(settings.mcpServers ?? {})) add(name);
    if (includeProjects) {
      for (const project of Object.values(settings.projectSettingsOverrides ?? {})) {
        for (const [name, server] of Object.entries(project.mcpServers ?? {})) {
          if ((server as Wire).transport) add(name);
        }
      }
    }
  }
  return owners;
}

export function mcpServers(hub: Hub) {
  return Object.fromEntries([...mcpOwners(hub)].flatMap(([name, vmId]) =>
    vmId ? [[name, (hub.nativeConfig(vmId)?.settings?.mcpServers as Wire)[name]]] : [],
  ));
}

interface Attempt {
  client: string;
  expires: number;
  stateHash?: string;
}

// Keep only a fingerprint. An old pasted callback must never go to a newer login on another VM.
function stateHash(address: string) {
  const url = URL.parse(address) ?? URL.parse(`http://${address.trim()}`);
  const state = url?.searchParams.get("state");
  return state ? hashToken(state) : undefined;
}

const settingsError = (operation: string) => ({ _tag: "ServerSettingsError", settingsPath: "vmbridge", operation });
const reply = (call: ToolCall, exit: Wire) => call.client.send({ _tag: "Exit", requestId: call.id, exit });
const fail = (call: ToolCall, error: Wire) => reply(call, { _tag: "Failure", cause: [{ _tag: "Fail", error }] });

/** The VM's T3 owns the OAuth exchange and its secrets. Never retry a callback on another connection. */
export class McpGateway {
  private readonly attempts = new WeakMap<Backend, Map<string, Attempt>>();

  constructor(private readonly hub: Hub) {}

  handlers() {
    return {
      "mcpGateway.servers": (call: ToolCall) => this.discover(call),
      "mcpGateway.serverIcons": (call: ToolCall) => this.discover(call),
      "mcpGateway.signIn.start": (call: ToolCall) => this.change(call),
      "mcpGateway.signIn.complete": (call: ToolCall) => this.change(call),
      "mcpGateway.signOut": (call: ToolCall) => this.change(call),
      "provider.mcpSignIn.start": (call: ToolCall) => this.change(call),
      "provider.mcpSignIn.complete": (call: ToolCall) => this.change(call),
    };
  }

  private async discover(call: ToolCall) {
    const { client, tag } = call;
    const key = String(call.id);
    const controller = new AbortController();
    const interrupt = () => controller.abort();
    client.cancels.set(key, interrupt);
    try {
      const ids = this.hub.fleet.connected();
      const answers = await Promise.all(ids.map(async (vmId) => {
        const backend = this.hub.fleet.backend(vmId);
        const result = await backend?.call<Discovery>(tag, {}, 60_000, controller.signal);
        if (!result || this.hub.fleet.backend(vmId) !== backend) throw new Error();
        return { vmId, result };
      }));
      if (controller.signal.aborted || !client.open()) return;
      const owners = mcpOwners(this.hub);
      if (tag === "mcpGateway.serverIcons") {
        const entries = answers.flatMap(({ vmId, result }) =>
          Object.entries(result.icons ?? {}).filter(([name]) => owners.get(name) === vmId),
        );
        return reply(call, { _tag: "Success", value: { icons: Object.fromEntries(entries) } });
      }
      const servers = answers.flatMap(({ vmId, result }) =>
        (result.servers ?? []).filter(({ name }) => owners.get(name) === vmId),
      );
      servers.sort((a, b) => a.name.localeCompare(b.name));
      const enabled = this.hub.settings.get("t3Settings").mcpGatewayEnabled ?? answers.some(({ result }) => result.enabled);
      reply(call, { _tag: "Success", value: { enabled, servers } });
    } catch {
      if (!controller.signal.aborted && client.open()) fail(call, settingsError("read-file"));
      controller.abort();
    } finally {
      if (client.cancels.get(key) === interrupt) client.cancels.delete(key);
    }
  }

  /** T3 merges these by name and keeps redacted values in its own secret store. A rename must
   * stay on the original VM. New definitions go to the home VM, as do unscoped tools.list reads. */
  private settingsOwner(patch: Wire) {
    if (Object.keys(patch).length !== 1) return;
    const removal = patch.removeProjectMcpServer as Wire | undefined;
    if (removal) return this.hub.routeOrNull({ projectId: removal.projectId });
    if (!patch.mcpServers || typeof patch.mcpServers !== "object" || Array.isArray(patch.mcpServers)) return;
    const owners = mcpOwners(this.hub);
    const targets = new Set(Object.keys(patch.mcpServers).map((name) => owners.get(name)));
    targets.delete(undefined);
    return targets.size === 0 ? this.hub.homeVm() : targets.size === 1 ? [...targets][0] : undefined;
  }

  change(call: ToolCall) {
    const { client, payload, tag } = call;
    const settings = tag === "server.updateSettings";
    const thread = tag.startsWith("provider.");
    const server = str(payload.server) ?? "";
    const project = tag === "mcpGateway.signOut" ? str(payload.removingFrom) : undefined;
    const refuse = () => fail(call, settings ? settingsError("write-file") : {
      _tag: "ProviderMcpSignInError", server,
      detail: "This sign-in needs one connected VM. Check the server name and start again.",
    });
    let vmId;
    if (settings) vmId = this.settingsOwner(payload.patch as Wire);
    else if (thread) vmId = this.hub.store.threadVm(String(payload.threadId));
    else if (project) vmId = this.hub.routeOrNull({ projectId: project });
    else vmId = mcpOwners(this.hub).get(server);
    if (!vmId || !client.open()) return refuse();
    const backend = this.hub.fleet.backend(vmId);
    if (!backend) return refuse();
    let attempts = this.attempts.get(backend);
    if (!attempts) {
      attempts = new Map<string, Attempt>();
      this.attempts.set(backend, attempts);
    }
    for (const [key, pending] of attempts) if (pending.expires <= Date.now()) attempts.delete(key);
    const attemptKey = JSON.stringify(thread ? [server, payload.threadId, payload.providerThreadId] : [server]);
    const start = tag.endsWith(".start");
    const complete = tag.endsWith(".complete");
    const attempt = attempts.get(attemptKey);
    if (complete) {
      if (!attempt || attempt.client !== client.clientId) return refuse();
      if (attempt.stateHash && attempt.stateHash !== stateHash(str(payload.callbackUrl) ?? "")) return refuse();
    }
    if (!settings) attempts.delete(attemptKey);
    const id = String(call.id);
    const release = this.hub.fleet.lease(vmId);
    let stop: (() => void) | undefined;
    const finish = () => {
      if (client.cancels.get(id) === interrupt) client.cancels.delete(id);
      release();
    };
    const interrupt = () => {
      finish();
      stop?.();
    };
    client.cancels.set(id, interrupt);
    try {
      stop = backend.request(tag, settings ? { patch: payload.patch } : payload, (frame) => {
        if (frame._tag !== "Exit" || client.cancels.get(id) !== interrupt) return;
        finish();
        if (!client.open()) return;
        if (this.hub.fleet.backend(vmId) !== backend) return refuse();
        const { exit } = frame as Exit;
        if (exit._tag === "Failure") {
          const error = (exit.cause as { error?: Wire }[])?.[0]?.error;
          return error?._tag === "ProviderMcpSignInError" ? fail(call, error) : refuse();
        }
        const address = start && str((exit.value as Wire)?.authorizationUrl);
        if (address) {
          // Provider-native callbacks may use another format. Their own session validates them.
          attempts.set(attemptKey, { client: client.clientId, expires: Date.now() + 10 * 60_000, stateHash: thread ? undefined : stateHash(address) });
        }
        if (settings) {
          const config = this.hub.nativeConfig(vmId);
          if (!config) return refuse();
          config.settings = exit.value as Wire;
          this.hub.store.saveSnapshot(vmId, "config", config);
          this.hub.emit("config");
          return reply(call, { _tag: "Success", value: this.hub.config().settings });
        }
        reply(call, exit);
      });
    } catch {
      finish();
      refuse();
    }
  }
}
