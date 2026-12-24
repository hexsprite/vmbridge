import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { openDatabase } from "../src/bun/sqlite.ts";
import { GitHubApps } from "../src/github-app.ts";
import { GitHubRejected } from "../src/github.ts";
import { Secrets } from "../src/settings.ts";
import { fakeGitHub } from "./fake-github.ts";
import { testEncryption } from "./key.ts";

const realFetch = globalThis.fetch;
const minute = 60_000;
let github: ReturnType<typeof fakeGitHub>;
let secrets: Secrets;
let apps: GitHubApps;
beforeEach(() => {
  github = fakeGitHub({ accounts: [{ login: "octocat", id: 1, type: "User" }, { login: "Acme", id: 2, type: "Organization" }] });
  globalThis.fetch = github.fetch(realFetch);
  secrets = new Secrets(openDatabase(":memory:"), testEncryption);
  apps = new GitHubApps(secrets);
});
afterEach(() => {
  globalThis.fetch = realFetch;
  setSystemTime();
});

const stateOf = (action: string) => new URL(action).searchParams.get("state")!;

/** Makes an app on an account and installs it on repositories, as the person does on GitHub. */
async function installed(login: string, ...repositories: string[]) {
  const { action } = apps.start("http://127.0.0.1:3774", login === "octocat" ? null : login);
  await apps.finish(github.create(login), stateOf(action));
  github.install(login, ...repositories);
  await apps.check([]);
}

describe("making a GitHub App", () => {
  test("fills in GitHub's form with only what VMs need, and comes back to this dashboard", () => {
    const own = apps.start("http://127.0.0.1:3774", null);
    expect(own.action).toStartWith("https://github.com/settings/apps/new?state=");
    const manifest = JSON.parse(own.manifest);
    expect(manifest).toMatchObject({
      redirect_url: "http://127.0.0.1:3774/dashboard",
      setup_url: "http://127.0.0.1:3774/dashboard",
      public: false,
      default_permissions: { contents: "write", pull_requests: "write", metadata: "read" },
    });
    expect(manifest.hook_attributes.active).toBe(false);
    expect(manifest.name.length).toBeLessThanOrEqual(34);
    expect(apps.start("http://127.0.0.1:3774", "Acme").action).toStartWith("https://github.com/organizations/Acme/settings/apps/new?state=");
    expect(() => apps.start("http://127.0.0.1:3774", "acme/../x")).toThrow(GitHubRejected);
  });

  test("takes a code only for the form it sent last, once, and within the hour", async () => {
    const first = stateOf(apps.start("http://a", null).action);
    const second = stateOf(apps.start("http://a", null).action);
    await expect(apps.finish(github.create(), first)).rejects.toThrow("not started from this VM Bridge");
    expect(github.state.requests).toEqual([]);
    const code = github.create();
    await apps.finish(code, second);
    await expect(apps.finish(code, second)).rejects.toBeInstanceOf(GitHubRejected);
    const late = stateOf(apps.start("http://a", null).action);
    setSystemTime(Date.now() + 61 * minute);
    await expect(apps.finish(github.create(), late)).rejects.toThrow("took too long");
    expect(apps.list()).toHaveLength(1);
  });

  test("keeps the key encrypted and out of what the dashboard gets, and gives VMs nothing until it is installed", async () => {
    const { action } = apps.start("http://a", null);
    const app = await apps.finish(github.create(), stateOf(action));
    expect(app).toMatchObject({ owner: "octocat", installed: false, installUrl: expect.stringMatching(/^https:\/\/github\.com\/apps\/vm-bridge-\d+\/installations\/new$/) });
    expect(JSON.stringify(apps.list())).not.toContain("PRIVATE KEY");
    expect(apps.active).toBe(false);
    github.install("octocat", "octocat/app");
    await apps.check([]);
    expect(apps.active).toBe(true);
    // As after VM Bridge restarts.
    expect(new GitHubApps(secrets).active).toBe(true);
  });

  test("commits stay the person's on their own account, and are the app's for an organization", async () => {
    await installed("octocat", "octocat/app");
    expect(apps.author).toEqual({ name: "Mona Octocat", email: "1+octocat@users.noreply.github.com" });
    apps.remove(apps.list()[0]!.id);
    await installed("Acme", "acme/web");
    const [app] = apps.list();
    expect(apps.author?.email).toMatch(/^900\+vm-bridge-\d+\[bot\]@users\.noreply\.github\.com$/);
    expect(app?.settingsUrl).toStartWith("https://github.com/organizations/Acme/settings/apps/");
  });
});

describe("tokens for a VM", () => {
  test("cover its repositories and no others, one token for each account", async () => {
    await installed("octocat", "octocat/app", "octocat/secret");
    await installed("Acme", "acme/web");
    const { tokens, missing, error } = await apps.vmTokens("vm1", ["octocat/App", "acme/web", "acme/private", "someone/else"]);
    expect(tokens.map(({ owner }) => owner)).toEqual(["octocat", "acme"]);
    expect(tokens.map(({ token }) => github.covers(token))).toEqual([["octocat/app"], ["acme/web"]]);
    expect([missing, error]).toEqual([["acme/private", "someone/else"], null]);
    expect(await apps.vmTokens("vm2", [])).toEqual({ tokens: [], missing: [], error: null });
  });

  test("are kept while they last, replaced before they run out, and when the VM gets another repository", async () => {
    await installed("octocat", "octocat/app", "octocat/web");
    const token = async (...repositories: string[]) => (await apps.vmTokens("vm1", repositories)).tokens[0]!.token;
    const first = await token("octocat/app");
    expect(await token("octocat/app")).toBe(first);
    const wider = await token("octocat/web", "octocat/app");
    expect(github.covers(wider)).toEqual(["octocat/web", "octocat/app"]);
    setSystemTime(Date.now() + 39 * minute);
    expect(await token("octocat/app", "octocat/web")).toBe(wider);
    setSystemTime(Date.now() + 2 * minute);
    const renewed = await token("octocat/app", "octocat/web");
    expect(renewed).not.toBe(wider);
    // The old one still works while the VM gets the new one.
    expect(github.covers(wider)).not.toBeNull();
  });

  test("stay as they are while GitHub does not answer, and say so only once the VM is about to have none", async () => {
    await installed("octocat", "octocat/app");
    const first = await apps.vmTokens("vm1", ["octocat/app"]);
    github.state.down = true;
    setSystemTime(Date.now() + 50 * minute);
    expect(await apps.vmTokens("vm1", ["octocat/app"])).toEqual(first);
    setSystemTime(Date.now() + 8 * minute);
    expect((await apps.vmTokens("vm1", ["octocat/app"])).error).toBeInstanceOf(GitHubRejected);
    setSystemTime(Date.now() + 5 * minute);
    // Not "missing", which would put a saved token on the VM.
    expect(await apps.vmTokens("vm1", ["octocat/app"])).toMatchObject({ tokens: [], missing: [] });
    github.state.down = false;
    expect((await apps.vmTokens("vm1", ["octocat/app"])).tokens).toHaveLength(1);
  });

  test("end at once when VM Bridge takes them back, for that VM alone, also when two were asked for together", async () => {
    await installed("octocat", "octocat/app");
    const [one, again, other] = await Promise.all([apps.vmTokens("vm1", ["octocat/app"]), apps.vmTokens("vm1", ["octocat/app"]), apps.vmTokens("vm2", ["octocat/app"])]);
    expect(again.tokens).toEqual(one.tokens);
    await apps.revoke("vm1");
    expect(github.covers(one.tokens[0]!.token)).toBeNull();
    expect(github.covers(other.tokens[0]!.token)).toEqual(["octocat/app"]);
  });

  test("one that was replaced ends too, as the VM may have kept a copy", async () => {
    await installed("octocat", "octocat/app", "octocat/web");
    const first = (await apps.vmTokens("vm1", ["octocat/app"])).tokens[0]!.token;
    const next = (await apps.vmTokens("vm1", ["octocat/app", "octocat/web"])).tokens[0]!.token;
    // Until then a clone or fetch that started with it can finish.
    expect(github.covers(first)).toEqual(["octocat/app"]);
    await apps.revoke("vm1");
    expect([github.covers(first), github.covers(next)]).toEqual([null, null]);
  });

  test("an app that lost a repository, was uninstalled or deleted is noticed", async () => {
    await installed("octocat", "octocat/app", "octocat/web");
    await apps.vmTokens("vm1", ["octocat/app", "octocat/web"]);
    github.install("octocat", "octocat/app");
    setSystemTime(Date.now() + 45 * minute);
    // GitHub refuses the whole token, and the next try asks again which repositories the app reaches.
    await apps.vmTokens("vm1", ["octocat/app", "octocat/web"]);
    const { tokens, missing } = await apps.vmTokens("vm1", ["octocat/app", "octocat/web"]);
    expect([tokens.map(({ token }) => github.covers(token)), missing]).toEqual([[["octocat/app"]], ["octocat/web"]]);
    github.state.apps.clear();
    await apps.check([]);
    expect(apps.list()[0]).toMatchObject({ installed: false, error: expect.stringContaining("does not know this app") });
  });
});

test("VM Bridge reads repositories with a token that cannot write", async () => {
  await installed("octocat", "octocat/app");
  const token = await apps.readToken("octocat/app");
  expect(github.state.tokens.get(token!)?.permissions).toEqual({ contents: "read", pull_requests: "read", metadata: "read" });
  expect(await apps.readToken("octocat/app")).toBe(token!);
  expect(await apps.readToken("octocat/other")).toBeUndefined();
  expect(await apps.repositories()).toEqual(["octocat/app"]);
});
