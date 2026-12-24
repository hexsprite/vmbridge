import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { GitHubAppForm, GitHubAppInfo, Overview } from "@vmbridge/contracts";
import { fakeGitHub } from "../../server/test/fake-github.ts";
import { localBridge, until } from "./local-bridge.ts";

const realFetch = globalThis.fetch;
const github = fakeGitHub();
let bridge: Awaited<ReturnType<typeof localBridge>>;
let repository: string;
beforeAll(async () => {
  globalThis.fetch = github.fetch(realFetch);
  const url = "https://github.com/octocat/app.git";
  bridge = await localBridge({ github: (dir) => ({ [url]: join(dir, "origin.git") }) });
  repository = join(bridge.dir, "app");
  const git = (cwd: string, ...args: string[]) => {
    const { success, stderr } = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@t", "-c", "init.defaultBranch=main", ...args], { cwd, stderr: "pipe" });
    if (!success) throw new Error(stderr.toString());
  };
  git(bridge.dir, "init", "--quiet", "--bare", "origin.git");
  git(bridge.dir, "clone", "--quiet", "origin.git", "app");
  git(repository, "commit", "--quiet", "--allow-empty", "-m", "first");
  git(repository, "push", "--quiet", "origin", "HEAD:main");
  git(repository, "remote", "set-url", "origin", url);
}, 60_000);
afterAll(async () => {
  globalThis.fetch = realFetch;
  await bridge.stop();
}, 60_000);

const send = async <T>(path: string, body: object, method?: string) => (await (await bridge.dashboard(path, body, method)).json()) as T;

/** What git on a VM signs in to GitHub with for an address, as `vb exec` finds it there. */
async function password(address: string, ...where: string[]) {
  const ask = `printf 'url=%s\\n\\n' '${address}' | git -c include.path=/workspace/.vmbridge/gitconfig credential fill 2>/dev/null`;
  return /^password=(.*)$/m.exec((await bridge.vb(["exec", ...where, "--", "sh", "-c", ask], repository)).out)?.[1];
}

test("an app made from the dashboard gives each VM a token for its own repositories, also one made for a single command", async () => {
  const form = await send<GitHubAppForm>("/github/apps/start", {});
  // GitHub sends the browser back to the address it came from.
  expect(JSON.parse(form.manifest).redirect_url).toBe(`${bridge.origin()}/dashboard`);
  const wrong = await bridge.dashboard("/github/apps", { code: github.create(), state: "guessed" });
  expect([wrong.status, await wrong.json()]).toEqual([400, { error: expect.stringContaining("not started from this VM Bridge") }]);
  const app = await send<GitHubAppInfo>("/github/apps", { code: github.create(), state: new URL(form.action).searchParams.get("state") });
  expect(app.installed).toBe(false);
  github.install("octocat", "octocat/app", "octocat/private");
  expect(await send<GitHubAppInfo[]>("/github/apps/check", {})).toMatchObject([{ id: app.id, installed: true }]);

  const token = await password("https://github.com/octocat/app");
  expect(github.covers(token!)).toEqual(["octocat/app"]);
  expect(await password("https://github.com/someone/else")).toBeUndefined();
  const temporary = await password("https://github.com/octocat/app", "--rm");
  expect(temporary).not.toBe(token!);
  expect(github.state.tokens.get(temporary!)?.repositories).toEqual(["octocat/app"]);
  // Its VM is gone, and so is its token.
  await until(() => github.covers(temporary!) === null);

  const cookie = (await fetch(`${bridge.origin()}/admin/api/login`, { method: "POST", headers: { origin: bridge.origin(), "content-type": "application/json" }, body: JSON.stringify({ key: "correct horse battery" }) })).headers.get("set-cookie")!.split(";")[0]!;
  const read = async <T>(path: string) => (await (await fetch(`${bridge.origin()}/admin/api${path}`, { headers: { cookie } })).json()) as T;
  const overview = await read<Overview>("/overview");
  expect(overview.githubAccess).toEqual([{ repo: "octocat/app", access: "app" }]);
  expect(JSON.stringify(overview)).not.toMatch(/PRIVATE KEY|ghs_/);

  const vm = overview.vms.find(({ projects }) => projects.length)!;
  await send(`/github/apps/${app.id}`, {}, "DELETE");
  // Without a saved token either, the VM is left with none.
  await until(() => !existsSync(join(bridge.vms.home(vm.sandboxId!), "workspace/.vmbridge/git-credentials")));
  expect(JSON.stringify(await read("/access"))).toContain(`"secret-removed","subject":"GitHub App ${app.name}"`);
}, 60_000);
