import { describe, expect, test } from "bun:test";
import type { ProviderId } from "@vmbridge/contracts";
import { fit, machineRequest, projectNeed, rank, type Offer } from "../src/picker.ts";
import { shape } from "../src/providers/types.ts";
import type { VmResult } from "../src/store.ts";

const now = Date.UTC(2026, 11, 24);
const hour = 60 * 60_000;
const gb = 2 ** 30;

const offer = (provider: ProviderId, runningHourly: number, more: Partial<Offer> = {}): Offer => ({ provider, size: shape(4, 8), runningHourly, asleepHourly: 0, ...more });
const result = (provider: ProviderId, kind: VmResult["kind"], hoursAgo: number, durationMs: number | null = null): VmResult => ({
  at: now - hoursAgo * hour,
  provider,
  // Some providers name their own machines. Only ComputeSDK's name matters.
  machine: "4 vCPU, 8 GB, Shared",
  kind,
  durationMs,
});

describe("ranking providers", () => {
  const order = (offers: Offer[], results: VmResult[] = [], builds: Record<string, number | null> = { daytona: 60, e2b: 60 }, minGb = 0) =>
    rank(offers, minGb, results, builds, now).map(({ at, provider }) => at?.id ?? provider);

  test("the cheaper of two equally fast ones comes first, counting what a sleeping VM costs", () => {
    expect(order([offer("daytona", 0.3), offer("e2b", 0.2)])).toEqual(["e2b", "daytona"]);
    expect(order([offer("daytona", 0.3), offer("e2b", 0.2, { asleepHourly: 0.1 })])).toEqual(["daytona", "e2b"]);
  });

  test("a much slower one loses to one that costs a little more", () => {
    expect(order([offer("daytona", 0.2), offer("e2b", 0.15)], [], { daytona: 60, e2b: 240 })).toEqual(["daytona", "e2b"]);
  });

  test("a small VM does not win on price alone", () => {
    expect(order([offer("daytona", 0.1), offer("e2b", 0.05, { size: shape(2, 4) })])).toEqual(["daytona", "e2b"]);
  });

  test("one that failed twice in a row goes last for a day, until something works again", () => {
    const offers = [offer("daytona", 0.3), offer("e2b", 0.1)];
    const failures = [result("e2b", "failed", 1), result("e2b", "failed", 2)];
    expect(order(offers, failures.slice(1))).toEqual(["e2b", "daytona"]);
    expect(order(offers, failures)).toEqual(["daytona", "e2b"]);
    expect(order(offers, [result("e2b", "wake", 0.5, 16_000), ...failures])).toEqual(["e2b", "daytona"]);
    expect(order(offers, [result("e2b", "failed", 25), result("e2b", "failed", 26)])).toEqual(["e2b", "daytona"]);
  });

  test("one that fails the build tests goes last unless it worked here", () => {
    const offers = [offer("daytona", 0.3), offer("e2b", 0.1)];
    const builds = { daytona: 60, e2b: null };
    expect(order(offers, [], builds)).toEqual(["daytona", "e2b"]);
    expect(order(offers, [result("e2b", "start", 48, 30_000)], builds)).toEqual(["e2b", "daytona"]);
  });

  test("slow wakes seen here count against a provider", () => {
    const offers = [offer("daytona", 0.2), offer("e2b", 0.195)];
    expect(order(offers)).toEqual(["daytona", "e2b"]);
    expect(order(offers, Array.from({ length: 10 }, (_, index) => result("daytona", "wake", index, 90_000)))).toEqual(["e2b", "daytona"]);
  });

  test("providers behind ComputeSDK are told apart, and from the user's own account there", () => {
    const behind = (id: string, name: string, price: number) => offer("computesdk", price, { at: { id, name } });
    const offers = [behind("daytona", "Daytona", 0.1), behind("e2b", "E2B", 0.2), offer("daytona", 0.15)];
    const failed = (machine: string, at: number): VmResult => ({ ...result("computesdk", "failed", at), machine });
    expect(rank(offers, 0, [failed("Daytona", 1), failed("Daytona", 2)], { daytona: 60, e2b: 60 }, now)).toEqual([offers[2]!, offers[1]!, offers[0]!]);
  });

  test("too little memory comes last, but is still there when nothing has enough", () => {
    const small = offer("e2b", 0.1);
    const big = offer("daytona", 0.9, { size: shape(8, 16) });
    expect(order([small, big], [], undefined, 12)).toEqual(["daytona", "e2b"]);
    expect(order([small], [], undefined, 12)).toEqual(["e2b"]);
  });
});

describe("how much memory a project needs", () => {
  const sizes = [shape(1, 2), shape(2, 4), shape(4, 8), shape(8, 16), shape(16, 32), shape(32, 64)];
  const sized = (need: ReturnType<typeof projectNeed>, usual = shape(4, 8)) => fit(sizes, usual, need)?.id;

  test("the usual size until it was seen to need more, with room to spare and up to 32 GB", () => {
    expect(sized(projectNeed(null, ["src/index.ts"]))).toBe("4x8");
    expect(sized(projectNeed({ peakBytes: 5 * gb, settled: true }, []))).toBe("4x8");
    expect(sized(projectNeed({ peakBytes: 7 * gb, settled: false }, []))).toBe("8x16");
    expect(sized(projectNeed({ peakBytes: 40 * gb, settled: true }, []))).toBe("16x32");
  });

  test("half the size only after two weeks of low use, and never under 4 GB", () => {
    expect(sized(projectNeed({ peakBytes: 2 * gb, settled: false }, []))).toBe("4x8");
    expect(sized(projectNeed({ peakBytes: 2 * gb, settled: true }, []))).toBe("2x4");
    expect(sized(projectNeed({ peakBytes: 2 * gb, settled: true }, []), shape(2, 4))).toBe("2x4");
  });

  test("a big Rust project gets 16 GB before it was ever seen, and what was seen then wins", () => {
    const files = Array.from({ length: 300 }, (_, index) => `crates/a/src/${index}.rs`);
    expect(sized(projectNeed(null, files))).toBe("8x16");
    expect(sized(projectNeed({ peakBytes: 4 * gb, settled: false }, files))).toBe("4x8");
  });

  test("a provider without the usual size gives the next one up, or its biggest", () => {
    const usual = projectNeed(null, []);
    expect(fit([shape(2, 4), shape(8, 16)], shape(4, 8), usual)?.id).toBe("8x16");
    expect(fit([shape(2, 4)], shape(4, 8), usual)?.id).toBe("2x4");
    expect(fit([], shape(4, 8), usual)).toBeUndefined();
  });
});

describe("asking for a machine in a message", () => {
  const names = ["Modal", "Daytona", "E2B", "Vercel"];

  test.each([
    ["Use 16 GB and fix the flaky test", { memoryGb: 16 }],
    ["Fix the login page. Run this on Modal.", { name: "Modal" }],
    ["please run this on a daytona vm with 32gb of ram", { name: "Daytona", memoryGb: 32 }],
    ["Use a machine with at least 32 GB RAM. Then build the app.", { memoryGb: 32 }],
    ["use an E2B sandbox", { name: "E2B" }],
  ])("%s", (message, wanted) => {
    expect(machineRequest(message, names)).toEqual(wanted);
  });

  test.each([
    "Fix the crash when a user uploads a 16 GB file",
    "Deploy it on Vercel",
    "Run it on Vercel",
    "Move our Modal functions to the new API",
    "The build uses 16 GB, make it use less",
    "```\nuse 16 GB\n```\nWhat does this do?",
    "> run this on Modal\n\nWhy did they write this?",
    "Add a `use 16 GB` option",
  ])("asks for nothing: %s", (message) => {
    expect(machineRequest(message, names)).toBeNull();
  });
});
