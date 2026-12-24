import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Terminal } from "@xterm/headless";
import { lookOf, screenOf } from "../src/cells.ts";
import { grok, grokApp } from "../src/grok.ts";
import { TerminalModes } from "../src/terminal-modes.ts";
import { Typing } from "../src/typing.ts";
import { other, usual, vim } from "./grok-screens.ts";

const size = { cols: 60, rows: 14 };
const mouse = (button: number, x: number, y: number, end = "M") => `\x1b[<${button};${x + 1};${y + 1}${end}`;

/**
 * The user's terminal with predictions, next to one that shows only what Grok drew. `type` sends keys as the user does,
 * `answer` is Grok taking all of them and drawing.
 */
async function open(...started: string[]) {
  const user = screenOf(size);
  const vm = screenOf(size);
  const typing = new Typing(size, (text) => user.write(text), undefined, grokApp);
  let sent = 0;
  let taken = 0;
  /** Every cell with its colors, and the cursor. Grok paints them all, so a letter with others would show. */
  const look = async (terminal: Terminal) => {
    await new Promise<void>((resolve) => terminal.write("", resolve));
    const { active } = terminal.buffer;
    const rows = Array.from({ length: size.rows }, (_, y) => Array.from({ length: size.cols }, (_, x) => lookOf(active.getLine(active.baseY + y)!.getCell(x)!)));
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
    /** What the user sees in the input's last row, with `|` for the cursor. */
    async input() {
      const { rows, cursor } = await look(user);
      const row = rows[cursor[1]!]!.map(({ text }) => text || " ").join("");
      return `${row.slice(5, cursor[0])}|${row.slice(cursor[0], 57)}`.trimEnd();
    },
    look: () => look(user),
    /** Fails unless the user sees exactly what Grok drew. */
    async same() {
      expect(await look(user)).toEqual(await look(vm));
    },
  };
}

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

test("letters show at once from the first one, in the colors Grok gives them", async () => {
  const it = await open(usual.started);
  await it.type("h");
  expect(await it.input()).toBe("h|");
  await it.answer(usual.h);
  await it.same();
  await it.type("i");
  const early = await it.look();
  await it.answer(usual.i);
  await it.same();
  expect(await it.look()).toEqual(early);
});

test("a text goes to the end of its row at once, and the word that moves to the next one waits for Grok", async () => {
  const it = await open(usual.started, usual.h, usual.i, usual.there);
  await it.type(...", this goes on until it needs a second row of it");
  expect(await it.input()).toBe("hi there, this goes on until it needs a second row |");
  await it.answer(usual.wrapped);
  await it.same();
  await Bun.sleep(80);
  await it.type(..." or");
  expect(await it.input()).toBe("of it or|");
  // Neither row is empty before Grok says so: the input shrinks.
  await it.type("\x03");
  expect(await it.input()).toBe("of it or|");
});

test("Enter empties the input at once, also in a low window, where Grok does not say what it does", async () => {
  const it = await open(usual.started, usual.h, usual.cleared, usual.asked);
  await it.type("\r");
  expect(await it.input()).toBe("|");
  await it.answer(usual.sent);
  await it.same();
});

test("Enter in the list of commands is Grok's to answer, while letters go on filtering it over its grey completion", async () => {
  const it = await open(usual.started, usual.h, usual.cleared, usual.slash, usual.mo);
  expect(await it.input()).toBe("/mo|del");
  await it.type("d");
  expect(await it.input()).toBe("/mod|");
  await it.type("\r");
  expect(await it.input()).toBe("/mod|");
});

test("Enter keeps the text where it may do something else", async () => {
  const box = { top: 11, left: 5, right: 57, wraps: 56 };
  const empties = (before: string, picking = false) => grokApp.empties("\r", { before, after: "" }, 0, { ...box, picking });
  expect(["fix it", "ask me@home.org", "a/b", "see /help now"].map((text) => empties(text))).toEqual(Array(4).fill(true));
  expect(["", "  ", "/model", "go on\\", "see @src/a", "see /help"].map((text) => empties(text))).toEqual(Array(6).fill(false));
  expect(empties("fix it", true)).toBe(false);

  // Set to start a new line, Grok says so only once there is text.
  const it = await open(usual.started, usual.h, usual.cleared);
  await it.type(..."fix it", "\r");
  expect(await it.input()).toBe("fix it|");
  const multiline = await open(usual.started, usual.h, usual.i.replaceAll("\x1b[12;8H", "\x1b[13;47H─multiline \x1b[12;8H"));
  await multiline.type("\r");
  expect(await multiline.input()).toBe("hi|");
});

test("a letter takes the place of the prompt Grok suggests", async () => {
  const it = await open(usual.started, usual.answered);
  expect(await it.input()).toStartWith("|Hello from the stand-in model.");
  await it.type("m");
  const early = await it.look();
  await it.answer(usual.over);
  await it.same();
  expect(await it.look()).toEqual(early);
});

test("with vim's keys, letters show at once while they are text and never while they are commands", async () => {
  const it = await open(vim.started, vim.inserting);
  await it.type("s");
  expect(await it.input()).toBe("one twos|");
  const normal = await open(vim.started, vim.inserting, vim.normal);
  await normal.type("b", "x", "i");
  await normal.same();
});

test.each([
  ["Grok's dashboard", other.dashboard],
  ["a question", other.question],
  ["the conversation", usual.answered + usual.marked],
])("nothing is predicted while %s has the keys", async (_, screen) => {
  const it = await open(usual.started, screen);
  await it.type("x", "\x7f", "\x1b[B", "y");
  await it.same();
});

test("letters after Esc wait for Grok, as they can go to the conversation", async () => {
  const it = await open(usual.started, usual.h, usual.cleared);
  await it.type("\x1b[27u");
  await it.answer("");
  await Bun.sleep(80);
  await it.type("j");
  await it.same();
});

test("a selection is marked at once as Grok marks it: only text, with its colors swapped", async () => {
  const it = await open(usual.started, usual.answered);
  await it.typing.pointed(mouse(0, 7, 3));
  await it.typing.pointed(mouse(32, 20, 4));
  const early = await it.look();
  await it.draw(usual.marked);
  await it.same();
  const { rows } = await it.look();
  expect(early.rows.slice(0, 10)).toEqual(rows.slice(0, 10));
  expect(early.rows[3]!.slice(7, 10).map(({ text }) => text)).toEqual(["l", "o", " "]);
});

test("only the text is marked when it has wide and accented letters, not the time beside it", async () => {
  const [text, time] = ["\x1b[38;2;200;200;200m", "\x1b[38;2;108;108;108m"];
  const it = await open(usual.started, usual.answered, `\x1b[4;5H\x1b[48;2;20;20;20m\x1b[K${text}${"漢".repeat(8)} e\u0301h${time}  10:22 PM\x1b[0m`);
  await it.typing.pointed(mouse(0, 4, 3));
  await it.typing.pointed(mouse(32, 20, 4));
  const marked = (await it.look()).rows[3]!.flatMap(({ background }, x) => (background === ";48;2;20;20;20" ? [] : [x]));
  // Eight letters of two columns, a space and two of one.
  expect(marked).toEqual(Array.from({ length: 19 }, (_, x) => 4 + x));
});

test("nothing is marked early when the drag starts beside the text or in the input", async () => {
  for (const [x, y] of [[1, 3], [50, 3], [5, 7], [8, 11]] as const) {
    const it = await open(usual.started, usual.answered);
    await it.typing.pointed(mouse(0, x, y));
    await it.typing.pointed(mouse(32, 20, 4));
    await it.same();
  }
});

test("the second of two keys ends Grok, wherever its note about the first is, but Ctrl+C not while there is text to clear", async () => {
  const quits = (letter: "c" | "d" | "q", note: string, input: string | null) => grokApp.quits(letter, { shows: (text) => text.test(note), input, since: 0 });
  expect(quits("q", " Ctrl+q:press again to quit", "text")).toBe(true);
  expect(quits("c", " Ctrl+q:press again to quit", "")).toBe(false);
  expect(quits("c", " Ctrl+c:press again to quit", "text")).toBe(false);
  expect(quits("c", " Ctrl+c:press again to quit", null)).toBe(true);
  // The cursor is hidden and in the last row while the conversation has the keys.
  const it = await open(usual.started, usual.answered, usual.marked, usual.asking);
  expect(it.typing.shows(/Ctrl\+q:press again/)).toBe(true);
});

test("a terminal that joins a running Grok switches on what Grok did as it started, and all of it off again", () => {
  const switches = (output: string) => [...new Set(output.match(/\x1b\[\?\d+[hl]/g))].filter((mode) => !mode.startsWith("\x1b[?2026")).sort();
  expect(switches(grokApp.startModes(""))).toEqual(switches(usual.started).filter((mode) => mode !== "\x1b[?25h"));
  const modes = new TerminalModes();
  modes.see(grokApp.startModes("") + vim.normal + "\x1b]12;rgb:c8/c8/c8\x07\x1b]9;4;1;-1\x07");
  const off = modes.off();
  for (const sequence of ["\x1b[=0u", "\x1b[0 q", "\x1b]112\x07", "\x1b]9;4;0;0\x07", "\x1b[?1049l", "\x1b[?25h"]) expect(off).toContain(sequence);
  modes.see(off);
  expect(modes.on()).toBe("");
});

test("a first prompt is typed, not pasted, and ends no list with its Enter", () => {
  const keys = (text: string, rest = "") => grokApp.draftKeys({ text, cursor: 0, send: true, rest });
  expect(keys("fix\n\tit", "and")).toEqual(["fix\x1b[13;2u    it", "\r", "and"]);
  expect([keys("see @README.md"), keys("see /help"), keys("/model")]).toEqual([["see @README.md ", "\r"], ["see /help ", "\r"], ["/model", "\r"]]);
  expect(grokApp.draftKeys({ text: "ab", cursor: 1, send: false, rest: "" })).toEqual(["b", "\x1b[D", "a"]);
});

test("takes the user's portable settings along, and nothing when they cannot be read", () => {
  const dir = mkdtempSync(join(tmpdir(), "vmbridge-grok-"));
  const before = process.env.GROK_HOME;
  cleanups.push(() => {
    if (before === undefined) delete process.env.GROK_HOME;
    else process.env.GROK_HOME = before;
    rmSync(dir, { recursive: true, force: true });
  });
  process.env.GROK_HOME = dir;
  const save = (settings: string) => writeFileSync(join(dir, "config.toml"), settings);
  expect(grok.settings!(dir)).toEqual({});
  save("[ui\nbroken");
  expect(grok.settings!(dir)).toEqual({});
  save('[ui]\ntheme = "grokday"\n[keys]\nvim = "all"\n[model.mine]\napi_key = "secret"\nbase_url = "http://127.0.0.1"\n[mcp_servers.x]\ncommand = "x"\n');
  expect(grok.settings!(dir)).toEqual({ ui: { theme: "grokday" }, keys: { vim: "all" } });
});
