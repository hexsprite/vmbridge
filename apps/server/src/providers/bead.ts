import { e2b } from "@opencoredev/sandbox-sdk/e2b";
import { sdkDriver } from "./sdk.ts";
import { required, shape, type ProviderDefinition } from "./types.ts";

const timeoutSeconds = 60 * 60;

export const beadProvider: ProviderDefinition = {
  id: "bead",
  label: "bead",
  website: "https://bead.run",
  fields: [{ key: "apiKey", label: "API key", kind: "secret", required: true }],
  features: { sleep: "pause", keepsDisk: true, keepsMemory: true },
  sizes: [shape(1, 2), shape(2, 4), shape(4, 8), shape(8, 16), shape(16, 32)],
  defaultSize: "4x8",

  open(config) {
    const opened = required(config, "apiKey", "bead API key");
    const provider = e2b({
      get apiKey() {
        return config.latest?.().apiKey || opened;
      },
      domain: "bead.run",
      apiUrl: "https://api.bead.run",
      public: false,
      autoPause: true,
      template: "base",
    });
    const setTimeout = (sandboxId: string) =>
      provider.api.request("POST", "/sandboxes/{sandboxId}/timeout", { params: { sandboxId }, body: { timeout: timeoutSeconds } });
    const base = sdkDriver({
      id: "bead",
      provider,
      sleep: "pause",
      create: { timeoutMs: timeoutSeconds * 1000 },
      sized: (size) => ({
        ...provider,
        // The SDK's E2B create fixes size through the template. bead accepts the vCPU count on create.
        async create(input) {
          input.signal?.throwIfAborted();
          const { sandboxID } = await provider.api.request<{ sandboxID: string }>("POST", "/sandboxes", {
            headers: input.key ? { "Idempotency-Key": input.key } : undefined,
            body: {
              templateID: input.from ?? "base",
              cpuCount: input.from ? undefined : size.vcpus,
              metadata: { ...input.labels, "sandbox-sdk": "1", "sandbox-sdk-key": input.key },
              timeout: timeoutSeconds,
              autoPause: true,
            },
          });
          try {
            return await provider.connect(sandboxID);
          } catch (error) {
            await provider.destroy(sandboxID);
            throw error;
          }
        },
      }),
    });

    return {
      ...base,
      async wake(vm) {
        if (vm.checkpoint) return base.wake(vm);
        await provider.api.request("POST", "/sandboxes/{sandboxId}/connect", {
          params: { sandboxId: vm.sandboxId },
          body: { timeout: timeoutSeconds },
        });
        return base.connect(vm.sandboxId);
      },
      async keepAlive(box) {
        await setTimeout(box.id);
      },
    };
  },
};
