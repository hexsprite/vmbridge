import type { Box } from "../providers/index.ts";
import { runInitScript, type InitScript } from "./init-script.ts";
import { checkoutRoot, quote, root, runProgram } from "./runtime.ts";

/**
 * Names the checkout a repository's snapshot holds, as `owner/name path`, and on the next line the commit its packages
 * were installed at, until a VM made from it takes it over. While this file is there nobody has worked in that checkout,
 * so it can be reset or deleted. Without it a checkout is left alone.
 */
const notePath = `${root}/saved-checkout`;

const cloneLimitMs = 10 * 60_000;
export const installLimitMs = 10 * 60_000;
export const warmLimitMs = 15 * 60_000;

/** The script a repository can hold in its root to build its caches in the snapshot, once its packages are installed. */
export const warmFileName = "vb-warm.sh";
/** What `takeCheckout` prints when a snapshot made now would hold other packages or caches. */
export const outdatedNote = "vmbridge: saved checkout outdated";

/** The install for each lockfile in a repository's root. The first one found counts. */
const installs = [
  ["bun.lock", "bun install --frozen-lockfile"],
  ["bun.lockb", "bun install --frozen-lockfile"],
  ["pnpm-lock.yaml", "pnpm install --frozen-lockfile"],
  // Yarn 1 and later ones name a frozen install differently. One that changes the lockfile is undone on the new VM.
  ["yarn.lock", "yarn install"],
  ["package-lock.json", "npm ci"],
] as const;
const lockfiles = installs.map(([file]) => file).join(" ");

/**
 * Clones a repository on the VM its snapshot is made from and installs its packages, for `takeCheckout` to bring up to
 * date on each new VM. Returns why it could not, with nothing of it left on the VM, and throws when it could not clear up.
 *
 * Only `git clone` gets the GitHub token, in its environment, through a credential helper that answers for github.com
 * alone. Helpers set up on the VM are left out, as git would hand them the token to store. The install runs after it, as
 * the setup script does: without sign-ins.
 */
export async function saveCheckout(box: Box, { repo, name }: InitScript, token: string | undefined, signal?: AbortSignal): Promise<string | null> {
  const path = `${checkoutRoot}/${name.split("/")[1]}`;
  const helper = '!f() { [ "$1" != get ] || printf "username=x-access-token\\npassword=%s\\n" "$VMBRIDGE_CLONE_TOKEN"; }; f';
  const clone = [
    `. ${root}/env`,
    // The setup script made it, so it is not ours to clear up either.
    `if [ -e ${quote(path)} ]; then echo taken; return 0; fi`,
    // Without the file watcher, which would outlive the clone with its environment.
    `${token ? `VMBRIDGE_CLONE_TOKEN=${quote(token)} ` : ""}git -c core.fsmonitor=false -c credential.helper= ${token ? `-c credential.https://github.com.helper=${quote(helper)} ` : ""}clone --quiet -- ${quote(`https://github.com/${name}.git`)} ${quote(path)}`,
    `cd ${quote(path)}`,
    `for file in ${lockfiles}; do if [ -f "$file" ]; then echo "$file"; break; fi; done`,
  ];
  try {
    const found = (await runProgram(box, clone.join("\n"), "Cloning the repository", cloneLimitMs, signal)).trim();
    if (found === "taken") return `${path} was there before the clone.`;
    const install = installs.find(([file]) => file === found)?.[1];
    if (install) {
      // Without its package manager on the VM there is nothing to install with, and the checkout alone still helps.
      const script = `cd ${quote(path)}\ncommand -v ${install.split(" ")[0]} >/dev/null || exit 0\n${install}`;
      await runInitScript(box, { repo: `${repo} packages`, script, what: "package install" }, undefined, signal, installLimitMs);
    }
    const finish = [
      `cd ${quote(path)}`,
      // No branch of its own, which would be out of date on a VM that takes another one. The packages may have set up hooks.
      `branch="$(git symbolic-ref --short HEAD)"`,
      "git -c core.hooksPath=/dev/null checkout --quiet --detach",
      `git branch --quiet -D "$branch"`,
      `{ echo ${quote(`${repo} ${path}`)} && git rev-parse HEAD; } > ${notePath}`,
    ];
    await runProgram(box, finish.join("\n"), "Saving the checkout", 60_000, signal);
    return null;
  } catch (error) {
    signal?.throwIfAborted();
    // One left behind without its note would count as a VM's own and never be brought up to date.
    await runProgram(box, `rm -rf -- ${quote(path)} ${notePath}`, "Removing the checkout", 5 * 60_000, signal);
    return error instanceof Error ? error.message : String(error);
  }
}

/**
 * Runs the `vb-warm.sh` of the checkout `saveCheckout` made, if it has one, as the install ran: without sign-ins. Returns
 * why it failed. The checkout and its packages are saved by then, so they stay either way, unless the script left files
 * a new VM could not delete. Throws when it could not clear those up.
 */
export async function warmCheckout(box: Box, { repo, name }: InitScript, signal?: AbortSignal): Promise<string | null> {
  const path = quote(`${checkoutRoot}/${name.split("/")[1]}`);
  if ((await runProgram(box, `if [ -f ${path}/${warmFileName} ]; then echo yes; fi`, `Looking for ${warmFileName}`, 60_000, signal)).trim() !== "yes") return null;
  let problem: string | null = null;
  try {
    await runInitScript(box, { repo: `${repo} warm-up`, script: `cd ${path}\nbash -e ${warmFileName}`, what: "warm-up script" }, undefined, signal, warmLimitMs);
  } catch (error) {
    signal?.throwIfAborted();
    problem = error instanceof Error ? error.message : String(error);
  }
  // On its own, as nothing of a script that was killed runs any more. Without sudo it can have made no one else's files.
  const own = `{ sudo -n chown -Rh "$(id -u):$(id -g)" ${path} 2>/dev/null || chown -Rh "$(id -u):$(id -g)" ${path}; } && chmod -R u+rwX ${path}`;
  const remove = `sudo -n rm -rf -- ${path} ${notePath} 2>/dev/null || rm -rf -- ${path} ${notePath}`;
  await runProgram(box, `{ ${own}; } || { ${remove}; }`, "Clearing up after the warm-up script", 5 * 60_000, signal);
  return problem;
}

/**
 * Shell lines for a VM about to get `repo` at `path`, before `cloneProgram`: brings the checkout its snapshot came with
 * to the newest commit of `branch`, or of the default branch, as a clone made now would have it. Then `cloneProgram`
 * finds it there. When that fails, or the checkout is another repository's, it is deleted and `cloneProgram` clones.
 *
 * Packages stay only while the lockfile is the one they were installed from, so nobody works with outdated ones.
 * Installing them again mostly reads the package manager's cache. When the default branch has another lockfile or
 * `vb-warm.sh` than the snapshot, it prints `outdatedNote`. A lockfile only `branch` changed does not count, as a new
 * snapshot would not have it either.
 */
export function takeCheckout(repo: string, url: string, path: string, branch: string | null) {
  const wanted = branch
    ? `branch=${quote(branch)} && { git remote set-head origin --auto >/dev/null 2>&1 || true; }`
    : `git remote set-head origin --auto >/dev/null && branch="$(git symbolic-ref --short refs/remotes/origin/HEAD)" && branch="\${branch#origin/}"`;
  return `if [ -f ${notePath} ]; then (
  # Another repository's clone on this VM waits here instead of deleting a checkout being brought up to date.
  if command -v flock >/dev/null; then flock 9; fi
  [ -f ${notePath} ] || exit 0
  { read -r repo saved; read -r old || old=; } < ${notePath}
  update() {
    cd "$saved" && old="\${old:-$(git rev-parse HEAD)}" && git remote set-url origin ${quote(url)} &&
      git fetch --quiet --prune --tags --force origin && ${wanted} &&
      git -c core.hooksPath=/dev/null checkout --quiet --force -B "$branch" --track "origin/$branch" &&
      { git diff --quiet "$old" refs/remotes/origin/HEAD -- ${lockfiles} ${warmFileName}; [ $? != 1 ] || echo ${quote(outdatedNote)}; } &&
      if git diff --quiet "$old" HEAD -- ${lockfiles}; then git clean -ffdq; else git clean -ffdxq; fi
  }
  if [ "$repo $saved" != ${quote(`${repo} ${path}`)} ] || ! update; then cd / && rm -rf -- "$saved"; fi
  rm -f ${notePath}
) 9> ${notePath}.lock; fi`;
}
