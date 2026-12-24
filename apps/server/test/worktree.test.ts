import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { networkInterfaces, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { devRelayHeaders, devRelayScript, findWorktreeProgram, fixWorktreeLinks, listWorktreesProgram, readWorktreeState, removeWorktreeProgram, worktreePath, worktreeStateProgram } from "../src/vm/opencode.ts";
import { cloneProgram, fetchRefProgram, fetchRestProgram, partialClone, quote } from "../src/vm/runtime.ts";
import { openDatabase } from "../src/bun/sqlite.ts";
import type { OpenCodeWorktrees } from "@vmbridge/contracts";
import type { Clones } from "../src/gateway/clones.ts";
import type { Hub } from "../src/gateway/hub.ts";
import { openCodeLauncher, syncWaitMs, syncWorktrees } from "../src/gateway/opencode-launch.ts";
import { Traffic } from "../src/traffic.ts";
import { Store } from "../src/store.ts";
import { testEncryption } from "./key.ts";

/** Runs a shell program as runProgram does on a VM, here against real git repositories. */
function sh(program: string, cwd?: string) {
  const result = Bun.spawnSync(["bash", "-c", `set -euo pipefail\n${program}`], { cwd, stderr: "pipe" });
  if (!result.success) throw new Error(result.stderr.toString());
  return result.stdout.toString();
}

let dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  dirs = [];
});

/** A clone of a bare origin, as /workspace/<repo> on a VM, with a worktree on `opencode/<name>` from origin/main. */
function setUp(name: string) {
  const dir = mkdtempSync(join(tmpdir(), "vmb-worktree-"));
  dirs.push(dir);
  const git = "git -c user.name=t -c user.email=t@t -c init.defaultBranch=main";
  sh(`${git} init --quiet --bare origin.git
${git} clone --quiet origin.git app 2>/dev/null
cd app && ${git} commit --quiet --allow-empty -m first && git push --quiet origin main`, dir);
  const checkout = join(dir, "app");
  const path = worktreePath(checkout, name);
  sh(`git worktree add --quiet -b opencode/${name} ${path} origin/main`, checkout);
  const commit = (message: string) => sh(`${git} commit --quiet --allow-empty -m ${message}`, path);
  return { checkout, path, commit, remove: () => sh(removeWorktreeProgram(checkout, name)) };
}

const branches = (checkout: string) => sh("git branch --format='%(refname:short)'", checkout).trim().split("\n");

describe("removing a vmbridge opencode worktree", () => {
  test("goes with its branch when it holds nothing", () => {
    const { checkout, remove } = setUp("ab12cd34");
    expect(remove()).toBe("removed");
    expect(sh("git worktree list --porcelain", checkout)).not.toContain(".worktrees");
    expect(branches(checkout)).toEqual(["main"]);
  });

  test("stays while it has uncommitted or untracked files", () => {
    const { checkout, path, remove } = setUp("ab12cd34");
    writeFileSync(join(path, "notes.md"), "draft");
    expect(remove()).toBe("kept opencode/ab12cd34");
    expect(branches(checkout)).toContain("opencode/ab12cd34");
  });

  test("stays while it has commits that are not pushed, naming the branch an agent moved it to, and goes once they are", () => {
    const { path, commit, remove } = setUp("ab12cd34");
    sh("git switch --quiet -c fix/login", path);
    commit("work");
    expect(remove()).toBe("kept fix/login");
    sh("git push --quiet origin fix/login", path);
    expect(remove()).toBe("removed");
  });

  test("stays while its own branch has commits that are not pushed, after an agent switched away from it", () => {
    const { checkout, path, commit, remove } = setUp("ab12cd34");
    commit("work");
    sh("git switch --quiet -c fix/other origin/main", path);
    expect(remove()).toBe("kept fix/other");
    expect(branches(checkout)).toContain("opencode/ab12cd34");
  });

  test("tidies a worktree whose folder is already gone", () => {
    const { checkout, path, remove } = setUp("ab12cd34");
    rmSync(path, { recursive: true });
    expect(remove()).toBe("removed");
    expect(branches(checkout)).toEqual(["main"]);
  });

  test("keeps the branch of a worktree whose folder is gone while it has commits that are not pushed", () => {
    const { checkout, path, commit, remove } = setUp("ab12cd34");
    commit("work");
    rmSync(path, { recursive: true });
    expect(remove()).toBe("removed");
    expect(branches(checkout)).toContain("opencode/ab12cd34");
  });
});

/** As on a Boat VM that resumed while git made the worktree: its `.git` file names a folder that is gone later. */
const breakLink = (path: string, name: string) => writeFileSync(join(path, ".git"), `gitdir: /var/lib/ascii-lazy/retired/workspace/app/.git/worktrees/${name}\n`);

describe("finding vmbridge opencode worktrees", () => {
  test("points a new worktree's link at the checkout by the path it was given", () => {
    const { checkout, path } = setUp("ab12cd34");
    sh(fixWorktreeLinks(quote(checkout), quote(path)));
    expect(readFileSync(join(path, ".git"), "utf8")).toBe(`gitdir: ${checkout}/.git/worktrees/ab12cd34\n`);
  });

  test("opens, lists and removes a worktree whose link names a folder that is gone", () => {
    const { checkout, path } = setUp("ab12cd34");
    breakLink(path, "ab12cd34");
    expect(sh(findWorktreeProgram(checkout, "ab12cd34")).trim()).toBe("opencode/ab12cd34");
    breakLink(path, "ab12cd34");
    expect(sh(listWorktreesProgram(checkout))).toMatch(/^ab12cd34\topencode\/ab12cd34\t\d+\n$/);
    breakLink(path, "ab12cd34");
    expect(sh(removeWorktreeProgram(checkout, "ab12cd34"))).toBe("removed");
  });

  test("lists every worktree git can open, and finds nothing for one that is gone", () => {
    const { checkout } = setUp("ab12cd34");
    sh(`git worktree add --quiet -b opencode/ef56ab78 ${worktreePath(checkout, "ef56ab78")} origin/main`, checkout);
    mkdirSync(worktreePath(checkout, "notgit00"));
    const names = sh(listWorktreesProgram(checkout)).trim().split("\n").map((line) => line.split("\t")[0]);
    expect(names.sort()).toEqual(["ab12cd34", "ef56ab78"]);
    expect(sh(findWorktreeProgram(checkout, "99999999"))).toBe("");
  });
});

describe("cloning a repository onto a VM", () => {
  test("clones once through a folder of its own, leaving a neighbour named like that folder alone", () => {
    const dir = mkdtempSync(join(tmpdir(), "vmb-clone-"));
    try {
      sh(`git init -q ${dir}/origin && git -C ${dir}/origin -c user.email=t@t -c user.name=t commit -q --allow-empty -m init`);
      const url = `file://${dir}/origin`;
      mkdirSync(join(dir, "temp"));
      // Another repository's checkout, named as the old fixed staging folder was.
      mkdirSync(join(dir, "app.cloning"));
      writeFileSync(join(dir, "app.cloning", "work.txt"), "unpushed");
      const program = cloneProgram(url, `${dir}/app`, null, `${dir}/temp/attempt`);
      sh(program);
      sh(program);
      expect(sh(`git -C ${dir}/app remote get-url origin`).trim()).toBe(url);
      expect(readFileSync(join(dir, "app.cloning", "work.txt"), "utf8")).toBe("unpushed");
      expect(readdirSync(join(dir, "temp"))).toEqual([]);
      // A late clone must not put its repository inside another checkout or a user's folder.
      expect(() => sh(cloneProgram(url, `${dir}/app.cloning`, null, `${dir}/temp/attempt`))).toThrow();
      expect(readdirSync(join(dir, "app.cloning"))).toEqual(["work.txt"]);
      expect(readdirSync(join(dir, "temp"))).toEqual([]);
      expect(() => sh(cloneProgram("file:///elsewhere", `${dir}/app`, null, `${dir}/temp/attempt`))).toThrow("holds another repository");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  /**
   * An origin with a commit on main tagged v1, then branches feat/login and feat/other, feat/other's tagged v2, and a pull
   * request's head. `app` is a new clone of it, of `branch` when given.
   */
  function cloned(branch: string | null = null) {
    const dir = mkdtempSync(join(tmpdir(), "vmb-clone-"));
    dirs.push(dir);
    const url = `file://${dir}/origin`;
    const at = (name: string) => sh(`git rev-parse '${name}^{commit}'`, join(dir, "origin")).trim();
    sh(`git init -q -b main origin && cd origin
git config user.email t@t && git config user.name t
git commit -q --allow-empty -m first && git tag v1 && git commit -q --allow-empty -m second
git switch -q -c feat/login && git commit -q --allow-empty -m login
git switch -q -c feat/other main && git commit -q --allow-empty -m other && git tag v2 && git commit -q --allow-empty -m later
git switch -q --detach main && git commit -q --allow-empty -m pull && git update-ref refs/pull/7/head HEAD && git switch -q main`, dir);
    const answer = sh(`mkdir temp\n${cloneProgram(url, `${dir}/app`, branch, `${dir}/temp/attempt`)}`, dir).trim();
    const app = join(dir, "app");
    const refs = (checkout = app) => sh("git for-each-ref --format='%(refname) %(objectname) %(symref)' refs/remotes refs/tags", checkout);
    /** Where a new worktree from `ref` starts, as T3 makes one. */
    const startsAt = (ref: string) => {
      const path = join(dir, `wt-${crypto.randomUUID()}`);
      sh(`git worktree add -q --detach ${path} '${ref}'`, app);
      return sh("git rev-parse HEAD", path).trim();
    };
    return { dir, url, app, at, answer, refs, startsAt, fetchRef: (ref: string) => sh(fetchRefProgram(app, ref)).trim() };
  }

  test.each([null, "feat/login"])("brings one branch first (%s), then all a whole clone has", (branch) => {
    const { dir, url, app, answer, refs } = cloned(branch);
    expect(answer).toBe("partial");
    expect(refs()).not.toContain("feat/other");
    expect(sh("git rev-parse --is-shallow-repository", app).trim()).toBe("false");

    sh(fetchRestProgram(app));
    sh(`git clone -q ${branch ? `--branch ${branch}` : ""} ${url} whole`, dir);
    expect(refs()).toBe(refs(join(dir, "whole")));
    expect(existsSync(join(app, partialClone))).toBe(false);
    expect(sh("git config --get-regexp '^(remote|branch)[.]'", app)).toBe(sh("git config --get-regexp '^(remote|branch)[.]'", join(dir, "whole")));
    // Cloning again finds it whole, and fetching the rest again has nothing to do.
    expect(sh(cloneProgram(url, app, branch, `${dir}/temp/attempt`))).toBe("");
    sh(fetchRestProgram(app));
  });

  test("a thread can start from another branch, a tag, a commit or a pull request before the rest is there", () => {
    const { app, at, refs, startsAt, fetchRef } = cloned();
    for (const [ref, there] of [["main", "main"], ["v1", "v1"], ["origin/feat/login", "feat/login"], ["v2", "v2"]] as const) {
      expect(fetchRef(ref)).toBe("");
      expect(startsAt(ref)).toBe(at(there));
    }
    const commit = at("feat/other");
    expect(fetchRef(commit)).toBe("");
    expect(startsAt(commit)).toBe(commit);
    expect(refs()).not.toContain("feat/other");
    sh("git fetch -q --no-tags origin +refs/pull/7/head:refs/heads/pr-7", app);
    expect(startsAt("pr-7")).toBe(at("refs/pull/7/head"));
  });

  test("only what may be on any branch waits for the rest, and a branch origin lacks does not", () => {
    const { at, fetchRef } = cloned();
    expect(fetchRef(at("feat/other").slice(0, 9))).toBe("wait");
    expect(fetchRef("v9")).toBe("wait");
    expect(fetchRef("origin/feat/unpushed")).toBe("");
    // The clone of another branch does not say which one is origin's default.
    expect(cloned("feat/login").fetchRef("origin/HEAD")).toBe("wait");
  });

  test("a remote that cannot be reached fails, rather than start a thread somewhere else", () => {
    const { dir, app, fetchRef } = cloned();
    rmSync(join(dir, "origin"), { recursive: true });
    expect(() => fetchRef("origin/feat/login")).toThrow();
    expect(() => sh(fetchRestProgram(app))).toThrow();
    expect(existsSync(join(app, partialClone))).toBe(true);
  });

  test("an agent's fetch waits for a branch the fetch of the rest is writing", async () => {
    const { app, at } = cloned();
    const lock = join(app, ".git/refs/remotes/origin/feat/login.lock");
    mkdirSync(dirname(lock), { recursive: true });
    writeFileSync(lock, "");
    const fetching = Bun.spawn(["git", "fetch", "--quiet", "origin", "feat/login"], { cwd: app, stderr: "pipe" });
    await Bun.sleep(500);
    rmSync(lock);
    expect([await fetching.exited, await new Response(fetching.stderr).text()]).toEqual([0, ""]);
    expect(sh("git rev-parse origin/feat/login", app).trim()).toBe(at("feat/login"));
  });

  test("an agent's own fetch or push gets on with the one of the rest", async () => {
    const { app, at, refs, fetchRef } = cloned();
    sh("git switch -q -c work && git -c user.name=t -c user.email=t@t commit -q --allow-empty -m work", app);
    const run = async (program: string) => {
      const child = Bun.spawn(["bash", "-c", `set -euo pipefail\n${program}`], { cwd: app, stdout: "pipe", stderr: "pipe" });
      return (await child.exited) === 0 ? "" : new Response(child.stderr).text();
    };
    const both = await Promise.all([run(fetchRestProgram(app)), run(fetchRestProgram(app)), run(fetchRefProgram(app, "origin/feat/login")), run("git push -q -u origin work")]);
    expect(both).toEqual(["", "", "", ""]);
    expect(sh("git rev-parse origin/feat/login origin/work", app).trim().split("\n")).toEqual([at("feat/login"), at("work")]);
    expect(refs()).toContain("feat/other");
    expect(fetchRef("v2")).toBe("");
  });
});

describe("the sidebar's look at a worktree", () => {
  test("reads its branch and how far it is from origin's copy of its base, and nothing once it is gone", () => {
    const { checkout, commit, remove } = setUp("ab12cd34");
    commit("one");
    commit("two");
    sh("git -c user.name=t -c user.email=t@t commit --quiet --allow-empty -m theirs && git push --quiet origin main", checkout);
    const look = () => readWorktreeState(sh(worktreeStateProgram(checkout, "ab12cd34", "main", false)));
    expect(look()).toEqual({ branch: "opencode/ab12cd34", sync: { base: "main", ahead: 2, behind: 1 }, ports: [] });
    sh("git reset --quiet --hard origin/main", worktreePath(checkout, "ab12cd34"));
    expect(look()?.sync).toEqual({ base: "main", ahead: 0, behind: 0 });
    remove();
    expect(look()).toBeNull();
  });

  test("lists each port a program in the worktree listens on once, in order", () => {
    const output = "branch\tfix/login\nport\t5173\nport\t3000\nport\t5173\n";
    expect(readWorktreeState(output)?.ports).toEqual([3000, 5173]);
  });
});

describe("relaying a dev server on its VM", () => {
  test("answers only with the VM's password, reaches the named port as localhost, and passes WebSockets", async () => {
    const seen: { host: string | null; forwarded: string | null; relayHeaders: boolean }[] = [];
    const dev = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(request, server) {
        seen.push({
          host: request.headers.get("host"),
          forwarded: request.headers.get("x-forwarded-host"),
          relayHeaders: request.headers.has(devRelayHeaders.port) || request.headers.has(devRelayHeaders.password),
        });
        if (server.upgrade(request)) return;
        return new Response("page");
      },
      websocket: { message: (socket, message) => void socket.send(`echo ${message}`) },
    });
    const dir = mkdtempSync(join(tmpdir(), "vmb-relay-"));
    dirs.push(dir);
    const [passwordFile, file] = [join(dir, "password"), join(dir, "relay")];
    writeFileSync(passwordFile, "secret");
    const relay = Bun.spawn(["node", "-e", devRelayScript, "0", passwordFile, file, "127.0.0.1"], { stdio: ["ignore", "ignore", "inherit"] });
    try {
      let port = "";
      for (let tries = 0; !port && tries < 100; tries++) {
        await Bun.sleep(50);
        port = (await Bun.file(file).exists()) ? (await Bun.file(file).text()).split("\t")[1]! : "";
      }
      // On a machine the user owns it listens for that machine alone.
      const network = Object.values(networkInterfaces()).flat().find((entry) => entry?.family === "IPv4" && !entry.internal)?.address;
      if (network) await expect(fetch(`http://${network}:${port}/`)).rejects.toThrow();
      const ask = (headers: Record<string, string>) =>
        fetch(`http://127.0.0.1:${port}/`, { headers: { host: "box-4797.provider.dev", "x-forwarded-host": "box-4797.provider.dev", ...headers } });
      expect((await ask({ [devRelayHeaders.port]: String(dev.port) })).status).toBe(403);
      expect((await ask({ [devRelayHeaders.port]: String(dev.port), [devRelayHeaders.password]: "wrong" })).status).toBe(403);
      expect((await ask({ [devRelayHeaders.password]: "secret" })).status).toBe(403);
      expect(seen).toEqual([]);

      const allowed = { [devRelayHeaders.port]: String(dev.port), [devRelayHeaders.password]: "secret" };
      const page = await ask(allowed);
      expect(await page.text()).toBe("page");
      expect(seen[0]).toEqual({ host: `localhost:${dev.port}`, forwarded: null, relayHeaders: false });

      const refused = new WebSocket(`ws://127.0.0.1:${port}/hmr`);
      expect(await new Promise((resolve) => (refused.onerror = () => resolve("refused")))).toBe("refused");

      const socket = new WebSocket(`ws://127.0.0.1:${port}/hmr`, { headers: allowed });
      const answer = await new Promise<string>((resolve, reject) => {
        socket.onopen = () => socket.send("hi");
        socket.onmessage = (event) => resolve(String(event.data));
        socket.onerror = () => reject(new Error("The relayed socket failed."));
      });
      socket.close();
      expect(answer).toBe("echo hi");
      expect(seen[1]).toEqual({ host: `localhost:${dev.port}`, forwarded: null, relayHeaders: false });
    } finally {
      relay.kill();
      dev.stop(true);
    }
  });
});

describe("the resume list", () => {
  test("lists every worktree on an awake VM, drops ones gone from it, and leaves a sleeping VM's as noted", async () => {
    const store = new Store(openDatabase(":memory:"), testEncryption);
    store.insertProject({ id: "p1", url: "https://github.com/acme/app.git", branch: null, title: "app", createdAt: 0 });
    for (const id of ["awake", "asleep"]) {
      store.insertVm({ id, provider: "boat", name: id, size: "2x4", state: "ready", createdAt: 0 });
      store.addProjectVm("p1", id);
      store.setCheckout("p1", id, "/workspace/app");
    }
    const old = Date.now() - 60_000;
    store.addOpenCodeWorktree({ projectId: "p1", vmId: "awake", name: "kept0001", branch: "opencode/kept0001", base: "main" }, old);
    store.addOpenCodeWorktree({ projectId: "p1", vmId: "awake", name: "gone0001", branch: "opencode/gone0001", base: "main" }, old);
    store.addOpenCodeWorktree({ projectId: "p1", vmId: "asleep", name: "slept001", branch: "opencode/slept001", base: "main" }, old);
    const onVm = [
      { name: "kept0001", branch: "fix/login", changedAt: old },
      { name: "found001", branch: "opencode/found001", changedAt: 1_000 },
    ];
    const fleet = { worktreesOn: async (vmId: string) => (vmId === "awake" ? onVm : null) } as unknown as Hub["fleet"];
    await syncWorktrees(store, { fleet }, "p1");
    const rows = store.openCodeWorktrees("p1").map(({ name, vmId, branch, lastUsedAt }) => ({ name, vmId, branch, lastUsedAt }));
    expect(rows.sort((a, b) => a.name.localeCompare(b.name))).toEqual([
      { name: "found001", vmId: "awake", branch: "opencode/found001", lastUsedAt: 1_000 },
      { name: "kept0001", vmId: "awake", branch: "fix/login", lastUsedAt: old },
      { name: "slept001", vmId: "asleep", branch: "opencode/slept001", lastUsedAt: old },
    ]);
  });
  test("answers from what VM Bridge noted when an awake VM is slow to say, and the check still updates the next answer", async () => {
    const db = openDatabase(":memory:");
    const store = new Store(db, testEncryption);
    // Not on GitHub, so no pull request is looked up.
    const project = { id: "p1", url: "https://example.com/acme/app.git", branch: null, title: "app", createdAt: 0 };
    store.insertProject(project);
    store.insertVm({ id: "vm1", provider: "boat", name: "vm1", size: "2x4", state: "ready", createdAt: 0 });
    store.addProjectVm("p1", "vm1");
    store.setCheckout("p1", "vm1", "/workspace/app");
    store.addOpenCodeWorktree({ projectId: "p1", vmId: "vm1", name: "kept0001", branch: "opencode/kept0001", base: "main" }, Date.now() - 60_000);
    const onVm = Promise.withResolvers<{ name: string; branch: string; changedAt: number }[]>();
    const fleet = { worktreesOn: () => onVm.promise } as unknown as Hub["fleet"];
    const clones = { find: () => project } as unknown as Clones;
    const handle = openCodeLauncher({ store, hub: { fleet } as Hub, clones, traffic: new Traffic(db), githubToken: () => undefined });
    const ask = async () => {
      const response = await handle(new Request("http://bridge.test/api/vmbridge/opencode?remote=x"));
      return ((await response.json()) as OpenCodeWorktrees).worktrees.map((worktree) => worktree.name);
    };

    const started = Date.now();
    expect(await ask()).toEqual(["kept0001"]);
    expect(Date.now() - started).toBeLessThan(syncWaitMs + 400);
    onVm.resolve([
      { name: "kept0001", branch: "opencode/kept0001", changedAt: 1_000 },
      { name: "found001", branch: "opencode/found001", changedAt: 2_000 },
    ]);
    await Bun.sleep(0);
    expect((await ask()).sort()).toEqual(["found001", "kept0001"]);
  });
});

describe("closing vmbridge opencode", () => {
  test("answers before the VM removes the worktree, then forgets it once removed", async () => {
    const db = openDatabase(":memory:");
    const store = new Store(db, testEncryption);
    store.insertProject({ id: "p1", url: "https://github.com/acme/app.git", branch: null, title: "app", createdAt: 0 });
    store.insertVm({ id: "vm1", provider: "boat", name: "vm1", size: "2x4", state: "ready", createdAt: 0 });
    store.addProjectVm("p1", "vm1");
    store.addOpenCodeWorktree({ projectId: "p1", vmId: "vm1", name: "ab12cd34", branch: "opencode/ab12cd34", base: "main" });
    const removal = Promise.withResolvers<{ removed: boolean }>();
    const fleet = { removeWorktree: () => removal.promise } as unknown as Hub["fleet"];
    const handle = openCodeLauncher({ store, hub: { fleet } as Hub, clones: {} as never, traffic: new Traffic(db), githubToken: () => undefined });
    const body = JSON.stringify({ projectId: "p1", vmId: "vm1", name: "ab12cd34" });
    const response = await handle(new Request("http://bridge.test/api/vmbridge/opencode", { method: "DELETE", body }));
    expect(response.status).toBe(202);
    expect(store.openCodeWorktrees("p1")).toHaveLength(1);
    removal.resolve({ removed: true });
    await Bun.sleep(0);
    expect(store.openCodeWorktrees("p1")).toEqual([]);
  });
});
