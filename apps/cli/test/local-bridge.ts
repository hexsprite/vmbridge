import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Clients } from "../../server/src/auth/clients.ts";
import { openDatabase } from "../../server/src/bun/sqlite.ts";
import { dashboardKey, databasePath, start } from "../../server/src/index.ts";
import { providers } from "../../server/src/providers/index.ts";
import { Settings } from "../../server/src/settings.ts";
import { localVms } from "../../server/test/local-vms.ts";

const cli = join(import.meta.dir, "../src/index.ts");
const password = "correct horse battery";

/** A VM Bridge whose VMs are folders here (see `localVms`), with this machine's `vb` signed in to it. */
export async function localBridge(options: { github?: (dir: string) => Record<string, string> } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "vmbridge-local-"));
  const data = join(dir, "server");
  mkdirSync(join(dir, "home"));
  const vms = localVms(join(dir, "vms"), options.github?.(dir));
  const { open } = providers.boxd;
  providers.boxd.open = () => vms.driver;
  const key = dashboardKey(data);
  await key.set(password);
  key.close();
  const db = openDatabase(databasePath(data));
  const settings = new Settings(db);
  settings.set("providers", ["boxd"]);
  settings.set("defaultProvider", "boxd");
  settings.set("t3Version", "1.0.0");
  const { token } = new Clients(db).createLink("Terminal");
  const bridge = await start({ dir: data, host: "127.0.0.1", port: 0 });
  const origin = () => `http://127.0.0.1:${bridge.port}`;

  /** Starts the real CLI, with no terminal. */
  const spawn = (args: string[], cwd = dir, env: Record<string, string> = {}) =>
    Bun.spawn(["bun", cli, ...args], {
      cwd,
      env: { PATH: process.env.PATH ?? "", HOME: join(dir, "home"), VMBRIDGE_HOME: join(dir, "cli"), ...env },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
  const vb = async (args: string[], cwd?: string, env?: Record<string, string>) => {
    const child = spawn(args, cwd, env);
    const [out, err, code] = await Promise.all([child.stdout.text(), child.stderr.text(), child.exited]);
    return { out, err, code };
  };
  await vb(["login", `${origin()}/#token=${token}`]);

  let cookie = "";
  /** A request as the dashboard sends it. */
  const dashboard = async (path: string, body: object, method = "POST") => {
    const send = (to: string, content: object, method = "POST") =>
      fetch(`${origin()}/admin/api${to}`, { method, headers: { origin: origin(), cookie, "content-type": "application/json" }, body: JSON.stringify(content) });
    if (!cookie) cookie = (await send("/login", { key: password })).headers.get("set-cookie")!.split(";")[0]!;
    return send(path, body, method);
  };

  return {
    dir,
    db,
    settings,
    vms,
    vb,
    spawn,
    origin,
    dashboard,
    async stop() {
      await bridge.stop({ restarting: true });
      providers.boxd.open = open;
      vms.stop();
      db.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

export async function until(check: () => boolean, ms = 10_000) {
  for (const deadline = Date.now() + ms; !check(); ) {
    if (Date.now() > deadline) throw new Error("It did not happen in time.");
    await Bun.sleep(10);
  }
}
