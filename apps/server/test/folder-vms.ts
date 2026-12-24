import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Box } from "../src/providers/index.ts";
import { opencodePort } from "../src/vm/opencode.ts";
import { t3Port } from "../src/vm/runtime.ts";

/** A port nothing listens on now. */
export function freePort() {
  const probe = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() });
  const { port } = probe;
  probe.stop(true);
  return port!;
}

/** What a VM has to itself. Here each VM's are inside its own folder. */
const ownFolders = /(?<![\w./-])\/(workspace|tmp\/\.vmbridge)/g;

/**
 * A VM that is a folder on this computer: what it is told to run really runs, in Bash, with the VM's folders and ports
 * moved to its own. Nothing outside `home` may be reached, so a program naming a VM's folder any other way fails.
 */
export function folderBox(id: string, home: string, options: { port?: number; bin?: string } = {}) {
  const port = options.port ?? freePort();
  const opencode = freePort();
  mkdirSync(join(home, "workspace/.vmbridge"), { recursive: true });
  mkdirSync(join(home, "tmp"), { recursive: true });
  mkdirSync(join(home, "home"), { recursive: true });
  if (!existsSync(join(home, "workspace/.vmbridge/env"))) writeFileSync(join(home, "workspace/.vmbridge/env"), "");

  const local = (text: string) =>
    text
      .replace(ownFolders, `${home}/$1`)
      .replaceAll(`127.0.0.1:${t3Port}`, `127.0.0.1:${port}`)
      .replaceAll(`--port ${t3Port}`, `--port ${port}`)
      .replaceAll(`"port":${t3Port}`, `"port":${port}`)
      // Only the whole number: a move's random token can have the same digits in it.
      .replace(new RegExp(`\\b${opencodePort}\\b`, "g"), String(opencode));
  // Files go up as base64 in a program, out of reach of the line above.
  const program = (text: string) =>
    local(text).replace(/(<<'VMBRIDGE_FILE'\n)([A-Za-z0-9+/=\n]*)(VMBRIDGE_FILE)/g, (_, start: string, data: string, end: string) => {
      const file = local(Buffer.from(data, "base64").toString());
      return `${start}${Buffer.from(file).toString("base64")}\n${end}`;
    });
  // Only what a new machine would have: no agent sign-ins or VM Bridge variables of this computer.
  const env = { PATH: `${options.bin ? `${options.bin}:` : ""}${process.env.PATH}`, HOME: join(home, "home"), GIT_CONFIG_NOSYSTEM: "1" };

  const run = async (command: string, { stdin = "", timeoutMs = 60_000, signal }: { stdin?: string; timeoutMs?: number; signal?: AbortSignal } = {}) => {
    const child = Bun.spawn(["bash", "-c", local(command)], { cwd: join(home, "workspace"), env, stdin: Buffer.from(program(stdin)), stdout: "pipe", stderr: "pipe", signal, timeout: timeoutMs });
    const [stdout, stderr, exitCode] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    return { ok: exitCode === 0, exitCode, stdout, stderr, output: stdout + stderr };
  };
  const box = {
    id,
    provider: "folder",
    run,
    preview: async () => ({ url: `http://127.0.0.1:${port}` }),
    files: {
      read: async (path: string) => readFileSync(local(path), "utf8"),
      write: async (written: Record<string, string>) => {
        for (const [path, text] of Object.entries(written)) {
          mkdirSync(dirname(local(path)), { recursive: true });
          writeFileSync(local(path), text);
        }
      },
    },
  };
  return { box: box as unknown as Box, home, port, env, path: (path: string) => join(home, path) };
}
