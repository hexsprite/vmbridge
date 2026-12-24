import { afterAll, beforeAll, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { createServer, connect } from "node:net";
import { join } from "node:path";
import type { DeviceVm } from "@vmbridge/contracts";
import { localBridge } from "./local-bridge.ts";

let bridge: Awaited<ReturnType<typeof localBridge>>;
const large = new Uint8Array(30 * 1024 * 1024).map((_, at) => (at * 31 + (at >> 13)) & 255);
/** A dev server: pages, a socket for live updates, a large file and uploads. */
const site = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(request, server) {
    const { pathname } = new URL(request.url);
    if (pathname === "/live" && server.upgrade(request)) return undefined;
    if (pathname === "/large") return new Response(large);
    // More than VM Bridge would keep for one device.
    if (pathname === "/larger") return new Response(new Blob([large, large, large]));
    if (pathname === "/upload") return new Response(Bun.hash(await request.arrayBuffer()).toString());
    return new Response(`page ${pathname} for ${request.headers.get("host")}`);
  },
  websocket: { message: (socket, text) => void socket.send(`echo ${text}`) },
});
let vm: DeviceVm;
beforeAll(async () => {
  bridge = await localBridge();
  vm = await make(5173, site.port!);
}, 30_000);
afterAll(async () => {
  // Those a failed test left.
  for (const child of forwards) child.kill();
  await site.stop(true);
  await bridge.stop();
});

/** Makes a VM whose `port` is this computer's `real`. */
async function make(port: number, real: number) {
  const made = JSON.parse((await bridge.vb(["new", "--json"])).out) as DeviceVm;
  bridge.vms.servers.set(made.sandboxId!, new Map([[port, real]]));
  return made;
}

async function freePort() {
  const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const { port } = probe;
  await probe.stop();
  return port!;
}

const forwards = new Set<ReturnType<typeof bridge.spawn>>();
/** Runs `vb port` until it listens. */
async function forward(...args: string[]) {
  const child = bridge.spawn(["port", ...args]);
  forwards.add(child);
  const reader = child.stdout.getReader();
  const said = new TextDecoder().decode((await reader.read()).value);
  return {
    said,
    async stop() {
      child.kill("SIGINT");
      await child.exited;
      forwards.delete(child);
      return await child.stderr.text();
    },
  };
}

test("carries pages, a WebSocket, a large file and an upload, each connection in a tunnel of its own", async () => {
  const local = await freePort();
  const port = await forward(`${local}:5173`);
  expect(port.said).toBe(`localhost:${local} is port 5173 on ${vm.name}. Press Ctrl+C to stop.\n`);
  const origin = `http://localhost:${local}`;
  // A page opens many connections at once. The dev server sees them as its own.
  const pages = await Promise.all(Array.from({ length: 20 }, (_, at) => fetch(`${origin}/${at}`, { headers: { connection: "close" } }).then((page) => page.text())));
  expect(pages).toEqual(pages.map((_, at) => `page /${at} for localhost:${local}`));

  const socket = new WebSocket(`ws://localhost:${local}/live`);
  const answers: string[] = [];
  socket.onmessage = ({ data }) => answers.push(String(data)) === 2 && socket.close();
  socket.onopen = () => (socket.send("one"), socket.send("two"));
  await new Promise((resolve) => (socket.onclose = resolve));
  expect(answers).toEqual(["echo one", "echo two"]);

  expect(Bun.hash(await (await fetch(`${origin}/large`)).arrayBuffer())).toBe(Bun.hash(large));
  expect(await (await fetch(`${origin}/upload`, { method: "POST", body: large })).text()).toBe(Bun.hash(large).toString());
  expect(await port.stop()).toBe("");
}, 60_000);

/** Reads `/larger` as a program that stops for `pauseMs` early on, and answers the hash of what it got. */
function larger(port: number, pauseMs: number) {
  return new Promise<string>((resolve, reject) => {
    const hash = new Bun.CryptoHasher("sha256");
    let head: Buffer | null = Buffer.alloc(0);
    const socket = connect(port, "127.0.0.1", () => socket.write("GET /larger HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n"));
    socket.on("error", reject).on("end", () => resolve(hash.digest("hex")));
    socket.on("data", (bytes) => {
      if (!head) return void hash.update(bytes);
      head = Buffer.concat([head, bytes]);
      const end = head.indexOf("\r\n\r\n");
      if (end < 0) return;
      hash.update(head.subarray(end + 4));
      head = null;
      socket.pause();
      setTimeout(() => socket.resume(), pauseMs);
    });
  });
}

test("brings a large file whole over a network, or to a program, that is slow to take it", async () => {
  // A network between `vb port` and VM Bridge on which nothing moves for a while.
  const network = createServer((near) => {
    const far = connect(Number(new URL(bridge.origin()).port), "127.0.0.1");
    let carried = 0;
    near.on("data", (bytes) => far.write(bytes)).on("close", () => far.destroy()).on("error", () => {});
    far.on("close", () => near.end()).on("error", () => {});
    near.on("drain", () => far.resume());
    far.on("data", (bytes) => {
      const stalls = carried < 3_000_000 && (carried += bytes.length) >= 3_000_000;
      const full = !near.write(bytes);
      if (full || stalls) far.pause();
      if (stalls) setTimeout(() => far.resume(), 1_500);
    });
  });
  await new Promise<void>((resolve) => network.listen(0, "127.0.0.1", resolve));
  const signIn = join(bridge.dir, "cli", "cli.json");
  const direct = readFileSync(signIn, "utf8");
  writeFileSync(signIn, direct.replace(bridge.origin(), `http://127.0.0.1:${(network.address() as { port: number }).port}`));
  try {
    const local = await freePort();
    const port = await forward(`${local}:5173`, vm.name);
    const whole = new Bun.CryptoHasher("sha256").update(large).update(large).update(large).digest("hex");
    expect(await Promise.all([larger(local, 0), larger(local, 2_500)])).toEqual([whole, whole]);
    expect(await port.stop()).toBe("");
  } finally {
    writeFileSync(signIn, direct);
    network.close();
  }
}, 60_000);

test("listens on this computer only", async () => {
  const local = await freePort();
  const port = await forward(`${local}:5173`);
  const listening = Bun.spawnSync(["sh", "-c", `cat /proc/net/tcp /proc/net/tcp6 2>/dev/null | awk '$4 == "0A" {print $2}'`]).stdout.toString();
  const own = listening.split("\n").filter((line) => line.endsWith(`:${local.toString(16).toUpperCase().padStart(4, "0")}`));
  if (process.platform === "linux") {
    expect(own.length).toBeGreaterThan(0);
    for (const line of own) expect(["0100007F", "00000000000000000000000001000000"]).toContain(line.split(":")[0]!);
  }
  expect(await bridge.vb(["port", `${local}:5173`])).toMatchObject({ out: "", err: `Port ${local} is taken on this computer. Put a free one in front, such as vb port ${local + 1}:5173\n`, code: 1 });
  await port.stop();
}, 30_000);

test("passes on what a server says first, and what it answers once the other side is done", async () => {
  const greeter = createServer({ allowHalfOpen: true }, (socket) => {
    socket.write("hello\n");
    let got = "";
    socket.on("data", (data) => (got += data)).on("end", () => socket.end(`got ${got}`));
  });
  await new Promise<void>((resolve) => greeter.listen(0, "127.0.0.1", resolve));
  const other = await make(7000, (greeter.address() as { port: number }).port);
  const local = await freePort();
  const port = await forward(`${local}:7000`, other.name);
  const socket = connect(local, "127.0.0.1");
  expect(String(await new Promise((resolve) => socket.once("data", resolve)))).toBe("hello\n");
  socket.destroy();
  await port.stop();
  greeter.close();
  await bridge.vb(["rm", other.name, "--yes"]);
}, 30_000);

test("asks which VM when two have the port, and says why nothing answers", async () => {
  const other = await make(5173, site.port!);
  const both = await bridge.vb(["port", "5173"]);
  expect(both).toMatchObject({ out: "", code: 1 });
  expect(both.err).toStartWith("2 VMs have a server on port 5173: ");
  expect((await bridge.vb(["port", "4000"])).err).toBe("No awake VM has a server on port 4000. `vb ls` shows which VMs are awake.\n");
  expect((await bridge.vb(["port", "4000", other.name])).err).toBe(`Nothing listens on port 4000 on ${other.name}.\n`);
  expect((await bridge.vb(["port", "0"])).err).toStartWith("Usage: vb port");

  const local = await freePort();
  const port = await forward(`${local}:5173`, other.id);
  expect(await (await fetch(`http://localhost:${local}/`)).text()).toStartWith("page /");
  await bridge.vb(["sleep", other.name]);
  for (let tries = 0; tries < 2; tries++) expect(await fetch(`http://localhost:${local}/`).catch(() => "refused")).toBe("refused");
  await bridge.vb(["wake", other.name]);
  expect(await (await fetch(`http://localhost:${local}/`)).text()).toStartWith("page /");
  expect(await port.stop()).toContain(`${other.name} is not awake. Wake it with \`vb wake ${other.name}\`.\n`);
  await bridge.vb(["rm", other.name, "--yes"]);
}, 60_000);

test("ends once the VM is not trusted", async () => {
  const local = await freePort();
  const port = await forward(`${local}:5173`, vm.name);
  const socket = new WebSocket(`ws://localhost:${local}/live`);
  await new Promise((resolve) => (socket.onopen = resolve));
  const closed = new Promise((resolve) => (socket.onclose = resolve));
  expect((await bridge.dashboard(`/vms/${vm.id}/distrust`, {})).status).toBe(200);
  await closed;
  await expect(fetch(`http://localhost:${local}/1`)).rejects.toThrow();
  expect((await bridge.vb(["port", `${await freePort()}:5173`, vm.name])).code).toBe(1);
  await port.stop();
  await bridge.dashboard(`/vms/${vm.id}/trust`, {});
}, 30_000);
