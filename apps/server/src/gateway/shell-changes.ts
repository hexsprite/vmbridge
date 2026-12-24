import { isDeepStrictEqual } from "node:util";
import type { Row, Shell, Wire } from "./types.ts";

/** The rows of `after` that `before` lacks or has otherwise. A row the merged shell kept is the same object in both. */
function changedRows(before: Row[] = [], after: Row[] = []) {
  const known = new Map(before.map((row) => [row.id, row]));
  return after.filter((row) => {
    const previous = known.get(row.id);
    return previous !== row && !isDeepStrictEqual(previous, row);
  });
}

function removedIds(before: Row[] = [], after: Row[] = []) {
  const kept = new Set(after.map((row) => row.id));
  return before.filter((row) => !kept.has(row.id)).map((row) => row.id);
}

/**
 * What turns merged shell `before` into `after`, as the items T3's own servers send on `orchestration.subscribeShell`:
 * an archived thread is removed, since clients ask for the archive on its own.
 *
 * T3 clients skip an item unless its sequence is above the last one they applied (`applyShellStreamEvent` in T3's
 * `packages/client-runtime/src/state/shellReducer.ts`), so each item needs its own of the sequences the shell moved on
 * by. Undefined when more rows changed than that, as when a VM connects and reports all its threads: then only the
 * whole shell will do. A `cursor` when none did, since a client waits for the sequence its command was answered with.
 * Only clients that ask for `acceptShellDeltas` know that one.
 */
export function shellChanges(before: Shell, after: Shell): Wire[] | undefined {
  const from = before.snapshotSequence ?? 0;
  const to = after.snapshotSequence ?? 0;
  const changes: Wire[] = [
    ...changedRows(before.projects, after.projects).map((project) => ({ kind: "project.updated", project })),
    ...removedIds(before.projects, after.projects).map((projectId) => ({ kind: "project.removed", projectId })),
    ...changedRows(before.threads, after.threads).map((thread) => ({ kind: "thread.updated", location: "active", thread })),
    ...removedIds(before.threads, after.threads).map((threadId) => ({ kind: "thread.removed", location: "active", threadId })),
  ];
  if (!changes.length && to > from) changes.push({ kind: "cursor" });
  if (changes.length > to - from) return undefined;
  // The last one gets the shell's own sequence, so a client is up to it only once it has them all.
  return changes.map((change, index) => ({ ...change, sequence: to - changes.length + 1 + index }));
}
