// What a paired device may ask for when it was paired for less than everything: to view only, for some projects, or for
// the `vb` VM commands alone. Anything not listed here is refused, so a request VM Bridge learns later is too.
import { once } from "node:events";
import type { DeviceAccess } from "@vmbridge/contracts";
import { bridgeScopes, type Hub } from "./hub.ts";
import { isPathKey, projectForPath, vmForPath } from "./paths.ts";
import { str, threadsOf, type Row, type Shell, type Wire } from "./types.ts";

export const isLimited = (access: DeviceAccess) => access.level !== "full" || access.projects !== null;

/** Why a limited device was refused. Safe to show it. */
export class NotAllowed extends Error {}

const refusedView = "This device can only view.";
const refusedProject = "This device was not paired for that project.";
const refusedRequest = "This device was not paired for this.";

/** T3's scopes for a device, by which its clients hide what they may not do. VM Bridge checks each request itself. */
export function deviceScopes(access: DeviceAccess, managesLinks: boolean): string[] {
  if (access.level === "vms") return [];
  if (access.level === "view") return ["orchestration:read", "filesystem:read"];
  // No terminals: one is a shell on the whole VM, which can hold other projects. No settings: they are every project's.
  if (access.projects) return ["orchestration:read", "orchestration:operate", "filesystem:read", "filesystem:write", "source-control:write", "preview:operate"];
  return managesLinks ? [...bridgeScopes, "access:write"] : bridgeScopes.filter((scope) => scope !== "access:read");
}

/** `vb cp`. It moves files to and from a VM, which `vb exec` could do too. */
const copyRoute = /^\/api\/vmbridge\/copies\/[^/]+\/./;
const vmRoute = /^\/api\/vmbridge\/vms(?:\/[^/]+(?:\/(?:wake|sleep))?)?$/;
const readRoute = /^\/api\/(?:projects|orchestration\/(?:shell|threads\/[^/]+(?:\/(?:bounded|history|transcript))?)|preview-stream\/download)$/;

/** Whether a device may use an HTTP route at all. What a route answers is narrowed further where it is answered. */
export function allowsRoute(access: DeviceAccess, method: string, path: string): boolean {
  if (!isLimited(access)) return true;
  if (access.level === "vms") return vmRoute.test(path) || copyRoute.test(path) || (path === "/api/vmbridge/exec" && method === "POST");
  // A VM can hold other projects, so a device for some of them gets none of the VM commands.
  if (vmRoute.test(path)) return method === "GET" && access.projects === null;
  if (method === "GET") return readRoute.test(path);
  if (method !== "POST") return false;
  if (path === "/api/pull-requests/diff" || /^\/api\/auth\/websocket-ticket(?:\/(?:rpc|media))?$/.test(path)) return true;
  return access.level === "full" && (path === "/api/projects/mutate" || path === "/api/preview-stream/upload");
}

interface Rule {
  /** It changes nothing, so a device that views only may ask. */
  read?: true;
  /** Not for a device with some projects: it is about every project, or VM Bridge cannot tell which. */
  allProjects?: true;
  /**
   * The threads, projects and files it names must be the device's, and it must name one. A list has the only keys
   * that name anything, for payloads whose other keys are an agent's own.
   */
  names?: true | string[];
  /** It may be only about a thread that does not exist yet, and does nothing to one that does. */
  draft?: true;
  /** Changes the request for the device, or throws. */
  ask?: (payload: Wire, view: View) => Wire;
  /** What of an answer, or of one value of a stream, the device gets. Undefined leaves the value out. */
  answer?: (value: Wire, view: View) => unknown;
}

const tags = (names: string, rule: Rule) => names.split(/\s+/).filter(Boolean).map((tag): [string, Rule] => [tag, rule]);
const keep = (key: string, wanted: (item: Wire, view: View) => boolean) => (value: Wire, view: View) => ({ ...value, [key]: ((value[key] ?? []) as Wire[]).filter((item) => wanted(item, view)) });
/** What a stream sends besides what it is about, so an event this file does not know is not passed on. */
const marker = (event: Wire) => (event.kind === "synchronized" ? event : undefined);
const ofProject = (item: Wire, view: View) => view.project(item.projectId);
const ownThreadIds = (payload: Wire, view: View) => ({ ...payload, threadIds: (Array.isArray(payload.threadIds) ? payload.threadIds : []).filter((id) => view.thread(id)) });
const ownProjectIds = (payload: Wire, view: View) =>
  view.access.projects ? { ...payload, projectIds: view.access.projects.filter((id) => !Array.isArray(payload.projectIds) || payload.projectIds.includes(id)) } : payload;

/** What T3 can load as a file or image, but for what is not a thread's or a project's. */
const assetTags = new Set(["workspace-file", "media-file", "draft-workspace-file", "attachment", "tool-output-image", "project-favicon"]);

/** From T3's own map of what each request needs (`RPC_REQUIRED_SCOPES`), for the requests VM Bridge serves. */
const rules = new Map<string, Rule>([
  ...tags("server.probe server.reportClientActivity server.discoverSourceControl pullRequests.subscribeRefreshes pullRequests.subscribeLinkedThreadRefreshes pullRequests.routingIdentity issueTrackers.list", { read: true }),
  ...tags("sourceControl.lookupRepository mcpGateway.servers mcpGateway.serverIcons", { read: true, allProjects: true }),
  ...tags("git.resolvePullRequest", { read: true, allProjects: true, names: true }),
  // Naming a folder here would start waking its VM.
  ...tags("server.refreshProviders", { read: true, ask: ({ cwd: _, ...payload }) => payload }),
  ...tags("server.getConfig", { read: true, answer: (config, view) => view.config(config) }),
  ...tags("server.getSettings", { read: true, answer: (settings, view) => view.settings(settings) }),
  ...tags("subscribeServerConfig", { read: true, answer: (event, view) => (event.config ? { ...event, config: view.config(event.config as Wire) } : marker(event)) }),
  ...tags("orchestration.subscribeShell", { read: true, answer: (event, view) => (event.snapshot ? { ...event, snapshot: view.shell(event.snapshot as Shell) } : view.access.projects ? marker(event) : event) }),
  ...tags("orchestration.getArchivedShellSnapshot", { read: true, answer: (shell, view) => view.shell(shell) }),
  ...tags("orchestration.getThreadTitles orchestration.getThreadLinkMetadata", { read: true, ask: ownThreadIds }),
  ...tags("orchestration.searchThreads", { read: true, ask: ownProjectIds, answer: keep("matches", (match, view) => view.thread(match.threadId)) }),
  ...tags("pullRequests.list pullRequests.filterOptions", { read: true, ask: ownProjectIds }),
  ...tags("pullRequests.linkedThreads issues.linkedThreads", { read: true, answer: keep("threads", ofProject) }),
  ...tags("issues.list", {
    read: true,
    // With `from`, it reads any scope it names with a project's sign-in.
    ask: (payload, view) => {
      if (view.access.projects && payload.from !== undefined) throw new NotAllowed(refusedProject);
      return ownProjectIds(payload, view);
    },
    answer: (list, view) => keep("entries", ofProject)(keep("errors", ofProject)(list, view), view),
  }),
  ...tags("subscribeProjectClones", { read: true, answer: (list, view) => (Array.isArray(list) ? list.filter((clone: Wire) => ofProject(clone, view)) : undefined) }),
  // A webhook's address starts its automation for whoever has it.
  ...tags("scheduledTasks.subscribe", {
    read: true,
    answer: (value, view) => ({ ...value, tasks: ((value.tasks ?? []) as Wire[]).filter((task) => ofProject(task, view)).map(({ webhook, ...task }) => (view.access.level === "view" || !webhook ? task : { ...task, webhook })) }),
  }),
  ...tags("subscribePreviewEvents", { read: true, answer: (event, view) => (view.thread(event.threadId) ? event : undefined) }),
  ...tags("subscribeDiscoveredLocalServers", { read: true, answer: keep("servers", (server, view) => [server.agent, server.terminal].some((link) => view.thread((link as Wire | null)?.threadId))) }),
  ...tags("filesystem.getMetadata", { read: true, ask: (payload, view) => ({ ...payload, paths: (Array.isArray(payload.paths) ? payload.paths : []).map((path) => (view.path(path) ? path : null)) }) }),
  ...tags("assets.createUrl", { read: true, names: true, ask: (payload) => {
    if (!assetTags.has(String((payload.resource as Wire | undefined)?._tag))) throw new NotAllowed(refusedRequest);
    return payload;
  } }),
  ...tags("subscribeWorktreeSetup preview.list", { read: true, names: true, draft: true }),
  ...tags(`
    orchestration.subscribeThread orchestration.getThreadProjection orchestration.getTurnItem orchestration.getTurnDiff
    orchestration.getFullThreadDiff orchestration.searchThread orchestration.searchThreadStream orchestration.getThreadFamily
    orchestration.subscribeCommandOutput orchestration.subscribePromptSuggestion orchestration.getWorkflowScript orchestration.getNativeChildWork
    projects.listEntries projects.listIgnoredFiles projects.readFile projects.searchContents projects.searchEntries
    filesystem.browse workspace.listFolders workspace.taskFolder
    vcs.listRefs vcs.refreshStatus vcs.refreshBranch subscribeVcsBranch subscribeVcsStatus
    review.getBranchCommits review.getDiffPreview review.getDiffFileContents
    pullRequests.detail pullRequests.activity pullRequests.reviewGuide pullRequests.changeBreakdown pullRequests.filesViewed
    pullRequests.checks pullRequests.threadComments pullRequests.diffFileContents pullRequests.summary pullRequests.stack
    pullRequests.preview pullRequests.listStats pullRequests.reviewerCandidates pullRequests.labelCandidates pullRequests.invalidate
    issues.detail issues.comments issues.templates issues.candidates`,
  { read: true, names: true }),
  ...tags("mcpApps.toolInfo mcpApps.readResource", { read: true, names: ["threadId"] }),

  // Changes. Those to settings, agents, links and terminals are not here, and need a device with full access.
  ...tags("assets.persistChatAttachments worktreeSetup.cancel", { names: true, draft: true }),
  ...tags(`
    orchestration.dispatchCommand orchestration.launchThread orchestration.forceStopThread orchestration.stopWorkflow threads.moveWorkspace projects.mutate projects.writeFile
    projectClone.retry projectClone.cancel tools.list
    scheduledTasks.upsert scheduledTasks.setEnabled scheduledTasks.delete scheduledTasks.runNow
    scheduledTasks.rotateWebhookToken scheduledTasks.listWebhookDeliveries scheduledTasks.getWebhookDelivery
    issues.create issues.comment issues.updateComment issues.deleteComment issues.update issues.setState issues.react
    vcs.pull vcs.createWorktree vcs.removeWorktree vcs.createRef vcs.switchRef vcs.init git.runStackedAction git.preparePullRequestThread
    pullRequests.setFilesViewed pullRequests.runAction pullRequests.update pullRequests.comment pullRequests.updateComment
    pullRequests.submitReview pullRequests.replyToThread pullRequests.setThreadResolution pullRequests.setReaction
    pullRequests.requestReviewers pullRequests.setLabels pullRequests.generateReviewGuide pullRequests.reportState
    preview.open preview.resize preview.adjust preview.close preview.reportStatus`,
  { names: true }),
  ...tags("secrets.answerRequest agentFeedback.answerRequest mcpApps.callTool", { names: ["threadId"] }),
  ...tags("mcpApps.updateModelContext", { names: ["threadId", "conversationThreadId"] }),
  // An upload's ID is a random one only whoever made it knows.
  ...tags("attachments.createUploadUrl attachments.delete preview.reportProfiles", {}),
]);

/** Answering these creates the first VM when there is none, which costs money. */
const createsFirstVm = new Set(["server.getConfig", "server.getSettings", "subscribeServerConfig"]);

/** Keys of a path that can be relative, to a folder or thread the same request names. Any other has to be a full path. */
const relativeKeys = new Set(["path", "paths", "relativePath", "partialPath", "oldPath", "newPath", "previousPath", "filePath", "filePaths"]);
/** A way out of the folder a path starts in, or a path T3 would read some other way than VM Bridge. */
const escapes = /(?:^|[\\/])\.\.(?:[\\/]|$)|^~|^[a-z][\w+.-]*:|\0/i;

interface Names {
  threads: Set<string>;
  projects: Set<string>;
  repositories: Set<string>;
  runs: Set<string>;
  paths: [key: string, path: string][];
}

function namesIn(tag: string, payload: Wire, only: true | string[]): Names {
  const names: Names = { threads: new Set(), projects: new Set(), repositories: new Set(), runs: new Set(), paths: [] };
  const visit = (value: unknown, key: string) => {
    if (typeof value === "string") {
      if (/threadids?$/i.test(key)) names.threads.add(value);
      else if (/projectids?$/i.test(key)) names.projects.add(value);
      else if (/^runids?$/i.test(key)) names.runs.add(value);
      else if (key === "repository" || (key === "scope" && tag.startsWith("issues."))) names.repositories.add(value);
      else if (isPathKey(key)) names.paths.push([key, value]);
    } else if (Array.isArray(value)) for (const item of value) visit(item, key);
    else if (value && typeof value === "object") for (const [name, item] of Object.entries(value)) visit(item, name);
  };
  if (only === true) visit(payload, "");
  else for (const key of only) visit(payload[key], key);
  return names;
}

/** What one device may see. */
export class View {
  private readonly allowed: Set<string> | null;

  constructor(
    private readonly hub: Hub,
    readonly access: DeviceAccess,
  ) {
    this.allowed = access.projects && new Set(access.projects);
  }

  project(id: unknown): boolean {
    return !this.allowed || (typeof id === "string" && this.allowed.has(id));
  }

  /** The project a thread is in. Null when it is in none, and undefined while no VM has reported the thread. */
  threadProject(threadId: string): string | null | undefined {
    const vmId = this.hub.store.threadVm(threadId);
    const row = vmId ? this.hub.vmThreads(vmId).find((thread) => thread.id === threadId) : undefined;
    return row && (str(row.projectId) ?? null);
  }

  thread(id: unknown): boolean {
    return !this.allowed || (typeof id === "string" && this.project(this.threadProject(id)));
  }

  /**
   * The project a full path is in, through its checkout or a thread's worktree. Undefined for any other path: T3 reads
   * whatever file it is asked for, and a VM also holds its own keys.
   */
  pathProject(path: string): string | undefined {
    if (escapes.test(path)) return undefined;
    const project = projectForPath(path, this.hub.projects());
    if (project) return project.id;
    const vmId = vmForPath(path);
    return vmId && this.hub.store.vm(vmId) ? this.hub.checkoutAt(path, vmId)?.project.id : undefined;
  }

  path(path: unknown): boolean {
    if (typeof path !== "string") return false;
    const project = this.pathProject(path);
    return project !== undefined && this.project(project);
  }

  /** Whether one of its projects is from the repository a pull request or issue is in, such as `acme/shop`. */
  repository(name: string): boolean {
    const path = (url: string) => URL.parse(url)?.pathname.replace(/^\/|(?:\.git)?\/?$/g, "").toLowerCase();
    return !this.allowed || this.hub.projects().some((project) => this.project(project.id) && path(project.url) === name.toLowerCase());
  }

  shell(shell: Shell): Shell {
    if (!this.allowed) return shell;
    const own = (rows: Row[] | undefined) => (rows ?? []).filter((row) => this.project(row.projectId));
    return { ...shell, projects: (shell.projects ?? []).filter((row) => this.project(row.id)), threads: own(shell.threads), archivedThreads: own(shell.archivedThreads) };
  }

  config(config: Wire): Wire {
    const environment = config.environment as Wire | undefined;
    return {
      ...config,
      ...(environment ? { environment: { ...environment, capabilities: { ...(environment.capabilities as Wire), localServerStop: false } } } : {}),
      ...(config.settings ? { settings: this.settings(config.settings as Wire) } : {}),
    };
  }

  settings(settings: Wire): Wire {
    const shown = { ...settings, enablePreviewTunnel: false };
    if (!this.allowed) return shown;
    const overrides = Object.entries((settings.projectSettingsOverrides ?? {}) as Wire).filter(([id]) => this.project(id));
    return { ...shown, mcpServers: {}, ...(settings.projectSettingsOverrides ? { projectSettingsOverrides: Object.fromEntries(overrides) } : {}) };
  }
}

/** How long a request about a thread no VM has reported yet waits for one to, as `Hub.routeSoon` does. */
const unseenThreadMs = 5_000;
const maxDrafts = 1_000;

export interface Admitted {
  payload: Wire;
  /** Set when the device may not get every answer as it is. */
  answer?: (value: unknown) => unknown;
}

/** Checks the requests of limited devices before anything else sees them. */
export class DeviceFence {
  /** The project of each thread a device started, until its VM lists the thread. */
  private readonly drafts = new Map<string, string>();

  constructor(private readonly hub: Hub) {}

  view(access: DeviceAccess) {
    return new View(this.hub, access);
  }

  /** Throws `NotAllowed` for anything the device may not ask. */
  async admit(device: { clientId: string; access: DeviceAccess }, tag: string, payload: Wire, signal: AbortSignal): Promise<Admitted> {
    const { access } = device;
    const rule = access.level === "vms" ? undefined : rules.get(tag);
    if (access.level === "view" && !rule?.read) throw new NotAllowed(refusedView);
    if (!rule || (access.projects && rule.allProjects)) throw new NotAllowed(refusedRequest);
    if (access.level === "view" && createsFirstVm.has(tag) && !this.hub.hasConfig()) throw new Error("VM Bridge has no VM to show yet.");
    const view = this.view(access);
    const asked = rule.ask ? rule.ask(payload, view) : payload;
    if (rule.names) await this.checkNames(device, view, tag, asked, rule, signal);
    const { answer } = rule;
    return { payload: asked, ...(answer ? { answer: (value: unknown) => (value && typeof value === "object" ? answer(value as Wire, view) : value) } : {}) };
  }

  /** The same check for an HTTP route about one thread. */
  async admitThread(device: { clientId: string; access: DeviceAccess }, threadId: string, signal: AbortSignal) {
    await this.checkNames(device, this.view(device.access), "", { threadId }, { names: true }, signal);
  }

  private async checkNames(device: { clientId: string; access: DeviceAccess }, view: View, tag: string, payload: Wire, { names: only, draft }: Rule, signal: AbortSignal) {
    const names = namesIn(tag, payload, only!);
    const found = new Set<string>();
    for (const [key, path] of names.paths) {
      // The top of the folder picker, which lists project names.
      if (!device.access.projects && key === "partialPath" && /^\/(?:projects\/?)?$/.test(path)) continue;
      if (!path.startsWith("/")) {
        if (escapes.test(path) || !relativeKeys.has(key) || (key === "partialPath" && !payload.cwd)) throw new NotAllowed(refusedProject);
        continue;
      }
      const project = view.pathProject(path);
      if (project === undefined) throw new NotAllowed(refusedProject);
      found.add(project);
    }
    if (!device.access.projects) return;

    for (const id of names.projects) found.add(id);
    for (const name of names.repositories) if (!view.repository(name)) throw new NotAllowed(refusedProject);
    if (names.runs.size) {
      const run = threadsOf(this.hub.shell()).find((row) => names.runs.has(String(row.latestRunId)) || names.runs.has(String(row.activeRunId)));
      if (run) names.threads.add(run.id);
    }
    const resource = payload.resource as Wire | undefined;
    if (tag === "assets.createUrl" && resource?._tag === "attachment") {
      const id = String(resource.attachmentId);
      // One VM Bridge still holds has an ID only whoever sent it knows.
      if (this.hub.attachments.held(id)) return;
      for (const threadId of this.hub.attachmentThreads(id)) names.threads.add(threadId);
    }
    if (tag.startsWith("scheduledTasks.") && payload.id !== undefined) {
      const task = (this.hub.scheduledTasks().tasks as Wire[]).find((entry) => entry.id === payload.id);
      if (!task) throw new NotAllowed(refusedProject);
      found.add(String(task.projectId));
    }

    const unseen = await this.resolveThreads(device, view, names.threads, found, draft === true, signal);
    // A thread in no project, or one no VM reported, is not one of the device's.
    if ([...found].some((id) => !view.project(id)) || (found.size === 0 && !(draft && unseen.length))) throw new NotAllowed(refusedProject);
    const [project, ...others] = found;
    if (project && !others.length) for (const threadId of unseen) this.remember(device.clientId, threadId, project);
  }

  /** Adds each thread's project to `found`. Returns the threads that do not exist yet, as far as VM Bridge knows. */
  private async resolveThreads(device: { clientId: string }, view: View, threads: Set<string>, found: Set<string>, draft: boolean, signal: AbortSignal) {
    const deadline = Date.now() + unseenThreadMs;
    for (;;) {
      const unseen: string[] = [];
      let placed = false;
      for (const id of threads) {
        const reported = view.threadProject(id);
        const project = reported === undefined ? this.drafts.get(`${device.clientId}\n${id}`) : reported;
        if (project === null) throw new NotAllowed(refusedProject);
        if (project !== undefined) found.add(project);
        else {
          unseen.push(id);
          placed ||= this.hub.store.threadVm(id) !== null;
        }
      }
      // One already on a VM is some project's: wait to hear which.
      if (!unseen.length || (!placed && (found.size > 0 || draft))) return unseen;
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new NotAllowed(refusedProject);
      await once(this.hub, "shell", { signal: AbortSignal.any([signal, AbortSignal.timeout(remaining)]) }).catch(() => signal.throwIfAborted());
    }
  }

  private remember(clientId: string, threadId: string, projectId: string) {
    if (this.drafts.size >= maxDrafts) this.drafts.delete(this.drafts.keys().next().value!);
    this.drafts.set(`${clientId}\n${threadId}`, projectId);
  }
}
