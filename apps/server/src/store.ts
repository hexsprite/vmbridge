import { EventEmitter } from "node:events";
import type { Sql, SqlValue } from "./sql.ts";
import type { AgentKind, LaunchKind, MoveStep, PastProviderId, ProviderId, SeparateRepo, SpotCapacity, StartStep, Usage, VmPeak, VmSize, VmStart, VmState } from "@vmbridge/contracts";
import { Encryption, EncryptionKeyError } from "./encryption.ts";
import type { ScheduledTasks } from "./gateway/types.ts";
import type { MemorySeen } from "./picker.ts";
import type { Plaintext } from "./settings.ts";

const dayMs = 86_400_000;
/** How many days of each VM's highest readings are kept. */
const peakDays = 7;

/** What a VM made for one repository is kept to. Set as it is made and never changed, whatever the repository's rule says later. */
export interface OwnVm {
  /** The only repository it may hold: `owner/name`, in lower case. */
  repo: string;
  /** The sign-ins the rule allowed then, for a repository kept separate. */
  separate?: SeparateRepo;
  /** Made for one thread, so no other work is placed there, and it may go once that thread is done (see `Hub.deleteFinished`). */
  thread?: true;
  /** The only hosts its provider lets it reach, and those of them the rule had `added` to the usual ones. */
  internet?: { hosts: string[]; added: string[] };
}

export interface VmRow {
  id: string;
  provider: ProviderId;
  sandboxId: string | null;
  name: string;
  /** The user gave it this name. */
  named: boolean;
  size: VmSize;
  state: VmState;
  error: string | null;
  t3Token: string | null;
  /** The password of the VM's OpenCode server, given the first time OpenCode starts there (see vm/opencode.ts). */
  opencodePassword: string | null;
  t3Version: string | null;
  /** Fingerprint of the sign-ins the VM's running T3 server started with (see `credentialsFingerprint`). */
  t3Credentials: string | null;
  /** Fingerprint of the skills the VM last got (see `skillsFingerprint`). */
  skills: string | null;
  checkpoint: string | null;
  createdAt: number;
  lastActivityAt: number | null;
  lastConnectedAt: number | null;
  lastSleptAt: number | null;
  /** The user asked for it to sleep as soon as nothing runs on it. */
  sleepWhenDone: boolean;
  /** The VM's own machine and prices, from providers that price each VM (see Driver.machine). */
  machine: string | null;
  runningHourly: number | null;
  asleepHourly: number | null;
  /** For VMs on spot machines, the provider's spot capacity for the machine (see `MachineInfo.spotCapacity`). */
  spotCapacity: SpotCapacity | null;
  /** Left behind by a move to another provider (see moves.ts): the VM that has its work now. */
  movedTo: string | null;
  /** When the user said they do not trust it. Nothing is sent to it and nothing wakes it (see `Fleet.distrust`). */
  distrustedAt: number | null;
  /** Null for a VM any repository may join. */
  own: OwnVm | null;
  /** Why VM Bridge picked its provider and size. Null: the user or their settings did. */
  reason: string | null;
}

/** A move of a VM to another provider (see moves.ts), kept so a restart of VM Bridge can put things right. */
export interface MoveRow {
  vmId: string;
  /** The VM being filled. Null before it exists, and once its machine became the moving VM's. */
  newVmId: string | null;
  provider: ProviderId;
  size: VmSize;
  step: MoveStep;
  note: string | null;
  startedAt: number;
}

/** Something a VM was given that works outside it too. Only a keyed fingerprint of the value is kept. */
export interface GivenCredential {
  kind: "github" | "github-owner" | "env" | AgentKind;
  /** The GitHub login, the owner a GitHub token is for or the variable's name. Empty for an agent's sign-in, which its fingerprint finds. */
  name: string;
  method: string | null;
  fingerprint: string;
}

/** A VM as its row holds it: the spot capacity and what it is kept to as JSON, and a yes or no as 1 or 0. */
type StoredVm = Omit<VmRow, "spotCapacity" | "sleepWhenDone" | "named" | "own"> & { spotCapacity: string | null; sleepWhenDone: number; named: number; own: string | null };

/** One VM holding a project. */
export interface ProjectVm {
  vmId: string;
  /** Absolute checkout path on the VM, once cloned. */
  checkoutPath: string | null;
  /** The user does not trust the VM, so nothing new goes there. */
  distrusted?: boolean;
}

export interface ProjectRow {
  id: string;
  url: string;
  branch: string | null;
  title: string;
  createdAt: number;
  /** VMs holding this project, primary (the first added) first. */
  vms: ProjectVm[];
}

/** A worktree `vmbridge opencode` made on one of a project's VMs. Times are ms since the epoch. */
export interface OpenCodeWorktreeRow {
  projectId: string;
  vmId: string;
  /** The agent it was made for, as in `vb opencode`. */
  agent: LaunchKind;
  name: string;
  branch: string;
  base: string | null;
  /** The OpenCode session last prompted in it, to open again. */
  sessionId: string | null;
  /** The start of that prompt, to tell worktrees apart. */
  lastPrompt: string | null;
  /** 1 when its VM last said that nobody prompted an agent in it and it holds no work. */
  unused: 0 | 1;
  createdAt: number;
  lastUsedAt: number;
}

const monthMs = 30 * dayMs;
/** How long a project must have been seen before a low memory peak counts. */
const settledMs = 14 * dayMs;
const dayOf = (at: number) => new Date(at).toISOString().slice(0, 10);

/** The VM a project's root path and new automations go to. */
export const primaryVm = (project: ProjectRow): ProjectVm | undefined => project.vms.find((vm) => !vm.distrusted);

const vmColumns = `id, provider, sandbox_id AS sandboxId, name, named, size, state, error, t3_token AS t3Token, opencode_password AS opencodePassword,
  t3_version AS t3Version, t3_credentials AS t3Credentials, skills, checkpoint, created_at AS createdAt, last_activity_at AS lastActivityAt,
  last_connected_at AS lastConnectedAt, last_slept_at AS lastSleptAt, sleep_when_done AS sleepWhenDone, machine, running_hourly AS runningHourly, asleep_hourly AS asleepHourly,
  spot_capacity AS spotCapacity, own, reason, (SELECT moved_to FROM old_vms WHERE vm_id = vms.id) AS movedTo,
  (SELECT at FROM distrusted_vms WHERE vm_id = vms.id AND trusted_at IS NULL) AS distrustedAt`;

const moveColumns = "vm_id AS vmId, new_vm_id AS newVmId, provider, size, step, note, started_at AS startedAt";
const moveFields = { newVmId: "new_vm_id", step: "step", note: "note" } as const;

/** What belongs to the machine a VM runs on, rather than to the work on it. */
const machineColumns =
  "provider, sandbox_id, size, state, error, checkpoint, t3_version, t3_credentials, last_connected_at, last_slept_at, machine, running_hourly, asleep_hourly, spot_capacity, reason";
/** Tables whose rows about a VM are about its machine, such as what it cost. */
const machineHistory = ["vm_usage", "snapshot_usage", "vm_events", "vm_peaks", "errors"];

const projectColumns = `id, url, branch, title, created_at AS createdAt`;

const vmFields = {
  name: "name",
  named: "named",
  sandboxId: "sandbox_id",
  state: "state",
  error: "error",
  t3Token: "t3_token",
  opencodePassword: "opencode_password",
  t3Version: "t3_version",
  t3Credentials: "t3_credentials",
  skills: "skills",
  checkpoint: "checkpoint",
  lastActivityAt: "last_activity_at",
  lastConnectedAt: "last_connected_at",
  lastSleptAt: "last_slept_at",
  sleepWhenDone: "sleep_when_done",
  machine: "machine",
  runningHourly: "running_hourly",
  asleepHourly: "asleep_hourly",
  spotCapacity: "spot_capacity",
  size: "size",
  reason: "reason",
} as const satisfies Partial<Record<keyof VmRow, string>>;

type VmUpdate = Partial<Pick<VmRow, keyof typeof vmFields>>;

const projectFields = { branch: "branch", title: "title" } as const;

type ProjectUpdate = Partial<Pick<ProjectRow, keyof typeof projectFields>>;

/** The snapshot new VMs of one provider and size start from: any VM's, or one repository's with its tools installed. */
export interface BaseSnapshot {
  snapshot: string | null;
  /** `baseStamp` of what the snapshot holds. */
  stamp: string | null;
  createdAt: number | null;
  /** The sandbox building the next snapshot, kept until it is deleted so a build cut short by a restart is cleaned up. */
  builder: string | null;
}

const baseFields = { snapshot: "snapshot", stamp: "stamp", createdAt: "created_at", builder: "builder" } as const;

/** `start` is a new VM's first start, `wake` a start from sleep. */
export type VmEventKind = VmStart["kind"] | `${VmStart["kind"]}_failed` | "sleep" | "sleep_failed" | "delete" | "reclaim" | "no_capacity";

/** The VM an event is about. */
type VmOfEvent = Pick<VmRow, "id" | "provider" | "size"> & Partial<Pick<VmRow, "machine">>;

/** How a start, wake or sleep went. `failed` is any of them, or a create, that did not work. */
export interface VmResult {
  at: number;
  provider: ProviderId;
  machine: string | null;
  kind: "start" | "wake" | "sleep" | "failed";
  durationMs: number | null;
}

export interface VmEvent {
  at: number;
  vmId: string;
  provider: PastProviderId;
  size: VmSize;
  kind: VmEventKind;
  durationMs: number | null;
}

/** One agent turn (a T3 run) VM Bridge saw. */
export interface Turn {
  threadId: string;
  runId: string;
  at: number;
  vmId: string;
  provider: ProviderId;
  /** The project's URL. */
  repo: string | null;
  /** T3's agent instance, such as `codex`. */
  agent: string | null;
  model: string | null;
}

/** JSON caches of what each VM's T3 server last reported, kept so sleeping VMs still render. */
type SnapshotKind = "shell" | "config" | "scheduled_tasks" | "opencode_due" | "unfinished_checkpoint";

/** Under Durable Object SQL's 2 MB value limit: a UTF-16 unit takes at most 3 bytes of UTF-8, and sealing adds a third. */
const projectionPartChars = 480_000;

/** What a part of a saved thread is sealed for, so a part copied to another place or thread does not open. */
const projectionContext = (threadId: string, seq: number) => `projection:${threadId}:${seq}`;

/** `text` in parts of at most `size` units, never cut between the halves of a surrogate pair, which would not survive storing. */
function textParts(text: string, size: number): string[] {
  const parts: string[] = [];
  let start = 0;
  while (start < text.length) {
    let end = Math.min(start + size, text.length);
    const last = text.charCodeAt(end - 1);
    if (end < text.length && last >= 0xd800 && last <= 0xdbff) end--;
    parts.push(text.slice(start, end));
    start = end;
  }
  return parts;
}

function assignments<T extends object>(fields: Record<string, string>, update: T) {
  const entries = Object.entries(update).filter(([key]) => key in fields);
  return {
    sql: entries.map(([key]) => `${fields[key]} = ?`).join(", "),
    values: entries.map(([, value]) => value as string | number | null),
  };
}

/** Typed access to fleet, project, and routing tables. */
export class Store extends EventEmitter<{ openCodeRevoked: [projectId: string] }> {
  /** Projects are read on every routed frame for path rewriting, so they are kept in memory. */
  private projectCache: { rows: ProjectRow[]; byId: Map<string, ProjectRow> } | null = null;
  private readonly openCodeGrants = new Map<string, symbol>();
  private openCodeOwners: { byPassword: Map<string, string>; byProject: Map<string, string> } | null = null;

  constructor(
    readonly db: Sql,
    readonly encryption: Encryption,
  ) {
    super();
  }

  vms(): VmRow[] {
    return this.db.all<StoredVm>(`SELECT ${vmColumns} FROM vms ORDER BY created_at`)
      .map((vm) => this.openVm(vm));
  }

  /** Toasts and stream heartbeats need no VM credentials. */
  vmLabel(id: string) {
    return this.db.one<Pick<VmRow, "name" | "provider">>("SELECT name, provider FROM vms WHERE id = ?", id);
  }

  /** A retained server can answer its wake probe without loading the T3 token or parsing machine metadata. */
  openCodeVm(id: string) {
    const vm = this.db.one<Pick<VmRow, "provider" | "opencodePassword">>("SELECT provider, opencode_password AS opencodePassword FROM vms WHERE id = ?", id);
    if (vm?.opencodePassword) vm.opencodePassword = this.encryption.open(vm.opencodePassword, `vm:${id}:opencodePassword`);
    return vm;
  }

  vm(id: string): VmRow | null {
    const vm = this.db.one<StoredVm>(`SELECT ${vmColumns} FROM vms WHERE id = ?`, id);
    return vm ? this.openVm(vm) : null;
  }

  /** What a VM is kept to, without opening its secrets as `vm` does. Null too for one that is gone. */
  vmOwn(id: string): OwnVm | null {
    const own = this.db.one<{ own: string | null }>("SELECT own FROM vms WHERE id = ?", id)?.own;
    return own ? (JSON.parse(own) as OwnVm) : null;
  }

  /** A VM's state alone, without opening its secrets as `vm` does: cheap enough to check on every read. */
  vmState(id: string): VmState | null {
    return this.db.one<{ state: VmState }>("SELECT state FROM vms WHERE id = ?", id)?.state ?? null;
  }

  /** The token for a VM's T3 server and its OpenCode password are stored encrypted. */
  private openVm(vm: StoredVm): VmRow {
    return {
      ...vm,
      sleepWhenDone: vm.sleepWhenDone === 1,
      named: vm.named === 1,
      spotCapacity: vm.spotCapacity ? (JSON.parse(vm.spotCapacity) as SpotCapacity) : null,
      own: vm.own ? (JSON.parse(vm.own) as OwnVm) : null,
      t3Token: vm.t3Token && this.encryption.open(vm.t3Token, `vm:${vm.id}:t3Token`),
      opencodePassword: vm.opencodePassword && this.encryption.open(vm.opencodePassword, `vm:${vm.id}:opencodePassword`),
    };
  }

  /** Encrypts, or drops, T3 tokens and OpenCode passwords stored unencrypted (see `Plaintext`). Returns what it changed. */
  plaintext(action: Plaintext): string[] {
    const rows = this.db.all<{ id: string; t3Token: string | null; opencodePassword: string | null }>(
      "SELECT id, t3_token AS t3Token, opencode_password AS opencodePassword FROM vms",
    );
    const plain = (value: string | null): value is string => value !== null && value !== "" && !Encryption.isSealed(value);
    const tokens = rows.filter((row) => plain(row.t3Token));
    const passwords = rows.filter((row) => plain(row.opencodePassword));
    const projects = this.db.all<{ id: string; password: string | null }>("SELECT id, opencode_password AS password FROM projects")
      .filter((row) => plain(row.password));
    this.db.transaction(() => {
      // Without a token, the VM's T3 server gets a new one when it next connects. Without a password, OpenCode gets a
      // new one when it next starts, and a project's clients need the new one from the dashboard.
      for (const row of tokens) this.updateVm(row.id, { t3Token: action === "seal" ? row.t3Token : null });
      for (const row of passwords) this.updateVm(row.id, { opencodePassword: action === "seal" ? row.opencodePassword : null });
      for (const row of projects) this.setOpenCodePassword(row.id, action === "seal" ? row.password : null);
    });
    return [
      ...tokens.map((row) => `T3 token of VM ${row.id}`),
      ...passwords.map((row) => `OpenCode password of VM ${row.id}`),
      ...projects.map((row) => `OpenCode password of project ${row.id}`),
    ];
  }

  insertVm(vm: Pick<VmRow, "id" | "provider" | "name" | "size" | "state" | "createdAt"> & Partial<Pick<VmRow, "own" | "machine" | "reason">>) {
    this.db.run(
      "INSERT INTO vms (id, provider, name, size, state, created_at, own, machine, reason) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      vm.id, vm.provider, vm.name, vm.size, vm.state, vm.createdAt, vm.own ? JSON.stringify(vm.own) : null, vm.machine ?? null, vm.reason ?? null,
    );
  }

  updateVm(id: string, update: VmUpdate) {
    const sealed = {
      ...update,
      ...(update.spotCapacity !== undefined && { spotCapacity: update.spotCapacity && JSON.stringify(update.spotCapacity) }),
      ...(update.sleepWhenDone !== undefined && { sleepWhenDone: Number(update.sleepWhenDone) }),
      ...(update.named !== undefined && { named: Number(update.named) }),
    };
    if (update.t3Token) sealed.t3Token = this.encryption.seal(update.t3Token, `vm:${id}:t3Token`);
    if (update.opencodePassword) sealed.opencodePassword = this.encryption.seal(update.opencodePassword, `vm:${id}:opencodePassword`);
    const { sql, values } = assignments(vmFields, sealed);
    if (sql) this.db.run(`UPDATE vms SET ${sql} WHERE id = ?`, ...values, id);
  }

  /** Notes work on a VM, which a working agent does many times a second. */
  touchVm(id: string, at: number) {
    this.db.unsynced(() => this.updateVm(id, { lastActivityAt: at }));
  }

  /** Marks a VM as not trusted since `at`, or as trusted again with null. */
  setDistrusted(id: string, at: number | null) {
    if (at === null) this.db.run("UPDATE distrusted_vms SET trusted_at = ? WHERE vm_id = ?", Date.now(), id);
    else this.db.run("INSERT INTO distrusted_vms (vm_id, at) VALUES (?, ?) ON CONFLICT (vm_id) DO UPDATE SET at = excluded.at, trusted_at = NULL", id, at);
    this.projectCache = null;
  }

  /** When a VM was last marked as not trusted, trusted again since or not. Nothing opened to it before that may still work. */
  lastDistrusted(id: string): number {
    return this.db.one<{ at: number }>("SELECT at FROM distrusted_vms WHERE vm_id = ?", id)?.at ?? 0;
  }

  /** Notes what a VM is given, beside what it was given before. */
  recordGiven(vmId: string, given: GivenCredential[]) {
    this.db.transaction(() => {
      for (const { kind, name, method, fingerprint } of given) {
        this.db.run("INSERT OR IGNORE INTO vm_credentials (vm_id, kind, name, method, fingerprint) VALUES (?, ?, ?, ?, ?)", vmId, kind, name, method, fingerprint);
      }
    });
  }

  /** Everything a VM was ever given, oldest first. */
  given(vmId: string): GivenCredential[] {
    return this.db.all<GivenCredential>("SELECT kind, name, method, fingerprint FROM vm_credentials WHERE vm_id = ? ORDER BY rowid", vmId);
  }

  /** `repo` is `owner/name` in lower case, or empty for the snapshot of any VM, here and below. */
  base(provider: ProviderId, size: VmSize, repo = ""): BaseSnapshot | null {
    return this.db.one<BaseSnapshot>(
      "SELECT snapshot, stamp, created_at AS createdAt, builder FROM base_snapshots WHERE provider = ? AND size = ? AND repo = ?",
      provider, size, repo,
    ) ?? null;
  }

  bases(provider: ProviderId): (BaseSnapshot & { size: VmSize; repo: string })[] {
    return this.db.all<BaseSnapshot & { size: VmSize; repo: string }>(
      "SELECT size, repo, snapshot, stamp, created_at AS createdAt, builder FROM base_snapshots WHERE provider = ?",
      provider,
    );
  }

  /** Which providers and sizes have a repository's own snapshot on record. */
  repoBases(): { provider: ProviderId; size: VmSize; repo: string }[] {
    return this.db.all<{ provider: ProviderId; size: VmSize; repo: string }>("SELECT provider, size, repo FROM base_snapshots WHERE repo != ''");
  }

  /** Build VMs on record, of one provider or all. */
  builders(provider?: ProviderId): { provider: ProviderId; size: VmSize; repo: string; builder: string }[] {
    return this.db.all<{ provider: ProviderId; size: VmSize; repo: string; builder: string }>(
      "SELECT provider, size, repo, builder FROM base_snapshots WHERE builder IS NOT NULL AND (?1 IS NULL OR provider = ?1)",
      provider ?? null,
    );
  }

  saveBase(provider: ProviderId, size: VmSize, update: Partial<BaseSnapshot>, repo = "") {
    const { sql, values } = assignments(baseFields, update);
    this.db.run("INSERT INTO base_snapshots (provider, size, repo) VALUES (?, ?, ?) ON CONFLICT DO NOTHING", provider, size, repo);
    if (sql) this.db.run(`UPDATE base_snapshots SET ${sql} WHERE provider = ? AND size = ? AND repo = ?`, ...values, provider, size, repo);
  }

  deleteBase(provider: ProviderId, size: VmSize, repo = "") {
    this.db.run("DELETE FROM base_snapshots WHERE provider = ? AND size = ? AND repo = ?", provider, size, repo);
  }

  /** A repository's vb-init.sh as last read, with a null script when it had none. Null when it was never read. */
  initFile(repo: string): { script: string | null; checkedAt: number } | null {
    return this.db.one<{ script: string | null; checkedAt: number }>("SELECT script, checked_at AS checkedAt FROM repo_init_files WHERE repo = ?", repo) ?? null;
  }

  saveInitFile(repo: string, script: string | null, checkedAt: number) {
    this.db.run(
      "INSERT INTO repo_init_files (repo, script, checked_at) VALUES (?, ?, ?) ON CONFLICT (repo) DO UPDATE SET script = excluded.script, checked_at = excluded.checked_at",
      repo, script, checkedAt,
    );
  }

  retiredSnapshots(provider: ProviderId): string[] {
    return this.db.all<{ snapshot: string }>("SELECT snapshot FROM retired_snapshots WHERE provider = ?", provider)
      .map((row) => row.snapshot);
  }

  retireSnapshot(provider: ProviderId, snapshot: string) {
    this.db.run("INSERT INTO retired_snapshots (provider, snapshot) VALUES (?, ?) ON CONFLICT DO NOTHING", provider, snapshot);
  }

  forgetRetired(provider: ProviderId, snapshot: string) {
    this.db.run("DELETE FROM retired_snapshots WHERE provider = ? AND snapshot = ?", provider, snapshot);
  }

  /** Forgets a VM. Its projects stay, on their other VMs or a fresh one next time they are used. */
  deleteVm(id: string) {
    // Its project_vms rows go with it (ON DELETE CASCADE).
    const projects = this.vmProjects(id);
    this.db.run("DELETE FROM vms WHERE id = ?", id);
    this.projectCache = null;
    for (const { projectId } of projects) this.revokeOpenCode(projectId);
  }

  move(vmId: string): MoveRow | null {
    return this.db.one<MoveRow>(`SELECT ${moveColumns} FROM vm_moves WHERE vm_id = ?`, vmId) ?? null;
  }

  moves(): MoveRow[] {
    return this.db.all<MoveRow>(`SELECT ${moveColumns} FROM vm_moves`);
  }

  /** The move a VM is part of, as the one moving or as the one being filled. */
  moveWith(vmId: string): MoveRow | null {
    return this.db.one<MoveRow>(`SELECT ${moveColumns} FROM vm_moves WHERE vm_id = ?1 OR new_vm_id = ?1`, vmId) ?? null;
  }

  /** Starts a VM's move over, forgetting how its last one ended. */
  insertMove(move: Pick<MoveRow, "vmId" | "provider" | "size" | "step">) {
    this.db.run(
      "INSERT OR REPLACE INTO vm_moves (vm_id, provider, size, step, started_at) VALUES (?, ?, ?, ?, ?)",
      move.vmId, move.provider, move.size, move.step, Date.now(),
    );
  }

  updateMove(vmId: string, update: Partial<Pick<MoveRow, keyof typeof moveFields>>) {
    const { sql, values } = assignments(moveFields, update);
    this.db.run(`UPDATE vm_moves SET ${sql} WHERE vm_id = ?`, ...values, vmId);
  }

  /** The VMs a move left with a VM's files: those it moved away from, and one it was filling. */
  copies(vmId: string): VmRow[] {
    const move = this.move(vmId);
    return this.vms().filter((vm) => vm.movedTo === vmId || vm.id === move?.newVmId);
  }

  /** Marks a VM as left behind: its work is on `movedTo`. Once that VM is deleted, this is the only copy, and usable again. */
  leaveVm(id: string, movedTo: string) {
    this.db.run("INSERT OR REPLACE INTO old_vms (vm_id, moved_to) VALUES (?, ?)", id, movedTo);
  }

  deleteMove(vmId: string) {
    this.db.run("DELETE FROM vm_moves WHERE vm_id = ?", vmId);
  }

  /**
   * Exchanges the machines two VMs run on, with what those cost so far. Everything about the work stays: name, projects,
   * threads, held messages, T3's token and OpenCode's password. `record` runs in the same transaction.
   */
  swapMachines(a: string, b: string, record: () => void) {
    this.db.transaction(() => {
      const machine = (id: string) => Object.values(this.db.one<Record<string, SqlValue>>(`SELECT ${machineColumns} FROM vms WHERE id = ?`, id)!);
      const [ofA, ofB] = [machine(a), machine(b)];
      const assigned = machineColumns.split(", ").map((column) => `${column} = ?`).join(", ");
      this.db.run(`UPDATE vms SET ${assigned} WHERE id = ?`, ...ofB, a);
      this.db.run(`UPDATE vms SET ${assigned} WHERE id = ?`, ...ofA, b);
      // The files were copied, so either may hold what the other was given.
      for (const [from, to] of [[a, b], [b, a]] as const) {
        this.db.run("INSERT OR IGNORE INTO vm_credentials (vm_id, kind, name, method, fingerprint) SELECT ?, kind, name, method, fingerprint FROM vm_credentials WHERE vm_id = ?", to, from);
      }
      for (const table of machineHistory) this.db.run(`UPDATE ${table} SET vm_id = CASE vm_id WHEN ?1 THEN ?2 ELSE ?1 END WHERE vm_id IN (?1, ?2)`, a, b);
      record();
    });
  }

  private projectIndex() {
    if (!this.projectCache) {
      const rows = this.db.all<Omit<ProjectRow, "vms">>(`SELECT ${projectColumns} FROM projects ORDER BY created_at`)
        .map<ProjectRow>((project) => ({ ...project, vms: [] }));
      const byId = new Map(rows.map((project) => [project.id, project]));
      const links = this.db.all<Omit<ProjectVm, "distrusted"> & { projectId: string; distrustedAt: number | null }>(
        `SELECT project_id AS projectId, project_vms.vm_id AS vmId, checkout_path AS checkoutPath, at AS distrustedAt
        FROM project_vms LEFT JOIN distrusted_vms ON distrusted_vms.vm_id = project_vms.vm_id AND trusted_at IS NULL ORDER BY added_at, project_vms.rowid`,
      );
      for (const { projectId, vmId, checkoutPath, distrustedAt } of links) {
        byId.get(projectId)?.vms.push({ vmId, checkoutPath, ...(distrustedAt !== null && { distrusted: true }) });
      }
      this.projectCache = { rows, byId };
    }
    return this.projectCache;
  }

  projects(): readonly ProjectRow[] {
    return this.projectIndex().rows;
  }

  project(id: string): ProjectRow | null {
    return this.projectIndex().byId.get(id) ?? null;
  }

  insertProject(project: Omit<ProjectRow, "vms">) {
    this.db.run(
      "INSERT INTO projects (id, url, branch, title, created_at) VALUES (?, ?, ?, ?, ?)",
      project.id, project.url, project.branch, project.title, project.createdAt,
    );
    this.projectCache = null;
  }

  updateProject(id: string, update: ProjectUpdate) {
    const { sql, values } = assignments(projectFields, update);
    if (sql) this.db.run(`UPDATE projects SET ${sql} WHERE id = ?`, ...values, id);
    this.projectCache = null;
  }

  /** The password OpenCode clients give for this project (see gateway/opencode.ts), stored encrypted. Null until the dashboard makes one. */
  openCodePassword(projectId: string): string | null {
    const sealed = this.db.one<{ password: string | null }>("SELECT opencode_password AS password FROM projects WHERE id = ?", projectId)?.password;
    return sealed ? this.encryption.open(sealed, `project:${projectId}:opencodePassword`) : null;
  }

  /** Root requests have no project ID. Index only keyed fingerprints of configured passwords, never client input. */
  openCodeProjectByFingerprint(digest: string) {
    if (!this.openCodeOwners) {
      const byPassword = new Map<string, string>();
      const byProject = new Map<string, string>();
      const rows = this.db.all<{ id: string; sealed: string }>(
        "SELECT id, opencode_password AS sealed FROM projects WHERE opencode_password IS NOT NULL ORDER BY created_at",
      );
      for (const { id, sealed } of rows) {
        let fingerprint: string;
        try {
          fingerprint = this.encryption.fingerprint(this.encryption.open(sealed, `project:${id}:opencodePassword`));
        } catch (error) {
          // A damaged record cannot authenticate. Never let it disable other projects or overwrite it.
          if (error instanceof EncryptionKeyError) continue;
          throw error;
        }
        byProject.set(id, fingerprint);
        if (!byPassword.has(fingerprint)) byPassword.set(fingerprint, id);
      }
      this.openCodeOwners = { byPassword, byProject };
    }
    return this.openCodeOwners.byPassword.get(digest) ?? null;
  }

  /** After authentication, a wake or ticket exchange can check for rotation without decrypting the password again. */
  openCodeGrant(projectId: string) {
    let grant = this.openCodeGrants.get(projectId);
    if (!grant) {
      grant = Symbol();
      this.openCodeGrants.set(projectId, grant);
    }
    return grant;
  }

  setOpenCodePassword(projectId: string, password: string | null) {
    const sealed = password && this.encryption.seal(password, `project:${projectId}:opencodePassword`);
    if (!this.db.run("UPDATE projects SET opencode_password = ? WHERE id = ?", sealed, projectId)) return;
    this.updateOpenCodeOwner(projectId, password);
    this.revokeOpenCode(projectId);
  }

  /** Once warm, changing one password should never decrypt all the other projects' passwords. */
  private updateOpenCodeOwner(projectId: string, password: string | null) {
    if (!this.openCodeOwners) return;
    const { byPassword, byProject } = this.openCodeOwners;
    const next = password ? this.encryption.fingerprint(password) : null;
    const previous = byProject.get(projectId);
    if (next === previous) return;
    // A shared password uses the oldest project's route. Recompute that order only on collisions.
    if (byPassword.size !== byProject.size || (next && byPassword.has(next))) {
      this.openCodeOwners = null;
      this.projectCache = null;
      return;
    }
    if (previous) byPassword.delete(previous);
    if (next) {
      byPassword.set(next, projectId);
      byProject.set(projectId, next);
    } else byProject.delete(projectId);
  }

  /** Whether a device has not been removed. Its OpenCode sessions outlast its own sign-in, so that can have expired. */
  pairedDevice(clientId: string) {
    return this.db.one("SELECT 1 FROM clients WHERE id = ? AND revoked_at IS NULL", clientId) !== undefined;
  }

  /** Ends what is open to a project's OpenCode and has every client's access checked again. */
  revokeOpenCode(projectId: string) {
    this.openCodeGrants.delete(projectId);
    this.emit("openCodeRevoked", projectId);
  }

  private vmProjects(vmId: string) {
    return this.db.all<{ projectId: string }>("SELECT project_id AS projectId FROM project_vms WHERE vm_id = ?", vmId);
  }

  /** Adds a VM to a project, after its existing ones. */
  addProjectVm(projectId: string, vmId: string) {
    this.db.run("INSERT OR IGNORE INTO project_vms (project_id, vm_id, added_at) VALUES (?, ?, ?)", projectId, vmId, Date.now());
    this.projectCache = null;
  }

  /** Makes one of a project's VMs its primary. What clients have open on the one before ends, so they come back to this one. */
  setPrimaryVm(projectId: string, vmId: string) {
    this.db.run(
      "UPDATE project_vms SET added_at = (SELECT MIN(added_at) - 1 FROM project_vms WHERE project_id = ?1) WHERE project_id = ?1 AND vm_id = ?2",
      projectId, vmId,
    );
    this.projectCache = null;
    this.revokeOpenCode(projectId);
  }

  setCheckout(projectId: string, vmId: string, checkoutPath: string) {
    const previous = this.db.one<{ path: string | null }>("SELECT checkout_path AS path FROM project_vms WHERE project_id = ? AND vm_id = ?", projectId, vmId);
    this.db.run("UPDATE project_vms SET checkout_path = ? WHERE project_id = ? AND vm_id = ?", checkoutPath, projectId, vmId);
    this.projectCache = null;
    // Initial placement completes a pending request. Only a replacement invalidates an existing route.
    if (previous?.path && previous.path !== checkoutPath) this.revokeOpenCode(projectId);
  }

  /** Notes a worktree, unless it is noted already. `at` is when it was made and last used, now unless given. */
  addOpenCodeWorktree(row: Pick<OpenCodeWorktreeRow, "projectId" | "vmId" | "name" | "branch" | "base"> & { agent?: LaunchKind }, at = Date.now()) {
    this.db.run(
      "INSERT OR IGNORE INTO opencode_worktrees (project_id, vm_id, agent, name, branch, base, created_at, last_used_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      row.projectId, row.vmId, row.agent ?? "opencode", row.name, row.branch, row.base, at, at,
    );
  }

  /** A project's worktrees, of every agent, last used first. */
  openCodeWorktrees(projectId: string): OpenCodeWorktreeRow[] {
    return this.db.all<OpenCodeWorktreeRow>(
      `SELECT project_id AS projectId, vm_id AS vmId, agent, name, branch, base, session_id AS sessionId, last_prompt AS lastPrompt, unused,
        created_at AS createdAt, last_used_at AS lastUsedAt
      FROM opencode_worktrees WHERE project_id = ? ORDER BY last_used_at DESC`,
      projectId,
    );
  }

  /** Notes a use of a worktree, with the session it prompted in and the prompt when the use was one. */
  touchOpenCodeWorktree(projectId: string, name: string, prompt?: { sessionId?: string; text: string | null }) {
    if (prompt) {
      this.db.run(
        "UPDATE opencode_worktrees SET last_used_at = ?, unused = 0, session_id = COALESCE(?, session_id), last_prompt = COALESCE(?, last_prompt) WHERE project_id = ? AND name = ?",
        Date.now(), prompt.sessionId ?? null, prompt.text, projectId, name,
      );
    } else this.db.run("UPDATE opencode_worktrees SET last_used_at = ?, unused = 0 WHERE project_id = ? AND name = ?", Date.now(), projectId, name);
  }

  /** Notes what a VM said of a worktree on it: the last prompt sent there and when, or that there was none and it holds no work. */
  noteOpenCodeWorktree(projectId: string, name: string, { prompt, unused }: { prompt: { text: string | null; at: number } | null; unused: boolean }) {
    this.db.run(
      "UPDATE opencode_worktrees SET unused = ?, last_prompt = COALESCE(?, last_prompt), last_used_at = MAX(last_used_at, ?) WHERE project_id = ? AND name = ?",
      unused ? 1 : 0, prompt?.text ?? null, prompt?.at ?? 0, projectId, name,
    );
  }

  /** The branch a worktree is on, as its VM last said. An agent may switch it from the one it started on. */
  setOpenCodeWorktreeBranch(projectId: string, name: string, branch: string) {
    this.db.run("UPDATE opencode_worktrees SET branch = ? WHERE project_id = ? AND name = ?", branch, projectId, name);
  }

  removeOpenCodeWorktree(projectId: string, name: string) {
    this.db.run("DELETE FROM opencode_worktrees WHERE project_id = ? AND name = ?", projectId, name);
  }

  /** The local branches a project's checkout on a VM had when VM Bridge last read them. */
  branches(projectId: string, vmId: string): string[] {
    const row = this.db.one<{ branches: string | null }>("SELECT branches FROM project_vms WHERE project_id = ? AND vm_id = ?", projectId, vmId);
    return row?.branches ? (JSON.parse(row.branches) as string[]) : [];
  }

  setBranches(projectId: string, vmId: string, branches: readonly string[]) {
    this.db.run("UPDATE project_vms SET branches = ? WHERE project_id = ? AND vm_id = ?", JSON.stringify(branches), projectId, vmId);
  }

  /** Takes a VM away from every project it held, such as when the provider lost it. */
  removeVmFromProjects(vmId: string) {
    const projects = this.vmProjects(vmId);
    this.db.run("DELETE FROM project_vms WHERE vm_id = ?", vmId);
    this.projectCache = null;
    for (const { projectId } of projects) this.revokeOpenCode(projectId);
  }

  deleteProject(id: string) {
    this.db.run("DELETE FROM projects WHERE id = ?", id);
    this.projectCache = null;
    this.updateOpenCodeOwner(id, null);
    this.revokeOpenCode(id);
  }

  snapshot<T>(vmId: string, kind: SnapshotKind): T | null {
    const row = this.db.one<{ value: string | null }>(`SELECT ${kind} AS value FROM vm_snapshots WHERE vm_id = ?`, vmId);
    return row?.value ? (JSON.parse(row.value) as T) : null;
  }

  snapshots<T>(kind: SnapshotKind): Map<string, T> {
    const rows = this.db.all<{ vmId: string; value: string }>(`SELECT vm_id AS vmId, ${kind} AS value FROM vm_snapshots WHERE ${kind} IS NOT NULL`);
    return new Map(rows.map((row) => [row.vmId, JSON.parse(row.value) as T]));
  }

  saveSnapshot(vmId: string, kind: SnapshotKind, value: unknown) {
    const save = () =>
      this.db.run(
        `INSERT INTO vm_snapshots (vm_id, ${kind}) VALUES (?, ?) ON CONFLICT (vm_id) DO UPDATE SET ${kind} = excluded.${kind}`,
        vmId, JSON.stringify(value),
      );
    // The rest are what T3 reports again when the VM connects. OpenCode's next run is on record only here.
    if (kind === "opencode_due") save();
    else this.db.unsynced(save);
  }

  /** Each VM's automations as its T3 last listed them. Versions before webhooks worked saved them as they are. */
  schedules(): Map<string, ScheduledTasks> {
    const saved = this.snapshots<ScheduledTasks & { sealed?: string }>("scheduled_tasks");
    return new Map([...saved].map(([vmId, value]) => [
      vmId,
      value.sealed ? (JSON.parse(this.encryption.open(value.sealed, `vm:${vmId}:schedules`)) as ScheduledTasks) : value,
    ]));
  }

  /**
   * Sealed, as whoever has a webhook automation's address can start its agent. The empty list beside it keeps a version
   * from before this working after a rollback.
   */
  saveSchedules(vmId: string, schedules: ScheduledTasks) {
    this.saveSnapshot(vmId, "scheduled_tasks", { tasks: [], sealed: this.encryption.seal(JSON.stringify(schedules), `vm:${vmId}:schedules`) });
  }

  threadVm(threadId: string): string | null {
    return (
      this.db.one<{ vmId: string }>("SELECT vm_id AS vmId FROM threads WHERE id = ?", threadId)?.vmId ??
      null
    );
  }

  /** The VM of each of these threads VM Bridge knows, by thread: one query per 100, rather than one per thread. */
  threadVms(threadIds: readonly string[]): Map<string, string> {
    const found = new Map<string, string>();
    // Durable Object SQL takes at most 100 bound values per statement.
    for (let start = 0; start < threadIds.length; start += 100) {
      const part = threadIds.slice(start, start + 100);
      const rows = this.db.all<{ id: string; vmId: string }>(`SELECT id, vm_id AS vmId FROM threads WHERE id IN (${part.map(() => "?").join(", ")})`, ...part);
      for (const row of rows) found.set(row.id, row.vmId);
    }
    return found;
  }

  /** Every thread VM Bridge has placed, with its VM. */
  threads() {
    return this.db.all<{ id: string; vmId: string }>("SELECT id, vm_id AS vmId FROM threads");
  }

  /** Places a thread on a VM. Only VM Bridge's own placement calls this: a VM's report goes through `claimThread`. */
  setThreadVm(threadId: string, vmId: string) {
    this.db.run("INSERT INTO threads (id, vm_id) VALUES (?, ?) ON CONFLICT (id) DO UPDATE SET vm_id = excluded.vm_id", threadId, vmId);
  }

  /** A VM reporting a thread: it gets the thread when no VM has it yet. Returns whether the thread is that VM's. */
  claimThread(threadId: string, vmId: string): boolean {
    this.db.run("INSERT OR IGNORE INTO threads (id, vm_id) VALUES (?, ?)", threadId, vmId);
    return this.threadVm(threadId) === vmId;
  }

  command(id: string) {
    return this.db.one<{ vmId: string; fingerprint: string; threadId: string | null }>(
      "SELECT vm_id AS vmId, fingerprint, thread_id AS threadId FROM commands WHERE id = ?",
      id,
    );
  }

  saveCommand(id: string, vmId: string, fingerprint: string, threadId: string | null) {
    this.db.run("INSERT OR IGNORE INTO commands (id, vm_id, fingerprint, thread_id) VALUES (?, ?, ?, ?)", id, vmId, fingerprint, threadId);
  }

  /** The cached projection of a thread, as the VM holding it reported it. */
  projection<T>(threadId: string, vmId: string): T | null {
    if (!this.db.one("SELECT 1 FROM projections WHERE thread_id = ? AND vm_id = ?", threadId, vmId)) return null;
    try {
      return JSON.parse(this.projectionText(threadId)) as T;
    } catch (error) {
      // Changed or planted by something else. The VM still has the thread, so it counts as not saved.
      if (error instanceof EncryptionKeyError) return null;
      throw error;
    }
  }

  private projectionText(threadId: string): string {
    const parts = this.db.all<{ seq: number; data: string }>(
      "SELECT 0 AS seq, data FROM projections WHERE thread_id = ?1 UNION ALL SELECT seq, data FROM projection_parts WHERE thread_id = ?1 ORDER BY seq",
      threadId,
    );
    const unsealed = this.db.one("SELECT 1 FROM unsealed_projections WHERE thread_id = ?", threadId) !== undefined;
    return parts.map((part) => (unsealed ? part.data : this.encryption.open(part.data, projectionContext(threadId, part.seq)))).join("");
  }

  private sealedParts(threadId: string, text: string) {
    return textParts(text, projectionPartChars).map((part, seq) => this.encryption.seal(part, projectionContext(threadId, seq)));
  }

  /** Replaces the parts of a saved thread after its first, which are sealed as that one is. */
  private setLaterParts(threadId: string, parts: string[]) {
    this.db.run("DELETE FROM projection_parts WHERE thread_id = ?", threadId);
    parts.forEach((part, index) => this.db.run("INSERT INTO projection_parts (thread_id, seq, data) VALUES (?, ?, ?)", threadId, index + 1, part));
    this.db.run("DELETE FROM unsealed_projections WHERE thread_id = ?", threadId);
  }

  /** Whether threads saved before they were encrypted still are not. */
  hasUnsealedProjections() {
    return this.db.one("SELECT 1 FROM unsealed_projections LIMIT 1") !== undefined;
  }

  /**
   * Encrypts threads saved before they were, a few at a time, so requests are answered in between. Until its turn comes
   * a thread is read as it is. One transaction per thread: a stop in between leaves the rest for the next start.
   */
  sealProjections(chars = 4_000_000) {
    for (let done = 0; done < chars; ) {
      const next = this.db.one<{ threadId: string }>("SELECT thread_id AS threadId FROM unsealed_projections LIMIT 1");
      if (!next) return;
      this.db.transaction(() => {
        const text = this.projectionText(next.threadId);
        const [first = "", ...rest] = this.sealedParts(next.threadId, text);
        this.db.run("UPDATE projections SET data = ? WHERE thread_id = ?", first, next.threadId);
        this.setLaterParts(next.threadId, rest);
        done += text.length;
      });
    }
  }

  /** The stamp each of a VM's saved threads was saved with, by thread. Null for a copy saved without one. */
  projectionStamps(vmId: string): Map<string, string | null> {
    const rows = this.db.all<{ threadId: string; stamp: string | null }>("SELECT thread_id AS threadId, stamp FROM projections WHERE vm_id = ?", vmId);
    return new Map(rows.map((row) => [row.threadId, row.stamp]));
  }

  /** Keeps the newest projection: a late, older response never replaces a newer one from the same VM. */
  saveProjection(threadId: string, vmId: string, updatedAt: string | null, stamp: string | null, data: unknown) {
    const [first = "", ...rest] = this.sealedParts(threadId, JSON.stringify(data));
    const save = () => {
      const saved = this.db.run(
        `INSERT INTO projections (thread_id, vm_id, updated_at, stamp, data) VALUES (?, ?, ?, ?, ?)
           ON CONFLICT (thread_id) DO UPDATE SET vm_id = excluded.vm_id, updated_at = excluded.updated_at, stamp = excluded.stamp, data = excluded.data
           WHERE projections.vm_id != excluded.vm_id OR projections.updated_at IS NULL OR excluded.updated_at IS NULL
             OR excluded.updated_at >= projections.updated_at`,
        threadId, vmId, updatedAt, stamp, first,
      );
      if (saved) this.setLaterParts(threadId, rest);
    };
    // A copy: the VM has the thread, and its sleep is noted after this.
    this.db.unsynced(() => this.db.transaction(save));
  }

  clones<T>(): T[] {
    return this.db.all<{ snapshot: string }>("SELECT snapshot FROM clones")
      .map((row) => JSON.parse(row.snapshot) as T);
  }

  saveClone(projectId: string, snapshot: unknown) {
    this.db.run(
      "INSERT INTO clones (project_id, snapshot) VALUES (?, ?) ON CONFLICT (project_id) DO UPDATE SET snapshot = excluded.snapshot",
      projectId, JSON.stringify(snapshot),
    );
  }

  deleteClone(projectId: string) {
    this.db.run("DELETE FROM clones WHERE project_id = ?", projectId);
  }

  recordVmEvent(vm: VmOfEvent, kind: VmEventKind, durationMs: number | null = null, at = Date.now()) {
    this.db.run(
      "INSERT INTO vm_events (at, vm_id, provider, size, machine, kind, duration_ms) VALUES (?, ?, ?, ?, ?, ?, ?)",
      at, vm.id, vm.provider, vm.size, vm.machine ?? null, kind, durationMs,
    );
  }

  /** How VMs did in the last month, newest first. */
  vmResults(now = Date.now()): VmResult[] {
    return this.db.all<VmResult>(
      `SELECT at, provider, machine, CASE WHEN error IS NOT NULL OR kind = 'sleep_failed' THEN 'failed' ELSE kind END AS kind, duration_ms AS durationMs FROM vm_events
         WHERE at >= ? AND kind IN ('start', 'wake', 'sleep', 'create_failed', 'start_failed', 'wake_failed', 'sleep_failed') ORDER BY at DESC, id DESC`,
      now - monthMs,
    );
  }

  /** Notes how much memory a VM uses while only this project's threads work on it. Kept for a month. */
  recordMemory(projectId: string, bytes: number, now = Date.now()) {
    const changed = this.db.run(
      `INSERT INTO project_memory (project_id, day, peak_bytes) VALUES (?, ?, ?)
         ON CONFLICT (project_id, day) DO UPDATE SET peak_bytes = excluded.peak_bytes WHERE excluded.peak_bytes > peak_bytes`,
      projectId, dayOf(now), Math.round(bytes),
    );
    if (changed) this.db.run("DELETE FROM project_memory WHERE day < ?", dayOf(now - monthMs));
  }

  /** The most memory the project was seen to use in the last month, or null when it was not seen. */
  projectMemory(projectId: string, now = Date.now()): MemorySeen | null {
    const seen = this.db.one<{ peakBytes: number | null; since: string | null }>(
      "SELECT MAX(peak_bytes) AS peakBytes, MIN(day) AS since FROM project_memory WHERE project_id = ? AND day >= ?",
      projectId, dayOf(now - monthMs),
    );
    return seen?.peakBytes && seen.since ? { peakBytes: seen.peakBytes, settled: seen.since <= dayOf(now - settledMs) } : null;
  }

  /** Records a create, first start or wake, with how long each step took. With an `error`, it failed during the last one. */
  recordStart(vm: VmOfEvent, kind: VmStart["kind"], durationMs: number, steps: StartStep[], error: string | null = null) {
    this.db.run(
      "INSERT INTO vm_events (at, vm_id, provider, size, machine, kind, duration_ms, steps, error) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      Date.now(), vm.id, vm.provider, vm.size, vm.machine ?? null, error === null ? kind : `${kind}_failed`, durationMs, JSON.stringify(steps), error,
    );
  }

  /** A VM's latest creates, first starts and wakes, failed ones too, newest first. */
  starts(vmId: string, limit = 10): VmStart[] {
    return this.db
      .all<Omit<VmStart, "steps"> & { steps: string | null }>(
        `SELECT at, REPLACE(kind, '_failed', '') AS kind, duration_ms AS durationMs, steps, error FROM vm_events
           WHERE vm_id = ? AND kind IN ('create', 'start', 'wake', 'create_failed', 'start_failed', 'wake_failed') AND duration_ms IS NOT NULL
           ORDER BY at DESC, id DESC LIMIT ?`,
        vmId, limit,
      )
      .map((row) => ({ ...row, steps: row.steps ? (JSON.parse(row.steps) as StartStep[]) : [] }));
  }

  /** How long the provider's latest wakes from sleep took, or its creates or first starts, newest first. */
  recentWakeMs(provider: ProviderId, kind: VmStart["kind"] = "wake", limit = 5): number[] {
    return this.db
      .all<{ ms: number }>("SELECT duration_ms AS ms FROM vm_events WHERE provider = ? AND kind = ? AND duration_ms IS NOT NULL ORDER BY at DESC, id DESC LIMIT ?", provider, kind, limit)
      .map((row) => row.ms);
  }

  /** When each of a VM's events of `kind` happened, from `from` on, oldest first. */
  vmEventTimes(vmId: string, kind: VmEventKind, from: number): number[] {
    return this.db
      .all<{ at: number }>("SELECT at FROM vm_events WHERE vm_id = ? AND kind = ? AND at >= ? ORDER BY at", vmId, kind, from)
      .map((row) => row.at);
  }

  vmEvents(from: number, to: number): VmEvent[] {
    return this.db.all<VmEvent>(
      "SELECT at, vm_id AS vmId, provider, size, kind, duration_ms AS durationMs FROM vm_events WHERE at >= ? AND at < ? ORDER BY at, id",
      from, to,
    );
  }

  /** Keeps the first sighting: the same run seen again changes nothing. */
  recordTurn(turn: Turn) {
    this.db.run(
      "INSERT OR IGNORE INTO turns (thread_id, run_id, at, vm_id, provider, repo, agent, model) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      turn.threadId, turn.runId, turn.at, turn.vmId, turn.provider, turn.repo, turn.agent, turn.model,
    );
  }

  turns(from: number, to: number): Turn[] {
    return this.db.all<Turn>(
      `SELECT thread_id AS threadId, run_id AS runId, at, vm_id AS vmId, provider, repo, agent, model
         FROM turns WHERE at >= ? AND at < ? ORDER BY at`,
      from, to,
    );
  }

  /** Background failures in a range, with the provider of their VM when they name only the VM. */
  errorsIn(from: number, to: number): { at: number; provider: PastProviderId | null }[] {
    return this.db.all<{ at: number; provider: PastProviderId | null }>(
      `SELECT e.at, COALESCE(e.provider, v.provider, (SELECT provider FROM vm_events WHERE vm_id = e.vm_id LIMIT 1)) AS provider
         FROM errors e LEFT JOIN vms v ON v.id = e.vm_id WHERE e.at >= ? AND e.at < ? ORDER BY e.at`,
      from, to,
    );
  }

  /** How many VMs each provider failed to create, wake or put to sleep since `from`, even if a later try worked. */
  vmFailures(from: number): Map<PastProviderId, number> {
    const rows = this.db.all<{ provider: PastProviderId | null; count: number }>(
      `SELECT COALESCE(e.provider, v.provider, (SELECT provider FROM vm_events WHERE vm_id = e.vm_id LIMIT 1)) AS provider, COUNT(*) AS count
         FROM errors e LEFT JOIN vms v ON v.id = e.vm_id
         WHERE e.at >= ? AND e.kind = 'provider' AND (e.operation LIKE 'create VM%' OR e.operation IN ('wake VM', 'sleep VM')) GROUP BY 1`,
      from,
    );
    return new Map(rows.flatMap(({ provider, count }) => (provider ? [[provider, count]] : [])));
  }

  /** Thread commands applied while their VM was away, waiting to be replayed on it. Oldest first. */
  heldCommands(vmId: string) {
    return this.db.all<{ id: string; payload: string; createdAt: number }>(
      "SELECT id, payload, created_at AS createdAt FROM held_commands WHERE vm_id = ? ORDER BY created_at, rowid",
      vmId,
    )
      .map((row) => ({ id: row.id, payload: JSON.parse(row.payload) as Record<string, unknown>, createdAt: row.createdAt }));
  }

  holdCommand(id: string, vmId: string, payload: unknown, createdAt: number) {
    this.db.run(
      "INSERT OR IGNORE INTO held_commands (id, vm_id, payload, created_at) VALUES (?, ?, ?, ?)",
      id, vmId, JSON.stringify(payload), createdAt,
    );
  }

  dropHeldCommand(id: string) {
    this.db.run("DELETE FROM held_commands WHERE id = ?", id);
  }

  /** Raises a VM's highest readings of the day. Writes only when this one is higher, which is soon rare. */
  raisePeak(vmId: string, memory: Usage | null, cpu: number | null, now = Date.now()) {
    const day = Math.floor(now / dayMs);
    const known = this.db.one<{ used: number | null; total: number | null; cpu: number | null }>(
      "SELECT memory_used AS used, memory_total AS total, cpu FROM vm_peaks WHERE vm_id = ? AND day = ?",
      vmId, day,
    );
    const top = memory && memory.used > (known?.used ?? -1) ? memory : null;
    const topCpu = cpu !== null && cpu > (known?.cpu ?? -1) ? cpu : null;
    // The VM can be deleted while it is read.
    if ((!top && topCpu === null) || !this.vm(vmId)) return;
    this.db.run(
      "INSERT OR REPLACE INTO vm_peaks (vm_id, day, memory_used, memory_total, cpu) VALUES (?, ?, ?, ?, ?)",
      vmId, day, top?.used ?? known?.used ?? null, top?.total ?? known?.total ?? null, topCpu ?? known?.cpu ?? null,
    );
    this.db.run("DELETE FROM vm_peaks WHERE day <= ?", day - peakDays);
  }

  /** Each VM's highest readings of the last `peakDays` days, today included. */
  peaks(now = Date.now()): Map<string, VmPeak> {
    const rows = this.db.all<{ vmId: string; used: number | null; total: number | null; cpu: number | null }>(
      "SELECT vm_id AS vmId, MAX(memory_used) AS used, MAX(memory_total) AS total, MAX(cpu) AS cpu FROM vm_peaks WHERE day > ? GROUP BY vm_id",
      Math.floor(now / dayMs) - peakDays,
    );
    return new Map(rows.map(({ vmId, used, total, cpu }) => [vmId, { memory: used !== null && total !== null ? { used, total } : null, cpu }]));
  }
}
