import { expect } from "bun:test";
import type { runConformance } from "@opencoredev/sandbox-sdk/testing";

/**
 * The sandbox SDK's own checks for a provider, `runConformance`, are written for Vitest. This collects them instead,
 * with stand-ins for the few parts of Vitest they use, so `bun test` and `scripts/live.ts --checks` can both run them.
 */

export interface Check {
  name: string;
  timeoutMs: number;
  /** Rejects when the check fails or runs out of time. Its VMs are deleted either way. Resolves with why it was skipped, if it was. */
  run(): Promise<string | undefined>;
}

type Body = (context: { skip(reason?: string): void }) => Promise<void>;

let collected: Check[] = [];
let suiteTimeoutMs = 0;
let cleanUp = async () => {};

/** Tries an expectation again until it holds or the time is up. */
function poll(read: () => unknown, { timeout = 1_000, interval = 50 }: { timeout?: number; interval?: number } = {}) {
  const until = async (holds: (value: unknown) => void) => {
    const deadline = Date.now() + timeout;
    for (;;) {
      const value = await read();
      try {
        return holds(value);
      } catch (error) {
        if (Date.now() >= deadline) throw error;
      }
      await Bun.sleep(interval);
    }
  };
  return {
    toBe: (expected: unknown) => until((value) => expect(value).toBe(expected)),
    toEqual: (expected: unknown) => until((value) => expect(value).toEqual(expected)),
    toContain: (expected: unknown) => until((value) => expect(value).toContain(expected)),
  };
}

/**
 * `expect(promise).rejects`, awaited like any promise. Bun's own blocks instead: it runs the event loop inside the current
 * one until the promise settles, and what the outer one still had to handle is lost. The output of a command another
 * driver runs meanwhile then never ends, so its check hangs.
 */
const rejects = (work: Promise<unknown>) => ({
  async toMatchObject(expected: object) {
    const succeeded = () => {
      throw new Error("It worked, but should have failed.");
    };
    expect(await work.then(succeeded, (error: unknown) => error)).toMatchObject(expected);
  },
});

export const vitestExpect = new Proxy(expect, {
  apply: (target, _this, [value]) => Object.defineProperty(target(value), "rejects", { value: rejects(value) }),
  get: (target, name) => (name === "poll" ? poll : Reflect.get(target, name)),
});

async function inTime(work: Promise<void>, timeoutMs: number) {
  let timer: Timer | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Not done after ${Math.round(timeoutMs / 1000)} seconds.`)), timeoutMs);
  });
  await Promise.race([work, late]).finally(() => clearTimeout(timer));
}

const vitest = {
  expect: vitestExpect,
  afterEach: (hook: () => Promise<void>) => void (cleanUp = hook),
  describe(_name: string, options: { timeout: number }, define: () => void) {
    suiteTimeoutMs = options.timeout;
    define();
  },
  test(name: string, ...rest: [Body] | [{ timeout: number }, Body]) {
    const [{ timeout }, body] = rest.length === 1 ? [{ timeout: suiteTimeoutMs }, rest[0]] : rest;
    const after = cleanUp;
    collected.push({
      name,
      timeoutMs: timeout,
      async run() {
        let skipped: string | undefined;
        // The checks return right after they skip.
        const skip = (reason = "the provider does not do this") => void (skipped = reason);
        try {
          await inTime(body({ skip }), timeout);
        } finally {
          await inTime(after(), timeout);
        }
        return skipped;
      },
    });
  },
};

// `bun test` already runs a module's `vitest` import as its own `bun:test`, which a module mock cannot change.
await Bun.plugin({
  name: "vitest stand-ins",
  setup(build) {
    build.module("vitest-stand-ins", () => ({ exports: vitest, loader: "object" }));
    build.onLoad({ filter: /sandbox-sdk\/dist\/testing\.js$/ }, async ({ path }) => {
      const source = await Bun.file(path).text();
      const contents = source.replace(/from\s*"vitest"/, 'from "vitest-stand-ins"');
      if (contents === source) throw new Error("The sandbox SDK's checks no longer import Vitest the same way.");
      return { contents, loader: "js" };
    });
  },
});
const sdk = await import("@opencoredev/sandbox-sdk/testing");

/** The SDK's checks for one provider. Run them in order, one at a time: each deletes the VMs open at its end. */
export function conformanceChecks(...options: Parameters<typeof runConformance>): Check[] {
  collected = [];
  sdk.runConformance(...options);
  return collected;
}
