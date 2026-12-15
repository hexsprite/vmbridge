import type { Backend } from "../vm/backend.ts";
import { offersHandoff } from "./capabilities.ts";
import type { Hub } from "./hub.ts";
import { isWorking, str, type Projection, type Wire } from "./types.ts";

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
  projectChoices?: { id: string }[];
  reason: string | null;
}

/** A native import creates a new thread and a new worktree, retaining the original
 * transcript and checkout. Never reassign the old ID or copy into an existing folder. */
export async function migrateWorkspace(hub: Hub, source: Backend, destination: string, payload: Wire, signal: AbortSignal, current: () => boolean) {
  const threadId = String(payload.threadId);
  const projectId = str((payload.target as Wire).projectId);
  const owner = source.vmId;
  const thread = hub.vmThreads(owner).find((row) => row.id === threadId);
  const environmentId = str(hub.nativeConfig(destination)?.environment?.environmentId);
  const route = () =>
    hub.settings.get("peerRoutes").find((row) => row.source === owner && row.target === destination && row.environmentId === environmentId && row.bearerHash);
  const grant = route();
  if (!thread || !projectId || !environmentId || !grant || !offersHandoff(hub.nativeConfig(destination))) {
    throw new Error("VM Bridge cannot move a thread between VMs without an existing link to its destination.");
  }
  if (isWorking(thread) || thread.archivedAt || (thread.lineage as Wire | undefined)?.relationshipToParent === "subagent") {
    throw new Error("Only an idle, unarchived parent thread can move between VMs.");
  }
  const release = hub.fleet.lease(destination);
  try {
    // A saved route alone is not an authorization. Confirm the source's live link
    // and the native repository match before sending any conversation or files.
    const { links } = await source.call<{ links: Link[] }>("peerLinks.list", {}, 30_000, signal);
    const link = links.find((row) => row.environmentId === environmentId);
    if (!link || link.status !== "reachable" || !writable.has(link.access) || link.urls.length !== 1 || link.urls[0] !== "http://127.0.0.1:" + grant.port) {
      throw new Error("A reachable, writable link to the destination VM is required.");
    }
    if (!current()) throw new Error("The move was interrupted.");
    const { options } = await source.call<{ options: Option[] }>("threadHandoff.options", { threadId }, 60_000, signal);
    const match = options.find((row) => row.environmentId === environmentId);
    if (match?.projectId !== projectId && !match?.projectChoices?.some((choice) => choice.id === projectId)) {
      throw new Error(match?.reason ?? "The destination must hold the same Git repository.");
    }
    const peer = hub.fleet.backend(destination);
    const latest = hub.vmThreads(owner).find((row) => row.id === threadId);
    if (
      !peer ||
      !current() ||
      route()?.bearerHash !== grant.bearerHash ||
      hub.nativeConfig(destination)?.environment?.environmentId !== environmentId ||
      hub.migrationTarget(payload) !== destination ||
      !offersHandoff(hub.nativeConfig(destination)) ||
      !offersHandoff(hub.nativeConfig(owner)) ||
      !latest ||
      latest.projectId !== thread.projectId ||
      latest.worktreePath !== thread.worktreePath
    ) {
      throw new Error("The workspace or link changed. Check the thread and destination before moving.");
    }
    const moved = await source.call<Wire>("threadHandoff.start", { threadId, environmentId, projectId }, 5 * 60_000, signal);
    const imported = str(moved.threadId);
    if (moved.state !== "departed" || !imported || moved.environmentId !== environmentId) {
      throw new Error("The move has not been confirmed. Check the thread's handoff status.");
    }
    // The destination shell can lag the source's reply. Read back the imported
    // thread from that VM before claiming it or returning its actual directory.
    const landed =
      hub.vmThreads(destination).find((row) => row.id === imported) ??
      (await peer.call<Projection>("orchestration.getThreadProjection", { threadId: imported, fields: [] }, 30_000, signal)).thread;
    const cwd = str(landed?.worktreePath);
    if (landed?.id !== imported || landed.projectId !== projectId || !cwd || !hub.store.claimThread(imported, destination)) {
      throw new Error("T3 reported a move, but the new worktree could not be verified. Check the destination thread.");
    }
    return hub.out({ projectId, cwd }, destination);
  } finally {
    release();
  }
}
