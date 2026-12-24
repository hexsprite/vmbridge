// `vmbridge resume` and its like: the list of a repository's sessions to pick one from, last used first. Each is a
// worktree on a VM with the agent it was made for.
import type { LaunchKind, OpenCodeWorktree, PullRequest } from "@vmbridge/contracts";
import { cut, line, oneLine, painter, type Output, type Paint, type Segment, type Tone } from "./launch-view.ts";

/** What the list is of. */
export interface Listed {
  project: string;
  /** Each agent as people know it, such as "Claude Code". */
  labels: Record<LaunchKind, string>;
  /** The agent whose sessions are listed, or null when it is every agent's, which then says whose each one is. */
  only: LaunchKind | null;
}

/** `just now`, `5m ago`, `3h ago`, `2d ago`. */
export function ago(ms: number) {
  const minutes = Math.floor(Math.max(0, ms) / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  return hours < 24 ? `${hours}h ago` : `${Math.floor(hours / 24)}d ago`;
}

const pullTones: Record<PullRequest["state"], Tone> = { open: "success", draft: "muted", merged: "primary", closed: "destructive" };
const pullText = (pull: PullRequest | null) => (pull ? `#${pull.number} ${pull.state}` : "");

/** What a session does now. An awake VM that has not said yet is only awake. */
function stateOf({ asleep, state }: OpenCodeWorktree): Segment {
  if (asleep) return ["faint", "○ asleep"];
  if (state === "working") return ["success", "● working"];
  return state === "waiting" ? ["warning", "● waiting"] : ["muted", "● awake"];
}

const maxWidth = 100;
const untitled = "Untitled";
const pad = (text: string, width: number) => text + " ".repeat(Math.max(0, width - Bun.stringWidth(text)));

/** The sessions in which every word of `query` occurs: in the prompt, the branch, the pull request or what else the list shows. */
export function matching(worktrees: OpenCodeWorktree[], query: string, { labels }: Pick<Listed, "labels">) {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  return worktrees.filter((worktree) => {
    const { lastPrompt, branch, name, agent, vm, pullRequest } = worktree;
    const text = [lastPrompt, branch, name, labels[agent], vm, pullText(pullRequest), stateOf(worktree)[1]].join("\n").toLowerCase();
    return words.every((word) => text.includes(word));
  });
}

/** What the list shows: the sessions that match `query`, with `selected` highlighted, or none when it is -1. */
export interface Frame {
  worktrees: OpenCodeWorktree[];
  selected: number;
  query: string;
  now: number;
  width: number;
  /** How many sessions show at once. The list scrolls past that. */
  shown: number;
}

/** The list's lines, scrolled to keep the selected session in view. */
export function pickerFrame({ project, labels, only }: Listed, { worktrees, selected, query, now, width, shown }: Frame, paint: Paint) {
  const inner = Math.min(width - 1, maxWidth);
  const first = Math.min(Math.max(0, selected - shown + 1), Math.max(0, worktrees.length - shown));
  const visible = worktrees.slice(first, first + shown);
  const lines = [line([["foreground", `  Sessions in ${project}`]], inner, paint), query ? line([["primary", "  / "], ["foreground", query]], inner, paint) : ""];
  if (!worktrees.length) lines.push(line([["faint", "    No session matches."]], inner, paint));
  if (first > 0) lines.push(line([["faint", `    ↑ ${first} more`]], inner, paint));
  // On a narrow terminal the agent goes with the branch, so the prompt keeps enough room to tell the session.
  const narrow = inner < 64;
  const agents = only || narrow ? 0 : Math.max(0, ...visible.map(({ agent }) => labels[agent].length)) + 2;
  const room = Math.max(inner - 4 - agents - 11 - 10, 12);
  for (const [offset, worktree] of visible.entries()) {
    const on = first + offset === selected;
    const [tone, state] = stateOf(worktree);
    const prompt = worktree.lastPrompt === null ? untitled : oneLine(worktree.lastPrompt);
    const title: Segment[] = [
      [on ? "primary" : "faint", on ? "  ❯ " : "    "],
      [on ? "foreground" : "muted", pad(cut(prompt, room), room)],
      ["faint", agents ? `  ${pad(labels[worktree.agent], agents - 2)}` : ""],
      [tone, `  ${pad(state, 9)}`],
      ["muted", `  ${ago(now - Date.parse(worktree.lastUsedAt)).padStart(8)}`],
    ];
    const under: Segment[] = [["faint", narrow && !only ? `    ${labels[worktree.agent]}  ` : "    "], [on ? "muted" : "faint", worktree.branch]];
    if (worktree.pullRequest) under.push(["faint", "  "], [pullTones[worktree.pullRequest.state], pullText(worktree.pullRequest)]);
    lines.push(line(title, inner, paint), line(under, inner, paint));
  }
  const after = worktrees.length - first - shown;
  if (after > 0) lines.push(line([["faint", `    ↓ ${after} more`]], inner, paint));
  lines.push("", line([["faint", narrow ? "  ↑↓ · enter · type to search · esc" : "  ↑↓ move · enter open · type to search · esc cancel"]], inner, paint));
  return lines;
}

type Key = "up" | "down" | "open" | "escape" | "cancel" | "erase" | { typed: string };

/** What was typed in the list, key by key, as fast typing and a paste come in one piece. Other keys mean nothing. */
export function keysOf(data: string): Key[] {
  const named: Record<string, Key> = {
    "\x1b[A": "up",
    "\x1bOA": "up",
    "\x1b[B": "down",
    "\x1bOB": "down",
    "\r": "open",
    "\n": "open",
    "\x1b": "escape",
    "\x03": "cancel",
    "\x7f": "erase",
    "\b": "erase",
  };
  return (data.match(/\x1b(?:\[[\d;?]*[ -~]|O[ -~])|\p{Cc}|\P{Cc}+/gu) ?? []).flatMap((part) => {
    const key = named[part];
    return key ? [key] : /\p{Cc}/u.test(part) ? [] : [{ typed: part }];
  });
}

/** Plain lines for a terminal that can't take keys, with the command to open each. */
export function worktreeList({ project, labels, only }: Listed, worktrees: OpenCodeWorktree[], now: number) {
  return [
    `Sessions in ${project}, last used first:`,
    ...worktrees.map((worktree) => {
      const { name, agent, branch, pullRequest, vm, lastUsedAt, lastPrompt } = worktree;
      const parts = [name, only ? "" : labels[agent], branch, pullText(pullRequest), `${vm} ${stateOf(worktree)[1]}`, ago(now - Date.parse(lastUsedAt)), lastPrompt ?? untitled];
      return `  ${oneLine(parts.filter(Boolean).join("  "))}`;
    }),
    `Open one with: vb ${only ? `${only} ` : ""}resume <id>`,
  ];
}

/**
 * Lets the user pick a session with the keyboard, narrowing the list by typing. Answers it, or null when they cancel.
 * `checked` is the list as it is now, which takes the place of `known` once it comes. When that is empty, this says so
 * and answers null. The list is cleared afterwards, so what runs next starts where it began.
 */
export function pickWorktree(
  listed: Listed,
  known: OpenCodeWorktree[],
  checked?: Promise<OpenCodeWorktree[]>,
  out: Output = process.stdout,
  input: NodeJS.ReadStream = process.stdin,
): Promise<OpenCodeWorktree | null> {
  const paint = painter(out.getColorDepth?.() ?? 1);
  let all = known;
  let query = "";
  let worktrees = all;
  let selected = 0;
  let drawn = 0;
  let open = true;
  const draw = (lines: string[]) => {
    const up = drawn ? `\x1b[${drawn}F` : "";
    out.write(`${up}${lines.map((text) => `\x1b[2K${text}\n`).join("")}\x1b[J`);
    drawn = lines.length;
  };
  // Two lines each, beside the seven around them.
  const shown = () => Math.min(8, Math.max(1, Math.floor(((out.rows || 24) - 7) / 2)));
  const render = () => draw(pickerFrame(listed, { worktrees, selected, query, now: Date.now(), width: out.columns || 80, shown: shown() }, paint));
  const search = (text: string) => {
    query = text;
    worktrees = matching(all, query, listed);
    selected = worktrees.length ? 0 : -1;
  };

  return new Promise((resolve) => {
    const restore = () => out.write("\x1b[?25h");
    const finish = (picked: OpenCodeWorktree | null) => {
      open = false;
      input.off("data", onKeys);
      input.setRawMode?.(false);
      input.pause();
      draw([]);
      restore();
      process.off("exit", restore);
      resolve(picked);
    };
    const onKeys = (chunk: Buffer) => {
      for (const key of keysOf(chunk.toString())) {
        if (key === "cancel" || (key === "escape" && !query)) return finish(null);
        if (key === "open") {
          const chosen = worktrees[selected];
          if (chosen) return finish(chosen);
        } else if (key === "up") selected = selected > 0 ? selected - 1 : worktrees.length - 1;
        else if (key === "down") selected = worktrees.length ? (selected + 1) % worktrees.length : -1;
        else if (key === "escape") search("");
        else if (key === "erase") search([...query].slice(0, -1).join(""));
        else search(query + key.typed);
      }
      render();
    };
    out.write("\x1b[?25l");
    process.on("exit", restore);
    input.setRawMode?.(true);
    input.resume();
    input.on("data", onKeys);
    render();
    void checked?.then(
      (fresh) => {
        if (!open) return;
        if (!fresh.length) {
          finish(null);
          out.write(`No sessions in ${listed.project} to open again.\n`);
          return;
        }
        // The one under the cursor stays there, wherever it is now. When it is gone none is, or an Enter meant for it
        // would open another.
        const chosen = worktrees[selected]?.name;
        all = fresh;
        worktrees = matching(all, query, listed);
        selected = worktrees.findIndex(({ name }) => name === chosen);
        render();
      },
      () => {},
    );
  });
}
