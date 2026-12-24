import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { copyPartBytes, type DeviceVm } from "@vmbridge/contracts";
import { localBridge, until } from "./local-bridge.ts";

// The VM's side runs here, and its commands are Linux's.
describe.skipIf(process.platform !== "linux")("vb cp", () => {
  let bridge: Awaited<ReturnType<typeof localBridge>>;
  let vm: DeviceVm;
  /** The VM's home folder and /workspace, here. */
  let home: string;
  let workspace: string;
  beforeAll(async () => {
    bridge = await localBridge();
    vm = JSON.parse((await bridge.vb(["new", "--json"])).out) as DeviceVm;
    home = bridge.vms.home(vm.sandboxId!);
    workspace = join(home, "workspace");
  }, 30_000);
  afterEach(() => void (bridge.vms.faults.write = async () => {}));
  afterAll(() => bridge.stop());

  /** A folder here with these files in it. */
  function folder(files: Record<string, string | Uint8Array> = {}) {
    const dir = mkdtempSync(join(bridge.dir, "files-"));
    for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
    return dir;
  }
  /** What copies left behind on the VM. */
  const leftovers = () => (existsSync(join(workspace, ".vmbridge/copies")) ? readdirSync(join(workspace, ".vmbridge/copies")) : []);
  const failed = (err: string) => ({ out: "", err: `${err}\n`, code: 1 });

  test("wakes the VM, and keeps the bytes, the mode and any name, both ways", async () => {
    await bridge.vb(["sleep", vm.name]);
    const names = [`-rf it's "$HOME" \`id\` $(id) \\ 100%?#&.sh`, "line\nbreak: новый 日本\n"];
    const dir = folder({ [names[0]!]: "one", [names[1]!]: new Uint8Array([0, 255, 13, 10, 0]) });
    chmodSync(join(dir, names[0]!), 0o755);
    chmodSync(join(dir, names[1]!), 0o640);
    mkdirSync(join(workspace, "odd names"));
    const back = folder();
    for (const name of names) {
      expect(await bridge.vb(["cp", `./${name}`, `${vm.name}:odd names`], dir)).toMatchObject({ err: "", code: 0 });
      expect(await bridge.vb(["cp", `${vm.id}:/workspace/odd names/${name}`, "."], back)).toMatchObject({ err: "", code: 0 });
      for (const copy of [join(workspace, "odd names", name), join(back, name)]) {
        expect(readFileSync(copy)).toEqual(readFileSync(join(dir, name)));
        expect(statSync(copy).mode & 0o777).toBe(statSync(join(dir, name)).mode & 0o777);
      }
    }
    expect(leftovers()).toEqual([]);
    expect(readdirSync(back).sort()).toEqual([...names].sort());
  }, 60_000);

  test("copies a file of many parts and an empty one, to the home folder too", async () => {
    const large = crypto.getRandomValues(new Uint8Array(65_536));
    const bytes = new Uint8Array(copyPartBytes * 6 + 123).map((_, at) => large[at % 65_536]! ^ (at >> 16));
    const dir = folder({ large: bytes, empty: "" });
    // One part fails on the way, and goes through the second time.
    let writes = 0;
    bridge.vms.faults.write = async () => {
      if (++writes === 2) throw new Error("The provider hiccuped");
    };
    expect(await bridge.vb(["cp", "large", `${vm.name}:~/large`], dir)).toMatchObject({ err: "", code: 0 });
    expect(await bridge.vb(["cp", "empty", `${vm.name}:`], dir)).toMatchObject({ err: "", code: 0 });
    expect(Bun.hash(readFileSync(join(home, "large")))).toBe(Bun.hash(bytes));
    expect(writes).toBe(8);
    const back = folder();
    expect(await bridge.vb(["cp", `${vm.name}:~/large`, "copy"], back)).toMatchObject({ err: "", code: 0 });
    expect(await bridge.vb(["cp", `${vm.name}:empty`, back])).toMatchObject({ err: "", code: 0 });
    expect(Bun.hash(readFileSync(join(back, "copy")))).toBe(Bun.hash(bytes));
    expect(statSync(join(back, "empty")).size).toBe(0);
    expect(leftovers()).toEqual([]);
  }, 60_000);

  test("replaces a file only with --force, and what a link points to rather than the link", async () => {
    const dir = folder({ new: "new", old: "old" });
    writeFileSync(join(workspace, "taken"), "old");
    symlinkSync(join(workspace, "taken"), join(workspace, "link"));
    symlinkSync("old", join(dir, "link"));
    const onVm = failed("That file already exists on the VM. Add --force to replace it.");
    expect(await bridge.vb(["cp", "new", `${vm.name}:taken`], dir)).toEqual(onVm);
    expect(await bridge.vb(["cp", "new", `${vm.name}:link`], dir)).toEqual(onVm);
    expect(await bridge.vb(["cp", `${vm.name}:taken`, "link"], dir)).toEqual(failed("link already exists. Add --force to replace it."));
    expect([readFileSync(join(workspace, "taken"), "utf8"), readFileSync(join(dir, "old"), "utf8")]).toEqual(["old", "old"]);

    expect(await bridge.vb(["cp", "new", `${vm.name}:link`, "--force"], dir)).toMatchObject({ err: "", code: 0 });
    expect(await bridge.vb(["cp", `${vm.name}:taken`, "link", "--force"], dir)).toMatchObject({ err: "", code: 0 });
    expect([readFileSync(join(workspace, "taken"), "utf8"), readFileSync(join(dir, "old"), "utf8")]).toEqual(["new", "new"]);
    expect(existsSync(join(workspace, "link")) && readdirSync(dir).sort()).toEqual(["link", "new", "old"]);
  }, 60_000);

  test("does not replace a file that appears while it copies", async () => {
    const dir = folder({ late: "mine" });
    bridge.vms.faults.write = async () => writeFileSync(join(workspace, "late"), "theirs");
    expect(await bridge.vb(["cp", "late", `${vm.name}:late`], dir)).toEqual(failed("That file already exists on the VM. Add --force to replace it."));
    expect(readFileSync(join(workspace, "late"), "utf8")).toBe("theirs");
    expect(leftovers()).toEqual([]);
  }, 30_000);

  test("leaves nothing behind when a copy changes on the way, fails or is stopped", async () => {
    const dir = folder({ file: "before" });
    const before = readdirSync(workspace);
    bridge.vms.faults.write = async () => writeFileSync(join(dir, "file"), "after!");
    expect(await bridge.vb(["cp", "file", `${vm.name}:changing`], dir)).toEqual(failed("The file changed while it was copied. Nothing was replaced. Try again."));

    bridge.vms.faults.write = async () => {
      throw new Error("The disk is full");
    };
    const full = await bridge.vb(["cp", "file", `${vm.name}:full`], dir);
    expect(full).toMatchObject({ out: "", code: 1 });

    let started = false;
    bridge.vms.faults.write = () => {
      started = true;
      return Bun.sleep(1_000);
    };
    const child = bridge.spawn(["cp", "file", `${vm.name}:stopped`], dir);
    await until(() => started);
    child.kill("SIGINT");
    expect([await child.exited, await child.stderr.text()]).toEqual([1, "Stopped. Nothing was copied.\n"]);
    await until(() => leftovers().length === 0);
    expect(readdirSync(workspace)).toEqual(before);
  }, 60_000);

  test("says what is wrong with a path", async () => {
    const dir = folder({ file: "text" });
    const cases: [string[], string][] = [
      [["cp", "nothing", `${vm.name}:`], "There is no file nothing."],
      [["cp", ".", `${vm.name}:`], ". is a folder. vb cp copies single files. Use git to move code."],
      [["cp", "file", `${vm.name}:nowhere/`], "There is no such folder on the VM."],
      [["cp", `${vm.name}:nothing`, "."], "There is no such file on the VM."],
      [["cp", `${vm.name}:/workspace`, "."], "That is a folder on the VM. vb cp copies single files. Use git to move code."],
      [["cp", "file", "nobody:"], "There is no VM nobody. `vb ls` lists them."],
      [["cp", "a:b", "c:d"], "vb cp copies between this computer and a VM, not between two VMs."],
    ];
    const answers = [];
    for (const [args] of cases) answers.push(await bridge.vb(args, dir));
    expect(answers).toEqual(cases.map(([, err]) => failed(err)));
    expect(readdirSync(dir)).toEqual(["file"]);
  }, 60_000);
});
