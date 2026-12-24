import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import type { DeviceVm } from "@vmbridge/contracts";
import { Clients } from "../../server/src/auth/clients.ts";
import { localBridge, until } from "./local-bridge.ts";

const cli = join(import.meta.dir, "../src/index.ts");

describe("vb shell", () => {
  let bridge: Awaited<ReturnType<typeof localBridge>>;
  let vm: DeviceVm;
  beforeAll(async () => {
    bridge = await localBridge();
    vm = JSON.parse((await bridge.vb(["new", "--json"])).out) as DeviceVm;
  }, 30_000);
  afterAll(() => bridge.stop());

  /**
   * Runs `vb shell` in a real terminal, from a shell that says how it left the terminal: the settings before and after,
   * and the exit code.
   */
  async function open() {
    let screen = "";
    const decoder = new TextDecoder();
    const child = Bun.spawn(["sh", "-c", `before=$(stty -g); bun '${cli}' shell '${vm.name}'; code=$?; [ "$before" = "$(stty -g)" ] && echo "same settings, code $code" || echo "other settings, code $code"`], {
      cwd: bridge.dir,
      env: { PATH: process.env.PATH ?? "", HOME: join(bridge.dir, "home"), VMBRIDGE_HOME: join(bridge.dir, "cli"), TERM: "xterm-256color" },
      terminal: { cols: 100, rows: 30, data: (_, bytes) => void (screen += decoder.decode(bytes, { stream: true })) },
    });
    const shown = (text: string) => until(() => screen.includes(text)).catch(() => Promise.reject(new Error(`No ${JSON.stringify(text)} in ${JSON.stringify(screen)}`)));
    await shown("vm$ ");
    const [remote] = [...bridge.vms.terminals.values()].slice(-1);
    return {
      shown,
      remote: remote!.child,
      type: (text: string) => void child.terminal!.write(text),
      resize: (cols: number, rows: number) => child.terminal!.resize(cols, rows),
      /** The process of `vb` itself. */
      pid: () => Number(Bun.spawnSync(["pgrep", "-P", String(child.pid), "bun"]).stdout.toString().trim()),
      async end() {
        await child.exited;
        return Bun.stripANSI(screen.slice(screen.lastIndexOf("\x1b[?25h"))).trim();
      },
      screen: () => screen,
    };
  }
  const gone = () => until(() => bridge.vms.terminals.size === 0);

  test("runs commands in the VM's folder, follows the window's size and exits with the shell's code", async () => {
    const shell = await open();
    shell.type("stty size; pwd\r");
    await shell.shown("30 100\r\n");
    await shell.shown(`${vm.sandboxId}/workspace\r\n`);
    shell.resize(71, 19);
    // The size gets there on its own time.
    await Bun.sleep(300);
    shell.type("stty size; echo 'né 日本'\r");
    await shell.shown("19 71\r\nné 日本\r\n");
    // As a program that draws the screen moves down, without going back to the left.
    shell.type("stty -opost; printf 'one\\ntwo'; stty opost\r");
    await shell.shown("one\ntwo");
    // Ctrl+C is for the program on the VM.
    shell.type("sleep 100\r");
    await Bun.sleep(200);
    shell.type("\x03");
    shell.type("exit 7\r");
    expect(await shell.end()).toBe("same settings, code 7");
    await gone();
  }, 30_000);

  test("gives the terminal back and ends what ran when it is stopped, killed or cut off", async () => {
    const fullScreen = "printf '\\033[?1049h\\033[?1003hdrawn'; sleep 1000\r";
    const stopped = await open();
    stopped.type(fullScreen);
    await stopped.shown("hdrawn");
    process.kill(stopped.pid(), "SIGTERM");
    expect(await stopped.end()).toBe("same settings, code 143");
    const left = stopped.screen().slice(stopped.screen().lastIndexOf("drawn"));
    expect(left).toContain("\x1b[?1049l");
    expect(left).toContain("\x1b[?1003l");
    await gone();
    await stopped.remote.exited;

    // Nothing here can tell VM Bridge, which notices by itself.
    const killed = await open();
    killed.type("sleep 1000\r");
    process.kill(killed.pid(), "SIGKILL");
    await gone();
    await killed.remote.exited;

    const cut = await open();
    const { id } = bridge.db.one<{ id: string }>("SELECT id FROM clients")!;
    expect((await bridge.dashboard(`/clients/${id}`, {}, "DELETE")).ok).toBe(true);
    expect(await cut.end()).toBe("Lost the connection to VM Bridge, so the shell was closed.\r\nsame settings, code 1");
    await gone();
    const { token } = new Clients(bridge.db).createLink("Terminal");
    await bridge.vb(["login", `${bridge.origin()}/#token=${token}`]);
  }, 60_000);

  test("wakes a sleeping VM with the first key, which still reaches the shell, unless it is a new one", async () => {
    const shell = await open();
    shell.type("kept=yes\r");
    await shell.shown("kept=yes");
    await bridge.vb(["sleep", vm.name]);
    shell.type("echo $kept-$((40 + 2))\r");
    await shell.shown(`[Waiting for ${vm.name} to wake. Ctrl+C leaves.]`);
    await shell.shown("yes-42\r\n");

    await bridge.vb(["sleep", vm.name]);
    bridge.vms.forgetMemory(vm.sandboxId!);
    shell.type("echo lost-$((40 + 3))\r");
    await shell.shown("so this is a new shell]");
    shell.type("echo new-$((40 + 4))\r");
    await shell.shown("new-44\r\n");
    expect(shell.screen()).not.toContain("lost-43");

    // While it waits for a VM that does not come back, Ctrl+C is not the VM's.
    await bridge.vb(["sleep", vm.name]);
    bridge.vms.faults.wake = new Error("No machine is free");
    shell.type("a");
    await until(() => shell.screen().split("Ctrl+C leaves").length === 4);
    shell.type("\x03");
    expect(await shell.end()).toBe("same settings, code 130");
    // The shell it left asleep goes when the VM is back.
    bridge.vms.faults.wake = null;
    expect(bridge.vms.terminals.size).toBe(1);
    await until(() => bridge.vms.vms.get(vm.sandboxId!)?.state === "paused");
    await bridge.vb(["wake", vm.name]);
    await gone();
  }, 60_000);

  test("ends with the reason once the VM is not trusted, and does not open again", async () => {
    const shell = await open();
    shell.type("sleep 1000\r");
    expect((await bridge.dashboard(`/vms/${vm.id}/distrust`, {})).status).toBe(200);
    expect(await shell.end()).toContain(`${vm.name} is marked as not trusted, so VM Bridge does not use it.`);
    expect(await shell.end()).toEndWith("same settings, code 1");
    const wakes = bridge.vms.events.filter((event) => event.startsWith("wake")).length;
    shell.type("a");
    expect((await bridge.dashboard(`/vms/${vm.id}/wake`, {})).ok).toBe(false);
    expect(bridge.vms.events.filter((event) => event.startsWith("wake"))).toHaveLength(wakes);
    // What ran in it goes when the VM is back.
    await bridge.dashboard(`/vms/${vm.id}/trust`, {});
    await bridge.vb(["wake", vm.name]);
    await gone();
  }, 60_000);

  test("needs a terminal", async () => {
    expect(await bridge.vb(["shell", vm.name])).toEqual({ out: "", err: "vb shell needs a terminal for its keys and its screen. For a single command there is vb exec.\n", code: 1 });
  });
});
