import { createHash } from "node:crypto";
import { EventEmitter, once } from "node:events";
import type { AgentFeedbackMode, VmStats } from "@vmbridge/contracts";
import { median } from "../analytics.ts";
import type { Budget } from "../budget.ts";
import { providers, sizeOf } from "../providers/index.ts";
import { mayBeAwake, message, NotTrusted, type Fleet } from "../fleet.ts";
import { modelName } from "../model-name.ts";
import { mayHold, type VmLoad } from "../placement.ts";
import { isFree } from "../pricing.ts";
import { unsavedWork } from "../vm/unsaved.ts";
import type { Settings } from "../settings.ts";
import { sleep } from "../runtime.ts";
import { primaryVm, type ProjectRow, type Store, type VmRow } from "../store.ts";
import { finishedCheck, type Traffic } from "../traffic.ts";
import { T3Rejected, type Backend, type Frame } from "../vm/backend.ts";
import { needMemoryPath } from "../vm/memory-skill.ts";
import type { Stats } from "../vm/stats.ts";
import { defaultAgents, pendingAgent, presentAgent, type AgentReport } from "./agents.ts";
import { Attachments, maxUploadBytes } from "./attachments.ts";
import { offersHandoff, relayedCapabilities } from "./capabilities.ts";
import { hasSettings, mergeSettings, refusedSettings } from "./fleet-settings.ts";
import type { FileTrees, Worktree } from "./files.ts";
import { applyHeldCommand, nextTurnCommandTypes } from "./held.ts";
import { ProjectIcons } from "./icons.ts";
import { KeptImages } from "./kept-images.ts";
import { resolveKeybindings, type KeybindingRule, type ResolvedKeybinding } from "./keybindings.ts";
import { mcpServers } from "./mcp-gateway.ts";
import { PreviewProfiles } from "./preview-profiles.ts";
import { tunnelScope } from "./preview.ts";
import { supported as supportsInbound } from "./peer-target.ts";
import { isPathKey, projectForPath, projectRoot, translate, vmForPath, within, type Environments } from "./paths.ts";
import { repositoryIdentity } from "./repos.ts";
import { threadStamp } from "./saved.ts";
import { hookPrefix, Webhooks } from "./webhooks.ts";
import { syncWorktrees } from "./worktree-sessions.ts";
import {
  hasLiveWork,
  inBackground,
  mainThreads,
  isWorking,
  pendingTasks,
  str,
  threadsOf,
  type Projection,
  type ProviderEntry,
  type Row,
  type ScheduledTasks,
  type ServerConfig,
  type Shell,
  type ShellItem,
  type Wire,
} from "./types.ts";

type HubEvents = {
  shell: [];
  /** A VM reported a thread, with the row it last reported for it. Not for a VM's first report, which has only old news. */
  thread: [vmId: string, thread: Row, before: Row | undefined];
  config: [];
  scheduledTasks: [];
  clones: [];
  /** Worktree setup progress changed for a thread. */
  setup: [threadId: string];
  /** The "waking the VM" notice changed for a VM's threads. */
  wake: [vmId: string];
  /** A project's placement progressed (VM creation, clone). */
  placement: [projectId: string, detail: string];
  awake: [vmId: string];
  offline: [vmId: string];
  close: [];
};

export const bridgeScopes = [
  "orchestration:read",
  "orchestration:operate",
  "filesystem:read",
  "filesystem:write",
  "source-control:write",
  "access:read",
  "providers:manage",
  // Shortcuts and the settings in `fleetSettingKeys` are saved by VM Bridge. It refuses the rest by name.
  "settings:write",
  // T3 clients show agents' browser tabs only with this scope. VM Bridge forwards what that takes, see `Rpc`.
  "preview:operate",
  // T3 clients attach to a terminal only with `terminal:operate`, and list or observe them with `terminal:read`.
  // VM Bridge answers both on the thread's VM, see `Terminals`.
  "terminal:read",
  "terminal:operate",
];

export const bridgeAuth = {
  policy: "remote-reachable",
  bootstrapMethods: ["one-time-token"],
  sessionMethods: ["bearer-access-token"],
  sessionCookieName: "vmbridge_t3_session",
};

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

/** How long a thread just placed on a VM counts toward its load before T3 lists it. */
const launchGraceMs = 2 * 60_000;

/** How long a request naming a thread no VM has reported yet waits for one to report it. */
const unseenThreadWaitMs = 5_000;

/** A VM with an automation sleeps like any other, and wakes this long before the automation runs. */
const scheduleLeadMs = 2 * 60_000;

/** Saving the threads a VM changed while VM Bridge was not looking, once it connects, runs in the background. */
const connectSaveMs = 5 * 60_000;

/** A stored attachment's ID (T3's `ATTACHMENT_ID_PATTERN`): its thread's segment, a UUID, and maybe an extension. */
const attachmentSegment = /^([a-z0-9_]+(?:-[a-z0-9_]+)*)-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?:-[a-z0-9]{1,10})?$/i;

/** When a VM's T3 last checked an agent. */
const checkedAt = (entry: ProviderEntry) => Date.parse(str(entry.checkedAt) ?? "") || 0;

const attachmentThreadSegment = (threadId: string) =>
  threadId
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^[-_]+|[-_]+$/g, "")
    .slice(0, 80)
    .replace(/[-_]+$/g, "");

/** T3 requests that make a project with no remote, which VM Bridge sends to the home VM (see `Hub.homeVm`). */
const homeMethods = new Set(["projects.ensureScratch", "projects.createNew"]);

/** Project settings T3 acts on in each VM, which every VM holding a repository takes from its primary VM. */
const sharedProjectSettings = ["title", "defaultModelSelection", "defaultThreadEnvMode", "autoPull", "scripts", "trackedFolders"];

/** The local branch a launch starts its worktree from. One taken from origin is on every VM. */
function launchBranch(strategy: unknown): string | undefined {
  const value = (strategy ?? {}) as Wire;
  if (value.type === "worktree" && !value.startFromOrigin) return str(value.baseRef);
  if (value.type === "root") return str(value.branch);
  return undefined;
}

/**
 * Everything T3 clients see: one merged shell, one config, and routing from each request to the
 * VM that owns it. Caches what every VM last reported so sleeping VMs keep their threads visible.
 */
export class Hub extends EventEmitter<HubEvents> {
  /** Whether an awake VM waits for a task on a linked machine that only it can follow (see `LinkedTasks`). */
  awaitsLinked: (vmId: string, threads: Row[]) => boolean = () => false;
  inboundChannel?: (backend: Backend, environmentId: string) => Promise<import("../bun/peer-channel.ts").PeerFetch>;
  /** Each VM's shell as it last reported it. */
  private readonly reported: Map<string, Shell>;
  /** `reported` with the thread commands each VM has not shown yet laid over it: what clients see. */
  private readonly shells = new Map<string, Shell>();
  /** Held commands a VM accepted, by command ID, with the sequence its shell shows them at. */
  private readonly answered = new Map<string, number>();
  /** VMs being sent their held commands, so each gets them one at a time and in order. */
  private readonly replaying = new Map<string, Promise<void>>();
  private readonly configs: Map<string, ServerConfig>;
  private readonly schedules: Map<string, ScheduledTasks>;
  private readonly scheduledStarts = new Map<string, { at: number; failures: number; running: boolean }>();
  /** VMs being moved to a new machine (see `moveVm`). */
  private readonly moving = new Set<string>();
  /** Readings `recordMemory` already noted. */
  private readonly countedStats = new WeakSet<VmStats>();
  private readonly setupProgress = new Map<string, Wire>();
  /** The agent feedback mode each connected VM's T3 last reported or was sent. */
  private readonly feedbackModes = new Map<string, unknown>();
  /** Threads placed on a VM without room or on another provider than usual, with the notice their setup shows. */
  private readonly busyNotices = new Map<string, string>();
  /** Top-level threads placed on a VM, by thread ID, counted toward its load until T3 lists them. */
  private readonly launches = new Map<string, { vmId: string; at: number }>();
  /** The notice a VM's threads show from the start of its wake until it connects, or after the wake failed until the next. */
  private readonly wakeNotices = new Map<string, WakeNotice>();
  /** Next-turn settings a VM refused, by thread and command type, until the thread's next message or a newer one accepted. */
  private readonly refusedSettings = new Map<string, Set<string>>();
  /** Each VM's latest T3 settings send, which the next waits for. */
  private readonly settingsSends = new Map<string, Promise<void>>();
  /** VMs whose latest T3 settings send failed, which the next sends to again whatever they report. */
  private readonly unsureSettings = new Set<string>();
  private readonly projectionRefreshes = new Map<string, ReturnType<typeof setTimeout>>();
  /**
   * Per device and thread, the VM and the newest sequence VM Bridge passed the device from that VM while it was awake.
   * A device holding the thread only from there resumes its stream after that sequence instead of loading the whole
   * thread again. One shown the saved copy since cannot: the copy's sequence is not the thread's.
   */
  private readonly liveThreads = new Map<string, { vmId: string; sequence: number }>();
  /** The most saving a VM's changed threads may add to putting it to sleep. What is not saved by then keeps its last copy. */
  sleepSaveMs = 15_000;
  /** Fleet-wide agent updates T3 started, by agent instance. */
  private readonly agentUpdates = new Map<string, Wire>();
  /** VMs an agent update woke, so they go back to sleep after it, even when updates overlap. */
  private readonly wokenForUpdate = new Set<string>();
  /** The release `updateForModels` last installed or tried to, by VM and agent instance, so each is tried once. */
  private readonly triedReleases = new Map<string, string>();
  /** Connected VMs that did not answer the last idle check. */
  private readonly unanswered = new Set<string>();
  /**
   * For each VM made for one thread, whether it was looked at since its thread was archived (see `deleteFinished`), so
   * none that has to stay is woken for it again.
   */
  private readonly looked = new Map<string, boolean>();
  /** Models' names, by agent instance and model ID (see `learnModels`). */
  private readonly modelNames = new Map<string, string>();
  /** Threads a VM reported that belong to another VM, logged once each. */
  private readonly refusedClaims = new Set<string>();
  /** The merged shell as last built, with what it was built from (see `shell`). */
  private merged?: { sequence: number; projects: readonly ProjectRow[]; sources: ShellSource[]; shell: Shell };
  /**
   * Per VM, its thread rows as clients see them, by the rows it reported, while the paths they were translated with
   * hold. Keyed weakly: a row the VM no longer lists is dropped with it.
   */
  private readonly clientRows = new Map<string, { projects: readonly ProjectRow[]; environments: string; rows: WeakMap<Row, Row> }>();
  /** Visible rows by owner and thread ID, including archived threads and pending edits. */
  private readonly threadIndex = new Map<string, Map<string, Row>>();
  private sequence: number;
  /** Uploads waiting for the message that sends them. */
  readonly attachments: Attachments;
  readonly previewProfiles = new PreviewProfiles(this);
  /** Each project's logo, kept for while its VMs sleep. */
  readonly icons: ProjectIcons;
  /** Images threads show, kept for while their VMs sleep. */
  readonly images: KeptImages;
  readonly webhooks: Webhooks;

  constructor(
    readonly store: Store,
    readonly settings: Settings,
    readonly fleet: Fleet,
    readonly traffic: Traffic,
    private readonly stats: Pick<Stats, "get" | "lastDisk">,
    private readonly budget?: Pick<Budget, "allowsEarlyWake" | "notice" | "refusal">,
    /** Where each worktree's files are kept as its VM goes to sleep, for the "@" menu. */
    private readonly files?: Pick<FileTrees, "capture">,
  ) {
    super();
    this.setMaxListeners(0);
    this.attachments = new Attachments(store.db);
    this.icons = new ProjectIcons(store.db);
    this.images = new KeptImages(store.db);
    this.reported = new Map([...store.snapshots<Shell>("shell")].map(([vmId, shell]) => [vmId, this.owned(vmId, shell)]));
    for (const vmId of this.reported.keys()) this.overlay(vmId);
    this.configs = store.snapshots<ServerConfig>("config");
    const fallback = settings.get("fallbackConfig");
    if (fallback && !this.configs.size) this.configs.set(fallback.vmId, fallback.config);
    // Each agent's latest report last, whichever VM it is from, so its names win.
    this.learnModels([...this.configs.values()].flatMap((config) => config.providers ?? []).sort((a, b) => checkedAt(a) - checkedAt(b)));
    this.schedules = store.schedules();
    this.webhooks = new Webhooks(this);
    this.sequence = settings.get("shellSequence");
    fleet.onConnect = (vmId, backend) => this.attach(vmId, backend);
    fleet.load = (vm) => this.load(vm);
    fleet.on("waking", (vmId, fromSleep) => this.showWake(vmId, fromSleep));
    fleet.on("wakeFailed", (vmId, reason) => this.showWakeFailed(vmId, reason));
    fleet.on("distrusted", (vmId) => this.showWakeFailed(vmId, new NotTrusted(store.vm(vmId)?.name ?? "This VM").message));
    fleet.on("awake", (vmId) => {
      if (this.wakeNotices.delete(vmId)) this.emit("wake", vmId);
      this.emit("awake", vmId);
      // A save while the VM connected reached neither it (not yet awake) nor the mode it was sent.
      const backend = fleet.backend(vmId);
      if (backend) void this.previewProfiles.send(backend).catch(() => {});
      if (backend && this.feedbackModes.get(vmId) !== settings.get("agentFeedback")) void this.applyAgentFeedback(vmId, backend);
      if (backend) void this.applyFleetSettings(vmId, backend);
      void this.replayHeld(vmId);
    });
    fleet.on("reclaiming", (vmId) => void this.saveBeforeReclaim(vmId));
    fleet.on("wantsMemory", (vmId) => void this.addMemory(vmId));
    fleet.on("offline", (vmId) => {
      this.unanswered.delete(vmId);
      if (!store.vm(vmId)) this.forget(vmId);
      this.emit("offline", vmId);
      this.emit("config");
    });
  }

  projects(): readonly ProjectRow[] {
    return this.store.projects();
  }

  /**
   * The VM for threads without a project and new projects: the oldest VM with a T3 config. They have no remote to
   * clone on another VM, so they stay on this one, and `config` gives clients its folders for them. Undefined until a
   * VM has reported a config.
   */
  homeVm(): string | undefined {
    return this.workspaceHosts().find((vm) => !vm.own)?.id;
  }

  /** Whether new work of a project, or of none, may go on a VM (see `mayHold` in placement.ts). */
  mayHold(project: Pick<ProjectRow, "url"> | null | undefined, vmId: string) {
    return mayHold(this.settings.get("repoRules"), project?.url, this.store.vmOwn(vmId));
  }

  private workspaceHosts() {
    const temporary = this.settings.get("temporaryVms");
    return this.store.vms().filter((vm) => vm.state !== "gone" && vm.distrustedAt === null && this.configs.has(vm.id) && !(vm.id in temporary));
  }

  /** Only the home VM creates projects from scratch threads. Any VM can own a workspace being moved. */
  private workspaceCapabilities() {
    const support = this.workspaceHosts().map((vm) => this.configs.get(vm.id)?.environment?.capabilities as Wire | undefined);
    return {
      threadProjectFromScratch: support[0]?.threadProjectFromScratch === true,
      threadWorkspaceMoves: support.length > 0 && support.every((caps) => caps?.threadWorkspaceMoves === true),
    };
  }

  out(value: unknown, vmId: string) {
    return translate(value, vmId, "out", this.projects(), this.environments(vmId));
  }

  into<T>(value: T, vmId: string): T {
    return translate(value, vmId, "in", this.projects(), this.environments(vmId)) as T;
  }

  /** The VM's own environment ID, from its last config, and VM Bridge's, which clients know. */
  private environments(vmId: string): Environments | undefined {
    const vm = str(this.configs.get(vmId)?.environment?.environmentId);
    if (!vm) return;
    return {
      vm,
      client: this.settings.get("bridgeId"),
      localThread: (environmentId, threadId) => {
        const owner = this.store.threadVm(threadId);
        return !!owner && this.configs.get(owner)?.environment?.environmentId === environmentId && this.store.vmState(owner) !== "gone";
      },
    };
  }

  private bump() {
    this.sequence++;
    this.settings.set("shellSequence", this.sequence);
  }

  /** Called by the fleet when a VM's T3 server connects: read its config and follow its streams. */
  private async attach(vmId: string, backend: Backend) {
    const config = await backend.call<ServerConfig>("server.getConfig", {});
    if (config.environment?.orchestrationProtocolVersion !== 2) throw new Error("The VM's T3 server changed protocol.");
    const fallback = this.settings.get("fallbackConfig");
    if (fallback) {
      this.configs.delete(fallback.vmId);
      this.settings.set("fallbackConfig", null);
    }
    this.configs.set(vmId, config);
    this.learnModels(config.providers);
    this.store.saveSnapshot(vmId, "config", config);
    this.feedbackModes.set(vmId, (config.settings?.agentFeedback as Wire | undefined)?.mode);
    // Before the VM counts as awake, so the turns that woke it already use the mode.
    if (this.feedbackModes.get(vmId) !== this.settings.get("agentFeedback")) await this.applyAgentFeedback(vmId, backend);
    await this.applyFleetSettings(vmId, backend);
    await this.previewProfiles.clearPending(vmId, backend);

    backend.request(
      "subscribeServerConfig",
      { providerCatalogsOnDemand: false, providerCatalogDigests: false, providerStatusDeltas: false },
      (frame) => {
        for (const event of chunks(frame)) {
          const current = this.configs.get(vmId);
          if (event.type === "snapshot") {
            const config = event.config as ServerConfig;
            this.configs.set(vmId, config);
            this.learnModels(config.providers);
          } else if (event.type === "providerStatuses" && current) {
            current.providers = (event.payload as { providers: ProviderEntry[] }).providers;
            this.learnModels(current.providers);
          } else if (event.type === "settingsUpdated" && current) {
            current.settings = (event.payload as { settings: Wire }).settings;
          }
          const latest = this.configs.get(vmId);
          if (latest) this.store.saveSnapshot(vmId, "config", latest);
        }
        this.emit("config");
      },
    );
    backend.request("orchestration.subscribeShell", { requestCompletionMarker: true }, (frame) => {
      for (const item of chunks(frame)) this.applyShell(vmId, item as ShellItem);
    });
    backend.request("scheduledTasks.subscribe", {}, (frame) => {
      for (const snapshot of chunks(frame)) {
        if (!Array.isArray(snapshot.tasks)) continue;
        this.schedules.set(vmId, snapshot as ScheduledTasks);
        this.store.saveSchedules(vmId, snapshot as ScheduledTasks);
      }
      this.emit("scheduledTasks");
    });
    // A VM may have slept through agent releases. T3 checks for them when its agents refresh
    // and reports the result on the config stream above. New models come first: a plain refresh
    // fetches T3's model list in the background, so it would still report the old one.
    void this.refreshModels(backend).then(() => backend.call("server.refreshProviders", { omitProviders: true }, 5 * 60_000).catch(() => {}));
    this.emit("config");
  }

  /** Has T3 on a VM fetch its model list again, as opening its model picker does. The config stream carries what changed. */
  private async refreshModels(backend: Backend) {
    await backend.call("server.refreshProviders", { modelCatalogOnly: true }, 5 * 60_000).catch(() => {});
  }

  /** Hourly, so a VM that stays awake lists new models too. Sleeping ones look as they wake. */
  async checkModels() {
    await Promise.all(
      this.fleet.connected().map(async (vmId) => {
        const backend = this.fleet.backend(vmId);
        if (backend) await this.refreshModels(backend);
      }),
    );
  }

  private applyShell(vmId: string, item: ShellItem) {
    // T3 follows its snapshot with one that only fills in repositories: its threads are always empty.
    const enrichment = item.kind === "snapshot" && Array.isArray(item.resolvedRepositoryIdentityRoots);
    const last = this.reported.get(vmId);
    // Taken now: an update changes the shell in place.
    const before = last && new Map(threadsOf(last).map((row) => [row.id, row]));
    if (item.kind === "snapshot" && item.snapshot && !enrichment) this.reported.set(vmId, item.snapshot);
    else {
      const shell = this.reported.get(vmId);
      if (!shell) return;
      const without = (rows: Row[] | undefined, id: string | undefined) => (rows ?? []).filter((row) => row.id !== id);
      if (enrichment) {
        const enriched = new Map((item.snapshot?.projects ?? []).map((project) => [project.id, project]));
        shell.projects = (shell.projects ?? []).map((project) => {
          const candidate = enriched.get(project.id);
          return candidate && candidate.workspaceRoot === project.workspaceRoot ? { ...project, repositoryIdentity: candidate.repositoryIdentity } : project;
        });
      } else if (item.kind === "project.updated" && item.project) shell.projects = [...without(shell.projects, item.project.id), item.project];
      else if (item.kind === "project.removed") shell.projects = without(shell.projects, item.projectId);
      else if (item.kind === "thread.updated" && item.thread) {
        shell.threads = without(shell.threads, item.thread.id);
        shell.archivedThreads = without(shell.archivedThreads, item.thread.id);
        const field = item.location === "archive" ? "archivedThreads" : "threads";
        shell[field] = [...(shell[field] ?? []), item.thread];
      } else if (item.kind === "thread.removed") {
        const field = item.location === "archive" ? "archivedThreads" : "threads";
        shell[field] = without(shell[field], item.threadId);
      } else return;
      if (typeof item.sequence === "number") shell.snapshotSequence = item.sequence;
    }
    const reported = this.owned(vmId, this.reported.get(vmId)!);
    this.reported.set(vmId, reported);
    this.store.saveSnapshot(vmId, "shell", reported);
    this.dropShown(vmId);
    const shell = this.overlay(vmId)!;
    const updated = item.kind === "thread.updated" && item.thread && this.store.threadVm(item.thread.id) === vmId ? item.thread : undefined;
    if (updated) this.recordTurn(vmId, updated);
    else if (item.kind === "snapshot" && !enrichment) for (const thread of threadsOf(shell)) this.recordTurn(vmId, thread);
    const told = updated ? [updated] : item.kind === "snapshot" && !enrichment ? threadsOf(reported) : [];
    if (before) for (const thread of told) this.emit("thread", vmId, thread, before.get(thread.id));
    if (updated) this.refreshProjectionSoon(vmId, updated.id);
    const backend = this.fleet.backend(vmId);
    if (item.kind === "snapshot" && !enrichment && backend) void this.saveThreads(vmId, backend, reported, connectSaveMs);
    if (backend && ((item.kind === "snapshot" && !enrichment) || item.kind === "project.updated")) {
      const only = item.kind === "project.updated" ? item.project?.id : undefined;
      this.refreshIcons(vmId, backend, only);
      this.followPrimaries(vmId, only);
    }
    const working = hasLiveWork(shell);
    if (working) this.fleet.touch(vmId);
    // Shown as soon as the VM reports it, rather than on the next idle sweep.
    this.setBusy(vmId, working);
    this.bump();
    this.emit("shell");
  }

  /**
   * Asks a VM's T3 for the logos of the projects it is the primary VM of, or of one, to keep for while it sleeps.
   * Only the primary asks, so a second VM still cloning a project does not report it without one.
   */
  private refreshIcons(vmId: string, backend: Backend, only?: string) {
    for (const project of this.reported.get(vmId)?.projects ?? []) {
      const cwd = str(project.workspaceRoot);
      if (!cwd || (only && project.id !== only)) continue;
      const registered = this.store.project(project.id);
      if (!registered || primaryVm(registered)?.vmId !== vmId) continue;
      void this.icons.refresh(project.id, cwd, backend);
    }
  }

  /**
   * Keeps each repository's settings one across its VMs: its primary VM's, where project changes go (see `route`).
   * When the primary reports them, VM Bridge's title follows and the other awake VMs holding it get what changed. A
   * VM that was asleep gets it as it connects and reports its own.
   */
  private followPrimaries(vmId: string, only?: string) {
    for (const project of this.projects()) {
      if ((only && project.id !== only) || !project.vms.some((entry) => entry.vmId === vmId && entry.checkoutPath)) continue;
      const primary = primaryVm(project)?.vmId;
      if (!primary) continue;
      const source = this.reported.get(primary)?.projects?.find((row) => row.id === project.id);
      if (!source) continue;
      if (vmId !== primary) {
        this.sendSettings(project.id, vmId, this.out(source, primary) as Row);
        continue;
      }
      const title = str(source.title);
      if (title && title !== project.title) {
        this.store.updateProject(project.id, { title });
        this.fleet.emit("changed");
      }
      for (const entry of project.vms) if (entry.vmId !== primary && entry.checkoutPath) this.sendSettings(project.id, entry.vmId, this.out(source, primary) as Row);
    }
  }

  /** Sends an awake VM holding a project the settings it does not have yet from `wanted`, the primary VM's row. */
  private sendSettings(projectId: string, vmId: string, wanted: Row) {
    const backend = this.fleet.backend(vmId);
    const current = this.reported.get(vmId)?.projects?.find((row) => row.id === projectId);
    if (!backend || !current) return;
    const have = this.out(current, vmId) as Row;
    const changed = sharedProjectSettings.filter((key) => key in wanted && JSON.stringify(wanted[key]) !== JSON.stringify(have[key]));
    if (!changed.length) return;
    const update = { type: "project.update", commandId: crypto.randomUUID(), projectId, ...Object.fromEntries(changed.map((key) => [key, wanted[key]])) };
    backend.call("projects.mutate", this.into(update, vmId)).catch((error: unknown) => {
      console.warn(`[hub] could not give VM ${vmId} the settings of project ${projectId}: ${message(error)}`);
    });
  }

  /**
   * Removes a repository, as T3's `project.delete`: from T3 on each VM holding it, waking those asleep, then from VM
   * Bridge. A VM left holding it would list it again as a project of its own. Each checkout stays on its VM's disk,
   * work and all, and adding the repository again reuses it (see `cloneProgram`).
   */
  async removeProject(project: ProjectRow, mutation: Wire): Promise<Wire> {
    const shell = this.shell();
    const threads = [...(shell.threads ?? []), ...(shell.archivedThreads ?? [])].filter((thread) => thread.projectId === project.id);
    // Refused for every VM up front, as T3 refuses it for one, so no VM removes it while another keeps it.
    if (threads.length && mutation.force !== true) throw new Error(`Project ${project.id} is not empty.`);
    let removed: Wire | undefined;
    for (const { vmId, checkoutPath } of project.vms) {
      const reported = this.reported.get(vmId);
      // A VM that reported its projects without this one never got it, or removed it on an earlier try.
      if (!checkoutPath || this.store.vm(vmId)?.state === "gone" || (reported && !reported.projects?.some((row) => row.id === project.id))) continue;
      const release = this.fleet.lease(vmId);
      try {
        const backend = await this.fleet.ensure(vmId);
        const value = await backend.call<Wire>("projects.mutate", this.into(mutation, vmId));
        removed ??= this.out(value, vmId) as Wire;
        // Dropped now, as T3 will report it: once VM Bridge forgets the project, a row left here would list it as the VM's own.
        this.applyShell(vmId, { kind: "project.removed", projectId: project.id });
      } finally {
        release();
      }
    }
    this.store.deleteProject(project.id);
    this.fleet.emit("changed");
    this.bump();
    this.emit("shell");
    return removed ?? { ...this.catalogProject(project), deletedAt: new Date().toISOString() };
  }

  /** The icon picked for a project in T3, from the shell a VM holding it last reported. */
  pickedIcon(projectId: string): unknown {
    for (const shell of this.shells.values()) {
      const project = shell.projects?.find((row) => row.id === projectId);
      if (project?.projectIcon) return project.projectIcon;
    }
    return null;
  }

  /** Records a thread's latest run as a turn for analytics, once per run. Only IDs and names: never messages. */
  private recordTurn(vmId: string, thread: Row) {
    const runId = str(thread.activeRunId) ?? str(thread.latestRunId);
    const vm = this.store.vm(vmId);
    if (!runId || !vm) return;
    const projectId = str(thread.projectId);
    const model = thread.modelSelection as Wire | undefined;
    // A run first seen in a snapshot, as after VM Bridge restarts, may have started long before.
    const updated = Date.parse(str(thread.updatedAt) ?? "");
    this.store.recordTurn({
      threadId: thread.id,
      runId,
      at: Number.isNaN(updated) ? Date.now() : Math.min(updated, Date.now()),
      vmId,
      provider: vm.provider,
      repo: (projectId && this.store.project(projectId)?.url) || null,
      agent: str(thread.providerInstanceId) ?? str(model?.provider) ?? null,
      model: str(model?.model) ?? null,
    });
  }

  /**
   * A VM's shell without the threads another VM holds. A VM gets the threads no VM has yet, such as children it
   * started itself, but only VM Bridge's placement gives it one another VM has: a VM cannot take over others' threads.
   */
  private owned(vmId: string, shell: Shell): Shell {
    // Looked up together: a VM's every report comes here, with all its threads. Only the rest are claimed one by one.
    const known = this.store.threadVms(threadsOf(shell).map((row) => row.id));
    const mine = (row: Row) => {
      if (known.get(row.id) === vmId || this.store.claimThread(row.id, vmId)) return true;
      const key = `${vmId}:${row.id}`;
      if (!this.refusedClaims.has(key)) {
        this.refusedClaims.add(key);
        console.warn(`[hub] ignored thread ${row.id} from VM ${vmId}: it is on VM ${this.store.threadVm(row.id)}`);
      }
      return false;
    };
    const threads = shell.threads?.filter(mine);
    const archivedThreads = shell.archivedThreads?.filter(mine);
    return { ...shell, ...(threads && { threads }), ...(archivedThreads && { archivedThreads }) };
  }

  /**
   * A removed VM's rows are gone from the store; drop what is still cached in memory too. The last VM's config
   * stays until another VM connects: T3 clients need one, and without it VM Bridge would start a VM to read one.
   */
  private forget(vmId: string) {
    this.previewProfiles.forget(vmId);
    this.reported.delete(vmId);
    this.shells.delete(vmId);
    this.clientRows.delete(vmId);
    this.threadIndex.delete(vmId);
    const config = this.configs.get(vmId);
    if (config && this.configs.size === 1) this.settings.set("fallbackConfig", { vmId, config });
    else this.configs.delete(vmId);
    this.schedules.delete(vmId);
    this.scheduledStarts.delete(vmId);
    this.feedbackModes.delete(vmId);
    this.wakeNotices.delete(vmId);
    this.looked.delete(vmId);
    this.bump();
    this.emit("shell");
    this.emit("scheduledTasks");
  }

  /**
   * Applies a thread command VM Bridge holds (see `isHeldCommand` and `Rpc.detachesAway`) to the merged shell at once
   * and saves it for the thread's VM, which gets it in the background: now when it is connected, when it next connects
   * otherwise. Returns the shell sequence to answer with.
   */
  holdCommand(payload: Wire): number {
    const threadId = str(payload.threadId);
    const vmId = threadId ? this.store.threadVm(threadId) : null;
    const vm = vmId ? this.store.vm(vmId) : null;
    // No VM holds this thread any more (removed, or lost by the provider), so there is nothing left to change.
    if (!vm || vm.state === "gone") return this.sequence;
    const commandId = str(payload.commandId) ?? crypto.randomUUID();
    if (payload.type === "message.dispatch") this.attachments.checkQueuedUploads(payload, vm.id);
    this.store.holdCommand(commandId, vm.id, this.into({ ...payload }, vm.id), Date.now());
    this.overlay(vm.id);
    this.bump();
    this.emit("shell");
    // Its thread, open on the saved copy, shows the message waiting (see `sleepingProjection`).
    if (payload.type === "message.dispatch") {
      this.traffic.record({ kind: "system", operation: "Message held until the VM is back", vmId: vm.id });
      this.emit("wake", vm.id);
      // A VM waited for comes back by itself, now for this message too, whoever else leaves. One taken back that nothing
      // tries to start any more needs a wake like any other. A failed wake shows in the thread, and the next message
      // tries again.
      if (!this.fleet.join(vm.id)) void this.fleet.ensure(vm.id).catch(() => {});
    }
    void this.replayHeld(vm.id);
    return this.sequence;
  }

  /**
   * Whether a message is held rather than sent, to go out once its thread's VM connects (see `sendHeld`):
   * - The VM is away, because its provider has no machine for it or took it back (see `Fleet.machineAway`). It comes
   *   back by itself.
   * - The VM is asleep or waking, which `holdCommand` wakes. A wake takes longer than T3 clients wait for an answer
   *   before they show the send as slow, though the message goes out once the VM is up.
   * Not while wakes are refused, such as for a spent budget: sending it then fails with the reason.
   */
  holdsMessage(payload: Wire) {
    const threadId = str(payload.threadId);
    const vmId = threadId ? this.store.threadVm(threadId) : null;
    if (payload.type !== "message.dispatch" || vmId === null || this.fleet.backend(vmId)) return false;
    if (this.fleet.machineAway(vmId)) return true;
    const vm = this.store.vm(vmId);
    // Sent now instead, a message to a VM the user does not trust fails with the reason.
    if (!vm || vm.distrustedAt !== null) return false;
    return (vm.state === "sleeping" || vm.state === "starting") && this.fleet.refusal(vm.provider) === null;
  }

  /**
   * Sends held commands to a connected VM, one at a time and in the order they were given. A command the VM rejects
   * is dropped, so the thread shows the VM's own state again. One the VM accepted stays laid over its shell until
   * the shell shows it, so the thread does not flicker back in between. One that did not get an answer (the socket
   * dropped, a timeout) stays, with those after it, for the next try. Resolves once none is left to send.
   */
  private replayHeld(vmId: string) {
    const running = this.replaying.get(vmId);
    if (running) return running;
    const replay = this.sendHeld(vmId).finally(() => this.replaying.delete(vmId));
    this.replaying.set(vmId, replay);
    return replay;
  }

  private async sendHeld(vmId: string) {
    while (true) {
      const backend = this.fleet.backend(vmId);
      const held = this.store.heldCommands(vmId).find((row) => !this.answered.has(row.id));
      if (!backend || !held) return;
      const threadId = str(held.payload.threadId);
      const isMessage = held.payload.type === "message.dispatch";
      // As a message sent now would fail after a setting refused for its thread (see `afterHeld`).
      if (isMessage && threadId && this.refusedSettings.delete(threadId)) {
        this.store.dropHeldCommand(held.id);
        this.traffic.record({ kind: "system", operation: "replay message.dispatch", vmId, status: "error", reason: "the VM refused a change to the thread's settings sent before it, so it was dropped" });
        continue;
      }
      let reason = "";
      // A held message's files go to the VM first, as they would have when it was sent.
      const payload = isMessage ? await this.attachments.handOver(held.payload, vmId, backend).catch((error: unknown) => ((reason = message(error)), null)) : held.payload;
      if (!payload) {
        this.traffic.record({ kind: "system", operation: "replay message.dispatch", vmId, status: "error", reason: `its files could not be sent, tried again later: ${reason}` });
        return;
      }
      const outcome = await backend.call<{ sequence?: number }>("orchestration.dispatchCommand", payload).then(
        (result) => result?.sequence ?? 0,
        (error) => {
          reason = message(error);
          return error instanceof T3Rejected ? ("rejected" as const) : ("unanswered" as const);
        },
      );
      const replayed = `replay ${String(held.payload.type)}`;
      if (typeof outcome === "number") this.traffic.record({ kind: "system", operation: replayed, vmId, status: "ok" });
      else {
        const what = outcome === "rejected" ? "the VM refused it, so it was dropped" : "no answer from the VM, tried again later";
        this.traffic.record({ kind: "system", operation: replayed, vmId, status: "error", reason: `${what}: ${reason}` });
      }
      if (outcome === "unanswered") return;
      this.noteSetting(held.payload, outcome === "rejected");
      if (outcome === "rejected") this.store.dropHeldCommand(held.id);
      else this.answered.set(held.id, outcome);
      if (outcome === "rejected" || this.dropShown(vmId)) {
        this.overlay(vmId);
        this.bump();
        this.emit("shell");
      }
    }
  }

  /**
   * Waits until a connected VM has been sent the commands VM Bridge holds for it, so a command sent after them reaches
   * it after them, as it would reach T3 after them. Fails when a setting held for the thread a message goes to was
   * refused, in this replay or an earlier one: T3 clients send those settings just before a message and stop when one
   * fails, so the message would otherwise run with the setting the user moved away from. Only that message fails.
   */
  async afterHeld(vmId: string, payload: Wire, signal?: AbortSignal) {
    await this.replayHeld(vmId);
    signal?.throwIfAborted();
    const threadId = str(payload.threadId);
    if (payload.type !== "message.dispatch" || !threadId || !this.refusedSettings.delete(threadId)) return;
    throw new Error("This thread's VM refused the change to its settings, so the message was not sent. Check them and send it again.");
  }

  /** Remembers a next-turn setting the VM refused for its thread, or forgets an older refusal one it accepted replaces. */
  private noteSetting(command: Wire, refused: boolean) {
    const threadId = str(command.threadId);
    const type = String(command.type);
    if (!threadId || !nextTurnCommandTypes.has(type)) return;
    const types = this.refusedSettings.get(threadId) ?? new Set<string>();
    if (refused) types.add(type);
    else types.delete(type);
    if (types.size) this.refusedSettings.set(threadId, types);
    else this.refusedSettings.delete(threadId);
  }

  /** Drops the held commands a VM accepted once its shell has reached them. Returns whether it dropped any. */
  private dropShown(vmId: string) {
    const reached = this.reported.get(vmId)?.snapshotSequence ?? 0;
    let dropped = false;
    for (const held of this.store.heldCommands(vmId)) {
      const sequence = this.answered.get(held.id);
      if (sequence === undefined || sequence > reached) continue;
      this.store.dropHeldCommand(held.id);
      this.answered.delete(held.id);
      dropped = true;
    }
    return dropped;
  }

  /** Lays a VM's held commands over what it last reported, into the shell clients see. */
  private overlay(vmId: string) {
    const reported = this.reported.get(vmId);
    if (!reported) return undefined;
    // A copy: applying a command replaces the thread lists and rows, and leaves the reported ones as they are.
    const shell = { ...reported };
    for (const held of this.store.heldCommands(vmId)) applyHeldCommand(shell, held.payload, new Date(held.createdAt).toISOString());
    this.shells.set(vmId, shell);
    // Index only the reporting VM, after held changes. A delete can also remove its side chats.
    const rows = new Map<string, Row>();
    for (const row of threadsOf(shell)) rows.set(row.id, row);
    this.threadIndex.set(vmId, rows);
    return shell;
  }

  /**
   * The merged shell: every registered project, then each VM's threads. Clients read it on every shell update and on
   * many requests, so it is built again only once something it is built from changed, and is the same object until
   * then: callers must not change it.
   */
  shell(): Shell {
    const projects = this.projects();
    const sources = this.shellSources();
    const merged = this.merged;
    if (merged?.sequence === this.sequence && merged.projects === projects && sameSources(merged.sources, sources)) return merged.shell;
    const shell = this.mergeShells();
    this.merged = { sequence: this.sequence, projects, sources, shell };
    return shell;
  }

  /** Look up only the requested rows. Ownership and VM state can change without a shell event. */
  threadTitles(ids: readonly string[]) {
    const byVm = new Map<string, Row[]>();
    for (const [id, vmId] of this.store.threadVms(ids)) {
      const row = this.threadIndex.get(vmId)?.get(id);
      if (!row) continue;
      const rows = byVm.get(vmId);
      if (rows) rows.push(row);
      else byVm.set(vmId, [row]);
    }
    const titles: [string, unknown][] = [];
    for (const [vmId, rows] of byVm) {
      if (this.store.vmState(vmId) === "gone") continue;
      for (const row of this.outRows(rows, vmId)) titles.push([row.id, row.title]);
    }
    return Object.fromEntries(titles);
  }

  /** What `mergeShells` reads of each VM: its shell, whether it is gone, and the environments its paths translate with. */
  private shellSources(): ShellSource[] {
    return [...this.shells].map(([vmId, shell]) => ({
      vmId,
      shell,
      gone: this.store.vmState(vmId) === "gone",
      environments: environmentsKey(this.environments(vmId)),
    }));
  }

  /** `out` for a VM's shell rows, translating only the rows it reported since they were last translated. */
  private outRows(rows: Row[] | undefined, vmId: string): Row[] {
    const projects = this.projects();
    const environments = this.environments(vmId);
    const key = environmentsKey(environments);
    let cache = this.clientRows.get(vmId);
    if (cache?.projects !== projects || cache.environments !== key) {
      cache = { projects, environments: key, rows: new WeakMap() };
      this.clientRows.set(vmId, cache);
    }
    const translated = cache.rows;
    return (rows ?? []).map((row) => {
      // A destination can report the imported thread after the source reports departure.
      const departed = (row.handoff as Wire | undefined)?.state === "departed";
      let shown = departed ? undefined : translated.get(row);
      if (!shown) {
        shown = translate(row, vmId, "out", projects, environments) as Row;
        translated.set(row, shown);
      }
      return shown;
    });
  }

  /** Builds the merged shell, which `shell` keeps. */
  private mergeShells(): Shell {
    const registered = this.projects();
    const projects: Row[] = registered.map((project) => this.catalogProject(project));
    // Each registered project's rows from the VMs holding it, its primary VM's last: project changes go to the
    // primary (see `route`), so its settings win over a VM that has not caught up.
    const held = new Map<string, Row[]>();
    const threads: Row[] = [];
    const archivedThreads: Row[] = [];
    const merge = (into: Row, project: Row) => ({
      ...into,
      ...project,
      workspaceRoot: into.workspaceRoot,
      repositoryIdentity: { ...(into.repositoryIdentity as Wire), ...(project.repositoryIdentity as Wire) },
    });
    for (const [vmId, shell] of this.shells) {
      if (this.store.vm(vmId)?.state === "gone") continue;
      for (const project of (this.out(shell.projects ?? [], vmId) as Row[])) {
        const known = registered.find((entry) => entry.id === project.id);
        if (known) {
          // Only a VM holding a registered project may add to its row.
          if (!known.vms.some((entry) => entry.vmId === vmId)) continue;
          const rows = held.get(known.id) ?? [];
          held.set(known.id, primaryVm(known)?.vmId === vmId ? [...rows, project] : [project, ...rows]);
          continue;
        }
        const index = projects.findIndex((existing) => existing.id === project.id);
        if (index < 0) projects.push(project);
        else projects[index] = merge(projects[index]!, project);
      }
      threads.push(...this.outRows(shell.threads, vmId));
      archivedThreads.push(...this.outRows(shell.archivedThreads, vmId));
    }
    registered.forEach((project, index) => {
      // The title is VM Bridge's, which follows the primary VM's (see `followPrimaries`).
      const merged = (held.get(project.id) ?? []).reduce(merge, projects[index]!);
      projects[index] = { ...merged, title: project.title };
    });
    return { schemaVersion: 1, snapshotSequence: this.sequence, projects, threads, archivedThreads };
  }

  private catalogProject(project: ProjectRow): Row {
    const root = projectRoot(project);
    const at = new Date(project.createdAt).toISOString();
    return {
      id: project.id,
      title: project.title,
      workspaceRoot: root,
      defaultModelSelection: null,
      defaultThreadEnvMode: "worktree",
      scripts: [],
      repositoryIdentity: repositoryIdentity(project, root),
      createdAt: at,
      updatedAt: at,
    };
  }

  private activeConfigs() {
    const live = new Set(
      this.store
        .vms()
        .filter((vm) => vm.state !== "gone")
        .map((vm) => vm.id),
    );
    return [...this.configs].flatMap(([vmId, config]) => (live.has(vmId) ? [config] : []));
  }

  descriptor(configs = this.activeConfigs()): Wire {
    const native = [...this.configs.values()][0]?.environment;
    const nativeCapabilities = (native?.capabilities ?? {}) as Wire;
    const fileAttachments = nativeCapabilities.fileAttachments as { maxUploadBytes?: number } | undefined;
    return {
      environmentId: this.settings.get("bridgeId"),
      label: this.settings.get("machineName"),
      serverVersion: native?.serverVersion ?? "0.1.0",
      platform: { os: "linux", arch: "x64", machine: "cloud" },
      orchestrationProtocolVersion: 2,
      capabilities: {
        repositoryIdentity: true,
        connectionProbe: true,
        ...this.workspaceCapabilities(),
        peerLinks: configs.some(offersHandoff),
        agentMcpServerUpdates: true,
        ...(configs.some((config) => supportsInbound(config.environment)) ? {
          mcpModeLimitHeader: true, linkFence: true, linkThreadStream: true, peerLinkPairingCodes: true,
          runScopedThreadWait: configs.every((config) => (config.environment?.capabilities as Wire)?.runScopedThreadWait === true),
        } : {}),
        inlineMessageContext: true,
        vcsBranchStatus: true,
        // Agents' browser tabs run on the VMs' T3 servers, which VM Bridge relays.
        serverBrowser: nativeCapabilities.serverBrowser === true,
        localServerStop: this.canOperateLocalServers() && this.supportsServerStop(),
        // Uploads go to VM Bridge, which hands them to the thread's VM. See `Attachments`.
        attachmentUploads: nativeCapabilities.attachmentUploads === true,
        ...(nativeCapabilities.questionAttachments === true ? { questionAttachments: true } : {}),
        ...(typeof fileAttachments?.maxUploadBytes === "number"
          ? { fileAttachments: { maxUploadBytes: Math.min(fileAttachments.maxUploadBytes, maxUploadBytes) } }
          : {}),
        // Thread and pull request features each VM serves for its own threads. See `capabilities.ts`.
        ...relayedCapabilities(configs),
        // VM Bridge signals linked thread changes itself, from every VM. See `Rpc.linkedThreadRefreshes`.
        linkedThreadRefreshes: true,
      },
    };
  }

  private supportsServerStop() {
    const hosts = this.store.vms().filter((vm) => vm.state !== "gone" && this.configs.has(vm.id));
    return hosts.length > 0 && hosts.every((vm) => (this.configs.get(vm.id)?.environment?.capabilities as Wire | undefined)?.localServerStop === true);
  }

  managesLinks(clientId: string) {
    return this.store.db.one(
      "SELECT 1 FROM clients WHERE id = ? AND revoked_at IS NULL AND expires_at > ? AND manage_links = 1 AND access = 'full' AND projects IS NULL",
      clientId, Date.now(),
    ) !== undefined;
  }

  canOperateLocalServers() {
    return bridgeScopes.includes(tunnelScope);
  }

  hasConfig() {
    return this.configs.size > 0;
  }

  /** The config a VM's T3 last reported, which says what that T3 release serves. */
  nativeConfig(vmId: string) {
    return this.configs.get(vmId);
  }

  /** T3's server config, built from one VM's and adjusted for a fleet behind one endpoint. */
  config(): Wire {
    const [entry] = this.configs;
    if (!entry) throw new Error("VM Bridge is starting its first VM. Try again in a minute.");
    const [vmId, native] = entry;
    const base = this.out(native, vmId) as ServerConfig;
    const configs = this.activeConfigs();
    base.environment = this.descriptor(configs);
    base.auth = bridgeAuth;
    // Scratch threads and new projects go to the home VM, so clients get its folders for them. A project counts as
    // scratch to clients when its root is `scratchWorkspaceRoot`.
    const home = this.homeVm();
    if (home && home !== vmId) {
      const local = this.out(this.configs.get(home), home) as ServerConfig;
      for (const key of ["scratchWorkspaceRoot", "newProjectsRoot"]) {
        if (local[key] === undefined) delete base[key];
        else base[key] = local[key];
      }
    }
    const agents = this.agents();
    base.providers = agents;
    base.keybindings = resolveKeybindings(this.defaultKeybindings(base), this.settings.get("keybindings"));
    if (base.settings) {
      base.settings = mergeSettings(base.settings, this.settings.get("t3Settings"));
      base.settings.addProjectBaseDirectory = "/projects";
      base.settings.providerInstances = Object.fromEntries(
        agents.map((agent) => [agent.instanceId, { driver: agent.driver, displayName: agent.displayName, enabled: agent.enabled }]),
      );
      base.settings.mcpServers = mcpServers(this);
      // These belong to each VM's server and can describe its credentials.
      base.settings.secretProviders = {};
      base.settings.usageLimitSources = {};
      base.settings.textGenerators = {};
      // T3's desktop app hosts a remote environment's tabs itself only while it can tunnel to the environment's ports.
      base.settings.enablePreviewTunnel = base.settings.enablePreviewTunnel === true && this.canOperateLocalServers();
    }
    // These settings belong to one server. The gateway cannot save a provider or resolve its references.
    delete base.secretProviderSettings;
    delete base.secretReferences;
    delete base.secretRequestReferences;
    if (base.featureFlags) base.featureFlags = { ...(base.featureFlags as Wire), secretProviders: false };
    // A saved transcript has no provider catalog for resolving skill labels.
    delete base.threadFindServerSkills;
    for (const key of ["threadFind", "threadFindProgressive", "threadResumeCompletionMarker"]) {
      if (configs.length && configs.every((config) => config[key] === true)) base[key] = true;
      else delete base[key];
    }
    delete base.directEndpoints;
    base.shellResumeCompletionMarker = true;
    base.shellThreadFamilies = false;
    base.shellOlderSettled = false;
    base.threadSnapshotPagination = true;
    // `orchestration.getThreadLinkMetadata` is answered from the merged shell, which names every VM's threads.
    base.threadLinkMetadata = true;
    base.serverTime = new Date().toISOString();
    return base;
  }

  /**
   * T3's default shortcuts, from the config a VM reported. T3 seeds each VM's `keybindings.json` with its defaults and
   * VMs never get the shortcuts saved here, so what a VM reports is its release's defaults.
   */
  private defaultKeybindings(config = [...this.configs.values()][0]): ResolvedKeybinding[] {
    return Array.isArray(config?.keybindings) ? (config.keybindings as ResolvedKeybinding[]) : [];
  }

  /** Saves the shortcuts `change` makes and returns what `server.upsertKeybinding` does: the shortcuts clients see. */
  updateKeybindings(change: (saved: KeybindingRule[], defaults: ResolvedKeybinding[]) => KeybindingRule[]) {
    const defaults = this.defaultKeybindings();
    const saved = change(this.settings.get("keybindings"), defaults);
    this.settings.set("keybindings", saved);
    this.emit("config");
    return { keybindings: resolveKeybindings(defaults, saved), issues: [] };
  }

  /**
   * Saves T3 settings changed from T3's settings screen and sets them on every awake VM. Sleeping and new VMs get them
   * as they connect. Throws naming the settings it can't save, without saving any.
   */
  updateFleetSettings(patch: Wire): Wire {
    // Checked against a VM's own settings, which T3 checked, not ones VM Bridge saved: a saved null takes any kind.
    const [entry] = this.configs;
    if (!entry) throw new Error("VM Bridge is starting its first VM. Try again in a minute.");
    // The nightly client changes one agent server at a time. Save the resulting list so a second
    // change cannot undo the first while a VM is asleep or still applying the previous settings.
    if ("setAgentMcpServerOff" in patch) {
      const { setAgentMcpServerOff, ...rest } = patch;
      const change = setAgentMcpServerOff as Wire | null;
      if (typeof change?.name !== "string" || typeof change.off !== "boolean") throw new Error("setAgentMcpServerOff");
      const disabled = rest.disabledAgentMcpServers ?? this.settings.get("t3Settings").disabledAgentMcpServers ?? entry[1].settings?.disabledAgentMcpServers ?? [];
      if (!Array.isArray(disabled)) throw new Error("disabledAgentMcpServers");
      const names = new Set(disabled);
      if (change.off) names.add(change.name);
      else names.delete(change.name);
      patch = { ...rest, disabledAgentMcpServers: [...names] };
    }
    const refused = refusedSettings(patch, (entry[1].settings ?? {}) as Wire);
    if (refused.length > 0) throw new Error(refused.join(", "));
    this.settings.set("t3Settings", mergeSettings(this.settings.get("t3Settings"), patch));
    for (const vmId of this.fleet.connected()) {
      const backend = this.fleet.backend(vmId);
      if (backend) void this.applyFleetSettings(vmId, backend);
    }
    this.emit("config");
    return this.config().settings as Wire;
  }

  /**
   * Sets the saved T3 settings on a VM whose T3 does not have them yet. Never throws. One VM's run one at a time, so a
   * save made while an earlier one is on its way compares with what that one left on the VM, not what it had before.
   */
  private applyFleetSettings(vmId: string, backend: Backend) {
    const next = (this.settingsSends.get(vmId) ?? Promise.resolve()).then(() => this.sendFleetSettings(vmId, backend));
    this.settingsSends.set(vmId, next);
    void next.then(() => {
      if (this.settingsSends.get(vmId) === next) this.settingsSends.delete(vmId);
    });
    return next;
  }

  private async sendFleetSettings(vmId: string, backend: Backend) {
    const saved = this.settings.get("t3Settings");
    if (Object.keys(saved).length === 0) return;
    // After a send failed, as one that timed out may still have changed the VM, its settings are not known.
    if (!this.unsureSettings.has(vmId) && hasSettings(this.configs.get(vmId)?.settings, saved)) return;
    try {
      const settings = await backend.call<Wire>("server.updateSettings", { patch: saved }, 15_000);
      this.unsureSettings.delete(vmId);
      const config = this.configs.get(vmId);
      if (config && settings && typeof settings === "object") {
        config.settings = settings;
        this.store.saveSnapshot(vmId, "config", config);
      }
    } catch (error) {
      this.unsureSettings.add(vmId);
      console.warn(`[hub] could not set T3 settings on VM ${vmId}: ${message(error)}`);
    }
  }

  /**
   * Agents across the fleet, preferring what a connected VM (or the given one) reports, then the latest report: a VM
   * asleep for days does not know the models released since.
   */
  agents(preferredVm?: string): AgentReport[] {
    const byId = new Map<string, { vmId: string | null; entry: ProviderEntry }>();
    // A VM kept separate comes last: it reports the agents whose sign-in it does not get as signed out.
    const ranks = new Map(
      [...this.configs.keys()].map((vmId) => [vmId, vmId === preferredVm ? 3 : this.store.vmOwn(vmId)?.separate ? 0 : this.fleet.backend(vmId) ? 2 : 1]),
    );
    const rank = (vmId: string) => ranks.get(vmId) ?? 0;
    const entries = [...this.configs].sort(([a], [b]) => rank(a) - rank(b));
    for (const [vmId, config] of entries) {
      for (const entry of config.providers ?? []) {
        const other = byId.get(entry.instanceId);
        if (other?.vmId && rank(other.vmId) === rank(vmId) && checkedAt(other.entry) > checkedAt(entry)) continue;
        byId.set(entry.instanceId, { vmId, entry });
      }
    }
    for (const driver of defaultAgents) if (!byId.has(driver)) byId.set(driver, { vmId: null, entry: pendingAgent(driver) });
    const preferences = this.settings.get("agentPreferences");
    const added = this.settings.get("providers");
    const badge = added.length === 1 ? providers[added[0]!].label : "VM Bridge";
    return [...byId.values()].map(({ vmId, entry }) => {
      const shown = vmId ? (this.out(entry, vmId) as ProviderEntry) : entry;
      const report = presentAgent(shown, preferences[entry.instanceId], badge);
      // An update is offered while any VM last reported this agent behind its latest release.
      const advised = this.outdated(entry.instanceId)[0]?.entry ?? entry;
      if (report.enabled && advised.versionAdvisory) {
        report.versionAdvisory = advised.versionAdvisory;
        if (advised.compatibilityAdvisory) report.compatibilityAdvisory = advised.compatibilityAdvisory;
      }
      const update = this.agentUpdates.get(entry.instanceId);
      if (update) report.updateState = update;
      return report;
    });
  }

  /** A model's name as its agent lists it, or one made from its ID when no VM's agent ever did. */
  modelName(instanceId: string | null | undefined, model: string) {
    return modelName(model, this.modelNames.get(`${instanceId}\n${model}`));
  }

  /**
   * Keeps the names a VM's agents list their models by. A later report without one does not remove it: an agent lists no
   * models while it starts, is signed out or is switched off, and drops the ones a new release replaced. Only for reports
   * that just came: an older one, learned again, would bring back names another VM has replaced since.
   */
  private learnModels(reports: ProviderEntry[] = []) {
    for (const { instanceId, models } of reports) {
      if (!Array.isArray(models)) continue;
      const learn = (id: unknown, name: unknown) => {
        if (typeof id === "string" && typeof name === "string") this.modelNames.set(`${instanceId}\n${id}`, name);
      };
      // Threads also keep the short names T3 takes for a model, such as "opus". Another model's own ID wins over one.
      for (const { aliases, name } of models as Wire[]) if (Array.isArray(aliases)) for (const alias of aliases) learn(alias, name);
      for (const { slug, name } of models as Wire[]) learn(slug, name);
    }
  }

  /** VMs whose last report, from when they were awake, says this agent can update. */
  private outdated(instanceId: string) {
    return [...this.configs].flatMap(([vmId, config]) => {
      const vm = this.store.vm(vmId);
      if (!vm || vm.state === "gone" || vm.distrustedAt !== null) return [];
      const entry = config.providers?.find((provider) => provider.instanceId === instanceId);
      const advisory = entry?.versionAdvisory as Wire | undefined;
      return entry && advisory?.status === "behind_latest" && advisory.canUpdate === true && advisory.updateCommand ? [{ vmId, entry }] : [];
    });
  }

  /**
   * Updates the agents on an idle awake VM that are too old for a model T3 now offers, such as a new Claude model that
   * needs a newer Claude Code. T3 lists the model once it is done. Other agent releases wait for someone to ask.
   */
  private updateForModels(vmId: string) {
    const preferences = this.settings.get("agentPreferences");
    for (const { instanceId, driver, enabled, updateRequiredModels, versionAdvisory } of this.configs.get(vmId)?.providers ?? []) {
      if (!enabled || preferences[instanceId]?.enabled === false || !Array.isArray(updateRequiredModels) || !updateRequiredModels.length) continue;
      if (!this.outdated(instanceId).some((outdated) => outdated.vmId === vmId) || this.agentUpdates.get(instanceId)?.status === "running") continue;
      const key = `${vmId} ${instanceId}`;
      const release = str((versionAdvisory as Wire).latestVersion);
      if (!release || this.triedReleases.get(key) === release) continue;
      this.triedReleases.set(key, release);
      void this.updateAgent({ provider: driver, instanceId }, vmId).catch(() => {});
    }
  }

  /**
   * Runs T3's own agent update on every VM that reported the agent out of date, or only on `onlyVm`. A sleeping VM is
   * woken for it and put back to sleep once its update is done.
   */
  async updateAgent(input: Wire, onlyVm?: string) {
    const instanceId = str(input.instanceId) ?? str(input.provider);
    if (!instanceId) throw new Error("Name the agent to update.");
    if (this.agentUpdates.get(instanceId)?.status === "running") throw new Error("An update is already running for this agent.");
    const targets = this.outdated(instanceId).flatMap(({ vmId }) => (!onlyVm || vmId === onlyVm ? [vmId] : []));
    const startedAt = new Date().toISOString();
    const state = (status: string, message: string) => {
      this.agentUpdates.set(instanceId, { status, startedAt, finishedAt: status === "running" ? null : new Date().toISOString(), message, output: null });
      this.emit("config");
    };
    state("running", `Updating on ${targets.length === 1 ? "1 VM" : `${targets.length} VMs`}`);
    const failures: string[] = [];
    await Promise.all(
      targets.map(async (vmId) => {
        const name = this.store.vm(vmId)?.name ?? vmId;
        if (!this.fleet.backend(vmId)) this.wokenForUpdate.add(vmId);
        const release = this.fleet.lease(vmId);
        try {
          const backend = await this.fleet.ensure(vmId);
          const result = await backend.call<{ providers?: ProviderEntry[] }>("server.updateProvider", this.into({ ...input }, vmId), 10 * 60_000);
          const config = this.configs.get(vmId);
          if (result.providers?.length && config) {
            const merged = new Map((config.providers ?? []).map((entry) => [entry.instanceId, entry]));
            for (const entry of result.providers) merged.set(entry.instanceId, entry);
            config.providers = [...merged.values()];
            this.learnModels(result.providers);
            this.store.saveSnapshot(vmId, "config", config);
          }
          const outcome = result.providers?.find((entry) => entry.instanceId === instanceId)?.updateState as Wire | undefined;
          if (outcome?.status === "failed") failures.push(`${name}: ${str(outcome.message) ?? "the update failed"}`);
        } catch (error) {
          failures.push(`${name}: ${message(error)}`);
        } finally {
          release();
          if (this.wokenForUpdate.has(vmId) && !this.fleet.leased(vmId)) {
            this.wokenForUpdate.delete(vmId);
            await this.sleepVm(vmId);
          }
        }
      }),
    );
    this.traffic.record({ kind: "system", operation: `update ${instanceId} on ${targets.length} VMs`, status: failures.length ? "error" : "ok" });
    if (failures.length) {
      state("failed", failures.join("; "));
      throw new Error(failures.join("; "));
    }
    state(targets.length ? "succeeded" : "unchanged", targets.length ? (onlyVm ? "Updated on 1 VM" : "Updated on every VM") : "Every VM is up to date");
    return this.agents();
  }

  /** Refreshes agent status on one VM (the request's, or any connected one) and returns the catalog. */
  async refreshAgents(input: Wire) {
    const cwd = str(input.cwd);
    const routed = cwd ? this.routeOrNull({ cwd }) : null;
    // T3 asks with a `cwd` when a composer opens, or a key is typed in it, and its 5-minute snapshot is stale, so that
    // VM is about to get a message.
    if (routed) this.prewake(routed, "typing in a thread");
    // A cwd naming only a project is also a new thread's composer. Its first message goes where placement puts the
    // thread, which need not be the primary, and waiting for that VM's wake makes T3 show the send as slow.
    const { vms, projects } = cwd ? this.targets({ cwd }) : { vms: new Set<string>(), projects: [] };
    const project = !vms.size && projects.length === 1 ? projects[0] : undefined;
    const next = project ? this.fleet.nextThreadVm(project.id) : null;
    if (next && next !== routed) this.prewake(next, "new thread");
    // Every VM is full. Like an early wake, this is only a guess that a message follows.
    if (project && !next && (!this.budget || this.budget.allowsEarlyWake())) this.fleet.createEarly(project.id);
    const awake = this.fleet.connected();
    const vmId = routed ?? awake.find((id) => !this.store.vmOwn(id)) ?? awake[0];
    const backend = vmId ? this.fleet.backend(vmId) : undefined;
    if (vmId && backend) {
      const request = this.into({ ...input }, vmId);
      if (!routed) delete request.cwd;
      const result = await backend
        .call<{ providers?: ProviderEntry[] }>("server.refreshProviders", { ...request, omitProviders: false, providerCatalogsOnDemand: false })
        .catch(() => null);
      const config = this.configs.get(vmId);
      if (result?.providers?.length && config) {
        // Instance-scoped refreshes return only that instance, so merge by ID.
        const merged = new Map((config.providers ?? []).map((entry) => [entry.instanceId, entry]));
        for (const entry of result.providers) merged.set(entry.instanceId, entry);
        config.providers = [...merged.values()];
        this.learnModels(result.providers);
        this.store.saveSnapshot(vmId, "config", config);
      }
    }
    this.emit("config");
    const agents = this.agents(vmId);
    const instanceId = str(input.instanceId);
    return instanceId ? agents.filter((agent) => agent.instanceId === instanceId) : agents;
  }

  /** Only the on/off switch and display name are settable from T3. Returns T3's settings. */
  updateAgentPreferences(input: Wire): Wire {
    const mutation = input.providerInstanceMutation as Wire | undefined;
    const patch = (input.patch ?? {}) as Wire;
    const instanceId = str(mutation?.instanceId);
    if (!mutation || !instanceId || Object.keys(patch).length > 0) {
      throw new Error("VM Bridge manages agent settings. Only the on/off switch and name can change here.");
    }
    const agent = this.agents().find((entry) => entry.instanceId === instanceId);
    if (!agent) throw new Error("Unknown agent.");
    const preferences = { ...this.settings.get("agentPreferences") };
    if (mutation.operation === "remove") delete preferences[instanceId];
    else {
      const instance = (mutation.instance ?? {}) as Wire;
      const name = instance.displayName;
      const valid =
        mutation.operation === "upsert" &&
        instance.driver === agent.driver &&
        Object.keys(instance).every((key) => ["driver", "enabled", "displayName"].includes(key)) &&
        (instance.enabled === undefined || typeof instance.enabled === "boolean") &&
        (name === undefined || (typeof name === "string" && name.trim().length > 0 && name.length <= 100));
      if (!valid) throw new Error("Only the on/off switch and name can change for an agent.");
      preferences[instanceId] = {
        enabled: instance.enabled as boolean | undefined,
        displayName: typeof name === "string" ? name.trim() : undefined,
      };
    }
    this.settings.set("agentPreferences", preferences);
    this.emit("config");
    return this.config().settings as Wire;
  }

  /**
   * Keeps T3's agent feedback mode and sets it on every awake VM, where T3 uses it from the next turn without
   * restarting. Sleeping and new VMs get it as they connect.
   */
  setAgentFeedback(mode: AgentFeedbackMode) {
    this.settings.set("agentFeedback", mode);
    for (const vmId of this.fleet.connected()) {
      const backend = this.fleet.backend(vmId);
      if (backend) void this.applyAgentFeedback(vmId, backend);
    }
  }

  /** Sets VM Bridge's agent feedback mode in a VM's T3, unless that T3 has no such setting. Never throws. */
  private async applyAgentFeedback(vmId: string, backend: Backend) {
    const capabilities = this.configs.get(vmId)?.environment?.capabilities as Wire | undefined;
    if (capabilities?.agentFeedback !== true) return;
    const mode = this.settings.get("agentFeedback");
    try {
      await backend.call("server.updateSettings", { patch: { agentFeedback: { mode } } }, 15_000);
      this.feedbackModes.set(vmId, mode);
    } catch (error) {
      console.warn(`[hub] could not set agent feedback to ${mode} on VM ${vmId}: ${message(error)}`);
    }
  }

  scheduledTasks(): Wire {
    const live = [...this.schedules].filter(([vmId]) => this.store.vm(vmId)?.state !== "gone");
    const timeZone = live.find(([, value]) => typeof value.timeZone === "string")?.[1].timeZone;
    return { tasks: live.flatMap(([vmId, value]) => this.out(value.tasks, vmId) as Wire[]), ...(timeZone ? { timeZone } : {}) };
  }

  /** Every VM's webhook automations, with the token in the address T3 gave each. */
  webhooksOnVms() {
    return [...this.schedules].flatMap(([vmId, { tasks }]) => {
      const hooks = tasks.flatMap((task) => {
        const [, token] = str((task.webhook as Wire | undefined)?.path)?.split(hookPrefix)[1]?.split("/") ?? [];
        return token && (task.schedule as Wire | undefined)?.type === "webhook" ? [{ vmId, task, token }] : [];
      });
      return hooks.length && this.store.vmState(vmId) !== "gone" ? hooks : [];
    });
  }

  /** When the next enabled automation on a VM runs, from what T3 there last reported. Null when none is scheduled. */
  nextRun(vmId: string): number | null {
    const times = (this.schedules.get(vmId)?.tasks ?? []).flatMap((task) => {
      const at = task.enabled && !task.blockedByPolicy && typeof task.nextRunAt === "string" ? Date.parse(task.nextRunAt) : NaN;
      return Number.isNaN(at) ? [] : [at];
    });
    return times.length ? Math.min(...times) : null;
  }

  /** An automation on this awake VM runs soon, or was due moments ago and T3 is about to start it. */
  private runDue(vmId: string, now: number) {
    const next = this.nextRun(vmId);
    return next !== null && now >= next - scheduleLeadMs && now < next + scheduleLeadMs;
  }

  /** The VM owning a scheduled task request. A new task goes with its thread or project. */
  async scheduleTarget(tag: string, payload: Wire, signal?: AbortSignal): Promise<string> {
    const taskId = str(payload.id);
    if (taskId) {
      const owners = [...this.schedules].filter(([, value]) => value.tasks.some((task) => task.id === taskId));
      if (owners.length !== 1) throw new Error("Could not find the VM that owns this automation.");
      const [vmId, { tasks }] = owners[0]!;
      const moved = str(payload.projectId);
      const project = moved && tasks.find((task) => task.id === taskId)?.projectId !== moved ? this.store.project(moved) : null;
      if (project && !this.mayHold(project, vmId)) throw new Error(`This automation's VM cannot run ${project.title}. Make a new automation for it.`);
      return vmId;
    }
    if (tag !== "scheduledTasks.upsert") throw new Error("An automation ID is required.");
    const projectId = str(payload.projectId);
    if (!payload.threadId && projectId && this.store.project(projectId)) return this.fleet.place(projectId, undefined, { signal });
    return this.route(payload);
  }

  // Routing

  /** VMs and projects a payload refers to, through thread IDs, project IDs, paths and run IDs. */
  private targets(payload: unknown) {
    const vms = new Set<string>();
    const projects = new Map<string, ProjectRow>();
    const all = this.projects();
    const visit = (value: unknown, key: string) => {
      if (typeof value === "string") {
        if (["threadId", "parentThreadId", "sourceThreadId"].includes(key)) {
          const vmId = this.store.threadVm(value);
          if (vmId) vms.add(vmId);
        }
        if (key === "projectId") {
          const project = all.find((p) => p.id === value);
          if (project) projects.set(project.id, project);
          else for (const [vmId, shell] of this.shells) if (shell.projects?.some((p) => p.id === value)) vms.add(vmId);
        }
        if (isPathKey(key)) {
          const project = projectForPath(value, all);
          if (project) projects.set(project.id, project);
          const vmId = vmForPath(value);
          if (vmId && this.store.vm(vmId)) vms.add(vmId);
        }
        if (key === "runId") {
          for (const [vmId, shell] of this.shells) {
            if (threadsOf(shell).some((thread) => thread.latestRunId === value || thread.activeRunId === value)) vms.add(vmId);
          }
        }
      } else if (Array.isArray(value)) for (const item of value) visit(item, key);
      else if (value && typeof value === "object") for (const [name, item] of Object.entries(value)) visit(item, name);
    };
    visit(payload, "");
    return { vms, projects: [...projects.values()] };
  }

  /** The one VM a request belongs to. Throws when it names none, or several. */
  route(payload: unknown, chosen?: string): string {
    const { vms, projects } = this.targets(payload);
    if (chosen) vms.add(chosen);
    for (const project of projects) {
      // A request naming a thread or VM path goes there. One naming only the project goes to its primary VM.
      if (vms.size) {
        if ([...vms].some((vmId) => !project.vms.some((entry) => entry.vmId === vmId))) throw new Error("This project has no checkout on that VM.");
      } else {
        const primary = primaryVm(project);
        if (primary) vms.add(primary.vmId);
      }
    }
    if (vms.size === 1) return [...vms][0]!;
    throw new Error(
      vms.size
        ? "This request mixes projects or threads from different VMs."
        : "VM Bridge cannot tell which VM this request is for. Use a project or an existing thread.",
    );
  }

  /** A projection can confirm an import before its shell row arrives. Refresh the departure link too. */
  claimImport(threadId: string, vmId: string) {
    if (this.store.threadVm(threadId) === vmId) return true;
    if (!this.store.claimThread(threadId, vmId)) return false;
    this.bump();
    this.emit("shell");
    return true;
  }

  /** The native root, including T3's own scratch and local projects outside the catalog. */
  workspaceRoot(vmId: string, projectId: string) {
    return str(this.shells.get(vmId)?.projects?.find((row) => row.id === projectId)?.workspaceRoot)
      ?? this.store.project(projectId)?.vms.find((entry) => entry.vmId === vmId)?.checkoutPath;
  }

  /** Only a project on another VM can receive a Git handoff. Prefer an existing local checkout. */
  migrationTarget(payload: Wire) {
    const target = payload.target as Wire | undefined;
    const projectId = str(target?.projectId);
    const threadId = str(payload.threadId);
    const source = threadId && this.store.threadVm(threadId);
    if (!source || target?.type !== "project" || !projectId) return;
    const project = this.store.project(projectId);
    if (project?.vms.some((entry) => entry.vmId === source && entry.checkoutPath)) return;
    const destination = this.routeOrNull({ projectId });
    if (!destination || destination === source || this.store.vmState(destination) === "gone") return;
    if (project && (!project.vms.some((entry) => entry.vmId === destination && entry.checkoutPath) || !this.mayHold(project, destination))) return;
    if (!this.settings.get("peerRoutes").some((row) => row.source === source && row.target === destination && row.bearerHash)) return;
    return destination;
  }

  /** Never forward a cross-VM target to the local-only workspace RPC. */
  private checkMove(payload: Wire) {
    const threadId = str(payload.threadId);
    const vmId = threadId && this.store.threadVm(threadId);
    if (!vmId) throw new Error("Thread not found.");
    const target = (payload.target ?? {}) as Wire;
    const home = this.homeVm();
    if (target.type === "scratch" && home && home !== vmId) {
      throw new Error("VM Bridge cannot move a thread between VMs into scratch. Choose a Git project on the destination VM to keep the files in a new worktree.");
    }
    const { vms, projects } = this.targets(target);
    if ([...vms].some((id) => id !== vmId) || projects.some((project) => !project.vms.some((entry) => entry.vmId === vmId && entry.checkoutPath))) {
      if (target.type === "directory" || target.type === "project-directory") {
        throw new Error("VM Bridge cannot move a thread between VMs into a specific directory. Choose a Git project to import into a new worktree, or select a folder on this VM.");
      }
      throw new Error("VM Bridge cannot move a thread between VMs without a linked project for the same repository.");
    }
    const from = this.vmThreads(vmId).find((row) => row.id === threadId)?.projectId;
    const refused = projects.find((project) => project.id !== from && !this.mayHold(project, vmId));
    if (refused) throw new Error(`Threads cannot move into ${refused.title} on this VM, which it no longer uses for new work.`);
  }

  /**
   * Routes a request, waiting briefly when it names a thread no VM has reported yet. A child thread a VM starts
   * itself (T3's delegate_task) reaches its parent's stream a moment before that VM's shell lists it, so a
   * client can open the child before VM Bridge knows which VM it is on.
   */
  async routeSoon(payload: Wire): Promise<string> {
    const threadId = str(payload.threadId);
    const deadline = Date.now() + unseenThreadWaitMs;
    // Until then a project path alone would pick the project's primary VM, which need not be the one running the child.
    while (threadId && !this.store.threadVm(threadId) && !this.targets(payload).vms.size) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      await once(this, "shell", { signal: AbortSignal.timeout(remaining) }).catch(() => {});
    }
    return this.route(payload);
  }

  /**
   * The VM that has an attachment T3 stored for a thread. T3 names it after the thread
   * (`toSafeThreadAttachmentSegment`): the thread ID, lowercased, with other characters than letters, digits, `_`
   * and `-` made `-`, at most 80 characters.
   */
  attachmentVm(attachmentId: string): string | null {
    const vms = new Set(this.attachmentThreads(attachmentId).map((threadId) => this.store.threadVm(threadId)));
    return vms.size === 1 ? [...vms][0]! : null;
  }

  /** The threads an attachment's ID can be named after. */
  attachmentThreads(attachmentId: string): string[] {
    const segment = attachmentSegment.exec(attachmentId)?.[1]?.toLowerCase();
    if (!segment) return [];
    if (this.store.threadVm(segment)) return [segment];
    return this.store.threads().flatMap(({ id }) => (attachmentThreadSegment(id) === segment ? [id] : []));
  }

  /**
   * The project, branch and folder in it (relative, "" for the top) that a client path points into on a VM, from what
   * the VM last reported: the project's checkout, at the project's branch, or a thread's worktree, at the thread's.
   * `path` is that checkout's or worktree's path on the VM, when known.
   */
  checkoutAt(cwd: string, vmId: string): { project: ProjectRow; branch: string | null; folder: string; path: string | null } | undefined {
    const projects = this.projects();
    const project = projectForPath(cwd, projects);
    if (project) {
      const root = projectRoot(project);
      const path = project.vms.find((entry) => entry.vmId === vmId)?.checkoutPath ?? null;
      return within(cwd, root) ? { project, branch: project.branch, folder: cwd.slice(root.length + 1), path } : undefined;
    }
    const path = this.into({ cwd }, vmId).cwd;
    for (const thread of threadsOf(this.shells.get(vmId))) {
      const worktree = str(thread.worktreePath);
      const owner = projects.find((entry) => entry.id === thread.projectId);
      if (worktree && owner && within(path, worktree)) return { project: owner, branch: str(thread.branch) ?? null, folder: path.slice(worktree.length + 1), path: worktree };
    }
    return undefined;
  }

  routeOrNull(payload: unknown) {
    try {
      return this.route(payload);
    } catch {
      return null;
    }
  }

  /**
   * Routes a request, placing its project on a VM first when `allocate` is set. Command routing is
   * saved before the request is forwarded, so a retried command reaches the same VM.
   */
  async prepare(tag: string, payload: Wire, allocate: boolean, progress?: (detail: string) => void, signal?: AbortSignal) {
    signal?.throwIfAborted();
    // A read naming only a thread has no paths to translate or other targets to reconcile.
    // An unseen thread still needs routeSoon to wait for its first shell update.
    if (!allocate && tag !== "orchestration.launchThread" && typeof payload.threadId === "string" && Object.keys(payload).length === 1) {
      const vmId = this.store.threadVm(payload.threadId);
      if (vmId) return { vmId, payload };
    }
    const commandId = str(payload.commandId);
    const fingerprint = commandId ? sha256(JSON.stringify({ tag, payload })) : "";
    const previous = commandId ? this.store.command(commandId) : null;
    if (previous && previous.fingerprint !== fingerprint) throw new Error("This commandId was already used for another request.");
    if (tag === "threads.moveWorkspace") this.checkMove(payload);
    // An issue link names the project its issue is read through, which can be on another VM than the thread it goes to.
    const target = payload.type === "thread.issue.link" ? { threadId: payload.threadId } : payload;
    const { vms, projects } = this.targets(target);
    if (projects.length > 1 || vms.size > 1) throw new Error("This request mixes projects from different VMs.");
    const [project] = projects;
    const launching = tag === "orchestration.launchThread";
    // Known before placement, so placement can count it toward its VM's load.
    let threadId = launching ? (previous?.threadId ?? str(payload.threadId) ?? crypto.randomUUID()) : undefined;
    const reserve = (id: string, vmId: string) => {
      signal?.throwIfAborted();
      const launch = { vmId, at: Date.now() };
      this.launches.set(id, launch);
      signal?.addEventListener("abort", () => {
        if (this.launches.get(id) !== launch) return;
        this.launches.delete(id);
        this.busyNotices.delete(id);
      }, { once: true });
    };
    // A thread asking for the checkout itself rather than a worktree of its own.
    const inCheckout = (payload.workspaceStrategy as Wire | undefined)?.type === "root";
    let vmId: string;
    if (previous || vms.size) {
      vmId = this.route(target, previous?.vmId);
      // As when it asks for the worktree of an older thread.
      if (launching && !previous && !this.mayHold(project, vmId)) {
        throw new Error(`New threads${project ? ` of ${project.title}` : ""} cannot start on ${this.store.vm(vmId)?.name ?? "this VM"}. Start in a new worktree instead.`);
      }
    }
    else if (homeMethods.has(tag)) vmId = this.homeVm() ?? (await this.fleet.any());
    else if (project && allocate) {
      const listener = (projectId: string, detail: string) => projectId === project.id && progress?.(detail);
      const report = (detail: string) => !signal?.aborted && this.emit("placement", project.id, detail);
      const stop = () => this.off("placement", listener);
      this.on("placement", listener);
      signal?.addEventListener("abort", stop, { once: true });
      try {
        if (threadId && inCheckout) {
          // Clients see one folder for the project, which requests without a thread take to its primary VM's checkout.
          // A thread working in the checkout goes there too, so they show the files it changes.
          let moved: string | undefined;
          vmId = await this.fleet.place(project.id, report, { signal, onMoved: (notice) => (moved = notice) });
          reserve(threadId, vmId);
          if (moved) this.busyNotices.set(threadId, moved);
        } else if (threadId) {
          const only = await this.branchHolders(project.id, launchBranch(payload.workspaceStrategy));
          signal?.throwIfAborted();
          const placed = await this.fleet.placeThread(project.id, {
            only,
            message: str((payload.initialMessage as Wire | undefined)?.text),
            signal,
            placed: (id) => reserve(threadId!, id),
            progress: report,
          });
          signal?.throwIfAborted();
          vmId = placed.vmId;
          const notice = placed.notice ?? this.budget?.notice();
          if (notice) this.busyNotices.set(threadId, notice);
        } else vmId = await this.fleet.place(project.id, report, { signal });
      } finally {
        signal?.removeEventListener("abort", stop);
        stop();
      }
    } else vmId = await this.routeSoon(payload);

    signal?.throwIfAborted();
    if (commandId && !previous) {
      // Claimed in one insert: a retry racing this one through placement adopts whatever VM and thread won,
      // and gives back the reservation it made for its own.
      this.store.saveCommand(commandId, vmId, fingerprint, threadId ?? null);
      const claimed = this.store.command(commandId)!;
      if (claimed.fingerprint !== fingerprint) throw new Error("This commandId was already used for another request.");
      const winner = claimed.threadId ?? undefined;
      if (winner !== threadId) {
        if (threadId) {
          this.launches.delete(threadId);
          this.busyNotices.delete(threadId);
        }
        threadId = winner;
      } else if (threadId && claimed.vmId !== vmId) {
        reserve(threadId, claimed.vmId);
        this.busyNotices.delete(threadId);
      }
      vmId = claimed.vmId;
    }
    const outgoing = this.into({ ...payload }, vmId);
    if (threadId) outgoing.threadId = threadId;
    if (launching) {
      const placed = project && this.store.project(project.id);
      // A project is a fresh clone, so threads start in their own worktree unless they ask for the checkout. A project
      // with no remote is not VM Bridge's, so T3 there decides (T3 runs a scratch thread in its own folder).
      if (placed && !outgoing.workspaceStrategy) outgoing.workspaceStrategy = { type: "worktree", baseRef: placed.branch ?? "HEAD" };
    }
    // A fork, such as a side chat, is made on its source thread's VM.
    const created = payload.type === "thread.create" ? str(payload.threadId) : payload.type === "thread.fork" ? str(payload.targetThreadId) : undefined;
    // A cancellable RPC only owns a new thread once it is ready to send. Keep the command claim
    // above so concurrent retries still agree on a VM and generated thread ID.
    const owned = threadId ?? created;
    const claim = owned ? () => this.store.setThreadVm(owned, vmId) : undefined;
    if (!signal) claim?.();
    return { vmId, payload: outgoing, claim };
  }

  /**
   * The local branches one of a project's VMs has: from its checkout while it is awake, else what VM Bridge last
   * read there plus the branches of the threads it last reported.
   */
  async localBranches(projectId: string, vmId: string): Promise<Set<string>> {
    const backend = this.fleet.backend(vmId);
    const live = backend && (await this.readBranches(backend, projectId, vmId));
    if (live) return live;
    const threads = threadsOf(this.shells.get(vmId)).filter((thread) => thread.projectId === projectId);
    const named = threads.flatMap((thread) => (typeof thread.branch === "string" ? [thread.branch] : []));
    return new Set([...this.store.branches(projectId, vmId), ...named]);
  }

  /** Reads a project's local branches from an awake VM and keeps them for while it sleeps. Null when it cannot. */
  private async readBranches(backend: Backend, projectId: string, vmId: string) {
    const cwd = this.store.project(projectId)?.vms.find((entry) => entry.vmId === vmId)?.checkoutPath;
    if (!cwd) return null;
    const listed = await backend.call<{ refs?: Wire[] }>("vcs.listRefs", { cwd, refKind: "local", limit: 200 }, 10_000).catch(() => null);
    if (!listed) return null;
    const names = (listed.refs ?? []).flatMap((ref) => (!ref.isRemote && typeof ref.name === "string" ? [ref.name] : []));
    this.store.setBranches(projectId, vmId, names);
    return new Set(names);
  }

  /** Local branches only some of a project's VMs have: each name with the VMs that have it. */
  async sparseBranches(projectId: string): Promise<Map<string, Set<string>>> {
    const vms = this.store.project(projectId)?.vms.filter((entry) => !entry.distrusted && this.store.vm(entry.vmId)?.state !== "gone") ?? [];
    const holders = new Map<string, Set<string>>();
    if (vms.length < 2) return holders;
    const lists = await Promise.all(vms.map(({ vmId }) => this.localBranches(projectId, vmId)));
    lists.forEach((names, index) => {
      for (const name of names) holders.set(name, (holders.get(name) ?? new Set()).add(vms[index]!.vmId));
    });
    for (const [name, on] of holders) if (on.size === vms.length) holders.delete(name);
    return holders;
  }

  /** Fetches the branch, tag or commit a request starts from, when its VM's new checkout lacks it still (see `Fleet.fetchRef`). */
  async fetchBase(vmId: string, tag: string, payload: Wire) {
    const strategy = payload.workspaceStrategy as Wire | undefined;
    const named = tag === "vcs.switchRef" || tag === "vcs.createWorktree" ? payload.refName : strategy?.type === "root" ? strategy.branch : strategy?.baseRef;
    const ref = str(named);
    const project = ref ? this.targets(payload).projects[0] : undefined;
    const path = project?.vms.find((entry) => entry.vmId === vmId)?.checkoutPath;
    if (ref && path) await this.fleet.fetchRef(vmId, path, ref);
  }

  /** The VMs a new thread starting from `branch` must go to, when only some of the project's VMs have it. */
  private async branchHolders(projectId: string, branch: string | undefined) {
    return branch ? (await this.sparseBranches(projectId)).get(branch) : undefined;
  }

  /**
   * The VM for a new OpenCode worktree, placed as a new top-level thread is. It counts toward that VM's load until
   * placement forgets new launches, as OpenCode's sessions are not T3's to report.
   */
  placeOpenCode(projectId: string, progress: (step: string) => void, detail: (text: string) => void, leaving?: AbortSignal) {
    return this.fleet.placeThread(projectId, {
      detail,
      leaving,
      placed: (vmId) => this.launches.set(`opencode:${crypto.randomUUID()}`, { vmId, at: Date.now() }),
      progress,
      forOpenCode: true,
    });
  }

  /** One of a project's VMs as placement sees it, from the cached shell and the latest resource reading. */
  private load(vm: VmRow): VmLoad {
    const shell = this.shells.get(vm.id);
    const listed = new Set(threadsOf(shell).map((thread) => thread.id));
    const now = Date.now();
    let launched = 0;
    for (const [threadId, launch] of this.launches) {
      if (now - launch.at > launchGraceMs) this.launches.delete(threadId);
      else if (launch.vmId === vm.id && !listed.has(threadId)) launched++;
    }
    const awake = Boolean(this.fleet.backend(vm.id));
    const stats = awake ? this.stats.get(vm.id) : null;
    // A sleeping VM runs nothing. One that is not connected yet, as after VM Bridge restarts, counts the turns
    // its last saved shell had, so it does not look empty until it reconnects.
    const running = vm.state === "sleeping" ? 0 : threadsOf(shell).filter(isWorking).length;
    return {
      vmId: vm.id,
      awake,
      turns: running + launched,
      vcpus: stats?.cpu?.cores ?? sizeOf(vm.provider, vm.size).vcpus,
      memory: stats?.memory ?? null,
      disk: stats?.disk ?? this.stats.lastDisk(vm.id),
    };
  }

  // Worktree setup progress shown while VM Bridge places a new thread

  setupSnapshot(threadId: string) {
    return this.setupProgress.get(threadId) ?? null;
  }

  /**
   * The VM's own setup snapshot for a thread, carrying its busy notice when it has one. T3 has no other place
   * for a notice on a starting thread, and its setup card hides once the agent runs, so the notice goes on
   * the agent stage while T3 leaves it without detail. T3's own detail, such as a failure, wins.
   */
  withBusyNotice(threadId: string, snapshot: Wire): Wire {
    const notice = this.busyNotices.get(threadId);
    if (!notice || !Array.isArray(snapshot.stages)) return snapshot;
    const stages = (snapshot.stages as Wire[]).map((stage) => (stage.id === "agent" && stage.detail == null ? { ...stage, detail: notice } : stage));
    return { ...snapshot, stages };
  }

  reportSetup(threadId: string, detail: string, phase: "running" | "done" | "failed" | "cancelled" = "running") {
    const previous = this.setupProgress.get(threadId);
    const now = new Date().toISOString();
    // A busy VM's notice stays on the stage through the rest of the setup. Failures show their own text.
    const notice = phase === "failed" || phase === "cancelled" ? undefined : this.busyNotices.get(threadId);
    const startedAt = previous?.phase === "running" ? previous.startedAt : now;
    const stage = (previous?.stages as Wire[] | undefined)?.[0];
    this.setupProgress.delete(threadId);
    this.setupProgress.set(threadId, {
      threadId,
      phase,
      startedAt,
      endedAt: phase === "running" ? null : now,
      branch: null,
      baseRef: null,
      worktreePath: null,
      setupScript: null,
      stages: [
        {
          id: "checkout",
          status: phase === "cancelled" ? "skipped" : notice ? "warning" : phase,
          startedAt: stage?.startedAt ?? now,
          endedAt: phase === "running" ? null : now,
          percent: null,
          detail: (notice ?? detail).slice(0, 200),
          tail: [],
        },
      ],
      error: phase === "failed" ? detail.slice(0, 1000) : null,
      sequence: ((previous?.sequence as number | undefined) ?? -1) + 1,
    });
    // Keep the newest 200, dropping settled ones first.
    if (this.setupProgress.size > 200) {
      const settled = [...this.setupProgress].find(([, snapshot]) => snapshot.phase !== "running");
      if (settled) {
        this.setupProgress.delete(settled[0]);
        this.busyNotices.delete(settled[0]);
      }
    }
    this.emit("setup", threadId);
  }

  // Sleeping threads

  /**
   * Starts waking a sleeping VM in the background because a client looks about to use it: a thread opened, a key
   * typed in a composer, a file attached. The message that follows then finds it awake or shares the wake already
   * running (`Fleet.ensure`). It holds no lease: the wake marks the VM active, so the idle sweep puts it back to sleep
   * after the usual idle minutes when no message comes. Never throws; a failed wake is logged by the fleet. `leaving`
   * aborts once the client is gone, when that means nobody needs the VM any more.
   */
  prewake(vmId: string, reason: string, leaving?: AbortSignal) {
    const vm = this.store.vm(vmId);
    if (!vm || vm.distrustedAt !== null || this.fleet.join(vmId, leaving)) return;
    // Only asleep, or about to be: an awake VM needs nothing, and a failed one waits for a message.
    if (vm.state !== "sleeping" && !this.fleet.stoppingWake(vmId)) return;
    if (this.budget && !isFree(vm.provider) && !this.budget.allowsEarlyWake()) return;
    this.traffic.record({ kind: "system", operation: `Waking VM early: ${reason}`, vmId });
    void this.fleet.ensure(vmId, leaving).catch(() => {});
  }

  /** `prewake` for the VM a thread is on. Not for a thread no VM holds yet, nor an archived one. */
  prewakeThread(threadId: string, reason: string) {
    const vmId = this.store.threadVm(threadId);
    if (!vmId || this.shells.get(vmId)?.archivedThreads?.some((row) => row.id === threadId)) return;
    this.prewake(vmId, reason);
  }

  /** Starts a VM's waking notice, with how long its provider's latest wakes took when there are any. */
  private showWake(vmId: string, fromSleep: boolean) {
    const vm = this.store.vm(vmId);
    if (!vm) return;
    const label = providers[vm.provider].label;
    let message = `Reconnecting to the ${label} VM...`;
    if (fromSleep) {
      const typical = median(this.store.recentWakeMs(vm.provider));
      message = typical === null ? `Waking the ${label} VM...` : `Waking the ${label} VM, about ${roughly(typical)}`;
      // Once a month past 80% of the budget, the wake also says how much of it is used.
      const budgetNotice = this.budget?.notice();
      if (budgetNotice) message = `${message} ${budgetNotice}`;
    }
    this.wakeNotices.set(vmId, { id: crypto.randomUUID(), startedAt: new Date().toISOString(), message, fromSleep, failedAt: null });
    this.emit("wake", vmId);
  }

  private showWakeFailed(vmId: string, reason: string) {
    const notice = this.wakeNotices.get(vmId);
    const vm = this.store.vm(vmId);
    if (!notice || !vm) return;
    const label = providers[vm.provider].label;
    const message = `${notice.fromSleep ? `Could not wake the ${label} VM` : `Could not reconnect to the ${label} VM`}: ${reason}`.slice(0, 300);
    this.wakeNotices.set(vmId, { ...notice, message, failedAt: new Date().toISOString() });
    this.emit("wake", vmId);
  }

  /**
   * The cached projection of a thread on a sleeping VM, with its VM's waking notice when one is showing, and a notice
   * for each message held for the thread until its VM is back (see `holdsMessage`).
   */
  sleepingProjection(threadId: string, vmId: string): Projection | null {
    const projection = this.store.projection<Projection>(threadId, vmId);
    if (!projection) return projection;
    const wake = this.wakeNotices.get(vmId);
    const notices: Notice[] = wake
      ? [{ id: wake.id, level: wake.failedAt ? "error" : "info", status: wake.failedAt ? "failed" : "running", message: wake.message, startedAt: wake.startedAt, completedAt: wake.failedAt }]
      : [];
    for (const held of this.store.heldCommands(vmId)) {
      if (held.payload.type !== "message.dispatch" || held.payload.threadId !== threadId) continue;
      const text = str((held.payload.message as Wire | undefined)?.text)?.trim() ?? "";
      const at = new Date(held.createdAt).toISOString();
      const quoted = text.length > 200 ? `${text.slice(0, 200)}...` : text;
      const message = `Sent once the VM is back${quoted ? `: "${quoted}"` : "."}`;
      notices.push({ id: held.id, level: "info", status: "completed", message, startedAt: at, completedAt: at });
    }
    if (!notices.length) return projection;
    const turnItems = [...(projection.turnItems ?? [])];
    const visible = [...(projection.visibleTurnItems ?? [])];
    for (const notice of notices) {
      const item = {
        ...notice,
        threadId,
        type: "system_notice",
        runId: null,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: Math.max(0, ...turnItems.map((entry) => entry.ordinal ?? 0)) + 1,
        title: null,
        updatedAt: notice.completedAt ?? notice.startedAt,
      };
      turnItems.push(item);
      visible.push({ position: (visible.at(-1)?.position ?? -1) + 1, visibility: "synthetic", sourceThreadId: threadId, sourceItemId: item.id, item });
    }
    return { ...projection, turnItems, visibleTurnItems: visible };
  }

  /** Notes a sequence of the thread a device got from its VM while awake (see `liveThreads`). */
  sawLive(clientId: string, vmId: string, threadId: string, sequence: unknown) {
    if (typeof sequence !== "number") return;
    const key = `${clientId}\n${threadId}`;
    const seen = this.liveThreads.get(key);
    if (seen?.vmId !== vmId || sequence > seen.sequence) this.liveThreads.set(key, { vmId, sequence });
  }

  /** Notes that a device got the saved copy of a thread, so it loads the thread whole once its VM is awake. */
  sawSaved(clientId: string, threadId: string) {
    this.liveThreads.delete(`${clientId}\n${threadId}`);
  }

  /** The `afterSequence` a device may resume the thread's stream from, if it holds the thread as its VM sent it. */
  resumable(clientId: string, vmId: string, threadId: string, afterSequence: unknown) {
    const seen = this.liveThreads.get(`${clientId}\n${threadId}`);
    return typeof afterSequence === "number" && seen?.vmId === vmId && afterSequence <= seen.sequence ? afterSequence : undefined;
  }

  shellSequence(vmId: string) {
    return this.shells.get(vmId)?.snapshotSequence ?? 0;
  }

  /**
   * Saves a thread's projection, only from the VM holding the thread. `stamp` is its shell row when the projection was
   * read: by default the row VM Bridge has now, which a later change to the thread moves on and saves again.
   */
  cacheProjection(threadId: string, vmId: string, projection: unknown, stamp = this.stampOf(vmId, threadId)) {
    const value = projection as Projection | null;
    if (value?.thread?.id !== threadId || this.store.threadVm(threadId) !== vmId) return;
    this.store.saveProjection(threadId, vmId, value.updatedAt ?? null, stamp, value);
  }

  private rowOf(vmId: string, threadId: string): Row | undefined {
    return threadsOf(this.reported.get(vmId)).find((row) => row.id === threadId);
  }

  private stampOf(vmId: string, threadId: string) {
    const row = this.rowOf(vmId, threadId);
    return row ? threadStamp(row) : null;
  }

  /**
   * Saves a thread's whole history. T3's `getThreadProjection` answers with only its newest turns, which would leave a
   * long thread without the rest while its VM sleeps.
   */
  private async saveThread(backend: Backend, vmId: string, row: Row, signal?: AbortSignal) {
    const stamp = threadStamp(row);
    const { projection } = await backend.json<{ projection?: unknown }>(`/api/orchestration/threads/${encodeURIComponent(row.id)}`, { signal });
    this.cacheProjection(row.id, vmId, projection, stamp);
  }

  /**
   * Saves a thread again shortly after it changed, once no turn runs in it: a running turn changes it many times a
   * second, and its VM only sleeps after the turn ends. A change during the save saves it again.
   */
  refreshProjectionSoon(vmId: string, threadId: string) {
    if (this.projectionRefreshes.has(threadId)) return;
    const timer = setTimeout(() => {
      const backend = this.fleet.backend(vmId);
      const row = this.rowOf(vmId, threadId);
      if (!backend || !row || isWorking(row)) return void this.projectionRefreshes.delete(threadId);
      void this.saveThread(backend, vmId, row)
        .catch(() => {})
        .finally(() => {
          this.projectionRefreshes.delete(threadId);
          if (this.stampOf(vmId, threadId) !== threadStamp(row)) this.refreshProjectionSoon(vmId, threadId);
        });
    }, 350);
    this.projectionRefreshes.set(threadId, timer);
  }

  /**
   * Saves each of a VM's threads with no copy yet, then each whose row changed since its copy, a few at a time. Returns
   * within `budgetMs`, starting no save after it: a thread not saved by then, or whose save fails, keeps its last copy.
   */
  private async saveThreads(vmId: string, backend: Backend, shell: Shell, budgetMs: number) {
    const stamps = this.store.projectionStamps(vmId);
    const queue = threadsOf(shell)
      .filter((row) => this.store.threadVm(row.id) === vmId && stamps.get(row.id) !== threadStamp(row))
      .sort((a, b) => Number(stamps.has(a.id)) - Number(stamps.has(b.id)));
    const deadline = Date.now() + budgetMs;
    const next = async (): Promise<void> => {
      const row = queue.shift();
      if (!row || Date.now() >= deadline || this.fleet.backend(vmId) !== backend) return;
      await this.saveThread(backend, vmId, row, AbortSignal.timeout(Math.max(deadline - Date.now(), 1))).catch(() => {});
      return next();
    };
    await Promise.race([Promise.all([next(), next(), next()]), sleep(budgetMs)]);
  }

  /** Before a sleep the idle sweep did not decide on, such as one asked for on the dashboard: saves what changed. */
  async saveBeforeSleep(vmId: string) {
    const backend = this.fleet.backend(vmId);
    if (!backend) return;
    const shell = this.reported.get(vmId);
    await Promise.all([this.keepBranches(vmId, backend), shell && this.saveThreads(vmId, backend, shell, this.sleepSaveMs)]);
  }

  /** Keeps the local branches of each project on an awake VM, so the project's branch list still has them while it is away. */
  private async keepBranches(vmId: string, live: Backend) {
    const projects = this.store.projects().filter((project) => project.vms.some((entry) => entry.vmId === vmId));
    await Promise.all(projects.map((project) => this.readBranches(live, project.id, vmId)));
  }

  /** Stops the commands `vmbridge exec` runs on a VM that is about to go. Set by them (see exec.ts). */
  stopCommands: (vmId: string, why: string) => Promise<void> = async () => {};

  /** Puts a VM to sleep because someone asked to, whatever runs on it. */
  async sleepNow(vmId: string) {
    this.fleet.checkMoving(vmId);
    await this.stopCommands(vmId, "The VM was put to sleep");
    await Promise.all([this.saveBeforeSleep(vmId), this.keepFiles(vmId)]);
    await this.fleet.sleep(vmId);
  }

  async deleteVm(vmId: string) {
    this.fleet.checkMoving(vmId);
    await this.stopCommands(vmId, "The VM was deleted");
    await this.fleet.destroy(vmId);
    this.emit("shell");
  }

  // Idle sleep

  /**
   * Sleeps VMs idle longer than their provider's minutes. The VM's own shell decides: a running
   * turn, queued work, a pending approval, or an automation about to run keeps it awake, and so does an agent running
   * in OpenCode, or on a linked machine VM Bridge cannot ask. An idle VM still running with older sign-ins restarts T3 to take the new ones, and one about to sleep
   * first moves to a newer T3, as nobody waits for it then.
   * A VM the user asked to sleep when done does not wait out the minutes, but waits for its background tasks.
   */
  async sweep(now = Date.now()) {
    const sleeps: Promise<unknown>[] = [];
    for (const vm of this.store.vms()) {
      if (vm.distrustedAt !== null) {
        // Its provider did not stop it when asked, or VM Bridge itself stopped first. It must not keep running.
        if (vm.state !== "sleeping" && vm.state !== "gone") sleeps.push(this.fleet.sleep(vm.id).catch(() => {}));
        continue;
      }
      // Automations need their VM awake to run. One that came due since the VM slept, as while VM Bridge was stopped,
      // also wakes it: T3 then runs it or moves it on.
      const due = (at: number | null) => at !== null && now >= at - scheduleLeadMs && (vm.lastSleptAt ?? 0) < at;
      const openCode = this.store.snapshot<number>(vm.id, "opencode_due");
      // A pending timer can pass while the provider is confirming sleep. Only a successful
      // start or a new schedule consumes it. A failed start gets two more sweeps to recover.
      const attempt = this.scheduledStarts.get(vm.id);
      if (attempt && attempt.at !== openCode) this.scheduledStarts.delete(vm.id);
      const needsOpenCode = openCode !== null && now >= openCode - scheduleLeadMs && (attempt?.at !== openCode || (!attempt.running && attempt.failures < 3));
      const wake = vm.state === "sleeping" && (needsOpenCode || due(this.nextRun(vm.id)));
      if (vm.own?.thread && !this.fleet.reserved(vm.id)) this.wakeFinished(vm);
      const retry = vm.state === "error" && !this.fleet.waitingForMachine(vm.id);
      const start = needsOpenCode && (vm.state === "ready" || vm.state === "busy" || retry);
      if ((wake || start) && (isFree(vm.provider) || !this.budget?.refusal())) {
        if (vm.state === "sleeping") this.traffic.record({ kind: "system", operation: "Waking VM for an automation", vmId: vm.id });
        // machine starts T3 too, but a slow or failed T3 connection must not block OpenCode.
        if (needsOpenCode) {
          const current = attempt?.at === openCode ? attempt : { at: openCode, failures: 0, running: false };
          current.running = true;
          this.scheduledStarts.set(vm.id, current);
          void this.fleet
            .machine(vm.id)
            .then(() => this.fleet.opencode(vm.id))
            .then(() => {
              // Explicit sleep can take the machine away while OpenCode is starting and save the same timer again.
              if (this.fleet.machineReady(vm.id) && this.store.snapshot<number>(vm.id, "opencode_due") === openCode) {
                this.store.saveSnapshot(vm.id, "opencode_due", null);
              }
              if (this.scheduledStarts.get(vm.id) === current) this.scheduledStarts.delete(vm.id);
            })
            .catch(() => {
              current.running = false;
              current.failures++;
            });
          continue;
        }
        void this.fleet.ensure(vm.id).catch(() => {});
      }
      // Failed while it may still run, with no connection to T3: it sleeps once idle as long, unless an agent it was kept
      // up for still works. One waiting for its provider to have a machine for it is not running, and the fleet keeps
      // trying to bring it back.
      const minutes = this.fleet.idleMinutes(vm.provider);
      if (vm.state === "error" && mayBeAwake(vm) && !this.fleet.leased(vm.id) && !this.fleet.waitingForMachine(vm.id) && now - (vm.lastActivityAt ?? vm.createdAt) >= minutes * 60_000) {
        sleeps.push(this.sleepFailed(vm, minutes, now).catch(() => {}));
      }
    }
    // Side by side, a few at a time: one that does not answer takes 30 seconds, and the others need not wait for it.
    const connected = this.fleet.connected();
    const next = async (): Promise<void> => {
      const vmId = connected.shift();
      if (vmId === undefined) return;
      await this.sweepVm(vmId, now).catch((error: unknown) => {
        this.traffic.record({ kind: "system", operation: "idle sweep", vmId, status: "error", reason: message(error) });
      });
      return next();
    };
    await Promise.all([...sleeps, next(), next(), next(), next()]);
    // Retry failed file updates last and in the background so a stuck VM never delays idle checks or wakes for other VMs.
    void this.fleet.shareCredentials(true).catch(() => {});
  }

  /** The idle sweep of one connected VM. */
  private async sweepVm(vmId: string, now: number) {
    if (this.moving.has(vmId)) return;
    // Before anything that leaves a VM for a later sweep: deleted, it would lose what runs in its terminals all the same.
    // Not waited for, as it can take minutes, in which the other VMs need their sweeps.
    if (!this.fleet.reserved(vmId) && (await this.fleet.ending(vmId))) {
      void this.moveVm(vmId);
      return;
    }
    const backend = this.fleet.backend(vmId);
    const vm = this.store.vm(vmId);
    if (!backend || !vm || this.fleet.leased(vmId) || this.fleet.writingCredentials(vmId)) return;
    const shell = await backend.json<Shell>("/api/orchestration/shell").catch((error: unknown) => {
      // Once until it answers again: this runs every 15 seconds. A VM that disconnected meanwhile is logged as that.
      if (this.fleet.backend(vmId) === backend && !this.unanswered.has(vmId)) {
        this.unanswered.add(vmId);
        this.traffic.record({ kind: "system", operation: "Idle check failed", vmId, status: "error", reason: message(error) });
      }
      return null;
    });
    if (!shell) return;
    this.unanswered.delete(vmId);
    const minutes = this.fleet.idleMinutes(vm.provider);
    const idleMs = minutes * 60_000;
    // Only asked when the VM would otherwise restart or sleep, as asking runs a command on it. A busy OpenCode counts as
    // activity, so the next sweeps leave it for another idle period.
    const idle = now - (vm.lastActivityAt ?? vm.createdAt) >= idleMs;
    const done = vm.sleepWhenDone && !threadsOf(shell).some(inBackground);
    const due = this.fleet.stale(vmId) || idle || done;
    const openCode = due && !hasLiveWork(shell) && (await this.fleet.openCodeBusy(vmId));
    if (!openCode && (await this.updateCredentials(vmId, shell))) return;
    if (hasLiveWork(shell) || openCode || this.runDue(vmId, now) || (due && this.awaitsLinked(vmId, threadsOf(shell)))) {
      this.fleet.touch(vmId, now);
      this.setBusy(vmId, hasLiveWork(shell));
      await this.fleet.keepAlive(vmId).catch(() => {});
      return;
    }
    this.setBusy(vmId, false);
    this.updateForModels(vmId);
    // An update holds the VM awake until it is done. The user may have taken a sleep back while the VM was asked what runs.
    const wanted = () => idle || (done && this.store.vm(vmId)?.sleepWhenDone);
    // One that is moving neither sleeps nor updates here: its move takes it out of use, and gives it the newer T3.
    if (this.fleet.leased(vmId) || this.fleet.moving(vmId) || !wanted()) return;
    if (vm.own?.thread && (await this.deleteFinished(vmId, shell))) return;
    let current: Shell | undefined = shell;
    if (this.fleet.t3Update(vm)) {
      await this.restartT3(vmId);
      // Used meanwhile, so it stays awake another idle period. Failed or not, an update never keeps it from sleeping.
      if (this.store.vm(vmId)?.lastActivityAt !== vm.lastActivityAt || !wanted()) return;
      current = undefined;
    }
    this.traffic.record({ kind: "system", operation: idle ? `Idle ${minutes} min, sleeping VM` : "Work done, sleeping VM", vmId });
    await this.sleepVm(vmId, current, vm.lastActivityAt);
  }

  /** Wakes a VM made for one thread that has none open anymore, once, so the sweep can look whether it may go. */
  private wakeFinished({ id, state }: VmRow) {
    const kept = () => this.traffic.problems().vms.get(id)?.startsWith("Not deleted") === true;
    const shell = this.shells.get(id);
    if (!shell || mainThreads(shell.threads).length || !this.store.threads().some((thread) => thread.vmId === id)) {
      // In use again: why it stayed no longer matters.
      if (this.looked.get(id) !== false && kept()) this.traffic.record({ kind: "provider", operation: finishedCheck, vmId: id, status: "ok" });
      this.looked.set(id, false);
      return;
    }
    if (state !== "sleeping" || this.looked.get(id) || this.budget?.refusal()) return;
    this.looked.set(id, true);
    // Looked at before VM Bridge restarted.
    if (kept()) return;
    this.traffic.record({ kind: "system", operation: "Waking VM to see whether it can be deleted", vmId: id });
    void this.fleet.ensure(id).catch(() => {});
  }

  /**
   * Deletes an idle VM made for one thread once that thread is archived and nothing on the VM would be lost, which the VM
   * itself is asked right before. Whenever that is in doubt the VM stays, and its card says why. Returns whether it is gone.
   */
  private async deleteFinished(vmId: string, shell: Shell) {
    const open = (latest: Shell) => mainThreads(latest.threads).length > 0 || hasLiveWork(latest) || this.store.heldCommands(vmId).length > 0;
    if (open(shell)) return false;
    this.looked.set(vmId, true);
    const found: { reason: string | null; clear: boolean } = { reason: null, clear: false };
    const deleted = await this.fleet
      .destroy(vmId, async (live, box) => {
        found.reason = this.tied(vmId) ?? (await this.unarchived(live)) ?? (await unsavedWork(box));
        if (found.reason) return false;
        // That took a while: the thread may be back, or a message for it on its way.
        found.clear = !open(await live.json<Shell>("/api/orchestration/shell")) && !this.tied(vmId);
        return found.clear;
      })
      .catch(async (error: unknown) => {
        found.reason = `${found.clear ? "The provider could not delete it" : "It could not be checked"}. ${message(error)}`;
        // Its connection was already gone when the provider refused, so nothing else would put it to sleep.
        if (found.clear) await this.fleet.sleep(vmId).catch(() => {});
        return false;
      });
    if (deleted) {
      this.traffic.record({ kind: "system", operation: "Deleted a VM: its thread is archived and its work is pushed", vmId });
      this.emit("shell");
    } else if (found.reason) this.traffic.record({ kind: "provider", operation: finishedCheck, vmId, status: "error", reason: found.reason });
    return deleted;
  }

  /** Why a VM without open threads does not count as finished. T3 lists archived threads apart from its shell, and deleted ones nowhere. */
  private async unarchived(live: Backend) {
    const { threads } = await live.call<{ threads: Row[] }>("orchestration.getArchivedShellSnapshot", {}, 30_000);
    if (!mainThreads(threads).length) return "It has no archived thread.";
    const waits = threads.some((thread) => pendingTasks(thread).length > 0);
    return waits ? "Its thread still waits for a task." : null;
  }

  /** Why a VM is still needed although its thread is done, apart from its files. */
  private tied(vmId: string) {
    const schedule = this.schedules.get(vmId);
    if (!schedule) return "T3 on it did not say whether it has automations.";
    if (schedule.tasks.length) return "It has an automation.";
    if (this.store.openCodeVm(vmId)?.opencodePassword) return "OpenCode was used on it, which does not say when it is done.";
    if (this.settings.get("peerRoutes").some((route) => route.target === vmId)) return "Agents on another VM are linked to it.";
    return null;
  }

  /**
   * As VM Bridge stops: puts every awake VM the idle sweep would not keep awake to sleep, however recently it was used,
   * as nothing would put it to sleep later. Gives up after `timeoutMs`, so stopping cannot hang on a slow provider.
   */
  async sleepIdle(timeoutMs: number, now = Date.now()) {
    const sleeping = Promise.all(
      this.fleet.connected().map(async (vmId) => {
        if (this.fleet.leased(vmId) || this.runDue(vmId, now)) return;
        const shell = await this.fleet.backend(vmId)?.json<Shell>("/api/orchestration/shell").catch(() => null);
        if (!shell || hasLiveWork(shell) || this.awaitsLinked(vmId, threadsOf(shell))) return;
        this.traffic.record({ kind: "system", operation: "VM Bridge stopping, sleeping VM", vmId });
        await this.sleepVm(vmId, shell);
      }),
    ).catch(() => {});
    await Promise.race([sleeping, sleep(timeoutMs)]);
  }

  /**
   * Sign-ins changed: every awake VM gets the new ones written now, and those with nothing running restart
   * T3 so their agents get them too. Busy VMs restart in a later sweep, once idle; sleeping ones when they wake.
   */
  async credentialsChanged() {
    await this.fleet.shareCredentials();
    await Promise.all(
      this.fleet.connected().map(async (vmId) => {
        const shell = await this.fleet.backend(vmId)?.json<Shell>("/api/orchestration/shell").catch(() => null);
        if (shell) await this.updateCredentials(vmId, shell);
      }),
    );
  }

  /** Restarts T3 on an idle VM running with older sign-ins. Returns whether it tried. */
  private async updateCredentials(vmId: string, shell: Shell) {
    if (!this.fleet.stale(vmId) || hasLiveWork(shell) || this.fleet.leased(vmId)) return false;
    await this.restartT3(vmId);
    return true;
  }

  /** Restarts T3 on a VM with the current sign-ins and T3 version (see `Fleet.restart`), unless an agent works there. */
  private restartT3(vmId: string) {
    return this.fleet
      .restart(vmId, async (live) => !hasLiveWork(await live.json<Shell>("/api/orchestration/shell")) && !(await this.fleet.openCodeBusy(vmId)))
      .catch(() => {});
  }

  /**
   * Keeps what a VM going away has, for while it is away: its changed threads, its branches, so the project's branch
   * list and placement still know them, its worktrees' files, for the "@" menu, and the sessions `vmbridge resume` lists.
   */
  private async keepForAway(vmId: string, live: Backend, shell: Shell) {
    const projects = this.store.projects().filter((project) => project.vms.some((entry) => entry.vmId === vmId));
    const listing = this.keepFiles(vmId, shell);
    const syncing = Promise.race([Promise.all(projects.map(({ id }) => syncWorktrees(this.store, this.fleet, id, { only: vmId }))), sleep(this.sleepSaveMs)]);
    await this.saveThreads(vmId, live, this.owned(vmId, shell), this.sleepSaveMs);
    await this.keepBranches(vmId, live);
    await Promise.all([listing, syncing]);
  }

  /**
   * The provider takes an awake VM's machine back in a couple of minutes. An idle VM goes to sleep, so nothing brings it
   * back before someone needs it. One at work keeps what a sleep would, so its threads stay readable while it is away:
   * its turns run on until the machine stops, and T3 goes on with them once it is back.
   */
  private async saveBeforeReclaim(vmId: string) {
    const started = performance.now();
    const backend = this.fleet.backend(vmId);
    const shell = await backend?.json<Shell>("/api/orchestration/shell").catch(() => null);
    if (!backend || !shell) return;
    await this.sleepVm(vmId, shell);
    if (this.fleet.backend(vmId) !== backend) return;
    const status = await this.keepForAway(vmId, backend, shell).then(
      () => "ok" as const,
      () => "error" as const,
    );
    this.traffic.record({ kind: "system", operation: "Save threads before the VM is taken back", vmId, status, durationMs: Math.round(performance.now() - started) });
  }

  /** Notes the memory each awake VM uses, for how much its project needs (see picker.ts), when one project alone uses it. */
  recordMemory() {
    for (const vmId of this.fleet.connected()) {
      const stats = this.stats.get(vmId);
      // A VM that did not answer keeps its last reading, which may be of another project's work by now.
      if (!stats || this.countedStats.has(stats)) continue;
      this.countedStats.add(stats);
      const { memory } = stats;
      const vm = this.store.vm(vmId);
      // Some containers show their host's memory, which says nothing about the project.
      if (!memory || !vm || (!providers[vm.provider].existingMachines && memory.total > sizeOf(vm.provider, vm.size).memoryGb * 1.25 * 2 ** 30)) continue;
      const [project, another] = this.workingProjects(vmId);
      if (project && !another) this.store.recordMemory(project, memory.used);
    }
  }

  /** The projects whose threads work on a VM now, or the only one it has. */
  private workingProjects(vmId: string) {
    const here = this.store.projects().flatMap((project) => (project.vms.some((entry) => entry.vmId === vmId) ? [project.id] : []));
    const working = new Set(this.vmThreads(vmId).filter(isWorking).map((thread) => thread.projectId));
    return here.length > 1 ? here.filter((id) => working.has(id)) : here;
  }

  /** An agent asked for more memory: its project needs more than all of the VM's, so the VM wakes with more. */
  private async addMemory(vmId: string) {
    const vm = this.store.vm(vmId);
    const box = this.fleet.box(vmId);
    const total = this.stats.get(vmId)?.memory?.total;
    if (!vm || !box || !total || this.moving.has(vmId) || this.fleet.reserved(vmId) || !this.fleet.canGrow(vm)) return;
    // Before the move, so that one request never moves the VM twice.
    const removed = await box.run(`rm ${needMemoryPath}`).catch(() => null);
    if (!removed?.ok) return;
    const projects = this.workingProjects(vmId);
    // The size a VM wakes at comes from its projects, so without one a restart would bring nothing.
    if (!projects.length) return;
    for (const projectId of projects) this.store.recordMemory(projectId, total);
    await this.moveVm(vmId, "memory");
  }

  /**
   * Puts a VM its provider soon deletes, or one that needs more memory, to sleep, busy or not, and wakes it on a new
   * machine, where T3 goes on with the interrupted turns. One near its end that could only be paused stays asleep: awake
   * again, it would be as close to it.
   */
  private async moveVm(vmId: string, why: "ending" | "memory" = "ending") {
    const vm = this.store.vm(vmId);
    if (!vm) return;
    const { label } = providers[vm.provider];
    this.moving.add(vmId);
    this.traffic.record({ kind: "system", operation: why === "memory" ? "An agent asked for more memory, moving the VM to a bigger machine" : "Longest run reached, moving the VM to a new machine", vmId });
    try {
      await Promise.all([this.saveBeforeSleep(vmId), this.keepFiles(vmId)]);
      // Put to sleep from the dashboard meanwhile, it stays asleep.
      if (!(await this.fleet.sleep(vmId))) return;
      if (why === "memory" || this.store.vm(vmId)?.checkpoint) {
        // A failed wake is on record, and the files are safe: the next request tries again.
        await this.fleet.ensure(vmId).catch(() => {});
        return;
      }
      this.traffic.record({ kind: "system", operation: "Could not move the VM to a new machine, paused it", vmId, status: "error" });
      this.fleet.emit("notice", { tag: vmId, title: `${vm.name} is paused`, body: `Its time at ${label} is nearly up, and it could not be moved to a new machine. Open it to try again.` });
    } catch (error) {
      this.traffic.record({ kind: "system", operation: `Could not move the VM: ${message(error)}`, vmId, status: "error" });
      // It runs until its end, so its work goes on and can be pushed.
      await this.fleet.ensure(vmId).catch(() => {});
      // Still due to be moved: the next sweep tries again.
      if (why === "memory" || (await this.fleet.ending(vmId))) return;
      this.fleet.emit("notice", { tag: vmId, title: `${label} deletes ${vm.name} in a few minutes`, body: "Its files could not be saved. Push the work you want to keep." });
    } finally {
      this.moving.delete(vmId);
    }
  }

  /** Puts a failed VM to sleep that was idle `minutes`, unless an agent still works on it. */
  private async sleepFailed(vm: VmRow, minutes: number, now: number) {
    if (await this.fleet.openCodeBusy(vm.id)) {
      this.fleet.touch(vm.id, now);
      await this.fleet.keepAlive(vm.id);
      return;
    }
    // Someone may have used it while the agents were asked.
    if (this.fleet.leased(vm.id) || this.store.vm(vm.id)?.lastActivityAt !== vm.lastActivityAt) return;
    this.traffic.record({ kind: "system", operation: `Failed and idle ${minutes} min, sleeping VM`, vmId: vm.id });
    await this.fleet.sleep(vm.id);
  }

  /**
   * Keeps what an idle VM has for while it is away. Answers what its T3 lists now, or null when work started meanwhile.
   * `usedAt` is when it was last used as whoever found it idle read it.
   */
  private async settle(vmId: string, live: Backend, shell: Shell, usedAt: number | null | undefined) {
    await this.keepForAway(vmId, live, shell);
    // Caching took a while: work may have started on the VM meanwhile.
    const latest = await live.json<Shell>("/api/orchestration/shell");
    if (hasLiveWork(latest) || (await this.fleet.openCodeBusy(vmId))) return null;
    // A prompt or a key that came after an agent was asked is work it did not know of.
    if (this.store.vm(vmId)?.lastActivityAt !== usedAt) return null;
    const own = this.owned(vmId, latest);
    this.reported.set(vmId, own);
    this.store.saveSnapshot(vmId, "shell", own);
    this.dropShown(vmId);
    this.overlay(vmId);
    return latest;
  }

  /**
   * Puts an idle VM to sleep, saving its changed threads first so they stay readable. `usedAt` is when it was last used
   * as whoever found it idle read it.
   */
  private async sleepVm(vmId: string, known?: Shell, usedAt = this.store.vm(vmId)?.lastActivityAt) {
    const shell = known ?? (await this.fleet.backend(vmId)?.json<Shell>("/api/orchestration/shell").catch(() => null));
    if (!shell || hasLiveWork(shell) || this.fleet.leased(vmId)) return;
    await this.fleet.sleep(vmId, async (live) => (await this.settle(vmId, live, shell, usedAt)) !== null).catch(() => {});
    this.bump();
    this.emit("shell");
  }

  /**
   * Takes an awake VM out of use for its move to `label` (see moves.ts), as a sleep would, and says so in its threads.
   * Answers its machine and what T3 listed there last, or null while something runs on it.
   */
  async detach(vmId: string, label: string, taken: () => void) {
    const usedAt = this.store.vm(vmId)?.lastActivityAt;
    const shell = await this.fleet.backend(vmId)?.json<Shell>("/api/orchestration/shell").catch(() => null);
    if (!shell || hasLiveWork(shell) || this.fleet.leased(vmId)) return null;
    let last: Shell | null = null;
    const box = await this.fleet.detach(vmId, async (live) => (last = await this.settle(vmId, live, shell, usedAt)) !== null, taken);
    if (!box || !last) return null;
    const message = `Moving to ${label}. Messages sent now go out once the VM is there.`;
    this.wakeNotices.set(vmId, { id: crypto.randomUUID(), startedAt: new Date().toISOString(), message, fromSleep: false, failedAt: null });
    this.emit("wake", vmId);
    this.bump();
    this.emit("shell");
    return { box, shell: last as Shell };
  }

  /** Keeps the files of each worktree on an awake VM for the "@" menu while it sleeps. Bounded, so it never holds a sleep up. */
  async keepFiles(vmId: string, shell = this.shells.get(vmId)) {
    const box = this.fleet.box(vmId);
    if (box && shell) await this.files?.capture(vmId, box, this.worktrees(vmId, shell));
  }

  /** Each project's checkout on a VM, and the worktree of each of its open threads there. */
  private worktrees(vmId: string, shell: Shell): Worktree[] {
    const found = new Map<string, Worktree>();
    for (const project of this.store.projects()) {
      const path = project.vms.find((entry) => entry.vmId === vmId)?.checkoutPath;
      if (path) found.set(path, { projectId: project.id, path });
    }
    for (const thread of this.owned(vmId, shell).threads ?? []) {
      const path = str(thread.worktreePath);
      const projectId = str(thread.projectId);
      if (path && projectId && this.store.project(projectId)?.vms.some((entry) => entry.vmId === vmId)) found.set(path, { projectId, path });
    }
    return [...found.values()];
  }

  private setBusy(vmId: string, busy: boolean) {
    const vm = this.store.vm(vmId);
    if (!vm || !["ready", "busy"].includes(vm.state)) return;
    const state = busy ? "busy" : "ready";
    if (vm.state !== state) {
      this.store.updateVm(vmId, { state });
      this.fleet.emit("changed");
    }
  }

  /** Threads on a VM, for the dashboard. */
  vmThreads(vmId: string) {
    return threadsOf(this.shells.get(vmId));
  }

  close() {
    this.emit("close");
    for (const timer of this.projectionRefreshes.values()) clearTimeout(timer);
  }
}

/** One VM's part of the merged shell, as `Hub.shell` compares it with what the shell it keeps was built from. */
interface ShellSource {
  vmId: string;
  shell: Shell;
  gone: boolean;
  environments: string;
}

const sameSources = (kept: ShellSource[], now: ShellSource[]) =>
  kept.length === now.length &&
  kept.every((source, index) => {
    const current = now[index]!;
    return source.vmId === current.vmId && source.shell === current.shell && source.gone === current.gone && source.environments === current.environments;
  });

const environmentsKey = (environments: Environments | undefined) => (environments ? `${environments.vm}\n${environments.client}` : "");

/** A notice shown at the end of a thread on a sleeping VM, as a T3 system notice. */
interface Notice {
  id: string;
  level: "info" | "error";
  status: "running" | "completed" | "failed";
  message: string;
  startedAt: string;
  completedAt: string | null;
}

interface WakeNotice {
  /** Its turn item's ID. A failure keeps it, so the notice changes in place. */
  id: string;
  startedAt: string;
  message: string;
  fromSleep: boolean;
  failedAt: string | null;
}

/** A duration as the waking notice gives it: whole seconds, or minutes from 90 seconds. */
function roughly(ms: number) {
  const seconds = Math.max(1, Math.round(ms / 1000));
  return seconds < 90 ? `${seconds} s` : `${Math.round(seconds / 60)} min`;
}

/** The values of a stream chunk; nothing for other frames. */
function chunks(frame: Frame): Wire[] {
  return frame._tag === "Chunk" && Array.isArray(frame.values) ? (frame.values as Wire[]) : [];
}
