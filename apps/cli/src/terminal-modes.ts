// What a program switched on in the terminal, such as mouse reports or a screen of its own, read from its output. The
// terminal is given back with all of it off, and gets it again when the program does.

/** Modes that are on until a program switches them off: line wrap and the cursor. */
const usuallyOn = new Set(["7", "25"]);

/** Kitty's keyboard modes are a stack, and this takes the last entry off it. */
const popKeyboard = "\x1b[<u";

export class TerminalModes {
  /** What switches each mode on again, by what switches it off, in the order they came. */
  private readonly set = new Map<string, string>();
  private named = "";
  /** Whether the program was on the terminal's other screen when its modes were last switched off. */
  ownScreen = false;

  /** Reads whole sequences only: a sequence must not be split over two calls. */
  see(output: string) {
    for (const [sequence, kind, codes = "", end] of output.matchAll(/\x1b\[([?<>])([\d;]*)([hlum])/g)) {
      if (kind === "?" && (end === "h" || end === "l")) {
        for (const code of codes.split(";")) {
          const usual = usuallyOn.has(code) ? "h" : "l";
          this.note(`\x1b[?${code}${usual}`, end === usual ? null : `\x1b[?${code}${end}`);
        }
      } else if (end === "u" && kind !== "?") {
        // A program keeps one entry of its own on the stack.
        this.note(popKeyboard, kind === ">" ? sequence : null);
      } else if (end === "m" && kind === ">") {
        this.note("\x1b[>4m", codes.startsWith("4;") ? sequence : null);
      }
    }
    const title = output.matchAll(/\x1b\][02];([^\x07\x1b]*)(?:\x07|\x1b\\)/g).toArray().at(-1);
    if (title) this.named = title[1]!;
  }

  private note(off: string, on: string | null) {
    this.set.delete(off);
    if (on !== null) this.set.set(off, on);
  }

  /** Whether this sequence would switch something off. */
  has(off: string) {
    return this.set.has(off);
  }

  on() {
    return [...this.set.values()].join("");
  }

  /** Takes the program's keyboard modes off the stack, where the program puts them on it anew. Empty when it has none there. */
  keyboardOff() {
    return this.set.has(popKeyboard) ? popKeyboard : "";
  }

  off() {
    this.ownScreen = this.set.has("\x1b[?1049l");
    // The last first: some belong to the screen the program was on.
    const text = [...this.set.keys()].reverse().join("");
    return text || this.named ? `${text}\x1b[0m\x1b]0;\x07` : "";
  }

  clear() {
    this.set.clear();
    this.named = "";
  }

  /** Names the window as the program last did. */
  title() {
    return `\x1b]0;${this.named}\x07`;
  }
}
