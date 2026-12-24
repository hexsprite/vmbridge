import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync, rmSync, utimesSync } from "node:fs";
import { isCtrl, notTyped, portablePiSettings } from "@vmbridge/contracts";
import type { Hub } from "../src/gateway/hub.ts";
import { isAgentReport, terminalAgents } from "../src/gateway/terminal-launch.ts";
import { claude } from "../src/vm/claude.ts";
import { pi } from "../src/vm/pi.ts";
import { forgetProgram, installProgram, markerOf, prepareProgram, programsBusy, programSessions } from "../src/vm/terminal-programs.ts";
import { vm, worktree } from "./terminal-vm.ts";

const root = "/workspace/.vmbridge";
const night = { name: "night", appearance: "dark", vars: { blue: "#7aa2f7", grey: 245 }, colors: { accent: "blue", text: "", dim: "oklch(62% 0.1 200)" }, export: { pageBg: "#000" } };

describe("the settings Pi takes along", () => {
  const portable = {
    defaultProvider: "opencode",
    defaultModel: "maker/model-1:free",
    defaultThinkingLevel: "xhigh",
    modelThinkingLevels: { "opencode/model-1": "low" },
    quietStartup: "header",
    editorPaddingX: 3,
    compaction: { enabled: false, reserveTokens: 2000 },
    theme: "light/night",
  };

  test("are only the ones that hold on another machine, with the user's own themes they name", () => {
    expect(
      portablePiSettings({
        ...portable,
        compaction: { ...portable.compaction, modelOverrides: { a: 1 } },
        packages: ["npm:x"],
        extensions: ["/Users/me/x.ts"],
        shellPath: "/opt/fish",
        shellCommandPrefix: "source ~/.keys;",
        httpProxy: "http://user:secret@proxy",
        sessionDir: "/Users/me/sessions",
        somethingNew: true,
        customThemes: { night: { ...night, $schema: "https://x", command: "rm" }, other: night },
      }),
    ).toEqual({ ...portable, customThemes: { night } });
  });

  test("drop values Pi would not take, or a theme it does not have", () => {
    expect(portablePiSettings({ defaultModel: "$(whoami)", editorPaddingX: 9, quietStartup: "yes", tuiMode: 1, compaction: { enabled: "no" }, theme: "night" })).toEqual({});
    expect(portablePiSettings({ theme: "../../x", customThemes: { "../../x": night } })).toEqual({});
    expect(portablePiSettings({ theme: "night", customThemes: { night: { colors: { accent: "\x1b]0;x" } } } })).toEqual({});
    for (const notSettings of [null, "text", ["theme"], { compaction: [], customThemes: "x", theme: {} }]) expect(portablePiSettings(notSettings)).toEqual({});
  });
});

test("a key let go is nothing typed, and does not quit", () => {
  for (const release of ["\x1b[97;1:3u", "\x1b[99;5:3u", "\x1b[1;1:3A", "\x1b[3;1:3~"]) expect(notTyped.test(release)).toBe(true);
  for (const press of ["a", "\x1b[97;1u", "\x1b[97;1:2u", "\x1b[1;1:1A", "\x1b[A"]) expect(notTyped.test(press)).toBe(false);
  expect(["\x03", "\x1b[99;5u", "\x1b[99;5:1u"].map((data) => isCtrl(data, "c"))).toEqual([true, true, true]);
  expect(isCtrl("\x1b[99;5:3u", "c")).toBe(false);
  const write = { threadId: "vmbridge-pi-p1-ab12cd34", terminalId: "pi", data: "\x1b[97;1:3u" };
  expect([isAgentReport(write), isAgentReport({ ...write, data: "a" }), isAgentReport({ ...write, threadId: "t1" })]).toEqual([true, false, false]);
});

describe("starting Pi on a VM", () => {
  test("names the terminal, and starts it in the worktree with VM Bridge's extension", async () => {
    const { at, box, folder, read, write } = vm(pi);
    const hub = { fleet: { machine: async () => box }, out: (value: unknown) => value } as unknown as Hub;
    const address = await terminalAgents(hub).pi!.address({ projectId: "p1", vmId: "vm1", name: "ab12cd34", directory: worktree, clientId: "mac", settings: { quietStartup: true, shellPath: "/x" } });
    expect(address.terminal).toEqual({ threadId: "vmbridge-pi-p1-ab12cd34", terminalId: "pi", cwd: worktree, command: `exec bash '${folder}/start.sh'`, marker: markerOf(pi), pid: null });
    expect(JSON.parse(read(`${root}/pi/settings.json`))).toEqual({ quietStartup: true });

    write(`${folder}/state`, "busy");
    write(`${root}/pi-cli/pi`, '#!/bin/bash\nprintf "%s|" "$PWD" "$VMBRIDGE_PI" "$PI_CODING_AGENT_DIR" "color:$NO_COLOR$CI" "$@"\n', 0o700);
    const child = Bun.spawnSync(["bash", at(`${folder}/start.sh`)], { env: { PATH: process.env.PATH, NO_COLOR: "1", CI: "1" } });
    expect(child.stdout.toString()).toBe(`${markerOf(pi)}${[at(worktree), at(folder), at(`${root}/pi`), "color:", "--continue", "--approve", "-e", at(`${folder}/vmbridge.js`)].join("|")}|`);
    // What the last Pi here noted says nothing about this one.
    expect(existsSync(at(`${folder}/state`))).toBe(false);
  });

  test("keeps a Claude Code token for another address from it, as Pi would send that to Anthropic", async () => {
    const { at, box, folder, write } = vm(pi);
    await prepareProgram(box, pi, worktree, {});
    write(`${root}/pi-cli/pi`, '#!/bin/bash\nprintf "token:%s" "$ANTHROPIC_AUTH_TOKEN"\n', 0o700);
    const start = (env: Record<string, string>) =>
      Bun.spawnSync(["bash", at(`${folder}/start.sh`)], { env: { PATH: process.env.PATH, ANTHROPIC_AUTH_TOKEN: "t1", ...env } }).stdout.toString().slice(markerOf(pi).length);
    expect(start({})).toBe("token:t1");
    expect(start({ ANTHROPIC_BASE_URL: "https://models.example" })).toBe("token:");
  });

  test("gives it the user's instructions, unless the VM has others for it", async () => {
    const { at, box, read, write } = vm(pi);
    // Nothing for Codex yet, so the link leads nowhere, which is no reason to fail.
    await prepareProgram(box, pi, worktree, {});
    write(`${root}/codex/AGENTS.md`, "Be brief.");
    expect(read(`${root}/pi/AGENTS.md`)).toBe("Be brief.");
    rmSync(at(`${root}/pi/AGENTS.md`));
    write(`${root}/pi/AGENTS.md`, "Be kind.");
    await prepareProgram(box, pi, worktree, {});
    expect(read(`${root}/pi/AGENTS.md`)).toBe("Be kind.");
    expect(read(`${root}/codex/AGENTS.md`)).toBe("Be brief.");
  });

  test("lays only what changed on the user's computer over the VM's settings", async () => {
    const { at, box, read, write } = vm(pi);
    const settings = () => JSON.parse(read(`${root}/pi/settings.json`)) as Record<string, unknown>;
    write(`${root}/pi/settings.json`, JSON.stringify({ lastChangelogVersion: "1.0.0", tuiMode: "regular" }));
    const mine = { defaultProvider: "mine", defaultModel: "a", theme: "night", hideThinkingBlock: true, customThemes: { night } };
    await prepareProgram(box, pi, worktree, mine);
    expect(settings()).toEqual({ lastChangelogVersion: "1.0.0", tuiMode: "regular", defaultProvider: "mine", defaultModel: "a", theme: "night", hideThinkingBlock: true });
    expect(JSON.parse(read(`${root}/pi/themes/night.json`))).toEqual(night);

    // The user picks another model in Pi on the VM. It stays, until they pick another on their computer too.
    write(`${root}/pi/settings.json`, JSON.stringify({ ...settings(), defaultProvider: "opencode", defaultModel: "b" }));
    await prepareProgram(box, pi, worktree, { ...mine, hideThinkingBlock: undefined });
    expect(settings()).toEqual({ lastChangelogVersion: "1.0.0", tuiMode: "regular", defaultProvider: "opencode", defaultModel: "b", theme: "night" });
    await prepareProgram(box, pi, worktree, { ...mine, defaultModel: "c" });
    expect(settings()).toMatchObject({ defaultProvider: "mine", defaultModel: "c" });
    expect(readFileSync(at(`${root}/pi/vmbridge-settings.json`), "utf8")).not.toContain("customThemes");
  });
});

describe("installing Pi", () => {
  const asked = (path: string) => `case "$*" in *${path}*) `;
  /** A `curl` that answers with archives like GitHub's, and notes each download. */
  const curl = (log: string, broken = "nothing") => `#!/bin/bash
echo "$*" >> ${log}
${asked(broken)}exit 22 ;; esac
dir="$(mktemp -d)"; mkdir "$dir/x"
for name in pi fd rg; do printf '#!/bin/bash\\n' > "$dir/x/$name"; done
tar -cz -C "$dir" x
`;

  test("puts it in place once, with the tools it would fetch itself", async () => {
    const { at, box, read, write } = vm(pi);
    write("/workspace/bin/curl", curl(at("/workspace/log")), 0o700);
    await installProgram(box, pi, () => {});
    await installProgram(box, pi, () => {});
    for (const file of ["pi-cli/pi", "pi/bin/fd", "pi/bin/rg"]) expect(existsSync(at(`${root}/${file}`))).toBe(true);
    expect(read("/workspace/log").trim().split("\n")).toHaveLength(3);
  });

  test("leaves nothing half done when a download fails, and tries again", async () => {
    const { at, box, write } = vm(pi);
    write("/workspace/bin/curl", curl("/dev/null", "ripgrep"), 0o700);
    await expect(installProgram(box, pi, () => {})).rejects.toThrow("Installing Pi failed");
    expect(existsSync(at(`${root}/pi-cli`))).toBe(false);
    write("/workspace/bin/curl", curl("/dev/null"), 0o700);
    await installProgram(box, pi, () => {});
    expect(existsSync(at(`${root}/pi-cli/pi`))).toBe(true);
  });
});

describe("whether Pi is working", () => {
  test("goes by what its extension notes, from its start on", async () => {
    const { at, box, folder, open } = vm(pi);
    await prepareProgram(box, pi, worktree, {});
    open(4242);
    expect(await programsBusy(box)).toBe(true);
    const handlers = new Map<string, () => void>();
    const { default: extension } = (await import(at(`${folder}/vmbridge.js`))) as { default: (pi: { on: (event: string, handler: () => void) => void }) => void };
    extension({ on: (event, handler) => void handlers.set(event, handler) });
    process.env.VMBRIDGE_PI = at(folder);
    try {
      for (const [event, busy] of [["session_start", false], ["agent_start", true], ["agent_settled", false]] as const) {
        handlers.get(event)!();
        expect(await programsBusy(box)).toBe(busy);
      }
    } finally {
      delete process.env.VMBRIDGE_PI;
    }
  });

  test("counts a command it runs, but not a server it keeps", async () => {
    const { box, child, folder, open, write } = vm(pi);
    open(4242);
    write(`${folder}/state`, "idle");
    child(4300, 4242, 4242);
    expect(await programsBusy(box)).toBe(false);
    child(4301, 4242, 4301);
    expect(await programsBusy(box)).toBe(true);
  });

  test("is asked together with Claude Code, and one that is open keeps its worktree", async () => {
    const { at, box, folder, open, write } = vm(pi);
    open(4242);
    write(`${folder}/state`, "idle");
    const other = `${root}/claude-terminals/app/ffff0000`;
    write(`${other}/pid`, "77\n");
    write("/proc/77/environ", `VMBRIDGE_CLAUDE=${at(other)}\0`);
    write(`${root}/claude/sessions/77.json`, JSON.stringify({ status: "busy" }));
    expect(await programsBusy(box)).toBe(true);
    write(`${root}/claude/sessions/77.json`, JSON.stringify({ status: "idle" }));
    expect(await programsBusy(box)).toBe(false);
    expect(await forgetProgram(box, pi, worktree, 100)).toBe(false);
    // Claude Code never ran in this worktree.
    expect(await forgetProgram(box, claude, worktree, 100)).toBe(true);
  });
});

describe("what an agent does in a worktree", () => {
  const lines = (...entries: unknown[]) => entries.map((entry) => `${JSON.stringify(entry)}\n`).join("");
  const at10 = Date.parse("2026-12-01T10:00:00Z");
  const session = async (box: Parameters<typeof programSessions>[0], program: typeof pi) => (await programSessions(box, [{ program, worktree }])).get(worktree)!;

  test("comes with the last prompt of the conversation Pi last wrote to", async () => {
    const { at, box, write } = vm(pi);
    expect(await session(box, pi)).toEqual({ state: "waiting", prompt: null });
    const folder = `${root}/pi/sessions/--${at(worktree).slice(1).replaceAll("/", "-")}--`;
    const said = (role: string, ...texts: string[]) => ({ type: "message", timestamp: new Date(at10).toISOString(), message: { role, content: texts.map((text) => ({ type: "text", text })) } });
    write(`${folder}/2026-01-01_a.jsonl`, lines({ type: "session" }, said("user", "first"), said("user", "fix the 'login'\npage"), said("assistant", "Done.")) + '{"type":"mess');
    write(`${folder}/2026-01-02_b.jsonl`, lines({ type: "session" }, said("user", "older")));
    utimesSync(at(`${folder}/2026-01-02_b.jsonl`), 1, 1);
    expect(await session(box, pi)).toEqual({ state: "waiting", prompt: { text: "fix the 'login'\npage", at: at10 } });
  });

  test("comes with the last prompt in Claude Code's own history, past other worktrees' and its own app commands", async () => {
    const { at, box, write } = vm(claude);
    expect((await session(box, claude)).prompt).toBeNull();
    const here = (display: string, timestamp: number) => ({ display, timestamp, project: at(worktree) });
    const other = { display: "elsewhere", timestamp: at10 + 5, project: "/other" };
    write(`${root}/claude/history.jsonl`, lines(here("/model", at10), other));
    expect((await session(box, claude)).prompt).toBeNull();
    write(`${root}/claude/history.jsonl`, lines(here("first", at10), here("/review the login", at10 + 1), here("/usage", at10 + 2), here("/model opus", at10 + 3), other));
    expect((await session(box, claude)).prompt).toEqual({ text: "/review the login", at: at10 + 1 });
  });

  test("says whether Claude Code works, or waits for its user at the prompt or at a question", async () => {
    const { box, open, write } = vm(claude);
    open(42);
    for (const [status, state] of [["busy", "working"], ["idle", "waiting"], ["waiting", "waiting"]] as const) {
      write(`${root}/claude/sessions/42.json`, JSON.stringify({ status }));
      expect((await session(box, claude)).state).toBe(state);
    }
  });
});
