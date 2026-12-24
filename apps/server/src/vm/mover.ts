// Copies a folder from one VM to another for a move to another provider (see moves.ts). VM Bridge relays it in parts,
// as not every provider's VMs can reach each other, and neither VM ever holds an archive on its disk.
import { randomBytes } from "node:crypto";
import type { Preview } from "@opencoredev/sandbox-sdk";
import type { Box } from "../providers/index.ts";
import { sleep } from "../runtime.ts";
import { previewTarget } from "./backend.ts";
import { put, quote, root, runProgram, t3Port, writes } from "./runtime.ts";

/** Outside /workspace, so the VM being moved keeps its files exactly as they were. */
const dir = "/tmp/.vmbridge-move";
const tokenHeader = "x-vmbridge-move";
/** Set on every answer of the program below, to tell it from one of the provider's proxy. */
const answerHeader = "x-vmbridge-mover";
/** Parts on their way at once. The sending VM keeps this many ready twice over, in memory. */
const lanes = 4;

/** A folder to copy, and the paths in it that stay behind. */
export interface Folder {
  path: string;
  skip: string[];
}

/** What a folder holds, from `scanFolder`. Sizes are what the files take on the disk. */
export interface Scan {
  cpu: string;
  home: string;
  files: number;
  bytes: number;
  /** Folders of installed packages Git ignores, which an install brings back. They count in `files` and `bytes`. */
  packages: string[];
  packageBytes: number;
  /** The first few files the VM's user may not read. */
  unreadable: string[];
}

/**
 * The program both VMs run, with the role and a config file as its arguments.
 *
 * `send` streams the folder as one compressed tar in numbered parts, and `receive` unpacks them in order as they come.
 * Both keep a few parts in memory only, and answer a part asked for or sent twice the same way, so a dropped request is
 * simply sent again. Then both list a checksum per folder, over every name, type, mode, time, link and byte in it, read
 * from their own disk, for VM Bridge to compare. Each answers only requests with the move's own token, and quits when
 * none came for a while.
 */
const script = String.raw`import { spawn, spawnSync } from "node:child_process";
import { createHash, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import { homedir } from "node:os";
import zlib from "node:zlib";

const [, self, role, configPath] = process.argv;
const config = JSON.parse(fs.readFileSync(configPath, "utf8"));
// File names are bytes. Latin-1 keeps any name exact in a string, and sorts names the same on both VMs.
const bytes = (text) => Buffer.from(text, "latin1");
const latin = (text) => Buffer.from(text).toString("latin1");
const shown = (path) => bytes(path).toString();
const base = latin(config.root);
const full = (path) => bytes(path ? base + "/" + path : base);
const skip = new Set(config.skip.map(latin));

// Every byte, as one write can take only part of them.
function print(text) {
  for (let rest = bytes(text); rest.length; ) rest = rest.subarray(fs.writeSync(1, rest));
}

// denied() gets what could not be read, which then counts as missing.
function* folders(denied = (path, error) => { throw error; }) {
  const pending = [""];
  while (pending.length) {
    const folder = pending.pop();
    const entries = [];
    let names = [];
    try { names = fs.readdirSync(full(folder), { encoding: "latin1" }).sort(); } catch (error) { denied(folder, error); }
    for (const name of names) {
      const path = folder ? folder + "/" + name : name;
      if (skip.has(path)) continue;
      let stat;
      try { stat = fs.lstatSync(full(path)); } catch (error) { denied(path, error); continue; }
      // A socket means nothing without the program that made it, and tar leaves it out too.
      if (stat.isSocket()) continue;
      entries.push({ name, path, stat });
      if (stat.isDirectory()) pending.push(path);
    }
    yield { folder, entries };
  }
}

// Installed packages: Git ignores the folder and tracks nothing in it.
function installed(folder) {
  const cwd = config.root + (folder && "/" + shown(folder));
  const git = (...args) => spawnSync("git", args, { cwd, encoding: "utf8" });
  return git("check-ignore", "-q", "node_modules").status === 0 && git("ls-files", "--", "node_modules").stdout === "";
}

function scan() {
  const found = { cpu: spawnSync("uname", ["-m"], { encoding: "utf8" }).stdout.trim(), home: homedir(), files: 0, bytes: 0, packages: [], packageBytes: 0, unreadable: [] };
  const within = new Set();
  const linked = new Set();
  // The VM is still in use, so a file can go between listing and reading it.
  const denied = (path, error) => { if (error.code !== "ENOENT" && found.unreadable.length < 5) found.unreadable.push(shown(path)); };
  for (const { folder, entries } of folders(denied)) {
    for (const { name, path, stat } of entries) {
      let packaged = within.has(folder);
      if (!packaged && name === "node_modules" && stat.isDirectory() && installed(folder)) {
        packaged = true;
        found.packages.push(shown(path));
      }
      if (packaged && stat.isDirectory()) within.add(path);
      if (stat.isFile()) {
        try { fs.accessSync(full(path), fs.constants.R_OK); } catch (error) { denied(path, error); }
      }
      found.files++;
      if (stat.nlink > 1 && !stat.isDirectory()) {
        const inode = stat.dev + ":" + stat.ino;
        if (linked.has(inode)) continue;
        linked.add(inode);
      }
      found.bytes += stat.blocks * 512;
      if (packaged) found.packageBytes += stat.blocks * 512;
    }
  }
  process.stdout.write(JSON.stringify(found));
}

function list() {
  for (const { entries } of folders()) print(entries.map(({ path }) => "./" + path + "\0").join(""));
}

function manifest() {
  const buffer = Buffer.allocUnsafe(1024 * 1024);
  for (const { folder, entries } of folders()) {
    const hash = createHash("sha256");
    let size = 0;
    for (const { name, path, stat } of entries) {
      const file = stat.isFile();
      const kind = file ? "file" : stat.isDirectory() ? "folder" : stat.isSymbolicLink() ? "link" : "other";
      hash.update(bytes([kind, kind === "link" ? 0 : stat.mode & 0o7777, file ? stat.size : 0, file ? Math.floor(stat.mtimeMs / 1000) : 0, name, ""].join("\0")));
      if (kind === "link") hash.update(fs.readlinkSync(full(path), { encoding: "buffer" })).update("\0");
      if (!file || !stat.size) continue;
      size += stat.size;
      const handle = fs.openSync(full(path), "r");
      try {
        for (let read; (read = fs.readSync(handle, buffer)); ) hash.update(buffer.subarray(0, read));
      } finally {
        fs.closeSync(handle);
      }
    }
    print(latin(JSON.stringify([shown(folder), entries.length, size, hash.digest("hex").slice(0, 32)]) + "\n"));
  }
}

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
// Until check() gives something, but answering before a provider's proxy gives up on the request.
async function soon(check) {
  for (let waited = 0; ; waited += 25) {
    const value = check();
    if (value || waited >= 15000) return value;
    await pause(25);
  }
}
const tail = (child) => {
  let text = "";
  child.stderr.on("data", (chunk) => { text = (text + chunk).slice(-600); });
  return () => text.trim();
};
const exit = (child) => new Promise((resolve) => child.on("close", (code) => resolve(code)));

function manifestRoute() {
  let lines = [];
  let state;
  return async (url) => {
    if (!state) {
      state = { done: false, failure: null };
      const child = spawn(process.execPath, [self, "manifest", configPath], { stdio: ["ignore", "pipe", "pipe"] });
      const errors = tail(child);
      let rest = "";
      child.stdout.setEncoding("utf8").on("data", (text) => {
        const parts = (rest + text).split("\n");
        rest = parts.pop();
        lines.push(...parts);
      });
      void exit(child).then((code) => { if (code === 0) state.done = true; else state.failure = errors() || "It stopped early."; });
    }
    const from = Number(url.searchParams.get("from"));
    await soon(() => state.done || state.failure || lines.length > from);
    if (state.failure) throw new Error("Checking the files failed: " + state.failure);
    const page = lines.slice(from, from + 4000);
    return { json: { lines: page, done: state.done && from + page.length === lines.length } };
  };
}

function send() {
  const command = 'set -o pipefail; "$1" "$2" list "$3" | tar --create --format=posix --pax-option=delete=atime,delete=ctime --sparse --null --no-recursion --files-from=- --file=-';
  const tar = spawn("bash", ["-c", command, "_", process.execPath, self, configPath], { cwd: config.root, stdio: ["ignore", "pipe", "pipe"] });
  const errors = tail(tar);
  const code = exit(tar);
  const parts = new Map();
  let made = 0;
  let packed = 0;
  let total = null;
  let failure = null;
  tar.stdout.on("data", (chunk) => { packed += chunk.length; });
  const add = (chunks) => parts.set(made++, Buffer.concat(chunks));
  void (async () => {
    let chunks = [];
    let length = 0;
    for await (const chunk of tar.stdout.pipe(zlib.createGzip({ level: 1 }))) {
      chunks.push(chunk);
      length += chunk.length;
      if (length < config.partBytes) continue;
      add(chunks);
      chunks = [];
      length = 0;
      while (parts.size >= config.ahead) await pause(10);
    }
    // A tar that failed ends its output too, so its answer decides whether this is the whole folder.
    if ((await code) !== 0) throw new Error(errors() || "tar failed.");
    if (length) add(chunks);
    total = made;
  })().catch((error) => { failure = error.message; });
  return async (url) => {
    const part = Number(url.pathname.slice("/part/".length));
    for (const kept of parts.keys()) if (kept < Number(url.searchParams.get("from"))) parts.delete(kept);
    await soon(() => failure || parts.has(part) || (total !== null && part >= total));
    if (failure) throw new Error("Reading the files failed: " + failure);
    const body = parts.get(part);
    if (body) return { body, headers: { "x-packed": String(packed), "x-sha256": createHash("sha256").update(body).digest("hex") } };
    return { json: { total } };
  };
}

function receive() {
  const tar = spawn("tar", ["--extract", "--preserve-permissions", "--no-same-owner", "--delay-directory-restore", "--file=-"], { cwd: config.root, stdio: ["pipe", "ignore", "pipe"] });
  const errors = tail(tar);
  const unzip = zlib.createGunzip();
  const waiting = new Map();
  let next = 0;
  let writing = false;
  let failure = null;
  let done = false;
  const fail = (error) => { failure ??= errors() || error.message; };
  tar.stdin.on("error", fail);
  unzip.on("error", fail);
  unzip.pipe(tar.stdin);
  void exit(tar).then((code) => { if (code === 0) done = true; else fail(new Error("tar failed.")); });
  async function unpack() {
    if (writing) return;
    writing = true;
    for (let body; !failure && (body = waiting.get(next)); ) {
      await new Promise((resolve) => { unzip.write(body, resolve); });
      waiting.delete(next++);
    }
    writing = false;
  }
  return async (url, request) => {
    if (url.pathname === "/end") {
      if (next !== Number(url.searchParams.get("parts"))) throw new Error("Some parts never arrived.");
      if (!unzip.writableEnded) unzip.end();
      await soon(() => failure || done);
    } else {
      const part = Number(url.pathname.slice("/part/".length));
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const body = Buffer.concat(chunks);
      // Damaged on the way. VM Bridge reads it from the other VM again.
      if (createHash("sha256").update(body).digest("hex") !== request.headers["x-sha256"]) return { status: 400, json: {} };
      if (part >= next && !waiting.has(part)) waiting.set(part, body);
      void unpack();
      await soon(() => failure || part < next);
    }
    if (failure) throw new Error("Writing the files failed: " + failure);
    const taken = url.pathname === "/end" ? done : Number(url.pathname.slice("/part/".length)) < next;
    return { status: taken ? 200 : 202, json: {} };
  };
}

function serve(copy) {
  const digest = (text) => createHash("sha256").update(String(text)).digest();
  const listed = manifestRoute();
  let idle;
  const rest = () => {
    clearTimeout(idle);
    idle = setTimeout(() => process.exit(0), config.idleMs);
  };
  const server = http.createServer(async (request, response) => {
    const answer = (status, body, headers = {}) => response.writeHead(status, { "${answerHeader}": "1", ...headers }).end(body);
    if (!timingSafeEqual(digest(config.token), digest(request.headers["${tokenHeader}"]))) return answer(403);
    rest();
    try {
      const url = new URL(request.url, "http://vm");
      const { status = 200, body, json, headers } = await (url.pathname === "/manifest" ? listed(url) : copy(url, request));
      answer(status, body ?? JSON.stringify(json), headers);
    } catch (error) {
      answer(500, error.message);
    }
    rest();
  });
  server.requestTimeout = 0;
  server.on("error", (error) => { console.error(error.message); process.exit(1); });
  server.listen(config.port, "0.0.0.0", () => fs.writeFileSync(config.ready, "ready"));
  rest();
}

if (role === "scan") scan();
else if (role === "list") list();
else if (role === "manifest") manifest();
else serve(role === "send" ? send() : receive());
`;

const program = (config: object) => [
  "umask 077",
  put,
  writes({ [`${dir}/mover.mjs`]: script, [`${dir}/config.json`]: JSON.stringify(config) }),
  `. ${root}/env`,
  `tar --version 2>/dev/null | grep -q GNU || { echo "GNU tar is missing on the VM." >&2; exit 1; }`,
];

/** Lists what is in a folder, without changing anything on the VM. */
export async function scanFolder(box: Box, folder: Folder, signal?: AbortSignal): Promise<Scan> {
  const config = { root: folder.path, skip: folder.skip };
  const output = await runProgram(box, [...program(config), `node ${dir}/mover.mjs scan ${dir}/config.json`].join("\n"), "Reading the VM's files", 10 * 60_000, signal);
  return JSON.parse(output) as Scan;
}

/** Ends the program on a VM and removes it. Fine when it never ran. */
export async function stopMover(box: Box) {
  await runProgram(
    box,
    `if [ -s ${dir}/pid ]; then
  pid="$(cat ${dir}/pid)"
  # After a restart of the VM, the number can belong to another program.
  if tr '\\0' ' ' < "/proc/$pid/cmdline" 2>/dev/null | grep -qF ${dir}/mover.mjs; then
    kill -TERM -- "-$pid" 2>/dev/null || true
    # Where the VM's first process reaps no others, an ended one stays listed as a zombie.
    for _ in $(seq 50); do grep -qs '^State:[[:space:]]*[^Z[:space:]]' "/proc/$pid/status" || break; sleep 0.1; done
    kill -KILL -- "-$pid" 2>/dev/null || true
  fi
fi
rm -rf ${dir}`,
    "Stopping the copy",
    30_000,
  );
}

/** One end of a copy: the program on a VM, reached on T3's port, as T3 is not running there. */
class End {
  private preview?: Promise<Preview>;
  private readonly token = randomBytes(32).toString("hex");

  constructor(
    private readonly box: Box,
    private readonly signal: AbortSignal,
  ) {}

  async start(role: "send" | "receive", folder: Folder) {
    await stopMover(this.box);
    const config = { root: folder.path, skip: folder.skip, port: t3Port, token: this.token, ready: `${dir}/ready`, idleMs: 30 * 60_000, partBytes: 8 * 1024 * 1024, ahead: lanes * 2 };
    await runProgram(
      this.box,
      [
        ...program(config),
        `mkdir -p ${quote(folder.path)}`,
        // Its own process group, so stopping it also stops tar.
        `setsid bash -c 'echo $$ > ${dir}/pid; exec node ${dir}/mover.mjs ${role} ${dir}/config.json' > ${dir}/log 2>&1 < /dev/null &`,
        `for _ in $(seq 100); do if [ -s ${dir}/ready ]; then exit 0; fi; sleep 0.1; done`,
        `tail -c 600 ${dir}/log >&2`,
        "exit 1",
      ].join("\n"),
      "Starting the copy",
      60_000,
      this.signal,
    );
  }

  /** Sends one request, again when it got lost or the provider's proxy answered instead. What the program says is final. */
  async ask(path: string, init: { method?: string; body?: ArrayBuffer; headers?: Record<string, string> } = {}) {
    let reason = "";
    for (const pause of [500, 1_000, 2_000, 5_000, 10_000, 20_000, 0]) {
      this.signal.throwIfAborted();
      try {
        this.preview ??= this.box.preview(t3Port);
        const preview = await this.preview;
        const headers = new Headers(init.headers);
        for (const [name, value] of Object.entries(preview.headers ?? {})) headers.set(name, value);
        headers.set(tokenHeader, this.token);
        const response = await fetch(previewTarget(preview, path), { ...init, headers, redirect: "error", signal: AbortSignal.any([this.signal, AbortSignal.timeout(120_000)]) });
        const body = await response.arrayBuffer();
        if (response.headers.has(answerHeader)) {
          if (response.status === 500) throw new Refused(new TextDecoder().decode(body));
          const answer = { status: response.status, headers: response.headers, body };
          // A part comes with its checksum. Anything else is JSON, which does not read when it was cut short on the way.
          if (!response.headers.get("x-sha256") && body.byteLength) parse(answer);
          return answer;
        }
        reason = ` (${response.status})`;
      } catch (error) {
        if (error instanceof Refused || this.signal.aborted) throw error;
        // Not shown: a fetch error can include the preview URL, which may hold credentials.
      }
      this.preview = undefined;
      await sleep(pause);
    }
    throw new Error(`The connection to the VM kept failing during the copy${reason}.`);
  }

  /** The checksum of each folder in the copied folder, as the VM reads it from its disk. */
  async *manifest() {
    for (let from = 0; ; ) {
      const { lines, done } = parse<{ lines: string[]; done: boolean }>(await this.ask(`/manifest?from=${from}`));
      yield* lines;
      if (done) return;
      from += lines.length;
    }
  }
}

const parse = <T>(answer: { body: ArrayBuffer }) => JSON.parse(new TextDecoder().decode(answer.body)) as T;

/** The program on a VM said what went wrong, so asking again changes nothing. */
class Refused extends Error {}

/** Sends every part from one VM to the other. */
async function relay(from: End, to: End, progress: (bytes: number) => void) {
  const moving = new Set<number>();
  let next = 0;
  let total = Infinity;
  let packed = 0;
  /** One part, once the sender made it, or null when there is none with this number. */
  const read = async (part: number) => {
    for (;;) {
      // The sender drops the parts before the oldest one still on its way.
      const answer = await from.ask(`/part/${part}?from=${Math.min(...moving)}`);
      const sha256 = answer.headers.get("x-sha256");
      if (sha256) return { body: answer.body, sha256, packed: Number(answer.headers.get("x-packed")) };
      const { total: made } = parse<{ total: number | null }>(answer);
      if (made === null) continue;
      total = made;
      return null;
    }
  };
  const lane = async () => {
    while (next < total) {
      const part = next++;
      moving.add(part);
      for (let tries = 1; ; tries++) {
        const found = await read(part);
        if (!found) break;
        let status: number;
        do {
          ({ status } = await to.ask(`/part/${part}`, { method: "PUT", body: found.body, headers: { "x-sha256": found.sha256 } }));
        } while (status === 202);
        if (status === 200) {
          packed = Math.max(packed, found.packed);
          progress(packed);
          break;
        }
        // Damaged on the way here or there: read it from the first VM again.
        if (tries === 5) throw new Error("Part of the copy kept arriving damaged.");
      }
      moving.delete(part);
    }
  };
  await Promise.all(Array.from({ length: lanes }, lane));
  while ((await to.ask(`/end?parts=${total}`, { method: "POST" })).status === 202);
}

/** Compares both VMs' checksums, folder by folder. Answers how many files and bytes both hold. */
async function compare(from: End, to: End, path: string) {
  const copy = to.manifest();
  let files = 0;
  let bytes = 0;
  for await (const line of from.manifest()) {
    const other = await copy.next();
    const [folder, count, size] = JSON.parse(line) as [string, number, number];
    if (other.value !== line) throw new Error(`The copy of ${folder ? `${path}/${folder}` : path} does not match the original. Something may still be writing there.`);
    files += count;
    bytes += size;
  }
  if (!(await copy.next()).done) throw new Error(`The copy of ${path} has files the original does not.`);
  return { files, bytes };
}

/**
 * Copies a folder between two VMs and checks every file of the copy against the original. Nothing may write to either
 * folder meanwhile, and T3 may not run on either VM. `progress` gets how much has been read so far. Aborting `signal`
 * stops it, but leaves the program on the VMs for `stopMover`.
 */
export async function copyFolder(from: { box: Box; folder: Folder }, to: { box: Box; folder: Folder }, signal: AbortSignal, progress: (bytes: number) => void) {
  // One lane failing stops the others.
  const failed = new AbortController();
  const either = AbortSignal.any([signal, failed.signal]);
  const [source, target] = [new End(from.box, either), new End(to.box, either)];
  try {
    await Promise.all([source.start("send", from.folder), target.start("receive", to.folder)]);
    await relay(source, target, progress);
    return await compare(source, target, from.folder.path);
  } catch (error) {
    failed.abort();
    signal.throwIfAborted();
    throw error;
  }
}
