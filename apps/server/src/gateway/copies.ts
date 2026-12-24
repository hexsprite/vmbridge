// `vb cp`: one file to or from a VM. It travels in parts, as neither a provider nor a Worker takes a large file at once,
// and is checked as a whole before it gets its name.
import { copyPartBytes, type CopyEvent } from "@vmbridge/contracts";
import { BadRequest, body } from "../admin.ts";
import { providers, type Box } from "../providers/index.ts";
import type { VmRow } from "../store.ts";
import { quote, root } from "../vm/runtime.ts";
import type { Hub } from "./hub.ts";
import { jsonLines } from "./json-lines.ts";
import { findVm, refused, wake } from "./vms.ts";

export const copiesPath = "/api/vmbridge/copies/";
const route = /^\/api\/vmbridge\/copies\/([^/]+)\/(from|to|part|finish|parts\/([0-9a-f-]{36})(?:\/(\d+))?)$/;

/** Whether a request carries one part of a file. A large file has thousands, which would fill the log. */
export const isCopyPart = (path: string) => /^\/api\/vmbridge\/copies\/[^/]+\/parts?(\/|$)/.test(path);

/** Where a file's parts wait on the VM. */
const partsFolder = (id: string) => `${root}/copies/${id}`;
/** Checking a file of many gigabytes takes minutes. */
const wholeFileMs = 30 * 60_000;

/** What the commands below answer when they do not go ahead. */
const problems: Record<string, string> = {
  missing: "There is no such file on the VM.",
  folder: "That is a folder on the VM. vb cp copies single files. Use git to move code.",
  special: "That is not a regular file on the VM.",
  unreadable: "The VM's user may not read that file.",
  unwritable: "The VM's user may not write to that folder.",
  nofolder: "There is no such folder on the VM.",
  exists: "That file already exists on the VM. Add --force to replace it.",
  changed: "The file changed while it was copied. Nothing was replaced. Try again.",
};

function text(value: unknown, label: string) {
  if (typeof value !== "string" || value.includes("\0")) throw new BadRequest(`Send ${label}.`);
  return value;
}

/** A path on the VM as a shell word. Without a slash first it starts at /workspace, and `~` is the user's home folder. */
function word(path: string) {
  if (path === "~" || path.startsWith("~/")) return `"$HOME"${quote(path.slice(1))}`;
  return quote(path.startsWith("/") ? path : `/workspace/${path}`);
}

/** Runs a command that answers one line: `ok` and what it found, or one of `problems`. */
async function ask(box: Box, command: string, timeoutMs?: number) {
  // In a shell of its own, which `exit` ends.
  const { ok, stdout, stderr, timedOut } = await box.run(`(${command}\n)`, { timeoutMs });
  const [answer = "", ...found] = stdout.trim().split(" ");
  if (problems[answer]) throw new Error(problems[answer]);
  if (!ok || answer !== "ok") throw new Error(timedOut ? "The VM took too long." : `The VM could not do it: ${stderr.trim().slice(-300) || "it gave no reason"}`);
  return found;
}

/** A file to copy from the VM. */
async function source(box: Box, path: string) {
  const [size, mode, sha256] = await ask(
    box,
    `f=${word(path)}
[ -e "$f" ] || { echo missing; exit; }
[ ! -d "$f" ] || { echo folder; exit; }
[ -f "$f" ] || { echo special; exit; }
[ -r "$f" ] || { echo unreadable; exit; }
size=$(stat -L -c %s "$f") && mode=$(stat -L -c %a "$f") && sum=$(head -c "$size" < "$f" | sha256sum) && echo "ok $size $mode \${sum%% *}"`,
    wholeFileMs,
  );
  return { size: Number(size), mode: parseInt(mode!, 8) & 0o777, sha256: sha256! };
}

async function read(box: Box, path: string, offset: number, length: number) {
  const { ok, stdout, truncated } = await box.run(`tail -c +${offset + 1} < ${word(path)} | head -c ${length} | base64 | tr -d '\\n'`, {
    maxOutputBytes: 2 * copyPartBytes,
  });
  if (!ok || truncated) throw new Error("The VM could not read the file.");
  return Buffer.from(stdout, "base64");
}

/** Where a file copied to `path` goes, which can be a folder, and a place for its parts. */
async function destination(box: Box, id: string, path: string, name: string, force: boolean) {
  const [found] = await ask(
    box,
    `umask 077
f=${word(path)}
if [ -d "$f" ]; then f="\${f%/}/"${quote(name)}; fi
[ ! -d "$f" ] || { echo folder; exit; }
case "$f" in */) echo nofolder; exit ;; esac
if [ -e "$f" ] || [ -L "$f" ]; then
  ${force ? `[ -f "$f" ] || { echo special; exit; }` : "echo exists; exit"}
  if [ -L "$f" ]; then f=$(readlink -f "$f" && echo .) && f="\${f%??}"; fi
fi
[ -d "\${f%/*}/" ] || { echo nofolder; exit; }
[ -w "\${f%/*}/" ] || { echo unwritable; exit; }
mkdir -p ${partsFolder(id)} && find ${root}/copies -mindepth 1 -maxdepth 1 -mmin +1440 -exec rm -rf {} + &&
echo "ok $(printf %s "$f" | base64 | tr -d '\\n')"`,
  );
  return Buffer.from(found!, "base64").toString();
}

/** Puts the parts together beside the file's place, and moves them there once they are what was sent. */
async function finish(box: Box, id: string, file: { path: string; parts: number; mode: number; sha256: string; force: boolean }) {
  const { path, parts, mode, sha256, force } = file;
  await ask(
    box,
    `umask 077
f=${quote(path)}
whole="\${f%/*}/.vb-cp-${id}"
trap 'rm -rf "$whole" ${partsFolder(id)}' EXIT
: > "$whole" || exit 1
i=0
while [ $i -lt ${parts} ]; do cat ${partsFolder(id)}/$i >> "$whole" && rm -f ${partsFolder(id)}/$i || exit 1; i=$((i + 1)); done
sum=$(sha256sum < "$whole") || exit 1
[ "\${sum%% *}" = ${sha256} ] || { echo changed; exit; }
chmod ${mode.toString(8)} "$whole" || exit 1
${
  force
    ? `mv -f "$whole" "$f" && echo ok`
    : // A link is refused when the name is taken, even by a file made a moment ago. Some file systems have none.
      `ln "$whole" "$f" 2>/dev/null && echo ok && exit
if [ -e "$f" ] || [ -L "$f" ]; then echo exists; else mv "$whole" "$f" && echo ok; fi`
}`,
    wholeFileMs,
  );
}

async function handle(hub: Hub, vm: VmRow, request: Request, url: URL, what: string, id: string | undefined, part: string | undefined) {
  const { fleet, store } = hub;
  const { method } = request;

  /** Wakes the VM, then answers in JSON lines, as either can take a while. */
  const long = async (run: (box: Box) => Promise<CopyEvent>) => {
    fleet.checkWake(vm.id);
    return jsonLines<CopyEvent>(request, async (send) => {
      const release = fleet.lease(vm.id);
      try {
        if (!fleet.backend(vm.id)) {
          send({ step: `Waking ${vm.name} on ${providers[vm.provider].label}` });
          await wake(fleet, store, vm.id, send);
        }
        send(await run(await fleet.machine(vm.id)));
      } finally {
        release();
      }
    });
  };
  /** A part, on a VM the copy already woke. */
  const short = async (run: (box: Box) => Promise<Response>) => {
    const release = fleet.lease(vm.id);
    try {
      return await run(await fleet.machine(vm.id));
    } finally {
      release();
    }
  };

  if (what === "part" && method === "GET") {
    const path = text(url.searchParams.get("path"), "a path");
    const [offset, length] = [Number(url.searchParams.get("offset")), Number(url.searchParams.get("length"))];
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isInteger(length) || length < 1 || length > copyPartBytes) throw new BadRequest("Send an offset and a length.");
    return short(async (box) => new Response(await read(box, path, offset, length), { headers: { "content-type": "application/octet-stream" } }));
  }
  if (id && part && method === "PUT") {
    const bytes = new Uint8Array(await request.arrayBuffer());
    return short(async (box) => {
      await box.files.write(`${partsFolder(id)}/${part}`, bytes);
      return new Response(null, { status: 204 });
    });
  }
  if (id && !part && method === "DELETE") {
    // A VM that is not awake keeps them until the next copy to it, a day later or more.
    if (!fleet.machineReady(vm.id)) return new Response(null, { status: 204 });
    return short(async (box) => {
      await box.run(`rm -rf ${partsFolder(id)}`);
      return new Response(null, { status: 204 });
    });
  }
  if (id || method !== "POST" || what === "part") return new Response("Method Not Allowed", { status: 405 });

  const input = await body(request);
  const path = text(input.path, "a path");
  const force = input.force === true;
  if (what === "from") return long(async (box) => ({ file: await source(box, path) }));
  if (what === "to") {
    const name = text(input.name, "the file's name");
    if (!name || name.includes("/")) throw new BadRequest("Send the file's name.");
    const copy = crypto.randomUUID();
    return long(async (box) => ({ to: { id: copy, path: await destination(box, copy, path, name, force) } }));
  }
  const { parts, mode, sha256 } = input;
  const copy = text(input.id, "the copy's ID");
  const whole = (value: unknown, most: number): value is number => Number.isInteger(value) && (value as number) >= 0 && (value as number) <= most;
  if (!/^[0-9a-f-]{36}$/.test(copy) || !path.startsWith("/") || !whole(parts, 10_000_000) || !whole(mode, 0o777) || typeof sha256 !== "string" || !/^[0-9a-f]{64}$/.test(sha256)) {
    throw new BadRequest("Send the copy's ID, path, parts, mode and SHA-256.");
  }
  return long(async (box) => {
    await finish(box, copy, { path, parts, mode, sha256, force });
    return { done: true };
  });
}

/**
 * `/api/vmbridge/copies/<VM name or ID>`. From a VM: POST `/from` tells about a file, and GET `/part` reads some of it. To
 * a VM: POST `/to` finds its place, PUT `/parts/<id>/<n>` sends each part, and POST `/finish` puts them there. DELETE
 * `/parts/<id>` gives up.
 */
export async function copyRequest(hub: Hub, request: Request, url: URL) {
  const [, reference, what, id, part] = route.exec(url.pathname) ?? [];
  if (!reference || !what) return Response.json({ error: "Not found." }, { status: 404 });
  try {
    return await handle(hub, findVm(hub.store, decodeURIComponent(reference)), request, url, what, id, part);
  } catch (error) {
    return refused(error);
  }
}
