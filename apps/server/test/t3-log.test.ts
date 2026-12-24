import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSandbox } from "@opencoredev/sandbox-sdk";
import { memory } from "@opencoredev/sandbox-sdk/memory";
import type { Box } from "../src/providers/index.ts";
import { root } from "../src/vm/runtime.ts";
import { logPath, readT3Log, withoutSecrets } from "../src/vm/t3-log.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A VM whose commands run in a real bash here, with its log and VM Bridge's folder in a folder of their own. */
function vmWith(records: string | null) {
  const dir = mkdtempSync(join(tmpdir(), "vmbridge-t3-log-"));
  dirs.push(dir);
  if (records !== null) writeFileSync(join(dir, "out.log"), records);
  const here = (text: string) => text.replaceAll(logPath, join(dir, "out.log")).replaceAll(root, dir);
  const printed: string[] = [];
  const modes: number[] = [];
  const box = {
    run: async (command: string) => {
      const result = Bun.spawnSync(["bash", "-c", here(command)], { stdout: "pipe", stderr: "pipe" });
      printed.push(result.stdout.toString() + result.stderr.toString());
      return { ok: result.success, exitCode: result.exitCode, stdout: result.stdout.toString(), stderr: result.stderr.toString(), output: "" };
    },
    files: {
      read: async (path: string) => {
        modes.push(statSync(here(path)).mode & 0o777);
        return Bun.file(here(path)).text();
      },
    },
  } as unknown as Box;
  return { box, dir, printed, modes };
}

test("reads the log where the SDK writes it, as the SDK writes it", async () => {
  const long = "x".repeat(9_000);
  const sdk = await createSandbox(
    memory({
      handlers: {
        t3: ({ stdout, stderr }) => {
          stdout(`Listening\n${long}\n`);
          stderr("A warning\n");
          return 0;
        },
      },
    }),
  );
  await sdk.start("t3", { name: "t3" });
  await sdk.process("t3").wait();
  const { box } = vmWith(await sdk.files.read(logPath));
  expect((await readT3Log(box, [])).split("\n").sort()).toEqual(["A warning", "Listening", long].sort());
});

test("gives the last 200 lines, and leaves nothing behind or in a command's output", async () => {
  const { box, dir, printed, modes } = vmWith(Array.from({ length: 1_000 }, (_, i) => `Oline ${i} \x1b[32mgreen\x1b[0m\n`).join(""));
  const lines = (await readT3Log(box, [])).split("\n");
  expect(lines).toHaveLength(200);
  expect([lines[0], lines.at(-1)]).toEqual(["line 800 green", "line 999 green"]);
  expect(printed.join("")).toBe("");
  expect(modes).toEqual([0o600]);
  expect(readdirSync(dir)).toEqual(["out.log"]);
});

test("a VM without a log has an empty one", async () => {
  const { box, dir } = vmWith(null);
  expect(await readT3Log(box, [])).toBe("");
  expect(existsSync(join(dir, "out.log"))).toBe(false);
});

test("hides secrets it was told of in every form they are printed, longest first, and leaves short settings", () => {
  const secrets = ["hunter2hunter2", "hunter2hunter2-and-more", "p@ss word/1", 'quote"d-value', "line one secret\nline two secret", "true"];
  const text = [
    "a hunter2hunter2-and-more b hunter2hunter2 c",
    `url ${encodeURIComponent("p@ss word/1")}`,
    `json ${JSON.stringify({ v: 'quote"d-value' })}`,
    "file line two secret",
    "verbose: true",
  ].join("\n");
  expect(withoutSecrets(text, secrets).split("\n")).toEqual(["a [hidden] b [hidden] c", "url [hidden]", 'json {"v":"[hidden]"}', "file [hidden]", "verbose: true"]);
});

test("hides what looks like a secret, such as the pairing link T3 prints, and keeps the rest of the line", () => {
  // Put together here, so no scanner takes this file for one that leaks them.
  const github = ["ghp", "abcdefghij0123456789"].join("_");
  const jwt = ["eyJhbGciOiJIUzI1NiJ9", "eyJzdWIiOiIxIn0", "c2lnbmF0dXJl"].join(".");
  const cases: Record<string, string> = {
    "Open http://localhost:3773/pair#token=ABC123DEF456 to pair": "Open http://localhost:3773/pair#token=[hidden] to pair",
    "GET /ws?ticket=abc123&thread=t1 200": "GET /ws?ticket=[hidden]&thread=t1 200",
    "authorization: Bearer abcdef123456": "authorization: Bearer [hidden]",
    '{"apiKey":"abc123","model":"example"}': '{"apiKey":"[hidden]","model":"example"}',
    "DB_PASSWORD=letmein npm start": "DB_PASSWORD=[hidden] npm start",
    "cloning https://user:pass@example.com/a.git": "cloning https://[hidden]@example.com/a.git",
    [`push with ${github} failed`]: "push with [hidden] failed",
    [`session ${jwt} expired`]: "session [hidden] expired",
    "-----BEGIN RSA PRIVATE KEY-----\nMIIE\n-----END RSA PRIVATE KEY-----\nnext": "[hidden]\nnext",
    // Ordinary lines stay whole.
    "Listening on http://0.0.0.0:3773 in 812 ms": "Listening on http://0.0.0.0:3773 in 812 ms",
    "Error: ENOENT, open '/workspace/app/package.json'": "Error: ENOENT, open '/workspace/app/package.json'",
  };
  for (const [line, shown] of Object.entries(cases)) expect(withoutSecrets(line, [])).toBe(shown);
});
