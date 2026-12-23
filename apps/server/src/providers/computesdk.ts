import type { Fetch } from "@opencoredev/sandbox-sdk/provider";
import { computeSdk, computeSdkSizes, providerName, type ComputeSdkSettings, type Sandbox } from "./computesdk-native.ts";
import { sdkDriver } from "./sdk.ts";
import { required, type Driver, type ProviderConfig, type ProviderDefinition } from "./types.ts";

const hour = 60 * 60_000;
/** How long before ComputeSDK deletes a VM it is moved to a new one: saving a big VM can take minutes. */
const endingMs = 15 * 60_000;
const deleteWaitMs = 15_000;
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Pausing there costs $0.80 an hour, more than running (seen live in December 2026), so its VMs always sleep as snapshots. */
const costlyPause = new Set(["lithosbox"]);

function settingsOf(values: Record<string, string>): ComputeSdkSettings {
  const { sleep } = values;
  return {
    providers: (values.providers ?? "").split(",").filter(Boolean),
    strategy: values.strategy || "auto",
    region: !values.region || values.region === "any" ? null : values.region,
    regionMode: values.regionMode || "only",
    minDiskGib: Number(values.minDisk) || null,
    longestRunMs: Number(values.longestRun || 12) * hour,
    pause: sleep === "files" || sleep === "memory" ? sleep : null,
  };
}

/** `fetch` is for tests. */
export function computeSdkDriver(config: ProviderConfig, fetch?: Fetch): Driver {
  required(config, "apiKey", "ComputeSDK API key");
  // VMs already awake read the key and settings saved now, as Cubicle's do.
  const values = () => config.latest?.() ?? config.values;
  const settings = () => settingsOf(values());
  const provider = computeSdk(() => required({ values: values() }, "apiKey", "ComputeSDK API key"), settings, fetch);
  const base = sdkDriver({ id: "computesdk", provider, sleep: "pause", sizeOnRestore: true });

  // When each awake VM ends, so that the idle sweep, every 15 seconds, does not ask ComputeSDK each time.
  const limits = new Map<string, { sandbox: Sandbox; tried?: true }>();
  const limit = async (id: string) => {
    const known = limits.get(id) ?? { sandbox: await provider.sandbox(id) };
    limits.set(id, known);
    return known;
  };
  /** How long a VM has run, and may still run. Time paused does not count. */
  const time = ({ createdAt, pausedMs, timeoutMs }: Sandbox) => {
    const ran = Date.now() - Date.parse(createdAt) - (pausedMs ?? 0);
    return { ran, left: timeoutMs === null ? Infinity : timeoutMs - ran };
  };

  return {
    ...base,
    // No base snapshots: installing the tools takes less time than loading them from one (see computesdk-native.ts).
    snapshot: undefined,
    get keepsMemory() {
      return settings().pause !== null;
    },
    verify: provider.verify,
    options: async (field) => (field === "providers" ? provider.managed() : []),

    async sleep(box) {
      const known = await limit(box.id);
      const sandbox = await provider.sandbox(box.id);
      limits.delete(box.id);
      const pausable = sandbox.capabilities?.pause === true;
      // One with little time left would be deleted soon after it wakes. A snapshot starts a new one, with all of it.
      if (settings().pause && pausable && !costlyPause.has(sandbox.provider ?? "") && time(sandbox).left > hour) {
        const paused = await provider.pause!(box.id).then(() => true, () => false);
        if (paused) return {};
      }
      try {
        const { id: checkpoint } = await provider.snapshot(box.id);
        // The files are safe now, so a slow or failed delete must not lose them, nor hold up a wake.
        const deleted = provider.destroy(box.id).catch((error: unknown) => console.warn(`[computesdk] could not delete sleeping VM ${box.id}: ${message(error)}`));
        await Promise.race([deleted, new Promise((resolve) => setTimeout(resolve, deleteWaitMs))]);
        return { checkpoint };
      } catch (error) {
        if (time(sandbox).left > endingMs && pausable) {
          await provider.pause!(box.id);
          return {};
        }
        // Not tried again every 15 seconds until it ends, as each try stops what runs on it.
        limits.set(box.id, { ...known, tried: true });
        throw error;
      }
    },

    async wake(vm) {
      limits.delete(vm.sandboxId);
      return base.wake(vm);
    },

    async keepAlive(box) {
      const known = await limit(box.id);
      const { longestRunMs } = settings();
      const { ran, left } = time(known.sandbox);
      if (left > longestRunMs / 2 || !known.sandbox.capabilities?.extend) return;
      // Refused once a provider's own maximum is reached. `ending` then moves the VM.
      const extended = await provider.extend(box.id, ran + longestRunMs).catch(() => ({ ...known.sandbox, capabilities: { pause: false, extend: false } }));
      limits.set(box.id, { ...known, sandbox: extended });
    },

    async ending(box) {
      const known = await limit(box.id);
      return !known.tried && time(known.sandbox).left < endingMs;
    },

    async machine(sandboxId) {
      const { provider: at, placement } = await provider.sandbox(sandboxId);
      // Asleep it is a snapshot, at $0.05 per GiB a month: well under a cent a day.
      return { name: null, machine: providerName(at ?? "ComputeSDK"), runningHourly: placement?.rateUsd?.perHour ?? null, asleepHourly: settings().pause ? null : 0, spotCapacity: null };
    },
  };
}

/**
 * ComputeSDK (computesdk.com), a router over many VM providers. The settings pick the providers, or leave that to it.
 * A VM sleeps as a snapshot by default, as ComputeSDK deletes a paused one after 7 days.
 */
export const computeSdkProvider: ProviderDefinition = {
  id: "computesdk",
  label: "ComputeSDK",
  website: "https://www.computesdk.com",
  fields: [
    { key: "apiKey", label: "API key", kind: "secret", required: true, placeholder: "csdk_..." },
    {
      key: "providers",
      label: "Providers",
      kind: "select",
      multiple: true,
      required: false,
      advanced: true,
      noneLabel: "Let ComputeSDK choose",
      help: "Prices are for 4 vCPU, 8 GB. ComputeSDK's own choice leaves out the ones with a problem.",
    },
    {
      key: "strategy",
      label: "Choose by",
      kind: "select",
      required: false,
      advanced: true,
      options: [
        { value: "auto", label: "ComputeSDK's ranking" },
        { value: "cheapest", label: "Lowest price" },
        { value: "custom", label: "Your order in ComputeSDK" },
      ],
    },
    {
      key: "region",
      label: "Region",
      kind: "select",
      required: false,
      advanced: true,
      options: [
        { value: "any", label: "Anywhere" },
        { value: "us", label: "US" },
        { value: "us-east", label: "US East" },
        { value: "us-central", label: "US Central" },
        { value: "us-south", label: "US South" },
        { value: "us-west", label: "US West" },
      ],
    },
    {
      key: "regionMode",
      label: "If the region has no room",
      kind: "select",
      required: false,
      advanced: true,
      options: [
        { value: "only", label: "Do not start the VM" },
        { value: "prefer", label: "Start it anywhere" },
      ],
    },
    {
      key: "minDisk",
      label: "Smallest disk",
      kind: "select",
      required: false,
      advanced: true,
      options: [
        { value: "any", label: "Any" },
        { value: "10", label: "10 GB" },
        { value: "20", label: "20 GB" },
        { value: "40", label: "40 GB" },
        { value: "100", label: "100 GB" },
      ],
      help: "Fewer providers have a bigger disk.",
    },
    {
      key: "sleep",
      label: "When a VM sleeps",
      kind: "select",
      required: false,
      advanced: true,
      options: [
        { value: "snapshot", label: "Save its files" },
        { value: "files", label: "Pause it" },
        { value: "memory", label: "Pause it, programs too" },
      ],
      help: "Repositories and the home folder are saved, packages installed with apt are not. Pausing keeps everything, but ComputeSDK deletes a paused VM after 7 days.",
    },
    {
      key: "longestRun",
      label: "Longest run without sleep",
      kind: "select",
      required: false,
      advanced: true,
      options: [
        { value: "12", label: "12 hours" },
        { value: "4", label: "4 hours" },
        { value: "24", label: "24 hours" },
        { value: "72", label: "3 days" },
        { value: "168", label: "7 days" },
      ],
      help: "ComputeSDK sets aside the price of this much time for each VM. VM Bridge moves a busy VM to a new machine before the time is up. If VM Bridge is off then, the VM is deleted.",
    },
  ],
  features: { sleep: "checkpoint", keepsDisk: false, keepsMemory: false },
  sizes: computeSdkSizes.map(({ size }) => size),
  defaultSize: "4x8",
  open: (config) => computeSdkDriver(config),
};
