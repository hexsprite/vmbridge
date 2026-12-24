// Grok Build in a terminal on a VM, for `vmbridge grok` (see terminal-programs.ts).
import { portableGrokSettings } from "@vmbridge/contracts";
import { checkoutOf } from "./opencode.ts";
import { quote, root } from "./runtime.ts";
import type { TerminalProgram } from "./terminal-programs.ts";

const version = "1.0.116";
/** Of the compressed downloads. xAI publishes none. */
const sha256 = {
  x86_64: "042653b4480e9f43e7de448e0fb79a10c720dd85109c316ff7202fb6f5b77861",
  aarch64: "022c2aa1f02922cdb19cb2cfbc39830bb6fae21c3e53147cb4bffb08f22d86ce",
};
const app = `${root}/grok-cli`;
/** Grok's config folder on the VM: its settings, conversations and what signing in there saves. */
const config = `${root}/grok`;
/** Defaults for every Grok on the VM. Grok deletes the same file from its config folder. */
const defaults = "/etc/grok/managed_config.toml";

/**
 * Grok is one program that needs nothing else. Setup does not install it, as most VMs never run it. Two launches at once
 * wait for one download. One that is there is read into memory meanwhile, as a VM that was stopped has to read it from
 * its disk before it starts.
 */
const install = `installed() { [ "$(cat ${app}/vmbridge-version 2>/dev/null)" = ${version} ]; }
if installed; then cat ${app}/grok >/dev/null 2>&1 & exit 0; fi
(
  command -v flock >/dev/null && flock 9
  if installed; then exit 0; fi
  case "$(uname -m)" in x86_64) arch=x86_64 sum=${sha256.x86_64} ;; aarch64|arm64) arch=aarch64 sum=${sha256.aarch64} ;; *) echo "Grok Build has no build for $(uname -m)." >&2; exit 1 ;; esac
  new="$(mktemp -d ${app}.XXXXXX)"
  trap 'rm -rf "$new"' EXIT
  url="https://x.ai/cli/grok-${version}-linux-$arch.gz"
  if command -v curl >/dev/null; then curl -fsSL "$url"; else wget -qO- "$url"; fi > "$new/grok.gz"
  [ "$(sha256sum < "$new/grok.gz" | cut -d ' ' -f 1)" = "$sum" ] || { echo "The download of Grok Build is not the file VM Bridge expects." >&2; exit 1; }
  gunzip "$new/grok.gz"
  chmod 755 "$new/grok"
  printf %s ${version} > "$new/vmbridge-version"
  rm -rf ${app}
  mv "$new" ${app}
) 9>${app}.lock`;

/** A settings file for Grok. JSON's way to write text, numbers and on or off is also TOML's. */
export const toml = (tables: Record<string, unknown>) =>
  Object.entries(tables)
    .map(([name, table]) => `[${name}]\n${Object.entries(table as object).map(([key, value]) => `${key} = ${JSON.stringify(value)}\n`).join("")}`)
    .join("\n");

export const grok: TerminalProgram = {
  kind: "grok",
  label: "Grok Build",
  install,
  portable: portableGrokSettings,
  files: (settings) => ({ "settings.toml": `# VM Bridge writes this from the settings on your computer. What you set in Grok on this VM wins.\n${toml(settings)}` }),
  /**
   * The user asked for this repository on this VM, so Grok need not ask whether to trust it. It goes by the checkout a
   * worktree belongs to. The user's own instructions are the ones Codex gets on a VM. Skills come from a folder Grok
   * reads as well. Only root can write the defaults, and without them Grok still starts. Every launch shares these
   * files, so two at once take turns. Grok cannot read a trust file that names a checkout twice.
   */
  prepare(worktree, folder) {
    const trusted = quote(`[folders.${JSON.stringify(checkoutOf(worktree))}]`);
    const settings = quote(`${folder}/settings.toml`);
    return `mkdir -p ${config}
(
  command -v flock >/dev/null && flock 9
  [ -e ${config}/AGENTS.md ] || ln -sfn "$CODEX_HOME/AGENTS.md" ${config}/AGENTS.md
  grep -qsxF ${trusted} ${config}/trusted_folders.toml || printf '\\n%s\\ntrusted = true\\ndecided_at = %s\\n' ${trusted} "$(date +%s)" >> ${config}/trusted_folders.toml
  if ! cmp -s ${settings} ${defaults}; then
    as_root() { if [ "$(id -u)" = 0 ]; then "$@"; else sudo -n "$@"; fi; }
    (umask 022; as_root mkdir -p ${defaults.slice(0, defaults.lastIndexOf("/"))} && as_root install -m 644 ${settings} ${defaults}) >&2 || echo "Grok Build starts without the user's settings." >&2
  fi
) 9>${config}.lock`;
  },
  /**
   * It goes on with the worktree's last conversation when there is one: a folder with `updates.jsonl` in it, which
   * comes with the first prompt. Without one, `--continue` ends with an error. A path too long for a folder's name is in
   * a `.cwd` file there. Hooks for Claude Code on the VM are not for Grok. Without a key it shows a code to sign in
   * with, as the user's browser is on another machine.
   */
  start: (worktree, _folder, ready) => `export GROK_HOME=${config} GROK_DISABLE_AUTOUPDATER=1 GROK_TELEMETRY_ENABLED=false GROK_CLAUDE_HOOKS_ENABLED=false GROK_LOGIN_DEVICE_FLOW=1
conversations=${quote(`${config}/sessions/${encodeURIComponent(worktree)}`)}
for cwd in ${config}/sessions/*/.cwd; do
  if [ "$(cat "$cwd" 2>/dev/null)" = ${quote(worktree)} ]; then conversations="\${cwd%/.cwd}"; fi
done
for log in "$conversations"/*/updates.jsonl; do
  if [ -e "$log" ]; then set -- --continue; fi
done
${ready}
exec ${app}/grok "$@"`,
  redraw: "SIGWINCH",
  quitLetters: ["c", "d", "q"],
  /**
   * Grok logs its turns in `events.jsonl` of each session it has open. A turn waits while it asks the user a question. A
   * permission question counts as work: the log looks the same while Grok decides on its own whether to ask. Its
   * commands, and those the user types after `!`, run with TERM=dumb, also in the background, while MCP servers get the
   * terminal's own. One that runs as another user, as with sudo, does not say. Helpers note when they are done. Before it
   * has a session, it shows a screen that waits for the user. Anything not known here counts as work.
   */
  idle: `(pid) => {
  const command = ({ id }) => { const set = environment(proc, id); return !set.length || set.includes("TERM=dumb"); };
  if (children(pid).some(command)) return false;
  const parse = (text) => { try { return JSON.parse(text); } catch { return null; } };
  const groups = "${config}/sessions";
  const open = parse(read("${config}/active_sessions.json") || "[]");
  return open !== null && open.filter((session) => String(session.pid) === pid).every((session) => {
    const group = list(groups).find((name) => fs.existsSync(groups + "/" + name + "/" + session.session_id));
    if (!group) return false;
    const folder = groups + "/" + group + "/" + session.session_id;
    let turn = false, asks = false;
    for (const event of read(folder + "/events.jsonl").split("\\n").map(parse)) {
      if (!event || event.type === "phase_changed") continue;
      if (event.type === "turn_started" || event.type === "turn_ended") turn = event.type === "turn_started";
      asks = event.type === "permission_resolved" && event.tool_name === "ask_user_question";
    }
    const helpers = list(folder + "/subagents").map((name) => parse(read(folder + "/subagents/" + name + "/meta.json")));
    // One from before it was opened ended with the Grok that ran it.
    return !(turn && !asks) && helpers.every((helper) => helper && (helper.status !== "running" || helper.started_at <= session.opened_at));
  });
}`,
  lastPrompt: `(worktree) => lastEntry("${config}/sessions/" + encodeURIComponent(worktree) + "/prompt_history.jsonl", (entry) => !entry.is_bash && entry.prompt)`,
};
