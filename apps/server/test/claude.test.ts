import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { portableClaudeSettings } from "@vmbridge/contracts";
import type { Hub } from "../src/gateway/hub.ts";
import { terminalAgents } from "../src/gateway/terminal-launch.ts";
import { claude, firstRunScript } from "../src/vm/claude.ts";
import { forgetProgram, markerOf, prepareProgram, programsBusy } from "../src/vm/terminal-programs.ts";
import { vm, worktree } from "./terminal-vm.ts";

const config = "/workspace/.vmbridge/claude";

/** The VM, with Claude Code running in the worktree's terminal once it opens, as its own session file shows it. */
function claudeVm() {
  const made = vm(claude);
  return {
    ...made,
    open(pid: number, session: object | null) {
      made.open(pid);
      if (session) made.write(`${config}/sessions/${pid}.json`, JSON.stringify({ pid, ...session }));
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
    const { at, box, folder, read, write } = claudeVm();
    write(`${config}/.claude.json`, JSON.stringify({ userID: "u", projects: { "/other": { cost: 1 }, [at(worktree)]: { cost: 2 } } }));
    const hub = { fleet: { machine: async () => box }, out: (value: unknown) => value } as unknown as Hub;
    const address = await terminalAgents(hub).claude!.address({ projectId: "p1", vmId: "vm1", name: "ab12cd34", directory: worktree, clientId: "mac", settings: { model: "opus", env: { A: "b" }, hooks: {} } });
    expect(address).toEqual({
      path: "/ws",
      password: "",
      terminal: { threadId: "vmbridge-claude-p1-ab12cd34", terminalId: "claude", cwd: worktree, command: `exec bash '${folder}/start.sh'`, marker: markerOf(claude), pid: null },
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
    const { at, box, conversations, folder, write } = claudeVm();
    await prepareProgram(box, claude, worktree, { model: "opus" });
    write("/workspace/bin/claude", '#!/bin/bash\nprintf "%s|" "$PWD" "$VMBRIDGE_CLAUDE" "$$" "color:$NO_COLOR$CI" "$@"\n', 0o700);
    const start = () => {
      const child = Bun.spawnSync(["bash", at(`${folder}/start.sh`)], { env: { PATH: `${at("/workspace/bin")}:${process.env.PATH}`, NO_COLOR: "1", CI: "1" } });
      const [before, after] = child.stdout.toString().split(markerOf(claude));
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
    const { at, box, open } = claudeVm();
    // Says when it is asked to go on.
    const child = Bun.spawn(["bash", "-c", "trap 'echo asked; exit' CONT; echo ready; while :; do sleep 0.02; done"], { stdout: "pipe" });
    const output = child.stdout.getReader();
    await output.read();
    open(child.pid, { status: "idle" });
    expect(await prepareProgram(box, claude, worktree, {})).toBe(child.pid);
    expect(new TextDecoder().decode((await output.read()).value)).toBe("asked\n");
    // The same process ID, but some other program's by now.
    writeFileSync(at(`/proc/${child.pid}/environ`), "HOME=/root\0");
    expect(await prepareProgram(box, claude, worktree, {})).toBeNull();
  });
});

describe("Claude Code's state file", () => {
  const answer = (path: string, name: string) => Bun.spawn(["node", "-e", firstRunScript, path, name], { stderr: "pipe" });
  const file = (text?: string) => {
    const path = join(claudeVm().at("/workspace"), ".claude.json");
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
      const { box, open } = claudeVm();
      open(4242, session);
      expect(await programsBusy(box)).toBe(busy);
    });
  }

  test("counts a menu over a command that still runs, but not over one that ended", async () => {
    const { box, child, open } = claudeVm();
    open(4242, { status: "waiting", waitingFor: "dialog open" });
    child(4300, 4242, 4300);
    expect(await programsBusy(box)).toBe(true);
    child(4300, 4242, 4300, "Z");
    expect(await programsBusy(box)).toBe(false);
  });

  test("looks only at Claude Code in vb's terminals that still runs", async () => {
    const { at, box, open, write } = claudeVm();
    expect(await programsBusy(box)).toBe(false);
    // One of T3's own threads, which T3 reports itself.
    write("/workspace/.vmbridge/claude/sessions/77.json", JSON.stringify({ status: "busy" }));
    open(4242, { status: "busy" });
    rmSync(at("/proc/4242"), { recursive: true });
    expect(await programsBusy(box)).toBe(false);
  });

  test("keeps what an open one started from, and forgets it once it ended", async () => {
    const { at, box, folder, open } = claudeVm();
    open(4242, { status: "idle" });
    expect(await forgetProgram(box, claude, worktree, 100)).toBe(false);
    expect(existsSync(at(folder))).toBe(true);
    rmSync(at("/proc/4242"), { recursive: true });
    expect(await forgetProgram(box, claude, worktree)).toBe(true);
    expect(existsSync(at(folder))).toBe(false);
  });
});
