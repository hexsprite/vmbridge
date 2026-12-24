import { expect, test } from "bun:test";
import { screenOf } from "../src/cells.ts";
import { Typing } from "../src/typing.ts";

const size = { cols: 20, rows: 6 };
const blue = "\x1b[44m";
const text = ["● First line", "  second line", "", "  the last line"];

const mouse = (button: number, x: number, y: number, end = "M") => `\x1b[<${button};${x};${y}${end}`;

/** The user's terminal in front of Claude Code's screen, with `#` for marked cells. */
async function setup() {
  const user = screenOf(size);
  const typing = new Typing(size, (output) => user.write(output));
  await typing.output(`\x1b[?1049h\x1b[?1003h\x1b[?1006h\x1b[H${text.join("\r\n")}`);
  const flush = () => new Promise<void>((resolve) => user.write("", resolve));
  return {
    typing,
    async rows() {
      await flush();
      const { active } = user.buffer;
      return text.map((_, y) =>
        Array.from({ length: size.cols }, (_, x) => active.getLine(y)!.getCell(x)!)
          .map((cell) => (cell.getBgColorMode() ? "#" : cell.getChars() || " "))
          .join("")
          .trimEnd(),
      );
    },
    async cursor() {
      await flush();
      return [user.buffer.active.cursorX, user.buffer.active.cursorY];
    },
    /** Claude Code marks some of a row, or draws it without a mark. */
    draw: (y: number, from: number, to: number, mark = blue) =>
      typing.output(`\x1b7\x1b[${y + 1};${from + 1}H${mark}${text[y]!.padEnd(size.cols).slice(from, to)}\x1b[0m\x1b8`),
  };
}

/** The same after a first selection, `ond` of "second", which shows what a mark looks like. */
async function afterFirst() {
  const it = await setup();
  await it.typing.pointed(mouse(0, 6, 2));
  await it.typing.pointed(mouse(32, 8, 2));
  await it.draw(1, 5, 8);
  await it.typing.pointed(mouse(0, 8, 2, "m"));
  return it;
}

test("leaves the first selection to Claude Code, whose mark is not known yet", async () => {
  const { typing, rows, draw } = await setup();
  await typing.pointed(mouse(0, 6, 2));
  await typing.pointed(mouse(32, 8, 2));
  expect(await rows()).toEqual(text);
  await draw(1, 5, 6);
  expect((await rows())[1]).toBe("  sec### line");
});

test("marks up to the pointer at once, over several lines and without the margin", async () => {
  const { typing, rows, cursor } = await afterFirst();
  await typing.pointed(mouse(0, 5, 1));
  await typing.pointed(mouse(32, 7, 4));
  // The mark of the first selection is gone too.
  expect(await rows()).toEqual(["● Fi################", "  ##################", "  ##################", "  #####ast line"]);
  expect(await cursor()).toEqual([15, 3]);
});

test("text behind an emoji is marked in its place, and left to Claude Code where terminals differ in the emoji's width", async () => {
  const it = await afterFirst();
  await it.typing.output("\x1b[H\x1b[K● ✅ go now\r\n\x1b[K  ⚠️ go now\x1b[4;1H");
  await it.typing.pointed(mouse(0, 6, 1));
  await it.typing.pointed(mouse(32, 3, 4));
  // An emoji's second column shows as a space here.
  expect(await it.rows()).toEqual([`● ✅  ${"#".repeat(15)}`, "  ⚠️ go now", "  ##################", "  #he last line"]);
  await it.typing.stop();
  expect(await it.rows()).toEqual(["● ✅  go now", "  ⚠️ go now", "", "  the last line"]);
});

test("follows the pointer back past where it began, also over what Claude Code marked", async () => {
  const { typing, rows, draw } = await afterFirst();
  await draw(1, 5, 8, "");
  await typing.pointed(mouse(0, 10, 4));
  await typing.pointed(mouse(32, 13, 4));
  await draw(3, 9, 13);
  await typing.pointed(mouse(32, 7, 4));
  expect((await rows())[3]).toBe("  the #### line");
});

test("Claude Code's own mark counts in the end", async () => {
  const { typing, rows, draw } = await afterFirst();
  await draw(1, 5, 8, "");
  await typing.pointed(mouse(0, 5, 1));
  await typing.pointed(mouse(32, 9, 1));
  expect((await rows())[0]).toBe("● Fi#####ine");
  await draw(0, 4, 7);
  await Bun.sleep(450);
  expect((await rows())[0]).toBe("● Fi### line");
});

test("does not mark text that moved under the pointer, a double click or a screen without a mouse", async () => {
  const { typing, rows, draw } = await afterFirst();
  await draw(1, 5, 8, "");
  await typing.pointed(mouse(0, 5, 1));
  await typing.pointed(mouse(32, 9, 1));
  await typing.output("\x1b[1;1H● Other line\x1b[4;16H");
  expect((await rows())[0]).toBe("● Other line");

  await typing.pointed(mouse(0, 5, 2) + mouse(0, 5, 2, "m") + mouse(0, 5, 2));
  await typing.pointed(mouse(32, 9, 2));
  expect((await rows())[1]).toBe(text[1]!);

  await typing.output("\x1b[?1003l");
  await typing.pointed(mouse(0, 5, 4));
  await typing.pointed(mouse(32, 9, 4));
  expect((await rows())[3]).toBe(text[3]!);
});
