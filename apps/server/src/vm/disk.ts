import type { VmFolder } from "@vmbridge/contracts";
import type { Box } from "../providers/index.ts";
import { check, checkoutRoot, quote, root, t3DataDir } from "./runtime.ts";

const gigabytes = (bytes: number) => `${(bytes / 2 ** 30).toFixed(1)} GB`;

/** A VM that could not wake for lack of disk space, even without VM Bridge's own caches. */
export class DiskFull extends Error {
  constructor(readonly folders: VmFolder[]) {
    const largest = folders.slice(0, 3).map(({ path, bytes }) => `${path} (${gigabytes(bytes)})`);
    super(largest.length ? `Disk full. Largest folders: ${largest.join(", ")}` : "Disk full.");
  }
}

/** With less free than this, T3 and its database fail soon after the sign-ins still fit. */
const minFreeKb = 100 * 1024;
const noSpace = /no space left on device|ENOSPC|disk quota exceeded|EDQUOT|database or disk is full/i;

/** Whether a full disk explains why `error` happened on the VM. */
export async function isDiskFull(box: Box, error: unknown) {
  if (error instanceof Error && noSpace.test(error.message)) return true;
  // The signal bounds the provider call itself, as the VM may be what does not answer.
  const result = await box.run(`df -Pk ${checkoutRoot} "$HOME"`, { timeoutMs: 10_000, signal: AbortSignal.timeout(15_000) }).catch(() => null);
  // Each line after the header ends in size, used, available, capacity and mount point.
  return [...(result?.stdout ?? "").matchAll(/\s(\d+)\s+\d+%\s/g)].some(([, free]) => Number(free) < minFreeKb);
}

/** Folders of 50 MB and more, and every git folder, which tells where the checkouts are. */
const sizesCommand = `echo "home $HOME"; timeout 60 du -xk ${checkoutRoot}/ "$HOME/" 2>/dev/null | awk '$1 >= 51200 || /\\/\\.git$/'`;

/** The largest folders a person could delete to free space on a full VM. */
export async function largestFolders(box: Box) {
  const result = await box.run(sizesCommand, { timeoutMs: 75_000, maxOutputBytes: 2 ** 20, signal: AbortSignal.timeout(90_000) }).catch(() => null);
  return pickFolders(result?.stdout ?? "");
}

/** Deletes a folder the user picked from `largestFolders` and confirmed. */
export const deleteFolder = (box: Box, path: string) => check(box, `rm -rf -- ${quote(path)}`, `Deleting ${path}`, 5 * 60_000);

const isInside = (path: string, folder: string) => path.startsWith(`${folder}/`);
/** Taken whole: nobody deletes part of a `node_modules` or a hidden folder. The hidden ones named here hold several things. */
const insideWhole = /\/(?:node_modules|\.(?!cache\/|local\/|worktrees\/|vmbridge\/)[^/]+)\/./;
/** T3's worktrees and VM Bridge's own (see `worktreePath`), as `<folder>/<repository>/<worktree>`. */
const worktreeFolders = [`${t3DataDir}/worktrees`, `${checkoutRoot}/.worktrees`];

/**
 * Picks from `sizesCommand`'s output. Never a checkout or worktree, or a folder with one in it: that could hold work saved
 * nowhere else, and what fills it, such as its `node_modules`, is listed instead. Nor what VM Bridge, T3 and OpenCode
 * keep on the VM. A folder mostly filled by one of its own stands aside for that one, and none is listed inside another.
 */
export function pickFolders(output: string): VmFolder[] {
  const home = /^home (\/[^/\n].*?)\/*$/m.exec(output)?.[1];
  const bases = home ? [checkoutRoot, home] : [checkoutRoot];
  const kept = [root, ...(home ? [`${home}/.local/share/opencode`] : [])];
  // `du` ends the folders it was asked about with a slash, and those must never pass for one inside themselves.
  const found = [...output.matchAll(/^(\d+)\t(\/.+?)\/*$/gm)]
    .map(([, kb, path]) => ({ path: path!, bytes: Number(kb) * 1024 }))
    .filter(({ path }) => !insideWhole.test(path));
  const checkouts = found.flatMap(({ path }) => (path.endsWith("/.git") ? [path.slice(0, -"/.git".length)] : []));

  const allowed = found.filter(({ path }) => {
    if (path.endsWith("/.git") || !bases.some((base) => isInside(path, base))) return false;
    if ([...checkouts, ...bases, ...kept, ...worktreeFolders].some((folder) => folder === path || isInside(folder, path))) return false;
    const worktrees = worktreeFolders.find((folder) => isInside(path, folder));
    if (worktrees) return path.slice(worktrees.length + 1).split("/").length > 2;
    return !kept.some((folder) => isInside(path, folder));
  });
  const specific = allowed.filter((folder) => !allowed.some((other) => isInside(other.path, folder.path) && other.bytes >= folder.bytes / 2));
  return specific
    .filter((folder) => !specific.some((other) => isInside(folder.path, other.path)))
    .sort((a, b) => b.bytes - a.bytes)
    .slice(0, 8);
}
