import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { killTagged, quote } from "../src/vm/runtime.ts";

/** Every shell this computer has that a VM's `sh` may be: dash on Debian and Ubuntu, bash on Fedora, BusyBox on Alpine. */
const shells = [["sh"], ["dash"], ["bash"], ["bash", "--posix"], ["busybox", "sh"], ["zsh"]].filter(([name]) => Bun.which(name!));

const dir = mkdtempSync(join(tmpdir(), "vmbridge-shell-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const run = (shell: string[], script: string) => Bun.spawnSync([...shell, "-c", script], { cwd: dir, stdin: "ignore", stdout: "pipe", stderr: "pipe" });

const nasty = [
  "",
  " ",
  "it's",
  "'",
  "''",
  "'''\"'\"'",
  "\\",
  "\\'",
  "ends with a backslash\\",
  '"double" and `backticks` and $(touch pwned) and ${HOME} and $PATH',
  "'; touch pwned; echo '",
  "a && touch pwned || touch pwned & touch pwned",
  "* ? [a-z] {a,b} ~ ! # % ^",
  "!! !$ !-1",
  "-n",
  "--",
  "line one\nline two\n\n",
  "\r\n\t\v\f\x07\x1b[31m\x7f",
  "<<EOF\n$HOME\nEOF",
  "%s %d \\n \\x41 \\0101",
  "naïve 日本語 🚀 \u202e",
  "=x a=b",
  "x".repeat(100_000),
];

describe.each(shells)("quoting in %s", (...shell) => {
  test("any text arrives as one unchanged word, and nothing in it runs", () => {
    for (const value of nasty) {
      const result = run(shell, `printf '%s|' ${quote(value)} next`);
      expect(result.stderr.toString()).toBe("");
      expect(result.stdout.toString()).toBe(`${value}|next|`);
    }
    expect(run(shell, "ls -A").stdout.toString()).toBe("");
  });

  // As drivers send a command: a script quoted whole, with quoted words of its own.
  test("text quoted twice is still unchanged one shell further in", () => {
    for (const value of nasty) {
      expect(run(shell, `sh -c ${quote(`printf %s ${quote(value)}`)}`).stdout.toString()).toBe(value);
    }
    expect(run(shell, "ls -A").stdout.toString()).toBe("");
  });
});

describe.skipIf(!Bun.which("timeout") || !Bun.which("pgrep")).each(shells)("killing a command from %s", (...shell) => {
  const alive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };

  /** Starts a command as the SSH and boxd drivers do, and waits for the process IDs of it and its child. */
  async function start(tag: string) {
    const file = join(dir, tag);
    const script = `# ${tag}\nsleep 60 & echo "$$ $!" > ${quote(file)}; wait`;
    const child = Bun.spawn(["timeout", "60s", "sh", "-c", script], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
    const deadline = Date.now() + 5_000;
    while (!(await Bun.file(file).exists()) || !readFileSync(file, "utf8").endsWith("\n")) {
      if (Date.now() > deadline) throw new Error("The command did not start.");
      await Bun.sleep(10);
    }
    return { child, pids: readFileSync(file, "utf8").trim().split(" ").map(Number) };
  }

  test("ends the tagged command and its children, and no other command", async () => {
    const [tag, other] = [`vmbridge-exec-${crypto.randomUUID()}`, `vmbridge-exec-${crypto.randomUUID()}`];
    const [target, bystander] = await Promise.all([start(tag), start(other)]);
    try {
      // Exit 0 also shows that it did not match and kill itself.
      expect(run(shell, killTagged(tag)).exitCode).toBe(0);
      await target.child.exited;
      const deadline = Date.now() + 5_000;
      while (target.pids.some(alive) && Date.now() < deadline) await Bun.sleep(10);
      expect(target.pids.filter(alive)).toEqual([]);
      expect(bystander.pids.filter(alive)).toEqual(bystander.pids);
      // One that already ended is fine.
      expect(run(shell, killTagged(tag)).exitCode).toBe(0);
    } finally {
      run(shell, killTagged(other));
      await bystander.child.exited;
    }
  });
});
