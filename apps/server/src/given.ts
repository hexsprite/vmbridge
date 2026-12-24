import type { AgentAuthMethod, AgentKind, HeldCredential } from "@vmbridge/contracts";
import type { Encryption } from "./encryption.ts";
import type { GivenCredential } from "./store.ts";
import type { VmCredentials } from "./vm/runtime.ts";

/** What VM Bridge gives out that works outside the VM too, as the store keeps it (see `Store.recordGiven`). */
export function givenBy(credentials: VmCredentials, encryption: Encryption): GivenCredential[] {
  const entry = (kind: GivenCredential["kind"], name: string, method: HeldCredential["method"], value?: string) =>
    value ? [{ kind, name, method, fingerprint: encryption.fingerprint(value) }] : [];
  const { github, githubOwners = [], githubTokens, env = {} } = credentials;
  // An app's own tokens run out within the hour and VM Bridge ends them itself, so only a saved one needs replacing.
  const saved = githubTokens?.filter((token) => token.saved) ?? [...githubOwners, ...(github?.token ? [{ owner: "*", token: github.token }] : [])];
  const type = (token: string) => (token.startsWith("github_pat_") ? "fine-grained" : "classic");
  return [
    ...saved.flatMap(({ owner, token }) => (owner === "*" ? entry("github", github?.login ?? "", type(token), token) : entry("github-owner", owner, type(token), token))),
    ...entry("codex", "", "chatgpt", credentials.codexSignIn),
    ...entry("claude", "", "setup-token", credentials.claudeOAuthToken),
    ...entry("claude", "", "auth-token", credentials.anthropicAuthToken),
    ...entry("opencode", "", "api-key", credentials.opencodeApiKey),
    ...Object.entries(env).flatMap(([name, value]) => entry("env", name, null, value)),
  ];
}

/** What VM Bridge has saved now, to tell which of the values a VM got it still uses. */
export interface SavedCredentials {
  github: string | undefined;
  /** By owner. */
  githubOwners: Record<string, string>;
  env: Record<string, string>;
  /** Every saved sign-in, in use or not. `value` is what VMs get, or for Codex which sign-in it is. */
  agents: { id: string; agent: AgentKind; method: AgentAuthMethod; name: string; value: string }[];
}

/** What a VM held, one entry for each token, sign-in and variable. */
export function heldBy(given: GivenCredential[], saved: SavedCredentials, encryption: Encryption): HeldCredential[] {
  const inUse = new Map(saved.agents.map((profile) => [`${profile.agent} ${encryption.fingerprint(profile.value)}`, profile]));
  const held = new Map<string, HeldCredential>();
  for (const { kind, name, method, fingerprint } of given) {
    const profile = inUse.get(`${kind} ${fingerprint}`);
    const current = kind === "github" ? saved.github : kind === "github-owner" ? saved.githubOwners[name] : kind === "env" ? saved.env[name] : profile?.value;
    const still = current !== undefined && encryption.fingerprint(current) === fingerprint;
    // A sign-in replaced since is no longer any saved one, so those of an agent count together.
    const key = `${kind} ${method} ${profile?.id ?? name}`;
    const known = held.get(key);
    if (known) {
      known.inUse ||= still;
      known.earlier++;
    } else held.set(key, { kind, name: profile?.name ?? name, method: method as HeldCredential["method"], inUse: still, earlier: 0, profileId: profile?.id ?? null });
  }
  const order: HeldCredential["kind"][] = ["github", "github-owner", "codex", "claude", "opencode", "env"];
  return [...held.values()].sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind));
}
