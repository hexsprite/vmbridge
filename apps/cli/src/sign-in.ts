// This terminal's sign-in to VM Bridge, for the commands that open an agent on a VM.
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { databasePath, dataDir, defaultPort } from "@vmbridge/server/local";

export interface SignIn {
  url: string;
  token: string;
  /** Paired from this machine's own data folder, so it can pair again on its own. */
  local: boolean;
}

const signInPath = () => join(dataDir(), "cli.json");

export function savedSignIn(): SignIn | null {
  try {
    const value = JSON.parse(readFileSync(signInPath(), "utf8")) as Partial<SignIn>;
    return typeof value.url === "string" && typeof value.token === "string" ? { url: value.url, token: value.token, local: value.local === true } : null;
  } catch {
    return null;
  }
}

function save(signIn: SignIn) {
  mkdirSync(dataDir(), { recursive: true, mode: 0o700 });
  writeFileSync(signInPath(), JSON.stringify(signIn), { mode: 0o600 });
  return signIn;
}

/** The saved sign-in. On the machine VM Bridge runs on, the CLI pairs itself the first time; elsewhere it needs `login`. */
export async function signIn(): Promise<SignIn> {
  const existing = savedSignIn();
  if (existing) return existing;
  if (!existsSync(databasePath())) {
    throw new Error("Sign in to VM Bridge first with `vmbridge login <pairing link>`. Make the link in the dashboard, under Devices.");
  }
  const { pairThisMachine } = await import("@vmbridge/server");
  // Another request may have signed in while that loaded. A second sign-in would be a second device in the dashboard.
  const meanwhile = savedSignIn();
  if (meanwhile) return meanwhile;
  return save({ url: `http://127.0.0.1:${defaultPort}`, token: pairThisMachine(`Terminal on ${hostname()}`), local: true });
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
  if (response.status === 401) {
    // Unless another request has signed in again already.
    if (savedSignIn()?.token === session.token) rmSync(signInPath(), { force: true });
    if (!session.local) throw new Error("VM Bridge signed this terminal out. Sign in again with `vmbridge login <pairing link>`.");
    session = await signIn();
    response = await send(session);
  }
  if (!response.ok) throw new Error(`VM Bridge answered ${response.status}.`);
  return { session, response };
}
