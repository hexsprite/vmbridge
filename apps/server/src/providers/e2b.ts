import { buildTemplate } from "@opencoredev/sandbox-sdk";
import { e2b, type E2BOptions } from "@opencoredev/sandbox-sdk/e2b";
import type { VmShape, VmSize } from "@vmbridge/contracts";
import { sdkDriver } from "./sdk.ts";
import { everywhere, required, shape, type ProviderDefinition } from "./types.ts";

interface E2BTemplate {
  templateID: string;
  names?: string[];
  aliases?: string[];
}

/**
 * E2B pauses a VM this long after it starts or wakes, in case VM Bridge is down. Without `autoPause` the same
 * timeout kills the VM. `keepAlive` pushes it back while agents work.
 */
const timeoutSeconds = 60 * 60;

export const e2bProvider: ProviderDefinition = {
  id: "e2b",
  label: "E2B",
  website: "https://e2b.dev",
  page: (id) => `https://console.e2b.dev/inspect/sandbox/${id}`,
  fields: [{ key: "apiKey", label: "API key", kind: "secret", required: true, placeholder: "e2b_..." }],
  features: {
    sleep: "pause",
    keepsDisk: true,
    keepsMemory: true,
    limitsInternet: true,
  },
  // E2B's template fixes CPU and memory, and its `base` has 512 MB, so VM Bridge builds one template per size from `base`.
  // E2B allows up to 8 vCPU, 8 GB without asking its support.
  sizes: [shape(2, 2), shape(2, 4), shape(4, 4), shape(4, 8), shape(8, 8)],
  // 2 GB runs out of memory with two turns installing and building.
  defaultSize: "4x4",

  open(config) {
    const options: E2BOptions = { apiKey: required(config, "apiKey", "E2B API key"), autoPause: true };
    const provider = e2b(options);
    const templates = new Map<VmSize, Promise<string>>();

    // The name carries the machine, so each size has its own template.
    async function findOrBuild(size: VmShape) {
      const name = `vmbridge-${size.vcpus}cpu-${size.memoryGb}gb`;
      const existing = (await provider.api.request<E2BTemplate[]>("GET", "/templates")).find((template) =>
        [...(template.names ?? []), ...(template.aliases ?? [])].some((entry) => entry === name || entry.endsWith(`/${name}`)),
      );
      if (existing) return existing.templateID;
      return (await buildTemplate(provider, { name, fromTemplate: "base", size: { cpu: size.vcpus, memoryMb: size.memoryGb * 1024 } })).id;
    }

    const template = (size: VmShape) => {
      let pending = templates.get(size.id);
      if (!pending) {
        pending = findOrBuild(size);
        pending.catch(() => templates.delete(size.id));
        templates.set(size.id, pending);
      }
      return pending;
    };

    const setTimeout = (sandboxId: string) =>
      provider.api.request("POST", "/sandboxes/{sandboxId}/timeout", { params: { sandboxId }, body: { timeout: timeoutSeconds } });

    const base = sdkDriver({
      id: "e2b",
      provider,
      sized: async (size) => e2b({ ...options, template: await template(size) }),
      sleep: "pause",
      create: { timeoutMs: timeoutSeconds * 1000 },
      async reachableHosts(sandboxId) {
        const { network } = await provider.api.request<{ network?: { allowOut?: string[]; denyOut?: string[] } }>("GET", "/sandboxes/{sandboxId}", { params: { sandboxId } });
        return network?.denyOut?.includes(everywhere) ? (network.allowOut ?? []) : null;
      },
    });

    return {
      ...base,

      async wake(vm) {
        const box = await base.wake(vm);
        // Resuming does not reset E2B's timeout, so set it again.
        await setTimeout(box.id);
        return box;
      },

      async keepAlive(box) {
        await setTimeout(box.id);
      },
    };
  },
};
