// `opencode serve` on a VM, beside T3, for stock OpenCode clients that connect through VM Bridge (see gateway/opencode.ts).
import type { Preview } from "@opencoredev/sandbox-sdk";
import type { LaunchKind } from "@vmbridge/contracts";
import type { Box } from "../providers/index.ts";
import type { OpenSocket } from "../runtime.ts";
import { previewTarget } from "./backend.ts";
import { installOpenCodeCli, listenHost, openCodeCli, openCodeCliVersion, openCodeDir, partialClone, put, quote, root, runProgram, toolPath, writes } from "./runtime.ts";

export const opencodePort = 4096;
const dir = openCodeDir;
/** The VM's own password, which VM Bridge makes. OpenCode, Codex and the relay to the VM's dev servers all ask for it. */
export const passwordPath = `${dir}/password`;
/** Shell lines keeping the password in its file. `runProgram` sends them on stdin, which keeps it out of process arguments. */
export const keepPassword = (password: string) => `if ! [[ -f ${passwordPath} && "$(<${passwordPath})" == ${quote(password)} ]]; then
${put}
${writes({ [passwordPath]: password })}
fi`;

/**
 * Where `vmbridge opencode` makes a worktree: beside the checkout, under a folder git and the project's own files never
 * see, as `/workspace/.worktrees/<repo>/<name>`.
 */
export const worktreePath = (checkout: string, name: string) => {
  const slash = checkout.lastIndexOf("/");
  return `${checkout.slice(0, slash)}/.worktrees/${checkout.slice(slash + 1)}/${name}`;
};
/** The checkout a worktree at such a path belongs to. */
export const checkoutOf = (worktree: string) => worktree.replace(/\/\.worktrees\/([^/]+)\/[^/]+$/, "/$1");
/** A worktree's name, as the gateway takes it from an OpenCode address. */
export const worktreeName = /^[a-z0-9]{4,32}$/;

/**
 * Mends the links between the checkout and a worktree (both shell words, quoted), then points the worktree's `.git`
 * file at the checkout by the checkout's own path. Git writes the path it resolved instead, and right after a Boat VM
 * resumes that is a folder its lazily restored disk is served from for a while (/var/lib/ascii-lazy/retired/...),
 * which stops holding the repository later, leaving git unable to open the worktree.
 */
export const fixWorktreeLinks = (checkout: string, path: string) =>
  `git -C ${checkout} worktree repair ${path} >/dev/null 2>&1 || true
id="$(sed -n 's|^gitdir: .*/worktrees/||p' ${path}/.git 2>/dev/null || true)"
if [ -n "$id" ] && [ -d ${checkout}/.git/worktrees/"$id" ]; then printf 'gitdir: %s/.git/worktrees/%s\\n' ${checkout} "$id" > ${path}/.git; fi`;

/** Prints the branch a worktree is on, or nothing when its folder is gone. */
export function findWorktreeProgram(checkout: string, name: string) {
  const path = quote(worktreePath(checkout, name));
  return `[ -d ${path} ] || exit 0
${fixWorktreeLinks(quote(checkout), path)}
git -C ${path} rev-parse --abbrev-ref HEAD`;
}

/**
 * Prints each worktree in the checkout's worktree folder that git can open, as its name, branch and the Unix time its
 * folder last changed, tab-separated, one per line.
 */
export function listWorktreesProgram(checkout: string) {
  return `for path in ${quote(worktreePath(checkout, ""))}*/; do
  [ -d "$path" ] || continue
  path="\${path%/}"
  ${fixWorktreeLinks(quote(checkout), '"$path"')}
  branch="$(git -C "$path" rev-parse --abbrev-ref HEAD 2>/dev/null)" || continue
  printf '%s\\t%s\\t%s\\n' "\${path##*/}" "$branch" "$(date -r "$path" +%s)"
done`;
}

/**
 * Makes a worktree on a new branch from origin's `base` when it has that branch, else from its default branch. Prints
 * the branch it started from.
 */
export function makeWorktreeProgram(checkout: string, name: string, branch: string, base: string | null) {
  const path = worktreePath(checkout, name);
  const named = base ? `git rev-parse --verify --quiet ${quote(`refs/remotes/origin/${base}`)} >/dev/null && base=${quote(base)}` : "";
  // Of two fetches at once, as by two launches, git fails the one that finds a branch already moved. Again, it works.
  // Two worktrees at once cannot both write to the repository's config, so neither notes there what its branch follows.
  return `cd ${quote(checkout)}
export GIT_TERMINAL_PROMPT=0
[ -e ${partialClone} ] || git fetch --quiet origin 2>/dev/null || git fetch --quiet origin
base=""
${named}
[ -n "$base" ] || base="$(git symbolic-ref --short refs/remotes/origin/HEAD 2>/dev/null | sed 's|^origin/||')"
[ -n "$base" ] || base="$(git rev-parse --abbrev-ref HEAD)"
mkdir -p ${quote(path.slice(0, path.lastIndexOf("/")))}
git worktree add --quiet --no-track -b ${quote(branch)} ${quote(path)} "origin/$base" >&2
${fixWorktreeLinks(quote(checkout), quote(path))}
printf '%s' "$base"`;
}

export interface WorktreeState {
  branch: string;
  sync: { base: string; ahead: number; behind: number } | null;
  ports: number[];
}

/**
 * Prints what the sidebar shows of a worktree, a tab-separated line each: `branch`, then `base` with how far it is
 * behind and ahead of origin's copy of `base` (the default branch when null), fetched first when `fetch` is set, then a
 * `port` line for each TCP port a program whose folder is in the worktree listens on: a dev server an agent started.
 * Prints nothing when the worktree is gone.
 */
export function worktreeStateProgram(checkout: string, name: string, base: string | null, fetch: boolean) {
  const path = quote(worktreePath(checkout, name));
  return `[ -d ${path} ] || exit 0
${fixWorktreeLinks(quote(checkout), path)}
printf 'branch\\t%s\\n' "$(git -C ${path} rev-parse --abbrev-ref HEAD 2>/dev/null)"
base=${quote(base ?? "")}
[ -n "$base" ] || base="$(git -C ${path} symbolic-ref --short refs/remotes/origin/HEAD 2>/dev/null | sed 's|^origin/||' || true)"
if [ -n "$base" ]; then
  ${fetch ? `(. ${root}/env 2>/dev/null; GIT_TERMINAL_PROMPT=0 timeout 20 git -C ${path} fetch --quiet origin "$base" >/dev/null 2>&1) || true` : ":"}
  counts="$(git -C ${path} rev-list --left-right --count "origin/$base...HEAD" 2>/dev/null)" && printf 'base\\t%s\\t%s\\n' "$base" "$counts"
fi
{ ss -ltnpH 2>/dev/null || true; } | while read -r _ _ _ address _ users; do
  pid="$(printf '%s' "$users" | sed -n 's/.*pid=\\([0-9]*\\).*/\\1/p')"
  [ -n "$pid" ] || continue
  case "$(readlink /proc/"$pid"/cwd 2>/dev/null)/" in ${path}/*) ;; *) continue ;; esac
  printf 'port\\t%s\\n' "\${address##*:}"
done`;
}

/** The port of the relay to a VM's dev servers (see `devRelayScript`). Providers that open only the ports a VM was made with, such as Railway, need it fixed. */
export const devRelayPort = 4797;
/** The request headers that name the dev server's port and carry the VM's OpenCode password to the relay. */
export const devRelayHeaders = { port: "x-vmbridge-port", password: "x-vmbridge-relay" };

/**
 * An HTTP relay on `listenHost` to the dev server on `localhost:<port>`, where the request's port header names the
 * port, so one port a provider opens reaches them all. It answers only requests carrying the VM's OpenCode password,
 * read from the file each time. It tells the server the request is for `localhost:<port>` and drops the proxy's
 * forwarding headers, as dev servers refuse other hosts (Vite) or check them against the page's origin (Next).
 * WebSockets pass too. It writes its process ID and port to a file once it listens.
 */
export const devRelayScript = `const http = require("http");
const net = require("net");
const fs = require("fs");
const crypto = require("crypto");
const [listen, passwordFile, file, host] = [Number(process.argv[1]), ...process.argv.slice(2)];
const digest = (text) => crypto.createHash("sha256").update(String(text)).digest();
// The dev server's port, or 0 when the request lacks the password or a port.
const target = (request) => {
  let password = "";
  try { password = fs.readFileSync(passwordFile, "utf8"); } catch {}
  if (!password || !crypto.timingSafeEqual(digest(password), digest(request.headers["${devRelayHeaders.password}"] ?? ""))) return 0;
  const port = Number(request.headers["${devRelayHeaders.port}"]);
  return Number.isInteger(port) && port > 0 && port < 65536 ? port : 0;
};
const headers = (raw, port) => {
  const kept = [];
  for (let i = 0; i < raw.length; i += 2) {
    const name = raw[i].toLowerCase();
    if (name === "forwarded" || name.startsWith("x-forwarded-") || name === "${devRelayHeaders.port}" || name === "${devRelayHeaders.password}") continue;
    kept.push(raw[i], name === "host" ? "localhost:" + port : raw[i + 1]);
  }
  return kept;
};
const server = http.createServer((request, response) => {
  const port = target(request);
  if (!port) return response.writeHead(403).end();
  const upstream = http.request({ host: "localhost", port, method: request.method, path: request.url, headers: headers(request.rawHeaders, port) }, (answer) => {
    response.writeHead(answer.statusCode, answer.rawHeaders);
    answer.pipe(response);
  });
  upstream.on("error", () => {
    if (!response.headersSent) response.writeHead(502);
    response.end();
  });
  request.pipe(upstream);
});
server.on("upgrade", (request, socket, head) => {
  const port = target(request);
  if (!port) return socket.end("HTTP/1.1 403 Forbidden\\r\\n\\r\\n");
  const upstream = net.connect({ port, host: "localhost" }, () => {
    const lines = [request.method + " " + request.url + " HTTP/1.1"];
    const kept = headers(request.rawHeaders, port);
    for (let i = 0; i < kept.length; i += 2) lines.push(kept[i] + ": " + kept[i + 1]);
    upstream.write(lines.join("\\r\\n") + "\\r\\n\\r\\n");
    upstream.write(head);
    socket.pipe(upstream).pipe(socket);
  });
  upstream.on("error", () => socket.destroy());
  socket.on("error", () => upstream.destroy());
});
server.listen(listen, host, () => fs.writeFileSync(file, process.pid + "\\t" + server.address().port));`;

export const devRelayFile = "/tmp/vmbridge-dev-relay";
/**
 * Leaves `password` in the VM's password file, which only its user can read. runProgram sends this on stdin, so it stays
 * out of process arguments.
 */
const savePassword = (password: string) => `umask 077
[[ -d ${dir} ]] || mkdir -p ${dir}
chmod 700 ${dir}
${keepPassword(password)}`;

/**
 * Starts the relay to the VM's dev servers (see `devRelayScript`) unless it runs already. It also reaches a server
 * listening only on loopback, as Vite does by default, where a provider's proxy cannot.
 */
export const devRelayProgram = (password: string) => `${savePassword(password)}
if [ -s ${devRelayFile} ] && kill -0 "$(cut -f1 ${devRelayFile})" 2>/dev/null; then exit 0; fi
rm -f ${devRelayFile}
. ${root}/env
nohup node -e ${quote(devRelayScript)} ${devRelayPort} ${passwordPath} ${devRelayFile} ${listenHost} >/dev/null 2>&1 &
for _ in $(seq 50); do [ -s ${devRelayFile} ] && exit 0; sleep 0.1; done
echo "The relay to the VM's dev servers did not start." >&2
exit 1`;

/** Reads what `worktreeStateProgram` printed, or null when the worktree is gone. */
export function readWorktreeState(output: string): WorktreeState | null {
  const state: WorktreeState = { branch: "", sync: null, ports: [] };
  for (const line of output.split("\n")) {
    const [kind, ...fields] = line.split("\t");
    if (kind === "branch") state.branch = fields[0] ?? "";
    else if (kind === "base" && fields.length === 3) {
      const [base, behind, ahead] = fields as [string, string, string];
      state.sync = { base, ahead: Number(ahead), behind: Number(behind) };
    } else if (kind === "port") {
      const port = Number(fields[0]);
      // Each address family lists a port once.
      if (Number.isInteger(port) && port > 0 && !state.ports.includes(port)) state.ports.push(port);
    }
  }
  if (!state.branch) return null;
  state.ports.sort((a, b) => a - b);
  return state;
}

/**
 * Defines `saved <path> <branch ref>`: whether nothing would be lost with a worktree and the branch it started on. No
 * uncommitted or untracked files, and no commit that is not on the remote. Work counts as saved only when git says so.
 */
const savedFunction = `pushed() { local ahead; ahead="$(git -C "$1" rev-list -1 "$2" --not --remotes 2>/dev/null)" && [ -z "$ahead" ]; }
saved() {
  local status
  status="$(git -C "$1" status --porcelain 2>/dev/null)" && [ -z "$status" ] || return 1
  pushed "$1" HEAD || return 1
  ! git -C "$1" show-ref -q --verify "$2" || pushed "$1" "$2"
}`;

/**
 * Prints the name of each of these worktrees that holds work which is nowhere else, one per line, in any order. It looks
 * at eight at once, as each reads much from a disk that is slow right after the VM wakes.
 */
export function unsavedWorktreesProgram(checkout: string, worktrees: readonly { name: string; agent: LaunchKind }[]) {
  const checks = worktrees.map(({ name, agent }, at) => `{ saved ${quote(worktreePath(checkout, name))} ${quote(`refs/heads/${agent}/${name}`)} || echo ${quote(name)}; } &${at % 8 === 7 ? "\nwait" : ""}`);
  return `${savedFunction}\n${checks.join("\n")}\nwait`;
}

/**
 * Removes a worktree and its `<agent>/<name>` branch once nothing would be lost: no uncommitted or untracked files,
 * and no commit that is not on the remote. Prints `removed`, or `kept` and the branch it is on, which an agent may have
 * changed.
 */
export function removeWorktreeProgram(checkout: string, name: string, agent: LaunchKind = "opencode") {
  const path = quote(worktreePath(checkout, name));
  const branch = quote(`refs/heads/${agent}/${name}`);
  const keep = `{ printf 'kept %s' "$(git -C ${path} branch --show-current)"; exit 0; }`;
  return `${savedFunction}
cd ${quote(checkout)}
if [ -d ${path} ]; then
  ${fixWorktreeLinks(quote(checkout), path)}
  saved ${path} ${branch} || ${keep}
  git worktree remove --force ${path}
else
  # Not after a normal removal, which needs it no more: it can delete a worktree another command is just making.
  git worktree prune
fi
# Its branch goes only once a remote has all of it, so commits left there when an agent switched away, or when the
# folder went first, stay in the checkout.
if pushed . ${branch}; then git branch -D ${quote(`${agent}/${name}`)} >/dev/null 2>&1 || true; fi
printf removed`;
}
const pidPath = `${dir}/server.pid`;

// Its data, state and cache live apart from the OpenCode that T3 runs, and from what a 1.x server here left. Its config
// does not: the skills sync writes OpenCode's instructions to the usual config folder, and the env file sets
// OPENCODE_CONFIG where a VM needs one. OpenCode keeps OPENCODE_PASSWORD out of the shells its agents run.
const startScript = `set -euo pipefail
trap "" HUP
echo $$ > ${pidPath}
. ${root}/env
OPENCODE_PASSWORD="$(<${passwordPath})"
export OPENCODE_PASSWORD XDG_DATA_HOME=${dir}/v2/data XDG_STATE_HOME=${dir}/v2/state XDG_CACHE_HOME=${dir}/v2/cache
cd "$1"
exec ${openCodeCli} serve --hostname ${listenHost} --port ${opencodePort}
`;

/**
 * Asks the server on the VM itself, so it needs no preview. Prints up for a matching server during startup,
 * busy or idle when checking activity, refused when it has another password,
 * old when it answers but is not OpenCode 2, down when nothing listens, or unknown when a request failed another way,
 * such as timing out or a server error. A different 2.x release is upgraded only when idle. The activity
 * check also returns the next scheduled run so the bridge can wake the VM in time.
 */
const probeAuth = `const auth="Basic "+Buffer.from("opencode:"+require("fs").readFileSync(process.argv[1],"utf8")).toString("base64");`;
const probeScript = `${probeAuth}
const ask=(path)=>fetch("http://127.0.0.1:${opencodePort}"+path,{headers:{authorization:auth},signal:AbortSignal.timeout(10000)});
const json=(r)=>r.json().catch((e)=>e instanceof SyntaxError?null:undefined);
const nextTimer=(enabled)=>Math.min(...enabled.map(t=>t.nextDueAt).filter(Number.isFinite));
(async()=>{
if(process.argv[2]==="schedule"){
  const response=await ask("/api/experimental/automation");
  if(!response.ok)return "unknown";
  const timers=(await response.json()).data;
  const next=nextTimer(timers.filter(t=>t.status==="active"));
  return Number.isFinite(next)?String(next):"none";
}
let r;
try{r=await ask("/api/info")}catch(e){return e?.cause?.code==="ECONNREFUSED"?"down":"unknown"}
if(r.status===401)return "refused";
if(r.status>=500)return "unknown";
const info=await json(r);
if(info===undefined)return "unknown";
if(!String(info?.version).startsWith("2."))return "old";
// The pinned server needs no replacement. Readiness uses the same check as OpenCodeServer.answers().
const outdated=info.version!=="${openCodeCliVersion}";
if(!outdated && process.argv[2]!=="activity")return "up";
try{r=await ask("/api/session/active")}catch{return "unknown"}
if(!r.ok)return "status "+r.status;
const active=await json(r);
if(!active?.data)return "unknown";
if(Object.keys(active.data).length)return outdated?"deferred":"busy";
const list=async(path)=>{
  const response=await ask(path);
  if(response.status===403 && path==="/api/experimental/automation")return [];
  if(response.status===404 && outdated)return [];
  if(!response.ok)throw Error();
  return (await response.json()).data;
};
const [timers,jobs,shells]=await Promise.all(["/api/experimental/automation","/api/experimental/job","/api/shell"].map(list));
const enabled=timers.filter(t=>t.status==="active");
if(jobs.some(j=>j.status==="running") || shells.some(s=>s.status==="running") ||
   timers.some(t=>t.running) || enabled.some(t=>t.trigger?.type==="event"))return outdated?"deferred":"busy";
const next=nextTimer(enabled);
if(outdated && process.argv[2]!=="activity")return "upgrade";
return Number.isFinite(next)?"idle "+next:"idle";
})().catch(()=>"unknown").then((s)=>process.stdout.write(s))`;
const probe = `node -e ${quote(probeScript)} ${passwordPath}`;

// Wait for the pinned CLI's listener. The bridge authenticates through the actual preview and can
// use that response for the client that woke it. Watch before reading to avoid missing a fast launch.
const waitScript = `const fs=require("node:fs");
const log=process.argv[1];
const deadline=setTimeout(()=>{console.error("OpenCode did not start within 2 minutes.");process.exit(1)},120000);
const watcher=fs.watch(log,check);
function check(){
  if(!fs.readFileSync(log,"utf8").includes("server listening on http://"))return;
  watcher.close();
  clearTimeout(deadline);
  fs.writeSync(1,"listening");
}
check()`;

/**
 * Ends the server VM Bridge started, its whole process group from the pid file, and any other `serve` on its port, as
 * one an older VM Bridge started, then waits until nothing listens there. It fails while something still does.
 */
const stopScript = `if [ -f ${pidPath} ]; then kill -TERM -- -"$(cat ${pidPath})" 2>/dev/null || true; rm -f ${pidPath}; fi
pkill -TERM -f -- "serve --hostname [0-9.]+ --port ${opencodePort}" 2>/dev/null || true
for _ in $(seq 50); do [ "$(${probe})" = down ] && exit 0; sleep 0.2; done
pkill -KILL -f -- "serve --hostname [0-9.]+ --port ${opencodePort}" 2>/dev/null || true
for _ in $(seq 10); do [ "$(${probe})" = down ] && exit 0; sleep 0.2; done
echo "VM Bridge could not stop OpenCode on the VM." >&2
exit 1`;

/**
 * Starts OpenCode in `cwd` unless it answers already, installing it first if the VM lacks it, in one program: on a
 * provider such as Boat each program is several requests. A server that answers with another password, is OpenCode 1,
 * or runs a different version while idle is replaced. An uncertain activity check never stops it. It runs in its
 * own session so it outlives the program. A new listener still needs a version check through the preview.
 */
export async function startOpenCode(box: Box, password: string, cwd: string, detail: (text: string) => void = () => {}, freshBoot = false) {
  detail("Starting OpenCode on the VM");
  const state = (
    await runProgram(
      box,
      [
        savePassword(password),
        // Before the sign-ins are read, which an install has no use for.
        toolPath,
        installOpenCodeCli,
        `. ${root}/env`,
        freshBoot ? "state=down" : `state="$(${probe})"; for _ in 1 2; do [ "$state" = unknown ] || break; sleep 1; state="$(${probe})"; done`,
        // In a subshell, as it exits once nothing listens.
        `case "$state" in up) echo up; exit 0 ;; deferred) echo deferred; exit 0 ;; unknown|status*) echo "Could not check OpenCode activity." >&2; exit 1 ;; down) ;; *) (\n${stopScript}\n) ;; esac`,
        `: > ${dir}/server.log`,
        `setsid bash -c ${quote(startScript)} _ ${quote(cwd)} >> ${dir}/server.log 2>&1 < /dev/null &`,
        `node -e ${quote(waitScript)} ${dir}/server.log`,
      ].join("\n"),
      "Starting OpenCode",
      10 * 60_000,
    )
  ).trim();
  if (state === "up" || state === "deferred" || state === "listening") return state;
  throw new Error("OpenCode did not report a startup state.");
}

/** Explicit sleep can interrupt a busy session. Ask just for timers, even when the idle check would stop early. */
export async function openCodeSchedule(box: Box) {
  const answer = await box.run(`[ -f ${passwordPath} ] && . ${root}/env && ${probe} schedule || echo unknown`, { timeoutMs: 5_000 });
  if (!answer.ok) return;
  const value = answer.stdout.trim();
  if (value === "none") return null;
  const at = Number(value);
  return value !== "" && Number.isFinite(at) ? at : undefined;
}

async function probeState(box: Box) {
  const answer = await box.run(`[ -f ${passwordPath} ] && . ${root}/env && ${probe} activity || echo down`, { timeoutMs: 20_000 });
  return answer.stdout.trim();
}

/**
 * Whether an agent may be running in OpenCode on the VM now. Only an idle answer or nothing listening says no, so a
 * server that did not answer in time is not restarted or put to sleep under a running agent. A server with another
 * password, or OpenCode 1, counts as idle: no client reaches its agents through VM Bridge, and the next request
 * replaces it.
 */
export async function openCodeBusy(box: Box, schedule?: (at: number | null) => void) {
  const state = await probeState(box);
  if (state === "idle" || state.startsWith("idle ")) {
    const at = state === "idle" ? null : Number(state.slice(5));
    if (at !== null && !Number.isFinite(at)) return true;
    schedule?.(at);
    return at !== null && at <= Date.now() + 120_000;
  }
  return !["down", "refused", "old"].includes(state);
}

/**
 * Stops OpenCode, so the next request starts it again with the env file as it is now. Providers word "not running"
 * differently, so after a failed stop, only nothing listening counts as stopped.
 */
export async function stopOpenCode(box: Box) {
  await runProgram(box, `[ -f ${passwordPath} ] || exit 0\n. ${root}/env\n${stopScript}`, "Stopping OpenCode", 30_000);
}

export class OpenCodeUnreachable extends Error {}

/** The OpenCode server on one VM, reached through its preview. The VM's password and the preview never leave this class. */
export class OpenCodeServer {
  private readonly base: URL;
  private readonly authorization: string;
  private probe?: { started: number; data: Record<string, unknown> };

  constructor(
    readonly vmId: string,
    private readonly preview: Preview,
    password: string,
    private readonly openSocket: OpenSocket,
    private readonly recheckAt = Infinity,
  ) {
    this.base = new URL(preview.url);
    this.authorization = `Basic ${btoa(`opencode:${password}`)}`;
  }

  /** Read for every request, as a kept preview's credential can change: Agent37's is the key saved now. */
  private get previewHeaders(): Record<string, string> {
    return Object.fromEntries(new Headers(this.preview.headers));
  }

  private get authorizedHeaders(): Record<string, string> {
    return { ...this.previewHeaders, authorization: this.authorization };
  }

  /** A preview with an expiry stops working then, so a new one is fetched a minute before. */
  get expiring() {
    return Date.now() >= this.recheckAt || (this.preview.expiresAt !== undefined && this.preview.expiresAt - Date.now() < 60_000);
  }

  private headers(headers: Headers, authenticate = true) {
    const own = authenticate ? this.authorizedHeaders : this.previewHeaders;
    for (const name in own) headers.set(name, own[name]!);
  }

  /** Resolve the preview and install its private credentials once for an exact, repeatable GET. */
  prepareRead(path: string, headers: Headers) {
    const url = previewTarget(this.base, path);
    this.headers(headers);
    return (signal: AbortSignal) => this.request(url, { headers, signal });
  }

  /** `path` carries its query. */
  async fetch(path: string, init: RequestInit & { headers: Headers }, authenticate = true): Promise<Response> {
    this.headers(init.headers, authenticate);
    return this.request(previewTarget(this.base, path), { ...init });
  }

  private async request(url: URL, init: RequestInit) {
    try {
      // A redirect could carry the password to another origin.
      init.redirect = "error";
      return await fetch(url, init);
    } catch {
      // Fetch errors can include the preview URL, which may hold credentials.
      throw new OpenCodeUnreachable(`OpenCode on VM ${this.vmId} did not answer.`);
    }
  }

  /** Whether `folder` is on the VM: OpenCode finds no location for one that is not (404). Null when it could not say. */
  async hasFolder(folder: string) {
    const query = new URLSearchParams({ "location[directory]": folder });
    const response = await this.fetch(`/api/location?${query}`, { headers: new Headers(), signal: AbortSignal.timeout(10_000) });
    await response.body?.cancel();
    if (response.ok) return true;
    return response.status === 404 ? false : null;
  }

  /** Reuse only the pinned version. The startup probe defers upgrades while work is active. */
  async answers() {
    try {
      const started = performance.now();
      const response = await this.fetch("/api/info", { headers: new Headers(), signal: AbortSignal.timeout(5000) });
      if (!response.ok) {
        await response.body?.cancel();
        return false;
      }
      const data = (await response.json()) as Record<string, unknown>;
      if (data.version !== openCodeCliVersion) return false;
      this.probe = { started, data };
      return true;
    } catch {
      return false;
    }
  }

  /** The wake already made this GET. Only a request pending before the probe began can use its answer. */
  takeWakeInfo(requested: number) {
    const probe = this.probe;
    this.probe = undefined;
    return probe && probe.started >= requested ? probe.data : null;
  }

  async socket(path: string, browser?: Headers, authenticate = true): Promise<WebSocket> {
    const url = previewTarget(this.base, path);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    try {
      const headers = authenticate ? this.authorizedHeaders : this.previewHeaders;
      if (!browser) return await this.openSocket(url, headers, 15_000);
      const forwarded = { ...headers };
      for (const suffix of ["ticket", "session", "connection", "protocol"]) {
        const key = "x-opencode-browser-" + suffix;
        const value = browser.get(key);
        if (value) forwarded[key] = value;
      }
      return await this.openSocket(url, forwarded, 15_000);
    } catch {
      throw new OpenCodeUnreachable(`Cannot open an OpenCode socket on VM ${this.vmId}.`);
    }
  }
}
