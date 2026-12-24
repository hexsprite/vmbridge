import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { providers } from "../src/providers/index.ts";
import { machineAddresses, sshMachineDriver } from "../src/providers/ssh-machine.ts";
import { listenHost, root as vmFolder } from "../src/vm/runtime.ts";
import type { VmShape } from "@vmbridge/contracts";

/**
 * Against a real sshd, run by this user on a free port. The commands run on this computer, which can itself be a VM
 * Bridge VM, so every folder, file and port is the test's own: never /workspace, /tmp/.sandbox-sdk or T3's port.
 */
const sshd = Bun.which("sshd", { PATH: `${process.env.PATH}:/usr/sbin:/usr/local/sbin` });
const usable = Boolean(process.platform === "linux" && sshd && Bun.which("ssh") && Bun.which("ssh-keygen") && Bun.which("python3"));

function freePort() {
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() });
  const { port } = server;
  void server.stop(true);
  return port!;
}
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    // Ended, but not yet collected by its parent.
    return !/^\d+ \(.*\) Z /.test(readFileSync(`/proc/${pid}/stat`, "utf8"));
  } catch {
    return false;
  }
};
const until = async (check: () => boolean) => {
  for (let i = 0; i < 100 && !check(); i++) await Bun.sleep(50);
  expect(check()).toBe(true);
};

const labels = { vmbridge: "bridge-1" };
const size: VmShape = providers.ssh.sizes[0]!;

describe.skipIf(!usable)("a VM on a machine reached over SSH", () => {
  const root = mkdtempSync(join(tmpdir(), "vmb-ssh-"));
  const port = freePort();
  const address = `${userInfo().username}@127.0.0.1:${port}`;
  const authorized = join(root, "authorized_keys");
  let server: Bun.Subprocess | undefined;
  let workspace: string;
  let folder: string;
  let count = 0;
  const started: Bun.Subprocess[] = [];

  const newHostKey = () => {
    for (const file of ["host", "host.pub"]) rmSync(join(root, file), { force: true });
    Bun.spawnSync(["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-f", join(root, "host")]);
  };
  async function startServer() {
    if (process.getuid?.() === 0) mkdirSync("/run/sshd", { recursive: true });
    server = Bun.spawn([sshd!, "-D", "-e", "-f", join(root, "sshd_config")], { stdout: "ignore", stderr: "ignore" });
    for (let i = 0; i < 100; i++) {
      const up = await Bun.connect({ hostname: "127.0.0.1", port, socket: { data() {}, open: (socket) => void socket.end() } }).then(() => true, () => false);
      if (up) return;
      await Bun.sleep(50);
    }
    throw new Error("sshd did not start");
  }
  /** Ends the server and the connections VM Bridge keeps open to it, which would outlive it. */
  async function stopServer() {
    server?.kill();
    await server?.exited;
    Bun.spawnSync(["pkill", "-f", `${root}/keys/`]);
    rmSync(join(root, "keys", "c"), { recursive: true, force: true });
  }

  const open = (options: Partial<Parameters<typeof sshMachineDriver>[0]> = {}) =>
    sshMachineDriver({ machines: [address], workspace, relayFile: join(workspace, "relay"), dir: join(root, "keys"), knownHosts: join(root, "known_hosts"), ports: [freePort()], ...options });
  const input = (key = "abcdef012345", ports = [freePort()]) => ({ key, size, labels, ports });
  const asleep = (sandboxId: string) => ({ ...input(), sandboxId, checkpoint: null });
  /** A program of someone else's on the machine, in its own process group as a service has. */
  function bystander(name = "bystander") {
    const child = Bun.spawn(["setsid", "bash", "-c", `exec -a ${name} sleep 300`], { stdout: "ignore", stderr: "ignore" });
    started.push(child);
    return child.pid;
  }

  beforeAll(async () => {
    newHostKey();
    writeFileSync(authorized, "", { mode: 0o600 });
    writeFileSync(
      join(root, "sshd_config"),
      [`Port ${port}`, "ListenAddress 127.0.0.1", `HostKey ${join(root, "host")}`, `AuthorizedKeysFile ${authorized}`, "PidFile none", "UsePAM no", "StrictModes no", "PasswordAuthentication no", "KbdInteractiveAuthentication no", "PermitRootLogin prohibit-password"].join("\n"),
    );
    await startServer();
    // Signs in once, so the tests start with a machine that lets VM Bridge in. The first test takes the key away again.
    workspace = join(root, "setup");
    await open().verify().catch(() => {});
    appendFileSync(authorized, readFileSync(join(root, "keys", "id_ed25519.pub")));
  });
  beforeEach(() => {
    workspace = join(root, `w${++count}`);
    folder = join(workspace, ".vmbridge");
    mkdirSync(workspace);
  });
  afterAll(async () => {
    for (const child of started) child.kill();
    await stopServer();
    // Whatever a failed test left running, which has this run's folder in its command.
    Bun.spawnSync(["pkill", "-KILL", "-f", `${root}/`]);
    rmSync(root, { recursive: true, force: true });
  });

  test("says how to let VM Bridge in, and what else a machine needs", async () => {
    const key = readFileSync(authorized, "utf8");
    writeFileSync(authorized, "");
    await stopServer();
    await startServer();
    const problem = await open().verify().then(() => "", (error: Error) => error.message);
    expect(problem).toContain(`ssh-copy-id -i ${join(root, "keys", "id_ed25519")}.pub -p ${port} ${userInfo().username}@127.0.0.1`);
    expect(problem).toContain(key.trim());
    // The log cuts errors at 300 characters, so what it keeps names no key it would cut.
    const logged = await open().connect(`${address}#abcdef012345`).then(() => "", (error: Error) => error.message);
    expect(logged).toContain("ssh-copy-id");
    expect(logged).not.toContain("ssh-ed25519");
    writeFileSync(authorized, key);
    await open().verify();
    expect(existsSync(folder)).toBe(false);

    const taken = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() });
    await expect(open({ ports: [taken.port!] }).verify()).rejects.toThrow(`already uses port ${taken.port}`);
    await expect(open().create(input("abcdef012345", [taken.port!]))).rejects.toThrow(`already uses port ${taken.port}`);
    await taken.stop(true);
    if (process.getuid?.() !== 0) {
      chmodSync(workspace, 0o500);
      await expect(open().verify()).rejects.toThrow(`cannot write to ${workspace} there. Run this there once: sudo mkdir -p`);
      chmodSync(workspace, 0o700);
    }
  });

  test("claims the machine for one VM, so another VM Bridge cannot take it too", async () => {
    const box = await open().create(input());
    expect(box.id).toBe(`${address}#abcdef012345`);
    expect(JSON.parse(readFileSync(join(folder, "claim.json"), "utf8"))).toMatchObject({ key: "abcdef012345", vmbridge: "bridge-1" });
    expect(statSync(folder).mode & 0o777).toBe(0o700);

    const other = open();
    await expect(other.create({ ...input("fedcba543210"), labels: { vmbridge: "bridge-2" } })).rejects.toMatchObject({ code: "quota" });
    expect(await other.list({ vmbridge: "bridge-2" })).toEqual([]);
    expect((await other.list(labels)).map(({ id, key, state }) => ({ id, key, state }))).toEqual([{ id: box.id, key: "abcdef012345", state: "running" }]);
    // A create tried again keeps the machine it had, and the list in use still checks out.
    expect((await open().create(input())).id).toBe(box.id);
    await open().verify();
    expect((await open().machine?.(box.id))?.machine).toMatch(/^\d+ vCPU, \d+ GB$/);
  });

  test("two VMs asking at once get one machine between them", async () => {
    const claims = await Promise.allSettled(["aaaaaaaaaaaa", "bbbbbbbbbbbb"].map((key) => open().create(input(key))));
    expect(claims.map(({ status }) => status).sort()).toEqual(["fulfilled", "rejected"]);
    const [claim] = await open().list(labels);
    expect(claims.flatMap((result) => (result.status === "fulfilled" ? [result.value.id] : []))).toEqual([claim!.id]);
  });

  test("sleep stops T3, OpenCode and the relay and nothing else, and the machine stays on", async () => {
    const vm = open();
    const box = await vm.create(input());
    const t3Port = freePort();
    await box.start(`exec python3 -m http.server --bind 127.0.0.1 ${t3Port}`, { name: "t3", cwd: workspace, ready: { http: { port: t3Port } } });
    const { url } = await box.preview(t3Port);
    expect((await fetch(url)).status).toBe(200);
    expect(await box.run("cat", { stdin: "over ssh" })).toMatchObject({ ok: true, stdout: "over ssh" });
    const t3 = Number(readFileSync(join(folder, "procs/t3/pid"), "utf8"));
    const openCode = bystander(join(folder, "opencode/cli/bin/opencode"));
    const relay = bystander(`node ${join(folder, "opencode/password")}`.replace(" ", "-"));
    mkdirSync(join(folder, "opencode"));
    writeFileSync(join(folder, "opencode/server.pid"), String(openCode));
    writeFileSync(join(workspace, "relay"), `${relay}\t4797`);
    const theirs = bystander();
    expect([t3, openCode, relay, theirs].map(alive)).toEqual([true, true, true, true]);

    await vm.sleep(box);
    await until(() => !alive(relay));
    expect([t3, openCode, theirs].map(alive)).toEqual([false, false, true]);
    expect([...(await vm.states(labels))]).toEqual([[box.id, "paused"]]);

    const woken = await vm.wake(asleep(box.id));
    expect(woken.id).toBe(box.id);
    expect([...(await vm.states(labels))]).toEqual([[box.id, "running"]]);
    // T3 starts again under the same name.
    await woken.start(`exec python3 -m http.server --bind 127.0.0.1 ${t3Port}`, { name: "t3", cwd: workspace, ready: { http: { port: t3Port } } });
    const again = Number(readFileSync(join(folder, "procs/t3/pid"), "utf8"));
    expect(alive(again)).toBe(true);
    await vm.destroy(box.id);
    expect(alive(again)).toBe(false);
    expect(alive(theirs)).toBe(true);
  }, 30_000);

  test("a process number that now belongs to another program is not stopped, after a restart or without one", async () => {
    const vm = open();
    const box = await vm.create(input());
    const theirs = bystander();
    mkdirSync(join(folder, "opencode"));
    writeFileSync(join(folder, "opencode/server.pid"), String(theirs));
    await vm.sleep(box);
    expect(alive(theirs)).toBe(true);

    // After a restart nothing on record counts, whatever the program's name.
    const lookalike = bystander(join(folder, "looks-like-ours"));
    mkdirSync(join(folder, "procs/t3"), { recursive: true });
    writeFileSync(join(folder, "procs/t3/pid"), String(lookalike));
    writeFileSync(join(folder, "boot"), "before the restart");
    await vm.wake(asleep(box.id));
    await vm.sleep(box);
    expect(alive(lookalike)).toBe(true);
  });

  test("delete removes VM Bridge's folder and leaves everything else on the machine", async () => {
    mkdirSync(join(workspace, "app/.git"), { recursive: true });
    writeFileSync(join(workspace, "app/notes.txt"), "mine");
    writeFileSync(join(workspace, "outside"), "mine");
    const vm = open();
    const box = await vm.create(input());
    await box.files.write(join(folder, "env"), "export TOKEN=secret", { mode: 0o600 });
    // A link out of the folder is removed, not followed.
    await box.run(`ln -s ${workspace}/app ${folder}/link`);

    // An earlier VM's ID does nothing to the VM that has the machine now.
    await vm.destroy(`${address}#000000000000`);
    await expect(vm.connect(`${address}#000000000000`)).rejects.toMatchObject({ code: "not_found" });
    expect(existsSync(join(folder, "env"))).toBe(true);

    await vm.destroy(box.id);
    expect(existsSync(folder)).toBe(false);
    expect(readFileSync(join(workspace, "app/notes.txt"), "utf8")).toBe("mine");
    expect(readFileSync(join(workspace, "outside"), "utf8")).toBe("mine");
    await vm.destroy(box.id);
    // Free for the next VM.
    expect((await vm.create(input("fedcba543210"))).id).toBe(`${address}#fedcba543210`);
  });

  test.skipIf(process.getuid?.() === 0)("a delete that cannot finish keeps the claim, says what to do, and can be done again", async () => {
    const vm = open();
    const box = await vm.create(input());
    // As after an agent used sudo: the files are in a folder this user may not change.
    mkdirSync(join(folder, "t3/root-owned"), { recursive: true });
    writeFileSync(join(folder, "t3/root-owned/file"), "");
    chmodSync(join(folder, "t3/root-owned"), 0o500);
    await expect(vm.destroy(box.id)).rejects.toThrow(`Run this there, then delete the VM again: sudo rm -rf ${folder}`);
    expect((await vm.list(labels)).map(({ id }) => id)).toEqual([box.id]);
    chmodSync(join(folder, "t3/root-owned"), 0o700);
    await Promise.all([vm.destroy(box.id), vm.destroy(box.id)]);
    expect(existsSync(folder)).toBe(false);
  });

  test("a folder VM Bridge did not claim is never used or removed", async () => {
    mkdirSync(folder);
    writeFileSync(join(folder, "t3-data"), "another VM Bridge's");
    await expect(open().verify()).rejects.toThrow("that is not from this VM Bridge");
    await expect(open().create(input())).rejects.toThrow("that is not from this VM Bridge");
    await open().destroy(`${address}#abcdef012345`);
    expect(readFileSync(join(folder, "t3-data"), "utf8")).toBe("another VM Bridge's");
    // A VM whose claim is not there is not gone: its disk may not be mounted.
    await expect(open().connect(`${address}#abcdef012345`)).rejects.toMatchObject({ code: "unavailable" });
  });

  test("a machine that is off is out of reach, not gone, and can be let go of once it is off the list", async () => {
    const box = await open().create(input());
    await stopServer();
    try {
      await expect(open().connect(box.id)).rejects.toMatchObject({ code: "unavailable" });
      await expect(open().destroy(box.id)).rejects.toThrow("take the machine off the list in Accounts first");
      await open({ machines: [] }).destroy(box.id);
    } finally {
      await startServer();
    }
    expect(existsSync(join(folder, "claim.json"))).toBe(true);
  });

  test("refuses a machine whose host key changed, or is not the one this computer's own ssh knows", async () => {
    const vm = open();
    const box = await vm.create(input());
    await stopServer();
    newHostKey();
    await startServer();
    await expect(open().connect(box.id)).rejects.toThrow(`delete ${join(root, "keys", "hosts", address)} on the computer VM Bridge runs on`);

    // Never seen by VM Bridge, but by the user's own ssh, with the key it has now and then with another.
    const known = join(root, "keys", "hosts", address);
    const { type, value } = /^(?<type>\S+) (?<value>\S+)/.exec(readFileSync(join(root, "host.pub"), "utf8"))!.groups!;
    rmSync(known);
    writeFileSync(join(root, "known_hosts"), `[127.0.0.1]:${port} ${type} ${value}\n`);
    await open().connect(box.id);
    await stopServer();
    newHostKey();
    await startServer();
    rmSync(known);
    await expect(open().connect(box.id)).rejects.toMatchObject({ code: "auth" });
  });
});

test("T3, OpenCode and the relay listen on loopback on a machine with a claim, and for the provider elsewhere", () => {
  const vm = mkdtempSync(join(tmpdir(), "vmb-listen-"));
  const address = () => Bun.spawnSync(["sh", "-c", `echo ${listenHost.replaceAll(vmFolder, vm)}`]).stdout.toString().trim();
  expect(address()).toBe("0.0.0.0");
  writeFileSync(join(vm, "claim.json"), "{}");
  expect(address()).toBe("127.0.0.1");
  rmSync(vm, { recursive: true });
});

test("reads the list of machines, and names an entry it cannot read", async () => {
  expect(machineAddresses("ubuntu@203.0.113.5, dev@build-box:2222\n ubuntu@203.0.113.5:22 root@[2001:db8::1]:22")).toEqual(["ubuntu@203.0.113.5:22", "dev@build-box:2222", "root@[2001:db8::1]:22"]);
  // Nothing in the list can reach ssh as an option.
  expect(machineAddresses("build-box, -oProxyCommand=x@host, a@-oProxyCommand=x, a@b:99999, a@b;reboot")).toEqual([]);
  expect(providers.ssh.machineCount?.({ machines: "a@one, b@two, nonsense" })).toBe(2);
  // Saved with a mistake in it, the list still works for the VMs that exist.
  await expect(providers.ssh.open({ values: { machines: "a@one, build-box" } }).verify()).rejects.toThrow('Write each machine as user@host or user@host:port, not "build-box".');
});
