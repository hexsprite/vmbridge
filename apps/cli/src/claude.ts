// `vmbridge claude`: Claude Code on a VM, shown in this terminal, with this machine's settings.
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { portableClaudeSettings } from "@vmbridge/contracts";
import type { TerminalAgent } from "./launch.ts";
import { showVmTerminal } from "./vm-terminal.ts";

function read(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    // Not there, or not one Claude Code could read either.
    return {};
  }
}

export const claudeCode: TerminalAgent = {
  kind: "claude",
  label: "Claude Code",
  check() {
    if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error("Claude Code needs a terminal. Run this in one.");
  },
  settings(root) {
    const user = portableClaudeSettings(read(join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"), "settings.json")));
    // The VM has the repository's own settings. They win over the user's, but would not over what is sent from here.
    const repository = portableClaudeSettings(read(join(root, ".claude", "settings.json")));
    return Object.fromEntries(Object.entries(user).filter(([name]) => !Object.hasOwn(repository, name)));
  },
  run({ ready, session }) {
    if (!ready.terminal) throw new Error("This VM Bridge is too old for Claude Code in a terminal. Update it with `vb update`.");
    return showVmTerminal({ url: new URL(ready.path, session.url), token: session.token, terminal: ready.terminal, vm: ready.vm });
  },
};
