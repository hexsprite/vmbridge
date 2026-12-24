import { expect, test } from "bun:test";
import type { TrafficEvent, VmInfo } from "@vmbridge/contracts";
import { durationTone, loggedVms, logFilters } from "./logs.ts";

const event = (over: Partial<TrafficEvent>): TrafficEvent => ({ id: 1, at: 0, kind: "rpc", operation: "thread.get", status: "ok", ...over });

test("only a request that should be fast is red when it took a second", () => {
  expect(durationTone(event({}), 1200)).toBe("text-destructive");
  expect(durationTone(event({ kind: "http", operation: "OpenCode GET /api/info" }), 1200)).toBe("text-destructive");
  expect(durationTone(event({}), 20)).toBe("text-muted-foreground");
  for (const slow of [
    event({ kind: "provider", operation: "sleep VM" }),
    event({ kind: "system", operation: "OpenCode worktree for api" }),
    event({ kind: "http", operation: "OpenCode POST /session/:id/message" }),
    event({ operation: "orchestration.launchThread" }),
  ]) expect(durationTone(slow, 30_000)).toBe("text-muted-foreground");
});

test("the VMs filter leaves requests out, failed ones too", () => {
  const events = [event({ id: 1, status: "error" }), event({ id: 2, kind: "provider" }), event({ id: 3, kind: "http" }), event({ id: 4, kind: "system" })];
  expect(events.filter(logFilters.vms.match).map(({ id }) => id)).toEqual([2, 4]);
});

test("a deleted VM keeps its name and provider in the log, and a renamed one goes by its new name", () => {
  const vms = [{ id: "kept", name: "build box", provider: "aws" }] as VmInfo[];
  const known = loggedVms(vms, [
    event({ vmId: "gone", vmName: "vm-gone", provider: "boat" }),
    event({ vmId: "gone", vmName: "vm-gone" }),
    event({ vmId: "kept", vmName: "vm-kept" }),
    event({ vmId: "unnamed" }),
  ]);
  expect(known.get("gone")).toEqual({ name: "vm-gone", provider: "boat" });
  expect(known.get("kept")?.name).toBe("build box");
  expect(known.has("unnamed")).toBe(false);
});
