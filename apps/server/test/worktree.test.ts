import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { networkInterfaces, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { devRelayHeaders, devRelayScript, findWorktreeProgram, fixWorktreeLinks, listWorktreesProgram, makeWorktreeProgram, readWorktreeState, removeWorktreeProgram, unsavedWorktreesProgram, worktreePath, worktreeStateProgram } from "../src/vm/opencode.ts";
import { cloneProgram, fetchRefProgram, fetchRestProgram, partialClone, quote } from "../src/vm/runtime.ts";
import { openDatabase } from "../src/bun/sqlite.ts";
import type { OpenCodeLaunchEvent, OpenCodeWorktrees } from "@vmbridge/contracts";
import type { Clones } from "../src/gateway/clones.ts";
import type { Hub } from "../src/gateway/hub.ts";
import { openCodeLauncher, syncWaitMs, type LaunchAgent } from "../src/gateway/opencode-launch.ts";
import { syncWorktrees } from "../src/gateway/worktree-sessions.ts";
import { Traffic } from "../src/traffic.ts";
import { Store } from "../src/store.ts";
import { testEncryption } from "./key.ts";

type FoundWorktrees = Awaited<ReturnType<Hub["fleet"]["worktreesOn"]>>;
type Sessions = Awaited<ReturnType<Hub["fleet"]["sessionsOn"]>>;
type Session = NonNullable<ReturnType<Sessions["get"]>>;

/** A fleet whose awake VMs have these worktrees, what agents do in them, and those with work that is nowhere else. */
const fleetWith = (worktreesOn: (vmId: string) => FoundWorktrees | Promise<FoundWorktrees>, sessions: Sessions = new Map(), unsaved: Set<string> | null = new Set()) =>
  ({ worktreesOn: async (vmId: string) => worktreesOn(vmId), sessionsOn: async () => sessions, unsavedOn: async () => unsaved }) as unknown as Hub["fleet"];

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
  sh(`git worktree add --quiet --no-track -b opencode/${name} ${path} origin/main`, checkout);
  const commit = (message: string) => sh(`${git} commit --quiet --allow-empty -m ${message}`, path);
  return { checkout, path, commit, remove: () => sh(removeWorktreeProgram(checkout, name)) };
}

const branches = (checkout: string) => sh("git branch --format='%(refname:short)'", checkout).trim().split("\n");

describe("making a worktree", () => {
  test("launches at once all get one from origin's newest commit", async () => {
    const { checkout } = setUp("ab12cd34");
    // Pushes come from elsewhere, so every launch's fetch has the same branches to move.
    const elsewhere = join(checkout, "../elsewhere");
    sh(`git clone --quiet ${quote(join(checkout, "../origin.git"))} ${quote(elsewhere)}`);
    const push = (message: string) => {
      sh(`git -c user.name=t -c user.email=t@t commit --quiet --allow-empty -m ${message}
git push --quiet origin main main:one main:two main:three`, elsewhere);
      return sh("git rev-parse HEAD", elsewhere);
    };
    const make = async (name: string) => {
      const program = `set -euo pipefail\n${makeWorktreeProgram(checkout, name, `codex/${name}`, "main")}`;
      const child = Bun.spawn(["bash", "-c", program], { stderr: "pipe" });
      const [base, error] = await Promise.all([child.stdout.text(), child.stderr.text()]);
      return base || error;
    };
    push("first");
    sh("git fetch --quiet origin", checkout);
    for (const round of [1, 2, 3]) {
      const newest = push(`round-${round}`);
      const names = ["a", "b", "c"].map((letter) => `${letter}${round}aaaa`);
      expect(await Promise.all(names.map(make))).toEqual(["main", "main", "main"]);
      for (const name of names) expect(sh("git rev-parse HEAD", worktreePath(checkout, name))).toBe(newest);
    }
  });
});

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

test("work that is nowhere else is a change, a commit no remote has, on any branch of the worktree, or a folder git cannot read", () => {
  const { checkout } = setUp("clean001");
  const git = "git -c user.name=t -c user.email=t@t";
  const add = (name: string, then = "true") => {
    const path = worktreePath(checkout, name);
    sh(`git worktree add --quiet --no-track -b claude/${name} ${path} origin/main`, checkout);
    sh(then, path);
  };
  add("changed1", "touch notes.md");
  add("commit01", `${git} commit --quiet --allow-empty -m commit01`);
  add("switched", `${git} commit --quiet --allow-empty -m switched && git switch --quiet -c fix/other origin/main`);
  add("pushed01", `${git} commit --quiet --allow-empty -m pushed01 && git push --quiet origin HEAD`);
  const worktrees = ["changed1", "commit01", "switched", "pushed01", "missing1"].map((name) => ({ name, agent: "claude" as const }));
  const unsaved = sh(unsavedWorktreesProgram(checkout, [{ name: "clean001", agent: "opencode" }, ...worktrees]));
  expect(unsaved.trim().split("\n").sort()).toEqual(["changed1", "commit01", "missing1", "switched"]);
});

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
    sh(`git worktree add --quiet --no-track -b opencode/ef56ab78 ${worktreePath(checkout, "ef56ab78")} origin/main`, checkout);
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
    await syncWorktrees(store, fleetWith((vmId) => (vmId === "awake" ? onVm : null)), "p1");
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
    const fleet = fleetWith(() => onVm.promise);
    const clones = { find: () => project } as unknown as Clones;
    const handle = openCodeLauncher({ store, hub: { fleet } as Hub, clones, traffic: new Traffic(db), githubToken: () => undefined });
    const ask = async () => {
      const response = await handle(new Request("http://bridge.test/api/vmbridge/opencode?remote=x"), "device");
      return ((await response.json()) as OpenCodeWorktrees).worktrees.map((worktree) => worktree.name);
    };

    const started = Date.now();
    expect(await ask()).toEqual(["kept0001"]);
    expect(Date.now() - started).toBeLessThan(syncWaitMs + 400);
    onVm.resolve([
      { name: "kept0001", branch: "opencode/kept0001", changedAt: 1_000 },
      { name: "found001", branch: "opencode/found001", changedAt: 2_000 },
    ]);
    await Bun.sleep(1);
    expect((await ask()).sort()).toEqual(["found001", "kept0001"]);
  });

  /** A project on one awake VM with these worktrees, all noted, and the lists the terminal gets. */
  function listed(names: Record<string, "claude" | "codex" | "opencode">, sessions: Record<string, Session>, unsaved: Set<string> | null) {
    const db = openDatabase(":memory:");
    const store = new Store(db, testEncryption);
    const project = { id: "p1", url: "https://example.com/acme/app.git", branch: null, title: "app", createdAt: 0 };
    store.insertProject(project);
    store.insertVm({ id: "vm1", provider: "boat", name: "vm1", size: "2x4", state: "ready", createdAt: 0 });
    store.addProjectVm("p1", "vm1");
    for (const [name, agent] of Object.entries(names)) store.addOpenCodeWorktree({ projectId: "p1", vmId: "vm1", agent, name, branch: `${agent}/${name}`, base: "main" }, 1_000);
    const fleet = fleetWith(() => Object.entries(names).map(([name, agent]) => ({ name, branch: `${agent}/${name}`, changedAt: 1_000 })), new Map(Object.entries(sessions)), unsaved);
    const handle = openCodeLauncher({ store, hub: { fleet } as Hub, clones: { find: () => project } as unknown as Clones, traffic: new Traffic(db), githubToken: () => undefined });
    const ask = async (path: string) => {
      const { worktrees } = (await (await handle(new Request(`http://bridge.test/api/vmbridge/${path}remote=x`), "device")).json()) as OpenCodeWorktrees;
      return Object.fromEntries(worktrees.map(({ name, agent, state, lastPrompt }) => [name, [agent, state, lastPrompt]]));
    };
    return { store, fleet, ask };
  }

  test("lists every agent's sessions with what each does now, and one agent's alone at its own address", async () => {
    const { store, ask } = listed(
      { aaaa1111: "claude", bbbb2222: "codex", cccc3333: "opencode" },
      { aaaa1111: { state: "working", prompt: { text: "fix the\n login", at: 9_000 } }, bbbb2222: { state: "waiting" } },
      new Set(),
    );
    store.touchOpenCodeWorktree("p1", "bbbb2222", { sessionId: "t1", text: "why?" });
    store.touchOpenCodeWorktree("p1", "cccc3333", { sessionId: "s1", text: "dark theme" });
    expect(await ask("worktrees?noted=1&")).toEqual({ aaaa1111: ["claude", null, null], bbbb2222: ["codex", null, "why?"], cccc3333: ["opencode", null, "dark theme"] });
    expect(await ask("worktrees?")).toEqual({ aaaa1111: ["claude", "working", "fix the login"], bbbb2222: ["codex", "waiting", "why?"], cccc3333: ["opencode", null, "dark theme"] });
    expect(store.openCodeWorktrees("p1").find((row) => row.name === "aaaa1111")?.lastUsedAt).toBe(9_000);
    expect(await ask("opencode?")).toEqual({ cccc3333: ["opencode", null, "dark theme"] });
  });

  test("still says what each does, with its prompt, when a VM is slow to say which hold work", async () => {
    const { fleet, ask } = listed({ aaaa1111: "claude", bbbb2222: "claude" }, { aaaa1111: { state: "working", prompt: { text: "fix it", at: 9_000 } }, bbbb2222: { state: "waiting", prompt: null } }, new Set());
    fleet.unsavedOn = () => new Promise(() => {});
    expect(await ask("worktrees?")).toEqual({ aaaa1111: ["claude", "working", "fix it"], bbbb2222: ["claude", "waiting", null] });
  });

  test("leaves out those nobody prompted an agent in, but not one that works, holds work, or could not be read", async () => {
    const waiting: Session = { state: "waiting", prompt: null };
    const names = { unused01: "claude", working1: "claude", changed1: "claude", unread01: "claude", unused02: "codex" } as const;
    const sessions: Record<string, Session> = { unused01: waiting, working1: { state: "working", prompt: null }, changed1: waiting, unused02: { state: "waiting" } };
    const { store, ask } = listed(names, sessions, new Set(["changed1"]));
    expect(Object.keys(await ask("worktrees?")).sort()).toEqual(["changed1", "unread01", "working1"]);
    // Sleeping, it stays out, until a prompt comes.
    expect(Object.keys(await ask("worktrees?noted=1&"))).not.toContain("unused01");
    store.touchOpenCodeWorktree("p1", "unused02", { sessionId: "t1", text: "why?" });
    expect(Object.keys(await ask("worktrees?"))).toContain("unused02");

    // A VM that does not say which hold work hides none.
    expect(Object.keys(await listed(names, sessions, null).ask("worktrees?"))).toHaveLength(5);
  });
});

describe("closing vmbridge opencode", () => {
  const setup = () => {
    const db = openDatabase(":memory:");
    const store = new Store(db, testEncryption);
    store.insertProject({ id: "p1", url: "https://github.com/acme/app.git", branch: null, title: "app", createdAt: 0 });
    store.insertVm({ id: "vm1", provider: "boat", name: "vm1", size: "2x4", state: "ready", createdAt: 0 });
    store.addProjectVm("p1", "vm1");
    store.addOpenCodeWorktree({ projectId: "p1", vmId: "vm1", name: "ab12cd34", branch: "opencode/ab12cd34", base: "main" });
    const removal = Promise.withResolvers<Awaited<ReturnType<Hub["fleet"]["removeWorktree"]>>>();
    const asked: unknown[][] = [];
    /** Those that hold work which is nowhere else. */
    const unsaved = new Set<string>();
    const fleet = {
      removeWorktree: (_vmId: string, _projectId: string, name: string, ...rest: unknown[]) => {
        asked.push([name, ...rest]);
        return name === "ab12cd34" ? removal.promise : Promise.resolve({ removed: true });
      },
      unsavedOn: async () => unsaved,
    } as unknown as Hub["fleet"];
    const handle = openCodeLauncher({ store, hub: { fleet } as Hub, clones: {} as never, traffic: new Traffic(db), githubToken: () => undefined });
    const body = JSON.stringify({ projectId: "p1", vmId: "vm1", name: "ab12cd34" });
    const close = () => handle(new Request("http://bridge.test/api/vmbridge/opencode", { method: "DELETE", body }), "device");
    return { store, removal, close, asked, unsaved };
  };

  test("answers before the VM removes the worktree, then forgets it once removed", async () => {
    const { store, removal, close } = setup();
    expect((await close()).status).toBe(202);
    expect(store.openCodeWorktrees("p1")).toHaveLength(1);
    removal.resolve({ removed: true });
    await Bun.sleep(0);
    expect(store.openCodeWorktrees("p1")).toEqual([]);
  });

  test("notes the branch and the last prompt of one that is kept, on one line", async () => {
    const { store, removal, close } = setup();
    store.touchOpenCodeWorktree("p1", "ab12cd34", { sessionId: "ses_1", text: "before" });
    await close();
    removal.resolve({ removed: false, branch: "login", prompt: "fix the\n  login page" });
    await Bun.sleep(0);
    expect(store.openCodeWorktrees("p1")).toMatchObject([{ branch: "login", lastPrompt: "fix the login page", sessionId: "ses_1" }]);
  });

  test("says whether a prompt was sent, which keeps the worktree", async () => {
    const { store, close, asked } = setup();
    await close();
    store.touchOpenCodeWorktree("p1", "ab12cd34", { sessionId: "ses_1", text: "why?" });
    await close();
    expect(asked).toEqual([["ab12cd34", "opencode", { prompted: false }], ["ab12cd34", "opencode", { prompted: true }]]);
  });

  test("then removes the VM's worktrees nobody used for 14 days, but none that holds work or is on another VM", async () => {
    const { store, removal, close, asked, unsaved } = setup();
    const day = 24 * 60 * 60_000;
    const note = (name: string, days: number, vmId = "vm1") => store.addOpenCodeWorktree({ projectId: "p1", vmId, agent: "codex", name, branch: `codex/${name}`, base: "main" }, Date.now() - days * day);
    store.insertVm({ id: "vm2", provider: "boat", name: "vm2", size: "2x4", state: "ready", createdAt: 0 });
    store.addProjectVm("p1", "vm2");
    note("old00001", 15);
    note("work0001", 15);
    note("fresh001", 13);
    note("else0001", 15, "vm2");
    unsaved.add("work0001");
    await close();
    removal.resolve({ removed: false, branch: "login" });
    await Bun.sleep(5);
    expect(asked.slice(1)).toEqual([["old00001", "codex", { old: true }]]);
    expect(store.openCodeWorktrees("p1").map(({ name }) => name).sort()).toEqual(["ab12cd34", "else0001", "fresh001", "work0001"]);
  });
});

describe("launching other agents", () => {
  const setup = () => {
    const db = openDatabase(":memory:");
    const store = new Store(db, testEncryption);
    const project = { id: "p1", url: "https://example.com/acme/app.git", branch: null, title: "app", createdAt: 0 };
    store.insertProject(project);
    store.insertVm({ id: "vm1", provider: "boat", name: "vm1", size: "2x4", state: "ready", createdAt: 0 });
    store.addProjectVm("p1", "vm1");
    const calls: unknown[][] = [];
    const fleet = {
      ...fleetWith(() => null),
      worktree: async (...args: unknown[]) => {
        calls.push(["worktree", ...args]);
        return { name: "ab12cd34", path: "/workspace/.worktrees/app/ab12cd34", branch: "codex/ab12cd34", base: "main" };
      },
    } as unknown as Hub["fleet"];
    const hub = { fleet, placeOpenCode: async () => ({ vmId: "vm1" }) } as unknown as Hub;
    const clones = { add: () => project, find: () => project } as unknown as Clones;
    const codex: LaunchAgent = {
      label: "Codex",
      start: async (vmId) => void calls.push(["start", vmId]),
      address: (target) => {
        calls.push(["address", target.directory, target.settings, target.clientId]);
        return { path: `/codex/${target.name}`, password: "secret" };
      },
    };
    const handle = openCodeLauncher({ store, hub, clones, traffic: new Traffic(db), githubToken: () => undefined, agents: { codex } });
    const post = async (agent: string, body: object) => {
      const response = await handle(new Request(`http://bridge.test/api/vmbridge/${agent}`, { method: "POST", body: JSON.stringify(body) }), "mac");
      return (await response.text()).trim().split("\n").map((line) => JSON.parse(line) as OpenCodeLaunchEvent);
    };
    return { store, hub, codex, handle, calls, post };
  };

  test("needs its VM until the terminal leaves, or the launch fails", async () => {
    const { hub, handle, post } = setup();
    let leaving: AbortSignal | undefined;
    const placing = Promise.withResolvers<never>();
    hub.placeOpenCode = (_project, _step, _detail, signal) => ((leaving = signal), placing.promise);
    const response = await handle(new Request("http://bridge.test/api/vmbridge/codex", { method: "POST", body: JSON.stringify({ remote: "x" }) }), "mac");
    expect(leaving?.aborted).toBe(false);
    await response.body!.cancel();
    expect(leaving?.aborted).toBe(true);
    placing.reject(new Error("No capacity."));
    expect((await post("codex", { remote: "x" })).at(-1)).toEqual({ error: "No capacity." });
    expect(leaving?.aborted).toBe(true);
  });

  test("starts the agent its address names, in a worktree noted as that agent's", async () => {
    const { store, handle, calls, post } = setup();
    const events = await post("codex", { remote: "x", branch: "main", settings: { model: "m" } });
    expect(events).toContainEqual({ step: "Starting Codex" });
    expect(events.at(-1)).toMatchObject({ ready: { path: "/codex/ab12cd34", password: "secret", branch: "codex/ab12cd34", sessionId: null } });
    expect(calls).toEqual([["start", "vm1"], ["worktree", "vm1", "p1", "main", "codex"], ["address", "/workspace/.worktrees/app/ab12cd34", { model: "m" }, "mac"]]);
    expect(store.openCodeWorktrees("p1").map(({ name, agent }) => ({ name, agent }))).toEqual([{ name: "ab12cd34", agent: "codex" }]);
    // Each agent lists only its own.
    const names = async (agent: string) =>
      ((await (await handle(new Request(`http://bridge.test/api/vmbridge/${agent}?remote=x`), "device")).json()) as OpenCodeWorktrees).worktrees.map((worktree) => worktree.name);
    expect(await names("codex")).toEqual(["ab12cd34"]);
    expect(await names("opencode")).toEqual([]);
  });

  test("asks for the address while the agent still starts, and is ready once both are", async () => {
    const { codex, post } = setup();
    const asked = Promise.withResolvers<void>();
    // Would never start if the address waited for it.
    codex.start = () => asked.promise;
    codex.address = ({ name }) => (asked.resolve(), { path: `/codex/${name}`, password: "secret" });
    expect((await post("codex", { remote: "x" })).at(-1)).toMatchObject({ ready: { path: "/codex/ab12cd34" } });
    codex.start = async () => Promise.reject(new Error("Codex did not start."));
    expect((await post("codex", { remote: "x" })).at(-1)).toEqual({ error: "Codex did not start." });
  });

  test("starts the agent of a worktree opened again while the worktree is looked for", async () => {
    const { store, hub, codex, calls, post } = setup();
    store.addOpenCodeWorktree({ projectId: "p1", vmId: "vm1", agent: "codex", name: "ab12cd34", branch: "codex/ab12cd34", base: null });
    const begun = Promise.withResolvers<void>();
    codex.start = async (vmId) => (calls.push(["start", vmId]), begun.resolve());
    // Would never be found if starting waited for it.
    hub.fleet.findWorktree = async (_project, _name, _progress, _detail, vmId, ready) => {
      void ready?.(vmId!);
      await begun.promise;
      return { vmId: vmId!, path: "/workspace/.worktrees/app/ab12cd34", branch: "fix/login" };
    };
    expect((await post("codex", { remote: "x", resume: "ab12cd34" })).at(-1)).toMatchObject({ ready: { path: "/codex/ab12cd34", branch: "fix/login" } });
    expect(calls.filter(([name]) => name === "start")).toEqual([["start", "vm1"]]);
  });

  test("does not open another agent's worktree, and has no address for an agent that cannot be launched", async () => {
    const { store, handle, calls, post } = setup();
    store.addOpenCodeWorktree({ projectId: "p1", vmId: "vm1", agent: "opencode", name: "ef56ab78", branch: "opencode/ef56ab78", base: null });
    expect(await post("codex", { remote: "x", resume: "ef56ab78" })).toEqual([{ error: "ef56ab78 was made for another agent. Open it with `vb opencode resume ef56ab78`." }]);
    expect(calls).toEqual([]);
    expect((await handle(new Request("http://bridge.test/api/vmbridge/claude", { method: "POST", body: "{}" }), "device")).status).toBe(404);
  });

  test("opens an unnoted worktree by name only with the agent it was made for", async () => {
    const { store, hub, calls, post } = setup();
    let branch = "opencode/ef56ab78";
    hub.fleet.findWorktree = async () => ({ vmId: "vm1", path: "/workspace/.worktrees/app/ef56ab78", branch });
    expect((await post("codex", { remote: "x", resume: "ef56ab78" })).at(-1)).toEqual({ error: "ef56ab78 was made for another agent. Open it with `vb opencode resume ef56ab78`." });
    expect(calls).toEqual([]);
    expect(store.openCodeWorktrees("p1")).toEqual([]);
    // A branch an agent switched to does not say whose the worktree was.
    for (branch of ["codex/ef56ab78", "fix/login"]) {
      expect((await post("codex", { remote: "x", resume: "ef56ab78" })).at(-1)).toMatchObject({ ready: { name: "ef56ab78", branch } });
      expect(store.openCodeWorktrees("p1")).toMatchObject([{ name: "ef56ab78", agent: "codex" }]);
      store.removeOpenCodeWorktree("p1", "ef56ab78");
    }
  });

  test("finds an unnoted worktree's agent from the branch it started on", async () => {
    const { store } = setup();
    const found = [
      { name: "aaaa1111", branch: "claude/aaaa1111", changedAt: 1 },
      { name: "bbbb2222", branch: "fix/login", changedAt: 1 },
    ];
    await syncWorktrees(store, fleetWith(() => found), "p1");
    expect(Object.fromEntries(store.openCodeWorktrees("p1").map((row) => [row.name, row.agent]))).toEqual({ aaaa1111: "claude", bbbb2222: "opencode" });
  });
});
