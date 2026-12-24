import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { AccessReport, DeviceVm, Overview } from "@vmbridge/contracts";
import { localBridge } from "./local-bridge.ts";

let bridge: Awaited<ReturnType<typeof localBridge>>;
beforeAll(async () => {
  bridge = await localBridge();
}, 60_000);
afterAll(() => bridge.stop(), 60_000);

test("a CI job with an empty disk runs the VM commands with a token from `vb token`, and nothing else, until it is removed", async () => {
  const made = await bridge.vb(["token", "ci"]);
  expect(made).toMatchObject({ code: 0, err: expect.stringContaining("VMBRIDGE_URL") });
  // Only the token on stdout, to pipe on.
  expect(made.out).toMatch(/^[\w-]{43}\n$/);
  const token = made.out.trim();
  const home = join(bridge.dir, "runner");
  const env = { VMBRIDGE_HOME: home, VMBRIDGE_URL: `${bridge.origin()}/`, VMBRIDGE_TOKEN: token };
  const ci = (...args: string[]) => bridge.vb(args, undefined, env);

  const vm = JSON.parse((await ci("new", "--json")).out) as DeviceVm;
  expect(JSON.parse((await ci("ls", "--json")).out)).toEqual([expect.objectContaining({ id: vm.id })]);
  expect(await ci("exec", "--vm", vm.id, "--", "echo", "from ci")).toMatchObject({ out: "from ci\n", code: 0 });
  expect((await ci("rm", vm.id, "--yes")).code).toBe(0);
  expect(existsSync(join(home, "cli.json"))).toBe(false);

  expect(await ci("token", "another")).toEqual({ out: "", err: "This device was not paired for this.\n", code: 1 });
  for (const path of ["/api/orchestration/shell", "/api/projects", "/ws?orchestrationProtocol=2"]) {
    expect((await fetch(bridge.origin() + path, { headers: { authorization: `Bearer ${token}` } })).status).toBe(403);
  }

  const dashboard = async <T>(path: string) => (await (await fetch(`${bridge.origin()}/admin/api${path}`, { headers: { cookie: await cookie() } })).json()) as T;
  const cookie = async () => (await fetch(`${bridge.origin()}/admin/api/login`, { method: "POST", headers: { origin: bridge.origin(), "content-type": "application/json" }, body: JSON.stringify({ key: "correct horse battery" }) })).headers.get("set-cookie")!.split(";")[0]!;
  const listed = (await dashboard<Overview>("/overview")).clients.find((client) => client.name === "ci")!;
  expect(listed.access).toEqual({ level: "vms", projects: null });
  const { events } = await dashboard<AccessReport>("/access");
  expect(events.find((event) => event.action === "token-created")).toMatchObject({ subject: "ci", device: "Terminal", address: "127.0.0.1" });
  expect(JSON.stringify(events)).not.toContain(token);

  expect((await bridge.dashboard(`/clients/${listed.id}`, {}, "DELETE")).status).toBe(200);
  const refused = await ci("ls");
  expect(refused).toMatchObject({ out: "", code: 1 });
  expect(refused.err).toContain("VM Bridge did not accept VMBRIDGE_TOKEN");
}, 60_000);

test("half a sign-in in the environment, or an address that is none, says what to set", async () => {
  const err = async (env: Record<string, string>) => (await bridge.vb(["ls"], undefined, env)).err;
  expect(await err({ VMBRIDGE_TOKEN: "x" })).toBe("VMBRIDGE_TOKEN is set without VMBRIDGE_URL. Set both, or neither.\n");
  expect(await err({ VMBRIDGE_URL: "https://bridge.example.com" })).toBe("VMBRIDGE_URL is set without VMBRIDGE_TOKEN. Set both, or neither.\n");
  expect(await err({ VMBRIDGE_URL: "bridge.example.com", VMBRIDGE_TOKEN: "x" })).toContain("VMBRIDGE_URL must be VM Bridge's address");
}, 30_000);
