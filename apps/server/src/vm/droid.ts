// Factory's Droid in a terminal on a VM, for `vmbridge droid` (see terminal-programs.ts).
import { dirname } from "node:path";
import { portableDroidSettings } from "@vmbridge/contracts";
import { editJson } from "./edit-json.ts";
import { quote, root } from "./runtime.ts";
import type { TerminalProgram } from "./terminal-programs.ts";

const version = "1.41.0";
/** Of Factory's downloads, by the name of their folder. */
const sha256 = {
  x64: "d517d3674e0e20248f17dfc5fc1afd6cc7ef8b7c98e09c72143215c99eb5d759",
  "x64-baseline": "efb7a1b32cef808e438347c45ee8884c6013be37434e256240dc029d12995afa",
  arm64: "aedd569cdb8e62cf7e7621044b14ff2f693565b0114076ec365284695d81934c",
};
const app = `${root}/droid-cli`;
/** What Droid takes for the user's home folder, where it looks for `.factory` and `.agents`. */
const home = `${root}/droid`;
/** Its settings, conversations and what signing in there saves. */
const config = `${home}/.factory`;
/** What the user asked in a worktree, which stays when the worktree's folder goes. */
const askedIn = (worktree: string) => `${home}/asked/${worktree.split("/").slice(-2).join("/")}`;
/** In one of Droid's conversations, once the user asked something. A new one has a line about itself only. */
const message = '"type":"message"';
/** In the first line of a helper's conversation. It names the one that called it. */
const caller = '"callingSessionId"';

/**
 * Droid is one program that needs nothing else. Setup does not install it, as most VMs never run it. Two launches at once
 * wait for one download. One that is there is read into memory meanwhile, as a VM that was stopped has to read it from
 * its disk before it starts. Older processors, without AVX2, need a build of their own.
 */
const install = `installed() { [ "$(cat ${app}/vmbridge-version 2>/dev/null)" = ${version} ]; }
if installed; then cat ${app}/droid >/dev/null 2>&1 & exit 0; fi
(
  command -v flock >/dev/null && flock 9
  if installed; then exit 0; fi
  case "$(uname -m)" in
    x86_64) if grep -qw avx2 /proc/cpuinfo; then arch=x64 sum=${sha256.x64}; else arch=x64-baseline sum=${sha256["x64-baseline"]}; fi ;;
    aarch64|arm64) arch=arm64 sum=${sha256.arm64} ;;
    *) echo "Droid has no build for $(uname -m)." >&2; exit 1 ;;
  esac
  new="$(mktemp -d ${app}.XXXXXX)"
  trap 'rm -rf "$new"' EXIT
  url="https://downloads.factory.ai/factory-cli/releases/${version}/linux/$arch/droid"
  if command -v curl >/dev/null; then curl -fsSL "$url"; else wget -qO- "$url"; fi > "$new/droid"
  [ "$(sha256sum < "$new/droid" | cut -d ' ' -f 1)" = "$sum" ] || { echo "The download of Droid is not the file VM Bridge expects." >&2; exit 1; }
  chmod 755 "$new/droid"
  printf %s ${version} > "$new/vmbridge-version"
  rm -rf ${app}
  mv "$new" ${app}
) 9>${app}.lock`;

/**
 * Lays the settings a user's computer sent over the VM's, only what changed there since they were last sent, so what the
 * user set in Droid on the VM stays. It also trusts the folder the repository's worktrees are in: the user asked for this
 * repository on this VM, and Droid runs no hooks before a folder is trusted. The logo's animation would hold up each start.
 */
export const settingsScript = editJson(`const [sent, last, worktrees] = args;
const mine = json(sent);
const before = json(last);
const changed = changedSince(before, mine);
for (const key of changed) {
  if (!["sessionDefaultSettings", "telemetry"].includes(key)) state[key] = mine[key];
  else for (const name of changedSince(before[key] ?? {}, mine[key] ?? {})) state[key] = { ...state[key], [name]: mine[key]?.[name] };
}
const trusted = state.trustedFolders?.[worktrees];
if (!trusted) state.trustedFolders = { ...state.trustedFolders, [worktrees]: { trustedAt: new Date().toISOString() } };
const animated = state.logoAnimation === undefined;
if (animated) state.logoAnimation = "off";
if (changed.length || !trusted || animated) save();
if (changed.length) replace(last, mine);`);

/**
 * Writes what Droid gets with `--settings`, which counts more than the settings on the VM: the hooks, and that Factory
 * gets no copy of the sessions or no telemetry, when the user said so. That must hold even if the VM's settings cannot be read.
 */
const runtimeScript = `const fs = require("fs");
const [sent, file, hooks] = process.argv.slice(1);
const { cloudSessionSync, telemetry } = JSON.parse(fs.readFileSync(sent, "utf8"));
const off = { ...(cloudSessionSync === false && { cloudSessionSync }), ...(telemetry?.enabled === false && { telemetry }) };
fs.writeFileSync(file, JSON.stringify({ hooks: JSON.parse(hooks), ...off }));`;

/**
 * Hooks that note whether Droid works or waits, and what the user asked. They come with this Droid only, beside those
 * the user or the repository has. Droid tells of a rest once it lasted a minute, however the turn ended. `Stop` says
 * less: it also runs while a helper goes on in the background, and not when the user stops a turn. Helpers start sessions
 * too, which name the one that called them. A hook that fails with a 2 would block Droid, and without the answer each
 * would show in the conversation.
 */
function hooks(worktree: string, folder: string) {
  const asked = askedIn(worktree);
  const note = (state: string) => `printf ${state} > ${quote(`${folder}/state`)}`;
  const hook = (command: string, matcher?: string) => [
    { matcher, hooks: [{ type: "command", command: `${command}; echo '{"suppressOutput":true}'; exit 0`, timeout: 10 }] },
  ];
  const prompt = `${note("busy")}
printf '%s\\n' "$transcript_path" > ${quote(`${asked}/conversation`)}
{ printf '{"timestamp":"%s","hook":' "$(date -u +%Y-%m-%dT%H:%M:%SZ)"; tr -d '\\n'; echo '}'; } >> ${quote(`${asked}/prompts.jsonl`)}`;
  return {
    SessionStart: hook(`grep -q '"calling_session_id"' || ${note("idle")}`, "startup|resume|clear"),
    UserPromptSubmit: hook(prompt),
    PreToolUse: hook(note("busy")),
    Notification: hook(note("idle"), "idle_prompt"),
  };
}

export const droid: TerminalProgram = {
  kind: "droid",
  label: "Droid",
  install,
  portable: portableDroidSettings,
  files: (settings) => ({ "settings.json": JSON.stringify(settings) }),
  // The user's own instructions are the ones Codex gets on a VM. Droid looks for the skills in the home folder it was given.
  prepare: (worktree, folder) => `mkdir -p ${config} ${quote(askedIn(worktree))}
[ -e ${config}/AGENTS.md ] || ln -sfn "$CODEX_HOME/AGENTS.md" ${config}/AGENTS.md
[ -e ${home}/.agents ] || ln -sfn "$HOME/.agents" ${home}/.agents
node -e ${quote(runtimeScript)} ${quote(`${folder}/settings.json`)} ${quote(`${folder}/runtime.json`)} ${quote(JSON.stringify(hooks(worktree, folder)))}
node -e ${quote(settingsScript)} ${config}/settings.json ${quote(`${folder}/settings.json`)} ${config}/vmbridge-settings.json ${quote(dirname(worktree))} >&2 || echo "Droid starts without the user's settings." >&2`,
  /**
   * It goes on with the conversation the user last asked something in. Not with `--last`, which ends with an error when
   * Droid has not listed that one yet, as an ID does when its conversation is gone. A hook noted which one. With hooks
   * off since then, a newer one the user asked something in counts, but never a helper's. Droid names the file after the
   * ID. Without a key it shows a code to sign in with.
   */
  start: (worktree, folder, ready) => `export FACTORY_HOME_OVERRIDE=${home} FACTORY_DROID_AUTO_UPDATE_ENABLED=false
rm -f ${quote(`${folder}/state`)}
noted="$(cat ${quote(`${askedIn(worktree)}/conversation`)} 2>/dev/null)"
while read -r conversation; do
  if [ "$conversation" = "$noted" ] || { grep -q '${message}' "$conversation" && ! head -n 1 "$conversation" | grep -q '${caller}'; }; then
    set -- --resume "$(basename "$conversation" .jsonl)"
    break
  fi
done < <(ls -t "$noted" "${config}/sessions/\${PWD//\\//-}"/*.jsonl 2>/dev/null)
${ready}
exec ${app}/droid --settings ${quote(`${folder}/runtime.json`)} "$@"`,
  redraw: "SIGWINCH",
  quitLetters: ["c"],
  /**
   * A permission question counts as work. So does a command it left running, which it marks, unlike an MCP server. Before
   * the user signed in no hook runs, and there is no conversation either. One without a note means that hooks are off, so
   * nothing says whether it works.
   */
  idle: `(pid, folder) => {
  const command = ({ id }) => { const set = environment(proc, id); return !set.length || set.some((entry) => entry.startsWith("DROID_PROTECTED_PID=")); };
  if (children(pid).some(command)) return false;
  const state = read(folder + "/state");
  if (state) return state === "idle";
  try {
    const started = fs.statSync(folder + "/pid").mtimeMs;
    const conversations = "${config}/sessions/" + fs.readlinkSync(proc + "/" + pid + "/cwd").replaceAll("/", "-");
    return !list(conversations).some((name) => name.endsWith(".jsonl") && fs.statSync(conversations + "/" + name).mtimeMs > started);
  } catch {
    return false;
  }
}`,
  /** A repository or an organization can turn hooks off. A newer conversation the user asked something in then still counts. */
  lastPrompt: `(worktree) => {
  const asked = "${home}/asked/" + worktree.split("/").slice(-2).join("/");
  const noted = lastEntry(asked + "/prompts.jsonl", ({ hook }) => hook.prompt);
  const folder = "${config}/sessions/" + worktree.replaceAll("/", "-");
  const written = (path) => fs.statSync(path, { throwIfNoEntry: false })?.mtimeMs ?? 0;
  const at = Math.max(0, ...list(folder).filter((name) => name.endsWith(".jsonl")).map((name) => folder + "/" + name).filter((path) => {
    const log = read(path);
    return log.includes('${message}') && !log.split("\\n", 1)[0].includes('${caller}');
  }).map(written));
  if (noted && at <= Math.max(noted.at, written(read(asked + "/conversation").trim()))) return noted;
  return at ? { text: "", at } : null;
}`,
};
