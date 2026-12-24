import { publicMinLength } from "../auth/dashboard.ts";
import { base64Key, keyBytes, keyVariable, minPassphraseLength } from "../encryption.ts";
import { escapeHtml, htmlPage } from "../html-page.ts";

/** The Worker's bindings, as wrangler.jsonc and the Deploy to Cloudflare screen set them. */
export interface Env {
  BRIDGE: DurableObjectNamespace;
  ASSETS: WorkersFetcher;
  VMBRIDGE_PASSWORD?: string;
  VMBRIDGE_OPENCODE_DOMAIN?: string;
  VMBRIDGE_ENCRYPTION_KEY?: string;
}

export const passwordVariable = "VMBRIDGE_PASSWORD";
/** A Worker's dashboard is on the public internet from the first minute. */
export const minPasswordLength = publicMinLength;

/**
 * What is wrong with the Worker's secrets, in words for whoever deployed it, or an empty list when both are usable.
 * Cheap enough for every request: the key is only checked for shape, and stretched later, once, in the Durable Object.
 * Never includes the values.
 */
export function secretProblems(env: Env): string[] {
  const problems: string[] = [];
  const password = env.VMBRIDGE_PASSWORD ?? "";
  if (!password) problems.push(`${passwordVariable} is not set.`);
  else if (password.length < minPasswordLength) problems.push(`${passwordVariable} needs at least ${minPasswordLength} characters.`);
  const key = (env.VMBRIDGE_ENCRYPTION_KEY ?? "").trim();
  if (!key) problems.push(`${keyVariable} is not set.`);
  else if (key.length < minPassphraseLength && !base64Key(key)) {
    problems.push(`${keyVariable} must be a base64 ${keyBytes}-byte key or a passphrase of at least ${minPassphraseLength} characters.`);
  }
  return problems;
}

/** The only page a Worker serves until its secrets are set. Nothing on it is secret, and no API answers meanwhile. */
export function setupPage(problems: string[]): Response {
  const items = problems.map((problem) => `<li>${escapeHtml(problem)}</li>`).join("");
  return htmlPage(
    503,
    "VM Bridge needs setup",
    `<ul>${items}</ul>
<p>In the Cloudflare dashboard, open this Worker, then <strong>Settings</strong>, <strong>Variables and Secrets</strong>, and set these secrets:</p>
<ul>
<li><code>${passwordVariable}</code>: the dashboard password, at least ${minPasswordLength} characters.</li>
<li><code>${keyVariable}</code>: encrypts your saved keys and sign-ins. Use the output of <code>openssl rand -base64 32</code>, or a passphrase of at least ${minPassphraseLength} characters. Keep a copy: without it, saved keys cannot be read.</li>
</ul>
<p>Then reload this page.</p>`,
  );
}
