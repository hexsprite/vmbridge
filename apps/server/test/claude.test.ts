import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { portableClaudeSettings } from "@vmbridge/contracts";
import { claudeAgent } from "../src/gateway/claude-launch.ts";
import type { Hub } from "../src/gateway/hub.ts";
import type { Box } from "../src/providers/index.ts";
import { claudeBusy, claudeMarker, firstRunScript, forgetClaude, prepareClaude } from "../src/vm/claude.ts";

let dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  dirs = [];
});

const worktree = "/workspace/.worktrees/app/ab12cd34";

/** A folder as a VM's disk, with a /proc of its own. VM Bridge's programs run on it with this machine's bash and node. */
function vm() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "vmb-claude-")));
  dirs.push(dir);
  const at = (path: string) => path.replace(/^\/(?=workspace|proc)/, `${dir}/`);
  const here = (text: string) =>
    text.replaceAll("projects/-workspace", `projects/${conversations("/workspace")}`).replaceAll("/workspace", at("/workspace")).replaceAll(" /proc ", ` ${at("/proc")} `);
  /** Where Claude Code keeps a folder's conversations. */
  const conversations = (path: string) => at(path).replace(/[^a-zA-Z0-9]/g, "-");
  const files = (program: string) =>
    program.replace(/^(put '[^']+' <<'VMBRIDGE_FILE'\n)([^]*?)VMBRIDGE_FILE$/gm, (_, head: string, data: string) => `${head}${Buffer.from(here(Buffer.from(data, "base64").toString())).toString("base64")}\nVMBRIDGE_FILE`);
  const box = {
    run: async (_command: string, { stdin }: { stdin: string }) => {
      const child = Bun.spawn(["bash", "-s"], { stdin: new Blob([here(files(stdin))]), stdout: "pipe", stderr: "pipe" });
      const [stdout, stderr] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
      await child.exited;
      return { ok: child.exitCode === 0, exitCode: child.exitCode, stdout, stderr };
    },
  } as unknown as Box;
  const write = (path: string, text: string) => {
    mkdirSync(join(at(path), ".."), { recursive: true });
    writeFileSync(at(path), text);
  };
  const config = "/workspace/.vmbridge/claude";
  write("/workspace/.vmbridge/env", `export CLAUDE_CONFIG_DIR=${at(config)}\n`);
  mkdirSync(at(worktree), { recursive: true });
  const folder = "/workspace/.vmbridge/claude-terminals/app/ab12cd34";
  return {
    at,
    conversations,
    box,
    write,
    folder,
    config,
    read: (path: string) => readFileSync(at(path), "utf8"),
    /** Claude Code running in the worktree's terminal, as the VM's /proc and Claude Code's own session file show it. */
    open(pid: number, session: object | null) {
      write(`${folder}/pid`, `${pid}\n`);
      write(`/proc/${pid}/environ`, `HOME=/root\0VMBRIDGE_CLAUDE=${at(folder)}\0`);
      if (session) write(`${config}/sessions/${pid}.json`, JSON.stringify({ pid, ...session }));
    },
  };
}

describe("the settings Claude Code takes along", () => {
  const portable = {
    model: "opus[1m]",
    effortLevel: "high",
    theme: "dark-daltonized",
    editorMode: "vim",
    language: "français",
    alwaysThinkingEnabled: true,
    modelSettings: { "claude-model": { effortLevel: "low", autoCompactWindow: "auto" } },
    permissions: { defaultMode: "plan" },
  };

  test("are only the ones that hold on another machine", () => {
    expect(
      portableClaudeSettings({
        ...portable,
        permissions: { defaultMode: "plan", allow: ["Bash(rm:*)"], additionalDirectories: ["/Users/me"] },
        modelSettings: { "claude-model": { effortLevel: "low", autoCompactWindow: "auto", other: 1 }, "../x": { effortLevel: "low" } },
        env: { ANTHROPIC_API_KEY: "secret" },
        apiKeyHelper: "/bin/key",
        hooks: { Stop: [{ hooks: [{ type: "command", command: "say done" }] }] },
        statusLine: { type: "command", command: "x" },
        mcpServers: { a: { command: "x" } },
        enabledPlugins: { "a@b": true },
        somethingNew: true,
      }),
    ).toEqual(portable);
  });

  test("drop values Claude Code would not take or that name something on the user's machine", () => {
    const wrong = {
      model: "/Users/me/model",
      effortLevel: "max; rm -rf /",
      theme: "custom:mine",
      outputStyle: "my-style",
      language: "$(whoami)",
      verbose: "yes",
      autoCompactWindow: 5,
      permissions: { defaultMode: "dontAsk" },
    };
    expect(portableClaudeSettings(wrong)).toEqual({});
    for (const notSettings of [null, "text", 5, ["model"], { constructor: "x", permissions: [], modelSettings: "x" }]) expect(portableClaudeSettings(notSettings)).toEqual({});
  });
});

describe("starting Claude Code on a VM", () => {
  test("checks the settings again, answers the first-run questions and names the terminal", async () => {
    const { at, box, config, folder, read, write } = vm();
    write(`${config}/.claude.json`, JSON.stringify({ userID: "u", projects: { "/other": { cost: 1 }, [at(worktree)]: { cost: 2 } } }));
    const hub = { fleet: { machine: async () => box }, out: (value: unknown) => value } as unknown as Hub;
    const address = await claudeAgent(hub).address({ projectId: "p1", vmId: "vm1", name: "ab12cd34", directory: worktree, settings: { model: "opus", env: { A: "b" }, hooks: {} } });
    expect(address).toEqual({
      path: "/ws",
      password: "",
      terminal: { threadId: "vmbridge-claude-p1-ab12cd34", terminalId: "claude", cwd: worktree, command: `exec bash '${folder}/start.sh'`, marker: claudeMarker, pid: null },
    });
    expect(JSON.parse(read(`${folder}/settings.json`))).toEqual({ model: "opus" });
    expect(JSON.parse(read(`${config}/.claude.json`))).toEqual({
      userID: "u",
      hasCompletedOnboarding: true,
      projects: { "/other": { cost: 1 }, [at(worktree)]: { cost: 2, hasTrustDialogAccepted: true } },
    });
    // T3's threads on the VM read this one.
    expect(existsSync(at(`${config}/settings.json`))).toBe(false);
  });

  test("starts it in the worktree with those settings, and goes on with the last conversation when there is one", async () => {
    const { at, box, config, conversations, folder, write } = vm();
    await prepareClaude(box, worktree, { model: "opus" });
    write("/workspace/bin/claude", '#!/bin/bash\nprintf "%s|" "$PWD" "$VMBRIDGE_CLAUDE" "$$" "color:$NO_COLOR$CI" "$@"\n');
    Bun.spawnSync(["chmod", "+x", at("/workspace/bin/claude")]);
    const start = () => {
      const child = Bun.spawnSync(["bash", at(`${folder}/start.sh`)], { env: { PATH: `${at("/workspace/bin")}:${process.env.PATH}`, NO_COLOR: "1", CI: "1" } });
      const [before, after] = child.stdout.toString().split(claudeMarker);
      expect(before).toBe("");
      const [cwd, inherited, pid, color, ...args] = after!.split("|").slice(0, -1);
      expect([cwd, inherited]).toEqual([at(worktree), at(folder)]);
      // Either of these would have Claude Code draw without color.
      expect(color).toBe("color:");
      expect(readFileSync(at(`${folder}/pid`), "utf8").trim()).toBe(pid!);
      return args;
    };
    const settings = ["--settings", at(`${folder}/settings.json`)];
    expect(start()).toEqual(settings);
    write(`${config}/projects/${conversations(worktree)}/0001.jsonl`, "{}\n");
    expect(start()).toEqual([...settings, "--continue"]);
  });

  test("finds the one still running and has it draw its screen again", async () => {
    const { at, box, open } = vm();
    // Says when it is asked to go on.
    const child = Bun.spawn(["bash", "-c", "trap 'echo asked; exit' CONT; echo ready; while :; do sleep 0.02; done"], { stdout: "pipe" });
    const output = child.stdout.getReader();
    await output.read();
    open(child.pid, { status: "idle" });
    expect(await prepareClaude(box, worktree, {})).toBe(child.pid);
    expect(new TextDecoder().decode((await output.read()).value)).toBe("asked\n");
    // The same process ID, but some other program's by now.
    writeFileSync(at(`/proc/${child.pid}/environ`), "HOME=/root\0");
    expect(await prepareClaude(box, worktree, {})).toBeNull();
  });
});

describe("Claude Code's state file", () => {
  const answer = (path: string, name: string) => Bun.spawn(["node", "-e", firstRunScript, path, name], { stderr: "pipe" });
  const file = (text?: string) => {
    const path = join(vm().at("/workspace"), ".claude.json");
    if (text !== undefined) writeFileSync(path, text);
    return path;
  };

  test("keeps every change when several write it at once under its lock", async () => {
    const path = file(JSON.stringify({ count: 0 }));
    // Another Claude Code, which takes the same lock for each of its own changes.
    const other = Bun.spawn(["node", "-e", `const fs = require("fs"), path = process.argv[1], lock = path + ".lock";
for (let done = 0; done < 60; ) {
  try { fs.mkdirSync(lock); } catch { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2); continue; }
  const state = JSON.parse(fs.readFileSync(path, "utf8"));
  state.count++;
  fs.writeFileSync(path, JSON.stringify(state));
  fs.rmdirSync(lock);
  done++;
}`, path]);
    const names = Array.from({ length: 6 }, (_, index) => `/workspace/${index}`);
    const codes = await Promise.all([other, ...names.map((name) => answer(path, name))].map((child) => child.exited));
    expect(codes).toEqual(Array(7).fill(0));
    const state = JSON.parse(readFileSync(path, "utf8")) as { count: number; projects: object };
    expect(state.count).toBe(60);
    expect(Object.keys(state.projects).sort()).toEqual(names);
    expect(readdirSync(join(path, "..")).filter((name) => name.startsWith(".claude.json"))).toEqual([".claude.json"]);
  });

  test("takes over a lock left behind, and leaves a file it cannot read as it is", async () => {
    const path = file();
    mkdirSync(`${path}.lock`);
    utimesSync(`${path}.lock`, new Date(0), new Date(0));
    expect(await answer(path, "/a").exited).toBe(0);
    expect(JSON.parse(readFileSync(path, "utf8"))).toMatchObject({ hasCompletedOnboarding: true, projects: { "/a": { hasTrustDialogAccepted: true } } });
    const broken = file('{"half');
    expect(await answer(broken, "/a").exited).not.toBe(0);
    expect(readFileSync(broken, "utf8")).toBe('{"half');
    expect(existsSync(`${broken}.lock`)).toBe(false);
  });
});

describe("whether Claude Code is working", () => {
  const cases: [string, object | null, boolean][] = [
    ["at its prompt", { status: "idle" }, false],
    ["in a turn", { status: "busy" }, true],
    ["with a command left in the background", { status: "shell" }, true],
    ["at a permission question", { status: "waiting", waitingFor: "permission prompt" }, true],
    ["in a menu", { status: "waiting", waitingFor: "dialog open" }, false],
    ["with a status VM Bridge does not know", { status: "dreaming" }, true],
    ["with no session file, as while it starts", null, true],
  ];
  for (const [name, session, busy] of cases) {
    test(`${busy ? "counts" : "does not count"} ${name}`, async () => {
      const { box, open } = vm();
      open(4242, session);
      expect(await claudeBusy(box)).toBe(busy);
    });
  }

  test("counts a menu over a command that still runs, but not over one that ended", async () => {
    const { box, open, write } = vm();
    open(4242, { status: "waiting", waitingFor: "dialog open" });
    write("/proc/4300/stat", "4300 (npm (dev)) S 4242 4300");
    expect(await claudeBusy(box)).toBe(true);
    write("/proc/4300/stat", "4300 (npm (dev)) Z 4242 4300");
    expect(await claudeBusy(box)).toBe(false);
  });

  test("looks only at Claude Code in vb's terminals that still runs", async () => {
    const { at, box, open, write } = vm();
    expect(await claudeBusy(box)).toBe(false);
    // One of T3's own threads, which T3 reports itself.
    write("/workspace/.vmbridge/claude/sessions/77.json", JSON.stringify({ status: "busy" }));
    open(4242, { status: "busy" });
    rmSync(at("/proc/4242"), { recursive: true });
    expect(await claudeBusy(box)).toBe(false);
  });

  test("keeps what an open one started from, and forgets it once it ended", async () => {
    const { at, box, folder, open } = vm();
    open(4242, { status: "idle" });
    expect(await forgetClaude(box, worktree, 100)).toBe(false);
    expect(existsSync(at(folder))).toBe(true);
    rmSync(at("/proc/4242"), { recursive: true });
    expect(await forgetClaude(box, worktree)).toBe(true);
    expect(existsSync(at(folder))).toBe(false);
  });
});
