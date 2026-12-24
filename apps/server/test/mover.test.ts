import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { Preview } from "@opencoredev/sandbox-sdk";
import { copyFolder, scanFolder, stopMover } from "../src/vm/mover.ts";
import { folderBox } from "./folder-vms.ts";

let dir: string;
let from: ReturnType<typeof folderBox>;
let to: ReturnType<typeof folderBox>;
const folder = { path: "/workspace", skip: [".vmbridge"] };

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "vmbridge-mover-"));
  from = folderBox("a", join(dir, "a"));
  to = folderBox("b", join(dir, "b"));
});
afterEach(async () => {
  await Promise.all([from, to].map(({ box }) => stopMover(box)));
  Bun.spawnSync(["chmod", "-R", "u+rwX", dir]);
  rmSync(dir, { recursive: true, force: true });
});

const save = (path: string, data: string | Uint8Array) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, data);
};
const git = (cwd: string, ...args: string[]) => {
  const run = Bun.spawnSync(["git", "-c", "user.name=a", "-c", "user.email=a@example.com", ...args], { cwd });
  if (!run.success) throw new Error(run.stderr.toString());
  return run.stdout.toString();
};
const copy = (options: { signal?: AbortSignal; progress?: (bytes: number) => void } = {}) =>
  copyFolder({ box: from.box, folder }, { box: to.box, folder }, options.signal ?? new AbortController().signal, options.progress ?? (() => {}));
/** Bytes that do not compress, so a copy takes several parts. */
const noise = (megabytes: number) => {
  const data = new Uint8Array(megabytes * 1024 * 1024);
  for (let at = 0; at < data.length; at += 65_536) crypto.getRandomValues(data.subarray(at, at + 65_536));
  return data;
};

test("copies files with their modes, times, links and odd names, and nothing it was told to skip", async () => {
  const a = (path: string) => from.path(`workspace/${path}`);
  const b = (path: string) => to.path(`workspace/${path}`);
  save(a("app/run.sh"), "#!/bin/sh\n");
  chmodSync(a("app/run.sh"), 0o750);
  utimesSync(a("app/run.sh"), 1_600_000_000, 1_600_000_000);
  save(a("app/-n\nodd 'name' é"), "odd");
  save(a("app/empty"), "");
  mkdirSync(a("app/nothing"));
  symlinkSync("../app/run.sh", a("app/link"));
  symlinkSync("/nowhere", a("app/broken"));
  linkSync(a("app/run.sh"), a("app/same"));
  save(a("app/locked/file"), "read only");
  chmodSync(a("app/locked"), 0o555);
  save(a(".vmbridge/npm/tool"), "installed again");
  const big = noise(30);
  save(a("big.bin"), big);
  const seen: number[] = [];

  const { files, bytes } = await copy({ progress: (read) => void seen.push(read) });

  expect(files).toBe(11);
  expect(bytes).toBeGreaterThan(big.length);
  expect(readFileSync(b("big.bin")).equals(big)).toBe(true);
  expect(statSync(b("app/run.sh"))).toMatchObject({ mtimeMs: 1_600_000_000_000 });
  expect(statSync(b("app/run.sh")).mode & 0o7777).toBe(0o750);
  expect(statSync(b("app/run.sh")).ino).toBe(statSync(b("app/same")).ino);
  expect(statSync(b("app/locked")).mode & 0o7777).toBe(0o555);
  expect(readFileSync(b("app/locked/file"), "utf8")).toBe("read only");
  expect(readFileSync(b("app/-n\nodd 'name' é"), "utf8")).toBe("odd");
  expect(lstatSync(b("app/nothing")).isDirectory()).toBe(true);
  expect([readlinkSync(b("app/link")), readlinkSync(b("app/broken"))]).toEqual(["../app/run.sh", "/nowhere"]);
  expect(existsSync(b(".vmbridge/npm"))).toBe(false);
  // Several parts, each telling how far it is.
  expect(seen.length).toBeGreaterThan(3);
  expect(seen).toEqual(seen.toSorted((x, y) => x - y));
  // Neither VM ever had an archive on its disk, and nothing of the copy stays once it is stopped.
  await Promise.all([stopMover(from.box), stopMover(to.box)]);
  expect(existsSync(from.path("tmp/.vmbridge-move"))).toBe(false);
});

test("uncommitted, untracked and stashed work, and worktrees, open in Git on the other VM", async () => {
  const app = from.path("workspace/app");
  save(join(app, "a.txt"), "one\n");
  git(app, "init", "-q", "-b", "main");
  git(app, "add", ".");
  git(app, "commit", "-qm", "first");
  save(join(app, "a.txt"), "stashed\n");
  git(app, "stash", "-q");
  git(app, "worktree", "add", "-q", "-b", "fix", "../.worktrees/app/fix");
  save(join(app, "a.txt"), "changed\n");
  save(join(app, "new.txt"), "untracked\n");
  // The folders here are not at /workspace on both VMs, so the worktree names its checkout by a relative path.
  writeFileSync(from.path("workspace/.worktrees/app/fix/.git"), "gitdir: ../../../app/.git/worktrees/fix\n");
  save(from.path("workspace/.worktrees/app/fix/b.txt"), "in the worktree\n");

  await copy();

  const copied = to.path("workspace/app");
  expect(git(copied, "status", "--porcelain")).toBe(" M a.txt\n?? new.txt\n");
  expect(git(copied, "stash", "list")).toContain("WIP on main");
  expect(git(to.path("workspace/.worktrees/app/fix"), "status", "--porcelain", "--branch")).toBe("## fix\n?? b.txt\n");
  expect(git(copied, "fsck", "--full")).toBe("");
});

test("finds the packages an install brings back, but not a node_modules with files of the user's", async () => {
  const at = (path: string) => from.path(`workspace/${path}`);
  save(at("app/.gitignore"), "node_modules\n");
  save(at("app/node_modules/esbuild/node_modules/deep/index.js"), "x".repeat(50_000));
  save(at("tracked/.gitignore"), "node_modules\n");
  save(at("tracked/node_modules/patched/index.js"), "patched by hand");
  save(at("plain/node_modules/a/index.js"), "not in a repository");
  for (const name of ["app", "tracked"]) git(at(name), "init", "-q");
  git(at("tracked"), "add", "-f", "node_modules");

  const scan = await scanFolder(from.box, folder);

  expect(scan.packages).toEqual(["app/node_modules"]);
  expect(scan.packageBytes).toBeGreaterThanOrEqual(50_000);
  expect(scan.bytes).toBeGreaterThan(scan.packageBytes);
  expect(scan.home).toBe(from.path("home"));
  expect(scan.unreadable).toEqual([]);
});

test("names files the VM's user may not read, rather than leaving them out", async () => {
  save(from.path("workspace/db/secret"), "x");
  chmodSync(from.path("workspace/db/secret"), 0);
  expect((await scanFolder(from.box, folder)).unreadable).toEqual(["db/secret"]);
  await expect(copy()).rejects.toThrow("Reading the files failed");
});

test("a copy that differs from the original fails, naming the folder", async () => {
  save(from.path("workspace/app/data/log"), "one");
  save(from.path("workspace/big.bin"), noise(20));
  // Something still writes to the VM: the file changes after it was read for the copy.
  const preview = from.box.preview.bind(from.box);
  let changed = false;
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      const url = new URL(request.url);
      if (url.pathname === "/manifest" && !changed) {
        changed = true;
        writeFileSync(from.path("workspace/app/data/log"), "two");
      }
      return fetch(`${(await preview(0)).url}${url.pathname}${url.search}`, { method: request.method, headers: request.headers });
    },
  });
  from.box.preview = async () => ({ url: server.url.href });
  await expect(copy()).rejects.toThrow("The copy of /workspace/app/data does not match the original.");
  await server.stop(true);
});

test("an answer without a file part that is cut short is asked for again", async () => {
  save(from.path("workspace/app/a"), "x");
  const cut = new Set<string>();
  for (const { box } of [from, to]) {
    const preview = box.preview.bind(box);
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(request) {
        const { pathname, search } = new URL(request.url);
        const body = request.method === "GET" ? undefined : await request.arrayBuffer();
        const response = await fetch(`${(await preview(0)).url}${pathname}${search}`, { method: request.method, headers: request.headers, body });
        const answer = await response.arrayBuffer();
        const what = `${box.id} ${request.method} ${pathname}`;
        const short = !response.headers.get("x-sha256") && answer.byteLength > 1 && !cut.has(what);
        if (short) cut.add(what);
        return new Response(short ? answer.slice(0, answer.byteLength / 2) : answer, { status: response.status, headers: { ...Object.fromEntries(response.headers), "content-length": "" } });
      },
    });
    box.preview = async () => ({ url: server.url.href });
  }
  await copy();
  expect(readFileSync(to.path("workspace/app/a"), "utf8")).toBe("x");
  expect([...cut].some((what) => what.includes("/manifest"))).toBe(true);
}, 60_000);

test("requests that get lost, are cut short or answered by a proxy are sent again", async () => {
  const big = noise(40);
  save(from.path("workspace/big.bin"), big);
  let requests = 0;
  /** A provider's proxy that fails every third request in turn: before it arrives, after it did, or with its own page. */
  const flaky = (preview: () => Promise<Preview>) =>
    Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(request) {
        const url = new URL(request.url);
        const body = await request.arrayBuffer();
        const turn = ++requests % 9;
        if (turn === 3) return new Response("Bad gateway", { status: 502 });
        const response = await fetch(`${(await preview()).url}${url.pathname}${url.search}`, { method: request.method, headers: request.headers, body: request.method === "GET" ? undefined : body });
        if (turn === 6) return new Response("Gateway timeout", { status: 504 });
        const answer = await response.arrayBuffer();
        if (turn === 0) return new Response(answer.slice(0, answer.byteLength / 2), { status: response.status, headers: { "x-vmbridge-mover": "1", "x-sha256": response.headers.get("x-sha256") ?? "" } });
        return new Response(answer, { status: response.status, headers: response.headers });
      },
    });
  const proxies = [from, to].map(({ box }) => {
    const preview = box.preview.bind(box);
    const proxy = flaky(() => preview(0));
    box.preview = async () => ({ url: proxy.url.href });
    return proxy;
  });
  await copy();
  expect(readFileSync(to.path("workspace/big.bin")).equals(big)).toBe(true);
  expect(requests).toBeGreaterThan(9);
  await Promise.all(proxies.map((proxy) => proxy.stop(true)));
}, 60_000);

test("a disk that fills up, and a cancel, end the copy with the reason", async () => {
  save(from.path("workspace/app/a"), "x");
  // A file where a folder has to go, as tar would fail on a full disk.
  save(to.path("workspace/app"), "in the way");
  chmodSync(to.path("workspace"), 0o555);
  await expect(copy()).rejects.toThrow("Writing the files failed");
  chmodSync(to.path("workspace"), 0o755);

  save(from.path("workspace/big.bin"), noise(60));
  const cancelled = new AbortController();
  await expect(copy({ signal: cancelled.signal, progress: () => cancelled.abort(new Error("Cancelled.")) })).rejects.toThrow("Cancelled.");
});

test("only the move's own requests are answered", async () => {
  save(from.path("workspace/secret"), "x");
  const answers: number[] = [];
  const preview = to.box.preview.bind(to.box);
  to.box.preview = async (port) => {
    for (const headers of [{}, { "x-vmbridge-move": "guess" }] as Record<string, string>[]) {
      for (const path of ["/part/0", "/manifest"]) answers.push((await fetch(`http://127.0.0.1:${from.port}${path}`, { headers })).status);
    }
    return preview(port);
  };
  await copy();
  expect(answers).toEqual([403, 403, 403, 403]);
});
