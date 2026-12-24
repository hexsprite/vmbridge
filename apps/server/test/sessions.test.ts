import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Overview } from "@vmbridge/contracts";
import { openDatabase } from "../src/bun/sqlite.ts";
import { dashboardKey, databasePath, start } from "../src/index.ts";
import { threadActivity } from "../src/gateway/types.ts";
import { readableName } from "../src/model-name.ts";

const password = "sessions test password";
let cleanup = async () => {};
afterEach(() => {
  const run = cleanup;
  cleanup = async () => {};
  return run();
});

test("a VM's sessions name their agent and model as T3 lists them, and never by ID", async () => {
  const dir = mkdtempSync(join(tmpdir(), "vmbridge-sessions-"));
  const keys = dashboardKey(dir);
  await keys.set(password);
  keys.close();
  const db = openDatabase(databasePath(dir));
  for (const id of ["a1b2c3d4e5f6", "b1b2c3d4e5f6"]) db.run("INSERT INTO vms (id, provider, name, size, state, created_at) VALUES (?, 'e2b', 'vm1', 'medium', 'sleeping', 0)", id);
  const config = {
    environment: { environmentId: "env1", orchestrationProtocolVersion: 2 },
    providers: [
      { instanceId: "claudeAgent", driver: "claudeAgent", enabled: true, checkedAt: "2026-12-02T00:00:00Z", models: [{ slug: "claude-opus-5-6", name: "Claude Opus 5.6", aliases: ["opus"] }] },
      { instanceId: "codex", driver: "codex", enabled: false, models: [{ slug: "gpt-6.2-sol", name: "GPT-6.2-Sol" }] },
      { instanceId: "pi", driver: "pi", enabled: true, models: [{ slug: "local/my-model-2", name: "local/my-model-2" }] },
    ],
  };
  // Asleep for longer, so it still lists a model that is gone from the newer list, and has an older name for another.
  const older = {
    ...config,
    providers: [{
      instanceId: "claudeAgent", driver: "claudeAgent", enabled: true, checkedAt: "2026-11-02T00:00:00Z",
      models: [{ slug: "claude-opus-4-1", name: "Claude Opus 4.1 (old)" }, { slug: "claude-opus-5-6", name: "Preview" }],
    }],
  };
  const thread = (id: string, provider: string, model: string) => ({ id, projectId: null, title: id, status: "idle", providerInstanceId: provider, modelSelection: { provider, model } });
  const threads = [
    thread("t1", "claudeAgent", "claude-opus-5-6"),
    thread("t2", "claudeAgent", "opus"),
    thread("t3", "claudeAgent", "claude-opus-4-1"),
    thread("t4", "codex", "gpt-6.2-sol"),
    thread("t5", "codex", "gpt-7-luna"),
    thread("t6", "pi", "local/my-model-2"),
  ];
  const shell = { snapshotSequence: 1, projects: [], threads, archivedThreads: [] };
  for (const { id } of threads) db.run("INSERT INTO threads (id, vm_id) VALUES (?, 'a1b2c3d4e5f6')", id);
  db.run("INSERT INTO vm_snapshots (vm_id, config, shell) VALUES ('b1b2c3d4e5f6', ?, NULL)", JSON.stringify(older));
  db.run("INSERT INTO vm_snapshots (vm_id, config, shell) VALUES ('a1b2c3d4e5f6', ?, ?)", JSON.stringify(config), JSON.stringify(shell));
  db.close();

  const bridge = await start({ dir, host: "127.0.0.1", port: 0 });
  cleanup = async () => {
    await bridge.stop();
    rmSync(dir, { recursive: true, force: true });
  };
  const base = `http://127.0.0.1:${bridge.port}`;
  const login = await fetch(`${base}/admin/api/login`, { method: "POST", headers: { "content-type": "application/json", origin: base }, body: JSON.stringify({ key: password }) });
  const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
  const overview = (await (await fetch(`${base}/admin/api/overview`, { headers: { cookie } })).json()) as Overview;

  const claude = { kind: "claude", name: "Claude" } as const;
  const codex = { kind: "codex", name: "Codex" } as const;
  expect(overview.vms.find((vm) => vm.id === "a1b2c3d4e5f6")!.sessions.map(({ agent, model }) => ({ agent, model }))).toEqual([
    { agent: claude, model: "Claude Opus 5.6" },
    { agent: claude, model: "Claude Opus 5.6" },
    { agent: claude, model: "Claude Opus 4.1 (old)" },
    // The agent is switched off, which hides its models from T3.
    { agent: codex, model: "GPT-6.2-Sol" },
    { agent: codex, model: "GPT 7 Luna" },
    // An agent VM Bridge has no logo for keeps its name.
    { agent: { kind: null, name: "Pi" }, model: "My Model 2" },
  ]);
});

test("a model no one names gets a name from its ID", () => {
  expect(readableName("claude-opus-5-5")).toBe("Claude Opus 5.5");
  expect(readableName("anthropic/claude-sonnet-4.5")).toBe("Claude Sonnet 4.5");
  expect(readableName("claude-opus-4-6-20251117")).toBe("Claude Opus 4.6");
  expect(readableName("gpt_5_codex")).toBe("GPT 5 Codex");
});

test("a thread's status is decided as T3's sidebar decides it", () => {
  const at = "2026-11-28T10:00:00.000Z";
  const ms = Date.parse(at);
  const cases: [Record<string, unknown>, ReturnType<typeof threadActivity>][] = [
    // A question for the user outranks the run it belongs to.
    [{ status: "running", activeRunId: "r1", pendingRuntimeRequest: { kind: "user_input", createdAt: at } }, { state: "input", since: ms }],
    [{ status: "running", pendingRuntimeRequest: { kind: "command_execution_approval" } }, { state: "approval", since: null }],
    // T3 refreshes a sign-in without the user.
    [{ status: "running", activityRunStartedAt: at, pendingRuntimeRequest: { kind: "auth_refresh", createdAt: at } }, { state: "working", since: ms }],
    [{ status: "running", activityRunStartedAt: at }, { state: "working", since: ms }],
    [{ status: "running", latestRunStartedAt: at, blockedOnThreadWait: true }, { state: "waiting", since: ms }],
    [{ status: "queued" }, { state: "starting", since: null }],
    [{ status: "completed", latestRunCompletedAt: at, pendingBackgroundTasks: [{ id: "b1" }] }, { state: "waiting", since: null }],
    [{ status: "completed", latestRunCompletedAt: at }, { state: "done", since: ms }],
    [{ status: "failed", latestRunCompletedAt: at }, { state: "failed", since: ms }],
    [{ status: "interrupted" }, { state: "idle", since: null }],
    [{ status: "idle" }, { state: "idle", since: null }],
  ];
  for (const [thread, activity] of cases) expect(threadActivity(thread)).toEqual(activity);
});
