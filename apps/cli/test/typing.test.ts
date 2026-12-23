import { expect, spyOn, test } from "bun:test";
import { Terminal } from "@xterm/headless";
import { TerminalModes } from "../src/terminal-modes.ts";
import { Typing } from "../src/typing.ts";

const size = { cols: 40, rows: 8 };
const rule = "─".repeat(size.cols);

/** Every cell with its colors, and the cursor. */
function look(terminal: Terminal) {
  const buffer = terminal.buffer.active;
  const cells = Array.from({ length: size.rows * size.cols }, (_, index) => {
    const cell = buffer.getLine(buffer.baseY + Math.floor(index / size.cols))!.getCell(index % size.cols)!;
    return [cell.getChars() || " ", cell.getFgColorMode(), cell.getFgColor(), cell.getBgColorMode(), cell.getBgColor(), cell.isInverse(), cell.isDim(), cell.isStrikethrough()].join();
  });
  return { cells, x: buffer.cursorX, y: buffer.cursorY };
}

/**
 * The user's terminal with predictions, next to one that shows only what the VM sent. `type` sends keys as the user
 * does. `answer` is the VM taking all keys sent so far after a round trip, then drawing `output`.
 */
function setup({ prompt = "❯\u00a0", roundTrip = 60 } = {}) {
  const user = new Terminal({ ...size, allowProposedApi: true, scrollback: 0 });
  const vm = new Terminal({ ...size, allowProposedApi: true, scrollback: 0 });
  let written = "";
  const typing = new Typing(size, (text) => {
    written += text;
    user.write(text);
  });
  let sent = 0;
  let taken = 0;
  const flush = (terminal: Terminal) => new Promise<void>((resolve) => terminal.write("", resolve));
  const draw = async (output: string) => {
    vm.write(output);
    await typing.output(output);
  };
  return {
    typing,
    draw,
    written: () => written,
    async open() {
      await draw(`\x1b[H\x1b[2J  Claude Code\r\n\x1b[2m${rule}\x1b[0m\r\n${prompt}\r\n\x1b[2m${rule}\x1b[0m\r\n  ? for shortcuts\x1b[2A\x1b[3G`);
    },
    async type(...keys: string[]) {
      for (const key of keys) await typing.sent(++sent, key);
    },
    async answer(output: string) {
      await Bun.sleep(roundTrip);
      while (taken < sent) await typing.taken(++taken);
      await draw(output);
    },
    /** The input line as the user sees it, with `|` for the cursor. */
    async input() {
      await flush(user);
      const { cursorX, cursorY, baseY } = user.buffer.active;
      const line = user.buffer.active.getLine(baseY + cursorY)!;
      return `${line.translateToString(false, 0, cursorX)}|${line.translateToString(false, cursorX)}`.trimEnd().replace("\u00a0", " ");
    },
    /** Whether the user sees a block where the cursor is. */
    async cursor() {
      await flush(user);
      const { cursorX, cursorY, baseY } = user.buffer.active;
      return Boolean(user.buffer.active.getLine(baseY + cursorY)!.getCell(cursorX)!.isInverse());
    },
    /** Fails unless the user sees exactly what the VM drew. */
    async same() {
      await Promise.all([flush(user), flush(vm)]);
      expect(look(user)).toEqual(look(vm));
    },
  };
}

/** Types a first letter and has it drawn, after which letters are predicted. */
async function ready(options?: Parameters<typeof setup>[0]) {
  const terminal = setup(options);
  await terminal.open();
  await terminal.type("h");
  await terminal.answer("h");
  return terminal;
}

test("letters show at once after a first one was drawn where it was expected, and stay as the VM draws them", async () => {
  const terminal = setup();
  await terminal.open();
  await terminal.type("h");
  expect(await terminal.input()).toBe("❯ |");
  await terminal.answer("h");
  await terminal.same();

  await terminal.type("e", "y", " ", "y");
  expect(await terminal.input()).toBe("❯ hey y|");
  // The VM draws them in its own time, and the rest stays.
  await terminal.answer("ey");
  expect(await terminal.input()).toBe("❯ hey y|");
  await terminal.draw(" y");
  await terminal.same();
});

test("a backspace shows at once, but not one that takes a whole pasted text away", async () => {
  const terminal = await ready();
  await terminal.type("i", "\x7f", "\x7f", "o");
  expect(await terminal.input()).toBe("❯ o|");
  await terminal.answer("\bo");
  await terminal.same();

  await terminal.type("\x1b[200~one\ntwo\x1b[201~");
  await terminal.answer(" [Pasted text #1 +9 lines]");
  await Bun.sleep(80);
  await terminal.type("a");
  await terminal.answer("a");
  await terminal.type("\x7f", "\x7f", "b");
  expect(await terminal.input()).toBe("❯ o [Pasted text #1 +9 lines]|");
});

test("wrong letters go as soon as the VM draws something else", async () => {
  const terminal = await ready();
  await terminal.type("e", "y");
  expect(await terminal.input()).toBe("❯ hey|");
  // A permission question takes the input's place.
  await terminal.answer("\x1b[1A\x1b[1G\x1b[J Do you want to proceed?\r\n ❯ 1. Yes\r\n   2. No\x1b[1A\x1b[2G");
  await terminal.same();
  await terminal.type("e", "y");
  await terminal.same();
});

test("a letter the VM took but never drew is withdrawn, and nothing is predicted until one is drawn again", async () => {
  const terminal = await ready();
  await terminal.type("e");
  expect(await terminal.input()).toBe("❯ he|");
  await terminal.answer("\x1b[s\x1b[H* Claude Code\x1b[u");
  await Bun.sleep(450);
  await terminal.same();
  await terminal.type("y");
  await terminal.same();
  await terminal.answer("y");
  await terminal.type("o");
  expect(await terminal.input()).toBe("❯ hyo|");
});

test("after a key whose effect is not known, letters wait until the VM drew one", async () => {
  const terminal = await ready();
  // Such as Tab, or the arrow up to an earlier prompt.
  await terminal.type("e", "\x1b[A", "y");
  expect(await terminal.input()).toBe("❯ he|");
  await terminal.answer("e\x1b[2D");
  await Bun.sleep(80);
  await terminal.same();
});

test("the VM's own drawing lands where it would without predicted letters, even when it comes in pieces", async () => {
  const terminal = await ready();
  await terminal.type("e", "y");
  // Relative moves, colors and a sequence cut in two, while two letters are drawn over the line.
  await terminal.draw("\x1b[2B\x1b[1G\x1b[38;5;211m  Thinking\x1b[0m\x1b[2A\x1b[4G\x1b[3");
  expect(await terminal.input()).toBe("❯ hey|");
  await terminal.draw("9m");
  expect(await terminal.input()).toBe("❯ hey|");
  await terminal.answer("ey");
  await terminal.same();
});

test.each([
  ["shell mode", "!\u00a0", ""],
  ["a list with a field, which has no line above it", "❯\u00a0", "\x1b[1A\x1b[2K\x1b[1B"],
])("predicts nothing in %s", async (_, prompt, drawn) => {
  const terminal = setup({ prompt });
  await terminal.open();
  await terminal.draw(drawn);
  await terminal.type("a");
  await terminal.answer("a");
  await terminal.type("b");
  await terminal.same();
});

test("every editing key shows at once, also in the middle of the line and in a command", async () => {
  const terminal = await ready();
  await terminal.type(..."ello world");
  await terminal.type("\x1b[D", "\x1b[D");
  expect(await terminal.input()).toBe("❯ hello wor|ld");
  await terminal.type("X", "\x7f", "\x17");
  expect(await terminal.input()).toBe("❯ hello |ld");
  await terminal.type("\x01", "\x1b[C", "\x0b");
  expect(await terminal.input()).toBe("❯ h|");
  await terminal.type("\x15", "/", "m");
  expect(await terminal.input()).toBe("❯ /m|");
  await terminal.answer("\b/m");
  await terminal.same();
});

test("the prompt leaves the input with Enter, and a command stays until the VM ran it", async () => {
  const terminal = await ready();
  await terminal.type("i", "\r", "n");
  expect(await terminal.input()).toBe("❯ n|");
  await terminal.answer("\b\x1b[Kn");
  await terminal.same();

  const command = await ready();
  await command.type("\x7f", "/", "\r", "x");
  expect(await command.input()).toBe("❯ /|");
});

test("text near the end of a line waits, as Claude Code wraps it at a place only it knows", async () => {
  const terminal = await ready();
  await terminal.type(..."a".repeat(size.cols));
  expect(await terminal.input()).toBe(`❯ h${"a".repeat(size.cols - 7)}|`);
});

test("vim's commands are not taken for letters", async () => {
  const terminal = await ready();
  await terminal.draw("\x1b7\x1b[5;1H  -- INSERT --  \x1b8");
  await terminal.type("e");
  expect(await terminal.input()).toBe("❯ he|");
  await terminal.answer("e");
  await terminal.type("\x1b");
  await terminal.answer("\x1b7\x1b[5;1H               \x1b8\b");
  await Bun.sleep(80);
  await terminal.type("x");
  await terminal.same();
});

test("while the VM is away typing goes on, and a prompt that waits says so", async () => {
  const terminal = await ready();
  await terminal.typing.offline(" sends once vm1 is back");
  await terminal.type("i", "\r");
  expect(await terminal.input()).toBe("❯ hi|  sends once vm1 is back");
  await terminal.typing.offline(null);
  expect(await terminal.input()).toBe("❯ |");
  await terminal.answer("\b\x1b[K");
  await terminal.same();
});

test("while the VM is away letters show though it never drew one, and after the window changed its size", async () => {
  const terminal = setup();
  await terminal.open();
  await terminal.typing.offline(" sends once vm1 is back");
  await terminal.type("h");
  expect(await terminal.input()).toBe("❯ h|");
  await terminal.typing.resize(size.cols, size.rows);
  expect(await terminal.input()).toBe("❯ h|");
  await terminal.type("i");
  expect(await terminal.input()).toBe("❯ hi|");
});

test.each([30, 24, 60])("a window that becomes %d columns wide while the VM is away loses nothing on it", async (cols) => {
  const user = new Terminal({ ...size, allowProposedApi: true, scrollback: 0 });
  const typing = new Typing(size, (text) => user.write(text));
  // All of it in order, however the lines are wrapped.
  const shown = async () => {
    await new Promise<void>((resolve) => user.write("", resolve));
    const buffer = user.buffer.active;
    return Array.from({ length: size.rows }, (_, y) => buffer.getLine(buffer.baseY + y)!.translateToString(true)).join("").replace(/\s/g, "");
  };
  await typing.output(`\x1b[H\x1b[2J${rule}\r\n❯\u00a0\r\n${rule}\r\n  ? for shortcuts\x1b[2A\x1b[3G`);
  await typing.focus(true);
  await typing.offline(" sends later");
  for (const [id, letter] of [..."a text that is near thirty"].entries()) await typing.sent(id, letter);
  const before = await shown();
  expect(before).toBe(`${rule}❯atextthatisnearthirty${rule}?forshortcuts`);
  user.resize(cols, size.rows);
  await typing.resize(cols, size.rows);
  expect(await shown()).toBe(before);
  // Where the cursor is stays known only in a wider one.
  await typing.sent(100, "X");
  expect(await shown()).toBe(cols > size.cols ? before.replace("thirty", "thirtyX") : before);
});

test("a key that never got to the VM does not hold back the letters after it", async () => {
  const terminal = await ready();
  await terminal.typing.offline(" sends once vm1 is back");
  await terminal.type("\x1b[<0;10;5M", "i");
  expect(await terminal.input()).toBe("❯ h|");
  await terminal.typing.dropped(2);
  expect(await terminal.input()).toBe("❯ hi|");
});

test("the cursor is there for a user who comes back to the window while the VM is away", async () => {
  const terminal = await ready();
  await terminal.typing.offline(" sends once vm1 is back");
  expect(await terminal.cursor()).toBe(false);
  await terminal.typing.focus(true);
  expect(await terminal.cursor()).toBe(true);
  await terminal.type("i");
  expect(await terminal.input()).toBe("❯ hi|");
  expect(await terminal.cursor()).toBe(true);
  await terminal.type("\x7f");
  await terminal.typing.focus(false);
  expect(await terminal.cursor()).toBe(false);
});

test("letters show from the first one in a Claude Code that just started", async () => {
  const terminal = setup();
  await terminal.typing.started();
  await terminal.open();
  await terminal.type("h");
  expect(await terminal.input()).toBe("❯ h|");
});

test("the VM's text keeps its color and strikethrough when letters are predicted in the middle of it", async () => {
  const terminal = await ready();
  await terminal.draw("\x1b7\x1b[1;1H\x1b[1;9;38;5;211mClau");
  await terminal.draw("\x1b[3;4H");
  await terminal.type("e");
  expect(await terminal.input()).toBe("❯ he|");
  await terminal.draw("\x1b[1;5Hde\x1b[0m\x1b8");
  await terminal.typing.forget();
  await terminal.same();
});

test("a title whose last two characters come apart goes to the terminal in one piece", async () => {
  const terminal = await ready();
  await terminal.type("e");
  await terminal.draw("\x1b]0;Claude\x1b");
  await terminal.type("y");
  await terminal.draw("\\");
  expect(terminal.written()).toContain("\x1b]0;Claude\x1b\\");
  expect(await terminal.input()).toBe("❯ hey|");
});

test("the terminal never gets the VM's own requests to copy or to read the clipboard, whole or in pieces", async () => {
  const copied: string[] = [];
  let written = "";
  const typing = new Typing(size, (text) => void (written += text), (sequence) => copied.push(sequence));
  const text = btoa("copied");
  const forms = [`\x1b]52;c;${text}\x07`, `\x1b]52;c;${text}\x1b\\`, `\x9d52;c;${text}\x9c`, `\x1b]052;c;${text}\x07`, "\x1b]52;c;?\x07"];
  for (const form of forms) {
    await typing.output(`a${form}b`);
    for (const half of [form.slice(0, 7), form.slice(7)]) await typing.output(half);
  }
  expect(written).toBe("ab".repeat(forms.length));
  expect(new Set(copied)).toEqual(new Set([`c;${text}`, "c;?"]));
});

test.each([["\x1b]", "\x07"], ["\x9d", "\x9c"], ["\x1b]", "\x9c"]])("a long copy that comes in many pieces is quick, and one that never ends does not hold the output back: %j to %j", async (opens, ends) => {
  const copied: string[] = [];
  let written = "";
  const typing = new Typing(size, (text) => void (written += text), (sequence) => copied.push(sequence));
  const piece = "A".repeat(4_096);
  const before = process.cpuUsage();
  void typing.output(`${opens}52;c;`);
  for (let i = 0; i < 1_500; i++) void typing.output(piece);
  await typing.output(`${ends}after`);
  // Searched again with every piece, this takes several seconds. Only this process's own work counts, however busy the
  // machine is.
  const { user, system } = process.cpuUsage(before);
  expect((user + system) / 1_000).toBeLessThan(1_500);
  expect(copied.map((sequence) => sequence.length)).toEqual([2 + 1_500 * piece.length]);
  expect(written).toBe("after");
  void typing.output(`${opens}52;c;`);
  for (let i = 0; i < 17; i++) void typing.output("A".repeat(1_000_000));
  await typing.output("back");
  expect(written).toEndWith("back");
});

test("letters with separate accents right of the cursor do no harm", async () => {
  const terminal = await ready();
  await terminal.draw(`${"e\u0301".repeat(20)}\x1b[20D`);
  await terminal.type("i");
  await terminal.draw("\x1b[2D");
  await terminal.typing.forget();
  await terminal.same();
});

test("a suggestion in wide characters comes back as it was", async () => {
  const terminal = setup();
  await terminal.typing.started();
  await terminal.open();
  await terminal.draw("\x1b[2m你好吗\x1b[0m\x1b[6D");
  await terminal.type("o");
  expect(await terminal.input()).toBe("❯ o|");
  await terminal.typing.forget();
  await terminal.same();
});

test("letters after wide characters stop before the end of the line too", async () => {
  const terminal = setup();
  await terminal.open();
  await terminal.draw("你".repeat(15));
  await terminal.typing.started();
  await terminal.type(..."abcdefghijkl");
  expect(await terminal.input()).toBe(`❯ ${"你".repeat(15)}abcd|`);
  await terminal.typing.forget();
  await terminal.same();
});

test("a wide character under the cursor stays in place while the VM is away", async () => {
  const terminal = await ready();
  await terminal.answer("你好\x1b[2D");
  await terminal.typing.offline(" sends once vm1 is back");
  await terminal.typing.focus(true);
  expect(await terminal.input()).toBe("❯ h你|好");
  await terminal.type("\r");
  expect(await terminal.input()).toStartWith("❯ h你|好");
  await terminal.typing.forget();
  await terminal.same();
});

test("while the VM is away a prompt stays when its Enter comes together with its last letter", async () => {
  const terminal = await ready();
  await terminal.typing.offline(" sends once vm1 is back");
  await terminal.type("i\r");
  expect(await terminal.input()).toBe("❯ hi|  sends once vm1 is back");
  await terminal.typing.offline(null);
  await terminal.answer("\b\x1b[K");
  await terminal.same();
});

test("a fault in predicting costs the predicted letters, not the VM's output", async () => {
  const terminal = await ready();
  await terminal.type("e");
  const line = spyOn(terminal.typing as unknown as { line(): null }, "line").mockImplementation(() => {
    throw new Error("a screen nobody thought of");
  });
  await terminal.answer("ey");
  await terminal.same();
  line.mockRestore();
  await terminal.type("o");
  await terminal.answer("o");
  await terminal.type("u");
  expect(await terminal.input()).toBe("❯ heyou|");
});

test("a lost connection takes predicted letters off, and nothing is predicted until one is drawn again", async () => {
  const terminal = await ready();
  await terminal.type("e");
  await terminal.typing.forget();
  await terminal.same();
  await terminal.type("y");
  await terminal.same();
});

test("the terminal gets back every mode a program switched on, the last first, and the program gets them again", () => {
  const modes = new TerminalModes();
  expect(modes.off()).toBe("");
  modes.see("\x1b[?1049h\x1b[?25l\x1b[?2004h\x1b[?1000;1006h\x1b[>5u\x1b[>4;2m\x1b]0;Claude\x07");
  expect(modes.off()).toBe("\x1b[>4m\x1b[<u\x1b[?1006l\x1b[?1000l\x1b[?2004l\x1b[?25h\x1b[?1049l\x1b[0m\x1b]0;\x07");
  expect(modes.ownScreen).toBe(true);
  expect(modes.on()).toBe("\x1b[?1049h\x1b[?25l\x1b[?2004h\x1b[?1000h\x1b[?1006h\x1b[>5u\x1b[>4;2m");
  // What the program switched off itself is not touched again.
  modes.see("\x1b[?1000;1006l\x1b[<u\x1b[>4m\x1b[?25h\x1b[?1049l\x1b]0;\x07");
  expect(modes.off()).toBe("\x1b[?2004l\x1b[0m\x1b]0;\x07");
});
