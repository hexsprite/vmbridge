import type { GitHubAccount } from "@vmbridge/contracts";

/**
 * What a leaked copy of the GitHub token could do that VMs never need, from what GitHub says of the token. GitHub lists
 * only a classic token's scopes, so for a fine-grained one this can tell its expiry alone.
 */
export function githubTokenRisks({ scopes, expiresAt }: Pick<GitHubAccount, "scopes" | "expiresAt">): string[] {
  const has = (scope: string) => scopes?.includes(scope) ?? false;
  const risks: string[] = [];
  if (has("delete_repo")) risks.push("It can delete repositories.");
  // Both scopes also cover a repository's collaborators and webhooks. A classic token cannot be limited to some repositories.
  if (has("repo")) risks.push("It can change the access and webhooks of every repository you manage.");
  else if (has("public_repo")) risks.push("It can change the access and webhooks of every public repository you manage.");
  if (has("admin:org")) risks.push("It can manage your organizations and their members.");
  if (expiresAt === null) risks.push("It never expires.");
  return risks;
}
