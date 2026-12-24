// A folder that stands in for a VM's disk, for agents that run in its terminals.
import { afterEach } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Box } from "../src/providers/index.ts";
import type { TerminalProgram } from "../src/vm/terminal-programs.ts";

let dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  dirs = [];
});

export const worktree = "/workspace/.worktrees/app/ab12cd34";

/** It has a /proc and /etc/grok of its own. VM Bridge's programs run on it with this machine's bash and node. */
export function vm({ kind }: Pick<TerminalProgram, "kind">) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "vmb-agent-")));
  dirs.push(dir);
  const at = (path: string) => path.replace(/^\/(?=workspace|proc|etc)/, `${dir}/`);
  const here = (text: string) =>
    text.replaceAll("projects/-workspace", `projects/${conversations("/workspace")}`).replaceAll("/workspace", at("/workspace")).replaceAll("/etc/grok", at("/etc/grok")).replace(/ \/proc(?=\s)/g, ` ${at("/proc")}`);
  /** Where Claude Code keeps a folder's conversations. */
  const conversations = (path: string) => at(path).replace(/[^a-zA-Z0-9]/g, "-");
  const files = (program: string) =>
    program.replace(/^(put '[^']+' <<'VMBRIDGE_FILE'\n)([^]*?)VMBRIDGE_FILE$/gm, (_, head: string, data: string) => `${head}${Buffer.from(here(Buffer.from(data, "base64").toString())).toString("base64")}\nVMBRIDGE_FILE`);
  const box = {
    run: async (_command: string, { stdin }: { stdin: string }) => {
      const child = Bun.spawn(["bash", "-s"], { env: { ...process.env, PATH: `${at("/workspace/bin")}:${process.env.PATH}` }, stdin: new Blob([here(files(stdin))]), stdout: "pipe", stderr: "pipe" });
      const [stdout, stderr] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
      await child.exited;
      return { ok: child.exitCode === 0, exitCode: child.exitCode, stdout, stderr };
    },
  } as unknown as Box;
  const write = (path: string, text: string, mode = 0o600) => {
    mkdirSync(join(at(path), ".."), { recursive: true });
    writeFileSync(at(path), text, { mode });
  };
  write("/workspace/.vmbridge/env", `export CLAUDE_CONFIG_DIR=${at("/workspace/.vmbridge/claude")} CODEX_HOME=${at("/workspace/.vmbridge/codex")}\n`);
  mkdirSync(at(worktree), { recursive: true });
  const folder = `/workspace/.vmbridge/${kind}-terminals/app/ab12cd34`;
  return {
    at,
    conversations,
    box,
    write,
    folder,
    read: (path: string) => readFileSync(at(path), "utf8"),
    /** The agent running in the worktree's terminal, as the VM's /proc shows it. */
    open(pid: number) {
      write(`${folder}/pid`, `${pid}\n`);
      write(`/proc/${pid}/environ`, `HOME=/root\0VMBRIDGE_${kind.toUpperCase()}=${at(folder)}\0`);
    },
    /** A program some other process started. */
    child: (pid: number, parent: number, group: number, state = "S") => write(`/proc/${pid}/stat`, `${pid} (npm (dev)) ${state} ${parent} ${group}`),
  };
}
