import type { Fetch } from "@opencoredev/sandbox-sdk/provider";
import { computeSdk, computeSdkSizes, providerName, type ComputeSdkSettings, type Sandbox } from "./computesdk-native.ts";
import { sdkDriver } from "./sdk.ts";
import { required, type Driver, type Market, type ProviderConfig, type ProviderDefinition } from "./types.ts";

const hour = 60 * 60_000;
/** How long before ComputeSDK deletes a VM it is moved to a new one: saving a big VM can take minutes. */
const endingMs = 15 * 60_000;
/** The time left that allows a second try at saving a VM about to be deleted: a save, with as much again to pause it after. */
const secondTryMs = 10 * 60_000;
/** How long after a refused extend the next one is asked for. */
const extendAgainMs = 10 * 60_000;
const deleteWaitMs = 15_000;
/** Prices and build tests change by the week. */
const marketMs = 6 * hour;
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
  const apiKey = () => required({ values: values() }, "apiKey", "ComputeSDK API key");
  const provider = computeSdk(apiKey, settings, fetch);
  const driverFor = (behind: typeof provider) => sdkDriver({ id: "computesdk", provider: behind, sleep: "pause", sizeOnRestore: true });
  const base = driverFor(provider);
  let market: { at: number; found: Promise<Market> } | undefined;

  // When each awake VM ends, so that the idle sweep, every 15 seconds, does not ask ComputeSDK each time.
  const limits = new Map<string, { sandbox: Sandbox; extendAt?: number }>();
  // VMs about to be deleted that could be neither saved nor paused, with the time limit they had. Not tried again until
  // that is extended, as each try stops what runs there.
  const unsavable = new Map<string, number | null>();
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
    // A pause keeps programs at some providers, whatever was asked for. A new VM made from a snapshot has none.
    keepsMemory: (checkpoint) => checkpoint === null,
    verify: provider.verify,
    // As picking one provider in the settings does, for this VM only.
    create: ({ at, ...input }) => (at ? driverFor(computeSdk(apiKey, () => ({ ...settings(), providers: [at] }), fetch)) : base).create(input),
    market() {
      if (!market || Date.now() - market.at > marketMs) {
        const asked = { at: Date.now(), found: provider.market() };
        market = asked;
        asked.found.catch(() => {
          if (market === asked) market = undefined;
        });
      }
      return market.found;
    },
    // A snapshot starts a new machine. A paused VM keeps the one it has.
    resizes: () => settings().pause === null,
    options: async (field) => (field === "providers" ? provider.managed() : []),

    async sleep(box, saved, saving) {
      const sandbox = await provider.sandbox(box.id);
      limits.delete(box.id);
      unsavable.delete(box.id);
      const pausable = sandbox.capabilities?.pause === true;
      // One with little time left would be deleted soon after it wakes. A snapshot starts a new one, with all of it.
      if (settings().pause && pausable && !costlyPause.has(sandbox.provider ?? "") && time(sandbox).left > hour) {
        const paused = await provider.pause!(box.id).then(() => true, () => false);
        if (paused) return {};
      }
      try {
        const checkpoint = await provider.save(box.id, saving).catch((error: unknown) => {
          // One about to be deleted has no later sleep to try again in.
          const { left } = time(sandbox);
          if (left > endingMs || left < secondTryMs) throw error;
          return provider.save(box.id, saving);
        });
        saved?.(checkpoint);
        // The files are safe now, so a slow or failed delete must not lose them, nor hold up a wake.
        const deleted = provider.destroy(box.id).catch((error: unknown) => console.warn(`[computesdk] could not delete sleeping VM ${box.id}: ${message(error)}`));
        await Promise.race([deleted, new Promise((resolve) => setTimeout(resolve, deleteWaitMs))]);
        return { checkpoint };
      } catch (error) {
        // A VM's time stops while it is paused, so this keeps its files even shortly before its end.
        if (pausable && (await provider.pause!(box.id).then(() => true, () => false))) return {};
        if (time(sandbox).left < endingMs) unsavable.set(box.id, sandbox.timeoutMs);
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
      if (left > longestRunMs / 2 || !known.sandbox.capabilities?.extend || Date.now() < (known.extendAt ?? 0)) return;
      try {
        limits.set(box.id, { sandbox: await provider.extend(box.id, ran + longestRunMs) });
      } catch {
        // At a provider's own maximum every try is refused, and `ending` moves the VM. Any other failure may pass.
        // An extension that worked meanwhile, or a sleep, has changed what is known.
        if (limits.get(box.id) === known) limits.set(box.id, { ...known, extendAt: Date.now() + extendAgainMs });
      }
    },

    async ending(box) {
      const { sandbox } = await limit(box.id);
      return time(sandbox).left < endingMs && unsavable.get(box.id) !== sandbox.timeoutMs;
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
      help: "Repositories and the home folder are saved, packages installed with apt are not. On Blaxel and Vercel, only repositories are saved. Pausing keeps the whole disk, but ComputeSDK deletes a paused VM after 7 days.",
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
