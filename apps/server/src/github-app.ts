import { createSign } from "node:crypto";
import type { GitHubAppForm, GitHubAppInfo } from "@vmbridge/contracts";
import { newToken } from "./auth/tokens.ts";
import { githubHeaders, GitHubRejected } from "./github.ts";
import type { Secrets } from "./settings.ts";

const appsName = "github.apps";
const pendingName = "github.appPending";
/** GitHub gives an hour from its form to the exchange of the code it sends back. */
const pendingMs = 60 * 60_000;
/** Tokens last an hour. One with less than this left is replaced, which leaves time to try again. */
const renewEarlyMs = 20 * 60_000;
/** How long GitHub's answer on whether the app reaches a repository is kept. A new one can be added on GitHub any time. */
const reachedMs = 60 * 60_000;
const missedMs = 5 * 60_000;
const website = "https://vmbridge.ordinity.com";

interface SavedApp {
  id: number;
  clientId: string;
  slug: string;
  name: string;
  /** The private key that signs VM Bridge's requests as the app. It never goes to a VM. */
  key: string;
  owner: { login: string; avatarUrl: string; organization: boolean };
  /** Who VMs commit as when no token is saved: the person whose account the app is on, or else the app. */
  author: { name: string; email: string };
  /** Kept, so while GitHub does not answer, VMs are not put back on a saved token. */
  installed: boolean;
  error: string | null;
}

interface AppToken {
  token: string;
  expiresAt: number;
}

/** A token for one account's repositories. The owner is in lower case, as Git and gh are matched without case. */
export interface OwnerToken {
  owner: string;
  token: string;
  /** The user's own rather than an app's, so it works until they revoke it. */
  saved?: true;
}

const ownerOf = (repository: string) => repository.split("/")[0]!.toLowerCase();
const fresh = (token: AppToken | undefined, leftMs: number) => token !== undefined && token.expiresAt - Date.now() > leftMs;

/** GitHub takes this for up to 10 minutes. It is dated a minute back in case the clocks differ. */
function appJwt({ clientId, key }: SavedApp) {
  const now = Math.floor(Date.now() / 1000);
  const part = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const unsigned = `${part({ alg: "RS256", typ: "JWT" })}.${part({ iat: now - 60, exp: now + 9 * 60, iss: clientId })}`;
  return `${unsigned}.${createSign("RSA-SHA256").update(unsigned).sign(key, "base64url")}`;
}

async function github(path: string, token?: string, init: { method?: string; body?: object } = {}) {
  return fetch(`https://api.github.com${path}`, {
    method: init.method,
    headers: { ...githubHeaders(token), ...(init.body && { "content-type": "application/json" }) },
    body: init.body && JSON.stringify(init.body),
    signal: AbortSignal.timeout(10_000),
  }).catch(() => {
    throw new GitHubRejected("Could not reach GitHub.");
  });
}

/**
 * GitHub Apps the user made for VM Bridge, at most one for each account, as a private app reaches only its own account's
 * repositories. They give tokens that last an hour and cover chosen repositories, so a VM gets one for those it holds.
 * https://docs.github.com/en/apps/sharing-github-apps/registering-a-github-app-from-a-manifest
 */
export class GitHubApps {
  private saved?: SavedApp[];
  /** By repository in lower case: the installation that reaches it, or null when none does. */
  private readonly reach = new Map<string, { installation: number | null; at: number }>();
  /** The tokens each VM got that still work, the newest last, with the repositories they cover. Replaced ones too: a copy works until it runs out. */
  private readonly given = new Map<string, (AppToken & { installation: number; names: string })[]>();
  /** One request at a time for each VM, or two at once would each make tokens and VM Bridge would forget one of them. */
  private readonly queues = new Map<string, Promise<unknown>>();
  /** Tokens for VM Bridge's own reads, by installation. */
  private readonly own = new Map<number, Promise<AppToken>>();

  constructor(private readonly secrets: Pick<Secrets, "get" | "set">) {}

  private apps() {
    this.saved ??= JSON.parse(this.secrets.get(appsName) ?? "[]") as SavedApp[];
    return this.saved;
  }

  private save(apps: SavedApp[]) {
    this.secrets.set(appsName, apps.length ? JSON.stringify(apps) : null);
    this.saved = apps;
    // What GitHub said of them may be about others now.
    this.reach.clear();
    this.own.clear();
  }

  list(): GitHubAppInfo[] {
    return this.apps().map(({ id, name, slug, owner, installed, error }) => ({
      id,
      name,
      owner: owner.login,
      avatarUrl: owner.avatarUrl,
      installed,
      error,
      installUrl: `https://github.com/apps/${slug}/installations/new`,
      settingsUrl: `https://github.com/${owner.organization ? `organizations/${owner.login}/` : ""}settings/apps/${slug}`,
    }));
  }

  /** Whether VMs get tokens from an app. Until one is installed they keep the saved token. */
  get active() {
    return this.apps().some((app) => app.installed);
  }

  /** Who VMs commit as without a saved token. */
  get author() {
    return this.apps().find((app) => app.installed)?.author;
  }

  /** GitHub's form for a new app, filled in. The browser posts it, and GitHub sends the person back to the dashboard at `origin`. */
  start(origin: string, organization: string | null): GitHubAppForm {
    if (organization !== null && !/^[a-z\d](?:[a-z\d-]{0,37}[a-z\d])?$/i.test(organization)) throw new GitHubRejected("Enter the organization's name as it is in its GitHub address.");
    const state = newToken();
    // In the database, so a restart while the person is on GitHub is fine.
    this.secrets.set(pendingName, JSON.stringify({ state, startedAt: Date.now() }));
    const manifest = {
      // Names are unique on GitHub. The person can change it there.
      name: `VM Bridge ${state.replace(/[^a-z\d]/gi, "").slice(0, 6)}`,
      url: website,
      // VM Bridge needs no events, and GitHub cannot reach most installs.
      hook_attributes: { url: website, active: false },
      redirect_url: `${origin}/dashboard`,
      setup_url: `${origin}/dashboard`,
      setup_on_update: true,
      public: false,
      default_permissions: { contents: "write", pull_requests: "write", metadata: "read" },
    };
    const account = organization === null ? "" : `organizations/${organization}/`;
    return { action: `https://github.com/${account}settings/apps/new?state=${state}`, manifest: JSON.stringify(manifest) };
  }

  /** Trades the code GitHub sent back for the app and its private key. */
  async finish(code: string, state: string): Promise<GitHubAppInfo> {
    const pending = JSON.parse(this.secrets.get(pendingName) ?? "null") as { state: string; startedAt: number } | null;
    if (!pending || pending.state !== state) throw new GitHubRejected("This GitHub App was not started from this VM Bridge. Create it again.");
    if (Date.now() - pending.startedAt > pendingMs) throw new GitHubRejected("Creating the GitHub App took too long. Create it again.");
    const response = await github(`/app-manifests/${encodeURIComponent(code)}/conversions`, undefined, { method: "POST" });
    if (!response.ok) throw new GitHubRejected(`GitHub did not hand over the app (${response.status}). Create it again.`);
    // A code works once.
    this.secrets.set(pendingName, null);
    const made = (await response.json()) as {
      id: number;
      slug: string;
      name: string;
      client_id: string;
      pem: string;
      owner: { id: number; login: string; type: string; avatar_url: string };
    };
    const { owner } = made;
    const organization = owner.type === "Organization";
    // A person's commits stay theirs. An organization cannot commit, so there the app does, under its bot account.
    const login = organization ? `${made.slug}[bot]` : owner.login;
    const profile = await github(`/users/${encodeURIComponent(login)}`)
      .then(async (answer) => (answer.ok ? ((await answer.json()) as { id: number; name: string | null }) : null))
      .catch(() => null);
    const id = profile?.id ?? (organization ? null : owner.id);
    const app: SavedApp = {
      id: made.id,
      clientId: made.client_id,
      slug: made.slug,
      name: made.name,
      key: made.pem,
      owner: { login: owner.login, avatarUrl: owner.avatar_url, organization },
      author: { name: profile?.name || login, email: `${id === null ? "" : `${id}+`}${login}@users.noreply.github.com` },
      installed: false,
      error: null,
    };
    // A second app for an account takes the first one's place.
    this.save([...this.apps().filter((other) => other.owner.login.toLowerCase() !== owner.login.toLowerCase()), app]);
    return this.list().find((entry) => entry.id === app.id)!;
  }

  /** Answers the app it removed, if there was one. */
  remove(id: number) {
    const removed = this.apps().find((app) => app.id === id);
    if (removed) this.save(this.apps().filter((app) => app !== removed));
    return removed;
  }

  /** Asks GitHub whether each app is installed and which of `repositories` it reaches, for the dashboard. */
  async check(repositories: string[]) {
    const checked = await Promise.all(
      this.apps().map(async (app): Promise<SavedApp> => {
        const response = await github("/app/installations", appJwt(app));
        if (response.status === 401 || response.status === 404) return { ...app, installed: false, error: "GitHub does not know this app any more. Remove it here." };
        if (!response.ok) throw new GitHubRejected(`GitHub answered ${response.status}.`);
        const [installation] = (await response.json()) as { suspended_at: string | null }[];
        const suspended = Boolean(installation?.suspended_at);
        return { ...app, installed: Boolean(installation) && !suspended, error: suspended ? "The app is suspended on GitHub." : null };
      }),
    );
    // Removed or made while GitHub answered: those stay as they are now.
    this.save(this.apps().map((app) => checked.find((entry) => entry.id === app.id) ?? app));
    await Promise.all(repositories.map((repository) => this.installation(repository).catch(() => null)));
  }

  /** Whether an app reaches a repository, as last asked. */
  reaches(repository: string) {
    return Boolean(this.reach.get(repository.toLowerCase())?.installation);
  }

  private async installation(repository: string): Promise<{ app: SavedApp; id: number } | null> {
    const app = this.apps().find((entry) => entry.installed && entry.owner.login.toLowerCase() === ownerOf(repository));
    if (!app) return null;
    const key = repository.toLowerCase();
    const known = this.reach.get(key);
    let id = known?.installation ?? null;
    if (!known || Date.now() - known.at > (id ? reachedMs : missedMs)) {
      const response = await github(`/repos/${repository}/installation`, appJwt(app)).catch(() => null);
      if (response?.ok || response?.status === 404) {
        id = response.ok ? ((await response.json()) as { id: number }).id : null;
        this.reach.set(key, { installation: id, at: Date.now() });
      } else if (!id) throw new GitHubRejected(response ? `GitHub answered ${response.status} for ${repository}.` : "Could not reach GitHub.");
    }
    return id === null ? null : { app, id };
  }

  private async mint(app: SavedApp, installation: number, body: object): Promise<AppToken> {
    const response = await github(`/app/installations/${installation}/access_tokens`, appJwt(app), { method: "POST", body });
    if (!response.ok) {
      // It was uninstalled, or lost a repository, since GitHub said it reaches them. Ask again next time.
      this.reach.clear();
      throw new GitHubRejected(`GitHub answered ${response.status} when asked for a token.`);
    }
    const { token, expires_at } = (await response.json()) as { token: string; expires_at: string };
    return { token, expiresAt: Date.parse(expires_at) };
  }

  /**
   * Tokens for the repositories on a VM and no others, one for each account, made again before they run out or when the
   * repositories change. `missing` are those no app reaches. `error` says why a repository an app does reach has none
   * now: while GitHub does not answer, a VM keeps the token it has for as long as it works.
   */
  vmTokens(vmId: string, repositories: string[]): Promise<{ tokens: OwnerToken[]; missing: string[]; error: unknown }> {
    return this.queued(vmId, () => this.collect(vmId, repositories));
  }

  private queued<T>(vmId: string, run: () => Promise<T>): Promise<T> {
    const next = (this.queues.get(vmId) ?? Promise.resolve()).then(run, run);
    this.queues.set(vmId, next);
    return next;
  }

  private async collect(vmId: string, repositories: string[]) {
    const missing: string[] = [];
    let error: unknown = null;
    const wanted = new Map<number, { app: SavedApp; names: string[] }>();
    for (const repository of repositories) {
      try {
        const found = await this.installation(repository);
        if (!found) missing.push(repository);
        else wanted.set(found.id, { app: found.app, names: [...(wanted.get(found.id)?.names ?? []), repository.split("/")[1]!] });
      } catch (reason) {
        error = reason;
      }
    }
    const held = (this.given.get(vmId) ?? []).filter((token) => fresh(token, 0));
    this.given.set(vmId, held);
    const tokens = await Promise.all(
      [...wanted].map(async ([installation, { app, names }]) => {
        const key = names.map((name) => name.toLowerCase()).sort().join();
        let token = held.findLast((entry) => entry.installation === installation);
        if (token?.names !== key || !fresh(token, renewEarlyMs)) {
          try {
            token = { ...(await this.mint(app, installation, { repositories: names })), installation, names: key };
            held.push(token);
          } catch (reason) {
            // It lacks a repository, or is about to stop working.
            if (token?.names !== key || !fresh(token, renewEarlyMs / 4)) error = reason;
          }
        }
        return token && fresh(token, 0) ? [{ owner: app.owner.login.toLowerCase(), token: token.token }] : [];
      }),
    );
    return { tokens: tokens.flat(), missing, error };
  }

  /** Ends every token a VM got. Those from before VM Bridge last started are not known, and run out within the hour. */
  revoke(vmId: string) {
    return this.queued(vmId, async () => {
      const held = this.given.get(vmId) ?? [];
      this.given.delete(vmId);
      await Promise.all(held.map(({ token }) => github("/installation/token", token, { method: "DELETE" }).catch(() => {})));
    });
  }

  /** A token that only reads, for VM Bridge's own look at a repository. Undefined when no app reaches it. */
  async readToken(repository: string): Promise<string | undefined> {
    const found = await this.installation(repository);
    return found ? this.reader(found.app, found.id) : undefined;
  }

  private async reader(app: SavedApp, installation: number): Promise<string> {
    const known = await this.own.get(installation)?.catch(() => undefined);
    if (known && fresh(known, 5 * 60_000)) return known.token;
    const minting = this.mint(app, installation, { permissions: { contents: "read", pull_requests: "read", metadata: "read" } });
    this.own.set(installation, minting);
    return (await minting).token;
  }

  /** `owner/name` of the repositories the apps reach. */
  async repositories(): Promise<string[]> {
    const lists = await Promise.all(
      this.apps()
        .filter((app) => app.installed)
        .map(async (app) => {
          const installations = await github("/app/installations", appJwt(app));
          const [installation] = installations.ok ? ((await installations.json()) as { id: number }[]) : [];
          if (!installation) return [];
          const response = await github("/installation/repositories?per_page=100", await this.reader(app, installation.id));
          return response.ok ? ((await response.json()) as { repositories: { full_name: string }[] }).repositories.map((repo) => repo.full_name) : [];
        }),
    );
    return lists.flat();
  }
}
