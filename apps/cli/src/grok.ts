// `vmbridge grok`: Grok Build on a VM, shown in this terminal, with this machine's settings.
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { portableGrokSettings } from "@vmbridge/contracts";
import { draftKeys } from "./claude.ts";
import type { TerminalAgent } from "./launch.ts";
import type { TerminalApp } from "./terminal-app.ts";
import { inTerminal } from "./vm-agent.ts";

/** Grok's settings from this machine. Its folder has secrets too, so nothing else there is read. */
function settings() {
  try {
    return portableGrokSettings(Bun.TOML.parse(readFileSync(join(process.env.GROK_HOME || join(homedir(), ".grok"), "config.toml"), "utf8")));
  } catch {
    // Not there, or not one Grok could read either.
    return {};
  }
}

/** Names the keys that a terminal otherwise sends like others, such as Shift and Enter. */
const keyboard = "\x1b[=1u";
/** Shift and Enter. */
const newLine = "\x1b[13;2u";
/** A command or a file at the end of the text, which its list of them can complete. */
const completed = /(?:^|\s)[/@]\S*$/;

export const grokApp: TerminalApp = {
  label: "Grok Build",
  startModes: () => `\x1b[?1049h\x1b[?1000h\x1b[?1002h\x1b[?1003h\x1b[?1015h\x1b[?1006h\x1b[?1004h\x1b[?2004h\x1b[?25l${keyboard}`,
  readsKeys: "\x1b[?2004h",
  // It only switches the keyboard mode on when the terminal's answer comes within some 250 ms.
  asks: { question: "\x1b[c", answer: "\x1b[?62c", modes: keyboard },
  afterEnter: "\x1b[I",
  draftKeys(draft) {
    if (!draft.send) return draftKeys(draft);
    // No list may be open for a file or command at the end, as it would take the Enter, unless the command is all there is.
    const text = completed.test(draft.text) && !/^\/\S*$/.test(draft.text) ? `${draft.text} ` : draft.text;
    // Typed, as an Enter that comes together with a paste can be a new line.
    return [text.replaceAll("\t", "    ").replaceAll("\n", newLine), "\r", draft.rest].filter(Boolean);
  },
  quitLetters: ["c", "d", "q"],
  // The first Ctrl+C empties the input, even while its answer to the one before still shows.
  quits: (letter, { shows, input }) => shows(new RegExp(`Ctrl\\+${letter}:press again to quit`)) && (letter !== "c" || !input),
  advice: "Resume this session with:",
  // Only the input has a plain border on all sides and a `❯` in its first row. The one in its dashboard has a name in it.
  box({ cursorX, cursorY, text }) {
    const border = text(cursorY + 1);
    const edge = border.indexOf("╰");
    const end = border.trimEnd().length - 1;
    // In vim's other modes, which the border names too, letters are commands.
    if (!/^ *╰─.*─╯ *$/.test(border) || /─(?!INSERT |multiline )[^\s─╯]/.test(border)) return null;
    const isRow = (row: number, start: string) => text(row).startsWith(start, edge) && text(row).trimEnd().endsWith(" │");
    let top = cursorY;
    while (isRow(top, "│   ")) top--;
    if (!isRow(top, "│ ❯ ") || text(top - 1).indexOf("╭") !== edge || !/^ *╭─+╮ *$/.test(text(top - 1))) return null;
    const [left, right] = [edge + 4, end - 1];
    if (cursorX < left || cursorX >= right) return null;
    // The names of keys under the input, with a blank row above them where there is room, have the color of a suggestion.
    const y = text(cursorY + 2).trim() ? cursorY + 2 : cursorY + 3;
    const x = text(y).indexOf(":");
    if (x < 0 && text(cursorY).slice(cursorX, right).trim()) return null;
    const typed = { x: edge + 1, y: cursorY };
    // Enter can also be set to start a new line. The border says so, but not before there is text.
    const picking = (cursorX === left && cursorY === top) || border.includes("multiline") || /^ *─+ *$/.test(text(top - 2));
    return { top, left, right, wraps: right - 1, picking, looks: { text: typed, suggestion: x < 0 ? typed : { x, y } } };
  },
  empties(key, { before, after }, row, { picking }) {
    // A longer input shrinks.
    if (row > 0) return false;
    if (key === "\x03") return true;
    const text = before + after;
    // Not a command, a new line after a backslash, or what its list completes.
    return key === "\r" && !picking && text.trim() !== "" && !/^\s*\/|\\$/.test(text) && !completed.test(before);
  },
  // After something unexpected, but not after a key that can open something else, or Esc, after which they can go to the conversation.
  takesLetters: (after) => after === "",
  // The path of a picture does not.
  pasted: /^\x1b\[200~((?!.*\.(?:png|jpe?g|gif|webp)\b)[ -~]{1,200})\x1b\[201~$/i,
  special: /^!/,
  insertMode: "─INSERT ",
  // Not its header and input, which start further left, its notes on what it did, or the time at the right.
  marksText: /^( {3,}(?:│ )*(?:❯ )?)(?![◆◇›┌├└╭╰]|Worked for )(\S.*?)(?: {2,}\d{1,2}:\d\d(?: [AP]M)?)?[ │]*$/,
};

export const grok: TerminalAgent = { kind: "grok", ...inTerminal(grokApp), settings };
