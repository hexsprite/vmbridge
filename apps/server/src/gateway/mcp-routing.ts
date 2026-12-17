import { hashToken } from "../auth/tokens.ts";
import type { ToolCall } from "./agent-tools.ts";
import type { Hub } from "./hub.ts";
import { str, type Wire } from "./types.ts";

/** Discovery never wakes a VM. Drop stale replies even if another VM took longer to answer. */
export async function discoverMcp<T>(hub: Hub, { id, client, tag }: ToolCall) {
  const key = String(id);
  const controller = new AbortController();
  const interrupt = () => controller.abort();
  client.cancels.set(key, interrupt);
  try {
    const replies = await Promise.all(
      hub.fleet.connected().map(async (vmId) => {
        const backend = hub.fleet.backend(vmId);
        const settings = hub.nativeConfig(vmId)?.settings;
        const result = await backend?.call<T>(tag, {}, 60_000, controller.signal).catch(() => undefined);
        return { vmId, backend, settings, result };
      }),
    );
    if (controller.signal.aborted || !client.open()) return;
    const answers = new Map<string, T>();
    for (const { vmId, backend, settings, result } of replies) {
      if (result && hub.fleet.backend(vmId) === backend && settings === hub.nativeConfig(vmId)?.settings) answers.set(vmId, result);
    }
    return answers;
  } finally {
    if (client.cancels.get(key) === interrupt) client.cancels.delete(key);
  }
}

export interface McpConfig {
  enabled?: boolean;
  transport: { type: "http"; url: string } | { type: "stdio"; command: string; args?: string[] };
}

interface McpSettings {
  mcpServers?: Record<string, McpConfig>;
  projectSettingsOverrides?: Record<string, { mcpServers?: Record<string, Partial<McpConfig>> }>;
}

interface Route {
  vmId: string;
  name: string;
  config: McpConfig;
}

/** Settings and the gateway address servers by name alone. Qualify *both* copies so an
 * old, unqualified request can never choose between accounts. Reserve real names first. */
export function mcpRoutes(hub: Hub, includeProjects = false) {
  const routes = new Map<string, Route | null>();
  const copies: Route[] = [];
  const reserved = new Set<string>();
  for (const vm of hub.store.vms()) {
    if (vm.state === "gone") continue;
    const settings = hub.nativeConfig(vm.id)?.settings as McpSettings | undefined;
    if (!settings) continue;
    const servers = new Map(Object.entries(settings.mcpServers ?? {}));
    for (const project of Object.values(settings.projectSettingsOverrides ?? {})) {
      for (const [name, server] of Object.entries(project.mcpServers ?? {})) {
        if (!server.transport) continue;
        reserved.add(name);
        if (includeProjects && !servers.has(name)) servers.set(name, { transport: server.transport });
      }
    }
    for (const [name, config] of servers) {
      const route = { vmId: vm.id, name, config };
      copies.push(route);
      routes.set(name, routes.has(name) ? null : route);
    }
  }
  for (const route of copies) {
    const { name, vmId } = route;
    if (routes.get(name) !== null) continue;
    // T3 accepts at most 48 characters. Include the full name in the hash when truncating.
    let alias = name + "--" + vmId;
    for (let i = 0; alias.length > 48 || routes.has(alias) || reserved.has(alias); i++) {
      alias = name.slice(0, 34) + "--" + hashToken(JSON.stringify([vmId, name, i])).slice(0, 12);
    }
    routes.set(alias, route);
  }
  return routes;
}

export function mcpServers(hub: Hub) {
  return Object.fromEntries([...mcpRoutes(hub)].flatMap(([name, route]) => (route ? [[name, route.config]] : [])));
}

/** A rename can carry references to T3's secret store in headers, env and OAuth settings.
 * Only translate storedAs.server, never user-supplied values or a reference on another VM. */
function nativeConfig(value: unknown, routes: ReturnType<typeof mcpRoutes>, vmId: string): unknown {
  if (Array.isArray(value)) return value.map((item) => nativeConfig(item, routes, vmId));
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value as Wire).map(([key, item]) => {
      if (key !== "storedAs") return [key, nativeConfig(item, routes, vmId)];
      const reference = item as Wire | null;
      const name = str(reference?.server);
      const route = name && routes.get(name);
      if (!route || route.vmId !== vmId) throw new Error("Unknown MCP secret owner.");
      return [key, { ...reference, server: route.name }];
    }),
  );
}

export function settingsTarget(hub: Hub, patch: Wire) {
  if (Object.keys(patch).length !== 1) return;
  const removal = patch.removeProjectMcpServer as Wire | undefined;
  if (removal) {
    const vmId = hub.routeOrNull({ projectId: removal.projectId });
    if (vmId) return { vmId, patch };
    return;
  }
  if (!patch.mcpServers || typeof patch.mcpServers !== "object" || Array.isArray(patch.mcpServers)) return;
  const routes = mcpRoutes(hub);
  const entries = Object.entries(patch.mcpServers);
  let vmId: string | undefined;
  for (const [name, config] of entries) {
    const route = routes.get(name);
    // A stale qualified name must never create a new server (and send its secrets) on the home VM.
    if (route === null || (!route && (config === null || /--[a-f0-9]{12}$/.test(name)))) return;
    if (!route) continue;
    if (vmId && route.vmId !== vmId) return;
    vmId = route.vmId;
  }
  const owner = vmId ?? hub.homeVm();
  if (!owner || !entries.length) return;
  const servers = entries.map(([name, config]) => [routes.get(name)?.name ?? name, nativeConfig(config, routes, owner)]);
  return { vmId: owner, patch: { mcpServers: Object.fromEntries(servers) } };
}
