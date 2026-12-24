// `vmbridge cp`: copies one file to or from a VM. The copy is checked as a whole and gets its name last, so a copy cut
// short leaves nothing behind that looks complete.
import { constants } from "node:fs";
import { link, lstat, open, realpath, rename, rm, stat, type FileHandle } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { copyPartBytes, type CopyEvent } from "@vmbridge/contracts";
import { jsonLines } from "./json-lines.ts";
import { ask, Refused } from "./opencode.ts";
import { progress } from "./vms.ts";

const usage = "Usage: vb cp <file> <vm>:<path>, or vb cp <vm>:<file> <path>. Add --force to replace a file.";
/** Parts under way at once, so a provider that takes its time over each does not hold up the rest. */
const atOnce = 4;
const tries = 3;

const plain = (text: string) => text.replace(/\p{Cc}/gu, "");
const code = (error: unknown) => (error as NodeJS.ErrnoException | null)?.code;

/** `<vm>:<path>`, or null for a path here, which has a slash before any colon. */
function remote(argument: string) {
  const [, vm, path] = /^([^/:]+):(.*)$/s.exec(argument) ?? [];
  return vm === undefined ? null : { vm, path: path! };
}

const at = (vm: string, rest: string) => `/api/vmbridge/copies/${encodeURIComponent(vm)}/${rest}`;

interface Copy {
  vm: string;
  shown: ReturnType<typeof progress>;
  /** Aborts when the user stops the copy. */
  signal: AbortSignal;
}

/** Asks for what can take a while, and answers its last event. */
async function long({ vm, shown, signal }: Copy, what: "from" | "to" | "finish", body: object) {
  const { response } = await ask(at(vm, what), { method: "POST", body: JSON.stringify(body), signal });
  for await (const event of jsonLines<CopyEvent>(response)) {
    signal.throwIfAborted();
    if ("error" in event) throw new Error(event.error);
    if ("step" in event) shown.step(event.step);
    else if ("detail" in event) shown.detail(event.detail);
    else return event;
  }
  throw new Error("VM Bridge stopped answering before the file was copied.");
}

/** Copies every part of a file, a few at once. One that fails on the way is tried again. */
async function eachPart({ shown, signal }: Copy, name: string, size: number, copy: (part: number, offset: number, length: number) => Promise<void>) {
  const parts = Math.ceil(size / copyPartBytes);
  let next = 0;
  let copied = 0;
  let failed = false;
  shown.step(`Copying ${name}`);
  const worker = async () => {
    while (next < parts && !failed) {
      const part = next++;
      const offset = part * copyPartBytes;
      const length = Math.min(copyPartBytes, size - offset);
      for (let left = tries; ; ) {
        try {
          signal.throwIfAborted();
          await copy(part, offset, length);
          break;
        } catch (error) {
          failed = --left === 0 || signal.aborted;
          if (failed) throw error;
          await Bun.sleep(500);
        }
      }
      shown.detail(`${Math.floor((++copied / parts) * 100)}%`);
    }
  };
  // All of them, so none is still under way when a failed copy is cleaned up.
  const ended = await Promise.allSettled(Array.from({ length: atOnce }, worker));
  for (const worker of ended) if (worker.status === "rejected") throw worker.reason;
  return parts;
}

async function sha256(path: string, size: number) {
  const hash = new Bun.CryptoHasher("sha256");
  if (size) for await (const chunk of Bun.file(path).slice(0, size).stream()) hash.update(chunk);
  return hash.digest("hex");
}

async function upload(copy: Copy, from: string, path: string, force: boolean) {
  let file: FileHandle;
  try {
    // Without waiting for a writer, if it is a pipe.
    file = await open(from, constants.O_RDONLY | constants.O_NONBLOCK);
  } catch (error) {
    throw code(error) === "ENOENT" ? new Error(`There is no file ${from}.`) : error;
  }
  let id: string | undefined;
  try {
    const { size, mode, ...info } = await file.stat().then((stats) => ({ size: stats.size, mode: stats.mode & 0o777, file: stats.isFile(), folder: stats.isDirectory() }));
    if (info.folder) throw new Error(`${from} is a folder. vb cp copies single files. Use git to move code.`);
    if (!info.file) throw new Error(`${from} is not a regular file.`);
    const name = basename(from);
    const event = await long(copy, "to", { path, name, force });
    if (!("to" in event)) throw new Error("VM Bridge gave no place for the file.");
    const { to } = event;
    id = to.id;
    const parts = await eachPart(copy, name, size, async (part, offset, length) => {
      const bytes = new Uint8Array(length);
      const { bytesRead } = await file.read(bytes, 0, length, offset);
      await ask(at(copy.vm, `parts/${to.id}/${part}`), { method: "PUT", body: bytes.subarray(0, bytesRead), signal: copy.signal });
    });
    copy.shown.step("Checking the copy");
    await long(copy, "finish", { ...to, parts, mode, sha256: await sha256(from, size), force });
    id = undefined;
    return `${from} to ${copy.vm}:${to.path}`;
  } finally {
    await file.close();
    // Its parts, which nothing else would remove for a day.
    if (id) await ask(at(copy.vm, `parts/${id}`), { method: "DELETE", signal: AbortSignal.timeout(5_000) }).catch(() => {});
  }
}

const taken = (path: string) => new Error(`${path} already exists. Add --force to replace it.`);

/** Gives a finished copy its name. Without `force`, never the name of another file, even one made a moment ago. */
async function name(copy: string, path: string, force: boolean) {
  if (force) return rename(copy, path);
  try {
    await link(copy, path);
  } catch (error) {
    // Some file systems have no links.
    if (code(error) === "EEXIST" || (await lstat(path).catch(() => null))) throw taken(path);
    await rename(copy, path);
  }
}

async function download(copy: Copy, path: string, to: string, force: boolean) {
  const folder = await stat(to).then((stats) => stats.isDirectory(), () => false);
  if (!folder && to.endsWith("/")) throw new Error(`There is no folder ${to}.`);
  let target = folder ? join(to, basename(path)) : to;
  const there = await lstat(target).catch(() => null);
  if (there) {
    if (!force) throw taken(target);
    // What a link points to is replaced, not the link.
    if (there.isSymbolicLink()) target = await realpath(target);
    if (!(await stat(target)).isFile()) throw new Error(`${target} is not a file, so it was not replaced.`);
  }
  const event = await long(copy, "from", { path });
  if (!("file" in event)) throw new Error("VM Bridge did not find the file.");
  const { size, mode, sha256: expected } = event.file;
  const whole = join(dirname(target), `.vb-cp-${crypto.randomUUID()}`);
  const file = await open(whole, "wx", 0o600).catch((error: unknown) => {
    throw code(error) === "ENOENT" ? new Error(`There is no folder ${dirname(target)}.`) : error;
  });
  try {
    try {
      await eachPart(copy, basename(path), size, async (_, offset, length) => {
        const { response } = await ask(at(copy.vm, `part?${new URLSearchParams({ path, offset: String(offset), length: String(length) })}`), { method: "GET", signal: copy.signal });
        await file.write(new Uint8Array(await response.arrayBuffer()), 0, undefined, offset);
      });
      await file.chmod(mode);
    } finally {
      await file.close();
    }
    if ((await sha256(whole, size)) !== expected) throw new Error("The file changed while it was copied. Nothing was saved. Try again.");
    copy.signal.throwIfAborted();
    await name(whole, target, force);
  } finally {
    await rm(whole, { force: true });
  }
  return `${copy.vm}:${path} to ${target}`;
}

export async function copyFile([from, to, ...rest]: string[], { force = false }: { force?: boolean }) {
  if (!from || to === undefined || rest.length) throw new Error(usage);
  const [source, target] = [remote(from), remote(to)];
  if (source && target) throw new Error("vb cp copies between this computer and a VM, not between two VMs.");
  const vm = (source ?? target)?.vm;
  if (!vm) throw new Error(`One of the two has to be on a VM. ${usage}`);
  const stopped = new AbortController();
  const stop = () => stopped.abort(new Error("Stopped. Nothing was copied."));
  process.once("SIGINT", stop).once("SIGTERM", stop);
  const copy: Copy = { vm, shown: progress(), signal: stopped.signal };
  let done: string;
  try {
    done = source ? await download(copy, source.path, to || ".", force) : await upload(copy, from, target!.path, force);
  } catch (error) {
    throw stopped.signal.aborted && !(error instanceof Refused) ? stopped.signal.reason : error;
  } finally {
    copy.shown.clear();
    process.off("SIGINT", stop).off("SIGTERM", stop);
  }
  console.log(`Copied ${plain(done)}.`);
}
