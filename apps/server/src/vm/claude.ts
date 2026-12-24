// Claude Code in a terminal on a VM, for `vmbridge claude` (see terminal-programs.ts).
import { portableClaudeSettings } from "@vmbridge/contracts";
import { editJson } from "./edit-json.ts";
import { quote } from "./runtime.ts";
import type { TerminalProgram } from "./terminal-programs.ts";

/** Answers the first-run questions for a worktree in Claude Code's own state file: the setup is done and the folder is trusted. */
export const firstRunScript = editJson(`const [worktree] = args;
const project = state.projects?.[worktree];
if (state.hasCompletedOnboarding && project?.hasTrustDialogAccepted) return false;
state.hasCompletedOnboarding = true;
state.projects = { ...state.projects, [worktree]: { ...project, hasTrustDialogAccepted: true } };
return true;`);

export const claude: TerminalProgram = {
  kind: "claude",
  label: "Claude Code",
  portable: portableClaudeSettings,
  // Its own, passed at its start: T3's threads on the VM use the same config folder.
  files: (settings) => ({ "settings.json": JSON.stringify(settings) }),
  prepare: (worktree) => `node -e ${quote(firstRunScript)} "$CLAUDE_CONFIG_DIR/.claude.json" ${quote(worktree)}`,
  /** It goes on with the worktree's last conversation when there is one, as after a VM that lost its memory while it slept. */
  start(worktree, folder, ready) {
    // Claude Code keeps a folder's conversations under its path, with everything but letters and digits as dashes.
    const conversations = worktree.replace(/[^a-zA-Z0-9]/g, "-");
    return `for log in "$CLAUDE_CONFIG_DIR/projects/${conversations}"/*.jsonl; do
  if [ -e "$log" ]; then set -- --continue; fi
done
${ready}
exec claude --settings ${quote(`${folder}/settings.json`)} "$@"`;
  },
  redraw: "SIGCONT",
  quitLetters: ["c", "d"],
  /**
   * Claude Code notes what it does in `sessions/<pid>.json` in its config folder: `idle` at its prompt, `busy` in a
   * turn, `shell` while only a command it left in the background runs, and `waiting` for a person, with what for. A
   * permission question counts as work, as it does in T3. A menu left open does not, unless something Claude Code
   * started still runs, which the menu hides. Anything not known here counts as work.
   */
  idle: `(pid) => {
  let session = {};
  try { session = JSON.parse(read(process.env.CLAUDE_CONFIG_DIR + "/sessions/" + pid + ".json")); } catch {}
  return session.status === "idle" || (session.status === "waiting" && session.waitingFor === "dialog open" && !children(pid).length);
}`,
  asks: `(pid) => {
  try { return JSON.parse(read(process.env.CLAUDE_CONFIG_DIR + "/sessions/" + pid + ".json")).status === "waiting"; } catch { return false; }
}`,
  lastPrompt: `(worktree) => lastEntry(process.env.CLAUDE_CONFIG_DIR + "/history.jsonl", (entry) => entry.project === worktree && entry.display)`,
};
