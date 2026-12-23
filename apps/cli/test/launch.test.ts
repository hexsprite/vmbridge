import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("a prompt written while Claude Code started is printed when its terminal never opens", async () => {
  const dir = mkdtempSync(join(tmpdir(), "vmbridge-launch-"));
  const ready = Promise.withResolvers<void>();
  const requests: string[] = [];
  // In the place of VM Bridge, on a VM whose terminal cannot be opened.
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request, server) {
      if (server.upgrade(request)) return;
      requests.push(request.method);
      if (request.method === "DELETE") return new Response(null, { status: 202 });
      const event = { ready: { path: "/ws", projectId: "p", vmId: "v", vm: "vm1", name: "ab12", branch: "claude/ab12\x1b]0;title\x07", base: null, terminal: { threadId: "t", terminalId: "claude", cwd: "/", command: "x", marker: "m", pid: null } } };
      return new Response(
        new ReadableStream({
          async start(controller) {
            controller.enqueue('{"step":"Starting Claude Code"}\n');
            await ready.promise;
            controller.enqueue(`${JSON.stringify(event)}\n`);
            controller.close();
          },
        }),
      );
    },
    websocket: {
      message(ws, message) {
        const { id, tag } = JSON.parse(String(message)) as { id: string; tag: string };
        if (tag === "terminal.attach") ws.send(JSON.stringify({ _tag: "Exit", requestId: id, exit: { _tag: "Failure", cause: [{ error: { message: "No terminal here." } }] } }));
      },
    },
  });
  try {
    const repo = join(dir, "repo");
    mkdirSync(repo);
    for (const args of [["init", "-q"], ["remote", "add", "origin", "https://github.com/acme/forge.git"]]) Bun.spawnSync(["git", ...args], { cwd: repo });
    writeFileSync(join(dir, "cli.json"), JSON.stringify({ url: server.url.origin, token: "secret" }));
    const from = (file: string) => JSON.stringify(join(import.meta.dir, "../src", file));
    const program = `import { launch } from ${from("launch.ts")};
import { claudeCode } from ${from("claude.ts")};
await launch(claudeCode, {}).catch((error) => {
  console.error(error.message);
  process.exit(1);
});`;
    let shown = "";
    const child = Bun.spawn([process.execPath, "-e", program], {
      cwd: repo,
      env: { PATH: process.env.PATH, HOME: dir, VMBRIDGE_HOME: dir, CLAUDE_CONFIG_DIR: dir, TERM: "xterm-256color" },
      terminal: { cols: 80, rows: 24, data: (_, bytes) => void (shown += Buffer.from(bytes).toString()) },
    });
    const flags = child.terminal!.localFlags;
    const sees = async (text: string) => {
      for (const end = Date.now() + 5_000; !Bun.stripANSI(shown).includes(text); await Bun.sleep(5)) {
        if (Date.now() > end) throw new Error(`Waited too long for "${text}" in: ${shown}`);
      }
    };
    await sees("Write your prompt");
    child.terminal!.write("fix the login");
    await sees("❯ fix the login");
    ready.resolve();
    expect(await child.exited).toBe(1);
    await Bun.sleep(20);
    expect(Bun.stripANSI(shown)).toMatch(/Your prompt was not sent:\r\nfix the login\r\n[^]*No terminal here\./);
    // The branch comes from the VM.
    expect(shown).toContain("Cleaning up claude/ab12 ]0;title  in the background.");
    expect(child.terminal!.localFlags).toBe(flags);
    expect(requests).toEqual(["POST", "DELETE"]);
  } finally {
    await server.stop(true);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an error from a VM is printed without its control characters", async () => {
  const dir = mkdtempSync(join(tmpdir(), "vmbridge-launch-"));
  let shown = "";
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response(`${JSON.stringify({ error: "No \x1b]0;title\x07room\nTry again" })}\n`) });
  try {
    for (const args of [["init", "-q"], ["remote", "add", "origin", "https://github.com/acme/forge.git"]]) Bun.spawnSync(["git", ...args], { cwd: dir });
    writeFileSync(join(dir, "cli.json"), JSON.stringify({ url: server.url.origin, token: "secret" }));
    const child = Bun.spawn([process.execPath, join(import.meta.dir, "../src/index.ts"), "claude"], {
      cwd: dir,
      env: { PATH: process.env.PATH, HOME: dir, VMBRIDGE_HOME: dir, CLAUDE_CONFIG_DIR: dir },
      terminal: { cols: 80, rows: 24, data: (_, bytes) => void (shown += Buffer.from(bytes).toString()) },
    });
    expect(await child.exited).toBe(1);
    await Bun.sleep(20);
    expect(Bun.stripANSI(shown)).toEndWith("No ]0;titleroom\r\nTry again\r\n");
  } finally {
    await server.stop(true);
    rmSync(dir, { recursive: true, force: true });
  }
});
