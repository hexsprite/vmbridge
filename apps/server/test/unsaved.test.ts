import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { Box } from "../src/providers/index.ts";
import { unsavedProgram, unsavedWork } from "../src/vm/unsaved.ts";

/**
 * The program against real git repositories. Its remotes are bare repositories on this disk that git reaches as
 * `https://remote.test/<name>.git`, as it only trusts remotes elsewhere.
 */
let top: string;
let template: string;
const gitEnv = (home: string) => ({
  ...process.env,
  HOME: home,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: join(top, "gitconfig"),
  GIT_DIR: undefined,
  GIT_WORK_TREE: undefined,
});

function sh(cwd: string, script: string, home = top) {
  const run = Bun.spawnSync(["bash", "-euc", script], { cwd, env: gitEnv(home) });
  if (run.exitCode !== 0) throw new Error(`${script}\n${run.stderr.toString()}`);
  return run.stdout.toString().trim();
}

beforeAll(() => {
  top = mkdtempSync(join(tmpdir(), "vmbridge-unsaved-"));
  writeFileSync(
    join(top, "gitconfig"),
    `[user]\n\tname = Test\n\temail = test@example.com\n[init]\n\tdefaultBranch = main\n[protocol "file"]\n\tallow = always\n`,
  );
  // One VM: a checkout of `app` cloned from its remote, copied for each test.
  template = join(top, "template");
  mkdirSync(join(template, "remotes"), { recursive: true });
  mkdirSync(join(template, "home"));
  mkdirSync(join(template, "workspace/.vmbridge/t3/worktrees"), { recursive: true });
  writeFileSync(join(template, "workspace/.vmbridge/env"), "");
  sh(template, `git init -q --bare remotes/app.git && git init -q seed && cd seed && echo node_modules > .gitignore && git add . && git commit -qm first && git tag v1 && git push -q ../remotes/app.git main v1 && rm -rf ../seed`);
});
afterAll(() => rmSync(top, { recursive: true, force: true }));

let made = 0;
/** A fresh VM, and what the program says about it after `change`, run in its checkout. */
function vm() {
  const dir = join(top, `vm${made++}`);
  sh(top, `cp -r template ${dir}`);
  const config = join(dir, "gitconfig");
  const workspace = join(dir, "workspace");
  const home = join(dir, "home");
  const app = join(workspace, "app");
  // `get-url` must answer the address a real remote has, so the rewrite sits only in a wrapper around git's transport.
  writeFileSync(config, `[include]\n\tpath = ${join(top, "gitconfig")}\n`);
  const bin = join(dir, "bin");
  mkdirSync(bin);
  const git = Bun.which("git")!;
  writeFileSync(
    join(bin, "git"),
    `#!/bin/bash\ncase " $* " in *" get-url "*) exec ${git} "$@" ;; esac\nexec ${git} -c url.file://${dir}/remotes/.insteadOf=https://remote.test/ "$@"\n`,
    { mode: 0o755 },
  );
  const env = { ...gitEnv(home), GIT_CONFIG_GLOBAL: config, PATH: `${bin}:${process.env.PATH}` };
  const run = (script: string, cwd = app) => {
    const done = Bun.spawnSync(["bash", "-euc", script], { cwd, env });
    if (done.exitCode !== 0) throw new Error(`${script}\n${done.stderr.toString()}`);
  };
  run("git clone -q https://remote.test/app.git app && : > .vmbridge/cloned", workspace);
  const check = () => {
    const program = unsavedProgram(workspace, join(workspace, ".vmbridge/t3"), join(workspace, ".vmbridge/env"), join(workspace, ".vmbridge/cloned"));
    const done = Bun.spawnSync(["bash", "-s"], { env, stdin: Buffer.from(`set -euo pipefail\nmain() {\n${program}\n}\nmain </dev/null\n`) });
    expect(done.stderr.toString()).toBe("");
    expect(done.exitCode).toBe(0);
    return done.stdout.toString();
  };
  const write = (path: string, text = "x") => {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  };
  return { dir, app, workspace, home, run, check, write };
}

/** What T3 does for a thread: a branch in a worktree of its own, with its checkpoints beside. */
const worktree = "git worktree add -q -b fix ../.vmbridge/t3/worktrees/fix && cd ../.vmbridge/t3/worktrees/fix";
const commit = "echo more >> notes && git add notes && git commit -qm more";

test("a clean clone, and a thread's pushed branch, may go, whatever T3 keeps and git ignores", () => {
  const { check, run, write } = vm();
  expect(check()).toBe("clear");
  run(`${worktree} && ${commit} && git push -q origin fix && git update-ref refs/t3/orchestration-v2/checkpoints/a/0 "$(git commit-tree -m checkpoint HEAD^{tree})"`);
  write("workspace/app/node_modules/pkg/index.js");
  write("workspace/app/node_modules/pkg/.git/config");
  expect(check()).toBe("clear");
  // Merged, and its branch deleted on the remote.
  run("git --git-dir ../../remotes/app.git branch -D fix && git fetch -q origin");
  expect(check()).toBe("clear");
});

test("uncommitted and unpushed work keeps the VM, in the checkout and in a worktree", () => {
  const cases: [string, string][] = [
    ["echo x > new-file", "app has changes that are not committed."],
    ["echo x >> .gitignore", "app has changes that are not committed."],
    [commit, "app has commits that are not pushed."],
    [`git switch -qc side && ${commit} && git switch -q main`, "app has commits that are not pushed."],
    [`git switch -q --detach && ${commit}`, "app has commits that are not pushed."],
    [`${worktree} && echo x > new-file`, "fix has changes that are not committed."],
    [`${worktree} && ${commit}`, "app has commits that are not pushed."],
    [`${worktree} && git switch -q --detach && ${commit}`, "app has commits that are not pushed."],
    ["echo x >> .gitignore && git stash -q", "app has stashed changes."],
    ["git tag local", "app has a tag that is not pushed."],
    ["git update-index --assume-unchanged .gitignore && echo x >> .gitignore", "app has files git does not check for changes."],
    [`${commit} && git push -q origin main && git switch -qc side HEAD~1 && echo other > notes && git add notes && git commit -qm other && git push -q origin side && (git merge -q main || true) && git checkout -q --ours notes && git add notes`, "app is in the middle of a merge or rebase."],
  ];
  for (const [change, reason] of cases) {
    const { run, check } = vm();
    run(change);
    expect([change, check()]).toEqual([change, reason]);
  }
});

test("a remote that is this VM, is missing, does not answer, or lost the commits does not count as pushed", () => {
  const local = vm();
  local.run(`git init -q --bare ../../home/.backup.git && git remote add backup ../../home/.backup.git && ${commit} && git push -q backup main`);
  expect(local.check()).toBe("app pushes to this VM itself.");
  const none = vm();
  none.run("git remote remove origin");
  expect(none.check()).toBe("app has no remote, so nothing in it is pushed.");
  const gone = vm();
  gone.run("rm -rf ../../remotes/app.git");
  expect(gone.check()).toBe("app could not be compared with its remote.");
  // Someone force-pushed over the branch since.
  const replaced = vm();
  replaced.run(`git switch -qc fix && ${commit} && git push -q origin fix && git --git-dir ../../remotes/app.git update-ref refs/heads/fix main`);
  expect(replaced.check()).toBe("app has commits that are not pushed.");
});

test("work outside the repository keeps the VM", () => {
  const loose = vm();
  loose.write("workspace/report.md");
  expect(loose.check()).toBe(`report.md in ${loose.workspace} is in no repository.`);
  const home = vm();
  home.write("home/report.md");
  sh(home.dir, "touch -d '1 hour' home/report.md");
  expect(home.check()).toBe("report.md in the home folder is in no repository.");
  const second = vm();
  second.run("git clone -q https://remote.test/app.git ../../home/other", second.app);
  sh(second.dir, "touch -d '1 day ago' home/other");
  expect(second.check()).toBe("clear");
  second.write("home/other/new-file");
  sh(second.dir, "touch -d '1 day ago' home/other");
  expect(second.check()).toBe("other has changes that are not committed.");
  // One T3 or git put somewhere else.
  const elsewhere = vm();
  elsewhere.run("git worktree add -q -b far ../../elsewhere && echo x > ../../elsewhere/new-file");
  expect(elsewhere.check()).toBe("elsewhere has changes that are not committed.");
  const unmarked = vm();
  unmarked.run("rm ../.vmbridge/cloned");
  expect(unmarked.check()).toBe("VM Bridge cannot tell when its repository was cloned.");
});

test("a submodule's own unpushed commit keeps the VM, though its parent is pushed", () => {
  const { dir, run, check } = vm();
  sh(dir, "cp -r remotes/app.git remotes/lib.git");
  run("git submodule add -q https://remote.test/lib.git lib && git commit -qm lib && git push -q origin main");
  expect(check()).toBe("clear");
  run(`cd lib && ${commit} && cd .. && git add lib && git commit -qm bump && git push -q origin main`);
  expect(check()).toBe("lib has commits that are not pushed.");
});

test("an empty answer or a failed command never reads as nothing to lose", async () => {
  const box = (result: object) => ({ provider: "boxd", run: async () => ({ ok: true, exitCode: 0, stdout: "", stderr: "", ...result }) }) as unknown as Box;
  expect(await unsavedWork(box({ stdout: "clear" }))).toBeNull();
  expect(await unsavedWork(box({}))).toBe("VM Bridge could not check it.");
  await expect(unsavedWork(box({ ok: false, exitCode: 1 }))).rejects.toThrow("failed");
});
