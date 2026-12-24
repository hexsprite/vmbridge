// This terminal's sign-in to VM Bridge, for the commands that ask it for something.
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { databasePath, dataDir } from "@vmbridge/server/local";
import { localAddress } from "./process.ts";

export interface SignIn {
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
function save(signIn: SignIn) {
  const { url, token, local } = signIn;
  mkdirSync(dataDir(), { recursive: true, mode: 0o700 });
  writeFileSync(signInPath(), JSON.stringify(local ? { token, local } : { url, token, local }), { mode: 0o600 });
  return signIn;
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
export async function signIn(): Promise<SignIn> {
  const existing = givenSignIn() ?? savedSignIn();
  if (existing) return existing;
  if (!existsSync(databasePath())) {
    throw new Error("Sign in to VM Bridge first with `vmbridge login <pairing link>`. Make the link in the dashboard, under Devices.");
  }
  const { pairThisMachine } = await import("@vmbridge/server");
  // Another request may have signed in while that loaded. A second sign-in would be a second device in the dashboard.
  const meanwhile = savedSignIn();
  if (meanwhile) return meanwhile;
  return save({ url: localAddress(), token: pairThisMachine(`Terminal on ${hostname()}`), local: true });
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
  const { tokenExchange } = await import("@vmbridge/server");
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
  let session = await signIn();
  let response = await send(session);
  if (response.status === 401 && session.given) {
    throw new Error("VM Bridge did not accept VMBRIDGE_TOKEN. It was removed under Devices, or went unused for 30 days. Make a new one with `vb token ci`.");
  }
  if (response.status === 401) {
    // Unless another request has signed in again already.
    if (savedSignIn()?.token === session.token) rmSync(signInPath(), { force: true });
    if (!session.local) throw new Error("VM Bridge signed this terminal out. Sign in again with `vmbridge login <pairing link>`.");
    session = await signIn();
    response = await send(session);
  }
  if (!response.ok) throw await refusal(response, session.url);
  return { session, response };
}
