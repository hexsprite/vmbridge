import { SandboxError } from "@opencoredev/sandbox-sdk";
import type { ProviderId, ProviderSetup, VmSize } from "@vmbridge/contracts";
import { providers, sizeOf, type Driver } from "../providers/index.ts";
import type { BaseSnapshot, Store } from "../store.ts";
import type { Traffic } from "../traffic.ts";
import { initHash, InitScriptFailed, runInitScript, snapshotOwner, type InitScript } from "./init-script.ts";
import { prepareBase, setupStamp, t3Port } from "./runtime.ts";
import { saveCheckout, warmCheckout, warmFileName } from "./saved-checkout.ts";

/** A base snapshot this old is rebuilt, so new VMs get a recent image from the provider. New agent CLIs and T3 versions rebuild it sooner. */
export const baseMaxAgeMs = 7 * 24 * 60 * 60_000;
/** How long to wait after a failed build before trying again, when an older snapshot is still on record. */
export const baseRetryMs = 10 * 60_000;
/** The same after a build that was to replace a snapshot's outdated checkout: new VMs manage without, and most such failures last until someone commits a fix. */
export const renewRetryMs = 24 * 60 * 60_000;
/**
 * A build running longer than this is given up: its VM is deleted and it counts as failed, so a hung provider call
 * cannot hold its provider back, and Retry or a new key can start another.
 */
export const baseSetupLimitMs = 15 * 60_000;
/**
 * The same for a repository's snapshot, whose build can first wait for the plain one, then runs a script (`initLimitMs`),
 * clones the repository, installs its packages and runs its `vb-warm.sh`.
 */
export const repoSetupLimitMs = 95 * 60_000;

/**
 * Identifies what a snapshot holds: what setup installs and, in a repository's own, what its script does. Not the
 * checkout, which every new VM brings up to date.
 */
export const baseStamp = (t3Version: string, init?: Pick<InitScript, "script">) => (init ? `${setupStamp(t3Version)}.${initHash(init)}` : setupStamp(t3Version));

const baseKey = (provider: ProviderId, size: VmSize, repo = "") => [provider, size, ...(repo ? [repo] : [])].join(":");

interface Failure {
  at: number;
  reason: string;
  /** The script the build ran, for a repository's snapshot. Another one gets a new try. */
  script?: string;
  /** The script itself failed, so only a changed one or a person asks for another build. */
  broken: boolean;
  /** It was only to replace an outdated checkout. */
  renew: boolean;
}

/**
 * The snapshot a new VM starts from: the saved one, even when it is out of date (another stamp, such as an older T3) or
 * old, as setup on connect then only installs what changed. A new snapshot is built when it is out of date or old.
 * Without one the VM is created the plain way.
 */
export function chooseBase(base: BaseSnapshot | null, stamp: string, now: number): { from: string | null; rebuild: boolean } {
  if (!base?.snapshot) return { from: null, rebuild: true };
  return { from: base.snapshot, rebuild: base.stamp !== stamp || now - (base.createdAt ?? 0) >= baseMaxAgeMs };
}

interface Build {
  startedAt: number;
  limitMs: number;
  done: Promise<void>;
  abort: AbortController;
  /** The script it runs, for a repository's snapshot. */
  script?: string;
  /** Builds the script that replaced this one meanwhile, once this build has stopped and deleted its VM. */
  next?: () => void;
}

/**
 * Base snapshots: per provider and size, a VM with the tools installed and nothing of anyone's, so a new VM only
 * needs its own sign-ins and a T3 start. Built when a provider is added, on start, and in the background when a VM is
 * created without a current one.
 *
 * A repository with a setup script has its own, made from the plain one by running the script (see init-script.ts), then
 * cloning the repository, installing its packages and running its `vb-warm.sh` (see saved-checkout.ts). It can hold
 * private code: only the account or organization that made it can use it (see docs/PROVIDERS.md), and only this
 * repository's VMs start from it.
 */
export class Bases {
  private readonly building = new Map<string, Build>();
  private readonly failures = new Map<string, Failure>();
  /** Deletes of build VMs under way, by sandbox. */
  private readonly removing = new Map<string, Promise<void>>();
  /**
   * How long anything waits for a build VM to go. Most providers need seconds, and one VM can be all a plan allows.
   * Cubicle can need minutes, while it stores the snapshot. The delete then goes on, with the VM on record.
   */
  removeWaitMs = 15_000;

  constructor(
    private readonly store: Store,
    private readonly driver: (provider: ProviderId) => Driver,
    private readonly traffic: Traffic,
    private readonly labels: () => Record<string, string>,
    private readonly added: (provider: ProviderId) => boolean,
    private readonly githubToken: (repository: string) => Promise<string | undefined>,
    /** Called when a build starts, ends, or is given up. */
    private readonly changed: () => void,
  ) {}

  /**
   * A rebuild of a snapshot on record runs in the background, so the provider stays ready meanwhile. A repository's
   * snapshot says when its script failed even so: its new VMs start from the older one and lack what the script installs.
   * A build that failed otherwise, such as with no VM to spare, leaves them as they were.
   */
  status(provider: ProviderId, size: VmSize, init?: InitScript, now = Date.now()): ProviderSetup {
    const key = baseKey(provider, size, init && snapshotOwner(init));
    const build = this.building.get(key);
    const inTime = build && now - build.startedAt < build.limitMs;
    const failure = this.failures.get(key);
    const failed = failure && failure.script === init?.script ? failure : undefined;
    if (this.store.base(provider, size, init && snapshotOwner(init))?.snapshot && !(init && failed?.broken && !build)) {
      return { state: "ready", updatingSince: inTime ? build.startedAt : null };
    }
    if (inTime) return { state: "building", startedAt: build.startedAt };
    if (build) return { state: "failed", reason: tookTooLong(build.limitMs) };
    if (failed) return { state: "failed", reason: failed.reason };
    return this.supported(provider) ? { state: "none" } : { state: "unsupported" };
  }

  /** False too for a provider missing its credentials, which cannot build anything. */
  supported(provider: ProviderId) {
    try {
      return Boolean(this.driver(provider).snapshot);
    } catch {
      return false;
    }
  }

  /**
   * The snapshot a new VM starts from (null: create it the plain way), and whether to build a new one. The caller builds
   * once its VM exists, so the build cannot take the last VM the provider allows from it.
   */
  choose(provider: ProviderId, size: VmSize, t3Version: string, init?: InitScript): { from: string | null; rebuild: boolean } {
    if (!this.driver(provider).snapshot) return { from: null, rebuild: false };
    return chooseBase(this.store.base(provider, size, init && snapshotOwner(init)), baseStamp(t3Version, init), Date.now());
  }

  /** Whether a repository's snapshot is missing or made by another script. One only behind on T3 waits for its next new VM. */
  lacks(provider: ProviderId, size: VmSize, init: InitScript) {
    if (!this.supported(provider)) return false;
    const base = this.store.base(provider, size, init && snapshotOwner(init));
    return !base?.snapshot || !base.stamp?.endsWith(`.${initHash(init)}`);
  }

  /** Forgets a snapshot VMs cannot start from: it may be gone, belong to another account, or be in another region. */
  failed(provider: ProviderId, size: VmSize, snapshot: string, repo = "") {
    if (this.store.base(provider, size, repo)?.snapshot !== snapshot) return;
    this.store.saveBase(provider, size, { snapshot: null, stamp: null, createdAt: null }, repo);
    this.store.retireSnapshot(provider, snapshot);
    void this.sweep(provider).catch(() => {});
  }

  /**
   * Deletes snapshots no longer used. A provider can refuse while VMs made from one still exist (E2B) or while it is
   * still being saved (ComputeSDK), so each stays on record until its delete goes through: on the next start or build,
   * or once a VM of the provider sleeps or is deleted.
   */
  async sweep(provider: ProviderId) {
    const retired = this.store.retiredSnapshots(provider);
    if (!retired.length) return;
    const driver = this.driver(provider);
    for (const snapshot of retired) {
      try {
        await driver.deleteCheckpoint(snapshot);
        this.store.forgetRetired(provider, snapshot);
        this.record(provider, "delete snapshot", "ok");
      } catch {
        // Tried again later.
      }
    }
  }

  /** Deletes every base snapshot of a provider that is no longer added. Builds still running finish first. */
  async drop(provider: ProviderId) {
    await Promise.allSettled([...this.building].filter(([key]) => key.startsWith(`${provider}:`)).map(([, build]) => build.done));
    for (const key of this.failures.keys()) if (key.startsWith(`${provider}:`)) this.failures.delete(key);
    for (const { size, repo } of this.store.bases(provider)) await this.forget(provider, size, repo);
    await this.sweep(provider);
  }

  /** Deletes a repository's snapshot no new VM starts from anymore. One still building is left for the next call. */
  async dropRepo(provider: ProviderId, size: VmSize, repo: string) {
    const key = baseKey(provider, size, repo);
    if (this.building.has(key)) return;
    this.failures.delete(key);
    await this.forget(provider, size, repo);
    await this.sweep(provider);
  }

  private async forget(provider: ProviderId, size: VmSize, repo: string) {
    const base = this.store.base(provider, size, repo);
    if (base?.snapshot) this.store.retireSnapshot(provider, base.snapshot);
    if (!base?.builder || (await this.removed(provider, size, base.builder, repo))) this.store.deleteBase(provider, size, repo);
    // The build VM stays on record so `reap` deletes it on the next start.
    else this.store.saveBase(provider, size, { snapshot: null, stamp: null, createdAt: null }, repo);
  }

  /**
   * The provider's region changed. Snapshots stay in the region they were made in, so none is used again, and a build
   * under way in the old one is abandoned: it stops at its next step and deletes whatever it made.
   */
  move(provider: ProviderId) {
    const own = (key: string) => key.startsWith(`${provider}:`);
    for (const [key, { abort }] of this.building) {
      if (!own(key)) continue;
      abort.abort();
      this.building.delete(key);
    }
    for (const key of this.failures.keys()) if (own(key)) this.failures.delete(key);
    for (const { size, repo, snapshot } of this.store.bases(provider)) if (snapshot) this.failed(provider, size, snapshot, repo);
    void this.reap(provider);
  }

  /**
   * Deletes build VMs on record with no build running: left by a restart mid build or a failed delete. One can hold
   * the last VM a provider allows, so this runs before a VM is created there, and on start for every provider.
   */
  async reap(provider?: ProviderId) {
    for (const base of this.store.builders(provider)) {
      // One already being deleted was waited for when that began.
      if (this.building.has(baseKey(base.provider, base.size, base.repo)) || this.removing.has(base.builder)) continue;
      await this.removed(base.provider, base.size, base.builder, base.repo);
    }
  }

  /** Deletes a build VM. It stays on record until the provider confirms it is gone. Callers share one delete. */
  private remove(provider: ProviderId, size: VmSize, builder: string, repo: string) {
    let flight = this.removing.get(builder);
    if (!flight) {
      flight = (async () => {
        try {
          await this.driver(provider).destroy(builder);
          // A newer build may have its own VM on record by now.
          if (this.store.base(provider, size, repo)?.builder === builder) this.store.saveBase(provider, size, { builder: null }, repo);
          this.record(provider, "delete base snapshot VM", "ok");
        } catch (error) {
          this.record(provider, "delete base snapshot VM", "error", undefined, error);
          throw error;
        }
      })().finally(() => this.removing.delete(builder));
      this.removing.set(builder, flight);
    }
    return flight;
  }

  /** Whether a build VM is gone within `removeWaitMs`. */
  private removed(provider: ProviderId, size: VmSize, builder: string, repo: string) {
    return this.intime(this.remove(provider, size, builder, repo));
  }

  /** Whether some work succeeds within `removeWaitMs`. It goes on after that. */
  private async intime(work: Promise<void>) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), this.removeWaitMs);
    });
    try {
      return await Promise.race([work.then(() => true, () => false), late]);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Starts building a new snapshot in the background, unless one is building or the last attempt failed. After a
   * failure only `retry` builds again while there is no snapshot, so a build that keeps failing (such as on a plan with
   * no VM to spare) does not keep holding its provider back. With an older snapshot on record it is tried again later,
   * except when a repository's script failed, which it would again. A changed script always gets a try, and stops a
   * build of the one it replaces. `renew` replaces a snapshot only for its outdated checkout, so one without a checkout
   * counts as failed, and waits longer for its next try.
   */
  rebuild(provider: ProviderId, size: VmSize, t3Version: string | Promise<string>, retry = false, init?: InitScript, renew = false) {
    // A lookup that fails after this returns early must not count as unhandled. A build awaits it itself.
    if (typeof t3Version !== "string") t3Version.catch(() => {});
    const key = baseKey(provider, size, init && snapshotOwner(init));
    const running = this.building.get(key);
    if (running) {
      if (running.script !== init?.script) {
        running.next = () => this.rebuild(provider, size, t3Version, retry, init, renew);
        running.abort.abort();
      }
      return;
    }
    const failure = this.failures.get(key);
    if (failure && !retry && failure.script === init?.script) {
      const waitMs = renew && failure.renew ? renewRetryMs : baseRetryMs;
      if (failure.broken || !this.store.base(provider, size, init && snapshotOwner(init))?.snapshot || Date.now() - failure.at < waitMs) return;
    }
    // Logged so a failing provider shows on the console too, not only in the dashboard. Reasons are an error's first
    // line, and a build VM holds none of anyone's sign-ins.
    const startedAt = Date.now();
    const took = () => `${Math.round((Date.now() - startedAt) / 1000)} s`;
    console.log(`[base ${key}] build started`);
    const abort = new AbortController();
    const limitMs = init ? repoSetupLimitMs : baseSetupLimitMs;
    const limit = setTimeout(() => this.giveUp(provider, size, abort, limitMs, init, renew), limitMs);
    const done = this.build(provider, size, t3Version, abort.signal, init, renew)
      .then(
        (built) => {
          this.failures.delete(key);
          console.log(built ? `[base ${key}] ready in ${took()}` : `[base ${key}] build skipped: provider removed`);
        },
        (error) => {
          // Given up already, and a newer build may run under the same key.
          if (abort.signal.aborted) return;
          const reason = failureReason(provider, error);
          this.failures.set(key, { at: Date.now(), reason, script: init?.script, broken: error instanceof InitScriptFailed, renew });
          console.error(`[base ${key}] build failed after ${took()}: ${reason}`);
        },
      )
      .finally(() => {
        clearTimeout(limit);
        const build = this.building.get(key);
        if (build?.abort !== abort) return;
        this.building.delete(key);
        if (build.next) build.next();
        else this.changed();
      });
    this.building.set(key, { startedAt, limitMs, done, abort, script: init?.script });
    this.changed();
  }

  /**
   * Stops waiting for a build stuck past its limit: it counts as failed and its VM is deleted. The stuck call
   * may still return later; the build then stops at its next step and deletes whatever it made.
   */
  private giveUp(provider: ProviderId, size: VmSize, abort: AbortController, limitMs: number, init?: InitScript, renew = false) {
    const key = baseKey(provider, size, init && snapshotOwner(init));
    const reason = tookTooLong(limitMs);
    if (this.building.get(key)?.abort !== abort) return;
    abort.abort();
    this.building.delete(key);
    this.failures.set(key, { at: Date.now(), reason, script: init?.script, broken: false, renew });
    console.error(`[base ${key}] build given up after ${limitMs / 60_000} minutes`);
    this.record(provider, buildOperation(size, init), "error", undefined, reason);
    this.changed();
    // `reap` deletes it now that no build runs, and keeps it on record if the delete fails.
    void this.reap(provider);
  }

  /** True while a build runs on the provider. Its VM is not on record until the provider's create returns. */
  running(provider: ProviderId) {
    return [...this.building.keys()].some((key) => key.startsWith(`${provider}:`));
  }

  /** Every build running now, settled. */
  async settled() {
    await Promise.all([...this.building.values()].map((build) => build.done));
  }

  /** False when the provider was removed before the build began. Stops at its next step once `signal` aborts. */
  private async build(provider: ProviderId, size: VmSize, pending: string | Promise<string>, signal: AbortSignal, init?: InitScript, renew = false) {
    const driver = this.driver(provider);
    const repo = (init && snapshotOwner(init)) ?? "";
    const started = performance.now();
    try {
      const t3Version = await pending;
      // A repository's starts from the plain one, and a plan may have room for one build VM at a time.
      if (init) await this.building.get(baseKey(provider, size))?.done;
      signal.throwIfAborted();
      // Removed while the version resolved.
      if (!this.added(provider)) return false;
      const leftover = this.store.base(provider, size, repo)?.builder;
      if (leftover) await this.remove(provider, size, leftover, repo);
      const key = `base-${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`;
      if (init?.hosts && !providers[provider].features.limitsInternet) throw new Error(`${providers[provider].label} cannot limit internet access.`);
      const input = { key, size: sizeOf(provider, size), labels: this.labels(), ports: [t3Port], hosts: init?.hosts, usesHome: true };
      const plain = init && this.store.base(provider, size)?.snapshot;
      const box = plain
        ? await driver.create(input, plain).catch((error: unknown) => {
            // As for a new VM: a full plan would refuse a plain create too.
            if (error instanceof SandboxError && error.code === "quota") throw error;
            return driver.create(input);
          })
        : await driver.create(input);
      if (signal.aborted) {
        await driver.destroy(box.id).catch((error) => this.record(provider, "delete base snapshot VM", "error", undefined, error));
        signal.throwIfAborted();
      }
      this.store.saveBase(provider, size, { builder: box.id }, repo);
      let snapshot: string;
      try {
        await prepareBase(box, t3Version, async () => {
          if (!init) return;
          await runInitScript(box, init, undefined, signal);
          // Without it the snapshot still has the tools, and new VMs clone the repository themselves.
          const problem = await saveCheckout(box, init, init.tokenless ? undefined : await this.githubToken(init.name), signal);
          if (problem) this.record(provider, `clone ${init.name} into its snapshot`, "error", undefined, problem);
          if (problem && renew) throw new Error(problem);
          if (problem) return;
          // Some providers stop a VM an hour after it was made or last kept awake.
          await driver.keepAlive(box).catch(() => {});
          const cold = await warmCheckout(box, init, signal);
          if (cold) this.record(provider, `run ${warmFileName} of ${init.name}`, "error", undefined, cold);
        });
        signal.throwIfAborted();
        if (!driver.snapshot) throw new Error(`${provider} cannot snapshot a VM.`);
        snapshot = await driver.snapshot(box);
        if (signal.aborted) {
          // Saved too late to use, so it goes the way replaced snapshots go.
          this.store.retireSnapshot(provider, snapshot);
          signal.throwIfAborted();
        }
      } finally {
        // On record until deleted, so the next build deletes it when this delete fails.
        await this.removed(provider, size, box.id, repo);
      }
      if (signal.aborted) {
        // Given up during that wait.
        this.store.retireSnapshot(provider, snapshot);
        signal.throwIfAborted();
      }
      const replaced = this.store.base(provider, size, repo)?.snapshot;
      this.store.saveBase(provider, size, { snapshot, stamp: baseStamp(t3Version, init), createdAt: Date.now() }, repo);
      if (replaced && replaced !== snapshot) this.store.retireSnapshot(provider, replaced);
      await this.intime(this.sweep(provider));
      this.record(provider, buildOperation(size, init), "ok", Math.round(performance.now() - started));
      return true;
    } catch (error) {
      // Recorded when it was given up.
      if (!signal.aborted) this.record(provider, buildOperation(size, init), "error", undefined, error);
      throw error;
    }
  }

  private record(provider: ProviderId, operation: string, status: "ok" | "error", durationMs?: number, error?: unknown) {
    const reason = error === undefined ? undefined : error instanceof Error ? error.message : String(error);
    this.traffic.record({ kind: "provider", operation, provider, status, durationMs, ...(reason ? { reason } : {}) });
  }
}

const tookTooLong = (limitMs: number) => `Setup took longer than ${limitMs / 60_000} minutes.`;

const buildOperation = (size: VmSize, init?: InitScript) => (init ? `build ${size} snapshot for ${init.repo}` : `build ${size} base snapshot`);

/** Why a build failed, short enough to show next to a provider. */
function failureReason(provider: ProviderId, error: unknown) {
  // A key that was rotated or revoked fails every build, and the provider's HTTP error does not say what to do.
  if (error instanceof SandboxError && error.code === "auth") return `${providers[provider].label} refused the API key. Enter a new one in Accounts.`;
  const line = (error instanceof Error ? error.message : String(error)).trim().split("\n")[0] ?? "";
  if (!line) return "The build failed.";
  return line.length > 200 ? `${line.slice(0, 197)}...` : line;
}
