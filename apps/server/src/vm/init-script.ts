import { createHash } from "node:crypto";
import type { Box } from "../providers/index.ts";
import { sleep } from "../runtime.ts";
import { put, quote, root, runProgram, vmPath, writes } from "./runtime.ts";

/** A repository's setup script, which installs the tools its work needs on a VM. */
export interface InitScript {
  /** `owner/name`, in lower case. */
  repo: string;
  /** The same as its project or rule writes it. */
  name: string;
  script: string;
  /** It is kept separate without the GitHub token, so no VM its script ran on may have had it either. */
  tokenless?: boolean;
  /** The only hosts its VMs reach, when its internet access is limited. The VM its snapshot is built on holds its code too. */
  hosts?: string[];
}

/**
 * Whose snapshot a repository's VMs start from, as `base_snapshots.repo` has it. One without the token is another, so none
 * starts from a snapshot made while the token was within its script's reach.
 */
export const snapshotOwner = ({ repo, tokenless }: InitScript) => (tokenless ? `${repo} without token` : repo);

/** The script a repository can hold itself, in its root. */
export const initFileName = "vb-init.sh";
export const initMaxBytes = 64 * 1024;
/** How long a script may run. */
export const initLimitMs = 30 * 60_000;
/** How long one look at a running script waits for it to end. Under every provider's limit on a command. */
const pollSeconds = 50;
/** Looks that may fail in a row, as when the provider drops a request, before the run counts as failed. */
const pollTries = 3;

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

/** Identifies what a script installs, to tell whether a VM or a snapshot has it. */
export const initHash = ({ script }: Pick<InitScript, "script">) => sha256(script);

/** The script itself failed, so running it again unchanged would fail again. */
export class InitScriptFailed extends Error {}

/**
 * Runs the script, started in its own session. Another repository's script on the same VM waits for it, as two package
 * installs at once fail on each other's lock. It is not given the VM's sign-ins or variables, so it does the same on a
 * VM as in a snapshot, which holds none. Where the VM's user is root and has no `sudo`, a stand-in runs the command, as
 * the user it names if any, so one script works on every provider. `bash -e` stops at the first command that fails, as
 * GitHub Actions does.
 */
const runner = `#!/bin/bash
dir="$1"
hash="$2"
if command -v flock >/dev/null; then exec 9> "\${dir%/*}/lock"; flock 9; fi
path="${vmPath}"
if [ "$(id -u)" = 0 ] && ! command -v sudo >/dev/null; then
  mkdir -p "$dir/bin"
  cat > "$dir/bin/sudo" <<'SUDO'
#!/bin/sh
user=root group=
while :; do case "$1" in -u) user="$2"; shift 2 ;; -g) group="$2"; shift 2 ;; --) shift; break ;; -*) shift ;; *) break ;; esac; done
[ "$user$group" = root ] || exec runuser -u "$user" \${group:+-g "$group"} -- env "$@"
exec env "$@"
SUDO
  chmod 700 "$dir/bin/sudo"
  path="$dir/bin:$path"
fi
cd "$HOME"
# VM Bridge's own files are private. What the script installs, such as with sudo, is for every user.
umask 022
env -i HOME="$HOME" USER="$(id -un)" LOGNAME="$(id -un)" SHELL=/bin/bash LANG=C.UTF-8 TERM=dumb CI=1 DEBIAN_FRONTEND=noninteractive PATH="$path" \\
  bash -e "$dir/script" 9>&-
code=$?
if [ "$code" = 0 ]; then printf %s "$hash" > "$dir/done"; fi
# Last, and whole: whoever waits reads it as soon as it is there.
echo "$code" > "$dir/exit.new" && mv "$dir/exit.new" "$dir/exit"
`;

/**
 * Runs a repository's script on a VM, unless this VM, or the snapshot it started from, already ran this one. It runs in
 * the background and is looked at until it ends, because providers cut commands short (Instabox after 10 minutes).
 * Throws `InitScriptFailed` with the end of its output when it fails or runs too long. `started` is called once it runs.
 * `what` names it in errors.
 */
export async function runInitScript(
  box: Box,
  { what = "setup script", ...init }: Pick<InitScript, "repo" | "script"> & { what?: string },
  started: () => void = () => {},
  signal?: AbortSignal,
  limitMs = initLimitMs,
) {
  const dir = `${root}/init/${sha256(init.repo).slice(0, 16)}`;
  const hash = initHash(init);
  const begin = [
    `if [ "$(cat ${dir}/done 2>/dev/null)" = ${hash} ]; then echo done; return 0; fi`,
    "umask 077",
    `rm -rf ${dir} && mkdir -p ${dir}`,
    put,
    writes({ [`${dir}/script`]: init.script, [`${dir}/run`]: runner }),
    // The ID of its session too. On record before anyone hears it started, so it can always be stopped.
    `setsid nohup bash ${dir}/run ${dir} ${hash} > ${dir}/log 2>&1 < /dev/null & echo $! > ${dir}/pid`,
    "echo started",
  ];
  // Itself first, as it may not lead its session yet, then its whole session, so nothing it started goes on.
  const kill = `pid="$(cat ${dir}/pid 2>/dev/null)" && { kill -KILL "$pid"; pkill -KILL -s "$pid" || kill -KILL -- "-$pid"; } 2>/dev/null || true`;
  const look = [
    `for _ in $(seq ${pollSeconds * 5}); do [ ! -f ${dir}/exit ] || break; sleep 0.2; done`,
    // Asked before reading the exit code, as a runner that is gone has written it by then. Without one, the VM restarted,
    // or ran out of memory and lost the runner too.
    `state=running; if [ -f ${dir}/pid ] && ! kill -0 "$(cat ${dir}/pid)" 2>/dev/null; then state=lost; fi`,
    `if [ -f ${dir}/exit ]; then echo "exit $(cat ${dir}/exit)"; else echo $state; fi`,
  ].join("\n");
  let answer = "running";
  try {
    if ((await runProgram(box, begin.join("\n"), `Starting the ${what}`, 120_000, signal)).trim() === "done") return;
    started();
    const deadline = Date.now() + limitMs;
    for (let failures = 0; answer === "running"; ) {
      if (Date.now() >= deadline) throw new InitScriptFailed(`The ${what} took longer than ${Math.round(limitMs / 60_000)} minutes.`);
      try {
        answer = (await runProgram(box, look, `Waiting for the ${what}`, (pollSeconds + 40) * 1000, signal)).trim();
        failures = 0;
      } catch (error) {
        signal?.throwIfAborted();
        if (++failures >= pollTries) throw error;
        await sleep(2_000);
      }
    }
  } catch (error) {
    await runProgram(box, kill, `Stopping the ${what}`, 30_000).catch(() => {});
    throw error;
  }
  if (answer === "lost") throw new Error(`The VM stopped the ${what} before it was done.`);
  const code = answer.replace("exit ", "");
  if (code !== "0") {
    const log = await runProgram(box, `tail -c 1500 ${dir}/log`, `Reading the ${what}'s output`, 30_000).catch(() => "");
    // Bash names the script by its path here, which says nothing to anyone reading the error.
    const lines = log.trim().replaceAll(/\S*\/init\/[0-9a-f]{16}\/script: /g, "").split("\n");
    throw new InitScriptFailed(`The ${what} failed (exit ${code}): ${lines.at(-1) || "it printed nothing."}\n${lines.slice(0, -1).join("\n")}`.trim());
  }
  // Only what tells that it ran stays, so a snapshot carries no log.
  await runProgram(box, `cd ${dir} && rm -rf script run log pid exit bin`, `Clearing up after the ${what}`, 30_000);
}
