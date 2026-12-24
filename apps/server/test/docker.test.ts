import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync } from "node:fs";
import { join } from "node:path";
import { sizeOf } from "../src/providers/index.ts";
import { fakeDocker, restoreProviders } from "./provider-fakes.ts";

// What every driver does (labels, sleep and wake, lookups, deletes, base snapshots) is in drivers.test.ts.

const labels = { vmbridge: "b1" };
const input = (key = "abcdef012345") => ({ key, size: sizeOf("docker", "4x8"), labels, ports: [3773, 4096, 4797] });

let docker: ReturnType<typeof fakeDocker>;
beforeEach(() => void (docker = fakeDocker()));
afterEach(restoreProviders);
/** What was asked of Docker besides looking. */
const changes = () => docker.account.sent(/^(POST|DELETE) /).map(({ method, url }) => `${method} ${url.pathname}`);

describe("a Docker VM", () => {
  test("is cut off from the computer: no mounts, no host network, ports on 127.0.0.1 only, and its size as the limit", async () => {
    const box = await docker.open().create(input());
    const host = docker.account.vms.get(box.id)!.request.HostConfig as Record<string, unknown> & { PortBindings: Record<string, { HostIp: string }[]> };
    expect(host).toMatchObject({ NetworkMode: "bridge", NanoCpus: 4e9, Memory: 8 * 1024 ** 3, MemorySwap: 8 * 1024 ** 3, PidsLimit: 4096 });
    for (const risky of ["Mounts", "Binds", "Privileged", "CapAdd", "SecurityOpt", "Devices", "PidMode"]) expect(host[risky]).toBeUndefined();
    expect(Object.keys(host.PortBindings)).toEqual(["3773/tcp", "4096/tcp", "4797/tcp"]);
    expect(Object.values(host.PortBindings).flat().every(({ HostIp }) => HostIp === "127.0.0.1")).toBe(true);
    expect(await box.preview(3773)).toMatchObject({ url: "http://127.0.0.1:40000/" });
  });

  test("runs commands with stdin, and says how they ended", async () => {
    docker.engine.run = (command, stdin) => (command.join(" ").includes("bash -s") ? { stdout: `ran ${stdin}`, exitCode: 3 } : {});
    const box = await docker.open().create(input());
    expect(await box.run("bash -s", { stdin: "echo hi" })).toMatchObject({ ok: false, exitCode: 3, stdout: "ran echo hi" });
  });

  test("wakes with everything still running, or starts again after the computer restarted, without the records of what ended", async () => {
    const driver = docker.open();
    const box = await driver.create(input());
    const wake = () => driver.wake({ ...input(), sandboxId: box.id, checkpoint: null });
    await driver.sleep(box);
    docker.engine.commands = [];
    await wake();
    expect(docker.engine.commands).toEqual([]);

    docker.engine.ended.add(box.id);
    await wake();
    expect(await driver.states(labels)).toEqual(new Map([[box.id, "running"]]));
    expect(docker.engine.commands).toEqual([["rm", "-rf", "/tmp/.sandbox-sdk", "/tmp/vmbridge-dev-relay"]]);
  });

  test("made from a snapshot has its own size as the limit, and keeps the snapshot from being deleted", async () => {
    const driver = docker.open();
    const base = await driver.create(input("base-abcdef012345"));
    const snapshot = await driver.snapshot!(base);
    await driver.destroy(base.id);
    const box = await driver.create(input(), snapshot);
    expect(docker.account.vms.get(box.id)!.request).toMatchObject({ Image: snapshot, HostConfig: { NanoCpus: 4e9, Memory: 8 * 1024 ** 3 } });
    // The fleet keeps the snapshot on record and tries again.
    await expect(driver.deleteCheckpoint(snapshot)).rejects.toThrow("Docker refused: conflict");
  });
});

test("containers and images VM Bridge did not make are left alone, even ones with its labels or from the same SDK", async () => {
  const driver = docker.open();
  const theirs = [{ "sandbox-sdk": "1" }, { "sandbox-sdk": "1", ...labels }, {}].map((Labels) => docker.account.add({ Labels }).id);
  docker.engine.images.set("sha256:theirs", {});
  for (const id of theirs) {
    await expect(driver.connect(id)).rejects.toMatchObject({ code: "not_found" });
    await expect(driver.wake({ ...input(), sandboxId: id, checkpoint: null })).rejects.toMatchObject({ code: "not_found" });
    await driver.destroy(id);
  }
  await expect(driver.deleteCheckpoint("sha256:theirs")).rejects.toThrow("did not make this image");
  expect(await driver.list(labels)).toEqual([]);
  expect(changes()).toEqual([]);
});

describe("Docker that cannot be used", () => {
  const problem = () =>
    docker
      .open()
      .verify()
      .then(
        () => null,
        (error: Error) => error.message,
      );

  test("says it is not running, and works once it is, without restarting VM Bridge", async () => {
    const opened = docker.open();
    await docker.engine.stop();
    await expect(opened.verify()).rejects.toThrow("Docker is not running. Start it, then try again.");
    docker.engine.start();
    await opened.verify();
  });

  test("is found where rootless Docker puts its socket, and says when it is not installed", async () => {
    // A computer with Docker answers on its own socket first.
    if (existsSync("/var/run/docker.sock") || Bun.which("docker", { PATH: "/usr/bin:/usr/local/bin:/opt/homebrew/bin" })) return;
    const { dir } = docker.engine;
    const saved = { PATH: process.env.PATH, HOME: process.env.HOME, XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR };
    delete process.env.DOCKER_HOST;
    Object.assign(process.env, { PATH: dir, HOME: dir, XDG_RUNTIME_DIR: dir });
    try {
      expect(await problem()).toBeNull();
      process.env.XDG_RUNTIME_DIR = join(dir, "none");
      expect(await problem()).toBe("Docker is not installed on the computer VM Bridge runs on. Install and start it, then try again.");
    } finally {
      Object.assign(process.env, saved);
      if (saved.XDG_RUNTIME_DIR === undefined) delete process.env.XDG_RUNTIME_DIR;
    }
  });

  test.skipIf(process.getuid?.() === 0)("says when VM Bridge is not allowed to use it", async () => {
    chmodSync(docker.engine.socketPath, 0o000);
    expect(await problem()).toContain("Add the user it runs as to the docker group");
  });

  test("says when it is too old, on another computer, or refuses for a reason of its own", async () => {
    docker.engine.broken = { status: 400, message: "client version 1.44 is too new. Maximum supported API version is 1.43" };
    expect(await problem()).toBe("This Docker is too old. Update it to version 25 or later.");
    docker.engine.broken = { status: 400, message: 'range of CPUs is from 0.01 to 2.00, as there are only 2 CPUs "available"' };
    await expect(docker.open().create(input())).rejects.toThrow('Docker refused: range of CPUs is from 0.01 to 2.00, as there are only 2 CPUs "available"');
    process.env.DOCKER_HOST = "tcp://192.0.2.1:2375";
    expect(await problem()).toBe("VM Bridge uses Docker only on the computer it runs on, and DOCKER_HOST names another: tcp://192.0.2.1:2375");
  });
});
