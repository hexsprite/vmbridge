// `vmbridge claude`: Claude Code on a VM, shown in this terminal, with this machine's settings.
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { portableClaudeSettings } from "@vmbridge/contracts";
import type { Draft } from "./composer.ts";
import type { TerminalAgent } from "./launch.ts";
import type { TerminalApp } from "./terminal-app.ts";
import { inTerminal } from "./vm-agent.ts";

function read(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    // Not there, or not one Claude Code could read either.
    return {};
  }
}

/** Claude Code says this after a first Ctrl+C or Ctrl+D, and the same again ends it. */
const endsWith = { c: /ctrl.c again to exit/i, d: /ctrl.d again to exit/i };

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

export const claudeApp: TerminalApp = {
  label: "Claude Code",
  startModes: () => "\x1b[?25l\x1b[?2004h\x1b[?2031h\x1b[?1004h\x1b[>5u",
  // A prompt and its Enter that wait for it from before are taken as one text, which fills the input but is not sent.
  readsKeys: "\x1b[?2004h",
  draftKeys,
  quits: (letter, { shows }) => shows(endsWith[letter]),
  // Only the input is a `❯` between two rules.
  box({ cols, cursorX, cursorY, text }) {
    let top = cursorY;
    while (top > 0 && text(top).startsWith("  ")) top--;
    if (!text(top).startsWith("❯\u00a0") || !text(top - 1).startsWith("─") || !text(cursorY + 1).startsWith("─") || cursorX < 2) return null;
    // It wraps its input a little before the right edge. Text that comes near it is not predicted.
    return { top, left: 2, right: cols, wraps: cols - 4 };
  },
  empties(key, { before, after }, row) {
    const text = before + after;
    // A command, a file picked from its menu, or a new line after a backslash. The box of a longer input shrinks.
    return key === "\r" && row === 0 && text.trim() !== "" && !/^\/|\\$|(^|\s)@\S*$/.test(text);
  },
  // The path of a picture does not.
  pasted: /^\x1b\[200~((?!.*\.(?:png|jpe?g|gif|webp)\b)[ -~]{1,200})\x1b\[201~$/i,
  special: /^[!?#&]/,
  insertMode: "-- INSERT --",
  hidesCursor: true,
  margin: /^[\s⎿⏺●❯]*/,
};

export const claudeCode: TerminalAgent = {
  kind: "claude",
  ...inTerminal(claudeApp),
  settings(root) {
    const user = portableClaudeSettings(read(join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"), "settings.json")));
    // The VM has the repository's own settings. They win over the user's, but would not over what is sent from here.
    const repository = portableClaudeSettings(read(join(root, ".claude", "settings.json")));
    return without(user, repository);
  },
};
