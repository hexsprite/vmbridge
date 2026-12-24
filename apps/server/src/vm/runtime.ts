import { createHash } from "node:crypto";
import type { AgentSecrets } from "../agent-auth/profiles.ts";
import type { Encryption } from "../encryption.ts";
import type { OwnerToken } from "../github-app.ts";
import type { Box } from "../providers/index.ts";
import { isNewer } from "../release.ts";
import agents from "./agents/package.json" with { type: "json" };

/** Everything VM Bridge installs or keeps lives here, on the disk that survives sleep. */
export const root = "/workspace/.vmbridge";
export const t3Port = 3773;
/** Where T3 describes itself to anyone, so an answer there means it is up. */
export const descriptorPath = "/.well-known/t3/environment";
export const t3DataDir = `${root}/t3`;
/** VM Bridge clones each project's repository here. */
export const checkoutRoot = "/workspace";
/** In `root` on a machine the user owns: which VM has it (see providers/ssh-machine.ts). */
export const claimFile = "claim.json";
/**
 * A shell word for the address T3, OpenCode and the dev server relay listen on. The ports of a machine the user owns can
 * be open to its network or the internet, and VM Bridge reaches them over SSH, so there it is loopback.
 */
export const listenHost = `"$([ -e ${root}/${claimFile} ] && echo 127.0.0.1 || echo 0.0.0.0)"`;

/**
 * PATH on every VM, for its env file. `~/.local/bin` is where installers put tools without root, and most add it only to
 * shells' own files, which T3 and its agents never read. Last, so nothing there hides a tool the VM has.
 */
export const vmPath = `${root}/node/bin:${root}/npm/bin:${root}/gh/bin:$PATH:$HOME/.local/bin`;

/** `value` as one word for any POSIX shell, whatever it holds. A shell word cannot hold a NUL byte. */
export const quote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;

/** In a checkout that still lacks its repository's other branches and tags (see `fetchRestProgram`). */
export const partialClone = ".git/vmbridge-partial";

/**
 * Kills a command that is still running, with everything it started. `tag` is a name of its own in the command's line,
 * and the command must lead its process group, as GNU `timeout` does, so the negative PID reaches its children.
 */
export function killTagged(tag: string) {
  // `[v]` keeps the pattern from matching this kill itself. No `--`: dash, the usual Linux `sh`, takes it for a PID and
  // kills nothing.
  const pattern = quote(`[${tag.slice(0, 1)}]${tag.slice(1)}`);
  return `for p in $(pgrep -f ${pattern}); do kill -9 -"$p" 2>/dev/null; kill -9 "$p" 2>/dev/null; done; true`;
}

/** Written as a repository's checkout is ready on a VM, so files made since can be told from what its setup left (see unsaved.ts). */
export const clonedPath = `${root}/cloned`;

/**
 * Clones one branch, `branch` or the default one, with its whole history: a repository's other branches can take longer
 * than everything else a new thread waits for. Prints "partial" when `fetchRestProgram` has yet to fetch those. Any
 * `git fetch` gets them too, as the clone is set to fetch every branch.
 *
 * Each attempt has its own staging folder. Rename instead of moving into a directory a late attempt
 * may have created meanwhile. Exits 3 when `path` holds another repository.
 */
export function cloneProgram(url: string, path: string, branch: string | null, staging: string) {
  return `if [ -d ${quote(`${path}/.git`)} ]; then
  [ "$(git -C ${quote(path)} remote get-url origin)" = ${quote(url)} ] || { echo ${quote(`${path} holds another repository`)} >&2; exit 3; }
else
  staging=${quote(staging)}
  mkdir -m 700 -- "$staging"
  trap 'rm -rf "$staging"' EXIT
  GIT_TERMINAL_PROMPT=0 git clone --single-branch ${branch ? `--branch ${quote(branch)} ` : ""}-- ${quote(url)} "$staging/repository"
  git -C "$staging/repository" config remote.origin.fetch '+refs/heads/*:refs/remotes/origin/*'
  # An agent may fetch or push while the rest comes in. Git gives up on a branch another git holds after 0.1 seconds.
  git -C "$staging/repository" config core.filesRefLockTimeout 10000
  touch "$staging/repository/${partialClone}"
  node -e 'require("node:fs").renameSync(process.argv[1], process.argv[2])' "$staging/repository" ${quote(path)}
fi
[ ! -e ${quote(`${path}/${partialClone}`)} ] || echo partial`;
}

/**
 * Fetches every branch and tag a clone left out, and notes origin's default branch, as a whole clone does. It waits for
 * a run still going from before VM Bridge restarted. Agents may be working, so it makes way for them and leaves alone
 * FETCH_HEAD, which a `git pull` reads. The second try is for an older git without that option, and for a branch that
 * someone else fetched at the same moment, which fails the first.
 */
export function fetchRestProgram(path: string) {
  return `cd ${quote(path)}
exec 9<.git
! command -v flock >/dev/null || flock 9
[ -e ${partialClone} ] || exit 0
export GIT_TERMINAL_PROMPT=0
nice git fetch --quiet --tags --no-write-fetch-head origin || nice git fetch --quiet --tags origin
git symbolic-ref --quiet refs/remotes/origin/HEAD >/dev/null || git remote set-head origin --auto >/dev/null 2>&1 || true
git pack-refs --all
rm -f ${partialClone}`;
}

/**
 * Fetches `ref`, a branch, tag or whole commit ID, into a checkout that lacks it. Prints "wait" when only having every
 * branch can tell what it is, such as a shortened commit ID, and nothing once there is no more to fetch for it.
 */
export function fetchRefProgram(path: string, ref: string) {
  return `cd ${quote(path)}
ref=${quote(ref)}
has() { git rev-parse --verify --quiet "$1^{commit}" >/dev/null; }
! has "$ref" || exit 0
export GIT_TERMINAL_PROMPT=0
name="\${ref#refs/remotes/}"
name="\${name#origin/}"
name="\${name#refs/heads/}"
name="\${name#refs/tags/}"
found="$(git ls-remote origin "refs/heads/$name" "refs/tags/$name" | cut -f2)"
# A fetch that loses the race for the same ref to the one of every branch fails, but then the ref is there.
if grep -qxF "refs/heads/$name" <<< "$found"; then
  git fetch --quiet --no-tags origin "+refs/heads/$name:refs/remotes/origin/$name" || has "refs/remotes/origin/$name"
elif grep -qxF "refs/tags/$name" <<< "$found"; then
  git fetch --quiet --no-tags origin "refs/tags/$name:refs/tags/$name" || has "refs/tags/$name"
elif [[ "$ref" == origin/HEAD || ( "$ref" != origin/* && "$ref" != refs/* ) ]]; then
  { [[ "$ref" =~ ^[0-9a-f]{40}$ ]] && git fetch --quiet --no-tags origin "$ref" 2>/dev/null; } || echo wait
fi`;
}

const codexAuthPath = `${root}/codex/auth.json`;

const gitConfigPath = `${root}/gitconfig`;
const gitCredentialsPath = `${root}/git-credentials`;
/** The fingerprint of the sign-ins the running T3 server read from the env file when it started. */
const startedCredentialsPath = `${t3DataDir}/credentials`;
/** The npm `t3` version the running T3 server started as. */
const startedVersionPath = `${t3DataDir}/version`;

/** Credentials VM Bridge passes into a VM. Agents and git use only these, never the provider's. */
export interface VmCredentials extends AgentSecrets {
  /** Without a token when a GitHub App is installed, as then `githubTokens` holds them. */
  github?: { token?: string; login: string; name: string; email: string };
  /** Saved tokens for the repositories of one owner. `github` is for every other owner. */
  githubOwners?: { owner: string; login: string; name?: string; email?: string; token: string }[];
  /**
   * With a GitHub App, instead of the saved tokens: those for the repositories on this VM, by owner. An app's last an
   * hour, so nothing keeps them in its environment. The owner `*`, which comes last, stands for every other one.
   */
  githubTokens?: OwnerToken[];
  /** Environment variables set in the dashboard. Absent rather than empty, so having none leaves the fingerprint as it was. */
  env?: Record<string, string>;
}

/** Sign-in variables a provider may set on its machines. VM Bridge clears them and sets its own. */
const providerVars = [
  "GH_TOKEN",
  "GITHUB_TOKEN",
  "GH_ENTERPRISE_TOKEN",
  "GITHUB_ENTERPRISE_TOKEN",
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_BASE_URL",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "OPENAI_API_KEY",
  "CODEX_API_KEY",
  "OPENCODE_API_KEY",
];

/** The variables VM Bridge sets itself. Every name in here is reserved: the dashboard cannot set it. */
function managedVars(credentials: VmCredentials): Record<string, string | undefined> {
  return {
    T3CODE_HOME: `${root}/t3-home`,
    T3CODE_AUTO_BOOTSTRAP_PROJECT_FROM_CWD: "false",
    GH_TOKEN: credentials.github?.token,
    GITHUB_TOKEN: credentials.github?.token,
    // Agents run without a terminal: fail fast instead of waiting for a password.
    GIT_TERMINAL_PROMPT: "0",
    // gh, Codex and Claude keep sign-ins and sessions in these folders instead of the home folder,
    // where a provider may have put its own sign-ins.
    GH_CONFIG_DIR: `${root}/gh-config`,
    CODEX_HOME: `${root}/codex`,
    CLAUDE_CONFIG_DIR: `${root}/claude`,
    CLAUDE_CODE_OAUTH_TOKEN: credentials.claudeOAuthToken,
    ANTHROPIC_AUTH_TOKEN: credentials.anthropicAuthToken,
    ANTHROPIC_BASE_URL: credentials.anthropicBaseUrl,
    OPENCODE_API_KEY: credentials.opencodeApiKey,
  };
}

/**
 * Names the dashboard cannot set: those VM Bridge sets or clears, and those that would break shells, T3 or the
 * agents. Bash refuses to assign its readonly and array variables (UID, SHELLOPTS, GROUPS), which would stop every
 * script that reads the env file. Prefixes cover T3's and VM Bridge's own settings, bash's own variables (BASHOPTS,
 * BASHPID, BASH_FUNC_ and the rest) and the dynamic linker.
 */
const reservedNames = new Set([
  ...Object.keys(managedVars({})),
  ...providerVars,
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "PWD",
  "OLDPWD",
  "IFS",
  "ENV",
  "BASH_ENV",
  "SHLVL",
  "UID",
  "EUID",
  "PPID",
  "SHELLOPTS",
  "GROUPS",
  "FUNCNAME",
  "DIRSTACK",
  "PIPESTATUS",
  "POSIXLY_CORRECT",
]);
const reservedPrefixes = ["T3CODE_", "VMBRIDGE_", "LD_", "BASH"];

/** Why a name cannot be an environment variable on the VMs, or null when it can. */
export function envNameProblem(name: string) {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) return "Use letters, digits and underscores, not starting with a digit.";
  if (name.length > 128) return "Use at most 128 characters.";
  if (reservedNames.has(name) || reservedPrefixes.some((prefix) => name.startsWith(prefix))) return `${name} is reserved. VM Bridge or the VM sets it.`;
  return null;
}

/** Why a value cannot be an environment variable's, or null when it can. */
export function envValueProblem(value: string) {
  if (value.includes("\0")) return "Values cannot contain a null character.";
  if (Buffer.byteLength(value) > 32_768) return "Use at most 32,768 bytes.";
  return null;
}

/** Puts what setup installs before what the image has. */
export const toolPath = `export PATH="${vmPath}"`;

function envFile(credentials: VmCredentials, fingerprint: string) {
  const lines = [
    `unset ${providerVars.join(" ")} VMBRIDGE_GH_TOKEN_HASH`,
    toolPath,
    `export PATH="${root}/github-bin:$PATH"`,
    // Every VM is a sandbox. Some providers (Vast.ai) only give root, and Claude Code refuses to skip its permission
    // prompts as root unless this says it is in one.
    "export IS_SANDBOX=1",
    // Not exported: only start-t3.sh reads it, to record what the server starts with.
    `VMBRIDGE_CREDENTIALS=${fingerprint}`,
  ];
  for (const [name, value] of Object.entries(managedVars(credentials))) if (value) lines.push(`export ${name}=${quote(value)}`);
  if (credentials.github?.token) {
    lines.push(`export VMBRIDGE_GH_TOKEN_HASH=${createHash("sha256").update(credentials.github.token).digest("hex")}`);
  }
  // Single quotes keep every value exact, newlines and `$` included. An empty one is still set. A name saved before it
  // was reserved is left out: one that bash refuses would stop setup on every VM.
  for (const [name, value] of Object.entries(credentials.env ?? {})) if (!envNameProblem(name)) lines.push(`export ${name}=${quote(value)}`);
  return `${lines.join("\n")}\n`;
}

/** A git config value, quoted so names with spaces, quotes or `#` survive. */
const gitValue = (value: string) => `"${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;

/**
 * Git setup every VM includes from its global config. The empty helper drops any credential helper
 * the provider set for github.com, so git only ever uses VM Bridge's token.
 */
function gitConfig({ github, githubOwners, githubTokens }: VmCredentials) {
  const hasGitHub = Boolean(github || githubOwners?.length || githubTokens);
  const lines = ['[credential "https://github.com"]', "\thelper ="];
  if (hasGitHub) lines.push("\tuseHttpPath = true", `\thelper = !bash ${root}/github-owners`);
  const author = github ?? githubOwners?.find((entry) => entry.email);
  if (author?.email) {
    lines.push(
      "[user]",
      `\tname = ${gitValue(author.name ?? author.login)}`,
      `\temail = ${gitValue(author.email)}`,
    );
  }
  if (hasGitHub) {
    lines.push(
      // SSH remotes go over HTTPS with the token: VMs have no SSH key for GitHub.
      '[url "https://github.com/"]',
      "\tinsteadOf = git@github.com:",
      "\tinsteadOf = ssh://git@github.com/",
    );
  }
  return `${lines.join("\n")}\n`;
}

// Keep the secrets in the file older releases replace or remove on reconnect. Never source that file.
function ownerCredentials({ github, githubOwners = [], githubTokens }: VmCredentials) {
  // The user name GitHub documents for an app's token. It takes any for a saved one.
  if (githubTokens) return githubTokens.map(({ owner, token }) => `${owner}\tx-access-token\t${token}\n`).join("");
  // The URL line keeps an older `store` gitconfig working across upgrade/downgrade; `github-owners` ignores lines without tabs.
  const rows = github?.token ? [`https://${encodeURIComponent(github.login)}:${encodeURIComponent(github.token)}@github.com`] : [];
  for (const { owner, login, token } of githubOwners) rows.push(`${owner}\t${login}\t${token}`);
  if (github?.token) rows.push(`*\t${github.login}\t${github.token}`);
  return rows.join("\n") + "\n";
}

const githubHelper = `select_token() {
  local owner target
  [ -r ${gitCredentialsPath} ] || return 1
  target=$(printf '%s' "$1" | LC_ALL=C tr 'A-Z' 'a-z')
  while IFS=$'\\t' read -r owner login password; do
    if [[ -n "$password" && ("$owner" = "$target" || "$owner" = "*") ]]; then return 0; fi
  done < ${gitCredentialsPath}
  return 1
}
if [ "$1" = get ]; then
  protocol= host= path=
  while IFS='=' read -r key value && [ -n "$key" ]; do
    case "$key" in protocol) protocol=$value ;; host) host=$value ;; path) path=$value ;; esac
  done
  [ "$protocol" = https ] && [ "$host" = github.com ] || exit 0
  select_token "\${path%%/*}" || exit 0
  printf 'username=%s\\npassword=%s\\n' "$login" "$password"
fi
`;

// gh uses a process-wide token. Pick it per invocation, leaving the shared T3 environment alone.
const ghWrapperPath = `${root}/github-bin/gh`;
const ghWrapper = `#!/bin/bash
# Keep this wrapper on PATH even before the first rule, including in long-running agent shells.
wrapper=${root}/github-bin:
export PATH="\${PATH//\${wrapper}/}"
[ -f ${root}/github-owners ] || exec gh "$@"
. ${root}/github-owners gh || exit 1

# Respect a GH_TOKEN (or GITHUB_TOKEN when GH_TOKEN is unset) set on purpose by the caller.
is_vmbridge_token() {
  local current="$1" owner login password digest
  if select_token "*" && [ "$current" = "$password" ]; then return 0; fi
  if [ -n "\${VMBRIDGE_GH_TOKEN_HASH:-}" ]; then
    if command -v sha256sum >/dev/null; then
      digest=$(printf '%s' "$current" | sha256sum | cut -d' ' -f1)
    elif command -v shasum >/dev/null; then
      digest=$(printf '%s' "$current" | shasum -a 256 | cut -d' ' -f1)
    elif command -v node >/dev/null; then
      digest=$(node -e 'process.stdout.write(require("crypto").createHash("sha256").update(process.argv[1]).digest("hex"))' "$current" 2>/dev/null)
    fi
    [ "$digest" = "$VMBRIDGE_GH_TOKEN_HASH" ] && return 0
  fi
  return 1
}
if [ -n "\${GH_TOKEN:-}" ]; then
  is_vmbridge_token "$GH_TOKEN" || exec gh "$@"
elif [ -n "\${GITHUB_TOKEN:-}" ]; then
  is_vmbridge_token "$GITHUB_TOKEN" || exec gh "$@"
fi

repo=
org_owner=
# Parse a copy of the arguments. Only commands that take a repository, owner or endpoint
# accept positional targets; a PR title, branch or clone directory can look like owner/repo.
target_repo() {
  local target= selector= command="$2" top="$1"
  case "$1" in
    api) target=api; shift ;;
    pr|issue)
      case "$2" in
        view|checkout|checks|close|comment|diff|edit|lock|merge|ready|reopen|review|revert|unlock|update-branch|delete|develop|pin|transfer|unpin) target="$1"; shift 2 ;;
      esac ;;
    repo)
      case "$2" in
        list) target=owner; shift 2 ;;
        view|clone|fork|create|edit|archive|unarchive|delete|sync|set-default) target="$2"; shift 2 ;;
      esac ;;
  esac
  while (( $# )); do
    case "$1" in
      -R|--repo) repo="$2"; shift ;;
      --repo=*|-R=*) repo="\${1#*=}" ;;
      -R?*) repo="\${1#-R}" ;;
      --org|--owner) org_owner="$2"; shift ;;
      --org=*|--owner=*) org_owner="\${1#*=}" ;;
      -o)
        if [[ "$top" = secret || "$top" = variable ]]; then org_owner="$2"; shift; fi ;;
      --) shift; selector="\${selector:-$1}"; break ;;
      -*)
        [ -n "$target" ] || { shift; continue; }
        if [[ "$target" = pr || "$target" = issue ]]; then
          case "$1" in
            --body|--body-file|--title|--reason|--comment|--add-*|--remove-*|--milestone|--base|--match-head-commit|--subject|--strategy|--name|--branch|--json|--jq|--template|--author-email|--format|--type|-b|-F|-t|-q|-B) shift ;;
            -c) if [ "$command" = close ]; then shift; fi ;;
            -m) if [ "$command" = edit ]; then shift; fi ;;
          esac
          shift
          continue
        fi
        if [ "$target" = owner ]; then
          case "$1" in
            -L|--limit|--language|--topic|--visibility|--json|--jq|--template|-q|-t) shift ;;
          esac
          shift
          continue
        fi
        case "$1" in
          -X|--method|-H|--header|-F|--field|-f|--raw-field|-p|--preview|--cache|--hostname|--input|-q|--jq|-t) shift ;;
          -b|--branch|--json|-s|--source|-u|--upstream-remote-name|--fork-name|--remote-name) shift ;;
          -d|--description|-h|--homepage|--team|-r|-g|--gitignore|-l|--license|--hash-algorithm) shift ;;
          --add-topic|--remove-topic|--default-branch|--squash-merge-commit-message|--visibility) shift ;;
          --remote) if [ "$target" = create ]; then shift; fi ;;
          --template) if [ "$target" != edit ]; then shift; fi ;;
        esac ;;
      *)
        if [[ "$target" = pr || "$target" = issue ]]; then
          selector="\${selector:-$1}"
        elif [ -n "$target" ]; then break; fi ;;
    esac
    shift
  done
  # gh expands {owner} from GH_REPO or the checkout. Only a literal owner overrides that context.
  if [ "$target" = api ]; then
    if [[ "$1" =~ ^(https://api[.]github[.]com/|/)?repos/([a-zA-Z0-9-]+/[^/?]+) ]]; then repo="\${BASH_REMATCH[2]}"
    elif [[ "$1" =~ ^(https://api[.]github[.]com/|/)?(orgs|users)/([a-zA-Z0-9-]+)([/?]|$) ]]; then org_owner="\${BASH_REMATCH[3]}"
    fi
  elif [ "$target" = pr ] || [ "$target" = issue ]; then
    if [[ "$selector" =~ ^https://github[.]com/([a-zA-Z0-9-]+/[^/?#]+)/(pull|issues)/[0-9]+([/?#].*)?$ ]]; then repo="\${BASH_REMATCH[1]}"; fi
  elif [ "$target" = owner ]; then
    if [[ "$1" =~ ^[a-zA-Z0-9-]+$ ]]; then org_owner="$1"; fi
  elif [[ -n "$target" && "$1" = */* ]]; then
    repo="$1"
  fi
}

checkout_repo() {
  local key resolved remote url
  while IFS=' ' read -r key resolved; do
    remote="\${key#remote.}"
    remote="\${remote%.gh-resolved}"
    case "$resolved" in
      base)
        url=$(git remote get-url "$remote" 2>/dev/null)
        if [ -n "$url" ] && owner_from_repo "$url" >/dev/null; then printf '%s' "$url"; return 0; fi ;;
      */*)
        resolved="\${resolved#base:}"
        if owner_from_repo "$resolved" >/dev/null; then printf '%s' "$resolved"; return 0; fi ;;
    esac
  done < <(git config --get-regexp '^remote\\.[^.]+\\.gh-resolved$' 2>/dev/null)
  for remote in upstream github origin; do
    url=$(git remote get-url "$remote" 2>/dev/null)
    if [ -n "$url" ] && owner_from_repo "$url" >/dev/null; then printf '%s' "$url"; return 0; fi
  done
  while IFS= read -r remote; do
    case "$remote" in ""|upstream|github|origin) continue ;; esac
    url=$(git remote get-url "$remote" 2>/dev/null)
    if [ -n "$url" ] && owner_from_repo "$url" >/dev/null; then printf '%s' "$url"; return 0; fi
  done < <(git remote 2>/dev/null)
}

owner_from_repo() {
  local value="$1"
  if [[ "$value" =~ ^((https|ssh)://([^/@]+@)?|git@)?github[.]com[:/]([a-zA-Z0-9-]+)/[^/]+/?$ ]]; then
    printf '%s' "\${BASH_REMATCH[4]}"
    return 0
  fi
  if [[ "$value" =~ ^([a-zA-Z0-9-]+)/[^/]+/?$ ]]; then
    printf '%s' "\${BASH_REMATCH[1]}"
    return 0
  fi
  return 1
}

target_repo "$@"
target_owner=
if [ -n "$repo" ]; then
  target_owner=$(owner_from_repo "$repo" || true)
elif [ -n "$org_owner" ]; then
  target_owner="$org_owner"
else
  repo="\${GH_REPO:-}"
  if [ -z "$repo" ]; then repo=$(checkout_repo); fi
  target_owner=$(owner_from_repo "$repo" || true)
fi
if [ -n "$target_owner" ] && select_token "$target_owner"; then
  export GH_TOKEN="$password" GITHUB_TOKEN="$password"
elif [ -z "\${GH_TOKEN:-}\${GITHUB_TOKEN:-}" ]; then
  # Any of the VM's tokens reads other public repositories, and gh does nothing without one.
  password=$(grep -m 1 $'\\t' ${gitCredentialsPath} 2>/dev/null | cut -f3)
  [ -z "$password" ] || export GH_TOKEN="$password"
fi
exec gh "$@"
`;

/** Written by the setup script once it succeeds, holding `setupStamp` of the version it set up. */
export const setupStampPath = `${root}/setup-stamp`;

/**
 * OpenCode's clients speak its 2.x API, which npm ships as @opencode/cli. npm's opencode-ai is the 1.x line, which
 * T3's own OpenCode agent keeps using, so this one gets its own folder.
 */
export const openCodeCliVersion = "2.5.1";
export const openCodeDir = `${root}/opencode`;
export const openCodeCli = `${openCodeDir}/cli/bin/opencode`;
/**
 * Installs the CLI unless the VM has this version. Setup starts it in the background and OpenCode's start runs it
 * again, so it holds a lock: a start waits for an install already running instead of racing it. Its own npm cache keeps
 * it from waiting on the cache lock of setup's install running beside it.
 */
const checkedCli = `${openCodeDir}/cli/checked-version`;
const cliReady = `[[ -x ${openCodeCli} && ${checkedCli} -nt ${openCodeCli} && "$(<${checkedCli})" == "${openCodeCliVersion}" ]]`;
// Checking --version boots the CLI. Setup and the launcher share a single check, even if they race.
export const installOpenCodeCli = `if ! ${cliReady}; then
  (
    command -v flock >/dev/null && flock 9
    ${cliReady} && exit 0
    ${openCodeCli} --version 2>/dev/null | grep -qxF "opencode v${openCodeCliVersion}" ||
      npm install -g --prefix ${openCodeDir}/cli --cache ${openCodeDir}/npm-cache --allow-scripts=@opencode/cli --no-audit --no-fund --loglevel=error @opencode/cli@${openCodeCliVersion} >&2 || exit 1
    printf %s ${openCodeCliVersion} > ${checkedCli}
    rm -rf ${openCodeDir}/npm-cache
  ) 9>${openCodeDir}/cli.lock
fi`;

/** An agent CLI's npm package at the version this VM Bridge release installs. */
const agentPackage = (name: keyof typeof agents.dependencies) => `${name}@${agents.dependencies[name]}`;

/** npm's cache for what VM Bridge installs, apart from the user's own. Hundreds of MB, and of no use once it is installed. */
const npmCache = `${root}/npm-cache`;

/**
 * Idempotent: installs Node when missing, the exact `t3` version, the agent CLIs, gh, and Git access. Connecting skips
 * it while the VM's stamp matches, so changing this text makes every VM run it once more.
 */
const setupScript = `#!/bin/bash
set -euo pipefail
umask 077
# The variables of ${root}/env without any sign-in.
${envFile({}, "")}root=${root}
version="$1"
stamp="$2"

fetch() { if command -v curl >/dev/null; then curl -fsSL "$1"; else wget -qO- "$1"; fi; }

# The GitHub CLI, for agents opening pull requests. It signs in with GH_TOKEN. A pinned release, as GitHub's API
# refuses anonymous calls from IPs that many VMs share (boxd), while release downloads have no such limit.
# Optional: setup goes on without it. Every step is chained, as set -e does not apply inside a function called with ||.
ghversion=2.105.0
install_gh() {
  local gharch
  case "$(uname -m)" in x86_64) gharch=amd64 ;; aarch64|arm64) gharch=arm64 ;; *) return 1 ;; esac
  # A new name each time, as for \`put\`.
  ghnew="$(mktemp -d "$root/gh.XXXXXX")" &&
    fetch "https://github.com/cli/cli/releases/download/v$ghversion/gh_\${ghversion}_linux_$gharch.tar.gz" | tar -xz -C "$ghnew" --strip-components=1 &&
    rm -rf "$root/gh" && mv "$ghnew" "$root/gh"
}
# In the background, from the start: it needs neither Node nor npm.
if ! "$root/gh/bin/gh" --version 2>/dev/null | grep -Fq "version $ghversion "; then
  { install_gh || { rm -rf "\${ghnew:-}"; echo "Could not install the GitHub CLI $ghversion. Setup goes on without it." >&2; }; } &
  gh_pid=$!
fi
mkdir -p "$root/gh-config"

# t3 needs Node 20.11 or later (import.meta.dirname). E2B's base image has 20.9.
node_ok() {
  command -v node >/dev/null || return 1
  node -e 'const [major, minor] = process.versions.node.split(".").map(Number); process.exit(major > 20 || (major === 20 && minor >= 11) ? 0 : 1)'
}
if ! node_ok; then
  case "$(uname -m)" in x86_64) arch=x64 ;; aarch64|arm64) arch=arm64 ;; *) echo "unsupported CPU" >&2; exit 70 ;; esac
  base=https://nodejs.org/dist/latest-v22.x
  # The published hash and the file's name, as sha256sum reads them.
  sum="$(fetch "$base/SHASUMS256.txt" | awk -v a="linux-$arch.tar.gz" '$2 ~ a')"
  file="\${sum##* }"
  nodenew="$(mktemp -d "$root/node.XXXXXX")"
  { fetch "$base/$file" > "$nodenew/$file" && (cd "$nodenew" && printf '%s\\n' "$sum" | sha256sum -c - >/dev/null); } ||
    { rm -rf "$nodenew"; echo "Could not download Node, or the download does not match its published hash." >&2; exit 1; }
  rm -rf "$root/node" && mkdir -p "$root/node"
  tar -xzf "$nodenew/$file" -C "$root/node" --strip-components=1
  rm -rf "$nodenew"
fi

if ! command -v git >/dev/null; then
  if command -v sudo >/dev/null; then sudo -n apt-get update -qq && sudo -n apt-get install -y -qq git
  else apt-get update -qq && apt-get install -y -qq git; fi
fi

# OpenCode's CLI, for \`vb opencode\`, in the background: setup does not wait for it, and OpenCode's start waits only
# if it is still installing then.
mkdir -p ${openCodeDir}
setsid nohup bash -c ${quote(installOpenCodeCli)} > ${openCodeDir}/install.log 2>&1 < /dev/null &

# Images usually have Node and the agent CLIs already: install only what is missing, so an agent that is newer than the
# version pinned here, as after an update from T3, stays. T3 goes first, on its own: its npm launcher downloads T3's
# runtime on first use, which takes about as long as installing the agent CLIs, so that download runs beside their npm
# install rather than during a request.
# From version 12 on, npm skips install scripts it is not told to allow, and Claude Code's puts its binary in place. bash
# remembers where it found a command: without the hash -r, an image's own broken one (Orble's codex) would be tried again
# after installing ours.
npm_install() { npm install -g --prefix "$root/npm" --cache ${npmCache} --allow-scripts=@anthropic-ai/claude-code --no-audit --no-fund --loglevel=error "$@" && hash -r; }
installed="$(node -p "require('$root/npm/lib/node_modules/t3/package.json').version" 2>/dev/null || true)"
[ "$installed" = "$version" ] || npm_install "t3@$version"
# Tried twice: the launcher does not resume a download cut off partway, and the second try starts it over.
{ t3 --version >/dev/null || t3 --version >/dev/null; } &
t3_pid=$!
# An agent CLI counts only if it runs: when the download of a package's native binary fails, npm leaves the package
# without it and reports success. One that does not run is installed again, once, after removing what npm left.
agents_to_install() {
  agents=()
  codex --version >/dev/null 2>&1 || agents+=(${agentPackage("@openai/codex")})
  claude --version >/dev/null 2>&1 || agents+=(${agentPackage("@anthropic-ai/claude-code")})
}
agents_to_install
if [ \${#agents[@]} -gt 0 ]; then
  npm_install "\${agents[@]}"
  agents_to_install
  if [ \${#agents[@]} -gt 0 ]; then
    for package in "\${agents[@]}"; do rm -rf "$root/npm/lib/node_modules/\${package%@*}"; done
    npm_install "\${agents[@]}"
    agents_to_install
    [ \${#agents[@]} -eq 0 ] || { echo "\${agents[*]} installed but does not run, twice. Setup will try again on the next connect." >&2; exit 1; }
  fi
fi
mkdir -p "$root/codex" "$root/claude"
rm -rf ${npmCache}
wait "$t3_pid"
[ -z "\${gh_pid:-}" ] || wait "$gh_pid"

# Appended, as \`git config\` replaces the file, which fails where it is a mount of its own (CodeSandbox).
git config --global --get-all include.path | grep -Fxq "$root/gitconfig" || printf '\\n[include]\\n\\tpath = %s\\n' "$root/gitconfig" >> "\${GIT_CONFIG_GLOBAL:-$HOME/.gitconfig}"

# Shells opened on the VM, such as over SSH, get what T3 and its agents get. Shells under T3 already have it, as their
# turn started with it, so a change waiting for a busy VM does not reach a turn halfway.
line='[ -n "\${T3CODE_HOME:-}" ] || [ ! -r ${root}/env ] || . ${root}/env'
for rc in .profile .bashrc .bash_profile .bash_login; do
  file="$HOME/$rc"
  case "$rc" in .bash_profile|.bash_login) [ -f "$file" ] || continue ;; esac
  grep -Fqsx "$line" "$file" || printf '\\n%s\\n' "$line" >> "$file"
done

printf '%s' "$stamp" > ${setupStampPath}
`;

/**
 * What a VM set up for this `t3` version holds in `setupStampPath`. A VM, or a base snapshot, holding it skips setup
 * when it connects.
 */
export function setupStamp(t3Version: string) {
  return createHash("sha256").update(`${setupScript}\n${t3Version}`).digest("hex");
}

/** Where T3's npm launcher keeps every version it ever ran, 460 to 490 MB each. It never removes one. */
const t3Versions = `${root}/t3-home/runtime/versions`;

/**
 * Removes the T3 versions nothing uses, by the rules of T3's own prune, which only runs for its installer. A folder goes
 * only when T3's marker in it names that same version, it is not the version npm installed, which starts next, and no
 * process runs from it. When any of that cannot be told, nothing goes. It is renamed first, so a removal cut short never
 * leaves half a version that still has its marker; the next run finishes it.
 */
const removeOldT3Script = `const fs = require("fs");
const { dirname, join } = require("path");
const [versions, installed] = process.argv.slice(1);
const { version } = JSON.parse(fs.readFileSync(installed, "utf8"));
if (typeof version !== "string" || !version) process.exit(1);
const runtime = dirname(versions);
// A link on the way could lead to T3 versions that are not VM Bridge's.
for (const dir of [versions, runtime, dirname(runtime)]) if (!fs.lstatSync(dir).isDirectory()) process.exit(1);
// Anything else here is from T3's own installer or service, which then looks after the versions itself.
if (fs.readdirSync(runtime).length !== 1) process.exit(0);
const read = (get) => { try { return get(); } catch { return ""; } };
const remove = (name) => fs.rmSync(join(versions, name), { recursive: true, force: true });
const names = fs.readdirSync(versions).filter((name) => fs.lstatSync(join(versions, name)).isDirectory());
for (const name of names) if (name.startsWith(".pruned-")) remove(name);
const old = names.filter((name) => name !== version && read(() => fs.readFileSync(join(versions, name, ".install-complete"), "utf8")).trim() === name);
if (!old.length) process.exit(0);
const used = fs.readdirSync("/proc").filter((pid) => /^[0-9]+$/.test(pid)).flatMap((pid) => [
  read(() => fs.readlinkSync("/proc/" + pid + "/exe")),
  read(() => fs.readlinkSync("/proc/" + pid + "/cwd")) + "/",
  ...read(() => fs.readFileSync("/proc/" + pid + "/cmdline", "utf8")).split("\\0"),
]);
// Without this process in it, the list cannot be trusted to hold the others.
if (!used.includes(process.execPath)) process.exit(1);
const real = fs.realpathSync(versions);
for (const name of old) {
  if (used.some((path) => path.includes(join(versions, name) + "/") || path.includes(join(real, name) + "/"))) continue;
  fs.renameSync(join(versions, name), join(versions, ".pruned-" + name));
  remove(".pruned-" + name);
}`;

/** Fails when it could not tell what to remove. */
export const removeOldT3 = `node -e ${quote(removeOldT3Script)} ${t3Versions} ${root}/npm/lib/node_modules/t3/package.json`;

/** Frees what only VM Bridge put on the VM and can download again. It writes nothing, so it works on a full disk. */
export const clearCaches = `rm -rf ${npmCache} ${openCodeDir}/npm-cache; [ ! -r ${root}/env ] || . ${root}/env; ${removeOldT3}`;

// Sets only VMBRIDGE_ variables, which the dashboard cannot: assigning a name the env file exported would change it for T3
// and its agents, and a value set in the dashboard would change the script.
const startScript = `#!/bin/bash
set -euo pipefail
. ${root}/env
mkdir -p ${t3DataDir}
printf '%s' "$VMBRIDGE_CREDENTIALS" > ${startedCredentialsPath}
node -p 'require(process.argv[1]).version' ${root}/npm/lib/node_modules/t3/package.json > ${startedVersionPath} 2>/dev/null || rm -f ${startedVersionPath}
# T3 refuses to start when a runtime record from before a VM stop names a dead or reused PID.
VMBRIDGE_RUNTIME=${t3DataDir}/userdata/server-runtime.json
if [ -f "$VMBRIDGE_RUNTIME" ]; then
  VMBRIDGE_PID="$(node -e 'try{const p=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).pid;if(Number.isSafeInteger(p))process.stdout.write(String(p))}catch{}' "$VMBRIDGE_RUNTIME")"
  if [ -z "$VMBRIDGE_PID" ] || ! tr '\\0' ' ' < "/proc/$VMBRIDGE_PID/cmdline" 2>/dev/null | grep -q -- ${t3DataDir}; then rm -f "$VMBRIDGE_RUNTIME"; fi
fi
cd ${checkoutRoot}
# T3 takes its agents' PATH from the login shell, where a version manager may put a Node first that does not run, such
# as Node 26 on an image without libatomic. Codex starts with that Node, so the profile then puts this script's first.
if ! setsid -w timeout -k 1 10 bash -ilc 'node --version' < /dev/null > /dev/null 2>&1; then
  for VMBRIDGE_PROFILE in "$HOME/.bash_profile" "$HOME/.bash_login" "$HOME/.profile"; do [ ! -f "$VMBRIDGE_PROFILE" ] || break; done
  VMBRIDGE_NODE="$(command -v node)"
  VMBRIDGE_LINE="node --version >/dev/null 2>&1 || PATH=\\"\${VMBRIDGE_NODE%/*}:\\$PATH\\" # Added by VM Bridge: agents need a Node that runs"
  # Last, as installers add their own lines at the end.
  [ "$(tail -n 1 "$VMBRIDGE_PROFILE" 2>/dev/null)" = "$VMBRIDGE_LINE" ] || printf '\\n%s\\n' "$VMBRIDGE_LINE" >> "$VMBRIDGE_PROFILE"
fi
# In the background, once T3 is up and the server it replaced has ended. Whatever happens to it, T3 starts.
if [ "$(ls -A ${t3Versions} 2>/dev/null | wc -l)" -gt 1 ]; then
  ( { sleep 30; ${removeOldT3}; } < /dev/null > /dev/null 2>&1 & )
fi
exec t3 --base-dir ${t3DataDir} --host ${listenHost} --port ${t3Port} --no-browser
`;

/** Prints T3's environment descriptor, or exits 1 when no server answers. */
const probeScript = `fetch("http://127.0.0.1:${t3Port}${descriptorPath}",{signal:AbortSignal.timeout(10000)}).then(r=>r.ok?r.text():Promise.reject()).then(t=>process.stdout.write(t),()=>process.exit(1))`;

/**
 * Shell lines reporting the running T3 server, read by `t3Status`. The start script records the sign-ins and version
 * before its server answers, so they are read after the probe: read before it, they could be the previous server's.
 */
const t3Report = [
  `if answer="$(node -e ${quote(probeScript)})"; then echo "t3 $(printf '%s' "$answer" | base64 | tr -d '\\n')"; fi`,
  `[ ! -f ${startedCredentialsPath} ] || echo "started $(cat ${startedCredentialsPath})"`,
  `[ ! -f ${startedVersionPath} ] || echo "version $(cat ${startedVersionPath})"`,
];

/** T3's settings file, which it reloads whenever the file changes. */
const t3SettingsPath = `${t3DataDir}/userdata/settings.json`;

/**
 * Switches on T3's OpenCode instance, which T3 ships switched off. Leaves the file alone when it already says whether
 * OpenCode is on, so a user who switched it off on the VM keeps it off, and when it is not a settings object.
 */
const enableOpenCodeScript = `const fs = require("fs");
const path = process.argv[1];
let settings = {};
try {
  settings = JSON.parse(fs.readFileSync(path, "utf8"));
} catch (error) {
  if (error.code !== "ENOENT") process.exit(0);
}
const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
if (!isObject(settings)) process.exit(0);
const instances = settings.providerInstances ?? {};
if (!isObject(instances)) process.exit(0);
const opencode = instances.opencode;
if (opencode !== undefined && !isObject(opencode)) process.exit(0);
if (typeof opencode?.enabled === "boolean" || typeof opencode?.config?.enabled === "boolean") process.exit(0);
settings.providerInstances = { ...instances, opencode: { driver: "opencode", ...opencode, enabled: true } };
fs.mkdirSync(require("path").dirname(path), { recursive: true });
const temp = path + ".vmbridge-" + require("crypto").randomUUID();
fs.writeFileSync(temp, JSON.stringify(settings, null, 2) + "\\n");
fs.renameSync(temp, path);`;

/**
 * Exits 0 when the first Codex auth.json was refreshed later than the second, and 1 when either cannot be read. It
 * prints nothing: Node's own message for a file that is not JSON quotes the file.
 */
const newerScript = `const at=(p)=>Date.parse(JSON.parse(require("fs").readFileSync(p,"utf8")).last_refresh);let newer=false;try{newer=at(process.argv[1])>at(process.argv[2])}catch{}process.exit(newer?0:1)`;

/** How long a T3 release is out before VMs take it on their own. A hijacked or broken one is usually pulled sooner. */
export const t3ReleaseAgeMs = 3 * 24 * 60 * 60_000;

/** What npm's registry says about a package, as far as `settledRelease` needs it. */
export interface NpmPackage {
  "dist-tags": { latest: string };
  /** When each version was published. Versions since removed stay listed here, but not in `versions`. */
  time: Record<string, string>;
  versions: Record<string, { deprecated?: string }>;
}

/** The newest release that has been out for `t3ReleaseAgeMs`. One past the `latest` tag was withdrawn, or is not out yet. */
export function settledRelease({ "dist-tags": tags, time, versions }: NpmPackage, now: number) {
  let settled: string | undefined;
  for (const [version, { deprecated }] of Object.entries(versions)) {
    if (version.includes("-") || deprecated || isNewer(version, tags.latest)) continue;
    // False too without a date.
    if (!(now - Date.parse(time[version] ?? "") >= t3ReleaseAgeMs)) continue;
    if (!settled || isNewer(version, settled)) settled = version;
  }
  if (!settled) throw new Error("npm lists no T3 release that is 3 days old.");
  return settled;
}

let settled: { version: string; at: number } | undefined;

/**
 * Resolves the npm `t3` version to install: the chosen one, however new, or the newest that is 3 days old. `fresh`
 * skips the answer kept from the last hour.
 */
export async function resolveT3Version(chosen: string | null, fresh = false) {
  if (chosen) return chosen;
  if (!fresh && settled && Date.now() - settled.at < 60 * 60_000) return settled.version;
  const response = await fetch("https://registry.npmjs.org/t3", { signal: AbortSignal.timeout(15_000) });
  if (!response.ok) throw new Error(`npm registry answered ${response.status} for t3.`);
  const version = settledRelease((await response.json()) as NpmPackage, Date.now());
  settled = { version, at: Date.now() };
  return version;
}

export async function check(box: Box, command: string, what: string, timeoutMs = 120_000) {
  const result = await box.run(command, { timeoutMs });
  // Only the tail: setup output is install noise, and the env file is never echoed.
  if (!result.ok) throw new Error(`${what} failed (exit ${result.exitCode}): ${result.output.slice(-600)}`);
  return result.stdout;
}

/**
 * Identifies the sign-ins and variables a T3 server starts with, to tell when a running one has older ones. Codex counts by
 * sign-in rather than by auth.json, which changes every time its tokens refresh and needs no restart. A GitHub App's
 * tokens do not count either: git and gh read them on each run.
 */
export function credentialsFingerprint(credentials: VmCredentials, encryption: Encryption) {
  const { codexAuthJson: _refreshes, githubTokens: _renews, ...rest } = credentials;
  // Older agents need one idle restart to inherit the permanent gh wrapper on PATH.
  return encryption.fingerprint(JSON.stringify({ ghWrapper: 1, ...rest }));
}

/** Installs the OpenCode CLI unless the VM has it. Its output goes to stderr, as stdout is for reports. */
const installOpenCode = `command -v opencode >/dev/null || { npm install -g --prefix ${root}/npm --cache ${npmCache} --allow-scripts=opencode-ai --no-audit --no-fund --loglevel=error ${agentPackage("opencode-ai")} >&2 && rm -rf ${npmCache}; }`;

/**
 * Writes a file atomically, creating its folder, from base64 on stdin. Its temporary file gets a new name every time:
 * while Boat restores a VM's disk after resuming it on another machine, a file made under a name that the disk's last
 * snapshot recorded as deleted can vanish, which a name reused on every wake always is. A script can be run from the
 * moment it is there.
 */
export const put = `put() {
  local temp
  mkdir -p "\${1%/*}" && temp="$(mktemp "$1.vmbridge-XXXXXX")" || return 1
  { base64 -d > "$temp" && { [ "$(head -c 2 "$temp" | tr -d '\\0')" != '#!' ] || chmod 700 "$temp"; } && mv -f "$temp" "$1"; } || { rm -f "$temp"; return 1; }
}`;

/**
 * Shell lines writing each file with `put`. The content goes as base64 in a quoted heredoc, so it never reaches a
 * command line, where other users of the VM could read it, and nothing in it can end the heredoc early.
 */
export const writes = (files: Record<string, string>) =>
  Object.entries(files)
    .map(([path, text]) => `put ${quote(path)} <<'VMBRIDGE_FILE'\n${Buffer.from(text).toString("base64").replace(/.{1,76}/g, "$&\n")}VMBRIDGE_FILE`)
    .join("\n");

/**
 * Providers whose SDK sends stdin through several more requests than a file write and a plain command take together:
 * Daytona about 1.7s a program against 0.5s. On E2B the file is slower than stdin.
 */
const programFileProviders = new Set(["daytona"]);

/**
 * The program goes up as a file only the VM's user can read, which becomes the command's stdin and is removed before
 * anything in it runs. A file left by a command that never started is removed here.
 */
async function runFromFile(box: Box, program: string, timeoutMs: number, signal?: AbortSignal) {
  const path = `/tmp/.vmbridge-program-${crypto.randomUUID()}`;
  try {
    await box.files.write(path, program, { mode: 0o600 });
    signal?.throwIfAborted();
    const result = await box.run(`(rm -f ${path}; exec bash -s) < ${path}`, { timeoutMs, signal });
    // The SDK can report an abort as a result even when the shell never started.
    signal?.throwIfAborted();
    return result;
  } catch (error) {
    await box.run(`rm -f ${path}`).catch(() => {});
    throw error;
  }
}

/**
 * Runs a bash program in the VM in one exec. It goes on stdin, so the files it writes never reach a command line. Bash
 * reads `main` whole before running it, and it runs without stdin, so nothing it starts can read the rest of the program.
 */
export async function runProgram(box: Box, body: string, what: string, timeoutMs = 120_000, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const program = `set -euo pipefail\nmain() {\n${body}\n}\nmain </dev/null\n`;
  const result = programFileProviders.has(box.provider)
    ? await runFromFile(box, program, timeoutMs, signal)
    : await box.run("bash -s", { stdin: program, timeoutMs, signal });
  signal?.throwIfAborted();
  // Only stderr's tail: setup output is install noise, and stdout is the program's answer.
  if (!result.ok) throw new Error(`${what} failed (exit ${result.exitCode}): ${result.stderr.slice(-600)}`);
  return result.stdout;
}

/** The sign-in files to write, Codex's aside, and those to delete because their sign-in is gone. */
function signIns(credentials: VmCredentials, fingerprint: string) {
  const { github, githubOwners, githubTokens, codexAuthJson } = credentials;
  const hasGitHub = Boolean(github || githubOwners?.length || githubTokens);
  const files: Record<string, string> = {
    [`${root}/env`]: envFile(credentials, fingerprint),
    [ghWrapperPath]: ghWrapper,
  };
  if (hasGitHub) {
    // Write the helper and credentials before gitconfig so an upgrade from `store` never points Git at a missing helper.
    files[`${root}/github-owners`] = githubHelper;
    files[gitCredentialsPath] = ownerCredentials(credentials);
  }
  files[gitConfigPath] = gitConfig(credentials);
  // Older versions kept the GitHub token in `github` too.
  const removed = [`${root}/github`];
  if (!hasGitHub) removed.push(gitCredentialsPath, `${root}/github-owners`);
  if (!codexAuthJson) removed.push(codexAuthPath);
  return { files, cleanup: `rm -f ${removed.join(" ")}` };
}

/**
 * Writes the sign-ins into the VM, removing those that are gone. Git and gh read them on their next command;
 * agents get them from T3's environment, so only once T3 restarts.
 */
export async function writeCredentials(box: Box, credentials: VmCredentials, fingerprint: string) {
  const { files, cleanup } = signIns(credentials, fingerprint);
  if (credentials.codexAuthJson) files[codexAuthPath] = credentials.codexAuthJson;
  await runProgram(box, ["umask 077", put, writes(files), cleanup].join("\n"), "Writing sign-ins");
}

/** Replaces the GitHub App tokens on a VM. Git and gh read them on their next command. */
export async function writeGitHubTokens(box: Box, tokens: OwnerToken[]) {
  await runProgram(box, ["umask 077", put, writes({ [gitCredentialsPath]: ownerCredentials({ githubTokens: tokens }) })].join("\n"), "Writing GitHub tokens");
}

/** What `startT3` needs to know about a T3 server, as found in the VM. */
export interface T3Status {
  /** The `/.well-known/t3/environment` text, or null when no server answers. */
  descriptor: string | null;
  /** The fingerprint of the sign-ins the server started with, or null when it never recorded one. */
  credentials: string | null;
  /** The npm `t3` version the server started as, or null when it never recorded one. */
  version: string | null;
}

export interface PreparedVm {
  /** The VM's Codex auth.json when Codex there refreshed its tokens after VM Bridge last did. The VM keeps it. */
  codexAuth: string | null;
  /** The VM's skills manifest, or null when it has none. */
  skillsManifest: string | null;
  /** Checkouts whose other branches were still being fetched when something, such as a sleep, stopped that. */
  partialClones: string[];
  t3: T3Status;
}

/** The `key value` lines a program in the VM printed. */
function readReport(stdout: string) {
  const report = new Map<string, string>();
  for (const line of stdout.split("\n")) {
    const space = line.indexOf(" ");
    if (space > 0) report.set(line.slice(0, space), line.slice(space + 1));
  }
  return report;
}

const decoded = (value: string | undefined) => (value === undefined ? null : Buffer.from(value, "base64").toString());

/** What `t3Report` printed. */
const t3Status = (report: Map<string, string>): T3Status => ({
  descriptor: decoded(report.get("t3")),
  credentials: report.get("started") ?? null,
  version: report.get("version") || null,
});

/**
 * Brings a VM up to date in one exec, on every wake and connect: writes the sign-ins and scripts, runs setup unless the
 * VM's stamp says it already did for this T3 version, and reports what the connect needs next (see `PreparedVm`).
 * `fingerprint` is the credentials' `credentialsFingerprint`, which T3 records when it starts with them.
 */
export async function prepareVm(box: Box, t3Version: string, credentials: VmCredentials, fingerprint: string, signal?: AbortSignal): Promise<PreparedVm> {
  const { files, cleanup } = signIns(credentials, fingerprint);
  const stamp = setupStamp(t3Version);
  // A new name each time, as for `put`.
  const incoming = `${codexAuthPath}.incoming-${crypto.randomUUID()}`;
  const lines = [
    "umask 077",
    `mkdir -p ${root} && chmod 700 ${root}`,
    put,
    cleanup,
    writes({ [`${root}/setup.sh`]: setupScript, [`${root}/start-t3.sh`]: startScript }),
    // Packages run scripts of their own as they install, so every install comes before the sign-ins and the dashboard's
    // variables are written and read. The shell may hold an earlier set already, when it is a login shell.
    `unset ${[...providerVars, ...Object.keys(credentials.env ?? {}).filter((name) => !envNameProblem(name))].join(" ")}`,
    toolPath,
    // Setup's output goes to stderr: stdout is the report below. A VM that lost T3 since its stamp runs setup again.
    `if [ "$(cat ${setupStampPath} 2>/dev/null)" != ${quote(stamp)} ] || ! command -v t3 >/dev/null; then bash ${root}/setup.sh ${quote(t3Version)} ${quote(stamp)} >&2; fi`,
    // Outside setup, as it follows the sign-ins rather than the image. Only with a sign-in: without one the CLI is not
    // installed, and T3 would list OpenCode as broken.
    ...(credentials.opencodeApiKey ? [installOpenCode] : []),
    writes(files),
    `. ${root}/env`,
    ...(credentials.opencodeApiKey ? [`node -e ${quote(enableOpenCodeScript)} ${t3SettingsPath}`] : []),
  ];
  if (credentials.codexAuthJson) {
    lines.push(
      writes({ [incoming]: credentials.codexAuthJson }),
      // Codex on the VM may have refreshed its tokens while VM Bridge could not reach it, retiring the refresh token VM
      // Bridge holds. Then the VM keeps its file and VM Bridge adopts it. Only that is printed, never the file: a
      // provider may keep what commands print, as Cubicle does for 7 days.
      `if [ -f ${codexAuthPath} ] && node -e ${quote(newerScript)} ${codexAuthPath} ${incoming}; then rm -f ${incoming}; echo "codex newer"; else mv -f ${incoming} ${codexAuthPath}; fi`,
    );
  }
  lines.push(
    `[ ! -f ${root}/skills.json ] || echo "skills $(base64 < ${root}/skills.json | tr -d '\\n')"`,
    `partial="$(cd ${checkoutRoot} && ls -d */${partialClone} 2>/dev/null | base64 | tr -d '\\n' || true)"; [ -z "$partial" ] || echo "partial $partial"`,
    ...t3Report,
  );
  const stdout = await runProgram(box, lines.join("\n"), "VM setup", 10 * 60_000, signal);
  const report = readReport(stdout);
  const codexAuth = report.has("codex") ? await readCodexAuth(box) : null;
  // The VM kept its own file, which can be another account's. Without reading it nobody would notice, so this fails.
  if (report.has("codex") && !codexAuth) throw new Error("Could not read the VM's Codex sign-in. Try again.");
  return {
    codexAuth,
    skillsManifest: decoded(report.get("skills")),
    partialClones: (decoded(report.get("partial")) ?? "").split("\n").filter(Boolean).map((marker) => `${checkoutRoot}/${marker.slice(0, -partialClone.length - 1)}`),
    t3: t3Status(report),
  };
}

/** The VM's Codex auth.json, which Codex rewrites when it refreshes its own tokens. */
export async function readCodexAuth(box: Box): Promise<string | null> {
  try {
    return await box.files.read(codexAuthPath);
  } catch {
    return null;
  }
}

/** Replaces the VM's Codex sign-in. Codex reads the file again before it next refreshes. */
export async function writeCodexAuth(box: Box, authJson: string) {
  await box.files.write({ [codexAuthPath]: authJson }, { mode: 0o600 });
}

export interface T3Server {
  /** The server's `/.well-known/t3/environment` descriptor. */
  descriptor: { environmentId?: string; orchestrationProtocolVersion?: number; serverVersion?: string };
  token: string;
  /**
   * Fingerprint of the sign-ins the running server started with, as it recorded them, or null for a server
   * started before VM Bridge recorded them. Read back rather than assumed, since a restart can fail either side
   * of relaunching the server.
   */
  credentials: string | null;
  /** The npm `t3` version the running server started as, read back like `credentials`. */
  version: string | null;
}

/**
 * Starts the T3 server unless it already answers, and issues VM Bridge a session token when it has none.
 * With `restart`, a server already running is restarted, so it and the agents it runs read the env file
 * again. Only safe while nothing runs on the VM. `found` is what `prepareVm` found, which saves probing again.
 */
export async function startT3(box: Box, token: string | null, restart = false, found?: T3Status): Promise<T3Server> {
  let status = found ?? (await readT3(box));
  if (status.descriptor && restart) {
    // A failed restart leaves the old server answering, or none, which the start below handles.
    await box.process("t3").restart().catch(() => {});
    status = await readT3(box);
  }
  if (!status.descriptor) {
    const options = {
      name: "t3",
      // Asked inside the VM. Through the preview the SDK gives each try 1 second, which a VM far away never makes. Whether
      // the preview works is for whoever connects through it (see `previewAnswers`).
      ready: { http: { port: t3Port, path: descriptorPath }, from: "sandbox" as const },
      readyTimeoutMs: 120_000,
    };
    try {
      await box.start(`bash ${root}/start-t3.sh`, options);
    } catch (error) {
      // A record left by a server that stopped answering: replace it.
      if (!(error instanceof Error && error.message.includes("already running"))) throw error;
      await box.process("t3").restart();
    }
    status = await readT3(box);
  }
  const { descriptor, credentials, version } = status;
  if (!descriptor) throw new Error("The T3 server started but does not answer. See its log in the VM.");
  token ??= await issueT3Session(box);
  return { descriptor: JSON.parse(descriptor) as T3Server["descriptor"], token, credentials, version };
}

/**
 * A new session token for VM Bridge. It comes back through a file only the VM's user can read, not as the command's
 * output, which a provider may keep.
 */
async function issueT3Session(box: Box) {
  const path = `${root}/t3-session-${crypto.randomUUID()}`;
  try {
    await check(
      box,
      `umask 077 && . ${root}/env && t3 auth session issue --base-dir ${t3DataDir} --ttl 30d --label 'VM Bridge' --token-only > ${path}`,
      "Issuing a T3 session",
    );
    return (await box.files.read(path)).trim();
  } finally {
    await box.run(`rm -f ${path}`).catch(() => {});
  }
}

/** Asks the VM all of it in one command, as each is a round trip. */
async function readT3(box: Box) {
  const { stdout } = await box.run([`. ${root}/env`, ...t3Report].join("\n"), { timeoutMs: 15_000 });
  return t3Status(readReport(stdout));
}

/**
 * Puts T3's browser where T3 looks for it, then the libraries, fonts and sandbox permission it needs. T3 downloads its
 * browser, about 130 MB, only once an agent opens a page, and has no command to do so before. So this fetches the version
 * T3's own program names, and keeps it only if that program holds the download's checksum too.
 */
const browserScript = `. ${root}/env
# T3 does not start its browser as root, so there it would only fill the disk.
[ "$(id -u)" != 0 ] || exit 0
case "$(uname -m)" in x86_64) platform=linux64 ;; aarch64|arm64) platform=linux-arm64 ;; *) exit 0 ;; esac
t3="${t3Versions}/$(node -p 'require(process.argv[1]).version' ${root}/npm/lib/node_modules/t3/package.json)/t3"
version="$(grep -aoE '[0-9]{3}[.]0[.][0-9]{4,5}[.][0-9]{1,3}' "$t3" | sort -u)"
folder=${t3DataDir}/tools/chrome-headless-shell/$platform
mkdir -p "$folder"
staging="$(mktemp -d "$folder/.install-XXXXXX")"
trap 'rm -rf "$staging"' EXIT
zip="$staging/browser.zip"
url="https://storage.googleapis.com/chrome-for-testing-public/$version/$platform/chrome-headless-shell-$platform.zip"
# A download that stalls is given up within seconds.
if command -v curl >/dev/null; then curl -fsSL --connect-timeout 10 --speed-limit 100000 --speed-time 15 --max-time 180 -o "$zip" "$url"
else timeout 180 wget -q -T 15 -t 1 -O "$zip" "$url"; fi
sum="$(sha256sum "$zip" | cut -d ' ' -f 1)"
grep -qaF "$sum" "$t3" || { echo "The download is not the browser T3 expects." >&2; exit 1; }
timeout 120 npm exec --yes --cache "$staging/npm" --package=extract-zip@2.0.1 -- extract-zip "$zip" "$staging" >&2
mv "$staging/chrome-headless-shell-$platform" "$folder/$version"
timeout 180 sudo -n "$t3" browser setup --base-dir ${t3DataDir} >&2`;

/**
 * Sets up a VM to save as a base snapshot for new VMs: the tools only, with no sign-ins, variables or GitHub token.
 * Checks that T3 starts, then stops it and removes its data, so each VM made from the base gets its own T3 server. Only
 * T3's browser stays (see `browserScript`).
 * The setup stamp stays, so those VMs skip setup when they first connect. `install` adds a repository's tools.
 */
export async function prepareBase(box: Box, t3Version: string, install: () => Promise<void> = async () => {}) {
  // No sign-ins, so nothing to fingerprint; the env file goes before the snapshot anyway.
  await prepareVm(box, t3Version, {}, "");
  // Beside T3's start, to take less time. Without it the base is as good as before: T3 gets its browser on first use.
  const browser = runProgram(box, browserScript, "Preparing T3's browser", 7 * 60_000).catch((error: unknown) =>
    console.error(`T3's browser is not ready in the base snapshot: ${error instanceof Error ? error.message : String(error)}`),
  );
  await startT3(box, null);
  await box.process("t3").stop();
  await browser;
  await install();
  // Providers snapshot a running VM like a power cut (Instabox says so), so writes still in memory would be lost.
  await check(
    box,
    `{ [ ! -d ${t3DataDir} ] || find ${t3DataDir} -mindepth 1 -maxdepth 1 ! -name tools -exec rm -rf {} +; } && rm -rf ${root}/env ${gitConfigPath} && sync`,
    "Clearing the base VM",
  );
}
