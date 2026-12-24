import { SandboxError } from "@opencoredev/sandbox-sdk";
import type { Provider } from "@opencoredev/sandbox-sdk/provider";
import type { VmShape } from "@vmbridge/contracts";
import { isProvider, providers, sizeOf, type Driver } from "../src/providers/index.ts";
import { conformanceChecks, type Check } from "../test/conformance.ts";

/**
 * Runs the sandbox SDK's own checks on a provider's driver, against the real provider: commands that run too long or are
 * cancelled, stdin, files, background processes, previews, lookups and deletes. It needs the provider's key, not a
 * running VM Bridge. About 20 VMs are made one after another, all carrying this label, and all are deleted at the end.
 * The label is short because Boat keeps labels in a VM's name, which has a length limit.
 */
const label = { vbc: "1" };

type Log = (text: string) => void;

export interface LiveOptions {
  driver: Driver;
  size: VmShape;
  /** Ends the checks early, such as at the time limit. The VMs are still deleted. */
  stop: AbortSignal;
  log: Log;
  /** For tests: other checks than the SDK's, and shorter waits. */
  checks?: (provider: Provider) => Check[];
  retryMs?: number;
}

const notFound = (error: unknown) => error instanceof SandboxError && error.code === "not_found";
const reason = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Resolves with the names of the checks that failed and the IDs of VMs that could not be deleted. */
export async function liveChecks({ driver, size, stop, log, checks = sdkChecks, retryMs = 10_000 }: LiveOptions) {
  const { sdk } = driver;
  if (!sdk) throw new Error("This driver is not built on the sandbox SDK.");
  const made = new Set<string>();
  const creating = new Set<Promise<unknown>>();

  const tracked: Provider = {
    ...sdk,
    async create(input) {
      stop.throwIfAborted();
      const pending = sdk.create({
        ...input,
        size: input.size ?? (sdk.capabilities.has("size") ? { cpu: size.vcpus, memoryMb: size.memoryGb * 1024, diskGb: size.diskGb } : undefined),
        labels: { ...input.labels, ...label },
      });
      creating.add(pending);
      try {
        const info = await pending;
        made.add(info.id);
        return info;
      } finally {
        creating.delete(pending);
      }
    },
    // The checks delete some VMs twice. VM Bridge's drivers allow that too.
    async destroy(id) {
      await sdk.destroy(id).catch((error: unknown) => {
        if (!notFound(error)) throw error;
      });
      made.delete(id);
    },
  };

  /** Deletes every VM with the label, and those made here whether or not the provider lists them. */
  async function deleteAll() {
    for (let attempt = 1; ; attempt++) {
      // One still being made has no ID to delete it by yet.
      await Promise.race([Promise.allSettled(creating), Bun.sleep(30 * retryMs)]);
      const listed = await driver.list(label).then(
        (infos) => {
          for (const { id } of infos) made.add(id);
          return true;
        },
        (error: unknown) => log(`could not list the VMs: ${reason(error)}`),
      );
      await Promise.all(
        [...made].map((id) =>
          driver.destroy(id).then(
            () => {
              made.delete(id);
              log(`deleted VM ${id}`);
            },
            (error: unknown) => log(`could not delete VM ${id}: ${reason(error)}`),
          ),
        ),
      );
      if ((listed && made.size === 0 && creating.size === 0) || attempt === 5) return;
      await Bun.sleep(retryMs);
    }
  }

  const failed: string[] = [];
  const stopped = new Promise<never>((_, reject) => stop.addEventListener("abort", () => reject(stop.reason), { once: true }));
  stopped.catch(() => {});
  try {
    // Left by a run that was killed before it could delete them.
    await deleteAll();
    for (const check of checks(tracked)) {
      stop.throwIfAborted();
      const started = Date.now();
      const took = () => `${((Date.now() - started) / 1000).toFixed(1)}s`;
      try {
        const skipped = await Promise.race([check.run(), stopped]);
        log(skipped ? `skipped  ${check.name}: ${skipped}` : `passed   ${check.name} (${took()})`);
      } catch (error) {
        stop.throwIfAborted();
        failed.push(check.name);
        log(`FAILED   ${check.name} (${took()})\n${reason(error)}`);
      }
    }
  } catch (error) {
    failed.push(reason(error));
    log(`stopped: ${reason(error)}`);
  } finally {
    await deleteAll();
  }
  return { failed, left: [...made] };
}

// Every check boots a VM of its own, which takes minutes on some providers.
const sdkChecks = (provider: Provider) => conformanceChecks(() => provider, { live: true, timeoutMs: 10 * 60_000, ports: [3000] });

/** `scripts/live.ts <provider> --checks`. Ends the process: 0 when every check passed and no VM is left. */
export async function runLiveChecks(id: string, minutes: number, log: Log) {
  if (!isProvider(id)) throw new Error(`There is no provider ${id}.`);
  if (!(minutes > 0)) throw new Error("--minutes must be a number above 0.");
  const { label: name, website, existingMachines, fields, defaultSize, open } = providers[id];
  // The checks write to /workspace and delete from it, which on your own machines can hold your work.
  if (existingMachines) throw new Error(`${name} uses machines you already have, so its checks only run against fakes, in bun test.`);
  const file = process.env.VMBRIDGE_PROVIDER_FILE;
  if (!file) throw new Error(`Set VMBRIDGE_PROVIDER_FILE to a JSON file with ${name}'s settings: ${fields.map((field) => field.key).join(", ")}.`);
  const driver = open({ values: (await Bun.file(file).json()) as Record<string, string> });
  await driver.verify();

  const stop = new AbortController();
  const limit = setTimeout(() => stop.abort(new Error(`The time limit of ${minutes} minutes is over.`)), minutes * 60_000);
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
    process.on(signal, () => {
      log("Deleting the VMs. Please wait, or they stay and cost money.");
      stop.abort(new Error("Stopped by you."));
    });
  }
  const { failed, left } = await liveChecks({ driver, size: sizeOf(id, defaultSize), stop: stop.signal, log });
  clearTimeout(limit);
  log(failed.length === 0 ? "every check passed" : `${failed.length} failed: ${failed.join("; ")}`);
  if (left.length > 0) log(`THESE VMS ARE STILL THERE, delete them at ${website}: ${left.join(", ")}`);
  process.exit(failed.length === 0 && left.length === 0 ? 0 : 1);
}
