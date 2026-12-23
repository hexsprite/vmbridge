// `vmbridge opencode` and its like for other agents: from a local repository to the agent running in a fresh worktree on
// one of its project's VMs.
import { launchKinds, type AgentTerminal, type LaunchKind, type OpenCodeLaunchEvent, type OpenCodeWorktrees, type PullRequest } from "@vmbridge/contracts";
import { newToken } from "../auth/tokens.ts";
import { message, WorktreeGone } from "../fleet.ts";
import { fetchPullRequest } from "../github.ts";
import { providers } from "../providers/index.ts";
import type { Store } from "../store.ts";
import type { Traffic } from "../traffic.ts";
import type { Clones } from "./clones.ts";
import type { Hub } from "./hub.ts";
import { githubName } from "./repos.ts";
import { openCodePrefix, promptText } from "./opencode.ts";
import { issueSession } from "./opencode-auth.ts";

/** A branch as the clone flow takes one. */
const branchName = (branch: string) => /^[\w./-]+$/.test(branch) && !branch.startsWith("-") && !branch.includes("..");

/** The worktree an agent was started for. */
export interface LaunchTarget {
  projectId: string;
  vmId: string;
  name: string;
  /** The worktree on the VM. */
  directory: string;
  /** The agent's settings on the machine that asked, as its terminal sent them. Empty when it sent none. */
  settings: Record<string, unknown>;
  /** The device that asked. */
  clientId?: string;
}

interface LaunchAddress {
  path: string;
  password: string;
  terminal?: AgentTerminal;
}

/** What a launch needs from an agent besides the VM and the worktree. */
export interface LaunchAgent {
  /** As people know it, such as "OpenCode". */
  label: string;
  /** Gets the agent ready on an awake VM. It runs beside the worktree being made, so it cannot count on the folder. */
  start(vmId: string, detail: (text: string) => void): Promise<unknown>;
  /**
   * Where the terminal reaches it, under VM Bridge's address, and the password it asks for. Called once the worktree is
   * there, while `start` may still run.
   */
  address(target: LaunchTarget): LaunchAddress | Promise<LaunchAddress>;
}

type Deps = {
  store: Store;
  hub: Hub;
  clones: Clones;
  traffic: Traffic;
  githubToken: () => string | undefined;
  /** The agents besides OpenCode that can be launched. */
  agents?: Partial<Record<LaunchKind, LaunchAgent>>;
};

/** The password a project's sessions are signed with, made on first use. */
export function projectPassword(store: Store, projectId: string) {
  const kept = store.openCodePassword(projectId);
  if (kept) return kept;
  const password = newToken();
  store.setOpenCodePassword(projectId, password);
  return password;
}

function openCodeAgent({ store, hub }: Deps): LaunchAgent {
  return {
    label: "OpenCode",
    start: (vmId, detail) => hub.fleet.opencode(vmId, detail),
    address: ({ projectId, vmId, name }) => ({
      path: `${openCodePrefix}${projectId}/w/${vmId}/${name}`,
      password: issueSession(projectPassword(store, projectId), projectId, { vmId, name }),
    }),
  };
}

/** The agent an address under `/api/vmbridge/` launches, or null when it names none. */
export function launchedAgent(path: string): LaunchKind | null {
  return launchKinds.find((agent) => path === `/api/vmbridge/${agent}`) ?? null;
}

/**
 * `/api/vmbridge/<agent>`, such as `/api/vmbridge/opencode`. POST starts the agent in a new worktree, or one made before
 * (see `launch`). DELETE, sent when the terminal app closes, removes that worktree unless it holds work. GET lists the
 * worktrees of a repository made for that agent.
 */
export function openCodeLauncher(deps: Deps) {
  const agents: Partial<Record<LaunchKind, LaunchAgent>> = { ...deps.agents, opencode: openCodeAgent(deps) };
  return async (request: Request, clientId?: string): Promise<Response> => {
    const kind = launchedAgent(new URL(request.url).pathname);
    const agent = kind && agents[kind];
    if (!agent) return new Response("Not Found", { status: 404 });
    if (request.method === "GET") return await list(deps, kind, request);
    if (request.method === "POST") return launch(deps, kind, agent, request, clientId);
    if (request.method === "DELETE") return finish(deps, kind, agent, request);
    return new Response("Method Not Allowed", { status: 405 });
  };
}

/**
 * Finds or adds the project for `remote`, places it on a VM as a new thread would be, makes a worktree there and starts
 * the agent. With `resume`, it opens that worktree again instead. The answer is a stream of JSON lines, one per step, so
 * the terminal shows each as it happens. The last line has the agent's address under this server and its password, or
 * the error.
 */
async function launch({ store, hub, clones, traffic }: Deps, kind: LaunchKind, agent: LaunchAgent, request: Request, clientId?: string) {
  const body = (await request.json().catch(() => null)) as { remote?: unknown; branch?: unknown; resume?: unknown; settings?: unknown } | null;
  const remote = typeof body?.remote === "string" ? body.remote : "";
  const branch = typeof body?.branch === "string" && branchName(body.branch) ? body.branch : null;
  const resume = typeof body?.resume === "string" ? body.resume : null;
  const settings = body?.settings && typeof body.settings === "object" && !Array.isArray(body.settings) ? (body.settings as Record<string, unknown>) : {};
  const encoder = new TextEncoder();
  /** Aborts once nobody waits for this launch, so a VM does not go on waking for it. */
  const leaving = new AbortController();
  const stream = new ReadableStream<Uint8Array>({
    // `vb` never picks a launch up again, so this one needs no `leaveMs`.
    cancel: () => leaving.abort(),
    async start(controller) {
      const send = (event: OpenCodeLaunchEvent) => {
        try {
          controller.enqueue(encoder.encode(`${JSON.stringify(event)}\n`));
        } catch {
          // The terminal went away. The steps on a VM that is up finish, and the worktree stays for next time.
        }
      };
      const step = (text: string) => send({ step: text });
      const detail = (text: string) => send({ detail: text });
      const started = performance.now();
      let vmId: string | undefined;
      try {
        const project = clones.add(remote);
        let worktree: { name: string; path: string; branch: string; base: string | null };
        let sessionId: string | null = null;
        // The agent starts beside the worktree being made. What it does shows once its step does, not under the worktree's.
        let opening: Promise<unknown> | undefined;
        let openingDetail: string | null = null;
        let showOpening = false;
        const begin = <T>(starting: Promise<T>) => {
          opening = starting;
          starting.catch(() => {});
          return starting;
        };
        const progress = (text: string) => {
          openingDetail = text;
          if (showOpening) detail(text);
        };
        const start = (vmId: string) => begin(agent.start(vmId, progress));
        if (resume) {
          // Where VM Bridge noted it, so only that VM wakes. Worktrees from before it noted them are looked for.
          const noted = store.openCodeWorktrees(project.id).find((row) => row.name === resume);
          const refuseOther = (made?: LaunchKind) => {
            if (made && made !== kind) throw new Error(`${resume} was made for another agent. Open it with \`vb ${made} resume ${resume}\`.`);
          };
          refuseOther(noted?.agent);
          step(`Opening ${noted?.branch ?? resume}`);
          // Where it was noted, the agent starts as soon as the VM is ready. OpenCode also answers whether the worktree is there.
          const ready = (id: string) => {
            if (kind === "opencode") return begin(hub.fleet.opencode(id, progress));
            void start(id);
          };
          const found = await hub.fleet.findWorktree(project.id, resume, step, detail, noted?.vmId, ready, leaving.signal).catch((error: unknown) => {
            // Only when it is gone: one git could not open is still there, with its work.
            if (noted && error instanceof WorktreeGone) store.removeOpenCodeWorktree(project.id, resume);
            throw error;
          });
          vmId = found.vmId;
          // One switched to another branch does not say whose it was, so it opens with the agent the user named.
          if (!noted && found.branch) refuseOther(madeFor(resume, found.branch));
          // OpenCode's answer has no branch, so it is the one noted until git's comes in.
          const foundBranch = found.branch ?? noted?.branch ?? "HEAD";
          worktree = { ...found, name: resume, branch: foundBranch, base: noted?.base ?? null };
          sessionId = noted?.sessionId ?? null;
          if (noted) {
            store.touchOpenCodeWorktree(project.id, resume);
            if (found.branch) store.setOpenCodeWorktreeBranch(project.id, resume, found.branch);
          } else store.addOpenCodeWorktree({ projectId: project.id, vmId, agent: kind, name: resume, branch: foundBranch, base: null });
        } else {
          step(`Finding a VM for ${project.title}`);
          const placement = await hub.placeOpenCode(project.id, step, detail, leaving.signal);
          vmId = placement.vmId;
          if (placement.notice) send({ notice: placement.notice });
          void start(vmId);
          step("Making a worktree");
          worktree = await hub.fleet.worktree(vmId, project.id, branch, kind);
          store.addOpenCodeWorktree({ projectId: project.id, vmId, agent: kind, ...worktree });
        }
        step(`Starting ${agent.label}`);
        showOpening = true;
        if (openingDetail) detail(openingDetail);
        const target = { projectId: project.id, vmId, name: worktree.name, directory: worktree.path, settings, clientId };
        const [address] = await Promise.all([agent.address(target), opening ?? start(vmId)]);
        traffic.record({ kind: "system", operation: `${agent.label} worktree for ${project.title}`, vmId, status: "ok", durationMs: Math.round(performance.now() - started) });
        const vm = store.vm(vmId);
        const github = githubName(project.url);
        send({
          ready: {
            ...address,
            projectId: project.id,
            project: project.title,
            repositoryUrl: github ? `https://github.com/${github}` : null,
            vmId,
            vm: vm?.name ?? vmId,
            provider: vm ? providers[vm.provider].label : "",
            name: worktree.name,
            directory: worktree.path,
            branch: worktree.branch,
            base: worktree.base,
            sessionId,
          },
        });
      } catch (error) {
        traffic.record({ kind: "system", operation: `${agent.label} worktree: ${message(error)}`, vmId, status: "error" });
        send({ error: message(error) });
      }
      // The launch is over. One that failed said so, and nobody expects its VM later.
      leaving.abort();
      controller.close();
    },
  });
  return new Response(stream, { headers: { "content-type": "application/x-ndjson", "cache-control": "no-store" } });
}

/**
 * Removes a worktree `launch` made, once the terminal app closes, unless it holds work or an agent may be using it. It
 * answers at once and removes in the background, so the terminal does not wait on the VM. On Cloudflare the Durable
 * Object keeps running after it answers, as it does for VM Bridge's other background work.
 */
async function finish({ store, hub, traffic }: Deps, kind: LaunchKind, agent: LaunchAgent, request: Request) {
  const body = (await request.json().catch(() => null)) as { projectId?: unknown; vmId?: unknown; name?: unknown } | null;
  const { projectId, vmId, name } = body ?? {};
  if (typeof projectId !== "string" || typeof vmId !== "string" || typeof name !== "string" || !store.project(projectId)) {
    return Response.json({ error: "No such worktree." }, { status: 404 });
  }
  void hub.fleet.removeWorktree(vmId, projectId, name, kind).then(
    ({ removed, branch, prompt }) => {
      if (removed) store.removeOpenCodeWorktree(projectId, name);
      else {
        store.touchOpenCodeWorktree(projectId, name, prompt ? { text: promptText({ text: prompt }) } : undefined);
        if (branch) store.setOpenCodeWorktreeBranch(projectId, name, branch);
      }
      traffic.record({ kind: "system", operation: `${agent.label} worktree ${name} ${removed ? "removed" : "kept"}`, vmId, status: "ok" });
    },
    (error: unknown) => traffic.record({ kind: "system", operation: `Removing ${agent.label} worktree ${name}: ${message(error)}`, vmId, status: "error" }),
  );
  return new Response(null, { status: 202 });
}

/** The agent an unnoted worktree was made for, from the branch it started on. Undefined once an agent switched it away. */
const madeFor = (name: string, branch: string) => launchKinds.find((agent) => branch === `${agent}/${name}`);

/**
 * Brings what VM Bridge noted of a project's worktrees in line with its awake VMs: every worktree on one is listed, even
 * one VM Bridge never noted or forgot, and one whose folder is gone is not. Sleeping VMs are not woken for it.
 */
export async function syncWorktrees(store: Store, hub: Pick<Hub, "fleet">, projectId: string) {
  const started = Date.now();
  const project = store.project(projectId);
  if (!project) return;
  await Promise.all(
    project.vms.map(async ({ vmId }) => {
      const found = await hub.fleet.worktreesOn(vmId, projectId).catch(() => null);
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
    }),
  );
}

/**
 * How long the list waits for the awake VMs to say which worktrees they have. A VM just resumed after a long sleep can
 * take seconds while its disk is still being restored, so past this the list answers from what VM Bridge noted, and
 * the check still finishes for the next one.
 */
export const syncWaitMs = 500;

/**
 * The worktrees of the repository at `?remote=` made for an agent that are on its VMs: from what VM Bridge noted,
 * checked against the VMs that are awake, waking none. Each comes with its branch's pull request when the repository is on GitHub.
 * With `&noted=1` it is only what VM Bridge noted, which answers at once.
 */
async function list({ store, hub, clones, githubToken }: Deps, kind: LaunchKind, request: Request) {
  const query = new URL(request.url).searchParams;
  const remote = query.get("remote") ?? "";
  const notedOnly = query.has("noted");
  const rows = (projectId: string) => store.openCodeWorktrees(projectId).filter((row) => row.agent === kind);
  let project: ReturnType<Clones["find"]> = null;
  try {
    project = clones.find(remote);
  } catch {
    // Not a remote VM Bridge can clone, so it has no project.
  }
  const github = project && !notedOnly ? githubName(project.url) : undefined;
  const token = githubToken();
  // Each branch is looked up once. The noted branches start while the VMs are asked, and a branch the check turns up
  // is looked up after.
  const lookups = new Map<string, Promise<PullRequest | null>>();
  const pullRequest = (branch: string) => {
    if (!github || branch === "HEAD") return null;
    let lookup = lookups.get(branch);
    if (!lookup) {
      lookup = fetchPullRequest(github, branch, token);
      lookups.set(branch, lookup);
    }
    return lookup;
  };
  if (project && !notedOnly) {
    for (const row of rows(project.id)) void pullRequest(row.branch);
    const synced = syncWorktrees(store, hub, project.id).catch(() => {});
    await Promise.race([synced, new Promise((resolve) => setTimeout(resolve, syncWaitMs))]);
  }
  const answer: OpenCodeWorktrees = {
    project: project?.title ?? null,
    worktrees: await Promise.all((project ? rows(project.id) : []).map(async (row) => {
      const vm = store.vm(row.vmId);
      return {
        name: row.name,
        branch: row.branch,
        base: row.base,
        vm: vm?.name ?? row.vmId,
        asleep: vm?.state !== "ready" && vm?.state !== "busy",
        pullRequest: await pullRequest(row.branch),
        lastPrompt: row.lastPrompt,
        createdAt: new Date(row.createdAt).toISOString(),
        lastUsedAt: new Date(row.lastUsedAt).toISOString(),
      };
    })),
  };
  return Response.json(answer);
}
