import { expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Box } from "../src/providers/index.ts";
import { put, runProgram, writes } from "../src/vm/runtime.ts";

test("on Daytona a program goes up as a private file, never in a command line, and is gone once it runs", async () => {
  const commands: string[] = [];
  const written: string[] = [];
  // Runs here, as the VM would: files land on this machine's disk and commands in a real bash.
  const box = {
    provider: "daytona",
    files: {
      write: async (path: string, text: string, options: { mode: number }) => {
        writeFileSync(path, text);
        chmodSync(path, options.mode);
        written.push(path);
      },
    },
    run: async (command: string, options: { stdin?: string } = {}) => {
      commands.push(command);
      expect(options.stdin).toBeUndefined();
      const result = Bun.spawnSync(["bash", "-c", command], { stdout: "pipe", stderr: "pipe" });
      return { ok: result.success, exitCode: result.exitCode, stdout: result.stdout.toString(), stderr: result.stderr.toString() };
    },
  } as unknown as Box;

  expect(await runProgram(box, "secret=sk_very_secret\necho ${#secret}", "Test")).toBe("14\n");
  expect(commands.join("\n")).not.toContain("sk_very_secret");
  expect(existsSync(written[0]!)).toBe(false);
});

test("cancelling a Daytona upload removes the private program without executing it", async () => {
  const controller = new AbortController();
  const commands: string[] = [];
  let uploaded = "";
  const box = {
    provider: "daytona",
    files: {
      write: async (path: string) => {
        uploaded = path;
        controller.abort();
      },
    },
    run: async (command: string) => {
      commands.push(command);
      return { ok: true };
    },
  } as unknown as Box;
  await expect(runProgram(box, "echo private", "Test", 10_000, controller.signal)).rejects.toBe(controller.signal.reason);
  expect(uploaded).toStartWith("/tmp/.vmbridge-program-");
  expect(commands).toEqual([`rm -f ${uploaded}`]);
});

// Boat restoring a VM's disk after a resume on another machine can lose a file made under a name its last snapshot
// recorded as deleted, which a temporary name reused on every wake always is.
test("put writes through a temporary file with a new name every time, and leaves none behind", () => {
  const dir = mkdtempSync(join(tmpdir(), "vmbridge-put-"));
  try {
    const file = join(dir, "env");
    const renames = join(dir, "..", `${dir.split("/").at(-1)}.renames`);
    const program = (text: string) => [put, `mv() { echo "$2" >> ${renames}; command mv "$@"; }`, writes({ [file]: text })].join("\n");
    for (const text of ["first", "second"]) expect(Bun.spawnSync(["bash", "-c", program(text)]).exitCode).toBe(0);
    expect(readFileSync(file, "utf8")).toBe("second");
    const temps = readFileSync(renames, "utf8").trim().split("\n");
    expect(temps).toHaveLength(2);
    expect(temps[0]).not.toBe(temps[1]);
    rmSync(renames);

    // A write that fails takes its temporary file with it.
    expect(Bun.spawnSync(["bash", "-c", `${put}\nbase64() { return 1; }\nput ${file} < /dev/null`]).exitCode).not.toBe(0);
    expect(readdirSync(dir)).toEqual(["env"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
