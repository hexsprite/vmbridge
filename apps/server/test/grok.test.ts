import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, rmSync, statSync } from "node:fs";
import { portableGrokSettings } from "@vmbridge/contracts";
import type { Hub } from "../src/gateway/hub.ts";
import { quitsAgent, terminalAgents } from "../src/gateway/terminal-launch.ts";
import { grok, toml } from "../src/vm/grok.ts";
import { installProgram, markerOf, prepareProgram, programsBusy, programSessions } from "../src/vm/terminal-programs.ts";
import { vm, worktree } from "./terminal-vm.ts";

const root = "/workspace/.vmbridge";
const defaults = "/etc/grok/managed_config.toml";

describe("the settings Grok Build takes along", () => {
  const portable = {
    models: { default: "grok-4.5", default_reasoning_effort: "high" },
    keys: { vim: "all" },
    ui: { theme: "tokyo-night", compact_mode: true, scroll_speed: 40, tool_call_density: "compact-shells" },
  };

  test("are only the ones that hold on another machine", () => {
    expect(
      portableGrokSettings({
        ...portable,
        ui: { ...portable.ui, permission_mode: "always-approve", yolo: true, screen_mode: "minimal", status_line: { type: "command", command: "x" } },
        model: { mine: { base_url: "http://user:secret@host", api_key: "secret" } },
        mcp_servers: { a: { command: "x" } },
        hooks: { Stop: [] },
        permission: { allow: ["Bash(*)"] },
        something: { new: true },
      }),
    ).toEqual(portable);
  });

  test("drop values Grok would not take, and none can add a setting", () => {
    const more = '"\nyolo = true\n#';
    expect(portableGrokSettings({ models: { default: `a${more}` }, keys: { vim: more }, ui: { theme: `a${more}`, scroll_speed: 101, scroll_lines: 1.5, compact_mode: "yes" } })).toEqual({});
    for (const notSettings of [null, "text", ["ui"], { ui: [], keys: "all", models: null, constructor: { name: "x" } }]) expect(portableGrokSettings(notSettings)).toEqual({});
    // Also not one that got past the checks.
    for (const value of [more, "\\", '\\"', "'''", "a\r\n[ui]", "\u0000\t"]) {
      expect(Bun.TOML.parse(toml({ ui: { theme: value, compact_mode: true }, keys: { vim: value } }))).toEqual({ ui: { theme: value, compact_mode: true }, keys: { vim: value } });
    }
  });
});

test("Ctrl+Q quits Grok Build, and none of the others", () => {
  const quits = (kind: string, data: string) => quitsAgent({ threadId: `vmbridge-${kind}-p1-ab12cd34`, terminalId: kind, data });
  expect(["\x11", "\x1b[113;5u", "\x03", "\x04", "q"].map((data) => quits("grok", data))).toEqual([true, true, true, true, false]);
  for (const kind of ["claude", "pi"]) expect(["\x11", "\x03", "\x04"].map((data) => quits(kind, data))).toEqual([false, true, true]);
  expect(quitsAgent({ threadId: "t1", terminalId: "x", data: "\x03" })).toBe(false);
});

/** A VM whose user becomes root with `sudo`, or cannot. */
function grokVm(sudo = true) {
  const made = vm(grok);
  made.write("/workspace/bin/id", "#!/bin/bash\necho 1000\n", 0o700);
  made.write("/workspace/bin/sudo", `#!/bin/bash\n${sudo ? `echo "$*" >> ${made.at("/workspace/sudo.log")}; shift; exec "$@"` : "exit 1"}\n`, 0o700);
  return made;
}

describe("starting Grok Build on a VM", () => {
  test("names the terminal, and goes on with the worktree's last conversation when there is one", async () => {
    const { at, box, folder, write } = grokVm();
    const hub = { fleet: { machine: async () => box }, out: (value: unknown) => value } as unknown as Hub;
    const address = await terminalAgents(hub).grok!.address({ projectId: "p1", vmId: "vm1", name: "ab12cd34", directory: worktree, clientId: "mac", settings: {} });
    expect(address.terminal).toEqual({ threadId: "vmbridge-grok-p1-ab12cd34", terminalId: "grok", cwd: worktree, command: `exec bash '${folder}/start.sh'`, marker: markerOf(grok), pid: null });

    write(`${root}/grok-cli/grok`, '#!/bin/bash\nprintf "%s|" "$PWD" "$VMBRIDGE_GROK" "$GROK_HOME" "$GROK_DISABLE_AUTOUPDATER $GROK_TELEMETRY_ENABLED $GROK_CLAUDE_HOOKS_ENABLED" "color:$NO_COLOR$CI" "$@"\n', 0o700);
    const start = () => {
      const child = Bun.spawnSync(["bash", at(`${folder}/start.sh`)], { env: { PATH: process.env.PATH, NO_COLOR: "1", CI: "1" } });
      const [marker, ...args] = child.stdout.toString().split(markerOf(grok));
      expect([marker, args.length]).toEqual(["", 1]);
      const [cwd, mark, home, off, color, ...rest] = args[0]!.split("|").slice(0, -1);
      expect([cwd, mark, home, off, color]).toEqual([at(worktree), at(folder), at(`${root}/grok`), "1 false false", "color:"]);
      return rest;
    };
    const sessions = `${root}/grok/sessions`;
    const named = `${sessions}/%2Fworkspace%2F.worktrees%2Fapp%2Fab12cd34`;
    // The history stays when its conversations are deleted, and one without a prompt cannot be gone on with.
    write(`${named}/prompt_history.jsonl`, "{}\n");
    write(`${named}/01-empty/events.jsonl`, "");
    write(`${sessions}/other-0123456789abcdef/.cwd`, at("/workspace/other"));
    write(`${sessions}/other-0123456789abcdef/01/updates.jsonl`, "{}\n");
    expect(start()).toEqual([]);
    write(`${named}/02/updates.jsonl`, "{}\n");
    expect(start()).toEqual(["--continue"]);
    // How Grok keeps a path that is too long for a folder's name.
    rmSync(at(named), { recursive: true });
    write(`${sessions}/app-0123456789abcdef/.cwd`, at(worktree));
    write(`${sessions}/app-0123456789abcdef/01/updates.jsonl`, "{}\n");
    expect(start()).toEqual(["--continue"]);
  });

  test("trusts the worktree's checkout, once, beside the folders the user trusted", async () => {
    const { at, box, read, write } = grokVm();
    write(`${root}/grok/trusted_folders.toml`, '[folders."/other"]\ntrusted = false\ndecided_at = 5');
    write(`${root}/codex/AGENTS.md`, "Be brief.");
    await prepareProgram(box, grok, worktree, {});
    await prepareProgram(box, grok, worktree, {});
    const { folders } = Bun.TOML.parse(read(`${root}/grok/trusted_folders.toml`)) as { folders: Record<string, object> };
    expect(folders).toEqual({ "/other": { trusted: false, decided_at: 5 }, [at("/workspace/app")]: { trusted: true, decided_at: expect.any(Number) } });
    expect(read(`${root}/grok/AGENTS.md`)).toBe("Be brief.");
  });

  test("several launches at once all start, and trust the checkout once", async () => {
    const { at, box, read, write } = grokVm();
    // Long enough for all of them to look before the first one writes.
    write("/workspace/bin/date", "#!/bin/bash\nsleep 0.3\necho 7\n", 0o700);
    // macOS has none.
    if (!Bun.which("flock")) write("/workspace/bin/flock", "#!/usr/bin/perl\nopen(my $lock, '>&=', $ARGV[0]) or die;\nflock($lock, 2) or die;\n", 0o700);
    await Promise.all([1, 2, 3].map(() => prepareProgram(box, grok, worktree, {})));
    expect(read(`${root}/grok/trusted_folders.toml`).trim()).toBe(`[folders."${at("/workspace/app")}"]\ntrusted = true\ndecided_at = 7`);
  });

  test("writes the settings as the VM's defaults when they changed", async () => {
    const { at, box, read } = grokVm();
    const writes = () => read("/workspace/sudo.log").split("\n").filter((line) => line.includes("install")).length;
    await prepareProgram(box, grok, worktree, { ui: { theme: "grokday" }, hooks: {} });
    await prepareProgram(box, grok, worktree, { ui: { theme: "grokday" }, hooks: {} });
    expect(Bun.TOML.parse(read(defaults))).toEqual({ ui: { theme: "grokday" } });
    // Grok reads them as another user than the one that wrote them.
    expect(statSync(at("/etc/grok")).mode & 0o777).toBe(0o755);
    expect(writes()).toBe(1);
    await prepareProgram(box, grok, worktree, {});
    expect(Bun.TOML.parse(read(defaults))).toEqual({});
    expect(writes()).toBe(2);
  });

  test("starts without the settings where nobody can become root", async () => {
    const { at, box, folder } = grokVm(false);
    expect(await prepareProgram(box, grok, worktree, { ui: { theme: "grokday" } })).toBeNull();
    expect(existsSync(at(defaults))).toBe(false);
    expect(existsSync(at(`${folder}/start.sh`))).toBe(true);
  });

  test("has one that still runs draw its screen again on the signal it knows", async () => {
    const { box, open } = grokVm();
    const child = Bun.spawn(["bash", "-c", "trap 'echo asked; exit' WINCH; trap 'echo wrong; exit' CONT; echo ready; while :; do sleep 0.02; done"], { stdout: "pipe" });
    const output = child.stdout.getReader();
    await output.read();
    open(child.pid);
    expect(await prepareProgram(box, grok, worktree, {})).toBe(child.pid);
    expect(new TextDecoder().decode((await output.read()).value)).toBe("asked\n");
  });
});

describe("installing Grok Build", () => {
  const download = Bun.gzipSync("#!/bin/bash\n");
  /** Expects this download in place of the real one. */
  const program = { ...grok, install: grok.install!.replace(/\b[\da-f]{64}\b/g, new Bun.CryptoHasher("sha256").update(download).digest("hex")) };
  const curl = (send: string, log = "/dev/null") => `#!/bin/bash\necho "$*" >> ${log}\n${send}\n`;
  const sends = (data: Uint8Array) => `echo ${Buffer.from(data).toString("base64")} | base64 -d`;

  test("puts it in place once", async () => {
    const { at, box, read, write } = vm(grok);
    write("/workspace/bin/curl", curl(sends(download), at("/workspace/log")), 0o700);
    await installProgram(box, program, () => {});
    await installProgram(box, program, () => {});
    expect(Bun.spawnSync([at(`${root}/grok-cli/grok`)]).exitCode).toBe(0);
    expect(read("/workspace/log").trim().split("\n")).toHaveLength(1);
  });

  test("keeps nothing of a wrong or broken download, and tries again", async () => {
    const { at, box, write } = vm(grok);
    for (const [send, says] of [[sends(Bun.gzipSync("#!/bin/bash\nother\n")), "not the file VM Bridge expects"], [`${sends(download.slice(0, 20))}; exit 18`, "Installing Grok Build failed"], ["exit 22", "Installing Grok Build failed"]] as const) {
      write("/workspace/bin/curl", curl(send), 0o700);
      await expect(installProgram(box, program, () => {})).rejects.toThrow(says);
      expect(readdirSync(at(root)).filter((name) => name.startsWith("grok-cli") && name !== "grok-cli.lock")).toEqual([]);
    }
    write("/workspace/bin/curl", curl(sends(download)), 0o700);
    await installProgram(box, program, () => {});
    expect(existsSync(at(`${root}/grok-cli/grok`))).toBe(true);
  });
});

describe("whether Grok Build is working", () => {
  const session = `${root}/grok/sessions/%2Fworkspace%2Fx/01`;
  const opened = { session_id: "01", pid: 4242, cwd: "/x", opened_at: "2026-12-24T10:00:00Z" };
  function running(events: object[] = []) {
    const made = vm(grok);
    made.open(4242);
    made.write(`${root}/grok/active_sessions.json`, JSON.stringify([opened, { ...opened, session_id: "gone", pid: 7 }]));
    made.write(`${session}/events.jsonl`, events.map((event) => `${JSON.stringify(event)}\n`).join(""));
    return made;
  }
  const started = { type: "turn_started" };
  const ended = { type: "turn_ended" };
  const question = { type: "permission_resolved", tool_name: "ask_user_question" };
  const command = { tool_name: "run_terminal_command" };

  test.each<[string, object[], boolean]>([
    ["at its first prompt", [], false],
    ["in a turn", [started, { type: "tool_started", ...command }], true],
    ["after a turn", [started, ended], false],
    ["after a turn it stopped in the middle of a tool", [started, ended, { type: "tool_completed", ...command }], false],
    ["while it decides about a command, or asks for permission", [started, { type: "permission_requested", ...command }], true],
    ["with the permission given", [started, { type: "permission_requested", ...command }, { type: "permission_resolved", ...command }], true],
    ["at a question", [started, { type: "tool_started", tool_name: "ask_user_question" }, question, { type: "phase_changed", phase: "tool_execution" }], false],
    ["with the answer", [started, question, { type: "tool_completed", tool_name: "ask_user_question" }], true],
  ])("%s", async (_, events, busy) => {
    expect(await programsBusy(running(events).box)).toBe(busy);
  });

  test("counts its commands, but not a server it keeps", async () => {
    const { box, child, write } = running([started, ended]);
    child(4300, 4242, 4300);
    write("/proc/4300/environ", "TERM=xterm-256color\0");
    expect(await programsBusy(box)).toBe(false);
    write("/proc/4300/environ", "TERM=dumb\0");
    expect(await programsBusy(box)).toBe(true);
    // A command that became root cannot be read.
    write("/proc/4300/environ", "");
    expect(await programsBusy(box)).toBe(true);
  });

  test("counts a helper, unless it ended with an earlier Grok", async () => {
    const { box, write } = running([started, ended]);
    const helper = (status: string, started_at: string) => write(`${session}/subagents/a/meta.json`, JSON.stringify({ status, started_at }));
    helper("running", "2026-12-24T10:05:00Z");
    expect(await programsBusy(box)).toBe(true);
    helper("completed", "2026-12-24T10:05:00Z");
    expect(await programsBusy(box)).toBe(false);
    helper("running", "2026-12-24T09:00:00Z");
    expect(await programsBusy(box)).toBe(false);
  });

  test("counts as working when it cannot tell, but not before it has a session", async () => {
    const { at, box, write } = running([started, ended]);
    write(`${root}/grok/active_sessions.json`, '[{"half');
    expect(await programsBusy(box)).toBe(true);
    write(`${root}/grok/active_sessions.json`, JSON.stringify([{ ...opened, session_id: "02" }]));
    expect(await programsBusy(box)).toBe(true);
    rmSync(at(`${root}/grok/active_sessions.json`));
    expect(await programsBusy(box)).toBe(false);
  });
});

test("the last prompt in a worktree is not a command the user ran", async () => {
  const { at, box, write } = vm(grok);
  const last = async () => (await programSessions(box, [{ program: grok, worktree }])).get(worktree)!.prompt;
  expect(await last()).toBeNull();
  const history = [
    { timestamp: "2026-12-01T10:00:00Z", prompt: "first", is_bash: false },
    { timestamp: "2026-12-01T10:05:00Z", prompt: "fix the 'login'\npage", is_bash: false },
    { timestamp: "2026-12-01T10:06:00Z", prompt: "git status", is_bash: true },
  ];
  write(`${root}/grok/sessions/${encodeURIComponent(at(worktree))}/prompt_history.jsonl`, `${history.map((entry) => JSON.stringify(entry)).join("\n")}\n{"prom`);
  expect(await last()).toEqual({ text: "fix the 'login'\npage", at: Date.parse("2026-12-01T10:05:00Z") });
});
