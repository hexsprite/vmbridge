import { afterEach, expect, test } from "bun:test";
import { memory } from "@opencoredev/sandbox-sdk/memory";
import type { Provider } from "@opencoredev/sandbox-sdk/provider";
import { allowedHosts, hostPattern, providerIds } from "@vmbridge/contracts";
import { providers } from "../src/providers/index.ts";
import { sdkDriver } from "../src/providers/sdk.ts";

const realFetch = globalThis.fetch;
afterEach(() => void (globalThis.fetch = realFetch));

const shape = { id: "2x4", label: "", vcpus: 2, memoryGb: 4 };
const input = { key: "vm", size: shape, labels: {}, ports: [], hosts: ["github.com"] };

test("the hosts reach the SDK's create, which refuses them where the provider cannot limit a VM", async () => {
  const provider = memory();
  const seen: unknown[] = [];
  const watched = (over: Partial<Provider>) => {
    const create: Provider["create"] = async (created) => (seen.push(created.network), provider.create({ ...created, network: undefined }));
    return Object.assign(Object.create(provider) as Provider, { create }, over);
  };
  await sdkDriver({ id: "e2b", provider: watched({}), sleep: "pause" }).create(input).catch(() => {});
  expect(seen).toEqual([{ allow: ["github.com"] }]);
  const without = sdkDriver({ id: "e2b", provider: watched({ capabilities: new Set() }), sleep: "pause" });
  await expect(without.create(input)).rejects.toThrow("cannot enforce network policy");
  expect(seen).toHaveLength(1);
});

test("only providers whose driver can say what a VM reaches offer the limit", () => {
  const values = { apiKey: "key", token: "t", environmentId: "e", accessKeyId: "a", secretAccessKey: "s", region: "us-east-1" };
  const offered = providerIds.filter((id) => providers[id].features.limitsInternet);
  expect(offered.toSorted()).toEqual(["boxd", "e2b", "superserve"]);
  for (const id of offered) expect(providers[id].open({ values }).reachableHosts).toBeFunction();
});

test("E2B's and Superserve's answers count as a limit only when everything else is blocked", async () => {
  const answer = async (id: "e2b" | "superserve", network: unknown) => {
    globalThis.fetch = (async () => Response.json({ id: "sb", sandboxID: "sb", network })) as unknown as typeof fetch;
    return providers[id].open({ values: { apiKey: id === "e2b" ? `e2b_${"0".repeat(40)}` : "ss_live_x" } }).reachableHosts!("sb");
  };
  expect(await answer("e2b", { allowOut: ["github.com"], denyOut: ["0.0.0.0/0"] })).toEqual(["github.com"]);
  expect(await answer("e2b", { allowOut: ["github.com"] })).toBeNull();
  expect(await answer("e2b", undefined)).toBeNull();
  expect(await answer("superserve", { allow_out: ["github.com"], deny_out: ["0.0.0.0/0"] })).toEqual(["github.com"]);
  expect(await answer("superserve", { allow_out: ["github.com"], deny_out: [] })).toBeNull();
  expect(await answer("superserve", undefined)).toBeNull();
});

test("the usual hosts are all ones a provider accepts", () => {
  expect(allowedHosts.filter((host) => !hostPattern.test(host))).toEqual([]);
});
