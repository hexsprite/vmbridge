// What the keys of a line editor do to one line of text. Claude Code's input, Codex's and a shell's agree on these.

export interface Line {
  /** The text left of the cursor. */
  before: string;
  /** The text right of it. */
  after: string;
}

/** One key of what a terminal sent: a control sequence, Alt and a letter, a run of text, or a control character. */
const keys = /\x1b\[[0-?]*[ -/]*[@-~]|\x1bO[ -~]|\x1b[^[\]O]|[^\x00-\x1f\x7f-\x9f]+|[^]/g;

/** A key let go, which terminals only report to a program that asks. It does nothing to the text. */
export const released = /\x1b\[[\d:]*;\d+:3(?:;[\d:]*)?[A-Za-z~]/g;

export const keysOf = (data: string) => data.replace(released, "").match(keys) ?? [];

/** Ctrl and a letter, or Alt and one, as the keyboard modes that name each key send them (`CSI code ; modifiers u`). Those keys have small codes. A `:2` says that it repeats. */
const named = /^\x1b\[(\d{1,3})(?::\d*)*(?:;(\d+)(?::[12])?)?u$/;
/** An arrow, Home, End or Delete as those modes send it, also where a terminal without them names no modifiers. */
const moving = /^\x1b\[(\d+);(\d+)(?::[12])?([A-H~])$/;

/** The key as a terminal without those modes sends it, or the same text when it has no such form. */
export function plain(key: string) {
  const [, number, modified, end] = moving.exec(key) ?? [];
  if (end) {
    const held = (Number(modified) - 1) & 63;
    return `\x1b[${held || end === "~" ? number : ""}${held ? `;${held + 1}` : ""}${end}`;
  }
  const [, code, modifiers = "1"] = named.exec(key) ?? [];
  if (!code) return key;
  // Past the first six bits are Caps Lock and Num Lock.
  const held = (Number(modifiers) - 1) & 63;
  const char = String.fromCodePoint(Number(code));
  if (held === 0 && /[\x08\r\t\x1b\x7f]/.test(char)) return char;
  if (held === 4 && /[a-z]/.test(char)) return String.fromCharCode(char.charCodeAt(0) & 31);
  if (held === 2 && /[a-z\x7f]/.test(char)) return `\x1b${char}`;
  return key;
}

const wordLeft = /[^\s]*\s*$/;
const wordRight = /^\s*[^\s]*/;
/** Editors disagree on where a word with other signs in it ends. */
const simple = /^[\s\p{L}\p{N}]*$/u;
/** The last character, with all its parts. */
const last = (text: string) => [...new Intl.Segmenter().segment(text)].at(-1)?.segment ?? "";
const first = (text: string) => new Intl.Segmenter().segment(text)[Symbol.iterator]().next().value?.segment ?? "";

/** The line after `key`, as `keysOf` cuts them, or null when that is not certain. */
export function edit({ before, after }: Line, key: string): Line | null {
  if (/^[^\x00-\x1f\x7f-\x9f]+$/.test(key)) return { before: before + key, after };
  switch (plain(key)) {
    case "\x7f":
    case "\x08":
      return before ? { before: before.slice(0, -last(before).length), after } : null;
    case "\x1b[3~":
      return after ? { before, after: after.slice(first(after).length) } : null;
    case "\x1b[D":
    case "\x1bOD":
    case "\x02": {
      const moved = last(before);
      return moved ? { before: before.slice(0, -moved.length), after: moved + after } : null;
    }
    case "\x1b[C":
    case "\x1bOC":
    case "\x06": {
      const moved = first(after);
      return moved ? { before: before + moved, after: after.slice(moved.length) } : null;
    }
    case "\x1b[H":
    case "\x1bOH":
    case "\x1b[1~":
    case "\x01":
      return { before: "", after: before + after };
    case "\x1b[F":
    case "\x1bOF":
    case "\x1b[4~":
    case "\x05":
      return { before: before + after, after: "" };
    case "\x15":
      return { before: "", after };
    case "\x0b":
      return { before, after: "" };
    case "\x17":
    case "\x1b\x7f": {
      const word = wordLeft.exec(before)![0];
      return word && simple.test(word) ? { before: before.slice(0, -word.length), after } : null;
    }
    case "\x1bb":
    case "\x1b[1;3D":
    case "\x1b[1;5D": {
      const word = wordLeft.exec(before)![0];
      return word && simple.test(word) ? { before: before.slice(0, -word.length), after: word + after } : null;
    }
    case "\x1bf":
    case "\x1b[1;3C":
    case "\x1b[1;5C": {
      const word = wordRight.exec(after)![0];
      return word && simple.test(word) ? { before: before + word, after: after.slice(word.length) } : null;
    }
    default:
      return null;
  }
}
