// Pi in a terminal on a VM, for `vmbridge pi` (see terminal-programs.ts).
import { portablePiSettings } from "@vmbridge/contracts";
import { editJson } from "./edit-json.ts";
import { quote, root } from "./runtime.ts";
import type { TerminalProgram } from "./terminal-programs.ts";

const version = "1.11.0";
const fdVersion = "10.5.2";
const rgVersion = "16.0.0";
const app = `${root}/pi-cli`;
/** Pi's config folder on the VM: its settings, conversations and what `/login` saves. */
const config = `${root}/pi`;

/**
 * Pi's own build, which brings its runtime: Pi from npm needs a newer Node than some VMs have. With it come the two
 * tools it would fetch at its first start, as it takes no Enter until it has them. Setup installs none of it, as most
 * VMs never run Pi. Two launches at once wait for one download. One that is there is read into memory meanwhile, as a VM
 * that was stopped has to read all of Pi from its disk before it starts.
 */
export const installPi = `installed() { [ "$(cat ${app}/vmbridge-version 2>/dev/null)" = ${version} ]; }
if installed; then cat ${app}/pi >/dev/null 2>&1 & exit 0; fi
(
  command -v flock >/dev/null && flock 9
  if installed; then exit 0; fi
  case "$(uname -m)" in x86_64) arch=x64 cpu=x86_64 ;; aarch64|arm64) arch=arm64 cpu=aarch64 ;; *) echo "Pi has no build for $(uname -m)." >&2; exit 1 ;; esac
  new="$(mktemp -d ${app}.XXXXXX)"
  trap 'rm -rf "$new"' EXIT
  release() {
    mkdir "$new/$1"
    if command -v curl >/dev/null; then curl -fsSL "https://github.com/$2"; else wget -qO- "https://github.com/$2"; fi | tar -xz -C "$new/$1" --strip-components=1
  }
  release pi "earendil-works/pi/releases/download/v${version}/pi-linux-$arch.tar.gz" & pids=($!)
  release fd "sharkdp/fd/releases/download/v${fdVersion}/fd-v${fdVersion}-$cpu-unknown-linux-musl.tar.gz" & pids+=($!)
  release rg "BurntSushi/ripgrep/releases/download/${rgVersion}/ripgrep-${rgVersion}-$cpu-unknown-linux-musl.tar.gz" & pids+=($!)
  for pid in "\${pids[@]}"; do wait "$pid"; done
  mkdir -p ${config}/bin
  mv -f "$new/fd/fd" "$new/rg/rg" ${config}/bin/
  printf %s ${version} > "$new/pi/vmbridge-version"
  rm -rf ${app}
  mv "$new/pi" ${app}
) 9>${app}.lock`;

/**
 * Lays the settings a user's computer sent over the VM's. Only what changed there since they were last sent, so what the
 * user set in Pi on the VM, such as a model for a provider only the VM has, stays.
 */
export const settingsScript = editJson(`const [sent, last] = args;
const { customThemes = {}, ...mine } = json(sent);
for (const [name, theme] of Object.entries(customThemes)) {
  const file = require("path").dirname(path) + "/themes/" + name + ".json";
  let same = false;
  try { same = JSON.stringify(json(file)) === JSON.stringify(theme); } catch {}
  // Every Pi on the VM reloads a theme that is written.
  if (!same) replace(file, theme);
}
const before = json(last);
const differs = (key) => JSON.stringify(mine[key]) !== JSON.stringify(before[key]);
const changed = [...new Set([...Object.keys(mine), ...Object.keys(before)])].filter(differs);
// A model belongs to its provider.
const model = ["defaultProvider", "defaultModel"];
for (const key of changed.some((key) => model.includes(key)) ? [...changed, ...model] : changed) state[key] = mine[key];
if (changed.length) replace(last, mine);
return changed.length > 0;`);

/** Notes in the worktree's folder whether Pi works or waits. Pi tells only its extensions. */
const extension = `import { writeFileSync } from "node:fs";
export default function (pi) {
  const note = (state) => () => {
    try {
      writeFileSync(process.env.VMBRIDGE_PI + "/state", state);
    } catch {}
  };
  pi.on("session_start", note("idle"));
  pi.on("agent_start", note("busy"));
  pi.on("agent_settled", note("idle"));
}
`;

export const pi: TerminalProgram = {
  kind: "pi",
  label: "Pi",
  install: installPi,
  portable: portablePiSettings,
  files: (settings) => ({ "settings.json": JSON.stringify(settings), "vmbridge.js": extension }),
  // The user's own instructions are the ones Codex gets on a VM. Skills come from a folder Pi reads as well.
  prepare: (_worktree, folder) => `mkdir -p ${config}
[ -e ${config}/AGENTS.md ] || ln -sfn "$CODEX_HOME/AGENTS.md" ${config}/AGENTS.md
node -e ${quote(settingsScript)} ${config}/settings.json ${quote(`${folder}/settings.json`)} ${config}/vmbridge-settings.json`,
  /**
   * It goes on with the worktree's last conversation when there is one. The user asked for this repository on this VM, so
   * Pi need not ask whether to trust it. Copies go to the user's own terminal. A token for Claude Code that belongs to
   * another address is kept from Pi, which would send it to Anthropic all the same.
   */
  start: (_worktree, folder, ready) => `export PI_CODING_AGENT_DIR=${config} PI_SKIP_VERSION_CHECK=1 PI_CLIPBOARD_OSC52=1
if [ -n "\${ANTHROPIC_BASE_URL:-}" ]; then unset ANTHROPIC_AUTH_TOKEN; fi
rm -f ${quote(`${folder}/state`)}
${ready}
exec ${app}/pi --continue --approve -e ${quote(`${folder}/vmbridge.js`)}`,
  redraw: "SIGCONT",
  quitLetters: ["c", "d"],
  /** Pi runs each command, its own and those the user types after \`!\`, as a process group of its own. Anything not known here counts as work. */
  idle: `(pid, folder) => read(folder + "/state") === "idle" && !children(pid).some(({ id, group }) => id === group)`,
  lastPrompt: `(worktree) => lastEntry(newest("${config}/sessions/--" + worktree.slice(1).replace(/[/:]/g, "-") + "--"), ({ message }) =>
  message?.role === "user" && [message.content].flat().map((part) => part.text ?? part).filter((text) => typeof text === "string").join(" "))`,
};
