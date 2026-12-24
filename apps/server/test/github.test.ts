import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import type { PullRequest } from "@vmbridge/contracts";
import { Admin, type AdminDeps } from "../src/admin.ts";
import { openDatabase } from "../src/bun/sqlite.ts";
import { fetchGitHubAccount, fetchGitHubRepos, fetchPullRequest, fetchRepoFile, githubOwners, githubTokenFor, GitHubRejected, PullRequests } from "../src/github.ts";
import { Secrets, Settings } from "../src/settings.ts";
import { testEncryption } from "./key.ts";

const answer = (response: Response) => spyOn(globalThis, "fetch").mockResolvedValue(response);

afterEach(() => mock.restore());

test("owner tokens stay encrypted, override only that owner and can be checked, rotated and removed independently", async () => {
  const db = openDatabase(":memory:");
  const secrets = new Secrets(db, testEncryption);
  const admin = new Admin({
    secrets, settings: new Settings(db),
    network: { allows: () => true }, auth: { authenticated: () => true },
    store: { db }, fleet: { emit() {}, githubApps: { repositories: async () => [] } }, hub: { emit() {}, credentialsChanged: async () => {} },
  } as unknown as AdminDeps);
  const request = (method: string, path: string, token?: string) => admin.fetch(
    new Request(`https://bridge.test/admin/api/github${path}`, {
      method, headers: { "content-type": "application/json", "sec-fetch-site": "same-origin" },
      body: token ? JSON.stringify({ token }) : undefined,
    }),
    { address: "127.0.0.1", secure: true },
  );
  const seen: string[] = [];
  spyOn(globalThis, "fetch").mockImplementation((async (input: string | URL | Request, init?: RequestInit) => {
    const auth = new Headers(init?.headers).get("authorization")!;
    seen.push(auth);
    if (auth === "Bearer rejected") return new Response("", { status: 401 });
    if (String(input).includes("/user/repos")) {
      const url = new URL(String(input));
      if (auth === "Bearer work-token" && (url.searchParams.get("page") ?? "1") === "1") {
        const first = Array.from({ length: 100 }, (_, i) => ({ full_name: `other/repo-${i}` }));
        return Response.json(first, { headers: { link: '<https://api.github.com/user/repos?per_page=100&sort=pushed&page=2>; rel="next"' } });
      }
      if (auth === "Bearer work-token") expect(url.searchParams.get("page")).toBe("2");
      const names = auth === "Bearer personal" ? ["octo/app", "acme/hidden", "ACME/repo"] : ["ACME/repo", "octo/app"];
      return Response.json(names.map((full_name) => ({ full_name })));
    }
    return Response.json({ id: 1, login: "octo", name: null, avatar_url: "", html_url: "" });
  }) as typeof fetch);
  try {
    expect((await request("PUT", "", "personal")).ok).toBe(true);
    const savedOwner = await request("PUT", "/owner?owner=Acme", "work-token");
    expect(savedOwner.ok).toBe(true);
    expect((await savedOwner.json() as { warning?: string }).warning).toBeUndefined();
    const missingOwner = await request("PUT", "/owner?owner=typo-org", "personal");
    expect(missingOwner.ok).toBe(true);
    expect((await missingOwner.json() as { warning?: string }).warning).toContain("typo-org");
    expect((await request("DELETE", "/owner?owner=typo-org")).ok).toBe(true);
    expect((await request("PUT", "/owner?owner=acme%2Fapp", "bad")).status).toBe(400);
    expect((await request("PUT", "/owner?owner=", "bad")).status).toBe(400);
    for (const method of ["PUT", "DELETE"]) {
      expect((await request(method, "?owner=acme", "wrong")).status).toBe(400);
      expect((await request(method, "/owner", "wrong")).status).toBe(400);
    }
    expect(secrets.get("github.token")).toBe("personal");
    expect(githubTokenFor(secrets, "ACME/app")).toBe("work-token");
    expect(githubTokenFor(secrets, "acme-tools/app")).toBe("personal");
    expect(JSON.stringify(db.all("SELECT value FROM secrets"))).not.toContain("work-token");
    expect(await (await request("POST", "/owner/check?owner=acme")).text()).not.toContain("work-token");
    expect(seen.at(-1)).toBe("Bearer work-token");
    expect(await (await request("GET", "/repos")).json()).toEqual(["ACME/repo", "octo/app"]);
    expect((await request("PUT", "/owner?owner=acme", "rejected")).status).toBe(400);
    expect(githubTokenFor(secrets, "acme/repo")).toBe("work-token");
    expect((await request("PUT", "/owner?owner=ACME", "rotated")).ok).toBe(true);
    expect(githubTokenFor(secrets, "acme/repo")).toBe("rotated");
    // Checking or replacing an earlier owner keeps the list order intact.
    expect((await request("PUT", "/owner?owner=beta", "beta-token")).ok).toBe(true);
    expect(githubOwners(secrets).map((item) => item.owner)).toEqual(["acme", "beta"]);
    expect((await request("POST", "/owner/check?owner=acme")).ok).toBe(true);
    expect(githubOwners(secrets).map((item) => item.owner)).toEqual(["acme", "beta"]);
    expect((await request("PUT", "/owner?owner=acme", "rotated-2")).ok).toBe(true);
    expect(githubOwners(secrets).map((item) => item.owner)).toEqual(["acme", "beta"]);
    expect((await request("DELETE", "/owner?owner=beta")).ok).toBe(true);
    expect((await request("DELETE", "/owner?owner=acme")).ok).toBe(true);
    expect(githubTokenFor(secrets, "acme/repo")).toBe("personal");
    expect(secrets.has("github.owners")).toBe(false);
  } finally {
    db.database.close();
  }
});

describe("GitHub repository pagination", () => {
  test("caps repository pages and returns already loaded pages when a later page fails", async () => {
    let pages = 0;
    spyOn(globalThis, "fetch").mockImplementation((async () => {
      pages++;
      const batch = Array.from({ length: 100 }, (_, i) => ({ full_name: `acme/repo-${pages}-${i}` }));
      return Response.json(batch, {
        headers: { link: `<https://api.github.com/user/repos?per_page=100&sort=pushed&page=${pages + 1}>; rel="next"` },
      });
    }) as unknown as typeof fetch);
    const capped = await fetchGitHubRepos("token");
    expect(pages).toBe(10);
    expect(capped).toHaveLength(1000);

    let call = 0;
    spyOn(globalThis, "fetch").mockImplementation((async () => {
      call++;
      if (call === 1) {
        return Response.json([{ full_name: "acme/first" }], {
          headers: { link: '<https://api.github.com/user/repos?per_page=100&sort=pushed&page=2>; rel="next"' },
        });
      }
      throw new DOMException("The operation timed out.", "TimeoutError");
    }) as unknown as typeof fetch);
    expect(await fetchGitHubRepos("token")).toEqual(["acme/first"]);
  });
});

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

describe("a file in a repository", () => {
  test("is read from the default branch, and one that is not there is told apart from GitHub not answering", async () => {
    const fetch = answer(new Response("apt-get install jq\n"));
    expect(await fetchRepoFile("acme/app", "vb-init.sh", 100, "github_pat_right")).toBe("apt-get install jq\n");
    const [url, options] = fetch.mock.calls[0]!;
    // No ref: GitHub then reads the default branch, never a pull request's.
    expect(String(url)).toBe("https://api.github.com/repos/acme/app/contents/vb-init.sh");
    expect(new Headers(options!.headers).get("accept")).toBe("application/vnd.github.raw+json");
    answer(new Response("{}", { status: 404 }));
    expect(await fetchRepoFile("acme/app", "vb-init.sh", 100)).toBeNull();
    answer(new Response("{}", { status: 403 }));
    await expect(fetchRepoFile("acme/app", "vb-init.sh", 100)).rejects.toBeInstanceOf(GitHubRejected);
  });

  test("over the limit is refused without downloading the rest", async () => {
    let sent = 0;
    const endless = new ReadableStream<Uint8Array>({ pull: (controller) => (sent++, controller.enqueue(new Uint8Array(1024))) });
    answer(new Response(endless));
    await expect(fetchRepoFile("acme/app", "vb-init.sh", 2048)).rejects.toThrow("vb-init.sh in acme/app is over 2 KB.");
    expect(sent).toBeLessThan(8);
  });

  test("that is gone is told apart from a repository the token no longer sees", async () => {
    const statuses = { file: 404, repository: 200 };
    spyOn(globalThis, "fetch").mockImplementation((async (url: string) => new Response("{}", { status: url.includes("/contents/") ? statuses.file : statuses.repository })) as unknown as typeof fetch);
    expect(await fetchRepoFile("acme/app", "vb-init.sh", 100, "token", true)).toBeNull();
    statuses.repository = 404;
    await expect(fetchRepoFile("acme/app", "vb-init.sh", 100, "token", true)).rejects.toThrow("GitHub does not show acme/app to VM Bridge.");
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
