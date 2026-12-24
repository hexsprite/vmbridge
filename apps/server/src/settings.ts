import { legacySizes, type LegacySize } from "./db.ts";
import type { Sql } from "./sql.ts";
import { machineNameMaxLength, providerIds, type AgentFeedbackMode, type AgentKind, type GitHubAccount, type ProviderId, type RepoRule, type VmSize } from "@vmbridge/contracts";
import { Encryption } from "./encryption.ts";
import type { Grant as InboundPeer, Pin } from "./gateway/inbound-peers.ts";
import type { KeybindingRule } from "./gateway/keybindings.ts";
import type { PortBinding } from "./gateway/local-servers.ts";
import type { DraftOwner } from "./gateway/terminals.ts";
import type { ServerConfig, Wire } from "./gateway/types.ts";

export interface ProviderPreference {
  enabled?: boolean;
  displayName?: string;
}

export interface SettingValues {
  /** Stable T3 environment identity. Never changes once created. */
  bridgeId: string;
  /** Whether first-run onboarding was finished. Until then the dashboard sends you there. */
  onboarded: boolean;
  /** The name T3 shows for this machine. */
  machineName: string;
  /** Providers added in Accounts, in order. VMs on a removed provider keep running but get no new VMs beside them. */
  providers: ProviderId[];
  /** One of `providers`. New VMs go here unless a repository rule picks another. */
  defaultProvider: ProviderId | null;
  repoRules: RepoRule[];
  /** Non-secret provider fields, such as a Boat environment name. Secrets live in the secrets table. */
  providerOptions: Partial<Record<ProviderId, Record<string, string>>>;
  /** The size new VMs on each provider get unless a repository rule picks one. Missing: `ProviderDefinition.defaultSize`. */
  vmSizes: Partial<Record<ProviderId, VmSize>>;
  /** Minutes each provider's VMs sit idle before they sleep. Missing: `defaultIdleMinutes`. */
  providerIdleMinutes: Partial<Record<ProviderId, number>>;
  /** VM Bridge picks the provider and size of new VMs (see picker.ts). Off until the user turns it on. */
  pickVms: boolean;
  /** Exact npm `t3` version for new VMs; null resolves the latest release when a VM is created. */
  t3Version: string | null;
  /** The GitHub account VM Bridge's token belongs to. The token itself is the `github.token` secret. */
  github: GitHubAccount | null;
  /** T3 shell snapshot sequence. Only grows, across restarts, so clients never see it go back. */
  shellSequence: number;
  /** T3 agent provider switches and display names set from T3's settings screen. */
  agentPreferences: Record<string, ProviderPreference>;
  /** Keyboard shortcuts saved from T3's settings, as T3's `keybindings.json` holds them (see gateway/keybindings.ts). */
  keybindings: KeybindingRule[];
  /** T3 settings saved from T3's settings screen, set on every VM (see gateway/fleet-settings.ts). */
  t3Settings: Wire;
  /** T3's agent feedback mode on every VM. T3 ships it off. */
  agentFeedback: AgentFeedbackMode;
  /** The sign-in profile each agent uses on every VM (see agent-auth/profiles.ts). */
  agentProfiles: Partial<Record<AgentKind, string>>;
  /** Agents whose global instructions file on this machine every VM gets. */
  instructionSync: Partial<Record<AgentKind, boolean>>;
  /** Every skill in this machine's skill folders is installed, and removed when its folder goes. */
  syncLocalSkills: boolean;
  /** T3's config from the last VM removed, kept while no VM has one (see `Hub.forget`). */
  fallbackConfig: { vmId: string; config: ServerConfig } | null;
  /**
   * Cloudflare Tunnel. Off until the user turns it on, since it puts VM Bridge on the public internet. `port` is the
   * loopback listener cloudflared forwards to, kept so a dashboard-made tunnel's hostname keeps pointing at it.
   * A dashboard tunnel's token is the `cloudflare.tunnelToken` secret.
   */
  cloudflareTunnel: { enabled: boolean; hostname: string | null; port: number | null };
  /** Listen on the local network too. Off by default, for existing installs as well: it is plain HTTP. */
  localNetwork: boolean;
  /** The monthly spending budget (see budget.ts). Refusing at the limit is off until the user turns it on. */
  budget: { monthlyUsd: number | null; stopAtLimit: boolean };
  /** The start of the month T3 last got a budget notice in, so it gets one a month. */
  budgetNoticeMonth: number | null;
  /** The latest VM Bridge release seen on GitHub, for the dashboard's update notice. Checked every few hours. */
  latestRelease: { version: string; checkedAt: number } | null;
  /**
   * The version that last took requests with this database, how many migrations the database had, and when it stopped:
   * null while it runs, or when it was killed. An update that fails is undone by it (see apps/cli/src/undo.ts).
   */
  served: { version: string; schema: number; until: number | null } | null;
  /** The update that did not start and was undone, and why, for the dashboard's update notice. */
  failedUpdate: { version: string; reason: string } | null;
  /** When the database file was last checked for space to give back (see bun/sqlite.ts `compactDatabase`). */
  compactedAt: number | null;
  /** The next start rewrites the database file, to clear the text of threads saved before they were encrypted. */
  rewriteDue: boolean;
  /** The port T3 clients see for each server found listening on a VM (see gateway/local-servers.ts). */
  previewPorts: PortBinding[];
  terminalOwners: DraftOwner[];
  peerOwners: { source: string; environmentId: string; label: string; linkId?: string }[];
  previewClears: { vmId: string; profileId: string }[];
  inboundPeers: InboundPeer[];
  incomingRuns: (Pin & { launchProjectId?: string; requestedGrant?: string; manager: string; expiresAt: number; environmentId: string })[];
  peerRoutes: { source: string; target: string; environmentId: string; port: number; bearerHash?: string }[];
  provisionedLinks: Record<string, string>;
  /** VMs `vmbridge exec --rm` made, by ID, and when each is deleted unless its command still runs (see `Fleet.deleteAt`). */
  temporaryVms: Record<string, number>;
}

/** The dashboard password's hash. Older versions kept it unencrypted, as the `dashboardKeyHash` setting. */
export const passwordHashSecret = "dashboard.passwordHash";
/** "long" or "short" for the internet, noted whenever the password is seen, as its hash does not say. Sealed: it helps guessing. */
export const passwordLengthSecret = "dashboard.passwordLength";
const legacyPasswordHash = "dashboardKeyHash";

const defaultMachineName = "VM Bridge";

/** Trimmed, with blank meaning the default. Null when it is too long. */
export function machineName(input: string): string | null {
  const name = input.trim() || defaultMachineName;
  return name.length <= machineNameMaxLength ? name : null;
}

const defaults: { [K in keyof SettingValues]: () => SettingValues[K] } = {
  bridgeId: () => crypto.randomUUID(),
  onboarded: () => false,
  machineName: () => defaultMachineName,
  providers: () => [],
  defaultProvider: () => null,
  repoRules: () => [],
  providerOptions: () => ({}),
  vmSizes: () => ({}),
  providerIdleMinutes: () => ({}),
  pickVms: () => false,
  t3Version: () => null,
  github: () => null,
  shellSequence: () => 0,
  agentPreferences: () => ({}),
  keybindings: () => [],
  t3Settings: () => ({}),
  agentFeedback: () => "off",
  agentProfiles: () => ({}),
  instructionSync: () => ({}),
  syncLocalSkills: () => false,
  fallbackConfig: () => null,
  cloudflareTunnel: () => ({ enabled: false, hostname: null, port: null }),
  localNetwork: () => false,
  budget: () => ({ monthlyUsd: null, stopAtLimit: false }),
  budgetNoticeMonth: () => null,
  latestRelease: () => null,
  served: () => null,
  failedUpdate: () => null,
  compactedAt: () => null,
  rewriteDue: () => false,
  previewPorts: () => [],
  terminalOwners: () => [],
  previewClears: () => [],
  inboundPeers: () => [],
  incomingRuns: () => [],
  peerOwners: () => [],
  peerRoutes: () => [],
  provisionedLinks: () => ({}),
  temporaryVms: () => ({}),
};

export class Settings {
  constructor(private readonly db: Sql) {
    // Persist the identity on first start so pairings survive restarts.
    if (!this.db.one("SELECT 1 FROM settings WHERE key = 'bridgeId'")) this.set("bridgeId", defaults.bridgeId());
    // Installs from before onboarding existed that already have a password and a provider never need it. Their
    // password hash is still the plain setting that `Secrets.plaintext` moves later.
    if (!this.db.one("SELECT 1 FROM settings WHERE key = 'onboarded'")) {
      const hasPassword = this.db.one("SELECT 1 FROM settings WHERE key = ?", legacyPasswordHash) !== undefined;
      this.set("onboarded", hasPassword && this.get("providers").length > 0);
    }
    this.moveLegacySizes();
    this.moveLegacyIdleMinutes();
  }

  /**
   * Sizes were small, medium or large on every provider, and the one size setting held for all of them. Each added
   * provider keeps it as its own, and each rule's size becomes its provider's (see `legacySizes`).
   */
  private moveLegacySizes() {
    const sizeOn = (provider: ProviderId | null, size: LegacySize) => (provider && legacySizes[provider]?.[size]) || null;
    const setting = this.db.one<{ value: string }>("SELECT value FROM settings WHERE key = 'vmSize'");
    if (setting) {
      const size = JSON.parse(setting.value) as LegacySize | null;
      if (size) {
        const sizes: Partial<Record<ProviderId, VmSize>> = {};
        for (const provider of this.get("providers")) {
          const moved = sizeOn(provider, size);
          if (moved) sizes[provider] = moved;
        }
        this.set("vmSizes", sizes);
      }
      this.db.run("DELETE FROM settings WHERE key = 'vmSize'");
    }
    const legacy = (size: VmSize | null): size is LegacySize => size === "small" || size === "medium" || size === "large";
    const rules = this.get("repoRules");
    if (rules.some((rule) => legacy(rule.size))) {
      const fallback = this.get("defaultProvider");
      this.set("repoRules", rules.map((rule) => (legacy(rule.size) ? { ...rule, size: sizeOn(rule.provider ?? fallback, rule.size) } : rule)));
    }
  }

  /**
   * The idle time was one number for every provider. A saved one stays in force on all of them, also ones added later,
   * until it is changed there.
   */
  private moveLegacyIdleMinutes() {
    const setting = this.db.one<{ value: string }>("SELECT value FROM settings WHERE key = 'idleMinutes'");
    if (!setting) return;
    const minutes = JSON.parse(setting.value) as number;
    this.set("providerIdleMinutes", Object.fromEntries(providerIds.map((id) => [id, minutes])));
    this.db.run("DELETE FROM settings WHERE key = 'idleMinutes'");
  }

  get<K extends keyof SettingValues>(key: K): SettingValues[K] {
    const row = this.db.one<{ value: string }>("SELECT value FROM settings WHERE key = ?", key);
    return row ? (JSON.parse(row.value) as SettingValues[K]) : defaults[key]();
  }

  set<K extends keyof SettingValues>(key: K, value: SettingValues[K]): void {
    const save = () =>
      this.db.run("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value", key, JSON.stringify(value));
    // Moves on with every thread update. Clients take the thread list again after a restart, whatever its sequence.
    if (key === "shellSequence") this.db.unsynced(save);
    else save();
  }
}

/**
 * What to do with a value stored unencrypted: `seal` it when it was saved before VM Bridge encrypted its data, or
 * `drop` it once that was done, since VM Bridge never writes one after and someone else must have put it there.
 */
export type Plaintext = "seal" | "drop";

/** Secret values never leave the server through the admin API; only their presence does. Stored encrypted. */
export class Secrets {
  constructor(
    private readonly db: Sql,
    private readonly encryption: Encryption,
  ) {}

  get(name: string): string | undefined {
    const value = this.db.one<{ value: string }>("SELECT value FROM secrets WHERE name = ?", name)?.value;
    return value === undefined ? undefined : this.encryption.open(value, `secret:${name}`);
  }

  has(name: string): boolean {
    return this.db.one("SELECT 1 FROM secrets WHERE name = ?", name) !== undefined;
  }

  set(name: string, value: string | null): void {
    if (value === null || value === "") this.db.run("DELETE FROM secrets WHERE name = ?", name);
    else {
      this.db.run(
        "INSERT INTO secrets (name, value) VALUES (?, ?) ON CONFLICT (name) DO UPDATE SET value = excluded.value",
        name, this.encryption.seal(value, `secret:${name}`),
      );
    }
  }

  /**
   * Encrypts, or drops, values stored unencrypted (see `Plaintext`), including the password hash older versions kept
   * in settings. Returns what it changed.
   */
  plaintext(action: Plaintext): string[] {
    const rows = this.db.all<{ name: string; value: string }>("SELECT name, value FROM secrets");
    const plain = rows.filter((row) => !Encryption.isSealed(row.value));
    const legacy = this.db.one<{ value: string }>("SELECT value FROM settings WHERE key = ?", legacyPasswordHash);
    this.db.transaction(() => {
      for (const row of plain) this.set(row.name, action === "seal" ? row.value : null);
      if (legacy) {
        // Planted later, it would choose the dashboard password.
        if (action === "seal") this.set(passwordHashSecret, JSON.parse(legacy.value) as string | null);
        this.db.run("DELETE FROM settings WHERE key = ?", legacyPasswordHash);
      }
    });
    return [...plain.map((row) => `secret ${row.name}`), ...(legacy ? ["old dashboard password setting"] : [])];
  }
}

/** Environment variables every VM gets, set in the dashboard. Kept as one secret, since the values are secrets too. */
export const envVars = (secrets: Secrets): Record<string, string> => JSON.parse(secrets.get("env") ?? "{}");

/** Those only one repository's VMs get (`owner/name`), kept the same way. */
export const repoEnvVars = (secrets: Secrets, repo: string): Record<string, string> => JSON.parse(secrets.get(`env.${repo.toLowerCase()}`) ?? "{}");

/** Saves them, with their names on the repository's rule, which says it needs VMs of its own. */
export function saveRepoEnvVars(settings: Settings, secrets: Secrets, repo: string, vars: Record<string, string>) {
  const names = Object.keys(vars);
  const same = (rule: RepoRule) => rule.repo.toLowerCase() === repo.toLowerCase();
  const rules = settings.get("repoRules");
  const named = (rule: RepoRule): RepoRule => ({ ...rule, env: names.length ? names : undefined });
  secrets.set(`env.${repo.toLowerCase()}`, names.length ? JSON.stringify(vars) : null);
  const known = rules.some(same) || !names.length;
  settings.set("repoRules", known ? rules.map((rule) => (same(rule) ? named(rule) : rule)) : [...rules, named({ repo, provider: null, size: null })]);
}

export const saveEnvVars = (secrets: Secrets, vars: Record<string, string>) => secrets.set("env", Object.keys(vars).length ? JSON.stringify(vars) : null);
