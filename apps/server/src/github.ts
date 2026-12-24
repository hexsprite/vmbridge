import type { GitHubAccount, PullRequest, PullRequestStatus } from "@vmbridge/contracts";
import type { Secrets } from "./settings.ts";

export class GitHubRejected extends Error {}

type OwnerToken = { owner: string; account: GitHubAccount; token: string };

// Keep the original token as the default. Owner names are independent of the PAT holder's login.
export const githubOwners = (secrets: Secrets): OwnerToken[] => JSON.parse(secrets.get("github.owners") ?? "[]");

export function githubOwner(name: string) {
  if (!/^[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?$/i.test(name)) throw new GitHubRejected("Enter a GitHub organization or username, without a repository.");
  return name.toLowerCase();
}

export function saveGitHubOwner(secrets: Secrets, owner: string, entry: Omit<OwnerToken, "owner"> | null) {
  const owners = githubOwners(secrets);
  const index = owners.findIndex((item) => item.owner === owner);
  if (entry) {
    if (index >= 0) owners[index] = { owner, ...entry };
    else owners.push({ owner, ...entry });
  } else if (index >= 0) {
    owners.splice(index, 1);
  }
  secrets.set("github.owners", owners.length ? JSON.stringify(owners) : null);
}

const repositoryOwner = (repository: string) => repository.split("/")[0]!.toLowerCase();

export function githubTokenFor(secrets: Secrets, repository: string) {
  const owner = repositoryOwner(repository);
  return githubOwners(secrets).find((item) => item.owner === owner)?.token ?? secrets.get("github.token");
}

/** The token to read a repository (`owner/name`) with, or undefined to read it without one. */
export type GitHubToken = (repository: string) => string | undefined | Promise<string | undefined>;

/**
 * Headers for GitHub's REST API. GitHub answers 403 to a request with no User-Agent, and only some runtimes add one:
 * Bun does, Cloudflare Workers do not.
 */
export function githubHeaders(token?: string): Record<string, string> {
  return {
    accept: "application/vnd.github+json",
    "user-agent": "vmbridge",
    "x-github-api-version": "2022-11-28",
    ...(token ? { authorization: `Bearer ${token}` } : {}),
  };
}

/** Reads the account a personal access token belongs to, with the token's scopes and expiry. */
export async function fetchGitHubAccount(token: string, owner?: string | null): Promise<GitHubAccount> {
  let response: Response;
  try {
    response = await fetch("https://api.github.com/user", {
      headers: githubHeaders(token),
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    throw new GitHubRejected("Could not reach GitHub.");
  }
  if (response.status === 401) throw new GitHubRejected("GitHub rejected that token.");
  if (!response.ok) throw new GitHubRejected(`GitHub answered ${response.status}.`);
  const user = (await response.json()) as { id: number; login: string; name: string | null; avatar_url: string; html_url: string };
  // Classic tokens list their scopes in this header. Fine-grained tokens send none.
  const scopes = response.headers.get("x-oauth-scopes");
  // "2026-12-21 10:00:00 UTC", or with an offset such as "+0200" instead. Missing when the token never expires.
  const expiration = response.headers.get("github-authentication-token-expiration");
  const expiresAt = expiration ? Date.parse(expiration.replace(" ", "T").replace(" UTC", "Z").replace(/ ([+-]\d\d):?(\d\d)$/, "$1:$2")) : NaN;
  const warning = owner ? await checkGitHubOwnerAccess(token, owner) : null;
  return {
    login: user.login,
    name: user.name || null,
    avatarUrl: user.avatar_url,
    profileUrl: user.html_url,
    // GitHub's private address for the account. Commits link to the account without exposing an email,
    // and pushes still work when the account blocks pushes that expose a private email.
    email: `${user.id}+${user.login}@users.noreply.github.com`,
    scopes: scopes === null ? null : scopes.split(",").map((scope) => scope.trim()).filter(Boolean),
    expiresAt: Number.isNaN(expiresAt) ? null : expiresAt,
    checkedAt: Date.now(),
    ...(warning ? { warning } : {}),
  };
}

/** Cap repository listing so accounts with thousands of repos never exhaust the timeout and return nothing. */
const maxRepoPages = 10;

async function listGitHubRepos(token: string, maxPages = maxRepoPages): Promise<{ repos: string[]; complete: boolean }> {
  const url = new URL("https://api.github.com/user/repos?per_page=100&sort=pushed");
  const headers = githubHeaders(token);
  const signal = AbortSignal.timeout(10_000);
  const repos: string[] = [];
  for (let page = 1; page <= maxPages; page++) {
    if (page > 1) url.searchParams.set("page", String(page));
    let response: Response;
    try {
      response = await fetch(url.href, { headers, signal, redirect: "error" });
    } catch {
      if (repos.length) return { repos, complete: false };
      throw new GitHubRejected("Could not reach GitHub.");
    }
    if (!response.ok) {
      if (repos.length) return { repos, complete: false };
      throw new GitHubRejected(`GitHub answered ${response.status}.`);
    }
    let batch: { full_name: string }[];
    try {
      batch = (await response.json()) as { full_name: string }[];
    } catch {
      if (repos.length) return { repos, complete: false };
      throw new GitHubRejected("Could not read repositories from GitHub.");
    }
    for (const repo of batch) repos.push(repo.full_name);
    if (!response.headers.get("link")?.includes('rel="next"')) return { repos, complete: true };
  }
  return { repos, complete: false };
}

/** Warns when an owner token cannot see any repositories under `owner`, without blocking saving it. */
export async function checkGitHubOwnerAccess(token: string, owner: string): Promise<string | null> {
  const target = owner.toLowerCase();
  try {
    const { repos, complete } = await listGitHubRepos(token);
    if (repos.some((name) => repositoryOwner(name) === target)) return null;
    if (complete) {
      return `This token cannot see any repositories for ${owner}. Check the owner name, repository access, or organization approval.`;
    }
    return `No repositories for ${owner} were found in the first ${repos.length} accessible repositories. Check the owner name, repository access, or organization approval.`;
  } catch {
    return `Could not verify whether this token can access repositories for ${owner}. Check the owner name, repository access, or organization approval.`;
  }
}

/** `owner/name` of repositories the token can reach, most recently pushed first. */
export async function fetchGitHubRepos(token: string): Promise<string[]> {
  return (await listGitHubRepos(token)).repos;
}

/** Only suggest repositories visible to the token that would actually clone them. */
export async function connectedGitHubRepos(secrets: Secrets) {
  const fallback = secrets.get("github.token");
  const owners = githubOwners(secrets);
  if (!owners.length) return fallback ? fetchGitHubRepos(fallback) : [];
  const configured = new Set(owners.map(({ owner }) => owner));
  const sources = [...owners, ...(fallback ? [{ owner: null, token: fallback }] : [])];
  const results = await Promise.allSettled(sources.map(async ({ owner, token }) => {
    const repos = await fetchGitHubRepos(token);
    return repos.filter((name) => owner ? repositoryOwner(name) === owner : !configured.has(repositoryOwner(name)));
  }));
  // An expired token should not hide another owner's repositories.
  if (results.every((result) => result.status === "rejected")) throw new GitHubRejected("Could not list repositories with any connected GitHub token.");
  return results.flatMap((result) => result.status === "fulfilled" ? result.value : []);
}

/**
 * A text file on the default branch of `repository` (`owner/name`), or null when it is not there. GitHub gives the same
 * answer for a repository the token cannot see: with `confirm`, one more request tells them apart. Throws when GitHub
 * does not say, and for a file over `maxBytes`, of which it reads no more than that.
 */
export async function fetchRepoFile(repository: string, path: string, maxBytes: number, token?: string, confirm = false): Promise<string | null> {
  const get = (url: string, accept: string) =>
    fetch(url, { headers: { ...githubHeaders(token), accept }, signal: AbortSignal.timeout(10_000) }).catch(() => {
      throw new GitHubRejected("Could not reach GitHub.");
    });
  const response = await get(`https://api.github.com/repos/${repository}/contents/${path}`, "application/vnd.github.raw+json");
  if (response.status === 404) {
    if (confirm && !(await get(`https://api.github.com/repos/${repository}`, "application/vnd.github+json")).ok) {
      throw new GitHubRejected(`GitHub does not show ${repository} to VM Bridge. Check the GitHub token's access.`);
    }
    return null;
  }
  if (!response.ok) throw new GitHubRejected(`GitHub answered ${response.status} for ${path} in ${repository}.`);
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  for await (const chunk of response.body ?? []) {
    bytes += chunk.byteLength;
    // Leaving the loop cancels the rest of the download.
    if (bytes > maxBytes) throw new GitHubRejected(`${path} in ${repository} is over ${maxBytes / 1024} KB.`);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString();
}

/**
 * The pull request from `branch` of `repository` (`owner/name`), the newest when there were several, or null when it
 * has none or GitHub did not answer in time.
 */
export async function fetchPullRequest(repository: string, branch: string, token?: string): Promise<PullRequest | null> {
  const owner = repository.split("/")[0];
  const query = new URLSearchParams({ head: `${owner}:${branch}`, state: "all", per_page: "1" });
  const response = await fetch(`https://api.github.com/repos/${repository}/pulls?${query}`, {
    headers: githubHeaders(token),
    signal: AbortSignal.timeout(5_000),
  }).catch(() => null);
  if (!response?.ok) return null;
  const [pull] = (await response.json().catch(() => [])) as { number: number; html_url: string; state: string; draft?: boolean; merged_at: string | null }[];
  if (!pull) return null;
  const state = pull.merged_at ? "merged" : pull.state === "closed" ? "closed" : pull.draft ? "draft" : "open";
  return { number: pull.number, url: pull.html_url, state };
}

const checksQuery = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      reviewDecision
      commits(last: 1) { nodes { commit { statusCheckRollup { state } } } }
    }
  }
}`;

const checksByState: Record<string, PullRequestStatus["checks"]> = { SUCCESS: "passing", FAILURE: "failing", ERROR: "failing", PENDING: "running", EXPECTED: "running" };
const reviewByDecision: Record<string, PullRequestStatus["review"]> = {
  APPROVED: "approved",
  CHANGES_REQUESTED: "changes requested",
  REVIEW_REQUIRED: "review required",
};

/**
 * `fetchPullRequest` with the last commit's checks and the review decision. Those come from GitHub's GraphQL API,
 * which needs a token, and only matter while the pull request is open, so they are null otherwise.
 */
export async function fetchPullRequestStatus(repository: string, branch: string, token?: string): Promise<PullRequestStatus | null> {
  const pull = await fetchPullRequest(repository, branch, token);
  if (!pull) return null;
  const none = { ...pull, checks: null, review: null };
  if (!token || (pull.state !== "open" && pull.state !== "draft")) return none;
  const [owner, name] = repository.split("/");
  const response = await fetch("https://api.github.com/graphql", {
    method: "POST",
    headers: { ...githubHeaders(token), "content-type": "application/json" },
    body: JSON.stringify({ query: checksQuery, variables: { owner, name, number: pull.number } }),
    signal: AbortSignal.timeout(5_000),
  }).catch(() => null);
  if (!response?.ok) return none;
  type Answer = {
    data?: { repository?: { pullRequest?: { reviewDecision: string | null; commits: { nodes: { commit: { statusCheckRollup: { state: string } | null } }[] } } | null } | null };
  };
  const found = ((await response.json().catch(() => ({}))) as Answer).data?.repository?.pullRequest;
  const rollup = found?.commits.nodes[0]?.commit.statusCheckRollup?.state;
  const decision = found?.reviewDecision;
  return { ...pull, checks: (rollup ? checksByState[rollup] : undefined) ?? null, review: (decision ? reviewByDecision[decision] : undefined) ?? null };
}

/** How long a branch's pull request is kept before it is looked up again, while the dashboard asks for it. */
const pullRequestMaxAgeMs = 3 * 60_000;

/**
 * The pull requests of the branches the dashboard shows sessions on. `get` answers from what it last looked up and
 * starts a lookup when that is missing or old, calling `changed` when the answer differs. Branches are looked up only
 * with a GitHub token, as GitHub allows few requests without one.
 */
export class PullRequests {
  private readonly held = new Map<string, { pullRequest: PullRequest | null; at: number }>();
  private readonly looking = new Set<string>();

  constructor(
    private readonly token: GitHubToken,
    private readonly changed: () => void,
    private readonly fetch = fetchPullRequest,
  ) {}

  get(repository: string, branch: string): PullRequest | null {
    const key = `${repository}#${branch}`;
    const held = this.held.get(key);
    if (!this.looking.has(key) && (!held || Date.now() - held.at >= pullRequestMaxAgeMs)) {
      this.looking.add(key);
      void this.lookup(repository, branch)
        .then((pullRequest) => {
          if (pullRequest === undefined) return;
          this.held.set(key, { pullRequest, at: Date.now() });
          if (JSON.stringify(pullRequest) !== JSON.stringify(held?.pullRequest ?? null)) this.changed();
        })
        .finally(() => this.looking.delete(key));
    }
    return held?.pullRequest ?? null;
  }

  /** Undefined without a token. */
  private async lookup(repository: string, branch: string) {
    const token = await this.token(repository);
    return token ? this.fetch(repository, branch, token) : undefined;
  }
}
