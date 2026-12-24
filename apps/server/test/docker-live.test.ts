import { afterAll, describe, expect, test } from "bun:test";
import { networkInterfaces } from "node:os";
import { docker } from "../src/providers/docker.ts";
import { providers, sizeOf } from "../src/providers/index.ts";

/**
 * The Docker provider against a real Docker. CI's `docker` job sets VMBRIDGE_TEST_DOCKER, so there it fails rather than
 * being skipped. Elsewhere it runs where Docker already has the image VMs use, rather than download it.
 */
const client = () => docker().provider.native("").client;
const required = process.env.VMBRIDGE_TEST_DOCKER === "1";
const usable = required || (await (async () => client().call("GET", "/images/node:22-bookworm/json"))().then(() => true, () => false));

const driver = providers.docker.open({ values: {} });
// Its own label, so it never sees, or cleans up, a real VM Bridge's containers.
const labels = { vmbridge: `test-${crypto.randomUUID().slice(0, 8)}` };
const input = () => ({ key: crypto.randomUUID().replaceAll("-", "").slice(0, 12), size: sizeOf("docker", "2x4"), labels, ports: [3773] });
/** What the tests read of `docker inspect`. */
interface Inspected {
  Mounts: unknown[];
  HostConfig: { NetworkMode: string; Privileged: boolean; NanoCpus: number; Memory: number };
}
const inspect = async (id: string) => (await client().call("GET", `/containers/${id}/json`)) as unknown as Inspected;
const counter = "let n = 0; require('http').createServer((q, s) => s.end(String(++n))).listen(3773, '0.0.0.0')";
const minutes = 5 * 60_000;

describe.skipIf(!usable)("a VM in a real Docker", () => {
  const snapshots: string[] = [];
  afterAll(async () => {
    for (const { id } of await driver.list(labels)) await driver.destroy(id);
    for (const snapshot of snapshots) await driver.deleteCheckpoint(snapshot);
  });

  test("is made, used, put to sleep, woken, started after a restart, copied from a snapshot and deleted", async () => {
    await driver.verify();
    const box = await driver.create(input());

    const { Mounts, HostConfig } = await inspect(box.id);
    expect(Mounts).toEqual([]);
    expect(HostConfig).toMatchObject({ NetworkMode: "bridge", Privileged: false, NanoCpus: 2e9, Memory: 4 * 1024 ** 3 });
    expect((await box.run("ls /var/run/docker.sock")).ok).toBe(false);

    // The tools setup needs, a program on stdin, and a file only its owner can read.
    expect(await box.run("bash -s", { stdin: "command -v node npm git curl pkill setsid flock base64 >/dev/null && echo ready" })).toMatchObject({ ok: true, stdout: "ready\n" });
    await box.files.write("/workspace/.vmbridge/note", "kept", { mode: 0o600 });
    expect((await box.run("stat -c %a /workspace/.vmbridge/note")).stdout.trim()).toBe("600");

    await box.start(`node -e "${counter}"`, { name: "t3", ready: { http: { port: 3773 } } });
    const { url } = await box.preview(3773);
    expect(new URL(url).hostname).toBe("127.0.0.1");
    const before = Number(await (await fetch(url)).text());
    // Published for this computer alone, not for its network.
    const address = Object.values(networkInterfaces()).flat().find((entry) => entry?.family === "IPv4" && !entry.internal)?.address;
    if (address) await expect(fetch(url.replace("127.0.0.1", address), { signal: AbortSignal.timeout(3000) })).rejects.toThrow();

    // The program goes on where it was, with its memory.
    await driver.sleep(box);
    expect((await driver.states(labels)).get(box.id)).toBe("paused");
    const wake = { ...input(), sandboxId: box.id, checkpoint: null };
    const woken = await driver.wake(wake);
    expect(woken.id).toBe(box.id);
    expect(Number(await (await fetch(url)).text())).toBe(before + 1);

    // As after the computer restarted: its programs ended, its files stayed, and they can be started again.
    await client().call("POST", `/containers/${box.id}/stop?t=0`);
    const restarted = await driver.wake(wake);
    expect(await restarted.files.read("/workspace/.vmbridge/note")).toBe("kept");
    await restarted.start(`node -e "${counter}"`, { name: "t3", ready: { http: { port: 3773 } } });

    const snapshot = await driver.snapshot!(restarted);
    snapshots.push(snapshot);
    const copy = await driver.create(input(), snapshot);
    expect(await copy.files.read("/workspace/.vmbridge/note")).toBe("kept");
    expect((await inspect(copy.id)).HostConfig).toMatchObject({ NanoCpus: 2e9, Memory: 4 * 1024 ** 3 });
    await expect(driver.deleteCheckpoint(snapshot)).rejects.toThrow("Docker refused");

    for (const id of [box.id, copy.id]) await driver.destroy(id);
    await driver.deleteCheckpoint(snapshot);
    await expect(client().call("GET", `/images/${snapshot}/json`)).rejects.toMatchObject({ code: "not_found" });
    expect(await driver.list(labels)).toEqual([]);
    await expect(driver.connect(box.id)).rejects.toMatchObject({ code: "not_found" });
  }, minutes);

  test("a container VM Bridge did not label is left alone", async () => {
    const { Id } = (await client().call("POST", "/containers/create", { Image: "node:22-bookworm", Cmd: ["true"], Labels: { "sandbox-sdk": "1" } })) as { Id: string };
    try {
      await driver.destroy(Id);
      await inspect(Id);
    } finally {
      await client().call("DELETE", `/containers/${Id}?force=1`);
    }
  }, minutes);
});
