import { once } from "node:events";
import { T3Rejected, type Backend } from "../vm/backend.ts";
import { offersHandoff } from "./capabilities.ts";
import type { Hub } from "./hub.ts";
import { isWorking, str, type Projection, type Row, type Wire } from "./types.ts";

interface Link {
  environmentId: string;
  urls: string[];
  access: string;
  status: string;
}

const writable = new Set(["approval-required", "auto-accept-edits", "auto", "full-access"]);

interface Option {
  environmentId: string;
  projectId: string | null;
  projectSelectionRequired?: boolean;
  projectChoices?: { id: string }[];
  reason: string | null;
}

/** Pin both ends of a managed link across awaits, including native recovery. */
function managedLink(hub: Hub, source: Backend, environmentId: string | undefined) {
  const route = () => hub.settings.get("peerRoutes").find((row) => row.source === source.vmId && row.environmentId === environmentId && row.bearerHash);
  const grant = route();
  if (!grant || grant.target === "local") return;
  const valid = (peer: Backend | undefined) => {
    const saved = route();
    return (
      saved?.target === grant.target &&
      saved.port === grant.port &&
      saved.bearerHash === grant.bearerHash &&
      hub.fleet.backend(source.vmId) === source &&
      hub.fleet.backend(grant.target) === peer &&
      hub.nativeConfig(grant.target)?.environment?.environmentId === environmentId &&
      offersHandoff(hub.nativeConfig(source.vmId)) &&
      offersHandoff(hub.nativeConfig(grant.target))
    );
  };
  return { target: grant.target, port: grant.port, valid };
}

async function checkLink(source: Backend, environmentId: string, port: number, signal: AbortSignal) {
  const { links } = await source.call<{ links: Link[] }>("peerLinks.list", {}, 30_000, signal);
  const link = links.find((row) => row.environmentId === environmentId);
  if (!link || link.status !== "reachable" || !writable.has(link.access) || link.urls.length !== 1 || link.urls[0] !== "http://127.0.0.1:" + port) {
    throw new Error("A reachable, writable link to the destination VM is required.");
  }
}

function movable(thread: Row) {
  return !isWorking(thread) && !thread.archivedAt && !thread.deletedAt && (thread.lineage as Wire | undefined)?.relationshipToParent !== "subagent";
}

async function readThread(backend: Backend, threadId: string, signal: AbortSignal) {
  const { thread } = await backend.call<Projection>("orchestration.getThreadProjection", { threadId, fields: [] }, 30_000, signal);
  if (thread?.id !== threadId) throw new Error("Could not verify the thread. Reopen it and try again.");
  return thread;
}

async function repository(backend: Backend, cwd: string, signal: AbortSignal) {
  const refs = await backend.call<{ isRepo: boolean; isAtRepositoryRoot?: boolean; hasPrimaryRemote: boolean }>(
    "vcs.listRefs",
    { cwd, refKind: "local", limit: 1 },
    30_000,
    signal,
  );
  // T3 packs the whole enclosing repository, even when the thread uses just one directory.
  if (!refs.isRepo || !refs.isAtRepositoryRoot) {
    throw new Error("Choose a Git repository root with a commit. T3 cannot transfer a plain folder or just part of a repository.");
  }
  return refs;
}

// T3 persists this fence before import and retries that same import every 30 seconds.
// Never start another handoff or unlock the source while the first reply is uncertain.
async function awaitDeparture(hub: Hub, source: Backend, threadId: string, move: Wire, signal: AbortSignal) {
  if (move.state !== "departing" || move.confirmingImport !== true) return move;
  const deadline = AbortSignal.timeout(40_000);
  const waiting = AbortSignal.any([signal, deadline]);
  while (!waiting.aborted) {
    const row = hub.vmThreads(source.vmId).find((thread) => thread.id === threadId);
    const latest = row?.handoff as Wire | undefined;
    if (latest && latest.handoffId === move.handoffId && (latest.state === "departed" || latest.state === "failed")) return latest;
    await once(hub, "shell", { signal: waiting }).catch(() => {});
  }
  signal.throwIfAborted();
  const latest = (await readThread(source, threadId, signal)).handoff as Wire | undefined;
  if (!latest || latest.handoffId !== move.handoffId) throw new Error("The handoff changed. Reopen the source thread to check its status.");
  return latest;
}

async function verifyImport(peer: Backend, imported: string, projectId: string | undefined, signal: AbortSignal) {
  const landed = await readThread(peer, imported, signal).catch(() => {
    throw new Error("T3 reported a move. Reconnect the destination VM and retry the same move to verify its worktree.");
  });
  const cwd = str(landed.worktreePath);
  if (
    (projectId && landed.projectId !== projectId) ||
    landed.deletedAt ||
    !cwd?.startsWith("/") ||
    landed.historyOrigin !== "v1_import" ||
    !str((landed.linkOrigin as Wire | undefined)?.sessionId)
  ) {
    throw new Error("T3 reported a move, but the imported thread could not be verified. Check the destination project.");
  }
  await repository(peer, cwd, signal);
  return cwd;
}

/** A direct start can lose its reply too. Keep native errors unless this exact destination
 * confirms a completed move. Never reinterpret a refused request card as accepted. */
export async function recoverStart(hub: Hub, source: Backend, payload: Wire, signal: AbortSignal) {
  const { threadId, environmentId, projectId, turnItemId } = payload;
  if (turnItemId || typeof threadId !== "string" || typeof environmentId !== "string") return;
  const grant = managedLink(hub, source, environmentId);
  if (!grant) return;
  const peer = hub.fleet.backend(grant.target);
  const valid = () => !signal.aborted && hub.store.threadVm(threadId) === source.vmId && grant.valid(peer);
  if (!peer || !valid()) return;
  const release = hub.fleet.lease(grant.target);
  try {
    const move = (await readThread(source, threadId, signal)).handoff as Wire | undefined;
    if (!move?.handoffId || move.environmentId !== environmentId || (projectId && move.projectId && move.projectId !== projectId)) return;
    if (move.state !== "departed" && !move.confirmingImport) return;
    await checkLink(source, environmentId, grant.port, signal);
    if (!valid()) return;
    const result = await awaitDeparture(hub, source, threadId, move, signal);
    const imported = str(result.threadId);
    if (!valid() || result.environmentId !== environmentId || result.state !== "departed" || !imported || imported === threadId) return;
    await verifyImport(peer, imported, str(projectId), signal);
    if (valid() && hub.claimImport(imported, grant.target)) return result;
  } finally {
    release();
  }
}

/** A native import creates a new thread and a new worktree, retaining the original
 * transcript and checkout. Never reassign the old ID or copy into an existing folder. */
export async function migrateWorkspace(hub: Hub, source: Backend, destination: string, payload: Wire, signal: AbortSignal, current: () => boolean) {
  const threadId = String(payload.threadId);
  const projectId = str((payload.target as Wire).projectId);
  const owner = source.vmId;
  const original = () => hub.vmThreads(owner).find((row) => row.id === threadId);
  const thread = original();
  const environmentId = str(hub.nativeConfig(destination)?.environment?.environmentId);
  const grant = managedLink(hub, source, environmentId);
  if (!thread || !projectId || !environmentId || grant?.target !== destination || !grant.valid(hub.fleet.backend(destination))) {
    throw new Error("VM Bridge cannot move a thread between VMs without an existing link to its destination.");
  }
  if (!movable(thread)) throw new Error("Only an idle, unarchived parent thread can move between VMs.");
  const sourceRoot = () => str(thread.worktreePath) ?? hub.workspaceRoot(owner, String(thread.projectId));
  const cwdBefore = sourceRoot();
  const root = hub.workspaceRoot(destination, projectId);
  if (!root || root === hub.nativeConfig(destination)?.scratchWorkspaceRoot) {
    throw new Error("Choose a Git project on the destination VM. T3 cannot import files into a shared scratch folder.");
  }
  const release = hub.fleet.lease(destination);
  try {
    // A saved route alone is not an authorization. Check the live link even on retry.
    await checkLink(source, environmentId, grant.port, signal);
    if (!current() || !grant.valid(hub.fleet.backend(destination))) throw new Error("The move was interrupted. Check the link and try again.");
    const peer = await hub.fleet.ensure(destination);
    const check = () => {
      const latest = original();
      if (
        !current() ||
        !grant.valid(peer) ||
        hub.migrationTarget(payload) !== destination ||
        hub.workspaceRoot(destination, projectId) !== root ||
        sourceRoot() !== cwdBefore ||
        !latest ||
        !movable(latest) ||
        latest.projectId !== thread.projectId ||
        latest.worktreePath !== thread.worktreePath
      ) {
        throw new Error("The workspace or link changed. Check the thread and destination before moving.");
      }
    };
    check();
    // The shell may still predate a disconnected request. T3 owns the durable move record.
    const live = await readThread(source, threadId, signal);
    if (!movable(live) || live.projectId !== thread.projectId || live.worktreePath !== thread.worktreePath) {
      throw new Error("The source workspace changed. Reopen the thread and try again.");
    }
    check();
    let moved = live.handoff as Wire | undefined;
    if (!moved || moved.state === "failed") {
      if (!cwdBefore) throw new Error("Restore the source workspace before moving. A conversation alone would leave the files behind.");
      const { options } = await source.call<{ options: Option[] }>("threadHandoff.options", { threadId }, 60_000, signal);
      check();
      const match = options.find((row) => row.environmentId === environmentId);
      const matched = match?.projectId === projectId || match?.projectChoices?.some((choice) => choice.id === projectId);
      const choose = match?.projectId === null && match.projectSelectionRequired && !match.projectChoices?.length;
      if (!matched && !choose) {
        throw new Error((match?.reason ?? "T3 could not match this project.") + " Choose a Git repository with a commit on both VMs.");
      }
      const refs = await repository(source, cwdBefore, signal);
      // Scratch and local projects can lack a repository identity. Only allow an explicit
      // choice for a local repository, never override a mismatched remote or a list of choices.
      if (!matched && refs.hasPrimaryRemote !== false) {
        throw new Error("T3 could not match the remote. Add the same Git repository on the destination VM or choose it in the handoff dialog.");
      }
      check();
      await repository(peer, root, signal);
      check();
      try {
        moved = await source.call<Wire>("threadHandoff.start", { threadId, environmentId, projectId }, 5 * 60_000, signal);
      } catch (error) {
        check();
        const result = (await readThread(source, threadId, signal)).handoff as Wire | undefined;
        if (!result || result.handoffId === moved?.handoffId) {
          if (error instanceof T3Rejected) throw new Error("T3 refused the move. Check the source thread for unfinished work or a link that needs adoption.");
          throw error;
        }
        moved = result;
      }
    }
    check();
    if (moved.environmentId !== environmentId || !moved.handoffId || (moved.projectId && moved.projectId !== projectId)) {
      throw new Error("This thread already has a different handoff. Check its destination before moving.");
    }
    moved = await awaitDeparture(hub, source, threadId, moved, signal);
    check();
    if (moved.state === "failed") throw new Error(str(moved.lastError) ?? "The handoff failed. Reopen the source thread and try again.");
    const imported = str(moved.threadId);
    if (moved.state !== "departed" || !imported || imported === threadId || moved.environmentId !== environmentId) {
      throw new Error("T3 is still confirming this handoff. Keep both VMs linked and retry the same move to check the result.");
    }
    const cwd = await verifyImport(peer, imported, projectId, signal);
    check();
    if (cwd === root || !hub.claimImport(imported, destination)) {
      throw new Error("T3 reported a move, but the new worktree could not be verified. Check the destination thread.");
    }
    return hub.out({ projectId, cwd }, destination);
  } finally {
    release();
  }
}
