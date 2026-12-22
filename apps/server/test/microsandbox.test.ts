import { afterEach, describe, expect, test } from "bun:test";
import { AgentEnvelopeCodec, type ByteTransport } from "@microsandbox/agent-client";
import { createSandbox } from "@opencoredev/sandbox-sdk";
import { providers, sizeOf } from "../src/providers/index.ts";
import { microsandbox } from "../src/providers/microsandbox.ts";

interface Call {
  method: string;
  url: URL;
  headers: Headers;
  body: Record<string, unknown>;
}

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

/** Encodes one length-prefixed binary agent protocol frame: `[len: u32 BE][id: u32 BE][flags: u8][CBOR envelope]`. */
function encodeFrame(id: number, flags: number, type: string, payload: unknown): Uint8Array {
  const codec = new AgentEnvelopeCodec();
  const body = codec.encode(5, type, codec.encodePayload(payload));
  const frame = new Uint8Array(4 + 5 + body.byteLength);
  const view = new DataView(frame.buffer);
  view.setUint32(0, 5 + body.byteLength, false);
  view.setUint32(4, id, false);
  frame[8] = flags;
  frame.set(body, 9);
  return frame;
}

/** An in-memory binary agent transport speaking the microsandbox relay handshake and `core.exec.*` / `core.fs.*`. */
function fakeAgentTransport() {
  const codec = new AgentEnvelopeCodec();
  const files = new Map<string, Uint8Array>();
  const dirs = new Set<string>(["/"]);
  const handles = new Map<number, { path: string; chunks: Uint8Array[] }>();
  let nextHandle = 1;
  const execRequests: Array<{ cmd: string; args: string[]; cwd?: string; env?: string[]; stdin: string }> = [];
  const receivedExecFrames: Array<{ id: number; cmd: string; args: string[] }> = [];
  const receivedSignals: Array<{ id: number; signal: number }> = [];
  const pendingExec = new Map<number, { req: { cmd: string; args: string[]; cwd?: string; env?: string[] }; stdin: Uint8Array[] }>();
  const pendingWrite = new Map<number, { handle: number; chunks: Uint8Array[] }>();

  const outQueue: Uint8Array[] = [];
  let outOffset = 0;
  let closed = false;
  let notifyRead: (() => void) | undefined;

  const push = (bytes: Uint8Array) => {
    outQueue.push(bytes);
    notifyRead?.();
    notifyRead = undefined;
  };

  // Relay handshake prologue: [id_min=1: u32 BE][id_max=1000: u32 BE] followed by core.ready frame.
  const prologue = new Uint8Array(8);
  const view = new DataView(prologue.buffer);
  view.setUint32(0, 1, false);
  view.setUint32(4, 1000, false);
  push(prologue);
  push(encodeFrame(0, 0, "core.ready", { agent_version: "0.8.6" }));

  let inBuf = new Uint8Array(0);
  const appendIn = (chunk: Uint8Array) => {
    const merged = new Uint8Array(inBuf.byteLength + chunk.byteLength);
    merged.set(inBuf, 0);
    merged.set(chunk, inBuf.byteLength);
    inBuf = merged;
  };

  const handleFrame = (id: number, flags: number, body: Uint8Array) => {
    const frame = codec.decode({ id, flags, body });
    if (frame.type === "core.fs.request") {
      const { op } = frame.decodePayload<{ op: Record<string, Record<string, unknown>> }>();
      const [kind, args] = Object.entries(op)[0]!;
      if (kind === "Mkdir") {
        dirs.add(String(args.path));
        push(encodeFrame(id, 0x01, "core.fs.response", { ok: true, data: null }));
        return;
      }
      if (kind === "OpenFile") {
        const path = String(args.path);
        const openOpts = args.options as { read?: boolean; write?: boolean; create?: boolean };
        if (openOpts.read && !files.has(path)) {
          push(encodeFrame(id, 0x01, "core.fs.response", { ok: false, error: `open: No such file or directory: ${path}` }));
          return;
        }
        const handle = nextHandle++;
        handles.set(handle, { path, chunks: [] });
        push(encodeFrame(id, 0x01, "core.fs.response", { ok: true, data: { Handle: handle } }));
        return;
      }
      if (kind === "Read") {
        const handle = Number(args.handle);
        const entry = handles.get(handle);
        const data = entry ? files.get(entry.path) : undefined;
        if (!data) {
          push(encodeFrame(id, 0x01, "core.fs.response", { ok: false, error: "read: No such file or directory" }));
          return;
        }
        if (data.byteLength > 0) push(encodeFrame(id, 0, "core.fs.data", { data }));
        push(encodeFrame(id, 0x01, "core.fs.response", { ok: true, data: null }));
        return;
      }
      if (kind === "Write") {
        pendingWrite.set(id, { handle: Number(args.handle), chunks: [] });
        return;
      }
      if (kind === "CloseHandle") {
        handles.delete(Number(args.handle));
        push(encodeFrame(id, 0x01, "core.fs.response", { ok: true, data: null }));
        return;
      }
      if (kind === "Stat") {
        const path = String(args.path);
        if (files.has(path)) {
          push(
            encodeFrame(id, 0x01, "core.fs.response", {
              ok: true,
              data: { Stat: { path, kind: "file", size: files.get(path)!.byteLength, mode: 0o100644, modified: 1700000000 } },
            }),
          );
        } else if (dirs.has(path)) {
          push(
            encodeFrame(id, 0x01, "core.fs.response", {
              ok: true,
              data: { Stat: { path, kind: "dir", size: 0, mode: 0o40755, modified: 1700000000 } },
            }),
          );
        } else {
          push(encodeFrame(id, 0x01, "core.fs.response", { ok: false, error: `stat: No such file or directory: ${path}` }));
        }
        return;
      }
      if (kind === "List") {
        const dir = String(args.path).replace(/\/+$/, "");
        const list = [...files.entries()]
          .filter(([p]) => p.startsWith(`${dir}/`) && !p.slice(dir.length + 1).includes("/"))
          .map(([path, data]) => ({ path, kind: "file", size: data.byteLength, mode: 0o100644, modified: 1700000000 }));
        push(encodeFrame(id, 0x01, "core.fs.response", { ok: true, data: { List: list } }));
        return;
      }
      if (kind === "Remove") {
        const path = String(args.path);
        if (!files.delete(path)) {
          push(encodeFrame(id, 0x01, "core.fs.response", { ok: false, error: `remove: No such file or directory: ${path}` }));
          return;
        }
        push(encodeFrame(id, 0x01, "core.fs.response", { ok: true, data: null }));
        return;
      }
      if (kind === "SetStat") {
        push(encodeFrame(id, 0x01, "core.fs.response", { ok: true, data: null }));
        return;
      }
    }

    if (frame.type === "core.fs.data") {
      const session = pendingWrite.get(id);
      if (!session) return;
      const { data } = frame.decodePayload<{ data: Uint8Array }>();
      if (data.byteLength > 0) {
        session.chunks.push(data);
      } else {
        const total = session.chunks.reduce((sum, c) => sum + c.byteLength, 0);
        const combined = new Uint8Array(total);
        let pos = 0;
        for (const chunk of session.chunks) {
          combined.set(chunk, pos);
          pos += chunk.byteLength;
        }
        const entry = handles.get(session.handle);
        if (entry) files.set(entry.path, combined);
        pendingWrite.delete(id);
        push(encodeFrame(id, 0x01, "core.fs.response", { ok: true, data: null }));
      }
      return;
    }

    if (frame.type === "core.exec.request") {
      const req = frame.decodePayload<{ cmd: string; args: string[]; cwd?: string; env?: string[] }>();
      receivedExecFrames.push({ id, cmd: req.cmd, args: req.args });
      pendingExec.set(id, { req, stdin: [] });
      push(encodeFrame(id, 0, "core.exec.started", { pid: 42 }));
      return;
    }

    if (frame.type === "core.exec.signal") {
      const { signal } = frame.decodePayload<{ signal: number }>();
      receivedSignals.push({ id, signal });
      pendingExec.delete(id);
      push(encodeFrame(id, 0x01, "core.exec.exited", { code: 137 }));
      return;
    }

    if (frame.type === "core.exec.stdin") {
      const session = pendingExec.get(id);
      if (!session) return;
      const { data } = frame.decodePayload<{ data: Uint8Array }>();
      if (data.byteLength > 0) {
        session.stdin.push(data);
        return;
      }
      pendingExec.delete(id);
      const stdinBytes = new Uint8Array(session.stdin.reduce((sum, c) => sum + c.byteLength, 0));
      let pos = 0;
      for (const chunk of session.stdin) {
        stdinBytes.set(chunk, pos);
        pos += chunk.byteLength;
      }
      const stdin = new TextDecoder().decode(stdinBytes);
      execRequests.push({ ...session.req, stdin });
      const cmdLine = session.req.args[1] ?? "";
      push(encodeFrame(id, 0, "core.exec.stdout", { data: new TextEncoder().encode(`ran:${cmdLine}:${stdin}`) }));
      push(encodeFrame(id, 0, "core.exec.stderr", { data: new TextEncoder().encode("note\n") }));
      push(encodeFrame(id, 0x01, "core.exec.exited", { code: 0 }));
    }
  };

  const transport: ByteTransport = {
    async read(maxBytes) {
      for (;;) {
        if (outQueue.length > 0) {
          const head = outQueue[0]!;
          const end = Math.min(head.byteLength, outOffset + maxBytes);
          const slice = head.subarray(outOffset, end);
          outOffset = end;
          if (outOffset >= head.byteLength) {
            outQueue.shift();
            outOffset = 0;
          }
          return slice;
        }
        if (closed) return null;
        await new Promise<void>((resolve) => {
          notifyRead = resolve;
        });
      }
    },
    async write(bytes) {
      appendIn(bytes);
      while (inBuf.byteLength >= 4) {
        const len = new DataView(inBuf.buffer, inBuf.byteOffset, 4).getUint32(0, false);
        if (inBuf.byteLength < 4 + len) break;
        const id = new DataView(inBuf.buffer, inBuf.byteOffset + 4, 4).getUint32(0, false);
        const flags = inBuf[8]!;
        const body = inBuf.slice(9, 4 + len);
        inBuf = inBuf.slice(4 + len);
        handleFrame(id, flags, body);
      }
    },
    async close() {
      closed = true;
      notifyRead?.();
      notifyRead = undefined;
    },
  };

  return { transport, files, dirs, execRequests, receivedExecFrames, receivedSignals, isClosed: () => closed };
}

function fakeApi(route: (call: Call) => { status?: number; body?: unknown } | unknown) {
  const calls: Call[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const call: Call = {
      method: init?.method ?? "GET",
      url: new URL(String(input)),
      headers: new Headers(init?.headers),
      body: init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {},
    };
    calls.push(call);
    const answer = route(call);
    if (answer && typeof answer === "object" && "status" in answer && typeof (answer as { status?: unknown }).status === "number") {
      const { status, body } = answer as { status: number; body?: unknown };
      return status === 204 ? new Response(null, { status }) : Response.json(body ?? {}, { status });
    }
    return Response.json(answer);
  }) as typeof fetch;
  return { calls, fetch: fetchImpl };
}

const sandboxId = "11111111-2222-3333-4444-555555555555";
const snapshotId = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";

describe("microsandbox VMs", () => {
  test("exec and files speak the guest agent protocol over the binary transport", async () => {
    const agent = fakeAgentTransport();
    const api = fakeApi((call) => {
      if (call.method === "POST" && call.url.pathname === "/v1/sandboxes") {
        const spec = call.body.spec as { name: string; labels: Record<string, string> };
        return { id: sandboxId, name: spec.name, status: "running", spec: { labels: spec.labels }, created_at: "2026-12-17T00:00:00Z" };
      }
      if (call.method === "GET" && call.url.pathname === `/v1/sandboxes/${sandboxId}`) {
        return { id: sandboxId, name: "sbx-1", status: "running", spec: { labels: { "sandbox-sdk-key": "vm-1", vmbridge: "b1" } } };
      }
      return { data: [] };
    });

    const provider = microsandbox({
      apiKey: "msb_secret",
      computeType: "shared",
      fetch: api.fetch,
      connectTransport: async () => agent.transport,
    });
    const box = await createSandbox(provider, {
      key: "vm-1",
      size: { cpu: 4, memoryMb: 8192, diskGb: 40 },
      labels: { vmbridge: "b1" },
      idleTimeoutMs: 3600_000,
    });

    expect(agent.dirs.has("/workspace")).toBe(true);

    const result = await box.run("echo hi", { stdin: "payload", env: { FOO: "bar" } });
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("echo hi");
    expect(result.stdout.endsWith(":payload")).toBe(true);
    expect(result.stderr).toBe("note\n");
    expect(agent.execRequests[0]?.env).toContain("FOO=bar");

    await box.files.write("/workspace/hello.txt", "world");
    expect(await box.files.read("/workspace/hello.txt")).toBe("world");
    expect((await box.files.stat("/workspace/hello.txt")).size).toBe(5);
    expect((await box.files.list("/workspace")).map((entry) => entry.path)).toContain("/workspace/hello.txt");
    await expect(box.files.read("/workspace/missing.txt")).rejects.toMatchObject({ code: "file_not_found" });
    await box.files.remove("/workspace/hello.txt");
    expect(agent.files.has("/workspace/hello.txt")).toBe(false);
  });

  test("driver create sends compute tier, disk size and safety-net timeouts; restore omits disk_size_mib", async () => {
    let status = "running";
    const api = fakeApi((call) => {
      if (call.method === "GET" && call.url.pathname === "/v1/sandboxes") return { data: [] };
      if (call.method === "POST" && call.url.pathname === "/v1/sandboxes") {
        const spec = call.body.spec as { name: string; labels: Record<string, string> };
        return { id: sandboxId, name: spec.name, status, spec: { labels: spec.labels } };
      }
      if (call.method === "GET" && call.url.pathname === `/v1/sandboxes/${sandboxId}`) {
        return { id: sandboxId, name: "sbx-test", status, spec: { labels: { "sandbox-sdk-key": "vm-1", vmbridge: "b1" } } };
      }
      return { data: [] };
    });
    globalThis.fetch = api.fetch;

    // Intercept the agent WebSocket connection by using the lower-level provider directly for create/restore body verification.
    const provider = microsandbox({
      apiKey: "msb_secret",
      computeType: "performance",
      fetch: api.fetch,
      connectTransport: async () => fakeAgentTransport().transport,
    });

    await createSandbox(provider, {
      key: "vm-1",
      size: { cpu: 4, memoryMb: 8192, diskGb: 40 },
      labels: { vmbridge: "b1" },
      idleTimeoutMs: 3600_000,
    });
    const freshCreate = api.calls.find((call) => call.method === "POST" && call.url.pathname === "/v1/sandboxes")!;
    expect(freshCreate.headers.get("authorization")).toBe("Bearer msb_secret");
    expect(freshCreate.body).toMatchObject({
      compute: { type: "performance" },
      spec: {
        source: "oci",
        reference: "ghcr.io/superradcompany/debian:12",
        resources: { vcpus: 4, memory_mib: 8192, disk_size_mib: 40 * 1024 },
        lifecycle: { ephemeral: false, idle_timeout_secs: 3600 },
        labels: { vmbridge: "b1", "sandbox-sdk-key": "vm-1" },
      },
    });
    expect((freshCreate.body.spec as { lifecycle: Record<string, unknown> }).lifecycle.max_duration_secs).toBeUndefined();

    await createSandbox(provider, {
      key: "vm-2",
      from: snapshotId,
      size: { cpu: 8, memoryMb: 16384 },
      labels: { vmbridge: "b1" },
      timeoutMs: 3600_000,
    });
    const restoreCreate = api.calls.filter((call) => call.method === "POST" && call.url.pathname === "/v1/sandboxes")[1]!;
    expect(restoreCreate.body).toMatchObject({
      compute: { type: "performance" },
      spec: {
        source: "disk_snapshot",
        disk_snapshot_ref: { type: "managed", id: snapshotId },
        resources: { vcpus: 8, memory_mib: 16384 },
        lifecycle: { ephemeral: false, max_duration_secs: 3600 },
      },
    });
    expect((restoreCreate.body.spec as { resources: Record<string, unknown> }).resources.disk_size_mib).toBeUndefined();
  });

  test("sleep stops the sandbox, wake waits out stopping and starts it, and snapshots stop, capture and restart", async () => {
    let status = "running";
    let snapshotReads = 0;
    let deleted = false;
    const services = new Map<string, { slug: string; url: string; status: string; target: { sandbox: string; port: number } }>();
    const api = fakeApi((call) => {
      if (call.method === "GET" && call.url.pathname === `/v1/sandboxes/${sandboxId}`) {
        if (deleted) return { status: 404, body: { code: "sandbox_not_found" } };
        if (status === "stopping") {
          status = "stopped";
          return { id: sandboxId, name: "sbx-life", status: "stopping", spec: { labels: {} } };
        }
        return { id: sandboxId, name: "sbx-life", status, spec: { labels: {} } };
      }
      if (call.method === "POST" && call.url.pathname === `/v1/sandboxes/${sandboxId}/stop`) {
        status = "stopping";
        for (const svc of services.values()) {
          if (svc.target.sandbox === "sbx-life") svc.status = "disabled";
        }
        return { id: sandboxId, name: "sbx-life", status };
      }
      if (call.method === "POST" && call.url.pathname === `/v1/sandboxes/${sandboxId}/start`) {
        status = "running";
        return { id: sandboxId, name: "sbx-life", status };
      }
      if (call.method === "POST" && call.url.pathname === "/v1/snapshots") {
        return { id: "op-1", status: "in_progress" };
      }
      if (call.method === "GET" && call.url.pathname === "/v1/snapshot-operations/op-1") {
        snapshotReads++;
        return {
          id: "op-1",
          status: "succeeded",
          result: { name: "vmbridge-base-1", location: { type: "managed", id: snapshotId } },
        };
      }
      if (call.method === "DELETE" && call.url.pathname === `/v1/snapshots/${snapshotId}`) {
        return { status: 204 };
      }
      if (call.method === "GET" && call.url.pathname.startsWith("/v1/services/")) {
        const slug = call.url.pathname.slice("/v1/services/".length);
        const existing = services.get(slug);
        return existing ?? { status: 404, body: { code: "service_not_found" } };
      }
      if (call.method === "POST" && call.url.pathname === "/v1/services") {
        const slug = String(call.body.slug);
        const target = call.body.target as { sandbox: string; port: number };
        const svc = { slug, url: `https://${slug}.microsandbox.app`, status: "enabled", target };
        services.set(slug, svc);
        return { status: 201, body: svc };
      }
      if (call.method === "POST" && call.url.pathname.startsWith("/v1/services/") && call.url.pathname.endsWith("/enable")) {
        const slug = call.url.pathname.slice("/v1/services/".length, -"/enable".length);
        const svc = services.get(slug);
        if (!svc) return { status: 404, body: { code: "service_not_found" } };
        svc.status = "enabled";
        return svc;
      }
      if (call.method === "GET" && call.url.pathname === "/v1/services") {
        return { data: [...services.values()], has_more: false };
      }
      if (call.method === "DELETE" && call.url.pathname.startsWith("/v1/services/")) {
        services.delete(call.url.pathname.slice("/v1/services/".length));
        return { status: 204 };
      }
      if (call.method === "DELETE" && call.url.pathname === `/v1/sandboxes/${sandboxId}`) {
        deleted = true;
        return { status: 204 };
      }
      return { data: [] };
    });
    globalThis.fetch = api.fetch;

    let saved = { apiKey: "msb_old_key", computeType: "shared" };
    const driver = providers.microsandbox.open({ values: saved, latest: () => saved });
    const box = await driver.connect(sandboxId);

    // Preview creates a microsandbox Service and caches its URL.
    const preview = await box.preview(3773);
    expect(preview.url).toBe("https://sbx-1111111122223333-p3773.microsandbox.app");
    expect(services.size).toBe(1);

    // Rotated key takes effect immediately on awake VMs; stop disables attached Services.
    saved = { apiKey: "msb_new_key", computeType: "shared" };
    await driver.sleep(box);
    const stopCall = api.calls.find((call) => call.method === "POST" && call.url.pathname.endsWith("/stop"))!;
    expect(stopCall.headers.get("authorization")).toBe("Bearer msb_new_key");
    expect(services.get("sbx-1111111122223333-p3773")?.status).toBe("disabled");

    // Wake waits for stopping -> stopped, calls /start, and re-enables disabled Services.
    const woken = await driver.wake({ key: "vm-1", size: sizeOf("microsandbox", "4x8"), labels: {}, ports: [3773], sandboxId, checkpoint: null });
    expect(api.calls.some((call) => call.method === "POST" && call.url.pathname.endsWith("/start"))).toBe(true);
    expect(api.calls.some((call) => call.method === "POST" && call.url.pathname === "/v1/services/sbx-1111111122223333-p3773/enable")).toBe(true);
    expect(status).toBe("running");
    expect(services.get("sbx-1111111122223333-p3773")?.status).toBe("enabled");

    // If a Service is disabled out-of-band, preview() re-enables it rather than creating a duplicate.
    services.get("sbx-1111111122223333-p3773")!.status = "disabled";
    const previewAfterWake = await woken.preview(3773);
    expect(previewAfterWake.url).toBe("https://sbx-1111111122223333-p3773.microsandbox.app");
    expect(services.get("sbx-1111111122223333-p3773")?.status).toBe("enabled");
    expect(services.size).toBe(1);

    // Snapshot stops, captures disk snapshot, polls op, and restarts sandbox.
    const captured = await driver.snapshot!(box);
    expect(captured).toBe(snapshotId);
    expect(snapshotReads).toBe(1);
    expect(status).toBe("running");

    await driver.deleteCheckpoint(snapshotId);
    expect(api.calls.some((call) => call.method === "DELETE" && call.url.pathname === `/v1/snapshots/${snapshotId}`)).toBe(true);

    // Destroy deletes the sandbox's Services before deleting the sandbox.
    await driver.destroy(sandboxId);
    expect(services.size).toBe(0);
    expect(deleted).toBe(true);
  });

  test("concurrent reconnects share one guest agent socket and displaced connects close cleanly", async () => {
    const agents: Array<ReturnType<typeof fakeAgentTransport>> = [];
    let releaseConnect: (() => void) | undefined;
    const api = fakeApi((call) => {
      if (call.method === "POST" && call.url.pathname === "/v1/sandboxes") {
        const spec = call.body.spec as { name: string; labels: Record<string, string> };
        return { id: sandboxId, name: spec.name, status: "running", spec: { labels: spec.labels } };
      }
      if (call.method === "GET" && call.url.pathname === `/v1/sandboxes/${sandboxId}`) {
        return { id: sandboxId, name: "sbx-race", status: "running", spec: { labels: { "sandbox-sdk-key": "vm-race" } } };
      }
      return { data: [] };
    });

    const provider = microsandbox({
      apiKey: "msb_secret",
      fetch: api.fetch,
      connectTransport: async () => {
        const agent = fakeAgentTransport();
        agents.push(agent);
        if (agents.length === 3) {
          await new Promise<void>((resolve) => {
            releaseConnect = resolve;
          });
        }
        return agent.transport;
      },
    });

    const box = await createSandbox(provider, { key: "vm-race", size: { cpu: 2, memoryMb: 4096, diskGb: 20 } });
    expect(agents.length).toBe(1);

    // Simulate a dropped agent socket, then fire two concurrent RPCs: only one reconnect should be dialed.
    await agents[0]!.transport.close();
    await Bun.sleep(10);
    const [a, b] = await Promise.all([box.run("echo one"), box.run("echo two")]);
    expect(a.stdout).toContain("echo one");
    expect(b.stdout).toContain("echo two");
    expect(agents.length).toBe(2);

    // Dropping the agent while a reconnect is mid-dial closes the displaced transport AND stops
    // all waiters on that invalidated dial from opening a new connection.
    await provider.close!(sandboxId);
    const runRaw = (command: string) =>
      provider
        .exec(sandboxId, { command, cwd: "/workspace", env: {}, timeoutMs: 30_000, onChunk: () => {} })
        .catch((error: unknown) => error);
    const pending1 = runRaw("echo three");
    const pending2 = runRaw("echo four");
    await Bun.sleep(10);
    expect(agents.length).toBe(3);
    const closing = provider.close!(sandboxId);
    releaseConnect!();
    await closing;
    const [err1, err2] = await Promise.all([pending1, pending2]);
    expect(err1).toMatchObject({ code: "unavailable" });
    expect(err2).toMatchObject({ code: "unavailable" });
    expect(agents[2]!.isClosed()).toBe(true);
    expect(agents.length).toBe(3);
  });

  test("exec cancellation during agent acquisition returns timedOut without closing the shared agent", async () => {
    let releaseConnect: (() => void) | undefined;
    let dialCount = 0;
    const api = fakeApi((call) => {
      if (call.method === "GET" && call.url.pathname === `/v1/sandboxes/${sandboxId}`) {
        return { id: sandboxId, name: "sbx-cancel", status: "running" };
      }
      return { data: [] };
    });

    const provider = microsandbox({
      apiKey: "msb_secret",
      fetch: api.fetch,
      connectTransport: async () => {
        dialCount++;
        const agent = fakeAgentTransport();
        await new Promise<void>((resolve) => {
          releaseConnect = resolve;
        });
        return agent.transport;
      },
    });

    const controller = new AbortController();
    const cancelled = provider.exec(sandboxId, {
      command: "echo never",
      cwd: "/workspace",
      env: {},
      timeoutMs: 30_000,
      signal: controller.signal,
      onChunk: () => {},
    });
    const peer = provider.exec(sandboxId, {
      command: "echo peer",
      cwd: "/workspace",
      env: {},
      timeoutMs: 30_000,
      onChunk: () => {},
    });
    await Bun.sleep(10);
    controller.abort();
    expect(await cancelled).toEqual({ exitCode: null, timedOut: true });
    releaseConnect!();
    expect(await peer).toEqual({ exitCode: 0, timedOut: false });
    expect(dialCount).toBe(1);
  });

  test("destroy propagates non-404 Service cleanup errors and times out if sandbox never disappears", async () => {
    const deletedServices: string[] = [];
    let sandboxDeleted = false;
    let failServiceDelete = true;
    const api = fakeApi((call) => {
      if (call.method === "GET" && call.url.pathname === `/v1/sandboxes/${sandboxId}`) {
        return { id: sandboxId, name: "sbx-destroy", status: "running" };
      }
      if (call.method === "GET" && call.url.pathname === "/v1/services") {
        return {
          data: [
            { slug: "svc-a", url: "https://svc-a.microsandbox.app", status: "enabled", target: { sandbox: "sbx-destroy", port: 3773 } },
            { slug: "svc-b", url: "https://svc-b.microsandbox.app", status: "enabled", target: { sandbox: "sbx-destroy", port: 4096 } },
          ],
        };
      }
      if (call.method === "DELETE" && call.url.pathname.startsWith("/v1/services/")) {
        const slug = call.url.pathname.slice("/v1/services/".length);
        deletedServices.push(slug);
        if (failServiceDelete && slug === "svc-a") return { status: 500, body: { error: "service delete failed" } };
        return { status: 204 };
      }
      if (call.method === "DELETE" && call.url.pathname === `/v1/sandboxes/${sandboxId}`) {
        sandboxDeleted = true;
        return { status: 204 };
      }
      return { data: [] };
    });

    const provider = microsandbox({ apiKey: "msb_secret", fetch: api.fetch, destroyTimeoutMs: 40 });
    await expect(provider.destroy(sandboxId)).rejects.toThrow("DELETE /services/{slug} failed");
    // Attempted all Services and kept the sandbox intact for retry.
    expect(deletedServices).toEqual(["svc-a", "svc-b"]);
    expect(sandboxDeleted).toBe(false);

    // Once Services clean up, if the sandbox still answers GET past destroyTimeoutMs, fail with timeout.
    failServiceDelete = false;
    await expect(provider.destroy(sandboxId)).rejects.toMatchObject({ code: "timeout" });
    expect(sandboxDeleted).toBe(true);
  });

  test("snapshot returns the ID when restart retry succeeds and deletes the capture if restart keeps failing", async () => {
    let status = "running";
    let startAttempts = 0;
    let failAllStarts = false;
    const deletedSnapshots: string[] = [];
    const api = fakeApi((call) => {
      if (call.method === "GET" && call.url.pathname === `/v1/sandboxes/${sandboxId}`) {
        return { id: sandboxId, name: "sbx-snap", status };
      }
      if (call.method === "POST" && call.url.pathname === `/v1/sandboxes/${sandboxId}/stop`) {
        status = "stopped";
        return { id: sandboxId, name: "sbx-snap", status };
      }
      if (call.method === "POST" && call.url.pathname === `/v1/sandboxes/${sandboxId}/start`) {
        startAttempts++;
        if (failAllStarts || startAttempts === 1) return { status: 500, body: { error: "transient start failure" } };
        status = "running";
        return { id: sandboxId, name: "sbx-snap", status };
      }
      if (call.method === "POST" && call.url.pathname === "/v1/snapshots") {
        return { id: "op-1", status: "succeeded", result: { name: "snap", location: { type: "managed", id: snapshotId } } };
      }
      if (call.method === "DELETE" && call.url.pathname === `/v1/snapshots/${snapshotId}`) {
        deletedSnapshots.push(snapshotId);
        return { status: 204 };
      }
      return { data: [] };
    });

    const provider = microsandbox({ apiKey: "msb_secret", fetch: api.fetch });
    // First start fails, retry succeeds -> returns captured snapshotId without deleting it.
    expect(await provider.snapshot!(sandboxId)).toEqual({ id: snapshotId });
    expect(startAttempts).toBe(2);
    expect(deletedSnapshots).toEqual([]);

    // Both start attempts fail -> deletes orphaned snapshot before throwing.
    // Also test failed rollback DELETE: retained and retried on the next destroy/snapshot.
    failAllStarts = true;
    let failDelete = true;
    let retryDeleted = false;
    const retryApi = fakeApi((call) => {
      if (call.method === "GET" && call.url.pathname === `/v1/sandboxes/${sandboxId}`) {
        if (retryDeleted) return { status: 404, body: { error: "gone" } };
        return { id: sandboxId, name: "sbx-snap", status };
      }
      if (call.method === "POST" && call.url.pathname === `/v1/sandboxes/${sandboxId}/stop`) {
        status = "stopped";
        return { id: sandboxId, name: "sbx-snap", status };
      }
      if (call.method === "POST" && call.url.pathname === `/v1/sandboxes/${sandboxId}/start`) {
        return { status: 500, body: { error: "persistent start failure" } };
      }
      if (call.method === "POST" && call.url.pathname === "/v1/snapshots") {
        return { id: "op-2", status: "succeeded", result: { name: "snap", location: { type: "managed", id: snapshotId } } };
      }
      if (call.method === "DELETE" && call.url.pathname === `/v1/snapshots/${snapshotId}`) {
        deletedSnapshots.push(snapshotId);
        if (failDelete) return { status: 500, body: { error: "delete busy" } };
        return { status: 204 };
      }
      if (call.method === "DELETE" && call.url.pathname === `/v1/sandboxes/${sandboxId}`) {
        retryDeleted = true;
        return { status: 204 };
      }
      return { data: [] };
    });
    const retryProvider = microsandbox({ apiKey: "msb_secret", fetch: retryApi.fetch });
    status = "running";
    await expect(retryProvider.snapshot!(sandboxId)).rejects.toThrow("POST /sandboxes/{id}/start failed");
    expect(deletedSnapshots).toEqual([snapshotId]);
    // Rollback DELETE failed; subsequent destroy sweeps the retained orphaned snapshot.
    failDelete = false;
    status = "stopped";
    await retryProvider.destroy(sandboxId);
    expect(deletedSnapshots).toEqual([snapshotId, snapshotId]);

    // Metadata lookup failure after op succeeds without result -> deletes by snapshotName.
    const deletedByName: string[] = [];
    const lookupApi = fakeApi((call) => {
      if (call.method === "GET" && call.url.pathname === `/v1/sandboxes/${sandboxId}`) {
        return { id: sandboxId, name: "sbx-snap", status: "stopped" };
      }
      if (call.method === "POST" && call.url.pathname === "/v1/snapshots") {
        return { id: "op-3", status: "succeeded", result: null };
      }
      if (call.method === "GET" && call.url.pathname.startsWith("/v1/snapshots/by-name/")) {
        return { status: 500, body: { error: "lookup failed" } };
      }
      if (call.method === "DELETE" && call.url.pathname.startsWith("/v1/snapshots/by-name/")) {
        deletedByName.push(call.url.pathname.slice("/v1/snapshots/by-name/".length));
        return { status: 204 };
      }
      return { data: [] };
    });
    const lookupProvider = microsandbox({ apiKey: "msb_secret", fetch: lookupApi.fetch });
    await expect(lookupProvider.snapshot!(sandboxId)).rejects.toThrow("GET /snapshots/by-name/{name} failed");
    expect(deletedByName).toHaveLength(1);
    expect(deletedByName[0]).toMatch(/^vmbridge-base-/);
  });

  test("exec cancels before writer admission without sending the command, and file I/O rejects truncated streams", async () => {
    const agent = fakeAgentTransport();
    let stallNextWrite = false;
    let releaseWrite: (() => void) | undefined;
    const stalledTransport: ByteTransport = {
      read: (max) => agent.transport.read(max),
      async write(bytes) {
        if (stallNextWrite) {
          stallNextWrite = false;
          await new Promise<void>((resolve) => {
            releaseWrite = resolve;
          });
        }
        await agent.transport.write(bytes);
      },
      close: () => agent.transport.close(),
    };
    const api = fakeApi((call) => {
      if (call.method === "GET" && call.url.pathname === `/v1/sandboxes/${sandboxId}`) {
        return { id: sandboxId, name: "sbx-writer", status: "running" };
      }
      return { data: [] };
    });
    const provider = microsandbox({
      apiKey: "msb_secret",
      fetch: api.fetch,
      connectTransport: async () => stalledTransport,
    });

    // Warm the connection first.
    expect(await provider.exec(sandboxId, { command: "echo warm", cwd: "/workspace", env: {}, timeoutMs: 30_000, onChunk: () => {} })).toEqual({
      exitCode: 0,
      timedOut: false,
    });

    // Stall the transport writer on command 1, queue command 2 (admitted to protocol-client's write queue),
    // and cancel command 2 while transport.write is stalled: exec rejects with outcome_unknown immediately,
    // and once the writer resumes and delivers command 2, the late-stream cleanup sends SIGKILL (signal 9) on its stream.
    stallNextWrite = true;
    const first = provider.exec(sandboxId, { command: "echo first", cwd: "/workspace", env: {}, timeoutMs: 30_000, onChunk: () => {} });
    await Bun.sleep(10);
    const controller = new AbortController();
    const cancelled = provider.exec(sandboxId, {
      command: "echo admitted-then-cancelled",
      cwd: "/workspace",
      env: {},
      timeoutMs: 30_000,
      signal: controller.signal,
      onChunk: () => {},
    });
    await Bun.sleep(10);
    controller.abort();
    await expect(cancelled).rejects.toMatchObject({ code: "outcome_unknown" });
    releaseWrite!();
    expect(await first).toEqual({ exitCode: 0, timedOut: false });
    await Bun.sleep(20);
    const admittedFrame = agent.receivedExecFrames.find((r) => r.args[1] === "echo admitted-then-cancelled");
    expect(admittedFrame).toBeDefined();
    expect(agent.receivedSignals).toContainEqual({ id: admittedFrame!.id, signal: 9 });

    // Pre-aborted signal returns timedOut without ever admitting or sending a command frame.
    const preAborted = new AbortController();
    preAborted.abort();
    const beforeCount = agent.receivedExecFrames.length;
    expect(
      await provider.exec(sandboxId, {
        command: "echo never-sent",
        cwd: "/workspace",
        env: {},
        timeoutMs: 30_000,
        signal: preAborted.signal,
        onChunk: () => {},
      }),
    ).toEqual({ exitCode: null, timedOut: true });
    expect(agent.receivedExecFrames.length).toBe(beforeCount);

    // Truncated / disconnected readFile & writeFile streams must throw outcome_unknown instead of succeeding.
    const codec = new AgentEnvelopeCodec();
    let mode: "truncate-read" | "disconnect-read" | "drop-write-ack" | "disconnect-write" = "truncate-read";
    const brokenTransport = (): ByteTransport => {
      const queue: Uint8Array[] = [];
      let off = 0;
      let closed = false;
      let wake: (() => void) | undefined;
      const send = (b: Uint8Array) => {
        queue.push(b);
        wake?.();
        wake = undefined;
      };
      const pro = new Uint8Array(8);
      new DataView(pro.buffer).setUint32(0, 1, false);
      new DataView(pro.buffer).setUint32(4, 1000, false);
      send(pro);
      send(encodeFrame(0, 0, "core.ready", { agent_version: "0.8.6" }));
      let buf = new Uint8Array(0);
      return {
        async read(max) {
          for (;;) {
            if (queue.length > 0) {
              const h = queue[0]!;
              const end = Math.min(h.byteLength, off + max);
              const slice = h.subarray(off, end);
              off = end;
              if (off >= h.byteLength) {
                queue.shift();
                off = 0;
              }
              return slice;
            }
            if (closed) return null;
            await new Promise<void>((r) => {
              wake = r;
            });
          }
        },
        async write(bytes) {
          const merged = new Uint8Array(buf.byteLength + bytes.byteLength);
          merged.set(buf, 0);
          merged.set(bytes, buf.byteLength);
          buf = merged;
          while (buf.byteLength >= 4) {
            const len = new DataView(buf.buffer, buf.byteOffset, 4).getUint32(0, false);
            if (buf.byteLength < 4 + len) break;
            const id = new DataView(buf.buffer, buf.byteOffset + 4, 4).getUint32(0, false);
            const flags = buf[8]!;
            const body = buf.slice(9, 4 + len);
            buf = buf.slice(4 + len);
            const frame = codec.decode({ id, flags, body });
            if (frame.type === "core.fs.request") {
              const { op } = frame.decodePayload<{ op: Record<string, unknown> }>();
              if ("OpenFile" in op) {
                send(encodeFrame(id, 0x01, "core.fs.response", { ok: true, data: { Handle: 1 } }));
              } else if ("Mkdir" in op || "CloseHandle" in op) {
                send(encodeFrame(id, 0x01, "core.fs.response", { ok: true, data: null }));
              } else if ("Read" in op && mode === "truncate-read") {
                // Terminal flag on partial data frame without core.fs.response -> stream.next() returns null.
                send(encodeFrame(id, 0x01, "core.fs.data", { data: new TextEncoder().encode("partial") }));
              } else if ("Read" in op && mode === "disconnect-read") {
                // Non-terminal partial data frame followed by disconnect -> stream.next() rejects with delivery: "unknown".
                send(encodeFrame(id, 0, "core.fs.data", { data: new TextEncoder().encode("partial") }));
                closed = true;
                wake?.();
              }
            } else if (frame.type === "core.fs.data" && mode === "drop-write-ack") {
              const { data } = frame.decodePayload<{ data: Uint8Array }>();
              if (data.byteLength === 0) {
                // Unexpected terminal frame instead of core.fs.response -> writeFile must reject.
                send(encodeFrame(id, 0x01, "core.fs.data", { data: new Uint8Array(0) }));
              }
            } else if (frame.type === "core.fs.data" && mode === "disconnect-write") {
              const { data } = frame.decodePayload<{ data: Uint8Array }>();
              if (data.byteLength === 0) {
                closed = true;
                wake?.();
              }
            }
          }
        },
        async close() {
          closed = true;
          wake?.();
        },
      };
    };

    const brokenProvider = microsandbox({ apiKey: "msb_secret", fetch: api.fetch, connectTransport: async () => brokenTransport() });
    await expect(brokenProvider.files.read(sandboxId, "/workspace/a.txt")).rejects.toMatchObject({ code: "outcome_unknown" });
    mode = "disconnect-read";
    await expect(brokenProvider.files.read(sandboxId, "/workspace/a.txt")).rejects.toMatchObject({ code: "outcome_unknown" });
    await brokenProvider.close!(sandboxId);
    mode = "drop-write-ack";
    await expect(brokenProvider.files.write(sandboxId, "/workspace/b.txt", new TextEncoder().encode("hi"))).rejects.toMatchObject({
      code: "outcome_unknown",
    });
    mode = "disconnect-write";
    await expect(brokenProvider.files.write(sandboxId, "/workspace/b.txt", new TextEncoder().encode("hi"))).rejects.toMatchObject({
      code: "outcome_unknown",
    });
  });

  test("driver.create checks CreateVm.signal before submitting POST and reports per-VM compute tier pricing", async () => {
    let createPosts = 0;
    const controller = new AbortController();
    const api = fakeApi((call) => {
      if (call.method === "GET" && call.url.pathname === "/v1/sandboxes") {
        // Abort while find(key) is in flight to verify cancellation stops before POST /sandboxes.
        controller.abort(new Error("cancelled during find"));
        return { data: [] };
      }
      if (call.method === "POST" && call.url.pathname === "/v1/sandboxes") {
        createPosts++;
        return {
          id: sandboxId,
          name: "sbx-perf",
          status: "running",
          compute: { type: "performance" },
          spec: { labels: { "vmbridge-compute-tier": "performance" }, resources: { vcpus: 4, memory_mib: 8192, disk_size_mib: 40960 } },
        };
      }
      if (call.method === "GET" && call.url.pathname === `/v1/sandboxes/${sandboxId}`) {
        return {
          id: sandboxId,
          name: "sbx-perf",
          status: "running",
          spec: { labels: { "vmbridge-compute-tier": "performance" }, resources: { vcpus: 4, memory_mib: 8192, disk_size_mib: 40960 } },
        };
      }
      if (call.method === "GET" && call.url.pathname === "/v1/sandboxes/sbx-unknown-tier") {
        return {
          id: "sbx-unknown-tier",
          name: "sbx-unknown",
          status: "running",
          spec: { labels: {}, resources: { vcpus: 4, memory_mib: 8192, disk_size_mib: 40960 } },
        };
      }
      if (call.method === "GET" && call.url.pathname === "/v1/sandboxes/sbx-null-disk") {
        return {
          id: "sbx-null-disk",
          name: "sbx-null-disk",
          status: "running",
          spec: { labels: { "vmbridge-compute-tier": "performance" }, resources: { vcpus: 4, memory_mib: 8192, disk_size_mib: null } },
        };
      }
      if (call.method === "GET" && call.url.pathname === "/v1/sandboxes/sbx-null-cpu") {
        return {
          id: "sbx-null-cpu",
          name: "sbx-null-cpu",
          status: "running",
          spec: { labels: { "vmbridge-compute-tier": "performance" }, resources: { vcpus: null, memory_mib: 8192, disk_size_mib: 40960 } },
        };
      }
      if (call.method === "GET" && call.url.pathname === "/v1/sandboxes/sbx-bad-disk") {
        return {
          id: "sbx-bad-disk",
          name: "sbx-bad-disk",
          status: "running",
          spec: { labels: { "vmbridge-compute-tier": "performance" }, resources: { vcpus: 4, memory_mib: 8192, disk_size_mib: "unknown" } },
        };
      }
      return { data: [] };
    });

    const originalFetch = globalThis.fetch;
    globalThis.fetch = api.fetch as unknown as typeof fetch;
    try {
      const driver = providers.microsandbox.open({ values: { apiKey: "msb_secret", computeType: "performance" } });
      await expect(
        driver.create({ key: "vm-cancel", size: sizeOf("microsandbox", "4x8"), labels: {}, ports: [3773], signal: controller.signal }),
      ).rejects.toThrow("cancelled during find");
      expect(createPosts).toBe(0);

      const perfInfo = await driver.machine!(sandboxId);
      expect(perfInfo.machine).toBe("4 vCPU, 8 GB, Performance");
      expect(perfInfo.runningHourly).toBeCloseTo(4 * 0.048 + 8 * 0.003 + 40 * 0.0000625, 6);
      expect(perfInfo.asleepHourly).toBeCloseTo(40 * 0.0000625, 6);

      const unknownInfo = await driver.machine!("sbx-unknown-tier");
      expect(unknownInfo.runningHourly).toBeNull();
      expect(unknownInfo.asleepHourly).toBeCloseTo(40 * 0.0000625, 6);

      const nullDiskInfo = await driver.machine!("sbx-null-disk");
      expect(nullDiskInfo.runningHourly).toBeNull();
      expect(nullDiskInfo.asleepHourly).toBeNull();

      const nullCpuInfo = await driver.machine!("sbx-null-cpu");
      expect(nullCpuInfo.runningHourly).toBeNull();
      expect(nullCpuInfo.asleepHourly).toBeCloseTo(40 * 0.0000625, 6);

      const badDiskInfo = await driver.machine!("sbx-bad-disk");
      expect(badDiskInfo.runningHourly).toBeNull();
      expect(badDiskInfo.asleepHourly).toBeNull();
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("clearing the saved API key fails open drivers and guest agent calls with auth without sending requests", async () => {
    const api = fakeApi((call) => {
      if (call.method === "GET" && call.url.pathname === `/v1/sandboxes/${sandboxId}`) {
        return { id: sandboxId, name: "sbx-auth", status: "running", spec: { labels: {} } };
      }
      return { data: [] };
    });
    globalThis.fetch = api.fetch;

    let saved: Record<string, string> = { apiKey: "msb_initial_key", computeType: "shared" };
    const driver = providers.microsandbox.open({ values: saved, latest: () => saved });
    await driver.verify();
    expect(api.calls).toHaveLength(1);
    expect(api.calls[0]?.headers.get("authorization")).toBe("Bearer msb_initial_key");

    // Removing the key in Accounts must stop open drivers from reusing the initial key.
    saved = { apiKey: "", computeType: "shared" };
    await expect(driver.verify()).rejects.toMatchObject({ code: "auth" });
    await expect(driver.states({})).rejects.toMatchObject({ code: "auth" });
    expect(api.calls).toHaveLength(1);

    // An already-open guest agent socket must also close and fail with auth once the key is removed,
    // and reconnect with the new key when rotated.
    const dialedKeys: string[] = [];
    const agents: Array<ReturnType<typeof fakeAgentTransport>> = [];
    let currentKey = "msb_ws_key_1";
    const provider = microsandbox({
      apiKey: () => currentKey,
      fetch: api.fetch,
      connectTransport: async (_id, key) => {
        dialedKeys.push(key);
        const agent = fakeAgentTransport();
        agents.push(agent);
        return agent.transport;
      },
    });
    expect(await provider.exec(sandboxId, { command: "echo ok", cwd: "/workspace", env: {}, timeoutMs: 30_000, onChunk: () => {} })).toEqual({
      exitCode: 0,
      timedOut: false,
    });
    expect(dialedKeys).toEqual(["msb_ws_key_1"]);

    currentKey = "";
    await expect(
      provider.exec(sandboxId, { command: "echo blocked", cwd: "/workspace", env: {}, timeoutMs: 30_000, onChunk: () => {} }),
    ).rejects.toMatchObject({ code: "auth" });
    expect(agents[0]?.isClosed()).toBe(true);
    expect(dialedKeys).toEqual(["msb_ws_key_1"]);

    currentKey = "msb_ws_key_2";
    expect(await provider.exec(sandboxId, { command: "echo rotated", cwd: "/workspace", env: {}, timeoutMs: 30_000, onChunk: () => {} })).toEqual({
      exitCode: 0,
      timedOut: false,
    });
    expect(dialedKeys).toEqual(["msb_ws_key_1", "msb_ws_key_2"]);
  });

  test("create rewrites quota_exceeded into a plain plan error while keeping the quota code", async () => {
    let errorCode = "quota_exceeded";
    const api = fakeApi((call) => {
      if (call.method === "GET" && call.url.pathname === "/v1/sandboxes") return { data: [] };
      if (call.method === "POST" && call.url.pathname === "/v1/sandboxes") {
        return { status: 403, body: { code: errorCode, error: "plan limit exceeded" } };
      }
      return { data: [] };
    });
    globalThis.fetch = api.fetch;

    const driver = providers.microsandbox.open({ values: { apiKey: "msb_secret", computeType: "shared" } });
    await expect(
      driver.create({ key: "vm-teams", size: sizeOf("microsandbox", "32x32"), labels: {}, ports: [3773] }),
    ).rejects.toMatchObject({
      code: "quota",
      message:
        "Your microsandbox plan does not allow this VM. Pick a smaller size, delete a VM or upgrade the plan. Builder goes up to 16 vCPU, 16 GB.",
    });

    // Other quota codes keep the HTTP error message rather than rewriting to the VM plan wording.
    errorCode = "service_quota_exceeded";
    await expect(
      driver.create({ key: "vm-svc-quota", size: sizeOf("microsandbox", "4x8"), labels: {}, ports: [3773] }),
    ).rejects.toMatchObject({
      code: "quota",
      message: expect.stringContaining("service_quota_exceeded"),
    });
  });
});
