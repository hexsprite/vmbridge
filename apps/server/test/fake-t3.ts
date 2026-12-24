// A stand-in for the `t3` command on the folder VMs (see folder-vms.ts). A real process, which keeps its data under
// `--base-dir` as T3 does, so what it lists after a move is what was copied. It notes what it ran in `journal`, beside
// the VM's /workspace, which no move copies.
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

interface State {
  environmentId: string;
  tokens: string[];
  projects: object[];
  threads: { id: string; status: string }[];
  archivedThreads: object[];
  /** Automations: T3 runs those that are due as it starts, and webhook ones when asked at their path. */
  tasks: { id: string; nextRunAt?: string; webhook?: { path: string } }[];
  messages: string[];
}

const args = process.argv.slice(2);
const option = (name: string) => args[args.indexOf(name) + 1]!;
if (args[0] === "--version") {
  console.log("t3 v1.0.0");
  process.exit(0);
}

const base = option("--base-dir");
const file = join(base, "userdata/state.json");
const journal = (line: string) => appendFileSync(resolve(base, "../../../journal"), `${line}\n`);
const load = (): State => JSON.parse(readFileSync(file, "utf8")) as State;
const change = (update: (state: State) => void) => {
  const state = load();
  update(state);
  writeFileSync(file, JSON.stringify(state));
};
if (!existsSync(file)) {
  mkdirSync(join(base, "userdata"), { recursive: true });
  writeFileSync(file, JSON.stringify({ environmentId: crypto.randomUUID(), tokens: [], projects: [], threads: [], archivedThreads: [], tasks: [], messages: [] } satisfies State));
}

if (args[0] === "auth") {
  const token = crypto.randomUUID();
  change((state) => state.tokens.push(token));
  console.log(token);
  process.exit(0);
}

const descriptor = () => ({ environmentId: load().environmentId, orchestrationProtocolVersion: 2, serverVersion: "1.0.0", capabilities: {} });
const shell = () => {
  const { projects, threads, archivedThreads, messages } = load();
  return { projects, threads, archivedThreads, snapshotSequence: messages.length + 1 };
};
Bun.serve({
  hostname: "127.0.0.1",
  port: Number(option("--port")),
  fetch(request, server) {
    const { pathname } = new URL(request.url);
    if (pathname === "/.well-known/t3/environment") return Response.json(descriptor());
    if (pathname === "/ws" && server.upgrade(request, { data: undefined })) return undefined;
    const hook = load().tasks.find((task) => task.webhook?.path === pathname);
    if (hook) {
      journal(`webhook ${hook.id}`);
      return Response.json({});
    }
    if (!load().tokens.includes(request.headers.get("authorization")?.replace("Bearer ", "") ?? "")) return new Response(null, { status: 401 });
    if (pathname === "/api/auth/websocket-ticket/rpc") return Response.json({ ticket: "ticket" });
    if (pathname === "/api/orchestration/shell") return Response.json(shell());
    const thread = /^\/api\/orchestration\/threads\/(.+)$/.exec(pathname)?.[1];
    if (thread) return Response.json({ projection: { thread: { id: thread }, updatedAt: new Date(0).toISOString(), turnItems: [], visibleTurnItems: [] } });
    if (pathname === "/api/projects") return Response.json({ projects: load().projects });
    if (pathname === "/api/projects/mutate") return Response.json({});
    return new Response(null, { status: 404 });
  },
  websocket: {
    message(socket, raw) {
      const { _tag, id, tag, payload } = JSON.parse(String(raw)) as { _tag: string; id: string; tag: string; payload: { message?: { text: string } } };
      if (_tag !== "Request") return;
      if (tag === "orchestration.subscribeShell") socket.send(JSON.stringify({ _tag: "Chunk", requestId: id, values: [{ kind: "snapshot", snapshot: shell() }] }));
      if (tag === "scheduledTasks.subscribe") socket.send(JSON.stringify({ _tag: "Chunk", requestId: id, values: [{ tasks: load().tasks }] }));
      if (/subscribe/i.test(tag)) return;
      let value: unknown = null;
      if (tag === "server.getConfig") value = { environment: descriptor(), providers: [], settings: {} };
      if (tag === "orchestration.dispatchCommand") {
        const text = payload.message?.text;
        if (text) {
          change((state) => state.messages.push(text));
          journal(`message ${text}`);
        }
        value = { sequence: load().messages.length + 1 };
      }
      socket.send(JSON.stringify({ _tag: "Exit", requestId: id, exit: { _tag: "Success", value } }));
    },
  },
});
journal("start");
for (const task of load().tasks) if (task.nextRunAt && Date.parse(task.nextRunAt) <= Date.now()) journal(`automation ${task.id}`);
process.on("SIGTERM", () => {
  journal("stop");
  process.exit(0);
});
