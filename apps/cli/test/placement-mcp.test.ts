import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("the placement tool requires a human reply for creation and never returns the device token", async () => {
  const dir = mkdtempSync(join(tmpdir(), "placement-"));
  const sent: Record<string, unknown>[] = [];
  using server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(req) {
      expect(req.headers.get("authorization")).toBe("Bearer test-device");
      const body = await req.json() as Record<string, unknown>;
      sent.push(body);
      if (!body.create) return Response.json({ reason: "creation_required" }, { status: 409 });
      return Response.json({ projectId: "vmbridge-run-123", environmentId: "bridge", expiresAt: "later" });
    },
  });
  writeFileSync(join(dir, "cli.json"), JSON.stringify({ url: server.url.origin, token: "test-device" }));
  const child = Bun.spawn(["bun", join(import.meta.dir, "../src/index.ts"), "mcp"], {
    env: { HOME: dir, PATH: process.env.PATH, VMBRIDGE_HOME: dir, T3CODE_THREAD_ID: "parent" },
    stdin: "pipe", stdout: "pipe", stderr: "pipe",
  });
  try {
    const reader = child.stdout.pipeThrough(new TextDecoderStream()).getReader();
    let buffer = "";
    const exchange = async (data: object) => {
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...data }) + "\n");
      await child.stdin.flush();
      while (!buffer.includes("\n")) {
        const { value, done } = await reader.read();
        if (done) throw new Error("MCP exited before replying.");
        buffer += value;
      }
      const end = buffer.indexOf("\n");
      const line = buffer.slice(0, end);
      buffer = buffer.slice(end + 1);
      expect(line).not.toContain("test-device");
      return JSON.parse(line);
    };
    const init = await exchange({ id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: { elicitation: {} } } });
    expect(init.result.capabilities.tools).toBeDefined();
    expect((await exchange({ id: 2, method: "tools/list" })).result.tools[0].name).toBe("vmbridge_prepare_run");
    const args = { provider: "daytona", project: "acme/repo", senderEnvironmentId: "mac", runId: "build1" };
    const call = (id: number, extra = {}) => exchange({ id, method: "tools/call", params: { name: "vmbridge_prepare_run", arguments: { ...args, ...extra } } });
    expect((await call(3, { create: true })).result.isError).toBeTrue();
    expect(sent).toHaveLength(0);
    const ask = await call(4);
    expect(ask.method).toBe("elicitation/create");
    expect(ask.params.message).toContain("daytona");
    expect((await exchange({ id: ask.id, result: { action: "decline" } })).result.isError).toBeTrue();
    expect(sent).toHaveLength(1);
    const retry = await call(5);
    const result = await exchange({ id: retry.id, result: { action: "accept", content: { confirm: true } } });
    expect(result.result.structuredContent.projectId).toBe("vmbridge-run-123");
    expect(sent.map((row) => row.create)).toEqual([false, false, true]);
    expect(sent[2]).toMatchObject({ threadId: "parent", senderEnvironmentId: "mac", projectId: "acme/repo", launch: true });
    await exchange({ id: 6, method: "initialize", params: { capabilities: {} } });
    expect((await call(7)).result.isError).toBeTrue();
    expect(sent.map((row) => row.create)).toEqual([false, false, true, false]);
    rmSync(join(dir, "cli.json"));
    expect((await call(8)).result.isError).toBeTrue();
    expect(sent).toHaveLength(4);
  } finally {
    child.kill();
    await child.exited;
    rmSync(dir, { recursive: true, force: true });
  }
});
