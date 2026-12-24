import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import type { PullRequest } from "@vmbridge/contracts";
import { fetchGitHubAccount, fetchPullRequest, GitHubRejected, PullRequests } from "../src/github.ts";

const answer = (response: Response) => spyOn(globalThis, "fetch").mockResolvedValue(response);

afterEach(() => mock.restore());

describe("GitHub token check", () => {
  test("sends a User-Agent, which GitHub requires and Cloudflare Workers leave out", async () => {
    const fetch = answer(Response.json({ id: 1, login: "octocat", name: null, avatar_url: "", html_url: "" }));
    await fetchGitHubAccount("github_pat_right");
    const headers = new Headers(fetch.mock.calls[0]![1]!.headers);
    expect(headers.get("user-agent")).toBe("vmbridge");
    expect(headers.get("authorization")).toBe("Bearer github_pat_right");
  });

  test("a token GitHub refuses gives a plain error", async () => {
    answer(new Response(JSON.stringify({ message: "Bad credentials" }), { status: 401 }));
    const check = fetchGitHubAccount("github_pat_wrong");
    await expect(check).rejects.toBeInstanceOf(GitHubRejected);
    await expect(check).rejects.toThrow("GitHub rejected that token.");
  });

  test("a fine-grained token reads its account and commits with the noreply address", async () => {
    answer(
      Response.json(
        { id: 583231, login: "octocat", name: "", avatar_url: "https://avatars.example/octocat", html_url: "https://github.com/octocat" },
        { headers: { "github-authentication-token-expiration": "2026-12-21 10:00:00 UTC" } },
      ),
    );
    const account = await fetchGitHubAccount("github_pat_right");
    expect(account).toMatchObject({
      login: "octocat",
      name: null,
      email: "583231+octocat@users.noreply.github.com",
      scopes: null,
      expiresAt: Date.UTC(2026, 11, 21, 10),
    });
  });

  test("reads an expiry GitHub gives with an offset, rather than taking the token for one that never expires", async () => {
    const user = { id: 1, login: "octocat", name: null, avatar_url: "", html_url: "" };
    answer(Response.json(user, { headers: { "github-authentication-token-expiration": "2026-12-21 10:00:00 +0200" } }));
    expect((await fetchGitHubAccount("github_pat_right")).expiresAt).toBe(Date.UTC(2026, 11, 21, 8));
    answer(Response.json(user));
    expect((await fetchGitHubAccount("ghp_right")).expiresAt).toBeNull();
  });
});

describe("a branch's pull request", () => {
  const pull = (fields: object) => Response.json([{ number: 142, html_url: "https://github.com/acme/forge/pull/142", state: "open", draft: false, merged_at: null, ...fields }]);

  test("is asked for by the branch in the repository's own account, in any state, and reads as GitHub shows it", async () => {
    const fetch = answer(pull({}));
    expect(await fetchPullRequest("acme/forge", "fix/login", "github_pat_right")).toEqual({ number: 142, url: "https://github.com/acme/forge/pull/142", state: "open" });
    const url = new URL(String(fetch.mock.calls[0]![0]));
    expect(url.pathname).toBe("/repos/acme/forge/pulls");
    expect(Object.fromEntries(url.searchParams)).toMatchObject({ head: "acme:fix/login", state: "all" });

    answer(pull({ state: "closed", merged_at: "2026-11-27T10:00:00Z" }));
    expect((await fetchPullRequest("acme/forge", "fix/login"))?.state).toBe("merged");
    answer(pull({ state: "closed" }));
    expect((await fetchPullRequest("acme/forge", "fix/login"))?.state).toBe("closed");
    answer(pull({ draft: true }));
    expect((await fetchPullRequest("acme/forge", "fix/login"))?.state).toBe("draft");
  });

  test("is none when the branch has none, or GitHub does not answer", async () => {
    answer(Response.json([]));
    expect(await fetchPullRequest("acme/forge", "opencode/ab12cd34")).toBeNull();
    answer(new Response("", { status: 403 }));
    expect(await fetchPullRequest("acme/forge", "opencode/ab12cd34")).toBeNull();
    spyOn(globalThis, "fetch").mockRejectedValue(new Error("offline"));
    expect(await fetchPullRequest("acme/forge", "opencode/ab12cd34")).toBeNull();
  });
});

describe("session pull requests", () => {
  const pull: PullRequest = { number: 166, url: "https://github.com/acme/app/pull/166", state: "open" };

  test("answers from the last lookup, looking each branch up once and saying when an answer arrives", async () => {
    let changes = 0;
    const lookup = mock(async () => pull);
    const pulls = new PullRequests(() => "github_pat_right", () => changes++, lookup);
    expect(pulls.get("acme/app", "fix/rows")).toBeNull();
    expect(pulls.get("acme/app", "fix/rows")).toBeNull();
    await Bun.sleep(0);
    expect(pulls.get("acme/app", "fix/rows")).toEqual(pull);
    expect(lookup).toHaveBeenCalledTimes(1);
    expect(changes).toBe(1);
  });

  test("asks GitHub nothing without a token", () => {
    const lookup = mock(async () => pull);
    expect(new PullRequests(() => undefined, () => {}, lookup).get("acme/app", "fix/rows")).toBeNull();
    expect(lookup).not.toHaveBeenCalled();
  });
});
