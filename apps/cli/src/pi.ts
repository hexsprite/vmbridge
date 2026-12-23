// `vmbridge pi`: Pi on a VM, shown in this terminal, with this machine's settings and theme.
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { portablePiSettings, themesNamed } from "@vmbridge/contracts";
import { draftKeys } from "./claude.ts";
import type { TerminalAgent } from "./launch.ts";
import type { TerminalApp } from "./terminal-app.ts";
import { inTerminal } from "./vm-agent.ts";

/** Pi's settings and the theme files they name, from this machine. Its folder has secrets too, so nothing else there is read. */
function settings() {
  const folder = process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
  const read = (...path: string[]) => JSON.parse(readFileSync(join(folder, ...path), "utf8")) as unknown;
  try {
    const own = read("settings.json") as { theme?: unknown };
    const customThemes = Object.fromEntries(
      themesNamed(own.theme).flatMap((name) => {
        try {
          return [[name, read("themes", `${name}.json`)]];
        } catch {
          // One of Pi's own, or broken.
          return [];
        }
      }),
    );
    return portablePiSettings({ ...own, customThemes });
  } catch {
    // Not there, or not one Pi could read either.
    return {};
  }
}

/** Two Ctrl+C within 500 ms quit Pi, by its own clock. The way there can add to what was between them here. */
const twiceMs = 400;
/** Ctrl+], also with Alt: the next letter says where the cursor jumps to. */
const jumps = /^(?:\x1b?\x1d|\x1b\[93;[57](?::\d)?u)$/;
/** The most columns Pi can be told to leave free on either side of its input. */
const widestPadding = 3;
/** Pi moves to a row before it draws it on a screen of its own, and only up and down from where it is on the usual one. */
const ownScreen = /\x1b\[\d+;1H\x1b\[2K/;

export const piApp: TerminalApp = {
  label: "Pi",
  startModes: (history) =>
    !history || ownScreen.test(history)
      ? "\x1b[?1049h\x1b[?7l\x1b[?1000h\x1b[?1002h\x1b[?1003h\x1b[?1004h\x1b[?1006h\x1b[?2004h\x1b[?25l\x1b[>7u\x1b[?2031h"
      : "\x1b[?2004h\x1b[>7u\x1b[?25l\x1b[?2031h",
  readsKeys: "\x1b[?2004h",
  // The window's title. Before it, Pi waits for the terminal's colors and says "Startup is still in progress" to an Enter.
  takesEnter: "\x1b]0;",
  // As one paste, which opens no list of files or commands that would take the Enter.
  draftKeys: (draft) => (draft.send ? [`\x1b[200~${draft.text}\x1b[201~`, "\r", draft.rest].filter(Boolean) : draftKeys(draft)),
  // The first Ctrl+C empties the input.
  quits: (letter, { input, since }) => input === "" && (letter === "d" || since < twiceMs),
  advice: "To resume this session:",
  // Only the input has rules above and below it and something right under them, a list or the folder.
  box({ cols, cursorX, cursorY, text }, last) {
    const isRule = (row: number) => text(row).length === cols && /^─.*─$/.test(text(row));
    // Past the last column, it has drawn a row and not yet said where the cursor goes.
    if (cursorX === cols) return null;
    // More text below makes it say `↓ 2 more`.
    if (!/^─+$/.test(text(cursorY + 1)) || !isRule(cursorY + 1) || !text(cursorY + 2).trim()) return null;
    let top = cursorY;
    while (top >= 0 && !isRule(top)) top--;
    if (top < 0 || top === cursorY) return null;
    top++;
    // How much is free on the sides is a setting on the VM. Text and cursor are never left of it.
    let left = Math.min(cursorX, widestPadding, last?.left ?? widestPadding);
    for (let row = top; row <= cursorY; row++) if (text(row).trim()) left = Math.min(left, text(row).search(/\S/));
    let below = cursorY + 2;
    while (text(below).trim() && !/^\s*→ /.test(text(below))) below++;
    return { top, left, right: cols, wraps: cols - Math.max(left, 1), picking: text(below).trim() !== "" };
  },
  empties(key, { before, after }, row, { picking }) {
    // A longer input shrinks.
    if (row > 0) return false;
    if (key === "\x03") return true;
    const text = (before + after).trim();
    // Not a command, a new line after a backslash, or a file picked from its list.
    return key === "\r" && !picking && text !== "" && !text.startsWith("/") && !/\\$|(^|\W)[@#]("[^"]*|\S*)$/.test(before);
  },
  takesLetters: (after) => !jumps.test(after),
  // One that starts like a path can get a space in front.
  pasted: /^\x1b\[200~((?![/~.])[ -~]{1,200})\x1b\[201~$/,
};

export const pi: TerminalAgent = { kind: "pi", ...inTerminal(piApp), settings };
