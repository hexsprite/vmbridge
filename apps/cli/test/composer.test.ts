import { expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { Composer } from "../src/composer.ts";
import { launchView, type Input, type Ready } from "../src/launch-view.ts";
import { edit, keysOf } from "../src/line-edit.ts";

function composer(takesDrafts = true) {
  let cancelled = false;
  const prompt = new Composer(takesDrafts, { change() {}, cancel: () => (cancelled = true) });
  return { prompt, type: (keys: string) => prompt.read(Buffer.from(keys)), cancelled: () => cancelled };
}

test("line editing follows the keys, in the forms of old and new terminals, and leaves alone what it does not know", () => {
  const after = (keys: string, line = { before: "one two", after: " three" }) => {
    let result: typeof line | null = line;
    for (const key of keysOf(keys)) result &&= edit(result, key);
    return result && `${result.before}|${result.after}`;
  };
  expect(after("\x7f")).toBe("one tw| three");
  expect(after("\x1b[127u")).toBe("one tw| three");
  expect(after("\x17")).toBe("one | three");
  expect(after("\x1b[119;5u")).toBe("one | three");
  expect(after("\x1b[1;5D\x1b[1;3D")).toBe("|one two three");
  expect(after("\x1bf")).toBe("one two three|");
  expect(after("\x1b[D\x1b[3~")).toBe("one tw| three");
  expect(after("\x01a\x05b")).toBe("aone two threeb|");
  expect(after("\x15")).toBe("| three");
  expect(after("\x0b")).toBe("one two|");
  expect(after("\x7f", { before: "👩‍👩‍👧", after: "" })).toBe("|");
  expect(after("\x1b[A")).toBeNull();
  // No key has this number.
  expect(after("\x1b[999999999u")).toBeNull();
  // Editors do not agree on this word.
  expect(after("\x17", { before: "a/b", after: "" })).toBeNull();
});

test("a prompt is sent with Enter, gets lines three ways, and typing on takes the Enter back", () => {
  const { prompt, type } = composer();
  type("fix\\\rthe\x1b\rbug\x1b[200~\r\nnow\x1b[201~");
  expect(prompt.draft).toEqual({ text: "fix\nthe\nbug\n\nnow", send: false });
  type("\r");
  expect(prompt.draft.send).toBe(true);
  type("!");
  expect(prompt.draft).toEqual({ text: "fix\nthe\nbug\n\nnow!", send: false });
});

test("Enter pressed before the prompt had the keyboard still sends", () => {
  const { prompt, type } = composer();
  type("fix it\n");
  expect(prompt.draft).toEqual({ text: "fix it", send: true });
});

test("Ctrl+C clears the prompt first, then leaves", () => {
  const { prompt, type, cancelled } = composer();
  type("fix\x03");
  expect([prompt.draft.text, cancelled()]).toEqual(["", false]);
  type("\x1b[99;5u");
  expect(cancelled()).toBe(true);
});

test("Codex opens with a finished prompt or none, and never takes a command for a prompt", () => {
  const { prompt, type } = composer(false);
  expect(prompt.settled).toBe(true);
  type("fix");
  expect(prompt.settled).toBe(false);
  type("\r");
  expect(prompt.settled).toBe(true);
  type("\x15/model\r");
  expect([prompt.settled, prompt.draft.send]).toEqual([false, false]);
});

test("a long prompt wraps by cells and shows its end", () => {
  const { prompt, type } = composer();
  type("日本語ab");
  expect(prompt.lines(4)).toEqual({ lines: ["日本", "語ab"], cursor: { x: 4, y: 1 } });
  type("\x1b[200~" + "\nx".repeat(9) + "\x1b[201~");
  expect(prompt.lines(4)).toEqual({ lines: Array(6).fill("x"), cursor: { x: 1, y: 5 } });
});

const ready = { branch: "claude/ab12", base: "main", vm: "vm1" } as Ready;

test("the launch keeps the prompt on screen until the agent takes it, then gives the keyboard back", async () => {
  const input = Object.assign(new EventEmitter(), { isTTY: true, raw: false, setRawMode: (on: boolean) => (input.raw = on), pause() {}, resume() {} });
  let written = "";
  const view = launchView({ isTTY: true, columns: 60, write: (text) => (written += text) }, [], undefined, "finished", input as unknown as Input);
  expect(input.raw).toBe(true);
  input.emit("data", Buffer.from("fix"));
  expect(Bun.stripANSI(written)).toContain("❯ fix");
  view.ready(ready);
  let opens = false;
  const settled = view.written().then(() => (opens = true));
  await Bun.sleep(10);
  // Codex cannot take half a prompt.
  expect(opens).toBe(false);
  input.emit("data", Buffer.from(" it\r"));
  await settled;
  written = "";
  expect(view.close()).toEqual({ text: "fix it", send: true });
  expect(Bun.stripANSI(written)).toContain("Ready in");
  expect(Bun.stripANSI(written)).not.toContain("fix it");
  expect([input.raw, input.listenerCount("data")]).toEqual([false, 0]);
});

test("a prompt written for a launch that failed can still be copied", () => {
  const input = Object.assign(new EventEmitter(), { isTTY: true, setRawMode() {}, pause() {}, resume() {} });
  let written = "";
  const view = launchView({ isTTY: true, columns: 20, write: (text) => (written += text) }, [], undefined, "draft", input as unknown as Input);
  input.emit("data", Buffer.from("a prompt longer than the terminal is wide"));
  written = "";
  view.fail();
  expect(written).toContain("a prompt longer than the terminal is wide\n");
});

test("so can one whose agent never opened, but not one the agent took", () => {
  const open = () => {
    const input = Object.assign(new EventEmitter(), { isTTY: true, setRawMode() {}, pause() {}, resume() {} });
    let written = "";
    const view = launchView({ isTTY: true, columns: 60, write: (text) => (written += text) }, [], undefined, "draft", input as unknown as Input);
    input.emit("data", Buffer.from("fix it"));
    view.ready(ready);
    return { view, written: () => written };
  };
  const failed = open();
  failed.view.fail();
  expect(Bun.stripANSI(failed.written())).toMatch(/Ready in[^]*Your prompt was not sent:\nfix it\n/);
  const taken = open();
  taken.view.close();
  taken.view.fail();
  expect(taken.written()).not.toContain("not sent");
});
