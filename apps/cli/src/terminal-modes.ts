// What a program switched on in the terminal, such as mouse reports or a cursor of its own, read from its output. The
// terminal is given back with all of it off, and gets it again when the program does.

/** Modes that are on until a program switches them off: line wrap and the cursor. */
const usuallyOn = new Set(["7", "25"]);

/** Kitty's keyboard modes are a stack, and this takes the last entry off it. */
const popKeyboard = "\x1b[<u";

/** What else stays as a program leaves it, with what takes it back: the cursor's color and shape, and the mark of a program at work. */
const lasting: [off: string, pattern: RegExp][] = [
  ["\x1b]112\x07", /\x1b\](?:112|12;([^?\x07\x1b]+))(?:\x07|\x1b\\)/g],
  ["\x1b[0 q", /\x1b\[0?([1-9]?) q/g],
  ["\x1b]9;4;0;0\x07", /\x1b\]9;4;0?([1-9]?)[^\x07\x1b]*(?:\x07|\x1b\\)/g],
];

export class TerminalModes {
  /** What switches each mode on again, by what switches it off, in the order they came. */
  private readonly set = new Map<string, string>();
  private named = "";
  /** Whether the program was on the terminal's other screen when its modes were last switched off. */
  ownScreen = false;

  /** Reads whole sequences only: a sequence must not be split over two calls. */
  see(output: string) {
    for (const [sequence, kind, codes = "", end] of output.matchAll(/\x1b\[([?<>=])([\d;]*)([hlum])/g)) {
      if (kind === "?" && (end === "h" || end === "l")) {
        for (const code of codes.split(";")) {
          const usual = usuallyOn.has(code) ? "h" : "l";
          this.note(`\x1b[?${code}${usual}`, end === usual ? null : `\x1b[?${code}${end}`);
        }
      } else if (end === "u" && kind === "=") {
        // Those of the entry that is there.
        this.note("\x1b[=0u", Number(codes) ? sequence : null);
      } else if (end === "u" && kind !== "?") {
        // A program keeps one entry of its own on the stack.
        this.note(popKeyboard, kind === ">" ? sequence : null);
      } else if (end === "m" && kind === ">") {
        this.note("\x1b[>4m", codes.startsWith("4;") ? sequence : null);
      }
    }
    for (const [off, pattern] of lasting) for (const [sequence, on] of output.matchAll(pattern)) this.note(off, on ? sequence : null);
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
