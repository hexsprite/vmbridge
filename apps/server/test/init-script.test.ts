import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Box } from "../src/providers/index.ts";
import { InitScriptFailed, runInitScript } from "../src/vm/init-script.ts";

/** The runner uses Linux's own tools, which macOS lacks. */
const onLinux = test.skipIf(!["setsid", "flock", "pkill"].every((tool) => Bun.which(tool, { PATH: "/usr/bin:/bin" })));

let dir: string;
let env: Record<string, string>;

/** The VM's /workspace, moved into the temporary folder. */
const local = (text: string) => text.replaceAll("/workspace", dir);

/** A VM whose commands run here in bash. Files the program writes are base64, so they are moved into `dir` too. */
const box = {
  run: async (command: string, options: { stdin?: string; signal?: AbortSignal } = {}) => {
    const stdin = local(options.stdin ?? "").replace(
      /(<<'VMBRIDGE_FILE'\n)([A-Za-z0-9+/=\n]*)(VMBRIDGE_FILE)/g,
      (_, start: string, data: string, end: string) => `${start}${Buffer.from(local(Buffer.from(data, "base64").toString())).toString("base64")}\n${end}`,
    );
    const run = Bun.spawn(["bash", "-c", command], { stdin: Buffer.from(stdin), env, stdout: "pipe", stderr: "pipe", signal: options.signal, killSignal: "SIGKILL" });
    const [stdout, stderr, exitCode] = await Promise.all([new Response(run.stdout).text(), new Response(run.stderr).text(), run.exited]);
    return { ok: exitCode === 0, exitCode, stdout, stderr, output: stdout + stderr };
  },
} as unknown as Box;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "vmbridge-init-"));
  env = { PATH: "/usr/bin:/bin", HOME: join(dir, "home"), GH_TOKEN: "ghp_secret", MY_KEY: "secret" };
  mkdirSync(env.HOME!);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const repo = "acme/app";
const home = (name: string) => join(dir, "home", name);

onLinux("runs once per VM, without the VM's sign-ins, and again only when the script changed", async () => {
  const script = "env > ~/seen\necho run >> ~/runs";
  let starts = 0;
  const run = (text: string, name = repo) => runInitScript(box, { repo: name, script: text }, () => starts++);
  await run(script);
  const seen = readFileSync(home("seen"), "utf8");
  expect(seen).not.toContain("secret");
  expect(seen).toContain(`${dir}/.vmbridge/node/bin`);
  expect(seen).toMatch(/^PATH=.*\/home\/\.local\/bin$/m);
  await run(script);
  expect(starts).toBe(1);

  await run(`${script}\n# more`);
  // Another repository's script on the same VM has its own record.
  await run(script, "acme/web");
  expect(starts).toBe(3);
  expect(readFileSync(home("runs"), "utf8")).toBe("run\nrun\nrun\n");
});

onLinux("a script that fails stops there, says why, and runs again next time", async () => {
  const init = { repo, script: "echo installing\necho 'E: Unable to locate package nope' >&2\nfalse\ntouch ~/after" };
  const missing = await runInitScript(box, { repo: "acme/web", script: "true\nnope" }).catch((cause: unknown) => cause);
  expect((missing as Error).message).toBe("The setup script failed (exit 127): line 2: nope: command not found");
  const error = await runInitScript(box, init).catch((cause: unknown) => cause);
  expect(error).toBeInstanceOf(InitScriptFailed);
  expect((error as Error).message.split("\n")).toEqual(["The setup script failed (exit 1): E: Unable to locate package nope", "installing"]);
  expect(existsSync(home("after"))).toBe(false);
  let started = false;
  await runInitScript(box, init, () => (started = true)).catch(() => {});
  expect(started).toBe(true);
});

onLinux("what it installs is for every user, not only the one that made it", async () => {
  await runInitScript(box, { repo, script: "echo '#!/bin/sh' > ~/tool\nchmod +x ~/tool\nmkdir ~/tools" });
  expect([home("tool"), home("tools")].map((path) => (statSync(path).mode & 0o777).toString(8))).toEqual(["755", "755"]);
});

onLinux("no command waits for the script to end, as providers cut long ones short", async () => {
  // It ends only once VM Bridge got its answer to starting it.
  await runInitScript(box, { repo, script: "until [ -f ~/go ]; do sleep 0.1; done" }, () => writeFileSync(home("go"), ""));
});

onLinux("stopping it, or running too long, ends the script and what it started", async () => {
  const script = "sleep 300 & echo $! > ~/child\ntouch ~/up\nwait";
  const alive = () => Bun.spawnSync(["kill", "-0", readFileSync(home("child"), "utf8").trim()]).success;
  const up = async () => {
    for (let i = 0; i < 100 && !existsSync(home("up")); i++) await Bun.sleep(20);
  };
  const controller = new AbortController();
  const running = runInitScript(box, { repo, script }, () => void up().then(() => controller.abort()), controller.signal);
  await expect(running).rejects.toThrow("aborted");
  // A killed process stays listed until the system clears it up, a moment later.
  for (let i = 0; i < 50 && alive(); i++) await Bun.sleep(20);
  expect(alive()).toBe(false);

  // The next one does not wait for it.
  await expect(runInitScript(box, { repo, script: "sleep 300" }, undefined, undefined, 0)).rejects.toThrow("The setup script took longer than 0 minutes.");
});

onLinux("one cancelled just as it starts is stopped too", async () => {
  const controller = new AbortController();
  const late = {
    run: async (command: string, options: { stdin?: string; signal?: AbortSignal } = {}) => {
      // Cancelled after the VM started it, before VM Bridge has the answer.
      const answer = await box.run(command, { stdin: options.stdin } as never);
      if (options.stdin?.includes("echo started")) controller.abort();
      return answer;
    },
  } as unknown as Box;
  await expect(runInitScript(late, { repo, script: "sleep 300" }, undefined, controller.signal)).rejects.toThrow("aborted");
  // Every process of it names the VM's folder, which is this test's own.
  const left = () => Bun.spawnSync(["pgrep", "-f", `${dir}/.vmbridge/init`]).stdout.toString();
  for (let i = 0; i < 50 && left(); i++) await Bun.sleep(20);
  expect(left()).toBe("");
});

onLinux("two scripts on one VM run one after the other", async () => {
  const script = "[ ! -f ~/busy ]\ntouch ~/busy\nsleep 0.5\nrm ~/busy";
  await Promise.all([runInitScript(box, { repo, script }), runInitScript(box, { repo: "acme/web", script })]);
});

onLinux("sudo works where the VM's user is root and the image has none", async () => {
  const bin = join(dir, "bin");
  mkdirSync(bin);
  for (const tool of ["bash", "sh", "cat", "mkdir", "chmod", "rm", "mv", "sleep", "seq", "env", "tail", "base64", "mktemp", "setsid", "nohup", "flock", "pkill", "echo"]) {
    symlinkSync(Bun.which(tool, { PATH: "/usr/bin:/bin" })!, join(bin, tool));
  }
  writeFileSync(join(bin, "id"), '#!/bin/sh\n[ "$1" = -u ] && echo 0 || echo root\n');
  chmodSync(join(bin, "id"), 0o755);
  // Stands in for switching users, which only root can: says who, then runs the command.
  writeFileSync(join(bin, "runuser"), '#!/bin/sh\necho "as $2"\nwhile [ "$1" != -- ]; do shift; done\nshift\nexec "$@"\n');
  chmodSync(join(bin, "runuser"), 0o755);
  env.PATH = bin;
  await runInitScript(box, { repo, script: "sudo -n -E TOOL=apt sh -c 'echo $TOOL' > ~/out\nsudo -u postgres -- echo hi >> ~/out\nsudo -u root echo same >> ~/out\nsh -c 'sudo echo nested' >> ~/out" });
  expect(readFileSync(home("out"), "utf8")).toBe("apt\nas postgres\nhi\nsame\nnested\n");
});
