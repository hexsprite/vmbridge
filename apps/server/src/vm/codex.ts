// `codex app-server` on a VM, beside T3, for the user's own Codex app that connects through VM Bridge (see gateway/codex.ts).
import type { Box } from "../providers/index.ts";
import { keepPassword, passwordPath } from "./opencode.ts";
import { checkoutRoot, quote, root, runProgram } from "./runtime.ts";

/** Only on the VM's loopback. VM Bridge reaches it through the relay to the VM's dev servers (see `devRelayScript`). */
export const codexPort = 4798;
const dir = `${root}/codex-server`;
const pidPath = `${dir}/server.pid`;
const logPath = `${dir}/server.log`;
/** The password the running server started with, as it reads the file only then. */
const tokenPath = `${dir}/token`;

// CODEX_HOME is the one T3's Codex uses, so both see the same sign-in, skills and threads.
// The program that starts it keeps its files private. What agents write gets the usual modes.
const startScript = `set -euo pipefail
trap "" HUP
umask 022
echo $$ > ${pidPath}
cd ${checkoutRoot}
exec codex app-server --listen ws://127.0.0.1:${codexPort} --ws-auth capability-token --ws-token-file ${tokenPath}
`;

/** Exits 0 once the server answers, or 1 when it has not within the milliseconds given. */
const answersScript = `const until=Date.now()+Number(process.argv[1]);
const ask=()=>fetch("http://127.0.0.1:${codexPort}/readyz").then((r)=>process.exit(r.ok?0:1),()=>Date.now()<until?setTimeout(ask,100):process.exit(1));
ask()`;
const answers = (waitMs: number) => `node -e ${quote(answersScript)} ${waitMs}`;

/**
 * Ends the server when one answers, with its whole process group. Only then is the pid file about it: a VM's disk
 * outlives its processes, so after a sleep the number in it can belong to something else.
 */
const stopScript = `if [ -f ${pidPath} ] && ${answers(0)}; then
  pid="$(cat ${pidPath})"
  kill -TERM -- -"$pid" 2>/dev/null || true
  for _ in $(seq 50); do kill -0 -- -"$pid" 2>/dev/null || break; sleep 0.1; done
  kill -KILL -- -"$pid" 2>/dev/null || true
fi
rm -f ${pidPath}`;

/**
 * Starts Codex's server unless it answers already. A Codex from before the server could ask for a token is updated
 * first: setup installs Codex once and leaves it at that version. The server runs in its own session so it outlives
 * the program, and one started with another password is replaced.
 */
export async function startCodex(box: Box, password: string, detail: (text: string) => void = () => {}) {
  detail("Starting Codex on the VM");
  await runProgram(
    box,
    `umask 077
mkdir -p ${dir}
${keepPassword(password)}
. ${root}/env
if ! cmp -s ${passwordPath} ${tokenPath}; then
${stopScript}
cp ${passwordPath} ${tokenPath}
fi
if ${answers(0)}; then exit 0; fi
if ! codex app-server --help 2>/dev/null | grep -q -- --ws-token-file; then
  npm install -g --prefix ${root}/npm --no-audit --no-fund --loglevel=error @openai/codex@latest
fi
setsid bash -c ${quote(startScript)} > ${logPath} 2>&1 < /dev/null &
${answers(60_000)} || { echo "Codex did not start within a minute." >&2; tail -n 5 ${logPath} >&2; exit 1; }`,
    "Starting Codex",
    10 * 60_000,
  );
}

/**
 * Asks the server on the VM itself, as a client of its own. Prints busy while a turn runs in any thread it has open,
 * which goes on after the app that started it disconnects, and waits for an approval too. Prints idle when none does,
 * down when nothing listens, or unknown when it could not tell. With `threads`, it prints each open thread's folder and
 * whether it works on its own instead of busy or idle.
 */
const activityScript = `const listing=process.argv[1]==="threads";
const threads=[];
const answer=(text)=>{process.stdout.write(text);process.exit(0)};
setTimeout(()=>answer("unknown"),10000);
const token=require("fs").readFileSync(${JSON.stringify(tokenPath)},"utf8");
fetch("http://127.0.0.1:${codexPort}/readyz").then(()=>{
  const socket=new WebSocket("ws://127.0.0.1:${codexPort}",{headers:{authorization:"Bearer "+token}});
  const ask=(id,method,params)=>socket.send(JSON.stringify({id,method,params}));
  let left;
  socket.onerror=socket.onclose=()=>answer("unknown");
  socket.onopen=()=>ask("hello","initialize",{clientInfo:{name:"vmbridge",version:"1"}});
  socket.onmessage=({data})=>{
    const {id,result,error}=JSON.parse(data);
    if(id===undefined)return;
    if(error)return answer("unknown");
    if(id==="hello"){socket.send('{"method":"initialized"}');return ask("threads","thread/loaded/list",{})}
    if(id==="threads"){
      left=result.data.length;
      if(!left)return answer(listing?"[]":"idle");
      for(const threadId of result.data)ask(threadId,"thread/read",{threadId});
      return;
    }
    const {cwd,status}=result.thread;
    if(status.type==="active"&&!listing)return answer("busy");
    threads.push({cwd,working:status.type==="active"&&!status.activeFlags?.length});
    if(!--left)answer(listing?JSON.stringify(threads):"idle");
  };
},(error)=>answer(error?.cause?.code==="ECONNREFUSED"?"down":"unknown"))`;

// Node 20 has WebSocket only behind the flag. Later versions take the flag and ignore it.
async function ask(box: Box, what: "activity" | "threads") {
  const program = `. ${root}/env && node --experimental-websocket -e ${quote(activityScript)} ${what}`;
  const { stdout } = await box.run(`if [ -f ${tokenPath} ]; then ${program}; else echo down; fi`, { timeoutMs: 20_000 });
  return stdout.trim();
}

/**
 * Whether Codex may be working for `vb codex` on the VM now. As with OpenCode, only an idle answer or nothing
 * listening says no.
 */
export async function codexBusy(box: Box) {
  return !["idle", "down"].includes(await ask(box, "activity"));
}

/** The folders Codex works in now. A turn that waits for an approval or an answer does not count. */
export async function codexFolders(box: Box) {
  const answer = await ask(box, "threads");
  if (answer === "down") return new Set<string>();
  if (!answer.startsWith("[")) throw new Error("Codex did not say what it works on.");
  return new Set((JSON.parse(answer) as { cwd: string; working: boolean }[]).flatMap(({ cwd, working }) => (working ? [cwd] : [])));
}

/** Stops Codex's server, so the next connection starts it again with the env file as it is now. */
export async function stopCodex(box: Box) {
  await runProgram(box, `[ -f ${pidPath} ] || exit 0\n. ${root}/env\n${stopScript}`, "Stopping Codex", 30_000);
}
