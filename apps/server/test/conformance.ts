import { afterEach, describe, expect, test } from "bun:test";

/**
 * The sandbox SDK's own checks for a provider, `runConformance`, are written for Vitest. Bun runs them with these
 * stand-ins for the few parts of Vitest they use, so the repository needs no second test runner.
 */

type Check = (context: { skip(reason?: string): void }) => Promise<void>;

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

let suiteTimeout: number | undefined;
const vitest = {
  afterEach,
  expect: new Proxy(expect, { get: (target, name) => (name === "poll" ? poll : Reflect.get(target, name)) }),
  describe(name: string, options: { timeout?: number }, checks: () => void) {
    suiteTimeout = options.timeout;
    describe(name, checks);
  },
  test(name: string, ...rest: [Check] | [{ timeout?: number }, Check]) {
    const [options, check] = rest.length === 1 ? [{}, rest[0]] : rest;
    // The checks return right after they skip.
    const skip = (reason = "not something this provider does") => console.log(`Skipped "${name}": ${reason}`);
    test(name, () => check({ skip }), options.timeout ?? suiteTimeout);
  },
};

// Bun already runs a module's `vitest` import as its own `bun:test`, which a module mock cannot change.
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

export const { runConformance } = await import("@opencoredev/sandbox-sdk/testing");
