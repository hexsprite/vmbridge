// `vmbridge codex`: the user's own Codex app, on the Codex server VM Bridge runs on a VM.
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { codexRelay } from "./codex-relay.ts";
import type { TerminalAgent } from "./launch.ts";

/**
 * The settings of this computer's config.toml that mean the same on any machine. Nothing here can hold a secret or name
 * a file, a command or a server.
 */
const portable = [
  "model",
  "model_reasoning_effort",
  "model_reasoning_summary",
  "model_verbosity",
  "service_tier",
  "personality",
  "web_search",
  "approval_policy",
  "sandbox_mode",
] as const;

/**
 * The portable settings in a config.toml. The relay sends them with each thread the app starts, so the VM's config.toml,
 * which T3's threads share, stays as it is.
 */
export function portableSettings(toml: string) {
  const config = Bun.TOML.parse(toml) as Record<string, unknown>;
  const settings: Record<string, string> = {};
  for (const name of portable) {
    const value = config[name];
    // Another provider's model means nothing to the VM's sign-in.
    if (typeof value !== "string" || (name === "model" && (config.model_provider ?? "openai") !== "openai")) continue;
    settings[name] = value;
  }
  return settings;
}

function localSettings() {
  try {
    return portableSettings(readFileSync(join(process.env.CODEX_HOME || join(homedir(), ".codex"), "config.toml"), "utf8"));
  } catch {
    // There is none, or Codex's app will say what is wrong with it.
    return {};
  }
}

/** Codex's app, recent enough to work on another machine. OpenAI calls that experimental, so it asks the app itself. */
async function checkCodex() {
  const found = Bun.which("codex");
  if (!found) throw new Error("Codex is not installed. Install it with `npm install -g @openai/codex`, then run this again.");
  const ask = (option: string) => Bun.spawn([found, option], { stdout: "pipe", stderr: "ignore" }).stdout.text();
  if (!(await ask("--help")).includes("--remote-auth-token-env")) {
    throw new Error(`This is ${(await ask("--version")).trim() || "an unknown Codex"}, which cannot work on a VM. Update Codex, then run this again.`);
  }
}

const tokenVariable = "VMBRIDGE_CODEX_TOKEN";

/** The app's arguments that open the thread last prompted in a worktree. Anything but a thread's id could be an option. */
export function resumeArguments(sessionId: string | null | undefined) {
  if (!sessionId) return [];
  if (!/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(sessionId)) throw new Error("VM Bridge sent something that is not a Codex session.");
  return ["resume", sessionId];
}

export const codex: TerminalAgent = {
  kind: "codex",
  label: "Codex",
  prompt: "finished",
  check: checkCodex,
  async run({ ready, session, root, view }) {
    // Before the view closes, so the prompt is printed when this is refused.
    const resume = resumeArguments(ready.sessionId);
    const relay = codexRelay(new URL(ready.path, session.url), { password: ready.password, settings: localSettings(), directory: ready.directory });
    const { text } = view.close();
    try {
      const child = Bun.spawn(
        [
          "codex",
          ...resume,
          ...["--remote", relay.url, "--remote-auth-token-env", tokenVariable, "--cd", ready.directory],
          ...(text.trim() ? ["--", text] : []),
        ],
        { cwd: root, env: { ...process.env, [tokenVariable]: relay.token }, stdio: ["inherit", "inherit", "inherit"] },
      );
      return await child.exited;
    } finally {
      relay.stop();
    }
  },
};
