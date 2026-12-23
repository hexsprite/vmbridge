// `vmbridge claude`: Claude Code on a VM, shown in this terminal, with this machine's settings.
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { portableClaudeSettings } from "@vmbridge/contracts";
import type { Draft } from "./composer.ts";
import type { TerminalAgent } from "./launch.ts";

function read(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    // Not there, or not one Claude Code could read either.
    return {};
  }
}

/** The keys that put a prompt into Claude Code: a paste when it has lines, so they stay together, and Enter as a key of its own. */
export function draftKeys({ text, cursor, send, rest }: Draft) {
  const put = (part: string) => (part.includes("\n") ? `\x1b[200~${part}\x1b[201~` : part);
  const after = text.slice(cursor);
  const back = "\x1b[D".repeat([...new Intl.Segmenter().segment(after)].length);
  // The text after the cursor goes in first, then the rest before it, which leaves the cursor in its place even when
  // Claude Code shows a long paste as one short block. Not after a `!` or `?`, which mean something else at the start.
  const parts = /^[!?]/.test(after) ? [put(text), back] : [put(after), back, put(text.slice(0, cursor))];
  return [...(send ? [put(text), "\r"] : parts), rest].filter(Boolean);
}

/** `settings` without what `others` sets too, down to one setting of one model. */
function without(settings: object, others: object): Record<string, unknown> {
  const theirs = new Map<string, unknown>(Object.entries(others));
  return Object.fromEntries(
    Object.entries(settings).flatMap(([name, value]: [string, unknown]) => {
      if (!theirs.has(name)) return [[name, value]];
      const other = theirs.get(name);
      if (!value || typeof value !== "object" || !other || typeof other !== "object") return [];
      const left = without(value, other);
      return Object.keys(left).length ? [[name, left]] : [];
    }),
  );
}

const terminalClient = () => import("./vm-terminal.ts");

export const claudeCode: TerminalAgent = {
  kind: "claude",
  label: "Claude Code",
  prompt: "draft",
  check() {
    if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error("Claude Code needs a terminal. Run this in one.");
    // Loaded while the VM gets ready.
    void terminalClient();
  },
  settings(root) {
    const user = portableClaudeSettings(read(join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"), "settings.json")));
    // The VM has the repository's own settings. They win over the user's, but would not over what is sent from here.
    const repository = portableClaudeSettings(read(join(root, ".claude", "settings.json")));
    return without(user, repository);
  },
  async run({ ready, session, view }) {
    const { showVmTerminal } = await terminalClient();
    if (!ready.terminal) throw new Error("This VM Bridge is too old for Claude Code in a terminal. Update it with `vb update`.");
    return showVmTerminal({
      url: new URL(ready.path, session.url),
      token: session.token,
      terminal: ready.terminal,
      vm: ready.vm,
      ahead: { take: () => draftKeys(view.close()), cancelled: view.cancelled },
    });
  },
};
