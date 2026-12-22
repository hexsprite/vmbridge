import { SandboxError } from "@opencoredev/sandbox-sdk";
import { agent37 } from "@opencoredev/sandbox-sdk/agent37";
import { sdkDriver } from "./sdk.ts";
import { required, shape, type ProviderDefinition } from "./types.ts";

/**
 * Agent37 (agent37.com) through the SDK's adapter. Instances are `default` type (gVisor) in the `us` region, from the
 * `agent37-base` template. Sleep checkpoints memory, and any request to one of the instance's URLs wakes it.
 */

/**
 * The port's preview URL with the workspace key in a header, which Agent37's edge removes before it forwards the
 * request, so the VM never sees it. The SDK's own preview is a signed URL that expires within a week, and VM Bridge
 * keeps a T3 connection for as long as the VM is awake. The header is a getter, so connections kept across a new key,
 * such as T3's and OpenCode's, send the key `apiKey` returns at each request. It is also read outside requests, so
 * `apiKey` must not throw: with no key saved it returns an empty one, which Agent37 refuses.
 */
export function agent37Preview(apiKey: () => string, id: string, port: number) {
  // The key goes wherever the URL points, so the ID must stay a single label under agent37.app.
  if (!/^[a-z0-9]{1,63}$/i.test(id)) throw new SandboxError("Agent37 returned an instance ID VM Bridge does not expect.", { code: "provider", provider: "agent37" });
  return {
    url: `https://${id}-${port}.agent37.app`,
    headers: {
      get "X-Agent37-Key"() {
        return apiKey();
      },
    },
  };
}

export const agent37Provider: ProviderDefinition = {
  id: "agent37",
  label: "Agent37",
  website: "https://www.agent37.com/?ref=vmbridge",
  fields: [{ key: "apiKey", label: "API key", kind: "secret", required: true, placeholder: "sk_live_..." }],
  features: {
    sleep: "pause",
    keepsDisk: true,
    // Agent37 says a wake rarely boots fresh instead. VM Bridge then starts T3 and OpenCode again, as after any reboot.
    keepsMemory: true,
  },
  // Every shape of the default instance type, with its default disk, which Agent37 bills running or asleep. Awake VMs
  // share 32 GB of memory until the account's first top-up, then 40 GB.
  sizes: [shape(2, 4, { diskGb: 4 }), shape(4, 8, { diskGb: 6 }), shape(4, 16, { diskGb: 12 }), shape(4, 32, { diskGb: 24 })],
  defaultSize: "4x8",
  open(config) {
    required(config, "apiKey", "Agent37 API key");
    // A VM keeps the driver it was opened with, so VMs already awake read the key saved now (as Boat does, see
    // `boatCredentials`): they use a new key, and stop once it is removed.
    const saved = () => (config.latest?.() ?? config.values).apiKey ?? "";
    const provider = agent37({
      // The SDK reads this at each request.
      get apiKey() {
        const key = saved();
        if (!key) throw new SandboxError("Add an Agent37 API key in Accounts.", { code: "auth", provider: "agent37" });
        return key;
      },
    });
    return sdkDriver({
      id: "agent37",
      provider: { ...provider, previewUrl: async (id, port) => agent37Preview(saved, id, port) },
      sleep: "pause",
      // Agent37 sleeps a VM after this long with no traffic through its URLs, in case VM Bridge is down. VM Bridge's
      // ping on the T3 socket counts as traffic, so it never fires while VM Bridge holds the VM.
      create: { idleTimeoutMs: 60 * 60_000 },
    });
  },
};
