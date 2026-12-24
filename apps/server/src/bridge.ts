// VM Bridge's parts, wired together the same way on every runtime. Bun's entry is index.ts, a Worker's is workers/.
import { AgentAuth } from "./agent-auth/profiles.ts";
import { Budget } from "./budget.ts";
import { Clients } from "./auth/clients.ts";
import { DashboardAuth } from "./auth/dashboard.ts";
import type { Passwords } from "./auth/password.ts";
import { type Encryption, openEncryption, type KeySource } from "./encryption.ts";
import { Fleet } from "./fleet.ts";
import { PullRequests, fetchPullRequestStatus, fetchRepoFile } from "./github.ts";
import { Clones } from "./gateway/clones.ts";
import { CodexGateway } from "./gateway/codex.ts";
import { Commands } from "./gateway/exec.ts";
import { FileTrees } from "./gateway/files.ts";
import { T3Gateway } from "./gateway/http.ts";
import { openCodeLauncher } from "./gateway/opencode-launch.ts";
import { OpenCodeGateway } from "./gateway/opencode.ts";
import { VmPorts } from "./gateway/vm-ports.ts";
import { BoatSignIn } from "./providers/boat-sign-in.ts";
import { Hub } from "./gateway/hub.ts";
import { LinkedTasks } from "./gateway/linked-tasks.ts";
import { RemoteBranches } from "./gateway/repos.ts";
import type { PeerRoutes } from "./gateway/peer-links.ts";
import { Rpc } from "./gateway/rpc.ts";
import { Moves } from "./moves.ts";
import { Notifications } from "./notifications.ts";
import { terminalAgents } from "./gateway/terminal-launch.ts";
import { Terminals } from "./gateway/terminals.ts";
import { isFree } from "./pricing.ts";
import type { OpenSocket } from "./runtime.ts";
import { Secrets, Settings } from "./settings.ts";
import { Skills, type Machine } from "./skills.ts";
import type { Sql } from "./sql.ts";
import { Store } from "./store.ts";
import { Traffic } from "./traffic.ts";
import { Usage } from "./usage.ts";
import { VmFacts } from "./vm/facts.ts";
import { initFileName, initMaxBytes } from "./vm/init-script.ts";
import { OpenCodeSessions } from "./vm/opencode-sessions.ts";
import { Stats } from "./vm/stats.ts";

export interface BridgeRuntime {
  db: Sql;
  key: (create: boolean) => KeySource;
  passwords: Passwords;
  openSocket: OpenSocket;
  /** Every address a host name resolves to, to keep branch lookups off private hosts. Undefined where fetch cannot reach them anyway. */
  resolve?: (hostname: string) => Promise<string[]>;
  /** Skills and instructions files on the machine VM Bridge runs on. Absent where there is none, such as on Workers. */
  machine?: Machine;
  peers?: (hub: Hub) => PeerRoutes;
  openCodeDomain?: string;
  /** Runs once encryption is open, before the fleet reads any saved value: moves older data in, seals or drops plain values. */
  prepare(parts: { encryption: Encryption; migrated: boolean; markMigrated: () => void; secrets: Secrets; store: Store; skills: Skills }): void;
}

export function openBridge(runtime: BridgeRuntime) {
  const { db } = runtime;
  const settings = new Settings(db);
  const { encryption, key, migrated, markMigrated } = openEncryption(db, runtime.key);
  const secrets = new Secrets(db, encryption);
  const store = new Store(db, encryption);
  const traffic = new Traffic(db);
  const skills = new Skills(db, encryption, runtime.machine);
  // Before AgentAuth, which reads the sign-ins it may import.
  runtime.prepare({ encryption, migrated, markMigrated, secrets, store, skills });
  const agents = new AgentAuth(db, settings, encryption);

  const fleet = new Fleet(store, settings, secrets, traffic, agents, skills, runtime.openSocket);
  const boat = new BoatSignIn(secrets);
  fleet.signIns = { boat };
  fleet.readInitFile = async (repo, hadOne) => fetchRepoFile(repo, initFileName, initMaxBytes, await fleet.githubToken(repo), hadOne);
  skills.on("changed", () => {
    fleet.emit("changed");
    void fleet.shareSkills();
  });
  const stats = new Stats(fleet, store);
  const openCodeSessions = new OpenCodeSessions(fleet);
  const githubToken = (repository: string) => fleet.githubToken(repository);
  const pullRequests = new PullRequests(githubToken, () => fleet.emit("changed"));
  const usage = new Usage(store, () => fleet.connected(), (vmId) => fleet.waitingForMachine(vmId));
  for (const event of ["changed", "awake", "offline"] as const) fleet.on(event, () => usage.sync());
  const branches = new RemoteBranches(githubToken, runtime.resolve);
  const files = new FileTrees(db, githubToken, branches);
  fleet.paths = (project) => files.paths(project);
  const budget = new Budget(settings, usage);
  fleet.refusal = (provider) => (isFree(provider) ? null : budget.refusal());
  const facts = new VmFacts(store, budget, fleet);
  const hub = new Hub(store, settings, fleet, traffic, stats, budget, files);
  agents.onChange = () => {
    fleet.emit("changed");
    void hub.credentialsChanged().catch(() => {});
  };
  const notifications = new Notifications(secrets, settings, store, traffic);
  hub.on("thread", (vmId, thread, before) => notifications.threadChanged(vmId, thread, before));
  hub.on("close", () => notifications.close());
  const clones = new Clones(hub);
  const clients = new Clients(db);
  // What a VM's agents pushed before it slept is what the "@" menu lists while it sleeps, when the VM gave no list.
  fleet.on("offline", (vmId) => {
    if (store.vm(vmId)?.state === "sleeping") void files.refresh(store.projects().filter((project) => project.vms.some((entry) => entry.vmId === vmId)));
  });
  const peers = runtime.peers?.(hub);
  const linkedTasks = new LinkedTasks(hub, peers);
  hub.awaitsLinked = (vmId, threads) => linkedTasks.holds(vmId, threads);
  const rpc = new Rpc(hub, clones, branches, traffic, () => secrets.has("github.token") || secrets.has("github.owners") || fleet.githubApps.active, files, new Terminals(hub), peers);
  const codex = new CodexGateway(store, fleet, traffic, clients);
  const launcher = openCodeLauncher({ store, hub, clones, traffic, githubToken, agents: { ...terminalAgents(hub), codex } });
  const gateway = new T3Gateway(hub, rpc, clients, launcher, codex);
  const commands = new Commands(hub, clones);
  gateway.commands = commands;
  const moves = new Moves(store, fleet, hub, traffic, commands);
  const opencode = new OpenCodeGateway(
    store,
    fleet,
    traffic,
    async (repository, branch) => fetchPullRequestStatus(repository, branch, await githubToken(repository)),
    runtime.openCodeDomain,
  );
  const ports = new VmPorts(store, fleet, rpc.localServers, runtime.openCodeDomain);
  fleet.on("distrusted", (vmId) => {
    ports.end(vmId);
    // Its move ends, which deletes the copy it was filling.
    if (fleet.moving(vmId)) void moves.dismiss(vmId).catch(() => {});
  });
  const auth = new DashboardAuth(db, secrets, runtime.passwords);
  return { settings, encryption, key, secrets, store, traffic, agents, skills, fleet, boat, stats, openCodeSessions, pullRequests, usage, budget, facts, hub, linkedTasks, moves, notifications, gateway, commands, opencode, ports, clients, auth };
}

export type Bridge = ReturnType<typeof openBridge>;
