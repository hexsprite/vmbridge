import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readlinkSync, statSync, symlinkSync, utimesSync } from "node:fs";
import { portableDroidSettings } from "@vmbridge/contracts";
import { quitsAgent } from "../src/gateway/terminal-launch.ts";
import { droid } from "../src/vm/droid.ts";
import { forgetProgram, installProgram, markerOf, prepareProgram, programsBusy, programSessions } from "../src/vm/terminal-programs.ts";
import { vm, worktree } from "./terminal-vm.ts";

const root = "/workspace/.vmbridge";
const settingsFile = `${root}/droid/.factory/settings.json`;

describe("the settings Droid takes along", () => {
  const portable = {
    model: "claude-opus-4-8",
    reasoningEffort: "high",
    cloudSessionSync: false,
    theme: "factory-dark",
    sessionDefaultSettings: { model: "claude-opus-4-8", interactionMode: "spec", autonomyMode: "auto-low" },
    telemetry: { enabled: false },
  };

  test("are only the ones that hold on another machine", () => {
    expect(
      portableDroidSettings({
        ...portable,
        customModels: [{ model: "mine", baseUrl: "http://host", apiKey: "secret" }],
        hooks: { Stop: [] },
        permissionRules: { version: 1, rules: [] },
        commandAllowlist: ["rm"],
        trustedFolders: { "/": {} },
        telemetry: { enabled: false, headers: { authorization: "secret" } },
        something: { new: true },
      }),
    ).toEqual(portable);
  });

  test("drop values that name something only this machine has, or that Droid would not take", () => {
    expect(portableDroidSettings({ model: "custom:mine-0", outputStyle: "my-style", completionSound: "/home/me/ding.wav", vimMode: "yes", sessionDefaultSettings: { specModeModel: "custom:mine-0" } })).toEqual({});
    for (const notSettings of [null, "text", ["model"], { sessionDefaultSettings: [], telemetry: "on" }]) expect(portableDroidSettings(notSettings)).toEqual({});
  });
});

test("only Ctrl+C can quit Droid", () => {
  expect(["\x03", "\x04", "\x11"].map((data) => quitsAgent({ threadId: "vmbridge-droid-p1-ab12cd34", terminalId: "droid", data }))).toEqual([true, false, false]);
});

/** A VM with Droid prepared in the worktree, and what runs its hooks as Droid does. */
async function prepared(settings: object = {}) {
  const made = vm(droid);
  await prepareProgram(made.box, droid, worktree, settings);
  const { hooks } = JSON.parse(made.read(`${made.folder}/runtime.json`)) as { hooks: Record<string, { matcher?: string; hooks: { command: string }[] }[]> };
  const transcript = made.at(`${root}/droid/.factory/sessions/x/s1.jsonl`);
  const hook = (event: string, input: Record<string, unknown> = {}, matched?: string) => {
    for (const { matcher, hooks: commands } of hooks[event] ?? []) {
      if (matched && matcher && !matcher.split("|").includes(matched)) continue;
      for (const { command } of commands) {
        const child = Bun.spawnSync(["/bin/sh", "-c", command], { env: { PATH: process.env.PATH, session_id: "s1", transcript_path: transcript }, stdin: Buffer.from(JSON.stringify({ hook_event_name: event, ...input }, null, 2)) });
        // Anything else would show in the conversation or block Droid.
        expect([child.exitCode, child.stdout.toString(), child.stderr.toString()]).toEqual([0, '{"suppressOutput":true}\n', ""]);
      }
    }
  };
  return { ...made, hook };
}

describe("starting Droid on a VM", () => {
  test("goes on with the conversation the user last asked something in, while there is one", async () => {
    const { at, hook, folder, write } = await prepared();
    write(`${root}/droid-cli/droid`, '#!/bin/bash\nprintf "%s|" "$PWD" "$VMBRIDGE_DROID" "$FACTORY_HOME_OVERRIDE" "$FACTORY_DROID_AUTO_UPDATE_ENABLED" "$@"\n', 0o700);
    const start = () => {
      const child = Bun.spawnSync(["bash", at(`${folder}/start.sh`)], { env: { PATH: process.env.PATH } });
      const [before, printed = ""] = child.stdout.toString().split(markerOf(droid));
      expect(before).toBe("");
      const [cwd, mark, home, updates, ...args] = printed.split("|").slice(0, -1);
      expect([cwd, mark, home, updates]).toEqual([at(worktree), at(folder), at(`${root}/droid`), "false"]);
      expect(args.slice(0, 2)).toEqual(["--settings", at(`${folder}/runtime.json`)]);
      return args.slice(2);
    };
    expect(start()).toEqual([]);
    hook("UserPromptSubmit", { prompt: "hi" });
    // Droid would end with an error.
    expect(start()).toEqual([]);
    write(`${root}/droid/.factory/sessions/x/s1.jsonl`, "{}\n");
    expect(start()).toEqual(["--resume", "s1"]);
  });

  test("trusts the repository's worktrees, and brings the user's instructions and skills", async () => {
    const { at, read } = await prepared();
    const { trustedFolders } = JSON.parse(read(settingsFile)) as { trustedFolders: object };
    expect(trustedFolders).toEqual({ [at("/workspace/.worktrees/app")]: { trustedAt: expect.stringMatching(/^\d{4}-\d\d-\d\dT.*Z$/) } });
    expect(readlinkSync(at(`${root}/droid/.factory/AGENTS.md`))).toBe(at(`${root}/codex/AGENTS.md`));
    expect(readlinkSync(at(`${root}/droid/.agents`))).toBe(`${process.env.HOME}/.agents`);
  });

  test("keeps what the user set in Droid on the VM, until they change it on their computer", async () => {
    const { box, read, write } = await prepared({ theme: "one", vimMode: true });
    const onVm = () => JSON.parse(read(settingsFile)) as Record<string, unknown>;
    expect(onVm()).toMatchObject({ theme: "one", vimMode: true, logoAnimation: "off" });
    write(settingsFile, JSON.stringify({ ...onVm(), theme: "two", logoAnimation: "always", hooks: { Stop: [] } }));
    await prepareProgram(box, droid, worktree, { theme: "one" });
    expect(onVm()).toMatchObject({ theme: "two", logoAnimation: "always", hooks: { Stop: [] } });
    expect(onVm()).not.toHaveProperty("vimMode");
    await prepareProgram(box, droid, worktree, { theme: "three" });
    expect(onVm()).toMatchObject({ theme: "three" });
  });

  test("changes only the session defaults that the user changed on their computer", async () => {
    const { box, read, write } = await prepared({ sessionDefaultSettings: { interactionMode: "spec", autonomyLevel: "low" } });
    const onVm = () => JSON.parse(read(settingsFile)) as Record<string, unknown>;
    write(settingsFile, JSON.stringify({ ...onVm(), sessionDefaultSettings: { interactionMode: "spec", autonomyLevel: "high", other: 1 } }));
    await prepareProgram(box, droid, worktree, { sessionDefaultSettings: { interactionMode: "auto", autonomyLevel: "low" } });
    expect(onVm().sessionDefaultSettings).toEqual({ interactionMode: "auto", autonomyLevel: "high", other: 1 });
    await prepareProgram(box, droid, worktree, {});
    expect(onVm().sessionDefaultSettings).toEqual({ other: 1 });
  });

  test("starts with a settings file on the VM that it cannot read, and leaves that as it is", async () => {
    const { at, box, folder, read, write } = vm(droid);
    write(settingsFile, '{ // mine\n "theme": "one" }');
    expect(await prepareProgram(box, droid, worktree, { theme: "two", cloudSessionSync: false, telemetry: { enabled: false } })).toBeNull();
    expect(read(settingsFile)).toBe('{ // mine\n "theme": "one" }');
    expect(existsSync(at(`${folder}/start.sh`))).toBe(true);
    // Factory gets no copy all the same.
    expect(JSON.parse(read(`${folder}/runtime.json`))).toEqual({ hooks: expect.any(Object), cloudSessionSync: false, telemetry: { enabled: false } });
    await prepareProgram(box, droid, worktree, { cloudSessionSync: true, telemetry: { enabled: true } });
    expect(Object.keys(JSON.parse(read(`${folder}/runtime.json`)) as object)).toEqual(["hooks"]);
  });
});

describe("whether Droid is working", () => {
  async function running() {
    const made = await prepared();
    made.open(4242);
    symlinkSync(made.at(worktree), made.at("/proc/4242/cwd"));
    return { ...made, busy: () => programsBusy(made.box) };
  }

  test("from the prompt until it is at rest, also while a helper goes on", async () => {
    const { busy, hook } = await running();
    hook("SessionStart", { source: "startup" }, "startup");
    expect(await busy()).toBe(false);
    hook("UserPromptSubmit", { prompt: "hi" });
    expect(await busy()).toBe(true);
    hook("SessionStart", { source: "startup", calling_session_id: "s1" }, "startup");
    hook("SessionStart", { source: "compact" }, "compact");
    hook("Notification", { notification_type: "permission_prompt" }, "permission_prompt");
    hook("Stop");
    expect(await busy()).toBe(true);
    hook("Notification", { notification_type: "idle_prompt" }, "idle_prompt");
    expect(await busy()).toBe(false);
    // It goes on by itself, as after an answer to a question.
    hook("PreToolUse", { tool_name: "Read" }, "Read");
    expect(await busy()).toBe(true);
    hook("SessionStart", { source: "clear" }, "clear");
    expect(await busy()).toBe(false);
  });

  test("counts a command it left running, but not a server it keeps", async () => {
    const { busy, child, hook, write } = await running();
    hook("SessionStart", { source: "startup" }, "startup");
    child(4300, 4242, 4300);
    write("/proc/4300/environ", "HOME=/root\0");
    expect(await busy()).toBe(false);
    write("/proc/4300/environ", "HOME=/root\0DROID_PROTECTED_PID=4242\0");
    expect(await busy()).toBe(true);
    // A command that became root cannot be read.
    write("/proc/4300/environ", "");
    expect(await busy()).toBe(true);
  });

  test("not while the user signs in, but when hooks are off and it cannot tell", async () => {
    const { at, busy, folder, write } = await running();
    const log = `${root}/droid/.factory/sessions/${at(worktree).replaceAll("/", "-")}/s1.jsonl`;
    expect(await busy()).toBe(false);
    write(log, "{}\n");
    utimesSync(at(log), new Date(), new Date(Date.now() - 60_000));
    expect(await busy()).toBe(false);
    utimesSync(at(log), new Date(), new Date(Date.now() + 1_000));
    expect(await busy()).toBe(true);
    write(`${folder}/state`, "idle");
    expect(await busy()).toBe(false);
  });
});

test("the last prompt in a worktree is what the user typed, also once Droid's files there are gone", async () => {
  const { box, folder, hook, at } = await prepared();
  const last = async () => (await programSessions(box, [{ program: droid, worktree }])).get(worktree)!.prompt;
  expect(await last()).toBeNull();
  hook("UserPromptSubmit", { prompt: "first" });
  const prompt = "fix the 'login'\n\"page\" at C:\\new";
  hook("UserPromptSubmit", { prompt });
  hook("UserPromptSubmit", { prompt: "/model" });
  await forgetProgram(box, droid, worktree, 0);
  expect(existsSync(at(folder))).toBe(false);
  const { text, at: time } = (await last())!;
  expect(text).toBe(prompt);
  expect(Math.abs(Date.now() - time)).toBeLessThan(10_000);
});

test("with hooks off, a conversation the user asked something in still counts and goes on, but not a new one or a helper's", async () => {
  const { at, box, folder, hook, write } = await prepared();
  write(`${root}/droid-cli/droid`, '#!/bin/bash\nshift 2; echo "[$*]"\n', 0o700);
  const last = async () => (await programSessions(box, [{ program: droid, worktree }])).get(worktree)!.prompt;
  const resumed = () => Bun.spawnSync(["bash", at(`${folder}/start.sh`)], { env: { PATH: process.env.PATH } }).stdout.toString().match(/\[(.*)\]\n$/)![1];
  let written = Date.now() / 1000 - 60;
  const conversation = (id: string, first: object, asked: boolean) => {
    const path = `${root}/droid/.factory/sessions/${at(worktree).replaceAll("/", "-")}/${id}.jsonl`;
    write(path, [{ type: "session_start", id, ...first }, ...(asked ? [{ type: "message", message: { role: "user" } }] : [])].map((line) => `${JSON.stringify(line)}\n`).join(""));
    utimesSync(at(path), ++written, written);
  };
  conversation("new", {}, false);
  expect([await last(), resumed()]).toEqual([null, ""]);
  // It ran before the hooks were turned off.
  hook("SessionStart", { source: "startup" }, "startup");
  conversation("older", {}, true);
  conversation("asked", {}, true);
  const askedAt = written * 1000;
  conversation("newer", {}, false);
  expect([await last(), resumed()]).toEqual([{ text: "", at: askedAt }, "--resume asked"]);
  conversation("helper", { callingSessionId: "asked" }, true);
  expect([await last(), resumed()]).toEqual([{ text: "", at: askedAt }, "--resume asked"]);
  // What the hooks noted counts, until they are off and the user asks something in a newer one.
  hook("UserPromptSubmit", { prompt: "hi" });
  const noted = at(`${root}/droid/.factory/sessions/x/s1.jsonl`);
  write(`${root}/droid/.factory/sessions/x/s1.jsonl`, "{}\n");
  expect([(await last())!.text, resumed()]).toEqual(["hi", "--resume s1"]);
  written = statSync(noted).mtimeMs / 1000 + 60;
  conversation("opened", {}, false);
  expect([(await last())!.text, resumed()]).toEqual(["hi", "--resume s1"]);
  conversation("latest", {}, true);
  expect([(await last())!.text, resumed()]).toEqual(["", "--resume latest"]);
});

describe("installing Droid", () => {
  const download = "#!/bin/bash\necho hi\n";
  /** Expects this download in place of the real ones. */
  const program = { ...droid, install: droid.install!.replace(/\b[\da-f]{64}\b/g, new Bun.CryptoHasher("sha256").update(download).digest("hex")) };
  const curl = (send: string, log = "/dev/null") => `#!/bin/bash\necho "$*" >> ${log}\n${send}\n`;
  const sends = (text: string) => `echo ${Buffer.from(text).toString("base64")} | base64 -d`;

  test.each([
    ["x86_64", true, "x64"],
    ["x86_64", false, "x64-baseline"],
    ["aarch64", false, "arm64"],
  ])("puts the build for %s in place once (AVX2: %p)", async (machine, avx2, build) => {
    const { at, box, read, write } = vm(droid);
    write("/workspace/bin/uname", `#!/bin/bash\necho ${machine}\n`, 0o700);
    write("/workspace/bin/grep", `#!/bin/bash\nexit ${avx2 ? 0 : 1}\n`, 0o700);
    write("/workspace/bin/curl", curl(sends(download), at("/workspace/log")), 0o700);
    await installProgram(box, program, () => {});
    await installProgram(box, program, () => {});
    expect(Bun.spawnSync([at(`${root}/droid-cli/droid`)]).stdout.toString()).toBe("hi\n");
    expect(read("/workspace/log").trim()).toMatch(new RegExp(`^-fsSL https://downloads\\.factory\\.ai/\\S+/linux/${build}/droid$`));
  });

  test("keeps nothing of a wrong or broken download, and tries again", async () => {
    const { at, box, write } = vm(droid);
    for (const [send, says] of [[sends("other"), "not the file VM Bridge expects"], ["exit 22", "Installing Droid failed"]] as const) {
      write("/workspace/bin/curl", curl(send), 0o700);
      await expect(installProgram(box, program, () => {})).rejects.toThrow(says);
      expect(readdirSync(at(root)).filter((name) => name.startsWith("droid-cli") && name !== "droid-cli.lock")).toEqual([]);
    }
    write("/workspace/bin/curl", curl(sends(download)), 0o700);
    await installProgram(box, program, () => {});
    expect(existsSync(at(`${root}/droid-cli/droid`))).toBe(true);
  });
});
