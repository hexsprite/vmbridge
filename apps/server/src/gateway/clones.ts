import { primaryVm, type ProjectRow } from "../store.ts";
import { message } from "../fleet.ts";
import type { Hub } from "./hub.ts";
import { projectRoot, repoName } from "./paths.ts";
import { githubName, githubRepository, normalizeRemote } from "./repos.ts";
import { str, type Wire } from "./types.ts";

const canonical = (url: string) => {
  const github = githubName(url);
  return github ? `github.com/${github.toLowerCase()}` : url.replace(/\/+$/, "").replace(/\.git$/, "");
};

/** How long a finished clone stays in the list, as in T3's own server. T3 announces it to each window that finds it there. */
const doneShownMs = 30_000;

/**
 * Projects VM Bridge knows, and T3's clone flow for adding one. "Cloning" a project places it on
 * a VM: create or reuse the VM, clone the repository there, and register it with that VM's T3.
 */
export class Clones {
  private readonly snapshots = new Map<string, Wire>();
  private readonly running = new Map<string, { controller: AbortController; committed: boolean }>();
  private readonly jobs = new Set<Promise<void>>();

  constructor(private readonly hub: Hub) {
    for (const snapshot of hub.store.clones<Wire>()) {
      const projectId = String(snapshot.projectId);
      // A clone cut short by a restart is reported failed, so T3 offers a retry.
      if (snapshot.phase === "running") {
        const project = hub.store.project(projectId);
        const done = Boolean(project && primaryVm(project)?.checkoutPath);
        const ended = {
          ...snapshot,
          phase: done ? "done" : "failed",
          error: done ? null : "VM Bridge restarted during the clone. Retry to finish it.",
          endedAt: new Date().toISOString(),
          sequence: Number(snapshot.sequence) + 1,
        };
        this.snapshots.set(projectId, ended);
        if (done) this.forgetDone(projectId, ended);
      } else if (snapshot.phase === "done") {
        // Saved by a version that kept finished clones.
        hub.store.deleteClone(projectId);
      } else this.snapshots.set(projectId, snapshot);
    }
  }

  /** Forgets a finished clone: the saved one now, and the listed one once open windows had time to announce it. */
  private forgetDone(projectId: string, snapshot: Wire) {
    this.hub.store.deleteClone(projectId);
    setTimeout(() => {
      // The project may be cloning again.
      if (this.snapshots.get(projectId) !== snapshot) return;
      this.snapshots.delete(projectId);
      this.hub.emit("clones");
    }, doneShownMs).unref?.();
  }

  list() {
    return [...this.snapshots.values()];
  }

  /** A new thread must not queue another placement behind a clone that may be cancelled. */
  requireReady(projectId: string) {
    const snapshot = this.snapshots.get(projectId);
    if (!snapshot || snapshot.phase === "done") return;
    if (snapshot.phase === "running") throw new Error("The repository is still being cloned.");
    throw new Error("The repository was not cloned. Retry the clone first.");
  }

  /** The project for a remote, if there is one. */
  find(reference: string): ProjectRow | null {
    const url = canonical(normalizeRemote(reference));
    return this.hub.store.projects().find((project) => canonical(project.url) === url) ?? null;
  }

  /** Adds a project for a remote, or returns the existing one. */
  add(reference: string, options: { branch?: string | null; title?: string; id?: string } = {}): ProjectRow {
    const url = normalizeRemote(reference);
    const existing = this.find(url);
    if (existing) return existing;
    if (options.branch && (!/^[\w./-]+$/.test(options.branch) || options.branch.startsWith("-") || options.branch.includes(".."))) {
      throw new Error("That is not a valid branch name.");
    }
    const id = options.id && /^[\w-]{1,128}$/.test(options.id) ? options.id : crypto.randomUUID();
    const project = {
      id,
      url,
      branch: options.branch ?? null,
      title: options.title?.trim() || repoName(url),
      createdAt: Date.now(),
    };
    this.hub.store.insertProject(project);
    this.hub.fleet.emit("changed");
    this.hub.emit("shell");
    return { ...project, vms: [] };
  }

  private checkout(project: ProjectRow) {
    const name = githubName(project.url);
    return {
      projectId: project.id,
      remoteUrl: project.url,
      repository: name ? githubRepository(name) : null,
      destinationPath: projectRoot(project),
    };
  }

  /** T3 `projectClone.start`. */
  start(input: Wire) {
    const reference = str(input.remoteUrl)?.trim() || str(input.repository) || "";
    const project = this.add(reference, { title: str(input.title), id: str(input.projectId) });
    const { destinationPath, ...result } = this.checkout(project);
    if (!this.running.has(project.id)) this.run(project);
    return { ...result, cwd: destinationPath };
  }

  cancel(projectId: string) {
    const attempt = this.running.get(projectId);
    if (!attempt || attempt.committed) return false;
    attempt.controller.abort();
    return true;
  }

  /** T3 `projectClone.retry`. */
  retry(projectId: string) {
    const project = this.hub.store.project(projectId);
    const phase = this.snapshots.get(projectId)?.phase;
    if (!project || this.running.has(projectId) || (phase !== "failed" && phase !== "cancelled")) return false;
    this.run(project);
    return true;
  }

  /** T3 `project.delete` for a project VM Bridge placed: removes it everywhere (see `Hub.removeProject`), clone and all. */
  async remove(project: ProjectRow, mutation: Wire): Promise<Wire> {
    if (this.running.has(project.id)) throw new Error("This repository is still being added. Remove it once that ends.");
    const removed = await this.hub.removeProject(project, mutation);
    this.snapshots.delete(project.id);
    this.hub.emit("clones");
    return removed;
  }

  private run(project: ProjectRow) {
    const previous = this.snapshots.get(project.id);
    let snapshot: Wire = {
      ...this.checkout(project),
      phase: "running",
      stage: "connecting",
      percent: null,
      detail: null,
      error: null,
      startedAt: new Date().toISOString(),
      endedAt: null,
      sequence: Number(previous?.sequence ?? -1) + 1,
    };
    const attempt = { controller: new AbortController(), committed: false };
    const { signal } = attempt.controller;
    this.running.set(project.id, attempt);
    const publish = (next?: Wire) => {
      // A cancelled placement may finish after a retry or project removal.
      if (this.running.get(project.id) !== attempt) return;
      if (next) snapshot = { ...snapshot, ...next, sequence: Number(snapshot.sequence) + 1 };
      if (snapshot.phase !== "running") this.running.delete(project.id);
      this.snapshots.set(project.id, snapshot);
      if (snapshot.phase === "done") this.forgetDone(project.id, snapshot);
      else this.hub.store.saveClone(project.id, snapshot);
      this.hub.emit("clones");
    };
    signal.addEventListener("abort", () => publish({ phase: "cancelled", detail: null, endedAt: new Date().toISOString() }), { once: true });
    publish();
    const job = this.hub.fleet
      .place(project.id, (detail) => publish({ detail }), {
        signal,
        onCommit: () => {
          attempt.committed = true;
        },
      })
      .then(
        () => publish({ phase: "done", stage: "checkout", percent: 100, detail: null, endedAt: new Date().toISOString() }),
        (error) => publish({ phase: "failed", error: message(error).slice(0, 1000), endedAt: new Date().toISOString() }),
      )
      .finally(() => this.jobs.delete(job));
    this.jobs.add(job);
  }

  settle() {
    return Promise.all(this.jobs);
  }
}
