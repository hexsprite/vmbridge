import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sidebarConfig } from "../src/opencode-sidebar.ts";

const saved = { home: process.env.VMBRIDGE_HOME, config: process.env.OPENCODE_CONFIG_DIR };
let dir = "";
afterEach(() => {
  for (const [name, value] of [["VMBRIDGE_HOME", saved.home], ["OPENCODE_CONFIG_DIR", saved.config]] as const) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  rmSync(dir, { recursive: true, force: true });
});

test("OpenCode gets the user's own terminal plugins and then the sidebar, as the list it is given replaces theirs", () => {
  dir = mkdtempSync(join(tmpdir(), "vmb-sidebar-"));
  process.env.VMBRIDGE_HOME = join(dir, "vmbridge");
  process.env.OPENCODE_CONFIG_DIR = join(dir, "opencode");
  mkdirSync(process.env.OPENCODE_CONFIG_DIR);
  writeFileSync(join(process.env.OPENCODE_CONFIG_DIR, "cli.json"), `{\n  // theirs\n  "plugins": ["opencode.example", { "package": "./status" }],\n}\n`);

  const options = { repository: "medzimi", repositoryUrl: "https://github.com/acme/medzimi", vm: "vm-b593d5 (Boat)", status: "http://127.0.0.1:3774/opencode/p/w/vm/ab12cd34/vmbridge/status" };
  const folder = join(dir, "vmbridge", "opencode-sidebar");
  expect(JSON.parse(sidebarConfig(options))).toEqual({ plugins: ["opencode.example", { package: "./status" }, { package: folder, options }] });
  expect(existsSync(join(folder, "tui.tsx"))).toBe(true);

  rmSync(join(process.env.OPENCODE_CONFIG_DIR, "cli.json"));
  expect(JSON.parse(sidebarConfig(options))).toEqual({ plugins: [{ package: folder, options }] });
});

test("the sidebar names itself in each dev server request, page and WebSocket, as VM Bridge answers no browser there", async () => {
  dir = mkdtempSync(join(tmpdir(), "vmb-sidebar-"));
  process.env.VMBRIDGE_HOME = dir;
  sidebarConfig({ repository: "medzimi", repositoryUrl: null, vm: "vm", status: "http://127.0.0.1/vmbridge/status" });
  const source = /^function serve\([\s\S]*?^}$/m.exec(readFileSync(join(dir, "opencode-sidebar", "tui.tsx"), "utf8"))![0];
  const serve = new Function("token", `${source}\nreturn serve`)("token") as (target: string, port: number) => Bun.Server<unknown>;
  const asked: (string | null)[] = [];
  using bridge = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request, server) {
      asked.push(request.headers.get("x-vmbridge-sidebar"));
      return server.upgrade(request) ? undefined : new Response("page");
    },
    websocket: { open: (socket) => void socket.send("reload"), message() {} },
  });
  using local = serve(bridge.url.origin, 0);
  expect(await (await fetch(local.url)).text()).toBe("page");
  const socket = new WebSocket(`ws://127.0.0.1:${local.port}/`);
  expect(await new Promise((resolve) => (socket.onmessage = (event) => resolve(event.data)))).toBe("reload");
  socket.close();
  expect(asked).toEqual(["1", "1"]);
});
