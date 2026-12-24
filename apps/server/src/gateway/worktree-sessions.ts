// What VM Bridge notes of the worktrees agents were started in, for `vmbridge resume`, kept in line with their VMs.
import { launchKinds } from "@vmbridge/contracts";
import type { Fleet } from "../fleet.ts";
import type { Store } from "../store.ts";
import type { SessionState } from "../vm/terminal-programs.ts";
import { promptText } from "./opencode.ts";

/** The agent an unnoted worktree was made for, from the branch it started on. Undefined once an agent switched it away. */
export const madeFor = (name: string, branch: string) => launchKinds.find((agent) => branch === `${agent}/${name}`);

/**
 * Brings what VM Bridge noted of a project's worktrees in line with its awake VMs, or the one given: every worktree on
 * one is listed, even one VM Bridge never noted or forgot, and one whose folder is gone is not. Each gets the last prompt
 * sent there, or is marked unused. Sleeping VMs are not woken for it. What the agents do now goes in `states`, by
 * worktree, as soon as a VM says.
 */
export async function syncWorktrees(store: Store, fleet: Pick<Fleet, "worktreesOn" | "sessionsOn" | "unsavedOn">, projectId: string, { only, states }: { only?: string; states?: Map<string, SessionState> } = {}) {
  const started = Date.now();
  const project = store.project(projectId);
  if (!project) return;
  const sync = async (vmId: string) => {
    const found = await fleet.worktreesOn(vmId, projectId);
    if (!found) return;
    const noted = store.openCodeWorktrees(projectId);
    for (const worktree of found) {
      const row = noted.find((entry) => entry.name === worktree.name);
      // One whose branch does not say counts as OpenCode's.
      if (!row) store.addOpenCodeWorktree({ projectId, vmId, agent: madeFor(worktree.name, worktree.branch) ?? "opencode", name: worktree.name, branch: worktree.branch, base: null }, worktree.changedAt);
      else if (row.vmId === vmId && row.branch !== worktree.branch) store.setOpenCodeWorktreeBranch(projectId, worktree.name, worktree.branch);
    }
    // Not one made while this looked: it was not there to be found yet.
    for (const row of noted) {
      if (row.vmId === vmId && row.createdAt < started && !found.some((worktree) => worktree.name === row.name)) store.removeOpenCodeWorktree(projectId, row.name);
    }

    const rows = store.openCodeWorktrees(projectId).filter((row) => row.vmId === vmId && found.some((worktree) => worktree.name === row.name));
    const prompted = (row: (typeof rows)[number]) => row.sessionId !== null || row.lastPrompt !== null;
    const lookingForWork = fleet.unsavedOn(vmId, projectId, rows.filter((row) => !prompted(row))).catch(() => null);
    const sessions = await fleet.sessionsOn(vmId, projectId, rows);
    for (const [name, { state, prompt }] of sessions) {
      states?.set(name, state);
      if (prompt) store.noteOpenCodeWorktree(projectId, name, { prompt: { text: promptText({ text: prompt.text }), at: prompt.at }, unused: false });
    }
    const unsaved = await lookingForWork;
    for (const row of rows) {
      const session = sessions.get(row.name);
      if (session?.prompt) continue;
      // Codex's and OpenCode's prompts are noted only in worktrees VM Bridge made itself, which have a base.
      const silent = !prompted(row) && (session?.prompt === null || (session !== undefined && row.base !== null));
      const unused = silent && session?.state === "waiting" && unsaved !== null && !unsaved.has(row.name);
      // A prompt sent while the VM was asked is newer than its answer.
      const now = store.openCodeWorktrees(projectId).find((entry) => entry.name === row.name);
      if (now && !prompted(now) && now.lastUsedAt === row.lastUsedAt) store.noteOpenCodeWorktree(projectId, row.name, { prompt: null, unused });
    }
  };
  await Promise.all(project.vms.filter(({ vmId }) => !only || vmId === only).map(({ vmId }) => sync(vmId).catch(() => {})));
}
