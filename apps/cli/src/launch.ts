// What `vmbridge opencode`, `codex`, `claude`, `pi`, `grok` and `droid` share: a worktree of this repository on one of VM Bridge's
// VMs with an agent ready in it, the agent's app in this terminal, then tidying up.
import type { LaunchKind, OpenCodeLaunchEvent, OpenCodeWorktree, OpenCodeWorktrees } from "@vmbridge/contracts";
import { launchView, oneLine, type LaunchView, type Prompt, type Ready } from "./launch-view.ts";
import { ask, type SignIn } from "./sign-in.ts";
import { pickWorktree, worktreeList } from "./worktree-picker.ts";

/** One agent as this terminal opens it. */
export interface TerminalAgent {
  kind: LaunchKind;
  /** As people know it, such as "OpenCode". It matches the server's step names. */
  label: string;
  /** Whether its first prompt can be written while it gets ready. */
  prompt: Prompt;
  /** Throws when this machine lacks what `run` needs. Runs before anything starts on a VM. */
  check?(): unknown;
  /** This machine's settings for the agent, which its session on the VM starts with. */
  settings?(root: string): Record<string, unknown>;
  /** Called once VM Bridge has taken the launch, for what need not wait for the VM. */
  begin?(session: SignIn): void;
  /**
   * Runs the agent's app in this terminal until it closes. The terminal is the view's until `view.close`, which answers
   * the prompt written there. Answers the app's exit code.
   */
  run(launched: { ready: Ready; session: SignIn; root: string; view: LaunchView }): Promise<number>;
}

export async function git(args: string[]) {
  const child = Bun.spawn(["git", ...args], { stdout: "pipe", stderr: "ignore" });
  const text = await child.stdout.text();
  return (await child.exited) === 0 ? text.trim() : null;
}

/** This repository's folder, its `origin` and its branch. */
export async function repository() {
  const [root, remote, branch] = await Promise.all([
    git(["rev-parse", "--show-toplevel"]),
    git(["remote", "get-url", "origin"]),
    git(["branch", "--show-current"]),
  ]);
  if (!root) throw new Error("Run this inside a git repository.");
  if (!remote) throw new Error("This repository has no `origin` remote, so a VM cannot clone it.");
  return { root, remote, branch: branch || null };
}

/** Reads the launch's JSON lines as they come and shows each on `view`. Answers the ready event. */
async function follow(response: Response, view: LaunchView) {
  const decoder = new TextDecoder();
  let buffer = "";
  for await (const chunk of response.body!) {
    buffer += decoder.decode(chunk, { stream: true });
    for (let end = buffer.indexOf("\n"); end >= 0; end = buffer.indexOf("\n")) {
      const line = buffer.slice(0, end);
      buffer = buffer.slice(end + 1);
      if (!line) continue;
      const event = JSON.parse(line) as OpenCodeLaunchEvent;
      if ("error" in event) throw new Error(event.error);
      if ("ready" in event) {
        view.ready(event.ready);
        return event.ready;
      }
      view.update(event);
    }
  }
  throw new Error("VM Bridge stopped answering before the agent was ready.");
}

/**
 * Finds or adds this repository's project, has VM Bridge make a worktree on one of its VMs and start the agent there,
 * then opens the agent in this terminal. The worktree starts from the current branch when origin has it.
 */
export async function launch(agent: TerminalAgent, options: { branch?: string }) {
  await open(agent, repository(), (branch) => ({ branch: options.branch ?? branch, resume: null }), ["Making a worktree"]);
}

/**
 * Opens one of this repository's sessions again, in the agent it was made for: the one named, or one picked from those
 * VM Bridge noted, last used first. With one agent it is only among that one's. Listing wakes no VM.
 */
export async function resume(agents: TerminalAgent[], name: string | undefined) {
  const only = agents.length === 1 ? agents[0]! : null;
  const found = await repository();
  const again = (agent: TerminalAgent, name: string) => open(agent, Promise.resolve(found), () => ({ branch: null, resume: name }), []);
  if (only && name) return again(only, name);

  const list = async (noted: boolean) => {
    const { response } = await ask(`/api/vmbridge/${only?.kind ?? "worktrees"}?${new URLSearchParams({ remote: found.remote, ...(noted ? { noted: "1" } : {}) })}`, { method: "GET" });
    return (await response.json()) as OpenCodeWorktrees;
  };
  const inItsAgent = ({ agent, name }: Pick<OpenCodeWorktree, "agent" | "name">) => again(only ?? agents.find(({ kind }) => kind === agent)!, name);
  if (name) {
    const named = async (noted: boolean) => (await list(noted)).worktrees.find((worktree) => worktree.name === name);
    const worktree = (await named(true)) ?? (await named(false));
    if (!worktree) throw new Error(`No session ${name} in this repository. \`vb resume\` lists those there are.`);
    return inItsAgent(worktree);
  }

  const interactive = process.stdin.isTTY && process.stdout.isTTY;
  // What VM Bridge noted shows at once. What the VMs and GitHub say about it follows into the open list.
  const checked = list(false);
  checked.catch(() => {});
  let shown = await (interactive ? list(true) : checked);
  if (interactive && !shown.worktrees.length) shown = await checked;
  const { project, worktrees } = shown;
  if (!project || worktrees.length === 0) {
    return console.log(`No sessions in ${project ?? "this repository"} to open again. Start one with \`vb ${only?.kind ?? "claude"}\`.`);
  }
  const labels = Object.fromEntries(agents.map(({ kind, label }) => [kind, label])) as Record<LaunchKind, string>;
  const listed = { project, labels, only: only?.kind ?? null };
  if (!interactive) return console.log(worktreeList(listed, worktrees, Date.now()).join("\n"));
  const picked = await pickWorktree(listed, worktrees, checked.then((fresh) => fresh.worktrees));
  if (picked) await inItsAgent(picked);
}

/** Launches the agent on a VM as `target` says, runs its app here, then tidies the worktree up. */
async function open(
  agent: TerminalAgent,
  repo: ReturnType<typeof repository>,
  target: (branch: string | null) => { branch: string | null; resume: string | null },
  steps: string[],
) {
  const path = `/api/vmbridge/${agent.kind}`;
  // The steps every launch ends with, shown as waiting until they start. They match the server's step names.
  const view = launchView(process.stdout, [...steps, `Starting ${agent.label}`], undefined, agent.prompt);
  const start = async () => {
    const [{ root, remote, branch }] = await Promise.all([repo, agent.check?.()]);
    const { session, response } = await ask(path, { method: "POST", body: JSON.stringify({ remote, ...target(branch), settings: agent.settings?.(root) }) });
    agent.begin?.(session);
    return { root, session, ready: await follow(response, view) };
  };
  const { root, session, ready } = await start().catch((error: unknown) => {
    view.fail();
    throw error;
  });

  // Ctrl+C belongs to the agent's app. This process stays to tidy up after it, even when pressed once more than needed.
  const ignore = () => {};
  process.on("SIGINT", ignore);
  try {
    await view.written();
    process.exitCode = await agent.run({ ready, session, root, view });
  } finally {
    // The terminal is still the view's when the agent never took it, with a prompt that would be lost.
    view.fail();
    // VM Bridge answers at once and removes the worktree in the background, unless it was used.
    await fetch(new URL(path, session.url), {
      method: "DELETE",
      headers: { authorization: `Bearer ${session.token}`, "content-type": "application/json" },
      body: JSON.stringify({ projectId: ready.projectId, vmId: ready.vmId, name: ready.name }),
      signal: AbortSignal.timeout(5_000),
    }).catch(() => {});
    process.off("SIGINT", ignore);
    console.log(oneLine(`Open this session again with \`vb resume ${ready.name}\`. If you never used it, it is removed.`));
  }
}
