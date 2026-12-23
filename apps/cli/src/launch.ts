// What `vmbridge opencode`, `vmbridge codex` and `vmbridge claude` share: a worktree of this repository on one of VM
// Bridge's VMs with an agent ready in it, the agent's app in this terminal, then tidying up.
import type { AgentKind, OpenCodeLaunchEvent, OpenCodeWorktrees } from "@vmbridge/contracts";
import { launchView, type LaunchView, type Ready } from "./launch-view.ts";
import { ask, type SignIn } from "./sign-in.ts";
import { pickWorktree, worktreeList } from "./worktree-picker.ts";

/** One agent as this terminal opens it. */
export interface TerminalAgent {
  kind: AgentKind;
  /** As people know it, such as "OpenCode". It matches the server's step names. */
  label: string;
  /** Throws when this machine lacks what `run` needs. Runs before anything starts on a VM. */
  check?(): void;
  /** This machine's settings for the agent, which its session on the VM starts with. */
  settings?(root: string): Record<string, unknown>;
  /** Runs the agent's app in this terminal until it closes. Answers its exit code. */
  run(launched: { ready: Ready; session: SignIn; root: string; resumed: boolean }): Promise<number>;
}

function git(args: string[], cwd?: string) {
  const result = Bun.spawnSync(["git", ...args], { cwd, stderr: "pipe" });
  return result.success ? result.stdout.toString().trim() : null;
}

/** This repository's folder, its `origin` and its branch. */
function repository() {
  const root = git(["rev-parse", "--show-toplevel"]);
  if (!root) throw new Error("Run this inside a git repository.");
  const remote = git(["remote", "get-url", "origin"], root);
  if (!remote) throw new Error("This repository has no `origin` remote, so a VM cannot clone it.");
  return { root, remote, branch: git(["branch", "--show-current"], root) || null };
}

/** Reads the launch's JSON lines as they come and shows each on `view`. Answers the ready event. */
async function follow(response: Response, view: LaunchView) {
  const decoder = new TextDecoder();
  let buffer = "";
  try {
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
  } catch (error) {
    view.fail();
    throw error;
  }
}

/**
 * Finds or adds this repository's project, has VM Bridge make a worktree on one of its VMs and start the agent there,
 * then opens the agent in this terminal. The worktree starts from the current branch when origin has it.
 */
export async function launch(agent: TerminalAgent, options: { branch?: string }) {
  const { root, remote, branch } = repository();
  await open(agent, root, { remote, branch: options.branch ?? branch, resume: null });
}

/**
 * Opens one of this repository's worktrees made for this agent again: the one named, or one picked from those VM Bridge
 * noted, last used first. Listing wakes no VM.
 */
export async function resume(agent: TerminalAgent, name: string | undefined) {
  const { root, remote } = repository();
  if (!name) {
    const { response } = await ask(`/api/vmbridge/${agent.kind}?${new URLSearchParams({ remote })}`, { method: "GET" });
    const { project, worktrees } = (await response.json()) as OpenCodeWorktrees;
    if (!project || worktrees.length === 0) {
      return console.log(`No worktrees of ${project ?? "this repository"} to open again. Start one with \`vb ${agent.kind}\`.`);
    }
    if (!process.stdin.isTTY || !process.stdout.isTTY) return console.log(worktreeList(project, worktrees, Date.now()).join("\n"));
    const picked = await pickWorktree(project, worktrees);
    if (!picked) return;
    name = picked;
  }
  await open(agent, root, { remote, branch: null, resume: name });
}

/** Launches the agent on a VM as `body` asks, runs its app here, then tidies the worktree up. */
async function open(agent: TerminalAgent, root: string, body: { remote: string; branch: string | null; resume: string | null }) {
  agent.check?.();
  const path = `/api/vmbridge/${agent.kind}`;
  const { session, response } = await ask(path, { method: "POST", body: JSON.stringify({ ...body, settings: agent.settings?.(root) }) });
  // The steps every launch ends with, shown as waiting until they start. They match the server's step names.
  const starting = `Starting ${agent.label}`;
  const ready = await follow(response, launchView(process.stdout, body.resume ? [starting] : ["Making a worktree", starting]));

  // Ctrl+C belongs to the agent's app. This process stays to tidy up after it, even when pressed once more than needed.
  const ignore = () => {};
  process.on("SIGINT", ignore);
  try {
    process.exitCode = await agent.run({ ready, session, root, resumed: body.resume !== null });
  } finally {
    // VM Bridge answers at once and removes the worktree in the background, unless it holds work.
    await fetch(new URL(path, session.url), {
      method: "DELETE",
      headers: { authorization: `Bearer ${session.token}`, "content-type": "application/json" },
      body: JSON.stringify({ projectId: ready.projectId, vmId: ready.vmId, name: ready.name }),
      signal: AbortSignal.timeout(5_000),
    }).catch(() => {});
    process.off("SIGINT", ignore);
    console.log(`Cleaning up ${ready.branch} in the background. If it has work, \`vb ${agent.kind} resume ${ready.name}\` opens it again.`);
  }
}
