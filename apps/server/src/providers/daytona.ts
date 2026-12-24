import { connectSandbox } from "@opencoredev/sandbox-sdk";
import { daytona } from "@opencoredev/sandbox-sdk/daytona";
import { sleep } from "../runtime.ts";
import { notFound, sdkDriver } from "./sdk.ts";
import { bySize, regionField, required, shape, type Box, type ProviderDefinition } from "./types.ts";

interface DaytonaSandbox {
  id: string;
  state: string;
  errorReason?: string | null;
}

/**
 * Daytona's built-in container snapshots, sized so no resize is needed after create, with the disk each reserves, which
 * Daytona bills running or stopped. The largest is the most Daytona allows one sandbox.
 */
const snapshots = [
  { size: shape(1, 1, { diskGb: 3 }), name: "daytona-small" },
  { size: shape(2, 4, { diskGb: 8 }), name: "daytona-medium" },
  { size: shape(4, 8, { diskGb: 10 }), name: "daytona-large" },
];

/** Daytona stops a sandbox after this many minutes without preview or toolbox traffic, in case VM Bridge is down. */
const autoStopMinutes = 60;

const failed = new Set(["error", "build_failed", "destroyed", "destroying"]);
const settling = new Set(["stopping", "archiving"]);

export const daytonaProvider: ProviderDefinition = {
  id: "daytona",
  label: "Daytona",
  website: "https://daytona.io",
  page: (id) => `https://app.daytona.io/dashboard/sandboxes/${id}`,
  fields: [
    { key: "apiKey", label: "API key", kind: "secret", required: true, placeholder: "dtn_..." },
    regionField([
      { value: "", label: "Your organization's default" },
      { value: "us", label: "US" },
      { value: "eu", label: "Europe" },
    ]),
  ],
  features: {
    // Container sandboxes cannot pause. Stop keeps the filesystem and clears memory.
    sleep: "stop",
    keepsDisk: true,
    keepsMemory: false,
    // Daytona secrets only swap API keys into outbound HTTPS headers. There are no agent sign-ins or GitHub link.
  },
  sizes: snapshots.map((snapshot) => snapshot.size),
  defaultSize: "2x4",

  open(config) {
    const provider = daytona({ apiKey: required(config, "apiKey", "Daytona API key") });
    const { api } = provider;
    const base = sdkDriver({ id: "daytona", provider, sleep: "pause" });
    const connect = (sandboxId: string): Promise<Box> => connectSandbox(provider, sandboxId, { recoverSecrets: false });

    const get = (sandboxId: string) => api.request<DaytonaSandbox>("GET", "/sandbox/{sandboxId}", { params: { sandboxId } });

    async function waitFor(sandboxId: string, done: (state: string) => boolean, timeoutMs: number) {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const sandbox = await get(sandboxId);
        if (done(sandbox.state)) return;
        if (failed.has(sandbox.state)) throw new Error(`Daytona sandbox ${sandboxId} is ${sandbox.state}: ${sandbox.errorReason ?? "no reason given"}.`);
        await sleep(250);
      }
      throw new Error(`Daytona sandbox ${sandboxId} did not settle within ${Math.round(timeoutMs / 1000)} seconds.`);
    }

    // Daytona finds a snapshot by name but deletes it only by id.
    async function deleteSnapshot(name: string) {
      try {
        const { id } = await api.request<{ id: string }>("GET", "/snapshots/{name}", { params: { name } });
        await api.request("DELETE", "/snapshots/{id}", { params: { id } });
      } catch (error) {
        if (!notFound(error)) throw error;
      }
    }

    return {
      ...base,

      // The SDK sends `target: "us"` unless told otherwise, which fails for orgs without that region, and it
      // resizes non-default sizes with a stop, resize and start. Creating through the API leaves out the
      // target unless a region is picked (Daytona uses the org's default region) and picks a snapshot of the right size.
      async create(input, from) {
        const sandbox = await api.request<DaytonaSandbox>("POST", "/sandbox", {
          body: {
            snapshot: from ?? bySize(snapshots, input.size).name,
            target: config.values.region,
            // The SDK's label encoding, so `connectSandbox` and `listSandboxes` treat it as its own.
            labels: { ...input.labels, "sandbox-sdk": "1", "sandbox-sdk-key": input.key },
            public: false,
            autoStopInterval: autoStopMinutes,
          },
          timeoutMs: 90_000,
        });
        try {
          if (sandbox.state !== "started") await waitFor(sandbox.id, (state) => state === "started", 3 * 60_000);
          return await connect(sandbox.id);
        } catch (error) {
          await base.destroy(sandbox.id).catch(() => undefined);
          throw error;
        }
      },

      // A base snapshot keeps the sandbox's disk and size. Daytona makes cold snapshots of container sandboxes from a
      // stopped one, and a snapshot can start sandboxes once it is active.
      async snapshot(box) {
        const name = `vmbridge-base-${crypto.randomUUID().replaceAll("-", "").slice(0, 16)}`;
        await api.request("POST", "/sandbox/{sandboxId}/stop", { params: { sandboxId: box.id } });
        await waitFor(box.id, (state) => state === "stopped", 3 * 60_000);
        try {
          // Inside the try: Daytona may start the snapshot even when this request fails.
          await api.request("POST", "/sandbox/{sandboxId}/snapshot", { params: { sandboxId: box.id }, body: { name } });
          const deadline = Date.now() + 15 * 60_000;
          while (Date.now() < deadline) {
            const { state } = await api.request<{ state: string }>("GET", "/snapshots/{name}", { params: { name } });
            if (state === "active") return name;
            if (failed.has(state)) throw new Error(`Daytona could not save the snapshot: it is ${state}.`);
            await sleep(2000);
          }
          throw new Error("Daytona did not finish the snapshot within 15 minutes.");
        } catch (error) {
          await deleteSnapshot(name).catch(() => undefined);
          throw error;
        }
      },

      deleteCheckpoint: deleteSnapshot,

      async sleep(box) {
        await api.request("POST", "/sandbox/{sandboxId}/stop", { params: { sandboxId: box.id } });
        return {};
      },

      async wake(vm) {
        let { state } = await get(vm.sandboxId);
        // Daytona refuses a start while the sandbox is still stopping.
        if (settling.has(state)) {
          await waitFor(vm.sandboxId, (next) => !settling.has(next), 3 * 60_000);
          ({ state } = await get(vm.sandboxId));
        }
        // An archived sandbox restores its filesystem from object storage on start, which is slower.
        if (state === "stopped" || state === "archived") {
          await api.request("POST", "/sandbox/{sandboxId}/start", { params: { sandboxId: vm.sandboxId }, timeoutMs: 60_000 });
        }
        await waitFor(vm.sandboxId, (next) => next === "started", 5 * 60_000);
        return connect(vm.sandboxId);
      },

      // VM Bridge's idle sweep reads the T3 shell through the preview, and preview traffic resets Daytona's auto-stop.
      async keepAlive() {},

      async destroy(sandboxId) {
        const remove = () => api.request("DELETE", "/sandbox/{sandboxId}", { params: { sandboxId } });
        try {
          await remove();
        } catch (error) {
          if (notFound(error)) return;
          // Daytona answers 409 while a stop is still in progress, such as a delete right after sleep.
          const { state } = await get(sandboxId);
          if (!settling.has(state)) throw error;
          await waitFor(sandboxId, (next) => !settling.has(next), 3 * 60_000);
          await remove();
        }
      },
    };
  },
};
