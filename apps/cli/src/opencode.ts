// `vmbridge opencode` and `vmbridge login`: OpenCode on one of VM Bridge's VMs, in a new worktree of this repository.
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import type { OpenCodeLaunchEvent, OpenCodeWorktrees } from "@vmbridge/contracts";
import { databasePath, dataDir, pairThisMachine, tokenExchange } from "@vmbridge/server";
import { launchView, type LaunchView } from "./launch-view.ts";
import { sidebarConfig } from "./opencode-sidebar.ts";
import { localAddress } from "./process.ts";
import { pickWorktree, worktreeList } from "./worktree-picker.ts";

interface SignIn {
  url: string;
  token: string;
  /** Paired from this machine's own data folder, so it can pair again on its own. */
  local: boolean;
  /** From VMBRIDGE_URL and VMBRIDGE_TOKEN, so nothing is saved here. */
  given?: boolean;
}

const signInPath = () => join(dataDir(), "cli.json");

export function savedSignIn(): SignIn | null {
  try {
    const { url, token, local } = JSON.parse(readFileSync(signInPath(), "utf8")) as Partial<SignIn>;
    if (typeof token !== "string") return null;
    // Older versions saved a local address too, which was wrong for any port but the default one.
    if (local === true) return { url: localAddress(), token, local };
    return typeof url === "string" ? { url, token, local: false } : null;
  } catch {
    return null;
  }
}

/** A local sign-in is saved without its address, which can change at every start. */
function save({ url, token, local }: SignIn) {
  mkdirSync(dataDir(), { recursive: true, mode: 0o700 });
  writeFileSync(signInPath(), JSON.stringify(local ? { token, local } : { url, token, local }), { mode: 0o600 });
}

/** The sign-in in the environment, for a CI job, whose disk starts empty. */
function givenSignIn(): SignIn | null {
  const { VMBRIDGE_URL: address, VMBRIDGE_TOKEN: token } = process.env;
  if (!address && !token) return null;
  if (!address || !token) throw new Error(`${address ? "VMBRIDGE_URL" : "VMBRIDGE_TOKEN"} is set without ${address ? "VMBRIDGE_TOKEN" : "VMBRIDGE_URL"}. Set both, or neither.`);
  const url = URL.parse(address);
  if (!url || !/^https?:$/.test(url.protocol)) throw new Error("VMBRIDGE_URL must be VM Bridge's address, such as https://bridge.example.com.");
  return { url: url.origin, token: token.trim(), local: false, given: true };
}

/**
 * The sign-in in the environment, or else the saved one. On the machine VM Bridge runs on, the CLI pairs itself the first
 * time; elsewhere it needs `login`.
 */
export function signIn(): SignIn {
  const existing = givenSignIn() ?? savedSignIn();
  if (existing) return existing;
  if (!existsSync(databasePath())) {
    throw new Error("Sign in to VM Bridge first with `vmbridge login <pairing link>`. Make the link in the dashboard, under Devices.");
  }
  const paired = { url: localAddress(), token: pairThisMachine(`Terminal on ${hostname()}`), local: true };
  save(paired);
  return paired;
}

export async function login(link: string | undefined) {
  if (!link) throw new Error("Usage: vmbridge login <pairing link>. Make the link in the dashboard, under Devices.");
  let url: URL;
  try {
    url = new URL(link);
  } catch {
    throw new Error("That is not a link.");
  }
  const token = new URLSearchParams(url.hash.slice(1)).get("token");
  if (!token) throw new Error("That is not a pairing link: it has no #token=.");
  const response = await fetch(new URL("/oauth/token", url.origin), {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: tokenExchange.grant,
      subject_token_type: tokenExchange.subject,
      requested_token_type: tokenExchange.requested,
      subject_token: token,
    }),
  }).catch(() => null);
  if (!response) throw new Error(`Could not reach VM Bridge at ${url.origin}.`);
  if (!response.ok) throw new Error("VM Bridge did not take that link. Each link works once, for 15 minutes, so make a new one.");
  const { access_token } = (await response.json()) as { access_token: string };
  save({ url: url.origin, token: access_token, local: false });
  console.log(`Signed in to VM Bridge at ${url.origin}.`);
}

/** Prints a token for the `vb` commands on VMs alone, for a CI job to have in VMBRIDGE_TOKEN. `name` is its name under Devices. */
export async function makeToken(name: string | undefined) {
  if (!name) throw new Error("Name the token, such as `vb token ci`.");
  const { session, response } = await ask("/api/vmbridge/tokens", { method: "POST", body: JSON.stringify({ name }) });
  const { token } = (await response.json()) as { token: string };
  // Alone on stdout, so it can be piped into a CI service's own command for saving secrets.
  console.log(token);
  console.error(`It works for vb ls, new, wake, sleep, rm and exec, with VMBRIDGE_URL set to an address that reaches ${session.url}.\nIt is shown only now. Remove it under Settings > Devices.`);
}

export function git(args: string[], cwd?: string) {
  const result = Bun.spawnSync(["git", ...args], { cwd, stderr: "pipe" });
  return result.success ? result.stdout.toString().trim() : null;
}

/** OpenCode 2's terminal app, which speaks to the OpenCode servers VM Bridge runs. */
function checkOpenCode() {
  const found = Bun.which("opencode");
  const version = found ? Bun.spawnSync([found, "--version"], { stderr: "pipe" }).stdout.toString().trim() : "";
  if (!/^opencode v2\./.test(version)) {
    throw new Error(`${found ? `This is ${version || "an unknown OpenCode"}, and VM Bridge needs OpenCode 2` : "OpenCode is not installed"}. Install it with \`npm install -g @opencode/cli\`, then run this again.`);
  }
  return found!;
}

/** VM Bridge refused a request, in its own words when it gave any. `running` is what a VM still runs, when that is why. */
export class Refused extends Error {
  constructor(
    message: string,
    readonly running: string[] = [],
  ) {
    super(message);
  }
}

async function refusal(response: Response, url: string) {
  const answer = (await response.json().catch(() => null)) as { error?: string; message?: string; running?: string[] } | null;
  if (answer?.error === "unsupported_bridge_route") return new Refused(`VM Bridge at ${url} is too old for this command. Update it first.`);
  return new Refused(answer?.message ?? answer?.error ?? `VM Bridge answered ${response.status}.`, answer?.running);
}

/**
 * Sends a request to VM Bridge with the saved sign-in. When VM Bridge has signed this terminal out, one on the VM Bridge
 * machine pairs again on its own; elsewhere the user has to sign in again.
 */
export async function ask(path: string, init: RequestInit) {
  const send = (signIn: SignIn) =>
    fetch(new URL(path, signIn.url), {
      ...init,
      headers: { authorization: `Bearer ${signIn.token}`, "content-type": "application/json" },
    }).catch(() => {
      throw new Error(`Could not reach VM Bridge at ${signIn.url}. Is it running?`);
    });
  let session = signIn();
  let response = await send(session);
  if (response.status === 401 && session.given) {
    throw new Error("VM Bridge did not accept VMBRIDGE_TOKEN. It was removed under Devices, or went unused for 30 days. Make a new one with `vb token ci`.");
  }
  if (response.status === 401) {
    rmSync(signInPath(), { force: true });
    if (!session.local) throw new Error("VM Bridge signed this terminal out. Sign in again with `vmbridge login <pairing link>`.");
    session = signIn();
    response = await send(session);
  }
  if (!response.ok) throw await refusal(response, session.url);
  return { session, response };
}

/** This repository's folder, its `origin` and its branch. */
export function repository() {
  const root = git(["rev-parse", "--show-toplevel"]);
  if (!root) throw new Error("Run this inside a git repository.");
  const remote = git(["remote", "get-url", "origin"], root);
  if (!remote) throw new Error("This repository has no `origin` remote, so a VM cannot clone it.");
  return { root, remote, branch: git(["branch", "--show-current"], root) || null };
}

/** Reads the launch's JSON lines as they come and shows each on `view`. Answers the ready event. */
async function follow(response: Response, view: LaunchView) {
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    for await (const chunk of response.body!) {
      buffer += decoder.decode(chunk, { stream: true });
      for (let end = buffer.indexOf("\n"); end >= 0; end = buffer.indexOf("\n")) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 1);
        if (!line) continue;
        const event = JSON.parse(line) as OpenCodeLaunchEvent;
        if ("error" in event) throw new Error(event.error);
        if ("ready" in event) {
          view.ready(event.ready);
          return event.ready;
        }
        view.update(event);
      }
    }
    throw new Error("VM Bridge stopped answering before OpenCode was ready.");
  } catch (error) {
    view.fail();
    throw error;
  }
}

/**
 * Finds or adds this repository's project, has VM Bridge make a worktree on one of its VMs and start OpenCode there,
 * then opens OpenCode's terminal app on it. The worktree starts from the current branch when origin has it.
 */
export async function openCode(options: { branch?: string }) {
  const { root, remote, branch } = repository();
  await open(root, { remote, branch: options.branch ?? branch, resume: null });
}

/**
 * Opens one of this repository's worktrees again, in the OpenCode session last prompted there: the one named, or one
 * picked from those VM Bridge noted, last used first. Listing wakes no VM.
 */
export async function resumeOpenCode(name: string | undefined) {
  const { root, remote } = repository();
  if (!name) {
    const { response } = await ask(`/api/vmbridge/opencode?${new URLSearchParams({ remote })}`, { method: "GET" });
    const { project, worktrees } = (await response.json()) as OpenCodeWorktrees;
    if (!project || worktrees.length === 0) {
      return console.log(`No worktrees of ${project ?? "this repository"} to open again. Start one with \`vb opencode\`.`);
    }
    if (!process.stdin.isTTY || !process.stdout.isTTY) return console.log(worktreeList(project, worktrees, Date.now()).join("\n"));
    const picked = await pickWorktree(project, worktrees);
    if (!picked) return;
    name = picked;
  }
  await open(root, { remote, branch: null, resume: name });
}

/** Launches OpenCode on a VM as `body` asks, runs its terminal app here, then tidies the worktree up. */
async function open(root: string, body: { remote: string; branch: string | null; resume: string | null }) {
  const opencode = checkOpenCode();
  const { session, response } = await ask("/api/vmbridge/opencode", { method: "POST", body: JSON.stringify(body) });
  // The steps every launch ends with, shown as waiting until they start. They match the server's step names.
  const ready = await follow(response, launchView(process.stdout, body.resume ? ["Starting OpenCode"] : ["Making a worktree", "Starting OpenCode"]));

  // OpenCode runs here, in this repository's folder. The VM has no such folder, so OpenCode works in the worktree.
  const args = [opencode, "--server", new URL(ready.path, session.url).toString()];
  if (ready.sessionId) args.push("--session", ready.sessionId);
  const child = Bun.spawn(args, {
    cwd: root,
    env: {
      ...process.env,
      OPENCODE_PASSWORD: ready.password,
      OPENCODE_CLI_CONFIG_CONTENT: sidebarConfig({
        repository: ready.project,
        repositoryUrl: ready.repositoryUrl ?? null,
        vm: ready.provider ? `${ready.vm} (${ready.provider})` : ready.vm,
        status: new URL(`${ready.path}/vmbridge/status`, session.url).toString(),
      }),
    },
    stdio: ["inherit", "inherit", "inherit"],
  });
  // Ctrl+C belongs to OpenCode. This process stays to tidy up after it.
  const ignore = () => {};
  process.on("SIGINT", ignore);
  process.exitCode = await child.exited;
  process.off("SIGINT", ignore);

  // VM Bridge answers at once and removes the worktree in the background, unless it holds work.
  await fetch(new URL("/api/vmbridge/opencode", session.url), {
    method: "DELETE",
    headers: { authorization: `Bearer ${session.token}`, "content-type": "application/json" },
    body: JSON.stringify({ projectId: ready.projectId, vmId: ready.vmId, name: ready.name }),
    signal: AbortSignal.timeout(5_000),
  }).catch(() => {});
  console.log(`Cleaning up ${ready.branch} in the background. If it has work, \`vb opencode resume ${ready.name}\` opens it again.`);
}
