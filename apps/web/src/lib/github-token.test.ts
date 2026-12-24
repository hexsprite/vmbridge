import { expect, test } from "bun:test";
import { githubTokenRisks } from "./github-token.ts";

test("a classic token with full rights is warned about for each thing VMs never need", () => {
  expect(githubTokenRisks({ scopes: ["admin:org", "delete_repo", "gist", "repo", "workflow"], expiresAt: null })).toEqual([
    "It can delete repositories.",
    "It can change the access and webhooks of every repository you manage.",
    "It can manage your organizations and their members.",
    "It never expires.",
  ]);
  expect(githubTokenRisks({ scopes: ["public_repo"], expiresAt: 1 })).toEqual(["It can change the access and webhooks of every public repository you manage."]);
});

test("a token that expires and lists no such scope is fine, and a fine-grained one is judged by its expiry", () => {
  expect(githubTokenRisks({ scopes: ["read:org", "read:user"], expiresAt: 1 })).toEqual([]);
  expect(githubTokenRisks({ scopes: null, expiresAt: 1 })).toEqual([]);
  expect(githubTokenRisks({ scopes: null, expiresAt: null })).toEqual(["It never expires."]);
});
