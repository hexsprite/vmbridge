import { expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import type { OpenCodeWorktree } from "@vmbridge/contracts";
import { painter } from "../src/launch-view.ts";
import { ago, keysOf, matching, pickerFrame, pickWorktree, worktreeList, type Frame, type Listed } from "../src/worktree-picker.ts";

const now = Date.parse("2026-11-28T12:00:00Z");
const worktree = (name: string, minutesAgo: number, extra: Partial<OpenCodeWorktree> = {}): OpenCodeWorktree => ({
  name,
  agent: "opencode",
  branch: `opencode/${name}`,
  base: "main",
  vm: "vm-b593d5",
  asleep: false,
  state: null,
  pullRequest: null,
  lastPrompt: null,
  createdAt: new Date(now - minutesAgo * 60_000).toISOString(),
  lastUsedAt: new Date(now - minutesAgo * 60_000).toISOString(),
  ...extra,
});

const every: Listed = { project: "forge", labels: { opencode: "OpenCode", codex: "Codex", claude: "Claude Code", pi: "Pi", grok: "Grok Build" }, only: null };
const frame = (worktrees: OpenCodeWorktree[], extra: Partial<Frame> = {}, listed = every) =>
  pickerFrame(listed, { worktrees, selected: 0, query: "", now, width: 80, shown: 8, ...extra }, painter(1));

const pull = { number: 142, url: "https://github.com/acme/forge/pull/142", state: "open" } as const;
const sessions = [
  worktree("ab12cd34", 5, { agent: "claude", branch: "fix/login-redirect", state: "working", pullRequest: pull, lastPrompt: "Fix the login redirect" }),
  worktree("af841e95", 40, { agent: "codex", branch: "codex/af841e95", state: "waiting", lastPrompt: "Why does the VM wake twice?" }),
  worktree("ef56ab78", 180, { agent: "pi", asleep: true, branch: "feat/dark-theme", pullRequest: { ...pull, number: 139, state: "merged" }, lastPrompt: "Add a dark theme" }),
  worktree("99999999", 200),
];

test("times read as how long ago", () => {
  expect([0, 5 * 60_000, 3 * 3_600_000, 50 * 3_600_000].map(ago)).toEqual(["just now", "5m ago", "3h ago", "2d ago"]);
});

test("each session shows its prompt, agent, state and time, with its branch and pull request underneath", () => {
  expect(frame(sessions, { selected: 1 })).toEqual([
    "  Sessions in forge",
    "",
    "    Fix the login redirect                     Claude Code  ● working    5m ago",
    "    fix/login-redirect  #142 open",
    "  ❯ Why does the VM wake twice?                Codex        ● waiting   40m ago",
    "    codex/af841e95",
    "    Add a dark theme                           Pi           ○ asleep     3h ago",
    "    feat/dark-theme  #139 merged",
    "    Untitled                                   OpenCode     ● awake      3h ago",
    "    opencode/99999999",
    "",
    "  ↑↓ move · enter open · type to search · esc cancel",
  ]);
});

test("one agent's list does not say whose each session is", () => {
  const [, , row] = frame([sessions[0]!], {}, { ...every, only: "claude" });
  expect(row).toMatch(/^ {2}❯ Fix the login redirect +● working +5m ago$/);
});

test("on a narrow terminal the agent moves under the prompt, so the state and time stay whole", () => {
  expect(frame(sessions.slice(0, 1), { width: 44 })).toEqual([
    "  Sessions in forge",
    "",
    "  ❯ Fix the login red…  ● working    5m ago",
    "    Claude Code  fix/login-redirect  #142 …",
    "",
    "  ↑↓ · enter · type to search · esc",
  ]);
});

test("control characters in a prompt or a branch do not reach the terminal", () => {
  const odd = worktree("ab12cd34", 5, { branch: "fix/\x1b[2Ja", lastPrompt: "Fix\nthe\x1b]0;title\x07 login\x9b2J" });
  const shown = [...frame([odd]), ...worktreeList(every, [odd], now)];
  expect(shown.join("")).not.toMatch(/\p{Cc}/u);
  expect(shown.join("")).toContain("Fix the ]0;title  login 2J");
});

test("a long prompt gives way, and wide letters keep the columns in line", () => {
  const prompts = ["Rework the way every VM is woken so that two prompts at once wake it only one time", "ログイン後のリダイレクトを直して、テストも追加してください。お願いします。", "Ship it 🚀👩‍💻", "short"];
  const rows = frame(prompts.map((lastPrompt, at) => worktree(`ab12cd3${at}`, 5, { lastPrompt }))).filter((text) => text.includes("ago"));
  expect(rows[0]).toContain("Rework the way every VM is woken so that tw…");
  for (const row of rows) expect(Bun.stringWidth(row)).toBe(Bun.stringWidth(rows[3]!));
  const dots = rows.map((row) => Bun.stringWidth(row.slice(0, row.indexOf("●"))));
  expect(new Set(dots).size).toBe(1);
});

test("a long list scrolls to keep the selected session in view, and lines fit narrow and wide terminals", () => {
  const many = Array.from({ length: 10 }, (_, n) => worktree(`ab12cd3${n}`, n, { agent: "claude", lastPrompt: `prompt ${n} 直して` }));
  const lines = frame(many, { selected: 8, shown: 5, width: 40 });
  expect(lines).toContain("    ↑ 4 more");
  expect(lines).toContain("    ↓ 1 more");
  expect(lines.some((text) => text.includes("❯ prompt 8"))).toBe(true);
  for (const width of [20, 40, 80, 200]) for (const text of frame(many, { width })) expect(Bun.stringWidth(text)).toBeLessThanOrEqual(Math.min(width - 1, 100));
});

test("a search finds the sessions that hold every word, in what the list shows", () => {
  const found = (query: string) => matching(sessions, query, every).map(({ name }) => name);
  expect(found("")).toHaveLength(4);
  expect(found("LOGIN fix")).toEqual(["ab12cd34"]);
  expect(found("claude")).toEqual(["ab12cd34"]);
  expect(found("#139")).toEqual(["ef56ab78"]);
  expect(found("asleep")).toEqual(["ef56ab78"]);
  expect(found("af84")).toEqual(["af841e95"]);
  expect(found("login codex")).toEqual([]);
  expect(frame([], { query: "nope", selected: -1 }).slice(0, 3)).toEqual(["  Sessions in forge", "  / nope", "    No session matches."]);
});

test("keys, also several in one piece, and none from keys the list has no use for", () => {
  expect(keysOf("\x1b[A\x1bOB\r")).toEqual(["up", "down", "open"]);
  expect(keysOf("lo gin\x7f")).toEqual([{ typed: "lo gin" }, "erase"]);
  expect(["\x1b", "\x03"].map(keysOf)).toEqual([["escape"], ["cancel"]]);
  expect(["\x1b[C", "\x1b[1;5A", "\x1b[200~", "\t", "\x01"].flatMap(keysOf)).toEqual([]);
});

test("without a terminal to pick in, the list says how to open one", () => {
  expect(worktreeList(every, sessions, now)).toEqual([
    "Sessions in forge, last used first:",
    "  ab12cd34  Claude Code  fix/login-redirect  #142 open  vm-b593d5 ● working  5m ago  Fix the login redirect",
    "  af841e95  Codex  codex/af841e95  vm-b593d5 ● waiting  40m ago  Why does the VM wake twice?",
    "  ef56ab78  Pi  feat/dark-theme  #139 merged  vm-b593d5 ○ asleep  3h ago  Add a dark theme",
    "  99999999  OpenCode  opencode/99999999  vm-b593d5 ● awake  3h ago  Untitled",
    "Open one with: vb resume <id>",
  ]);
  const own = worktreeList({ ...every, only: "codex" }, [sessions[1]!], now);
  expect(own[1]).not.toContain("Codex");
  expect(own.at(-1)).toBe("Open one with: vb codex resume <id>");
});

/** The picker with these sessions and the first one selected. */
function picker(worktrees: OpenCodeWorktree[]) {
  const input = Object.assign(new EventEmitter(), { isTTY: true, setRawMode() {}, pause() {}, resume() {} });
  let shown = "";
  const checked = Promise.withResolvers<OpenCodeWorktree[]>();
  const out = { isTTY: true, columns: 80, rows: 40, write: (text: string) => (shown += text) };
  const picked = pickWorktree(every, worktrees, checked.promise, out, input as unknown as NodeJS.ReadStream);
  return {
    picked: picked.then((chosen) => chosen && [chosen.name, chosen.agent]),
    /** Answers what is drawn for it. */
    type(keys: string) {
      shown = "";
      input.emit("data", Buffer.from(keys));
      return Bun.stripANSI(shown);
    },
    /** The checked list comes. Answers what is drawn for it. */
    async check(fresh: OpenCodeWorktree[]) {
      shown = "";
      checked.resolve(fresh);
      await Bun.sleep(1);
      return Bun.stripANSI(shown);
    },
    shown: () => shown,
  };
}

test("the list shows what is known at once, and the checked one takes its place with the same session selected", async () => {
  const { picked, type, check, shown } = picker([worktree("ab12cd34", 5), worktree("ef56ab78", 9, { agent: "codex", lastPrompt: "old" })]);
  expect(shown()).toContain("ef56ab78");
  type("\x1b[B");
  expect(await check([worktree("99999999", 1), worktree("ab12cd34", 5), worktree("ef56ab78", 9, { agent: "codex", lastPrompt: "newer" })])).toContain("❯ newer");
  type("\r");
  expect(await picked).toEqual(["ef56ab78", "codex"]);
});

test("typing narrows the list, also the one that comes later, and Esc first clears the search", async () => {
  const { picked, type, check } = picker(sessions);
  expect(type("dark")).toContain("/ dark");
  const narrowed = await check([worktree("77777777", 1, { lastPrompt: "Darker buttons" }), ...sessions]);
  expect(narrowed).toContain("❯ Add a dark theme");
  expect(narrowed).toContain("Darker buttons");
  expect(narrowed).not.toContain("login");
  expect(type("zz")).toContain("No session matches.");
  type("\r\x1b[A\x1b[B");
  expect(type("\x7f\x7f")).toContain("❯ Darker buttons");
  expect(type("\x1b")).toContain("Fix the login redirect");
  // Fast typing and Enter come in one piece.
  type("codex\r");
  expect(await picked).toEqual(["af841e95", "codex"]);
});

test("Esc without a search and Ctrl+C open nothing", async () => {
  for (const keys of ["\x1b", "login\x03"]) {
    const { picked, type } = picker(sessions);
    type(keys);
    expect(await Promise.race([picked, Bun.sleep(50, "still open")])).toBeNull();
  }
});

test("when the selected session turns out to be gone, Enter opens no other until one is chosen", async () => {
  for (const [key, name] of [["\x1b[B", "ef56ab78"], ["\x1b[A", "99999999"]] as const) {
    const { picked, type, check } = picker([worktree("ab12cd34", 5), worktree("ef56ab78", 9)]);
    const shown = await check([worktree("ef56ab78", 9), worktree("99999999", 10)]);
    expect(shown).toContain("ef56ab78");
    expect(shown).not.toContain("❯");
    type("\r");
    type(key);
    type("\r");
    expect(await picked).toEqual([name, "opencode"]);
  }
});

test("when all sessions turn out to be gone, it says so and ends", async () => {
  const { picked, check } = picker([worktree("ab12cd34", 5)]);
  expect(await check([])).toEndWith("No sessions in forge to open again.\n");
  expect(await Promise.race([picked, "still open"])).toBeNull();
});
