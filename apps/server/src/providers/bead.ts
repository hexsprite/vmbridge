import { sdkDriver } from "./sdk.ts";
import { beadNative, beadSetTimeout } from "./bead-native.ts";
import { required, shape, type ProviderDefinition } from "./types.ts";

const timeoutMs = 60 * 60_000;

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
    const apiKey = () => config.latest?.().apiKey || opened;
    const provider = beadNative(apiKey);
    const base = sdkDriver({ id: "bead", provider, sleep: "pause", create: { timeoutMs } });
    return {
      ...base,
      async wake(vm) {
        if (vm.checkpoint) return base.wake(vm);
        const box = await base.connect(vm.sandboxId);
        await provider.resume(vm.sandboxId);
        return box;
      },
      async keepAlive(box) {
        await beadSetTimeout(apiKey, box.id, timeoutMs);
      },
    };
  },
};
