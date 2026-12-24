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
    expect(shown).toContain("If you never used it, it is removed.");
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

test("`vb resume` opens a session in the agent it was made for, and lists every agent's without a terminal", async () => {
  const dir = mkdtempSync(join(tmpdir(), "vmbridge-launch-"));
  const requests: string[] = [];
  const at = "2026-11-28T12:00:00Z";
  const worktree = (name: string, agent: string) => ({ name, agent, branch: `${agent}/${name}`, base: "main", vm: "vm1", asleep: false, state: "waiting", pullRequest: null, lastPrompt: `ask ${agent}`, createdAt: at, lastUsedAt: at });
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const { pathname, searchParams } = new URL(request.url);
      const noted = searchParams.has("noted");
      requests.push(`${request.method} ${pathname}${noted ? " noted" : ""}`);
      if (request.method === "POST") return new Response(`${JSON.stringify({ error: `opening ${((await request.json()) as { resume: string }).resume}` })}\n`);
      // VM Bridge has not noted the second one yet.
      return Response.json({ project: "forge", worktrees: [worktree("aaaa1111", "codex"), ...(noted ? [] : [worktree("bbbb2222", "claude")])] });
    },
  });
  try {
    for (const args of [["init", "-q"], ["remote", "add", "origin", "https://github.com/acme/forge.git"]]) Bun.spawnSync(["git", ...args], { cwd: dir });
    writeFileSync(join(dir, "cli.json"), JSON.stringify({ url: server.url.origin, token: "secret" }));
    const run = async (...args: string[]) => {
      requests.length = 0;
      const child = Bun.spawn([process.execPath, join(import.meta.dir, "../src/index.ts"), ...args], {
        cwd: dir,
        env: { PATH: process.env.PATH, HOME: dir, VMBRIDGE_HOME: dir, CLAUDE_CONFIG_DIR: dir },
        stdout: "pipe",
        stderr: "pipe",
      });
      const [stdout, stderr] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
      await child.exited;
      return { shown: stdout + stderr, requests: [...requests] };
    };
    // Claude Code opens only in a terminal.
    const runInTerminal = async (...args: string[]) => {
      requests.length = 0;
      let shown = "";
      const child = Bun.spawn([process.execPath, join(import.meta.dir, "../src/index.ts"), ...args], {
        cwd: dir,
        env: { PATH: process.env.PATH, HOME: dir, VMBRIDGE_HOME: dir, CLAUDE_CONFIG_DIR: dir, TERM: "xterm-256color" },
        terminal: { cols: 80, rows: 24, data: (_, bytes) => void (shown += Buffer.from(bytes).toString()) },
      });
      await child.exited;
      await Bun.sleep(20);
      return { shown: Bun.stripANSI(shown), requests: [...requests] };
    };
    const listing = "GET /api/vmbridge/worktrees";
    const checked = await runInTerminal("resume", "bbbb2222");
    expect(checked.requests).toEqual([`${listing} noted`, listing, "POST /api/vmbridge/claude"]);
    expect(checked.shown).toContain("opening bbbb2222");

    const gone = await run("resume", "cccc3333");
    expect(gone.requests).toEqual([`${listing} noted`, listing]);
    expect(gone.shown).toContain("No session cccc3333 in this repository.");

    const all = await run("resume");
    expect(all.requests).toEqual([listing]);
    expect(all.shown).toContain("aaaa1111  Codex  codex/aaaa1111");
    expect(all.shown).toContain("bbbb2222  Claude Code  claude/bbbb2222");
    expect(all.shown).toEndWith("Open one with: vb resume <id>\n");
  } finally {
    await server.stop(true);
    rmSync(dir, { recursive: true, force: true });
  }
}, 20_000);
