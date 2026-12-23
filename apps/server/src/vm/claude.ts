// Claude Code in a terminal on a VM, for `vmbridge claude`. It runs in one of T3's terminals (see gateway/terminals.ts),
// started by a script `prepareClaude` writes for its worktree.
import type { Box } from "../providers/index.ts";
import { put, quote, root, runProgram, writes } from "./runtime.ts";

const base = `${root}/claude-terminals`;
/** What a worktree's Claude Code starts from: its settings, its start script and its process ID. */
const folderOf = (worktree: string) => `${base}/${worktree.split("/").slice(-2).join("/")}`;

/** Printed just before Claude Code starts. Terminals ignore it, and the command that is typed does not contain it. */
export const claudeMarker = "\x1b]7717;vmbridge-claude\x07";
export const claudeCommand = (worktree: string) => `exec bash ${quote(`${folderOf(worktree)}/start.sh`)}`;

/**
 * Turns the terminal's shell into Claude Code, so the process stays the same and the terminal ends with it. It goes on
 * with the worktree's last conversation when there is one, as after a VM that lost its memory while it slept.
 */
const startScript = (worktree: string) => {
  const folder = folderOf(worktree);
  // Claude Code keeps a folder's conversations under its path, with everything but letters and digits as dashes.
  const conversations = worktree.replace(/[^a-zA-Z0-9]/g, "-");
  return `# VM Bridge runs commands on a VM with these set, and T3's terminals inherit them. Either one turns off all color.
unset NO_COLOR CI
. ${root}/env
cd ${quote(worktree)} || exit 1
export VMBRIDGE_CLAUDE=${quote(folder)}
echo $$ > ${quote(`${folder}/pid`)}
for log in "$CLAUDE_CONFIG_DIR/projects/${conversations}"/*.jsonl; do
  if [ -e "$log" ]; then set -- --continue; fi
done
# Keys typed before Claude Code reads them wait for it as they are, and do not show.
stty -echo -icanon -isig -icrnl
printf '\\033]7717;vmbridge-claude\\007'
exec claude --settings ${quote(`${folder}/settings.json`)} "$@"
`;
};

/**
 * Answers the first-run questions for a worktree in Claude Code's own state file: the setup is done and the folder is
 * trusted. Every Claude Code on the VM writes that file, so this takes the lock they take, a folder beside it that counts
 * as left behind after ten seconds, and keeps all else that is there.
 */
export const firstRunScript = `const fs = require("fs");
const [path, worktree] = process.argv.slice(1);
const lock = path + ".lock";
const pause = () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
fs.mkdirSync(require("path").dirname(path), { recursive: true });
for (const started = Date.now(); ; pause()) {
  try {
    fs.mkdirSync(lock);
    break;
  } catch (error) {
    if (error.code !== "EEXIST" || Date.now() - started > 20_000) throw error;
  }
  try {
    if (Date.now() - fs.statSync(lock).mtimeMs > 10_000) fs.rmdirSync(lock);
  } catch {}
}
try {
  let state = {};
  try {
    state = JSON.parse(fs.readFileSync(path, "utf8"));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  const project = state.projects?.[worktree];
  if (!state.hasCompletedOnboarding || !project?.hasTrustDialogAccepted) {
    state.hasCompletedOnboarding = true;
    state.projects = { ...state.projects, [worktree]: { ...project, hasTrustDialogAccepted: true } };
    const temp = path + ".vmbridge-" + require("crypto").randomUUID();
    fs.writeFileSync(temp, JSON.stringify(state, null, 2), { mode: 0o600 });
    fs.renameSync(temp, path);
  }
} finally {
  fs.rmdirSync(lock);
}`;

/**
 * Reads which folders' Claude Code still runs. A process ID may belong to another program by now, so the one that counts
 * has the folder in its environment.
 */
const running = `const fs = require("fs");
const read = (path) => { try { return fs.readFileSync(path, "utf8"); } catch { return ""; } };
const running = (proc, folder) => {
  const pid = read(folder + "/pid").trim();
  return /^[0-9]+$/.test(pid) && read(proc + "/" + pid + "/environ").split("\\0").includes("VMBRIDGE_CLAUDE=" + folder) ? pid : null;
};`;

/** Prints the process ID of the folder's Claude Code when it runs, and has it draw its whole screen again. */
export const joinScript = `${running}
const pid = running(process.argv[1], process.argv[2]);
if (pid) {
  process.kill(Number(pid), "SIGCONT");
  process.stdout.write(pid);
}`;

/**
 * Prints `idle` when no Claude Code in a terminal is working, else `busy`. Claude Code notes what it does in
 * `sessions/<pid>.json` in its config folder: `idle` at its prompt, `busy` in a turn, `shell` while only a command it
 * left in the background runs, and `waiting` for a person, with what for. A permission question counts as work, as it
 * does in T3. A menu left open does not, unless something Claude Code started still runs, which the menu hides.
 * Anything not known here counts as work.
 */
export const busyScript = `${running}
const [proc, base, config] = process.argv.slice(1);
const list = (path) => { try { return fs.readdirSync(path); } catch { return []; } };
const hasChild = (pid) => list(proc).some((id) => {
  const stat = read(proc + "/" + id + "/stat");
  const [state, parent] = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  return parent === pid && state !== "Z";
});
const idle = (pid) => {
  let session = {};
  try { session = JSON.parse(read(config + "/sessions/" + pid + ".json")); } catch {}
  return session.status === "idle" || (session.status === "waiting" && session.waitingFor === "dialog open" && !hasChild(pid));
};
const pids = list(base).flatMap((repo) => list(base + "/" + repo).map((name) => running(proc, base + "/" + repo + "/" + name)));
process.stdout.write(pids.every((pid) => pid === null || idle(pid)) ? "idle" : "busy");`;

/**
 * Writes what Claude Code in this worktree starts with, and answers its process ID when one already runs there. The
 * settings are its own, passed at its start: T3's threads on the VM use the same config folder.
 */
export async function prepareClaude(box: Box, worktree: string, settings: Record<string, unknown>) {
  const folder = folderOf(worktree);
  const pid = await runProgram(
    box,
    `umask 077
${put}
${writes({ [`${folder}/settings.json`]: JSON.stringify(settings), [`${folder}/start.sh`]: startScript(worktree) })}
. ${root}/env
node -e ${quote(firstRunScript)} "$CLAUDE_CONFIG_DIR/.claude.json" ${quote(worktree)}
node -e ${quote(joinScript)} /proc ${quote(folder)}`,
    "Preparing Claude Code",
    60_000,
  );
  return pid ? Number(pid) : null;
}

/** Whether Claude Code is working in a terminal on this VM, so it must not sleep or restart now. */
export async function claudeBusy(box: Box) {
  const program = `[ -d ${base} ] || { printf idle; exit 0; }
. ${root}/env
node -e ${quote(busyScript)} /proc ${base} "$CLAUDE_CONFIG_DIR"`;
  return (await runProgram(box, program, "Checking Claude Code", 30_000)) !== "idle";
}

/** Prints the process ID of the folder's Claude Code when it still runs after the given time. */
const endedScript = `${running}
const [proc, folder, waitMs] = process.argv.slice(1);
const until = Date.now() + Number(waitMs);
while (running(proc, folder) && Date.now() < until) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
process.stdout.write(running(proc, folder) ?? "");`;

/**
 * Removes what `prepareClaude` wrote for a worktree. Answers false, and keeps it, while its Claude Code is open. One the
 * user just left gets a moment to end, as `vb` does not wait for that.
 */
export async function forgetClaude(box: Box, worktree: string, waitMs = 5_000) {
  const folder = quote(folderOf(worktree));
  const program = `. ${root}/env
if [ -n "$(node -e ${quote(endedScript)} /proc ${folder} ${waitMs})" ]; then printf open; else rm -rf ${folder}; fi`;
  return (await runProgram(box, program, "Checking Claude Code", 30_000)) !== "open";
}
