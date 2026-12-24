// Agents whose own app runs in a terminal on a VM: Claude Code, Pi, Grok Build and Droid, as for `vmbridge claude`. Each
// runs in one of T3's terminals (see gateway/terminals.ts), started by a script `prepareProgram` writes for its worktree.
import type { LaunchKind } from "@vmbridge/contracts";
import type { Box } from "../providers/index.ts";
import { claude } from "./claude.ts";
import { droid } from "./droid.ts";
import { grok } from "./grok.ts";
import { pi } from "./pi.ts";
import { put, quote, root, runProgram, writes } from "./runtime.ts";

/** What sets one of these agents apart on a VM. A worktree's folder is where VM Bridge keeps what its agent starts from. */
export interface TerminalProgram {
  kind: LaunchKind;
  /** As people know it, such as "Claude Code". */
  label: string;
  /** Shell lines that install it unless the VM has it. They run beside the worktree being made. */
  install?: string;
  /** The part of a user's settings that also holds on a VM. */
  portable(settings: unknown): Record<string, unknown>;
  /** What the worktree's folder holds for it, by file name. */
  files(settings: Record<string, unknown>): Record<string, string>;
  /** Shell lines that get the VM ready for it in this worktree, with those files in place. */
  prepare(worktree: string, folder: string): string;
  /** Shell lines that run in the worktree and end with it in the shell's place. `ready` gets the terminal ready for it. */
  start(worktree: string, folder: string, ready: string): string;
  /** The signal that has it draw its whole screen again. */
  redraw: "SIGCONT" | "SIGWINCH";
  /** The letters that quit it, each with Ctrl. */
  quitLetters: string[];
  /**
   * A JavaScript function of its process ID and folder: whether it only waits for the user. It can use `read`, `list`,
   * `children` and `environment` (see `helpers` and `busyScript`).
   */
  idle: string;
  /**
   * A JavaScript function of its process ID: whether it stopped at a question for the user, such as for a permission.
   * Without one, a question shows as work.
   */
  asks?: string;
  /**
   * A JavaScript function of a worktree: the last prompt the user sent there, as `lastEntry` answers it. It can
   * use `read` and `newest` too. An empty text means one that cannot be read, which keeps the worktree.
   */
  lastPrompt: string;
}

export const terminalPrograms = [claude, pi, grok, droid];

const base = (program: TerminalProgram) => `${root}/${program.kind}-terminals`;
export const folderOf = (program: TerminalProgram, worktree: string) => `${base(program)}/${worktree.split("/").slice(-2).join("/")}`;
/** The variable that marks its process, with its folder. */
const variable = (program: TerminalProgram) => `VMBRIDGE_${program.kind.toUpperCase()}`;

/** Printed just before it starts. Terminals ignore it, and the command that is typed does not contain it. */
export const markerOf = (program: TerminalProgram) => `\x1b]7717;vmbridge-${program.kind}\x07`;
export const commandOf = (program: TerminalProgram, worktree: string) => `exec bash ${quote(`${folderOf(program, worktree)}/start.sh`)}`;

/** Turns the terminal's shell into the agent, so the process stays the same and the terminal ends with it. */
function startScript(program: TerminalProgram, worktree: string) {
  const folder = folderOf(program, worktree);
  // Keys typed before it reads them wait for it as they are, and do not show.
  const ready = `stty -echo -icanon -isig -icrnl
printf '\\033]7717;vmbridge-${program.kind}\\007'`;
  return `# VM Bridge runs commands on a VM with these set, and T3's terminals inherit them. Either one turns off all color.
unset NO_COLOR CI
. ${root}/env
cd ${quote(worktree)} || exit 1
export ${variable(program)}=${quote(folder)}
echo $$ > ${quote(`${folder}/pid`)}
${program.start(worktree, folder, ready)}
`;
}

/**
 * Reads which folders' agents still run. A process ID may belong to another program by now, so the one that counts has
 * the folder in its environment.
 */
const helpers = `const fs = require("fs");
const read = (path) => { try { return fs.readFileSync(path, "utf8"); } catch { return ""; } };
const list = (path) => { try { return fs.readdirSync(path); } catch { return []; } };
const environment = (proc, pid) => read(proc + "/" + pid + "/environ").split("\\0").filter(Boolean);
const running = (proc, variable, folder) => {
  const pid = read(folder + "/pid").trim();
  return /^[0-9]+$/.test(pid) && environment(proc, pid).includes(variable + "=" + folder) ? pid : null;
};`;

/** Prints the process ID of the folder's agent when it runs, and has it draw its whole screen again. */
const joinScript = `${helpers}
const [proc, variable, folder, redraw] = process.argv.slice(1);
const pid = running(proc, variable, folder);
if (pid) {
  process.kill(Number(pid), redraw);
  process.stdout.write(pid);
}`;

/** What an agent's `idle` and `asks` look with. */
const lookers = `${helpers}
const [proc] = process.argv.slice(1);
const children = (pid) => list(proc).flatMap((id) => {
  const stat = read(proc + "/" + id + "/stat");
  const [state, parent, group] = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  return parent === pid && state !== "Z" ? [{ id, group }] : [];
});`;

/** Prints `idle` when none of these agents is working on the VM, else `busy`. */
const busyScript = `${lookers}
const isIdle = (base, variable, idle) => list(base).every((repo) => list(base + "/" + repo).every((name) => {
  const folder = base + "/" + repo + "/" + name;
  const pid = running(proc, variable, folder);
  return pid === null || idle(pid, folder);
}));
const idle = ${terminalPrograms.map((program) => `isIdle(${JSON.stringify(base(program))}, "${variable(program)}", ${program.idle})`).join(" &&\n  ")};
process.stdout.write(idle ? "idle" : "busy");`;

/** Installs the agent unless the VM has it. `detail` hears of it once it takes a while, as it does the first time. */
export async function installProgram(box: Box, program: TerminalProgram, detail: (text: string) => void) {
  if (!program.install) return;
  const slow = setTimeout(() => detail(`Installing ${program.label} on the VM`), 1_000);
  try {
    await runProgram(box, program.install, `Installing ${program.label}`, 10 * 60_000);
  } finally {
    clearTimeout(slow);
  }
}

/**
 * Writes what the agent in this worktree starts with, and answers its process ID when one already runs there. `settings`
 * are the user's own, as their computer sent them.
 */
export async function prepareProgram(box: Box, program: TerminalProgram, worktree: string, settings: unknown) {
  const folder = folderOf(program, worktree);
  const files = { ...program.files(program.portable(settings)), "start.sh": startScript(program, worktree) };
  const pid = await runProgram(
    box,
    `umask 077
${put}
${writes(Object.fromEntries(Object.entries(files).map(([name, text]) => [`${folder}/${name}`, text])))}
. ${root}/env
${program.prepare(worktree, folder)}
node -e ${quote(joinScript)} /proc ${variable(program)} ${quote(folder)} ${program.redraw}`,
    `Preparing ${program.label}`,
    60_000,
  );
  return pid ? Number(pid) : null;
}

/** What an agent's `lastPrompt` reads with. */
const logs = `
// The log last written in a folder. A conversation opened again goes on in its old one.
const newest = (folder) => list(folder).map((name) => folder + "/" + name).filter((path) => path.endsWith(".jsonl"))
  .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)[0] ?? "";
// Commands that only look something up or change a setting are no prompts.
const aside = /^\\/(autocompact|clear|compact|config|effort|exit|help|login|logout|model|new|plugins|quit|resume|status|theme|usage)\\b/;
// What "pick" makes of the last entry of a log it takes, and when that was. The very last may be half written.
const lastEntry = (path, pick) => {
  const lines = read(path).split("\\n");
  for (let at = lines.length - 1; at >= 0; at--) {
    try {
      const entry = JSON.parse(lines[at]);
      const text = pick(entry);
      if (text && !aside.test(text)) return { text, at: new Date(entry.timestamp).getTime() || 0 };
    } catch {}
  }
};`;

/** Whether an agent goes on by itself, or waits for its user: at its prompt, at a question, or because it has ended. */
export type SessionState = "working" | "waiting";

export interface ProgramSession {
  state: SessionState;
  /** The last prompt the user sent there, from the agent's own files, and when, in ms. Null when there is none. */
  prompt: { text: string; at: number } | null;
}

/** Prints a `ProgramSession` for each worktree given, in order. */
const sessionsScript = `${lookers}
${logs}
const programs = { ${terminalPrograms.map(({ kind, idle, asks, lastPrompt }) => `${kind}: { idle: ${idle}, asks: ${asks ?? "() => false"}, lastPrompt: ${lastPrompt} }`).join(",\n")} };
process.stdout.write(JSON.stringify(JSON.parse(process.argv[2]).map(({ kind, variable, folder, worktree }) => {
  const { idle, asks, lastPrompt } = programs[kind];
  const pid = running(proc, variable, folder);
  return { state: pid === null || asks(pid) || idle(pid, folder) ? "waiting" : "working", prompt: lastPrompt(worktree) ?? null };
})));`;

/** What these agents do in their worktrees on this VM, by worktree. */
export async function programSessions(box: Box, worktrees: { program: TerminalProgram; worktree: string }[]) {
  if (!worktrees.length) return new Map<string, ProgramSession>();
  const asked = worktrees.map(({ program, worktree }) => ({ kind: program.kind, variable: variable(program), folder: folderOf(program, worktree), worktree }));
  const script = `. ${root}/env
node -e ${quote(sessionsScript)} /proc ${quote(JSON.stringify(asked))}`;
  const sessions = JSON.parse(await runProgram(box, script, "Reading agents' sessions", 30_000)) as ProgramSession[];
  return new Map(worktrees.map(({ worktree }, at) => [worktree, sessions[at]!]));
}

/** Whether one of these agents is working in a terminal on this VM, so it must not sleep or restart now. */
export async function programsBusy(box: Box) {
  const program = `[ -n "$(ls -d ${terminalPrograms.map(base).join(" ")} 2>/dev/null)" ] || { printf idle; exit 0; }
. ${root}/env
node -e ${quote(busyScript)} /proc`;
  return (await runProgram(box, program, "Checking agents in terminals", 30_000)) !== "idle";
}

/** Prints the process ID of the folder's agent when it still runs after the given time. */
const endedScript = `${helpers}
const [proc, variable, folder, waitMs] = process.argv.slice(1);
const until = Date.now() + Number(waitMs);
while (running(proc, variable, folder) && Date.now() < until) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
process.stdout.write(running(proc, variable, folder) ?? "");`;

/**
 * Removes what `prepareProgram` wrote for a worktree. Answers false, and keeps it, while its agent is open. One the user
 * just left gets a moment to end, as `vb` does not wait for that.
 */
export async function forgetProgram(box: Box, program: TerminalProgram, worktree: string, waitMs = 5_000) {
  const folder = quote(folderOf(program, worktree));
  const script = `. ${root}/env
if [ -n "$(node -e ${quote(endedScript)} /proc ${variable(program)} ${folder} ${waitMs})" ]; then printf open; else rm -rf ${folder}; fi`;
  return (await runProgram(box, script, `Checking ${program.label}`, 30_000)) !== "open";
}
