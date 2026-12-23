import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Terminal } from "@xterm/headless";
import { pi, piApp } from "../src/pi.ts";
import { Typing } from "../src/typing.ts";
import { padded, plain, regular } from "./pi-screens.ts";

const size = { cols: 40, rows: 10 };
const mouse = (button: number, x: number, y: number, end = "M") => `\x1b[<${button};${x + 1};${y + 1}${end}`;

/**
 * The user's terminal with predictions, next to one that shows only what Pi drew. `type` sends keys as the user does,
 * `answer` is Pi taking all of them and drawing.
 */
async function open(...started: string[]) {
  const user = new Terminal({ ...size, allowProposedApi: true, scrollback: 0 });
  const vm = new Terminal({ ...size, allowProposedApi: true, scrollback: 0 });
  const typing = new Typing(size, (text) => user.write(text), undefined, piApp);
  let sent = 0;
  let taken = 0;
  /** Every cell with whether it is marked, and the cursor. */
  const look = async (terminal: Terminal) => {
    await new Promise<void>((resolve) => terminal.write("", resolve));
    const { active } = terminal.buffer;
    const rows = Array.from({ length: size.rows }, (_, y) => {
      const cells = Array.from({ length: size.cols }, (_, x) => active.getLine(active.baseY + y)!.getCell(x)!);
      return cells.map((cell) => `${cell.getChars() || " "}${cell.isInverse() ? "#" : ""}${cell.isDim() ? "." : ""}`).join("");
    });
    return { rows, cursor: [active.cursorX, active.cursorY] };
  };
  const draw = async (output: string) => {
    vm.write(output);
    await typing.output(output);
  };
  for (const output of started) await draw(output);
  // Text that nobody typed here is only taken as it is after a moment.
  await Bun.sleep(80);
  return {
    typing,
    draw,
    async type(...keys: string[]) {
      for (const key of keys) await typing.sent(++sent, key);
    },
    async answer(output: string) {
      while (taken < sent) await typing.taken(++taken);
      await draw(output);
    },
    /** The row with the cursor as the user sees it, with `|` for the cursor. */
    async input() {
      await look(user);
      const { active } = user.buffer;
      const line = active.getLine(active.baseY + active.cursorY)!;
      return `${line.translateToString(false, 0, active.cursorX)}|${line.translateToString(false, active.cursorX)}`.trimEnd();
    },
    /** The rows as the user sees them, with a `#` after each marked cell. */
    rows: async () => (await look(user)).rows,
    /** Fails unless the user sees exactly what Pi drew. */
    async same() {
      expect(await look(user)).toEqual(await look(vm));
    },
  };
}

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

test("letters show at once from the first one, wherever the padding puts them, and stay as Pi draws them", async () => {
  const it = await open(padded.started);
  await it.type("h", "i");
  expect(await it.input()).toBe("  hi|");
  await it.answer(padded.h);
  expect(await it.input()).toBe("  hi|");
  await it.draw(padded.i);
  await it.same();
  await it.type(..." there");
  expect(await it.input()).toBe("  hi there|");
  await it.answer(padded.there);
  await it.same();
});

test("held keys edit the text each time they repeat, and letting go of one does nothing", async () => {
  const it = await open(padded.started, padded.there);
  await it.type("\x1b[D", "\x1b[1;1:2D", "\x1b[1;1:3D");
  expect(await it.input()).toBe("  hi the|re");
  await it.type("\x1b[127u", "\x1b[127;1:2u", "\x1b[127;1:3u", "\x1b[97;1:3u");
  expect(await it.input()).toBe("  hi t|re");
  await it.type("\x1b[1;1:2F", "s\x1b[115;1:3u");
  expect(await it.input()).toBe("  hi tres|");
});

test("a text goes to the end of its row at once, the word that moves to the next one waits for Pi, and typing goes on there", async () => {
  const it = await open(padded.started, padded.there);
  await it.type(...", this goes on to a second row");
  expect(await it.input()).toBe("  hi there, this goes on to a second r|");
  await it.answer(padded.wrapped);
  await it.same();
  await Bun.sleep(80);
  await it.type(..." or");
  expect(await it.input()).toBe("  row or|");
  // Neither row is empty before Pi says so: the input shrinks.
  await it.type("\x03");
  expect(await it.input()).toBe("  row or|");
  await it.answer(padded.cleared);
  await it.same();
});

test("Enter empties the input at once, and typing goes on while Pi works", async () => {
  const it = await open(padded.started, padded.asked);
  await it.type("\r");
  expect(await it.input()).toBe("  |");
  await it.answer(padded.sent);
  await it.same();
  await it.type("n");
  expect(await it.input()).toBe("  n|");
  await it.answer(padded.whileWorking);
  await it.same();
});

test("Enter in the list of commands is Pi's to answer, while letters go on filtering it", async () => {
  const it = await open(padded.started);
  await it.type("/");
  await it.answer(padded.slash);
  await it.type("m", "o");
  expect(await it.input()).toBe("  /mo|");
  await it.type("\r");
  expect(await it.input()).toBe("  /mo|");
});

test("Enter keeps the text where Pi may take it for something else", () => {
  const box = { top: 6, left: 0, right: 40, wraps: 39 };
  const empties = (before: string, picking = false) => piApp.empties("\r", { before, after: "" }, 0, { ...box, picking });
  expect(["fix it", "ask me@home.org", "a/b"].map((text) => empties(text))).toEqual([true, true, true]);
  expect(["", "  ", "/model", "go on\\", "see @src/a", '@"my file', "#1"].map((text) => empties(text))).toEqual(Array(7).fill(false));
  expect(empties("fix it", true)).toBe(false);
});

test("nothing is predicted in a dialog, though it has rules and a cursor too", async () => {
  const it = await open(plain.started, plain.models);
  await it.type("x", "\x7f", "\x1b[B", "y");
  await it.same();
});

test("no letter follows Ctrl+], which waits for the one to jump to", async () => {
  const it = await open(padded.started, padded.there);
  await it.type("\x1d", "t");
  expect(await it.input()).toBe("  hi there|");
});

test("without a screen of its own, Pi says where the cursor goes after it drew the row: nothing is drawn in between", async () => {
  const it = await open(regular.started);
  await it.type("h");
  expect(await it.input()).toBe("h|");
  const [row, ...cursor] = regular.h;
  await it.answer(row!);
  await it.type("i");
  await it.same();
  for (const output of cursor) await it.draw(output);
  expect(await it.input()).toBe("hi|");
});

test("a selection is marked at once as Pi marks it, blanks too, and the note that it was copied is not part of it", async () => {
  const it = await open(plain.started, plain.answered);
  const drag = async () => {
    for (const data of [mouse(0, 1, 2), mouse(32, 3, 3), mouse(32, 5, 3)]) await it.typing.pointed(data);
  };
  // What a mark looks like is only known once Pi drew one.
  await drag();
  await it.same();
  await it.draw(plain.marked);
  await it.typing.pointed(mouse(0, 5, 3, "m"));
  await it.draw(plain.copied);
  await it.same();
  const marked = await it.rows();
  expect(marked[0]).toEndWith(" #C#o#p#i#e#d#!# #");

  // A press takes the marks off, but not those of the note.
  await it.typing.pointed(mouse(0, 1, 0));
  await it.typing.pointed(mouse(32, 1, 0));
  const pressed = await it.rows();
  expect(pressed[0]).toEndWith(" #C#o#p#i#e#d#!# #");
  expect(pressed.slice(2, 4).join("")).not.toContain("#");
  await it.typing.pointed(mouse(0, 1, 0, "m"));
  await it.draw(plain.unmarked);
  await drag();
  expect((await it.rows()).slice(1, 6)).toEqual(marked.slice(1, 6));
});

test("a terminal that joins a running Pi switches on what Pi did as it started", () => {
  const switches = (output: string) => [...new Set(output.match(/\x1b\[(?:\?\d+[hl]|>\d+u)/g))].filter((mode) => !mode.startsWith("\x1b[?2026")).sort();
  expect(switches(piApp.startModes(plain.answered))).toEqual(switches(plain.started));
  expect(switches(piApp.startModes(""))).toEqual(switches(plain.started));
  expect(switches(piApp.startModes(regular.h.join("")))).toEqual(switches(regular.started));
});

test("a first prompt goes in as one paste, then its Enter", () => {
  expect(piApp.draftKeys({ text: "see @README.md", cursor: 0, send: true, rest: "and" })).toEqual(["\x1b[200~see @README.md\x1b[201~", "\r", "and"]);
  expect(piApp.draftKeys({ text: "ab", cursor: 1, send: false, rest: "" })).toEqual(["b", "\x1b[D", "a"]);
});

test("takes the user's settings and the themes they name along, and nothing when they cannot be read", () => {
  const dir = mkdtempSync(join(tmpdir(), "vmbridge-pi-"));
  const before = process.env.PI_CODING_AGENT_DIR;
  cleanups.push(() => {
    if (before === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = before;
    rmSync(dir, { recursive: true, force: true });
  });
  process.env.PI_CODING_AGENT_DIR = dir;
  const save = (settings: string) => writeFileSync(join(dir, "settings.json"), settings);
  expect(pi.settings!(dir)).toEqual({});
  save("{ broken");
  expect(pi.settings!(dir)).toEqual({});

  save(JSON.stringify({ editorPaddingX: 1, theme: "light/mine", shellPath: "/opt/bash" }));
  // Without its file, Pi would complain about the theme at every start.
  expect(pi.settings!(dir)).toEqual({ editorPaddingX: 1 });
  mkdirSync(join(dir, "themes"));
  writeFileSync(join(dir, "themes/mine.json"), "{ broken");
  expect(pi.settings!(dir)).toEqual({ editorPaddingX: 1 });
  const theme = { name: "mine", colors: { accent: "#ff0000" } };
  for (const name of ["mine", "other"]) writeFileSync(join(dir, `themes/${name}.json`), JSON.stringify({ ...theme, name }));
  expect(pi.settings!(dir)).toEqual({ editorPaddingX: 1, theme: "light/mine", customThemes: { mine: theme } });
});
