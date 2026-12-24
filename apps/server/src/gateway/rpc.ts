import type { DeviceAccess } from "@vmbridge/contracts";
import type { Traffic } from "../traffic.ts";
import { message, NoProvider } from "../fleet.ts";
import { primaryVm } from "../store.ts";
import { ThreadHandoffs } from "./handoff.ts";
import type { Backend, Frame } from "../vm/backend.ts";
import { PeerLinks, type PeerRoutes } from "./peer-links.ts";
import { McpGateway } from "./mcp-gateway.ts";
import { AgentTools } from "./agent-tools.ts";
import { heldAssetUrl, relayedAssetUrl } from "./attachments.ts";
import { refusal } from "./capabilities.ts";
import type { Clones } from "./clones.ts";
import { DeviceFence, isLimited, NotAllowed } from "./device-access.ts";
import type { FileTrees } from "./files.ts";
import { threadStamp } from "./saved.ts";
import { SavedThreadSearch, type SavedThread } from "./search.ts";
import { shellChanges } from "./shell-changes.ts";
import { SavedThreadFind } from "./find.ts";
import { isHeldCommand } from "./held.ts";
import type { Terminals } from "./terminals.ts";
import { bridgeScopes, type Hub } from "./hub.ts";
import { iconAssetUrl } from "./icons.ts";
import { KeptImages } from "./kept-images.ts";
import { KeybindingError, removeKeybinding, upsertKeybinding, type KeybindingRule, type ResolvedKeybinding } from "./keybindings.ts";
import { LocalServers } from "./local-servers.ts";
import { projectForPath, projectRoot, vmForPath } from "./paths.ts";
import { PreviewTabs, type Visit } from "./preview-tabs.ts";
import { tunnelScope } from "./preview.ts";
import { githubName, githubRepository, type RemoteBranches } from "./repos.ts";
import { str, threadsOf, type Projection, type Row, type Shell, type Wire } from "./types.ts";

/** One connected T3 client socket. */
export interface RpcClient {
  readonly clientId: string;
  /** What the device may do. Everything when absent. */
  readonly access?: DeviceAccess;
  send(frame: Wire): void;
  /** False once the socket closed or the device lost its access. */
  open(): boolean;
  /** Interrupt handlers for this client's open requests, by request ID. */
  readonly cancels: Map<string, () => void>;
}

/** Echoed back with the type it arrived as: newer T3 clients send numbers and match replies by value. */
type RequestId = string | number;

interface Call {
  id: RequestId;
  tag: string;
  payload: Wire;
  client: RpcClient;
  /** Set once the request reaches a VM, which then records the traffic with the VM's timing. */
  forwarded?: boolean;
}

const success = (requestId: RequestId, value: unknown) => ({ _tag: "Exit", requestId, exit: { _tag: "Success", value } });
const defect = (requestId: RequestId, text: string) => ({
  _tag: "Exit",
  requestId,
  exit: { _tag: "Failure", cause: [{ _tag: "Die", defect: text }] },
});
const tagged = (requestId: RequestId, error: Wire) => ({
  _tag: "Exit",
  requestId,
  exit: { _tag: "Failure", cause: [{ _tag: "Fail", error }] },
});

/** Stream values that go to many clients alike, with their text once a first client was sent one. See `frameText`. */
const sharedValues = new WeakMap<object, string | undefined>();

/** The least time between two sends of the merged shell, as on the dashboard: working agents change it many times a second. */
export const shellEveryMs = 500;

/** The shell stream's snapshot of each merged shell, one value for every client following it. */
const shellSnapshots = new WeakMap<object, Wire>();

/**
 * A frame as the text a client's socket sends. A chunk of a shared value reuses that value's text, so the merged shell
 * becomes text once per change rather than once per client following it.
 */
export function frameText(frame: Wire): string {
  const values = frame._tag === "Chunk" && Array.isArray(frame.values) && Object.keys(frame).length === 3 ? frame.values : [];
  const value: unknown = values.length === 1 ? values[0] : undefined;
  if (typeof value !== "object" || value === null || !sharedValues.has(value)) return JSON.stringify(frame);
  let text = sharedValues.get(value);
  if (text === undefined) {
    text = JSON.stringify(value);
    sharedValues.set(value, text);
  }
  return `{"_tag":"Chunk","requestId":${JSON.stringify(frame.requestId)},"values":[${text}]}`;
}

/** T3's error for a request its session lacks the scope for. */
const notAllowed = (error: NotAllowed, access?: DeviceAccess) => {
  const scope = access?.level === "view" ? "orchestration:operate" : "orchestration:read";
  return { _tag: "EnvironmentAuthorizationError", message: error.message, requiredScope: scope, requiredPermission: scope };
};

/** A client whose answers go through `answer`. A stream's value it gives nothing for is not sent. */
function narrowed(client: RpcClient, answer: (value: unknown) => unknown): RpcClient {
  return {
    clientId: client.clientId,
    access: client.access,
    cancels: client.cancels,
    open: () => client.open(),
    send(frame) {
      const exit = frame.exit as Wire | undefined;
      if (frame._tag === "Exit" && exit?._tag === "Success") return client.send({ ...frame, exit: { ...exit, value: answer(exit.value) } });
      if (frame._tag !== "Chunk") return client.send(frame);
      const values = ((frame.values ?? []) as unknown[]).map(answer).filter((value) => value !== undefined);
      if (values.length) client.send({ ...frame, values });
    },
  };
}

type StreamEvent = "config" | "scheduledTasks" | "clones";

type SearchMatch = Wire & { threadId: string; source?: string; quality?: number; messageCreatedAt?: string | null };

interface PullRequestList {
  viewers: Record<string, string>;
  providers: (Wire & { host: string; projectCount: number; projectIds?: string[]; configured: boolean; detail: string | null })[];
  entries: (Wire & { updatedAt: string })[];
  errors: Wire[];
  truncated: boolean;
  nextCursors: Record<string, string>;
}

interface IssueList {
  viewers: Record<string, string>;
  trackers: (Wire & { host: string; projectCount: number; configured: boolean; detail: string | null })[];
  entries: (Wire & { projectId: string; createdAt: string; updatedAt: string })[];
  errors: Wire[];
  nextCursors: Record<string, string>;
  scopes?: Wire[];
}

/**
 * Requests T3 clients may forward to a VM. Anything else is refused rather than guessed at.
 */
const forwardable =
  /^(orchestration\.|projects\.|vcs\.|sourceControl\.|git\.|review\.|filesystem\.|pullRequests\.|issues\.|server\.(getProvider|refreshProvider)|threads\.moveWorkspace$|workspace\.(listFolders|scanFolders|taskFolder|addTaskFolderRepository|layoutCommands|approveLayoutCommands)$)/;
/**
 * Reads for one pull request's page. Opening it is as deliberate as opening a thread, so these wake the project's
 * VM, which reads the host for them, instead of failing while it sleeps.
 */
export const pullRequestPage = new Set([
  "pullRequests.detail",
  "pullRequests.activity",
  "pullRequests.reviewGuide",
  "pullRequests.changeBreakdown",
  "pullRequests.filesViewed",
  "pullRequests.checks",
  "pullRequests.threadComments",
  "pullRequests.diffFileContents",
]);
/**
 * Whether an issue read wakes its project's VM: older comments and a new issue's templates, which T3 only reads as
 * someone asks for them, and an issue they refresh. T3 also reads `issues.detail` for every thread with a linked issue
 * its sidebar shows, so on its own that must not wake a VM.
 */
const wakesForIssue = (tag: string, payload: Wire) =>
  tag === "issues.comments" || tag === "issues.templates" || (tag === "issues.detail" && payload.refresh === true);
const mutation =
  /\.(create|write|mutate|switch|remove|stop|forceStop|pull$|runStackedAction$|preparePullRequestThread$|publishRepository$|ensureScratch$|moveWorkspace$|addTaskFolderRepository$|approveLayoutCommands$)/i;
const scheduleMutations = new Set([
  "scheduledTasks.upsert",
  "scheduledTasks.setEnabled",
  "scheduledTasks.delete",
  "scheduledTasks.runNow",
  "scheduledTasks.rotateWebhookToken",
]);
/** A webhook automation's recent requests, which only its VM's T3 has. Someone opened them, so these wake the VM too. */
const webhookLog = new Set(["scheduledTasks.listWebhookDeliveries", "scheduledTasks.getWebhookDelivery"]);
/**
 * Changes a user makes on purpose to what a VM already holds, such as a review on a pull request or a new repository
 * in a checkout. They wake the VM and hold it awake until answered, as other changes do, but never place a project.
 */
const intentionalWrites = new Set([
  "pullRequests.setFilesViewed",
  "pullRequests.runAction",
  "pullRequests.update",
  "pullRequests.comment",
  "pullRequests.updateComment",
  "pullRequests.submitReview",
  "pullRequests.replyToThread",
  "pullRequests.setThreadResolution",
  "pullRequests.setReaction",
  "pullRequests.requestReviewers",
  "pullRequests.setLabels",
  "pullRequests.generateReviewGuide",
  "issues.create",
  "issues.comment",
  "issues.updateComment",
  "issues.deleteComment",
  "issues.update",
  "issues.setState",
  "issues.react",
  "vcs.init",
]);
/** The most of a finished command's output T3 sends, from the end, as `CommandOutputHub` does. */
const commandOutputChars = 256 * 1024;

/** The pull requests or issues a thread links that T3 counts as linked: none for a side chat, and none dismissed from a stack. */
const visibleLinks = (thread: Wire, kind: "pullRequests" | "issues") =>
  (thread.lineage as Wire | undefined)?.sideChat === true || !Array.isArray(thread[kind])
    ? []
    : (thread[kind] as Wire[]).filter((link) => link.source !== "stack-dismissed");
/** Text as T3 compares it in a link: its letter case and the spaces around it do not count. */
const folded = (value: unknown) => str(value)?.trim().toLowerCase();
const settled = (thread: Wire) => thread.settledAt != null || thread.settledOverride === "settled";

/** A project a list leaves out, and why. */
const unlisted = (project: Row, message: string) => ({ projectId: project.id, projectTitle: str(project.title) || "Project", message });
const notAwake = ({ project, vmId }: { project: Row; vmId: string | null }) =>
  unlisted(project, vmId ? "Its VM is asleep. Sending a message in one of its threads wakes it." : "This project is not on a VM yet.");

interface Card {
  /** T3's tagged error for the answer. VM Bridge sends it with `not_found`, and with `agent_stopped` when not `wakes`. */
  error: string;
  /** The card stays open after its run ends, so answering it wakes a sleeping VM. */
  wakes: boolean;
}

/** Answers to cards an agent shows in its thread. See `Rpc.answerCard`. */
const cards: Record<string, Card> = {
  // T3 refuses an answer once the run that asked has ended.
  "secrets.answerRequest": { error: "SecretRequestError", wakes: false },
  // T3 keeps a feedback card answerable after its run ends and after a restart, from what the card recorded.
  "agentFeedback.answerRequest": { error: "AgentFeedbackRequestError", wakes: true },
};

/**
 * T3's Effect RPC protocol, answered for a whole fleet. Requests VM Bridge can answer itself (the
 * merged shell, config, clone flow, sleeping transcripts) are handled here; the rest are routed to
 * the owning VM, waking it when the request needs it.
 */
export class Rpc {
  private readonly local: Record<string, (call: Call) => unknown>;
  /** Servers listening on awake VMs, which preview tabs and the desktop app's loopback tunnel reach. */
  readonly localServers: LocalServers;
  readonly previews: PreviewTabs;
  readonly fence: DeviceFence;
  /**
   * The thread each device session (`clientId`) last sent a `thread.visit` for, which its uploads most likely go to.
   * By session, not socket: the gateway gives every frame its own `RpcClient`.
   */
  private readonly visitedThreads = new Map<string, string>();
  /** Launches waiting for placement or startup. Once sent, only T3 can cancel setup safely. */
  private readonly pendingSetups = new Map<string, Set<() => void>>();
  /** Message search and find in threads saved from VMs that are not connected. */
  private readonly savedSearch: SavedThreadSearch;
  private readonly savedFind = new SavedThreadFind();
  /** Sends the merged shell to each client following it. */
  private readonly shellFollowers = new Set<() => void>();
  /** Runs from a send of the merged shell until the next may go out. */
  private shellPause?: ReturnType<typeof setTimeout>;
  /** The merged shell changed during the pause. */
  private shellDue = false;
  /** What changed since a merged shell clients were sent, up to `to`. Worked out once for all that hold the same one. */
  private readonly shellSteps = new WeakMap<Shell, { to: Shell; changes: Wire[] | undefined }>();

  constructor(
    private readonly hub: Hub,
    private readonly clones: Clones,
    private readonly branches: RemoteBranches,
    private readonly traffic: Traffic,
    private readonly githubConnected: () => boolean,
    /** Answers the composer's file search while a VM sleeps. Without it, that search fails as any read of a sleeping VM. */
    private readonly files?: FileTrees,
    /** T3's terminals on the VMs. Without it, terminal requests are refused as any request VM Bridge does not support. */
    terminals?: Terminals,
    peers?: PeerRoutes,
  ) {
    this.fence = new DeviceFence(hub);
    this.savedSearch = new SavedThreadSearch((threadId, vmId) => hub.store.projection<Projection>(threadId, vmId));
    const handoffs = new ThreadHandoffs(hub);
    const mcp = new McpGateway(hub);
    this.local = {
      "server.probe": (call) => this.reply(call, {}),
      // A void answer is `null` in Effect's JSON; `undefined` would drop the `value` key the client requires.
      "server.reportClientActivity": (call) => this.reply(call, null),
      "server.getConfig": (call) => this.reply(call, this.config()),
      "server.getSettings": (call) => this.reply(call, this.config().settings),
      "server.discoverSourceControl": (call) => this.reply(call, this.sourceControl()),
      "server.updateSettings": (call) => {
        try {
          const { providerInstanceMutation, patch } = call.payload;
          if (!providerInstanceMutation && patch && typeof patch === "object" && ("mcpServers" in patch || "removeProjectMcpServer" in patch)) {
            return mcp.change(call);
          }
          this.reply(call, providerInstanceMutation ? hub.updateAgentPreferences(call.payload) : hub.updateFleetSettings((patch ?? {}) as Wire));
        } catch (error) {
          call.client.send(
            tagged(call.id, {
              _tag: "ServerSettingsError",
              settingsPath: "vmbridge",
              operation: "write-managed-setting",
              managedSetting: message(error),
              managedBy: "VM Bridge",
            }),
          );
        }
      },
      "server.upsertKeybinding": (call) => this.keybindings(call, (saved, defaults) => upsertKeybinding(saved, defaults, call.payload)),
      "server.removeKeybinding": (call) => this.keybindings(call, (saved) => removeKeybinding(saved, call.payload)),
      "server.refreshProviders": async (call) => this.reply(call, { providers: await hub.refreshAgents(call.payload) }),
      "server.updateProvider": async (call) => this.reply(call, { providers: await hub.updateAgent(call.payload) }),
      subscribeServerConfig: (call) => this.serverConfig(call),
      "orchestration.subscribeShell": (call) => this.followShell(call),
      "scheduledTasks.subscribe": (call) => this.stream(call, "scheduledTasks", () => hub.scheduledTasks()),
      subscribeProjectClones: (call) => this.stream(call, "clones", () => clones.list()),
      "projectClone.start": (call) => {
        try {
          this.reply(call, clones.start(call.payload));
        } catch (error) {
          call.client.send(
            tagged(call.id, {
              _tag: "SourceControlRepositoryError",
              provider: str(call.payload.provider) ?? "github",
              operation: "clone",
              detail: message(error),
            }),
          );
        }
      },
      "projectClone.retry": (call) => this.reply(call, { applied: clones.retry(String(call.payload.projectId)) }),
      "projectClone.cancel": (call) => this.reply(call, { applied: clones.cancel(String(call.payload.projectId)) }),
      "projects.mutate": (call) => this.mutateProject(call),
      "orchestration.getArchivedShellSnapshot": (call) => {
        const shell = hub.shell();
        this.reply(call, { ...shell, threads: shell.archivedThreads });
      },
      "orchestration.searchThreads": (call) => this.searchThreads(call),
      "orchestration.searchThread": (call) => this.findInThread(call),
      "orchestration.searchThreadStream": (call) => this.findInThread(call),
      "pullRequests.list": (call) => this.pullRequestList(call),
      // A refresh someone pressed drops what the awake VMs cached. A sleeping VM reads the host again when it wakes.
      "pullRequests.invalidate": async (call) => {
        const reference = call.payload.reference as Wire | undefined;
        const only = reference ? this.hub.routeOrNull(reference) : null;
        if (!reference || only) await this.awakeAnswers(call.tag, (vmId) => (!only || vmId === only ? call.payload : null));
        this.reply(call, null);
      },
      "pullRequests.subscribeRefreshes": (call) => this.refreshes(call),
      "pullRequests.subscribeLinkedThreadRefreshes": (call) => this.linkedThreadRefreshes(call),
      "pullRequests.linkedThreads": (call) => {
        const { host, repository, number } = call.payload;
        return this.linkedThreads(call, "pullRequests", (link) =>
          link.number === number && folded(link.repository) === folded(repository) && (host === undefined || folded(link.host) === folded(host)),
        );
      },
      "issues.list": (call) => this.issueList(call),
      "issues.linkedThreads": (call) =>
        this.linkedThreads(call, "issues", (link) => ["tracker", "host", "scope", "key"].every((part) => folded(link[part]) === folded(call.payload[part]))),
      // Trackers with a sign-in of their own, such as Linear, connect to one T3 server, which VM Bridge does not pass on.
      "issueTrackers.list": (call) => this.reply(call, { trackers: [], bindings: {} }),
      "pullRequests.listStats": (call) => this.pullRequestStats(call),
      "pullRequests.filterOptions": (call) => this.filterOptions(call),
      "pullRequests.routingIdentity": (call) => this.routingIdentity(call),
      // A state a client saw, for the threads linked to the pull request on any VM. A sleeping VM reads the host again.
      "pullRequests.reportState": async (call) => {
        await this.awakeAnswers(call.tag, () => call.payload);
        this.reply(call, null);
      },
      // A project with no awake checkout has no changes to show, as its VCS status already says.
      "review.getDiffPreview": (call) => {
        const target = this.unreachableProject(call);
        return target ? this.reply(call, { cwd: target.cwd, generatedAt: new Date().toISOString(), sources: [] }) : this.forward(call);
      },
      // Servers listening on awake VMs, which T3 Code offers to open, on ports that tell them apart (see `LocalServers`).
      subscribeDiscoveredLocalServers: (call) => {
        const stop = this.localServers.follow(call.payload.configuredUrls, (list) => this.chunk(call, list));
        call.client.cancels.set(String(call.id), stop);
      },
      "orchestration.getThreadTitles": (call) => {
        const ids = call.payload.threadIds;
        this.reply(call, hub.threadTitles(Array.isArray(ids) ? ids.filter((id): id is string => typeof id === "string") : []));
      },
      // As T3 answers it: every thread asked about that is not deleted, archived ones too.
      "orchestration.getThreadLinkMetadata": (call) => {
        const ids = new Set(Array.isArray(call.payload.threadIds) ? call.payload.threadIds : []);
        const rows = threadsOf(hub.shell()).filter((thread) => ids.has(thread.id));
        this.reply(call, Object.fromEntries(rows.map((thread) => [thread.id, { title: thread.title, projectId: thread.projectId ?? null }])));
      },
      "orchestration.subscribeCommandOutput": (call) => this.commandOutput(call),
      "sourceControl.appAccess": (call) =>
        call.payload.provider === "github" ? this.reply(call, { status: "signed-out" }) : this.forward(call),
      "sourceControl.lookupRepository": (call) => this.lookupRepository(call),
      subscribeWorktreeSetup: (call) => this.worktreeSetup(call),
      "worktreeSetup.cancel": (call) => {
        const threadId = String(call.payload.threadId);
        const waiting = this.pendingSetups.get(threadId);
        if (waiting) {
          for (const cancel of waiting) cancel();
          return this.reply(call, { cancelled: true });
        }
        const vmId = this.hub.store.threadVm(threadId);
        return vmId && this.hub.fleet.backend(vmId) ? this.forward(call) : this.reply(call, { cancelled: false });
      },
      ...terminals?.handlers,
      "filesystem.browse": (call) => this.browse(call),
      "filesystem.getMetadata": (call) => this.metadata(call),
      "vcs.listRefs": (call) => this.listRefs(call),
      "vcs.refreshStatus": (call) => this.vcsFallback(call),
      "vcs.refreshBranch": (call) => this.vcsFallback(call),
      subscribeVcsBranch: (call) => this.vcsSubscription(call),
      subscribeVcsStatus: (call) => this.vcsSubscription(call),
      "orchestration.subscribeThread": (call) => this.subscribeThread(call),
      subscribePreviewEvents: (call) => this.previewEvents(call),
      "preview.list": (call) => this.previewTabs(call),
      "preview.close": (call) => this.previewTabs(call),
      "preview.reportStatus": (call) => this.previewTabs(call),
      "preview.open": (call) => this.previewTabs(call),
      "preview.resize": (call) => this.previewTabs(call),
      "preview.adjust": (call) => this.previewTabs(call),
      "preview.stopLocalServer": (call) => this.stopLocalServer(call),
      "preview.reportProfiles": async (call) => {
        await hub.previewProfiles.report(call.client.cancels, call.payload);
        this.reply(call, null);
      },
      "preview.clearProfile": async (call) => {
        const { profileId } = call.payload;
        if (await hub.previewProfiles.clear(profileId)) return this.reply(call, null);
        call.client.send(tagged(call.id, { _tag: "PreviewClearProfileError", profileId, cause: "A VM could not clear the browser profile." }));
      },
      // T3 asks for an upload URL without naming a thread, so VM Bridge takes the upload. See `Attachments`.
      "attachments.createUploadUrl": (call) => {
        this.reply(call, hub.attachments.mint(call.payload, call.client.clientId));
        // A file goes in before the message that sends it, most likely to the thread this device last visited.
        const threadId = this.visitedThreads.get(call.client.clientId);
        if (threadId) hub.prewakeThread(threadId, "file attached");
      },
      "attachments.delete": (call) => {
        hub.attachments.remove(String(call.payload.attachmentId));
        this.reply(call, null);
      },
      "assets.createUrl": (call) => this.assetUrl(call),
      ...new PeerLinks(hub, peers).handlers(),
      ...handoffs.handlers(),
      "threads.moveWorkspace": (call) => {
        const destination = hub.migrationTarget(call.payload);
        return destination ? handoffs.handle(call, destination) : this.forward(call);
      },
      // MCP apps, the tools agents load, and images sent inline. See `AgentTools`.
      ...mcp.handlers(),
      ...new AgentTools(hub, traffic).handlers(),
    };
    for (const [tag, card] of Object.entries(cards)) this.local[tag] = (call) => this.answerCard(call, card);
    this.localServers = new LocalServers(hub);
    this.previews = new PreviewTabs(hub, this.localServers);
  }

  async handle(client: RpcClient, frame: Frame) {
    if (frame._tag === "Ping") return client.send({ _tag: "Pong" });
    if (frame._tag === "Ack") return;
    if (frame._tag === "Interrupt") {
      const requestId = String(frame.requestId);
      client.cancels.get(requestId)?.();
      client.cancels.delete(requestId);
      return;
    }
    if (frame._tag !== "Request" || !["string", "number"].includes(typeof frame.id) || typeof frame.tag !== "string") {
      throw new Error("Invalid RPC frame.");
    }
    let call: Call = { id: frame.id as RequestId, tag: frame.tag, payload: (frame.payload ?? {}) as Wire, client };
    const started = performance.now();
    const local = this.local[call.tag];
    try {
      if (client.access && isLimited(client.access)) {
        const admitted = await this.admit(call, client.access);
        if (!admitted) return;
        call = admitted;
      }
      if (!local) return await this.forward(call);
      const read = call.tag === "preview.list" || call.tag === "subscribePreviewEvents" || call.tag === "subscribeDiscoveredLocalServers";
      if (call.tag.startsWith("preview.") || read) {
        const scope = read ? "orchestration:read" : call.tag === "preview.stopLocalServer" ? tunnelScope : "preview:operate";
        if (!bridgeScopes.includes(scope)) {
          return client.send(
            tagged(call.id, {
              _tag: "EnvironmentAuthorizationError",
              message: `The authenticated token is missing required scope: ${scope}.`,
              requiredScope: scope,
              requiredPermission: scope,
            }),
          );
        }
      }
      await local(call);
      if (!call.forwarded) this.traffic.record({ kind: "rpc", operation: call.tag, clientId: client.clientId, status: "ok", durationMs: Math.round(performance.now() - started) });
    } catch (error) {
      this.traffic.record({
        kind: "rpc",
        operation: call.tag,
        clientId: client.clientId,
        status: "error",
        reason: message(error),
        durationMs: Math.round(performance.now() - started),
      });
      if (call.tag === "orchestration.launchThread" && typeof call.payload.threadId === "string") {
        this.hub.reportSetup(call.payload.threadId, message(error), "failed");
      }
      if (error instanceof NotAllowed) return client.send(tagged(call.id, notAllowed(error, client.access)));
      this.fail(call, error);
    }
  }

  /**
   * A limited device's request as it may go on, its answers narrowed to what the device may see. Throws `NotAllowed`
   * for one it may not make, and gives null when it left or took the request back meanwhile.
   */
  private async admit(call: Call, access: DeviceAccess): Promise<Call | null> {
    const { client } = call;
    const id = String(call.id);
    const waiting = new AbortController();
    const interrupt = () => waiting.abort();
    client.cancels.set(id, interrupt);
    try {
      const { payload, answer } = await this.fence.admit({ clientId: client.clientId, access }, call.tag, call.payload, waiting.signal);
      if (waiting.signal.aborted || !client.open()) return null;
      return { ...call, payload, client: answer ? narrowed(client, answer) : client };
    } catch (error) {
      if (waiting.signal.aborted) return null;
      throw error;
    } finally {
      if (client.cancels.get(id) === interrupt) client.cancels.delete(id);
    }
  }

  private reply(call: Call, value: unknown) {
    call.client.send(success(call.id, value));
  }

  private fail(call: Call, error: unknown) {
    const text = message(error);
    const { payload, tag, id, client } = call;
    if (tag === "orchestration.launchThread" && typeof payload.commandId === "string" && typeof payload.projectId === "string") {
      client.send(tagged(id, { _tag: "OrchestrationV2ThreadLaunchError", commandId: payload.commandId, projectId: payload.projectId, message: text }));
    } else if (tag === "orchestration.dispatchCommand" && typeof payload.commandId === "string" && typeof payload.type === "string") {
      client.send(tagged(id, { _tag: "OrchestrationV2DispatchCommandError", commandId: payload.commandId, commandType: payload.type, message: text }));
    } else if (tag === "threads.moveWorkspace") {
      client.send(tagged(id, { _tag: "OrchestrationDispatchCommandError", message: text }));
    } else if (tag === "server.updateProvider") {
      client.send(tagged(id, { _tag: "ServerProviderUpdateError", provider: str(payload.provider) ?? "unknown", reason: text }));
    } else if (tag.startsWith("scheduledTasks.")) {
      client.send(tagged(id, { _tag: "ScheduledTaskError", message: text, ...(typeof payload.id === "string" ? { taskId: payload.id } : {}) }));
    } else if (tag.startsWith("pullRequests.")) {
      client.send(tagged(id, { _tag: "PullRequestOperationError", operation: tag.slice("pullRequests.".length), detail: text }));
    } else if (tag.startsWith("issues.")) {
      client.send(tagged(id, { _tag: "IssueOperationError", operation: tag.slice("issues.".length), detail: text }));
    } else if (tag === "orchestration.subscribeCommandOutput" && typeof payload.threadId === "string") {
      client.send(tagged(id, { _tag: "OrchestrationV2CommandOutputError", threadId: payload.threadId, message: text }));
    } else if (tag === "orchestration.forceStopThread" && typeof payload.threadId === "string") {
      // T3's error has no text of its own: the client shows that force stop failed.
      client.send(tagged(id, { _tag: "OrchestrationV2ForceStopThreadError", threadId: payload.threadId }));
    } else client.send(defect(id, text));
  }

  private chunk(call: Call, value: unknown) {
    call.client.send({ _tag: "Chunk", requestId: call.id, values: [value] });
  }

  /** The shell stream's snapshot: the same value for every client until the merged shell changes. */
  private shellSnapshot() {
    const shell = this.hub.shell();
    let value = shellSnapshots.get(shell);
    if (!value) {
      value = { kind: "snapshot", snapshot: shell };
      shellSnapshots.set(shell, value);
      sharedValues.set(value, undefined);
    }
    return value;
  }

  /**
   * Sends the merged shell to every client following it: at once, or with what else changes until the pause after the
   * last send is over. All in one go, so it is built and made text once for them all.
   */
  private readonly sendShell = () => {
    if (this.shellPause) {
      this.shellDue = true;
      return;
    }
    if (!this.shellFollowers.size) return;
    for (const send of this.shellFollowers) send();
    this.shellPause = setTimeout(() => {
      this.shellPause = undefined;
      if (!this.shellDue) return;
      this.shellDue = false;
      this.sendShell();
    }, shellEveryMs);
  };

  private changesSince(from: Shell) {
    const to = this.hub.shell();
    let step = this.shellSteps.get(from);
    if (step?.to !== to) {
      step = { to, changes: shellChanges(from, to) };
      this.shellSteps.set(from, step);
    }
    return step;
  }

  /** Sends the merged shell now, then what changes in it (see `sendShell`), until the client interrupts. */
  private followShell(call: Call) {
    const id = String(call.id);
    const first = this.shellSnapshot();
    let sent = this.hub.shell();
    // One thread's change can be that it left the device's projects, and a change it may not see still moves the sequence.
    const whole = Boolean(call.client.access?.projects);
    const stop = () => {
      this.shellFollowers.delete(send);
      if (!this.shellFollowers.size) this.hub.off("shell", this.sendShell);
    };
    const send = () => {
      try {
        const { to, changes } = this.changesSince(sent);
        sent = to;
        if (!changes || whole || (changes[0]?.kind === "cursor" && call.payload.acceptShellDeltas !== true)) this.chunk(call, this.shellSnapshot());
        else if (changes.length) call.client.send({ _tag: "Chunk", requestId: call.id, values: changes });
      } catch (error) {
        // End this stream, not the send to the other clients.
        stop();
        call.client.cancels.delete(id);
        this.fail(call, error);
      }
    };
    if (!this.shellFollowers.size) this.hub.on("shell", this.sendShell);
    this.shellFollowers.add(send);
    call.client.cancels.set(id, stop);
    this.chunk(call, first);
    if (call.payload.requestCompletionMarker) this.chunk(call, { kind: "synchronized" });
  }

  /** Sends `value()` now and again on every `event`, until the client interrupts. */
  private stream(call: Call, event: StreamEvent, value: () => unknown) {
    const id = String(call.id);
    const first = value();
    const push = () => {
      try {
        this.chunk(call, value());
      } catch (error) {
        // Thrown into the emitter, this would fail whoever emitted the event. End this stream instead.
        this.hub.off(event, push);
        call.client.cancels.delete(id);
        this.fail(call, error);
      }
    };
    this.hub.on(event, push);
    call.client.cancels.set(id, () => this.hub.off(event, push));
    this.chunk(call, first);
    if (call.payload.requestCompletionMarker) this.chunk(call, { kind: "synchronized" });
  }

  /**
   * T3 shows the environment as connecting until this stream's first snapshot, for over a minute. On a first start,
   * with no VM config yet, the stream waits for the first VM instead of failing: a failure makes T3 close the socket
   * and reconnect, again and again, until that VM is up.
   */
  private serverConfig(call: Call) {
    const snapshot = () => ({ version: 1, type: "snapshot", config: this.config() });
    if (this.hub.hasConfig() || !this.hub.settings.get("defaultProvider")) return this.stream(call, "config", snapshot);
    const id = String(call.id);
    let waiting = true;
    const stop = () => {
      waiting = false;
      this.hub.off("config", ready);
      call.client.cancels.delete(id);
    };
    const ready = () => {
      if (!waiting || !this.hub.hasConfig()) return;
      stop();
      try {
        this.stream(call, "config", snapshot);
      } catch (error) {
        this.fail(call, error);
      }
    };
    this.hub.on("config", ready);
    call.client.cancels.set(id, stop);
    this.hub.fleet.any().then(ready, (error) => {
      if (!waiting) return;
      stop();
      this.fail(call, error);
    });
  }

  private config() {
    if (!this.hub.hasConfig()) {
      // T3 needs one VM's config before it can show anything. Start one now.
      void this.hub.fleet.any().catch(() => {});
      if (!this.hub.settings.get("defaultProvider")) throw new NoProvider();
    }
    return this.hub.config() as Wire & { settings?: Wire };
  }

  /** Saves a shortcut change. T3 reports a shortcut it can't save as a `keybindings.json` parse error. */
  private keybindings(call: Call, change: (saved: KeybindingRule[], defaults: ResolvedKeybinding[]) => KeybindingRule[]) {
    try {
      this.reply(call, this.hub.updateKeybindings(change));
    } catch (error) {
      if (!(error instanceof KeybindingError)) throw error;
      call.client.send(tagged(call.id, { _tag: "KeybindingsConfigParseError", configPath: "VM Bridge", detail: error.message }));
    }
  }

  private sourceControl() {
    const none = { _tag: "None" };
    const some = (value: string) => ({ _tag: "Some", value });
    const connected = this.githubConnected();
    const login = this.hub.settings.get("github")?.login;
    return {
      versionControlSystems: [
        { kind: "git", label: "Git", status: "available", implemented: true, executable: "git", version: none, detail: some("Runs on each VM"), installHint: "Installed on each VM." },
      ],
      sourceControlProviders: [
        {
          kind: "github",
          label: "GitHub",
          status: connected ? "available" : "missing",
          version: none,
          detail: some("Managed by VM Bridge"),
          installHint: "Connect GitHub in the VM Bridge dashboard.",
          appSignIn: false,
          auth: {
            status: connected ? "authenticated" : "unknown",
            account: login ? some(login) : none,
            host: some("github.com"),
            detail: none,
          },
        },
      ],
    };
  }

  private async lookupRepository(call: Call) {
    if (call.payload.provider !== "github") return this.forward(call);
    try {
      const name = githubName(String(call.payload.repository ?? ""));
      if (!name) throw new Error("Enter the GitHub owner and repository name.");
      await this.branches.check(`https://github.com/${name}.git`);
      this.reply(call, githubRepository(name));
    } catch (error) {
      call.client.send(tagged(call.id, { _tag: "SourceControlRepositoryError", provider: "github", operation: "lookupRepository", detail: message(error) }));
    }
  }

  private browse(call: Call) {
    const partial = str(call.payload.partialPath) ?? "";
    const path = partial.replace(/\/+$/, "") || "/";
    if (path === "/") return this.reply(call, { parentPath: "/", entries: [{ name: "projects", fullPath: "/projects" }] });
    if (path === "/projects") {
      const entries = this.hub.projects().map((project) => ({ name: project.title, fullPath: projectRoot(project) }));
      return this.reply(call, { parentPath: path, entries });
    }
    const vmId = this.hub.routeOrNull(call.payload);
    if (!vmId || !this.hub.fleet.backend(vmId)) {
      return call.client.send(
        tagged(call.id, {
          _tag: "FilesystemBrowseError",
          partialPath: partial || undefined,
          cwd: str(call.payload.cwd),
          failure: "read_directory_failed",
          message: "Start work in this project to browse its files.",
        }),
      );
    }
    return this.forward(call);
  }

  private async metadata(call: Call) {
    const paths = Array.isArray(call.payload.paths) ? call.payload.paths : [];
    if (paths.length > 64) throw new Error("Ask for at most 64 paths at once.");
    const projects = this.hub.projects();
    const entries = await Promise.all(
      paths.map(async (path) => {
        if (typeof path !== "string") return null;
        const project = projectForPath(path, projects);
        if (path === "/" || path === "/projects" || (project && [projectRoot(project), `/projects/${project.id}`].includes(path))) {
          return { kind: "directory" };
        }
        const vmId = this.hub.routeOrNull({ path });
        const backend = vmId ? this.hub.fleet.backend(vmId) : undefined;
        if (!vmId || !backend) return null;
        const response = await backend
          .call<{ entries?: unknown[] }>(call.tag, this.hub.into({ paths: [path] }, vmId))
          .catch(() => null);
        return response?.entries?.[0] ?? null;
      }),
    );
    this.reply(call, { entries });
  }

  /**
   * The checkout a request's `cwd` points into, when no VM can answer for it right now: a project root whose primary
   * VM is not awake, or a thread's worktree on a VM that is not.
   */
  private unreachableProject(call: Call) {
    const cwd = str(call.payload.cwd);
    if (!cwd) return undefined;
    const project = projectForPath(cwd, this.hub.projects());
    if (project) {
      const primary = primaryVm(project);
      // While its other branches are still being fetched, only the remote can list them.
      const listing = call.tag === "vcs.listRefs" && primary?.checkoutPath && this.hub.fleet.partialClone(primary.vmId, primary.checkoutPath);
      if (primary?.checkoutPath && this.hub.fleet.backend(primary.vmId) && !listing) return undefined;
      return { project, cwd, branch: project.branch };
    }
    const vmId = vmForPath(cwd);
    if (!vmId || this.hub.fleet.backend(vmId)) return undefined;
    const checkout = this.hub.checkoutAt(cwd, vmId);
    return checkout && { project: checkout.project, cwd, branch: checkout.branch };
  }

  /**
   * A project's branches come from its primary VM, followed by the local branches only its other VMs have, so a
   * branch made on any of them can start a new thread, which placement then puts on a VM that has it.
   */
  private async listRefs(call: Call) {
    const cwd = str(call.payload.cwd);
    const project = cwd ? projectForPath(cwd, this.hub.projects()) : undefined;
    const primary = project && primaryVm(project);
    if (!project || !primary || project.vms.length < 2 || call.payload.refKind === "remote") return this.vcsFallback(call);
    const query = (str(call.payload.query) ?? "").toLowerCase();
    const elsewhere = [...(await this.hub.sparseBranches(project.id))]
      .filter(([name, vms]) => !vms.has(primary.vmId) && name.toLowerCase().includes(query))
      .map(([name]) => name)
      .sort();
    if (!elsewhere.length) return this.vcsFallback(call);
    const backend = primary.checkoutPath ? this.hub.fleet.backend(primary.vmId) : undefined;
    let listed: Wire;
    if (backend) {
      const vmId = primary.vmId;
      const exit = await new Promise<Frame>((resolve, reject) => {
        try {
          backend.request(call.tag, this.hub.into(call.payload, vmId), (frame) => frame._tag === "Exit" && resolve(frame));
        } catch (error) {
          reject(error);
        }
      });
      if ((exit.exit as Wire | undefined)?._tag !== "Success") return call.client.send({ ...(this.hub.out(exit, vmId) as Wire), requestId: call.id });
      listed = this.hub.out((exit.exit as Wire).value, vmId) as Wire;
    } else {
      // The primary is asleep: its part comes from the remote, as for a project on one VM.
      const remote = await this.branches.refs(project, call.payload).catch(() => null);
      if (!remote) return this.vcsFallback(call);
      listed = remote;
    }
    const refs = (listed.refs as Wire[] | undefined) ?? [];
    const shown = new Set(refs.map((ref) => ref.name));
    const extra = elsewhere.filter((name) => !shown.has(name)).map((name) => ({ name, current: false, isDefault: false, worktreePath: null }));
    // They follow the primary's last page, so earlier pages and cursors stay as the primary gave them.
    this.reply(call, {
      ...listed,
      refs: listed.nextCursor == null ? [...refs, ...extra] : refs,
      totalCount: Number(listed.totalCount ?? 0) + extra.length,
    });
  }

  private async vcsFallback(call: Call) {
    const target = this.unreachableProject(call);
    if (!target) return this.forward(call);
    if (call.tag === "vcs.refreshBranch") return this.reply(call, null);
    if (call.tag === "vcs.refreshStatus") {
      const local = await this.branches.status(target.project, target.cwd, target.branch);
      return this.reply(call, { ...local, hasUpstream: false, aheadCount: 0, behindCount: 0, pr: null });
    }
    try {
      this.reply(call, await this.branches.refs(target.project, call.payload, target.branch));
    } catch (error) {
      call.client.send(
        tagged(call.id, { _tag: "GitCommandError", operation: "listRefs", command: "git ls-remote", cwd: target.cwd, detail: message(error) }),
      );
    }
  }

  /**
   * VCS streams follow their VM: native while it is awake, VM Bridge's own answer while it sleeps. A project
   * root path follows the primary VM.
   */
  private async vcsSubscription(call: Call) {
    const cwd = str(call.payload.cwd);
    const project = cwd ? projectForPath(cwd, this.hub.projects()) : undefined;
    const routed = project ? undefined : this.hub.route(call.payload);
    let upstream: (() => void) | undefined;
    let closed = false;
    let generation = 0;
    const update = async () => {
      const serial = ++generation;
      upstream?.();
      upstream = undefined;
      const current = project ? this.hub.store.project(project.id) : null;
      const primary = current ? primaryVm(current) : undefined;
      const vmId = current ? primary?.vmId : routed;
      const backend = vmId && (!current || primary?.checkoutPath) ? this.hub.fleet.backend(vmId) : undefined;
      if (backend && vmId) {
        upstream = backend.request(call.tag, this.hub.into(call.payload, vmId), (frame) => {
          if (closed || serial !== generation || frame._tag === "Exit") return;
          call.client.send({ ...(this.hub.out(frame, vmId) as Wire), requestId: call.id });
        });
      } else if (cwd) {
        // A thread's worktree reads as its thread's branch.
        const checkout = current ? { project: current, branch: current.branch } : routed ? this.hub.checkoutAt(cwd, routed) : undefined;
        if (!checkout) return;
        const local = await this.branches.status(checkout.project, cwd, checkout.branch);
        if (closed || serial !== generation) return;
        this.chunk(call, call.tag === "subscribeVcsBranch" ? { isRepo: local.isRepo, refName: local.refName } : { _tag: "snapshot", local, remote: null });
      }
    };
    const onLifecycle = (vmId: string) => {
      const current = project ? this.hub.store.project(project.id) : null;
      if ((current ? primaryVm(current)?.vmId : routed) === vmId) void update().catch(() => {});
    };
    this.hub.on("awake", onLifecycle);
    this.hub.on("offline", onLifecycle);
    const cancel = () => {
      closed = true;
      upstream?.();
      this.hub.off("awake", onLifecycle);
      this.hub.off("offline", onLifecycle);
    };
    call.client.cancels.set(String(call.id), cancel);
    try {
      await update();
    } catch (error) {
      cancel();
      call.client.cancels.delete(String(call.id));
      throw error;
    }
  }

  /** Worktree setup: VM Bridge's placement progress first, then the VM's own once it is connected. */
  private worktreeSetup(call: Call) {
    const threadId = str(call.payload.threadId);
    if (!threadId) return this.forward(call);
    let upstream: (() => void) | undefined;
    let attached: unknown;
    let nativeBase: number | undefined;
    const update = () => {
      if (nativeBase === undefined) this.chunk(call, this.hub.setupSnapshot(threadId));
      const vmId = this.hub.store.threadVm(threadId);
      const backend = vmId ? this.hub.fleet.backend(vmId) : undefined;
      if (!vmId || !backend || attached === backend) return;
      upstream?.();
      try {
        upstream = backend.request(call.tag, call.payload, (frame) => {
          if (frame._tag !== "Chunk") return;
          for (const snapshot of (frame.values ?? []) as (Wire | null)[]) {
            if (!snapshot) continue;
            // Continue the sequence from VM Bridge's own snapshots.
            nativeBase ??= Number(this.hub.setupSnapshot(threadId)?.sequence ?? -1) + 1;
            this.chunk(call, { ...this.hub.withBusyNotice(threadId, this.hub.out(snapshot, vmId) as Wire), sequence: nativeBase + Number(snapshot.sequence) });
          }
        });
        attached = backend;
      } catch {
        attached = undefined;
      }
    };
    const onSetup = (id: string) => id === threadId && update();
    const onAwake = (vmId: string) => this.hub.store.threadVm(threadId) === vmId && update();
    this.hub.on("setup", onSetup);
    this.hub.on("awake", onAwake);
    call.client.cancels.set(String(call.id), () => {
      this.hub.off("setup", onSetup);
      this.hub.off("awake", onAwake);
      upstream?.();
    });
    update();
  }

  /** A thread stream: live from the VM when awake, the cached transcript while it sleeps. */
  private async subscribeThread(call: Call) {
    const threadId = String(call.payload.threadId);
    const requestId = String(call.id);
    let end: (() => void) | undefined;
    let closed = false;
    // Routing can wait for a shell update, and a cancel or disconnect in that time must still stop the stream.
    call.client.cancels.set(requestId, () => {
      closed = true;
    });
    let vmId: string;
    try {
      vmId = await this.hub.routeSoon(call.payload);
    } catch (error) {
      call.client.cancels.delete(requestId);
      throw error;
    }
    if (closed || !call.client.open()) return;
    const { clientId } = call.client;
    // Where the client holds the thread up to, as the VM sent it: the VM sends only what came after, rather than the
    // whole thread. Unset while the client holds the saved copy, which the VM's sequence does not describe.
    let after = this.hub.resumable(clientId, vmId, threadId, call.payload.afterSequence);
    const attach = () => {
      const backend = this.hub.fleet.backend(vmId);
      if (!backend || closed) return;
      end?.();
      // The client's own forms but for those VM Bridge cannot rewrite paths in: compact IDs, turn items and bodies.
      const input: Wire = { ...call.payload, acceptCompactIds: false, acceptCompactTurnItems: false, acceptDedupedBodies: false };
      if (after === undefined) delete input.afterSequence;
      else input.afterSequence = after;
      // A bounded snapshot holds only the newest turns, so it is no copy to keep for while the VM sleeps.
      const whole = input.acceptBoundedSnapshot !== true;
      end = backend.request(call.tag, input, (frame) => {
        // The VM going to sleep ends the native stream; keep the client's stream open on the cache.
        if (frame._tag === "Exit" && this.hub.store.vm(vmId)?.state !== "ready") return;
        for (const item of (frame.values ?? []) as Wire[]) {
          if (item.kind === "snapshot" && whole) this.hub.cacheProjection(threadId, vmId, item.projection);
          else if (item.kind === "event") this.hub.refreshProjectionSoon(vmId, threadId);
          const sequence = item.kind === "snapshot" ? item.snapshotSequence : item.kind === "event" ? item.sequence : undefined;
          if (typeof sequence !== "number") continue;
          after = Math.max(after ?? sequence, sequence);
          this.hub.sawLive(clientId, vmId, threadId, sequence);
        }
        call.client.send({ ...(this.hub.out(frame, vmId) as Wire), requestId: call.id });
      });
    };
    const sleepingSnapshot = () => {
      const projection = this.hub.sleepingProjection(threadId, vmId);
      if (!projection) return false;
      after = undefined;
      this.hub.sawSaved(clientId, threadId);
      this.chunk(call, { kind: "snapshot", snapshotSequence: this.hub.shellSequence(vmId), projection: this.hub.out(projection, vmId) });
      return true;
    };
    const onAwake = (id: string) => id === vmId && attach();
    const onWake = (id: string) => id === vmId && !this.hub.fleet.backend(vmId) && sleepingSnapshot();
    this.hub.on("awake", onAwake);
    this.hub.on("wake", onWake);
    const cancel = () => {
      closed = true;
      end?.();
      this.hub.off("awake", onAwake);
      this.hub.off("wake", onWake);
    };
    call.client.cancels.set(String(call.id), cancel);
    if (this.hub.fleet.backend(vmId)) return attach();
    if (!sleepingSnapshot()) {
      cancel();
      call.client.cancels.delete(String(call.id));
      throw new Error("This thread's VM is asleep and has no saved transcript. Send a message to wake it.");
    }
    if (call.payload.requestCompletionMarker) this.chunk(call, { kind: "synchronized" });
  }

  /**
   * Preview tab events from every awake VM, as one stream. A VM's events count only for its own threads: one naming
   * another VM's thread is dropped, so no VM can open or change a tab in another project's thread.
   */
  private previewEvents(call: Call) {
    this.fanIn(call, (events, vmId) => {
      for (const event of events) {
        const shown = this.previews.event(vmId, event);
        if (shown) this.chunk(call, this.hub.out(shown, vmId));
      }
    });
  }

  /**
   * Pull request refreshes from every awake VM. Each VM counts its own, so the client gets one fleet count that
   * moves whenever any of them does.
   */
  private refreshes(call: Call) {
    let revision = 0;
    this.fanIn(call, () => this.chunk(call, ++revision));
  }

  /**
   * Changes to `linkedThreads` answers on every VM, as one count: each awake VM's own signals, and any change in the
   * merged shell to which threads link which pull requests or issues, or to their titles, projects, archiving and
   * settling. The shell covers sleeping VMs, whose threads `linkedThreads` reads there, and VMs whose T3 sends none.
   */
  private linkedThreadRefreshes(call: Call) {
    let revision = 0;
    const bump = () => this.chunk(call, ++revision);
    const links = () =>
      JSON.stringify(
        threadsOf(this.hub.shell()).flatMap((thread) => {
          const linked = [...visibleLinks(thread, "pullRequests"), ...visibleLinks(thread, "issues")];
          return linked.length ? [[thread.id, linked, thread.title, thread.projectId, thread.archivedAt ?? null, settled(thread)]] : [];
        }),
      );
    let seen = links();
    const onShell = () => {
      const next = links();
      if (next === seen) return;
      seen = next;
      bump();
    };
    this.fanIn(call, bump);
    const id = String(call.id);
    const stopVms = call.client.cancels.get(id);
    this.hub.on("shell", onShell);
    call.client.cancels.set(id, () => {
      stopVms?.();
      this.hub.off("shell", onShell);
    });
  }

  /**
   * The threads on every VM that link a pull request or issue, as T3 orders them: the most recently updated first. Each
   * awake VM answers for its own threads, as T3 matches links. A sleeping VM's, or one whose T3 failed, come from its
   * shell, for the links that `matches`.
   */
  private async linkedThreads(call: Call, kind: "pullRequests" | "issues", matches: (link: Wire) => boolean) {
    const answers = await this.awakeAnswers<{ threads?: Row[] }>(call.tag, () => call.payload);
    const answered = new Set<string>();
    const threads: Row[] = [];
    for (const { vmId, value } of answers) {
      if (!value) continue;
      answered.add(vmId);
      threads.push(...(value.threads ?? []).filter((thread) => this.hub.store.threadVm(thread.id) === vmId));
    }
    const rows = threadsOf(this.hub.shell());
    for (const row of rows) {
      const vmId = this.hub.store.threadVm(row.id);
      if (!vmId || answered.has(vmId)) continue;
      if (visibleLinks(row, kind).some(matches)) threads.push({ id: row.id, projectId: row.projectId, title: row.title, archivedAt: row.archivedAt ?? null, settled: settled(row) });
    }
    const updatedAt = new Map(rows.map((row) => [row.id, str(row.updatedAt) ?? ""]));
    threads.sort((left, right) => (updatedAt.get(right.id) ?? "").localeCompare(updatedAt.get(left.id) ?? "") || left.id.localeCompare(right.id));
    this.reply(call, { threads });
  }

  /**
   * A command's output, streamed by its thread's VM while awake. A sleeping VM's commands have all ended, so the output
   * is the one its saved transcript holds, sent as T3 sends a finished command's: one frame, then the end.
   */
  private commandOutput(call: Call) {
    const threadId = String(call.payload.threadId);
    const vmId = this.hub.store.threadVm(threadId);
    if (!vmId || this.hub.fleet.backend(vmId)) return this.forward(call);
    const item = this.hub.store.projection<Projection>(threadId, vmId)?.turnItems?.find((entry) => entry.id === call.payload.itemId);
    const output = item?.type === "command_execution" ? str(item.output) : undefined;
    if (output === undefined) throw new Error("This thread's VM is asleep. Sending a message wakes it.");
    const text = output.slice(-commandOutputChars);
    this.chunk(call, { kind: "replace", text, truncated: text.length < output.length, running: false });
    this.reply(call, null);
  }

  /** The same stream from every awake VM, and from each VM that wakes later, until the client interrupts. */
  private fanIn(call: Call, receive: (values: Wire[], vmId: string) => void) {
    const upstreams = new Map<string, () => void>();
    const detach = (vmId: string) => {
      upstreams.get(vmId)?.();
      upstreams.delete(vmId);
    };
    const attach = (vmId: string) => {
      detach(vmId);
      const backend = this.hub.fleet.backend(vmId);
      if (!backend) return;
      try {
        const stop = backend.request(call.tag, {}, (frame) => {
          // An Exit is the VM disconnecting; its next connection attaches again.
          if (frame._tag === "Chunk" && backend === this.hub.fleet.backend(vmId)) receive((frame.values ?? []) as Wire[], vmId);
        });
        upstreams.set(vmId, stop);
      } catch {
        // It disconnected meanwhile.
      }
    };
    this.hub.on("awake", attach);
    this.hub.on("offline", detach);
    call.client.cancels.set(String(call.id), () => {
      this.hub.off("awake", attach);
      this.hub.off("offline", detach);
      for (const stop of upstreams.values()) stop();
    });
    for (const vmId of this.hub.fleet.connected()) attach(vmId);
  }

  /**
   * An asset URL from the VM that has the asset, made to point at VM Bridge, which relays it. Like other reads, it does
   * not wake a sleeping VM. An upload VM Bridge still holds is its own to answer for, and so is a sleeping VM's project
   * logo it kept. A thread's image points at the copy VM Bridge keeps (see `KeptImages`), so it shows while the VM
   * sleeps.
   */
  private async assetUrl(call: Call) {
    const resource = (call.payload.resource ?? {}) as Wire;
    const attachmentId = resource._tag === "attachment" ? str(resource.attachmentId) : undefined;
    const held = attachmentId ? this.hub.attachments.held(attachmentId) : undefined;
    if (held) return this.reply(call, { relativeUrl: heldAssetUrl(held), expiresAt: Date.now() + 60 * 60_000 });
    const favicon = resource._tag === "project-favicon";
    // A project not on a VM yet has a favicon VM Bridge may have kept, and no VM to route to.
    const vmId = attachmentId ? this.hub.attachmentVm(attachmentId) : favicon ? this.hub.routeOrNull(call.payload) : this.hub.route(call.payload);
    const backend = vmId ? this.hub.fleet.backend(vmId) : undefined;
    const imageKey = KeptImages.key(resource);
    const kept = !backend && imageKey ? this.hub.images.answer(imageKey) : undefined;
    if (kept) return this.reply(call, kept);
    // The client tells this error apart: a pending upload it cannot find is one to upload again.
    if (!vmId && !favicon) return call.client.send(tagged(call.id, { _tag: "AssetAttachmentNotFoundError", resource }));
    if (!vmId || !backend) {
      const cwd = favicon ? str(resource.cwd) : undefined;
      const project = cwd ? projectForPath(cwd, this.hub.projects()) : undefined;
      const icon = project ? this.hub.icons.get(project.id) : undefined;
      if (icon) return this.reply(call, { relativeUrl: iconAssetUrl(icon), expiresAt: Date.now() + 60 * 60_000 });
      // What T3 answers for a project with no favicon: the client shows its placeholder.
      if (favicon) return call.client.send(tagged(call.id, { _tag: "AssetProjectFaviconNotFoundError", resource }));
      throw new Error("This VM is asleep. Sending a message wakes it.");
    }
    const exit = await new Promise<Frame>((resolve, reject) => {
      try {
        backend.request(call.tag, this.hub.into(call.payload, vmId), (frame) => frame._tag === "Exit" && resolve(frame));
      } catch (error) {
        reject(error);
      }
    });
    const result = exit.exit as Wire | undefined;
    if (result?._tag !== "Success") return call.client.send({ ...(this.hub.out(exit, vmId) as Wire), requestId: call.id });
    const value = this.hub.out(result.value, vmId) as Wire;
    const image = imageKey ? await this.hub.images.keep(imageKey, resource, value, backend) : undefined;
    this.reply(call, image ?? { ...value, relativeUrl: relayedAssetUrl(vmId, value.relativeUrl) });
  }

  /**
   * The user's answer to a card an agent showed in its thread, which goes only to the VM that holds the thread: only
   * that VM's agent can have asked. The payload is sent as it came, without `forward`'s routing and path translation,
   * which look at every key: a secret's field names are the agent's own, and one named like a path or an ID must not
   * steer the answer to another VM or have its value rewritten. Nothing here records or repeats the answer.
   *
   * A sleeping VM is woken only for a card that outlives its run (see `cards`). Otherwise VM Bridge refuses the answer
   * as T3 refuses one for an ended run: a VM only sleeps once its runs have ended.
   *
   * An answer that wakes its VM is accepted at once and sent once the VM is up, as a message is (see
   * `Hub.holdsMessage`): a wake takes longer than T3 clients wait before they show a request as slow. What the VM
   * says to it then goes only to the traffic log.
   */
  private async answerCard(call: Call, card: Card) {
    const { client } = call;
    const vmId = this.hub.store.threadVm(String(call.payload.threadId));
    const vm = vmId ? this.hub.store.vm(vmId) : undefined;
    const state = vm?.state;
    if (!vmId || !vm || state === "gone") return client.send(tagged(call.id, { _tag: card.error, reason: "not_found" }));
    let backend = this.hub.fleet.backend(vmId);
    if (!backend && !card.wakes) {
      if (state === "ready" || state === "busy") throw new Error("This thread's VM is reconnecting. Try again in a moment.");
      return client.send(tagged(call.id, { _tag: card.error, reason: "agent_stopped" }));
    }
    // Not while wakes are refused, such as for a spent budget: the answer then fails with the reason.
    const early = !backend && (state === "sleeping" || state === "starting") && this.hub.fleet.refusal(vm.provider) === null;
    if (early) {
      call.forwarded = true;
      this.reply(call, null);
    }
    const started = performance.now();
    const record = (ok: boolean, reason?: string) =>
      this.traffic.record({ kind: "rpc", operation: call.tag, clientId: client.clientId, vmId, status: ok ? "ok" : "error", reason, durationMs: Math.round(performance.now() - started) });
    // Held until T3 answers, so the VM does not go back to sleep in between.
    const release = this.hub.fleet.lease(vmId);
    const id = String(call.id);
    let interrupted = false;
    const pending = () => {
      interrupted = true;
    };
    if (!backend && !early) client.cancels.set(id, pending);
    try {
      backend ??= await this.hub.fleet.ensure(vmId);
    } catch (error) {
      release();
      if (interrupted) return;
      if (!early) throw error;
      return record(false, `not sent, the VM did not wake: ${message(error)}`);
    } finally {
      if (client.cancels.get(id) === pending) client.cancels.delete(id);
    }
    // Waking can take a minute. A device that left or was removed meanwhile gets nothing sent for it, unless its answer
    // was already accepted.
    if (!early && (interrupted || !client.open())) return release();
    let done = false;
    let stop: () => void;
    try {
      stop = backend.request(call.tag, call.payload, (frame) => {
        if (!early) client.send({ ...(this.hub.out(frame, vmId) as Wire), requestId: call.id });
        if (frame._tag !== "Exit") return;
        done = true;
        release();
        if (!early) client.cancels.delete(id);
        record((frame.exit as Wire | undefined)?._tag === "Success");
      });
    } catch (error) {
      release();
      if (!early) throw error;
      return record(false, message(error));
    }
    call.forwarded = true;
    if (!done && !early) {
      client.cancels.set(id, () => {
        release();
        stop();
      });
    }
  }

  private async previewTabs(call: Call) {
    const { tag, payload, client } = call;
    const threadId = str(payload.threadId) ?? "";
    const id = String(call.id);
    const controller = new AbortController();
    const { signal } = controller;
    const cancel = () => controller.abort();
    client.cancels.set(id, cancel);
    try {
      if (tag === "preview.list" || (tag === "preview.close" && payload.tabId === undefined)) {
        const result = await (tag === "preview.list" ? this.previews.list(threadId, signal) : this.previews.closeAll(threadId, signal));
        if (!signal.aborted && client.open()) this.reply(call, result);
        return;
      }
      const target = this.previews.resolve(threadId, tag === "preview.open" ? undefined : payload.tabId);
      if (!target) {
        if (tag === "preview.close" || tag === "preview.reportStatus") return this.reply(call, null);
        throw new Error("This VM is asleep. Sending a message wakes it.");
      }
      // Another VM's server is not one a device for some projects can be shown to be allowed.
      if (tag === "preview.open" && typeof payload.url === "string" && payload.runtime === "server" && !client.access?.projects) {
        const remote = await this.previews.open(target.vmId, payload, signal);
        if (signal.aborted || !client.open()) return;
        if (!this.previews.active(target) || (remote && !this.previews.active(remote))) throw new Error("The preview moved.");
        if (remote) {
          const input = { ...payload, threadId: remote.threadId, url: remote.url };
          return this.sendPreview(call, remote.vmId, remote.backend, input, remote.visit);
        }
      }
      const input: Wire = { ...payload, threadId: target.threadId };
      if (target.tabId) input.tabId = target.tabId;
      if (tag === "preview.open" && payload.runtime === "server" && typeof payload.url === "string") {
        input.url = this.localServers.navigate(target.vmId, payload.url);
        if (!input.url) throw new Error("The mapped server is no longer available.");
      }
      this.sendPreview(call, target.vmId, target.backend, input, target.visit);
    } catch (error) {
      if (!signal.aborted && client.open()) throw error;
    } finally {
      if (client.cancels.get(id) === cancel) client.cancels.delete(id);
    }
  }

  private sendPreview(call: Call, vmId: string, backend: Backend, input: Wire, visit?: Visit) {
    const { client, tag } = call;
    const started = performance.now();
    const finish = visit && tag === "preview.open" ? this.previews.begin(visit) : undefined;
    let done = false;
    const receive = (frame: Frame) => {
      if (frame._tag !== "Exit") return;
      done = true;
      finish?.();
      client.cancels.delete(String(call.id));
      if (!client.open()) return;
      const exit = frame.exit as Wire;
      const ok = exit._tag === "Success";
      try {
        let result = exit;
        if (ok && (tag === "preview.open" || tag === "preview.adjust" || tag === "preview.resize")) {
          const threadId = String(input.threadId);
          if (tag !== "preview.open" && (exit.value as Wire)?.tabId !== input.tabId) throw new Error("The preview tab changed.");
          const value = this.previews.reply({ vmId, backend, threadId, visit }, exit.value as Wire);
          result = { ...exit, value };
        } else if (ok && visit && tag === "preview.close") {
          this.previews.closed(visit, [String(input.tabId)]);
        } else if (!ok && visit) {
          result = this.previews.failure(visit, exit, call.payload);
        }
        client.send({ _tag: "Exit", requestId: call.id, exit: this.hub.out(result, vmId) });
      } catch (error) {
        this.fail(call, error);
      }
      this.traffic.record({ kind: "rpc", operation: tag, clientId: client.clientId, vmId, status: ok ? "ok" : "error", durationMs: Math.round(performance.now() - started) });
    };
    try {
      const stop = backend.request(tag, input, receive);
      call.forwarded = true;
      if (!done) client.cancels.set(String(call.id), () => {
        finish?.();
        stop();
      });
    } catch (error) {
      finish?.();
      throw error;
    }
  }

  /**
   * Stops a server a VM lists, named by the port clients see it on. Only with the scope T3 asks for, and only while
   * that process runs that server: the stop goes to the server's VM alone, with the VM's own port.
   */
  private async stopLocalServer(call: Call) {
    const { client } = call;
    const { pid, port } = call.payload;
    // Discovery can take seconds. Never stop a process for a client that interrupted or disconnected meanwhile.
    const id = String(call.id);
    let interrupted = false;
    const pending = () => {
      interrupted = true;
    };
    client.cancels.set(id, pending);
    let target;
    try {
      target = typeof port === "number" && typeof pid === "number" ? await this.localServers.target(port, pid) : null;
    } finally {
      if (client.cancels.get(id) === pending) client.cancels.delete(id);
    }
    if (interrupted || !client.open()) return;
    if (!target) return client.send(tagged(call.id, { _tag: "PreviewStopLocalServerError", reason: "not-found" }));
    this.sendPreview(call, target.vmId, target.backend, { pid, port: target.vmPort });
  }

  /** Each awake VM's answer to the same read, `null` for a VM that failed it. Sleeping VMs are not woken for it. */
  private awakeAnswers<T>(tag: string, payloadFor: (vmId: string) => Wire | null) {
    return Promise.all(
      this.hub.fleet.connected().flatMap((vmId) => {
        const backend = this.hub.fleet.backend(vmId);
        const payload = payloadFor(vmId);
        if (!backend || !payload) return [];
        return [
          backend
            .call<unknown>(tag, this.hub.into(payload, vmId))
            .then((value) => ({ vmId, value: this.hub.out(value, vmId) as T }))
            .catch(() => ({ vmId, value: null })),
        ];
      }),
    );
  }

  /**
   * Message search on every awake VM, and in the threads saved from the VMs that are not, ranked together as T3 ranks
   * one server's hits, one hit per thread. Titles need no server: the client matches them itself from the shell.
   */
  private async searchThreads(call: Call) {
    const { payload } = call;
    const limit = Math.min(50, Math.max(1, Math.trunc(Number(payload.limit ?? 50)) || 50));
    // Read before any wait, so a VM is searched either live or from its saved threads.
    const saved = payload.titlesOnly === true ? [] : this.savedThreads(payload.projectIds);
    const id = String(call.id);
    const controller = new AbortController();
    const cancel = () => controller.abort();
    call.client.cancels.set(id, cancel);
    const [answers, savedMatches] = await Promise.all([
      this.awakeAnswers<{ matches?: SearchMatch[] }>(call.tag, () => payload),
      this.savedSearch.search((str(payload.query) ?? "").slice(0, 200), limit, saved, controller.signal),
    ]).finally(() => {
      if (call.client.cancels.get(id) === cancel) call.client.cancels.delete(id);
    });
    if (controller.signal.aborted || !call.client.open()) return;
    const found = answers.filter((answer) => answer.value !== null);
    if (answers.length && !found.length) {
      return call.client.send(tagged(call.id, { _tag: "OrchestrationSearchThreadsError", message: "Failed to search threads" }));
    }
    const live = found.flatMap(({ vmId, value }) =>
      // A VM's hits count only for its own threads.
      (value?.matches ?? []).filter((match) => this.hub.store.threadVm(match.threadId) === vmId),
    );
    const vmOf = new Map(saved.map((thread) => [thread.threadId, thread.vmId]));
    const ranked = [...live, ...savedMatches.map((match) => this.hub.out(match, vmOf.get(match.threadId)!) as SearchMatch)].sort(
      (left, right) =>
        (right.quality ?? 0) - (left.quality ?? 0) ||
        Number(left.source !== "user") - Number(right.source !== "user") ||
        (right.messageCreatedAt ?? "").localeCompare(left.messageCreatedAt ?? ""),
    );
    // One hit per thread, as from one T3 server.
    const matches: SearchMatch[] = [];
    for (const match of ranked) {
      if (matches.length === limit) break;
      if (!matches.some((kept) => kept.threadId === match.threadId)) matches.push(match);
    }
    this.reply(call, { matches });
  }

  /**
   * The threads a message search reads from saved copies, newest first: those T3 would search, on VMs that are not
   * connected, with a copy saved by their own VM.
   */
  private savedThreads(projectIds: unknown): SavedThread[] {
    const shell = this.hub.shell();
    const projects = new Set((shell.projects ?? []).map((project) => project.id));
    const asked = Array.isArray(projectIds) ? new Set(projectIds) : undefined;
    const placed = new Map(this.hub.store.threads().map((thread) => [thread.id, thread.vmId]));
    const stamps = new Map<string, Map<string, string | null>>();
    const threads: (SavedThread & { updatedAt: string })[] = [];
    for (const row of shell.threads ?? []) {
      const projectId = str(row.projectId);
      const lineage = (row.lineage ?? {}) as Wire;
      const hidden =
        row.archivedAt != null ||
        lineage.relationshipToParent === "subagent" ||
        lineage.sideChat === true ||
        lineage.workflowStep === true ||
        (typeof row.delegatedFrom === "object" && row.delegatedFrom !== null) ||
        (row.handoff as Wire | undefined)?.state === "departed";
      if (hidden || !projectId || !projects.has(projectId) || (asked && !asked.has(projectId))) continue;
      const vmId = placed.get(row.id);
      if (!vmId || this.hub.fleet.backend(vmId)) continue;
      if (!stamps.has(vmId)) stamps.set(vmId, this.hub.store.projectionStamps(vmId));
      const stamp = stamps.get(vmId)?.get(row.id);
      if (stamp === undefined) continue;
      const version = JSON.stringify([vmId, stamp, threadStamp(row)]);
      threads.push({ threadId: row.id, projectId, vmId, version, updatedAt: str(row.updatedAt) ?? "" });
    }
    return threads.sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
  }

  /**
   * Find in a thread (`searchThread`, `searchThreadStream`) whose VM is not connected, from its saved copy, archived
   * or not, instead of waking the VM. A connected VM answers itself.
   */
  private findInThread(call: Call) {
    const threadId = String(call.payload.threadId);
    const vmId = this.hub.store.threadVm(threadId);
    if (!vmId || this.hub.fleet.backend(vmId)) return this.forward(call);
    const row = threadsOf(this.hub.shell()).find((thread) => thread.id === threadId);
    const stamp = row && this.hub.store.projectionStamps(vmId).get(threadId);
    const result =
      row && stamp !== undefined
        ? this.savedFind.find(
            JSON.stringify([threadId, vmId, stamp, threadStamp(row)]),
            () => this.hub.store.projection<Projection>(threadId, vmId),
            call.payload,
            this.hub.shellSequence(vmId),
          )
        : null;
    if (!result) {
      return call.client.send(tagged(call.id, { _tag: "OrchestrationV2SearchThreadError", cause: "This thread has no saved copy to search while its VM sleeps." }));
    }
    if (call.tag === "orchestration.searchThread") return this.reply(call, result);
    this.chunk(call, result);
    this.reply(call, null);
  }

  /**
   * Pull requests are read by each project's primary VM, for the projects the client asked about (or all of them),
   * and merged. A project whose VM is asleep is listed as an error rather than waking it.
   */
  private async pullRequestList(call: Call) {
    const { projectId: _, projectIds: __, ...rest } = call.payload;
    const { byVm, unread } = this.projectReaders(call.payload);
    const merged: PullRequestList = { viewers: {}, providers: [], entries: [], errors: unread.map(notAwake), truncated: false, nextCursors: {} };
    const answers = await this.awakeAnswers<PullRequestList>(call.tag, (vmId) => {
      const rows = byVm.get(vmId);
      return rows ? { ...rest, projectIds: rows.map((project) => project.id) } : null;
    });
    for (const { vmId, value } of answers) {
      if (!value) {
        merged.errors.push(...(byVm.get(vmId) ?? []).map((project) => unlisted(project, "Its pull requests could not be read.")));
        continue;
      }
      merged.viewers = { ...merged.viewers, ...value.viewers };
      merged.entries.push(...value.entries);
      merged.errors.push(...value.errors);
      merged.truncated ||= value.truncated;
      merged.nextCursors = { ...merged.nextCursors, ...value.nextCursors };
      for (const provider of value.providers) {
        const index = merged.providers.findIndex((seen) => seen.host === provider.host);
        const seen = merged.providers[index];
        if (!seen) {
          merged.providers.push(provider);
          continue;
        }
        const { projectIds: _, ...shared } = seen;
        merged.providers[index] = {
          ...shared,
          projectCount: seen.projectCount + provider.projectCount,
          // Absent means every counted project, so the merge keeps the list only when both have one.
          ...(seen.projectIds && provider.projectIds ? { projectIds: [...seen.projectIds, ...provider.projectIds] } : {}),
          configured: seen.configured && provider.configured,
          detail: seen.detail ?? provider.detail,
        };
      }
    }
    merged.entries.sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
    this.reply(call, merged);
  }

  /**
   * Issues, read by each project's primary VM and merged as T3 merges its own projects', with the projects no VM reads
   * now as errors, as in the pull request list.
   */
  private async issueList(call: Call) {
    const { payload } = call;
    // One scope read through a project's sign-in, whatever else the request names.
    const from = payload.from as Wire | undefined;
    const { byVm, unread } = this.projectReaders(from ? { projectId: str(from.projectId) ?? "" } : payload);
    const projectIds = (this.hub.shell().projects ?? []).map((project) => project.id);
    const answers = await this.awakeAnswers<IssueList>(call.tag, (vmId) => {
      const read = byVm.get(vmId)?.map((project) => project.id);
      if (!read || from || typeof payload.projectId === "string") return read ? payload : null;
      // T3 takes the projects to leave out, not the ones to read. A project on two VMs is read on its primary only.
      return { ...payload, excludeProjectIds: projectIds.filter((id) => !read.includes(id)) };
    });
    const merged: IssueList = { viewers: {}, trackers: [], entries: [], errors: unread.map(notAwake), nextCursors: {} };
    // A fork and its source list the same issues, and can be on different VMs.
    const entries = new Map<string, IssueList["entries"][number]>();
    const scopes = new Map<string, Wire>();
    for (const { vmId, value } of answers) {
      const projects = byVm.get(vmId) ?? [];
      if (!value) {
        merged.errors.push(...projects.map((project) => unlisted(project, "Its issues could not be read.")));
        continue;
      }
      merged.viewers = { ...merged.viewers, ...value.viewers };
      merged.nextCursors = { ...merged.nextCursors, ...value.nextCursors };
      merged.errors.push(...value.errors);
      for (const entry of value.entries) {
        const key = JSON.stringify([entry.tracker, entry.host, entry.scope, entry.key]);
        if (!entries.has(key) && projects.some((project) => project.id === entry.projectId)) entries.set(key, entry);
      }
      for (const scope of value.scopes ?? []) {
        const key = JSON.stringify([scope.tracker, scope.host, scope.scope]);
        if (!scopes.has(key)) scopes.set(key, scope);
      }
      for (const tracker of value.trackers) {
        const index = merged.trackers.findIndex((seen) => seen.host === tracker.host);
        const seen = merged.trackers[index];
        if (!seen) {
          merged.trackers.push(tracker);
          continue;
        }
        // As T3 judges a host read with several accounts: usable when any of them works. The rest are project errors.
        merged.trackers[index] = { ...(seen.configured ? seen : tracker), projectCount: seen.projectCount + tracker.projectCount };
      }
    }
    const newest = payload.sort === "created" ? "createdAt" : "updatedAt";
    merged.entries = [...entries.values()].sort((left, right) => right[newest].localeCompare(left[newest]));
    // Absent from a T3 before it, which clients then take as not known.
    if (answers.every(({ value }) => !value || value.scopes)) merged.scopes = [...scopes.values()];
    this.reply(call, merged);
  }

  /**
   * The projects a pull request or issue read asks about (`projectId`, `projectIds`, or every project but
   * `excludeProjectIds`), by the awake primary VM that reads each, and those no VM can read now, with the VM they are
   * on, if any.
   */
  private projectReaders(payload: Wire) {
    const { projectId, projectIds, excludeProjectIds } = payload;
    const projects = (this.hub.shell().projects ?? []).filter((project) => !Array.isArray(excludeProjectIds) || !excludeProjectIds.includes(project.id));
    const named = Array.isArray(projectIds) ? projects.filter((project) => projectIds.includes(project.id)) : projects;
    const asked = typeof projectId === "string" ? named.filter((project) => project.id === projectId) : named;
    const byVm = new Map<string, Row[]>();
    const unread: { project: Row; vmId: string | null }[] = [];
    for (const project of asked) {
      const vmId = this.hub.routeOrNull({ projectId: project.id });
      if (vmId && this.hub.fleet.backend(vmId)) byVm.set(vmId, [...(byVm.get(vmId) ?? []), project]);
      else unread.push({ project, vmId });
    }
    return { byVm, unread };
  }

  /**
   * Line counts for listed pull requests, each read by its project's VM, as the list was. A sleeping VM's are left out,
   * as T3 leaves out those its host cannot count.
   */
  private async pullRequestStats(call: Call) {
    const refs = Array.isArray(call.payload.refs) ? (call.payload.refs as Wire[]) : [];
    const byVm = new Map<string, Wire[]>();
    for (const ref of refs) {
      const vmId = this.hub.routeOrNull({ projectId: ref.projectId });
      if (vmId && this.hub.fleet.backend(vmId)) byVm.set(vmId, [...(byVm.get(vmId) ?? []), ref]);
    }
    const answers = await this.awakeAnswers<{ stats?: Wire[] }>(call.tag, (vmId) => {
      const owned = byVm.get(vmId);
      return owned ? { refs: owned } : null;
    });
    this.reply(call, { stats: answers.flatMap(({ value }) => value?.stats ?? []) });
  }

  /**
   * Labels, authors or references to filter pull requests by, from the VMs that read the projects asked about, as the
   * list is read. Options for projects no VM read are missing, so the answer says it is cut short.
   */
  private async filterOptions(call: Call) {
    const { projectId: _, projectIds: __, ...rest } = call.payload;
    const { byVm, unread } = this.projectReaders(call.payload);
    const answers = await this.awakeAnswers<{ labels: Wire[]; authors: Wire[]; references: Wire[]; truncated: boolean }>(call.tag, (vmId) => {
      const rows = byVm.get(vmId);
      return rows ? { ...rest, projectIds: rows.map((project) => project.id) } : null;
    });
    const found = answers.flatMap(({ value }) => (value ? [value] : []));
    const distinct = (items: Wire[], key: string) => [...new Map(items.map((item) => [item[key], item])).values()];
    this.reply(call, {
      labels: distinct(found.flatMap((value) => value.labels), "name"),
      authors: distinct(found.flatMap((value) => value.authors), "login"),
      references: distinct(found.flatMap((value) => value.references), "reference"),
      truncated: unread.length > 0 || found.length < answers.length || found.some((value) => value.truncated),
    });
  }

  /**
   * The account a host is read with, which clients ask before they read a pull request through another environment.
   * Every VM reads a host with the credentials VM Bridge gives it, so the first awake VM that reads the host answers.
   * None is woken: clients wait 2 seconds for this.
   */
  private async routingIdentity(call: Call) {
    const reads = this.hub.fleet.connected().flatMap((vmId) => {
      const backend = this.hub.fleet.backend(vmId);
      return backend ? [backend.call<unknown>(call.tag, this.hub.into(call.payload, vmId)).then((value) => this.hub.out(value, vmId))] : [];
    });
    const identity = await Promise.any(reads).catch(() => null);
    if (!identity) throw new Error("No awake VM reads this host.");
    this.reply(call, identity);
  }

  /**
   * T3 clients detach a thread's agent sessions, and wait for it, before they delete the thread. A VM that is not
   * connected has no session to detach until it connects, so the detach is held like the delete, to reach it just
   * before the delete, instead of waking it. A connected VM gets it at once, as any stop.
   */
  private detachesAway(payload: Wire) {
    const threadId = str(payload.threadId);
    const vmId = threadId ? this.hub.store.threadVm(threadId) : null;
    return payload.type === "provider-session.detach" && vmId !== null && !this.hub.fleet.backend(vmId);
  }

  /**
   * A message to a sleeping VM is held for it (see `Hub.holdsMessage`), unless the T3 the VM last ran cannot serve it,
   * such as one asking for a fresh context: that one waits for the wake, which may bring a T3 that can, and is refused
   * if it does not.
   */
  private holdsMessage(payload: Wire) {
    if (!this.hub.holdsMessage(payload)) return false;
    const vmId = this.hub.store.threadVm(String(payload.threadId));
    return !vmId || !refusal("orchestration.dispatchCommand", payload, this.hub.nativeConfig(vmId));
  }

  /** The composer's file search on a sleeping VM, from the files the VM listed as it went to sleep, or GitHub's. */
  private async searchAsleep(payload: Wire, vmId: string) {
    const cwd = str(payload.cwd);
    const checkout = cwd ? this.hub.checkoutAt(cwd, vmId) : undefined;
    const worktree = checkout?.path ? { vmId, path: checkout.path } : undefined;
    return checkout && this.files?.search(checkout.project, checkout.branch, checkout.folder, payload, worktree);
  }

  /**
   * T3's `projects.mutate`. A repository VM Bridge placed changes on its primary VM, which its other VMs follow (see
   * `Hub.followPrimaries`), and is removed from all of them (see `Clones.remove`). Its folder is VM Bridge's to keep.
   * Any other project is its VM's own.
   */
  private async mutateProject(call: Call) {
    const { payload } = call;
    const project = this.hub.store.project(str(payload.projectId) ?? "");
    try {
      if (project && payload.type === "project.delete") return this.reply(call, await this.clones.remove(project, payload));
      if (project && payload.workspaceRoot !== undefined && payload.workspaceRoot !== projectRoot(project)) {
        throw new Error("VM Bridge keeps this repository in a folder of its own on each VM, so the folder cannot change.");
      }
    } catch (error) {
      return call.client.send(tagged(call.id, { _tag: "ProjectMutationError", commandId: str(payload.commandId) ?? "", message: message(error) }));
    }
    return this.forward(call);
  }

  /** Routes a request to its VM, waking the VM only for requests that change something. */
  private async forward(call: Call) {
    const { tag, payload, client } = call;
    const scheduled = scheduleMutations.has(tag) || webhookLog.has(tag);
    if (
      !scheduled &&
      !forwardable.test(tag) &&
      tag !== "worktreeSetup.cancel" &&
      tag !== "sourceControl.appAccess" &&
      tag !== "sourceControl.lookupRepository"
    ) {
      throw new Error(`VM Bridge does not support '${tag}'.`);
    }
    if (tag === "orchestration.launchThread" || (tag === "orchestration.dispatchCommand" && payload.type === "thread.create")) {
      const projectId = str(payload.projectId);
      if (projectId) this.clones.requireReady(projectId);
    } else if (tag === "orchestration.dispatchCommand" && payload.type === "thread.turn.start") {
      const bootstrap = payload.bootstrap as { createThread?: Wire } | undefined;
      const projectId = str(bootstrap?.createThread?.projectId);
      if (projectId) this.clones.requireReady(projectId);
    }
    if (tag === "orchestration.dispatchCommand" && (isHeldCommand(payload) || this.detachesAway(payload) || this.holdsMessage(payload))) {
      this.reply(call, { sequence: this.hub.holdCommand(payload) });
      // T3 only sends visits while the user is looking at the thread. Only the open (`opened`, sent once per thread
      // every 10 minutes) wakes its VM, not the visits it repeats while they read it.
      const visited = payload.type === "thread.visit" ? str(payload.threadId) : undefined;
      if (visited) this.visitedThreads.set(client.clientId, visited);
      if (visited && payload.opened === true) this.hub.prewakeThread(visited, "thread opened");
      return;
    }
    const requestId = String(call.id);
    const launching = tag === "orchestration.launchThread" ? str(payload.threadId) : undefined;
    const controller = new AbortController();
    const waiting = launching ? this.pendingSetups.get(launching) ?? new Set<() => void>() : undefined;
    const detach = () => {
      if (client.cancels.get(requestId) === interrupt) client.cancels.delete(requestId);
      if (launching && waiting?.delete(cancel) && !waiting.size) this.pendingSetups.delete(launching);
    };
    const interrupt = () => {
      detach();
      controller.abort();
      if (launching && !waiting?.size) this.hub.reportSetup(launching, "Setup cancelled.", "cancelled");
    };
    // An explicit setup cancellation also owes the launch caller a terminal response.
    // A transport Interrupt (or disconnect) needs no reply.
    const cancel = () => {
      interrupt();
      if (client.open()) this.fail(call, new Error("Worktree setup cancelled."));
    };
    if (launching && waiting) {
      waiting.add(cancel);
      this.pendingSetups.set(launching, waiting);
    }
    client.cancels.set(requestId, interrupt);
    try {
      await this.sendToVm(call, controller.signal, detach);
    } catch (error) {
      if (controller.signal.aborted) return;
      if (!client.open()) return interrupt();
      throw error;
    } finally {
      detach();
    }
  }

  private async sendToVm(call: Call, signal: AbortSignal, detach: () => void) {
    const { tag, payload, client } = call;
    const check = () => {
      signal.throwIfAborted();
      if (!client.open()) throw new Error("Client disconnected.");
    };
    const scheduled = scheduleMutations.has(tag) || webhookLog.has(tag);
    const intentional = intentionalWrites.has(tag);
    const mutating = scheduleMutations.has(tag) || tag === "orchestration.launchThread" || tag === "orchestration.dispatchCommand" || mutation.test(tag) || intentional;
    const launching = tag === "orchestration.launchThread" ? str(payload.threadId) : undefined;
    const progress = (detail: string) => launching && !signal.aborted && this.hub.reportSetup(launching, detail);
    check();
    progress("Finding a VM for this project");

    const routed = scheduled
      ? await this.hub.scheduleTarget(tag, payload, signal).then((vmId) => ({ vmId, payload: this.hub.into(payload, vmId), claim: undefined }))
      : await this.hub.prepare(tag, payload, mutating && !intentional, progress, signal);
    const { vmId } = routed;
    check();

    const awake = Boolean(this.hub.fleet.backend(vmId));
    if (!mutating && !awake) {
      // The composer's @ file search: a message to this VM is likely next.
      if (tag === "projects.searchEntries" && client.access?.level !== "view") this.hub.prewake(vmId, "@ file search");
      const cached = tag === "orchestration.getThreadProjection" ? this.hub.store.projection(String(payload.threadId), vmId) : null;
      if (cached) return this.reply(call, this.hub.out(cached, vmId));
      const found = tag === "projects.searchEntries" ? await this.searchAsleep(payload, vmId) : undefined;
      check();
      if (found) return this.reply(call, found);
      // Waking one costs money, so a device that views only never does.
      const wakes = client.access?.level !== "view" && (pullRequestPage.has(tag) || webhookLog.has(tag) || wakesForIssue(tag, payload));
      if (!wakes) throw new Error("This VM is asleep. Sending a message wakes it.");
    }

    const release = mutating ? this.hub.fleet.lease(vmId) : () => {};
    signal.addEventListener("abort", release, { once: true });
    let done = false;
    let stop: () => void;
    try {
      progress(awake ? "Preparing the workspace" : "Starting the VM");
      check();
      const backend = await this.hub.fleet.ensure(vmId, launching ? signal : undefined);
      check();
      const refused = refusal(tag, payload, this.hub.nativeConfig(vmId));
      if (refused) throw new Error(refused);
      progress("Preparing the workspace");
      let outgoing = routed.payload;
      if (mutating) {
        await this.hub.fetchBase(vmId, tag, payload);
        check();
        outgoing = await this.hub.attachments.handOver(routed.payload, vmId, backend, signal);
        check();
        await this.hub.afterHeld(vmId, payload, signal);
        check();
      }
      routed.claim?.();
      detach();
      const started = performance.now();
      stop = backend.request(tag, outgoing, (frame) => {
        if (done) return;
        client.send({ ...(this.hub.out(frame, vmId) as Wire), requestId: call.id });
        if (frame._tag !== "Exit") return;
        done = true;
        release();
        client.cancels.delete(String(call.id));
        const ok = (frame.exit as Wire | undefined)?._tag === "Success";
        this.traffic.record({ kind: "rpc", operation: tag, clientId: client.clientId, vmId, status: ok ? "ok" : "error", durationMs: Math.round(performance.now() - started) });
        if (launching) this.hub.reportSetup(launching, ok ? "Workspace handed to T3" : "T3 could not start the thread.", ok ? "done" : "failed");
      });
    } catch (error) {
      if (!signal.aborted) release();
      throw error;
    } finally {
      signal.removeEventListener("abort", release);
    }
    call.forwarded = true;
    if (!done) {
      client.cancels.set(String(call.id), () => {
        done = true;
        release();
        // Interrupting the RPC after handoff does not confirm that T3 cancelled the worktree.
        stop();
        if (launching) this.hub.reportSetup(launching, "Workspace handed to T3", "done");
      });
      // A subscription opened during placement can now attach to the owning VM.
      if (launching) this.hub.emit("setup", launching);
    }
  }
}
