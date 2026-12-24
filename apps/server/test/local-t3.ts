import { connect, type Socket } from "node:net";
import type { Server, ServerWebSocket, Subprocess } from "bun";

interface Tunnel {
  vm: string;
  /** This computer's end of a tunnel. */
  tcp: Socket;
}
export type LocalSocket = { vm: string } | Tunnel;

interface Terminal {
  vm: string;
  threadId: string;
  child: Subprocess;
  /** Its output so far, by sequence. */
  output: string[];
  watchers: Set<(event: object) => void>;
}

/**
 * What a VM's T3 does with the VM itself, for `localVms`: lists the servers on it, carries raw TCP to them, and runs
 * shells in real terminals, in the VM's `home`. As every VM here is this computer, `servers` says which port of this
 * computer a VM's port is.
 */
export function localT3(home: (vm: string) => string) {
  const servers = new Map<string, Map<number, number>>();
  const terminals = new Map<string, Terminal>();
  /** How often each VM's T3 started again, which gives it a new ID for its terminals. */
  const restarts = new Map<string, number>();
  const listed = (vm: string) => [...(servers.get(vm)?.keys() ?? [])].map((port) => ({ host: "localhost", port, url: `http://localhost:${port}`, terminal: null }));

  function start(vm: string, threadId: string, cols: number, rows: number) {
    const decoder = new TextDecoder();
    const tell = (event: object) => {
      for (const watcher of terminal.watchers) watcher(event);
    };
    const child = Bun.spawn(["bash", "--norc", "--noprofile"], {
      cwd: `${home(vm)}/workspace`,
      env: { PATH: process.env.PATH ?? "", HOME: home(vm), PS1: "vm$ ", TERM: "xterm-256color" },
      terminal: {
        cols,
        rows,
        data(_, bytes) {
          const data = decoder.decode(bytes, { stream: true });
          terminal.output.push(data);
          tell({ type: "output", data, sequence: terminal.output.length });
        },
      },
    });
    const terminal: Terminal = { vm, threadId, child, output: [], watchers: new Set() };
    terminals.set(threadId, terminal);
    void child.exited.then(async () => {
      // Its last output is still on the way.
      await Bun.sleep(50);
      tell({ type: "exited", exitCode: child.exitCode, exitSignal: null });
    });
    return terminal;
  }

  /** Answers T3's requests about terminals. False for any other. */
  function terminalRequest(socket: ServerWebSocket<LocalSocket>, id: string, tag: string, payload: Record<string, unknown>) {
    const { vm } = socket.data;
    const chunk = (event: object) => void socket.send(JSON.stringify({ _tag: "Chunk", requestId: id, values: [event] }));
    const exit = (exit: object) => void socket.send(JSON.stringify({ _tag: "Exit", requestId: id, exit }));
    const threadId = String(payload.threadId);
    if (tag === "subscribeTerminalMetadata") {
      const own = [...terminals.values()].filter((terminal) => terminal.vm === vm);
      chunk({ type: "snapshot", managerId: `manager${restarts.get(vm) ?? 0}`, terminals: own.map(({ threadId }) => ({ threadId, terminalId: "shell", cwd: "/workspace", status: "running" })) });
      return true;
    }
    if (!tag.startsWith("terminal.")) return false;
    if (tag === "terminal.attach") {
      const terminal = terminals.get(threadId) ?? start(vm, threadId, Number(payload.cols), Number(payload.rows));
      terminal.watchers.add(chunk);
      const after = typeof payload.afterSequence === "number" ? payload.afterSequence : 0;
      const { output, child } = terminal;
      const snapshot = { status: "running", pid: child.pid, history: output.slice(after).join(""), sequence: output.length, sessionGeneration: String(child.pid), incremental: after > 0 };
      chunk({ type: "snapshot", snapshot });
      return true;
    }
    const terminal = terminals.get(threadId);
    if (tag === "terminal.close") {
      terminals.delete(threadId);
      terminal?.child.kill("SIGHUP");
    } else if (!terminal || (payload.expectedPid !== undefined && payload.expectedPid !== terminal.child.pid)) {
      exit({ _tag: "Failure", cause: [{ _tag: "Fail", error: { message: "The terminal process changed." } }] });
      return true;
    } else if (tag === "terminal.write") terminal.child.terminal!.write(String(payload.data));
    else if (tag === "terminal.resize") terminal.child.terminal!.resize(Number(payload.cols), Number(payload.rows));
    exit({ _tag: "Success", value: null });
    return true;
  }

  return {
    servers,
    terminals,

    /** A request only this answers. Null for any other. */
    async fetch(request: Request, server: Server<LocalSocket>, vm: string) {
      const url = new URL(request.url);
      if (url.pathname === "/api/auth/websocket-ticket/media") return Response.json({ ticket: "media" });
      if (url.pathname !== "/api/preview/tunnel") return null;
      const port = servers.get(vm)?.get(Number(url.searchParams.get("port")));
      const tcp = connect({ host: "127.0.0.1", port: port ?? 0, allowHalfOpen: true });
      tcp.pause();
      const opened = await new Promise<boolean>((resolve) => tcp.once("connect", () => resolve(true)).once("error", () => resolve(false)));
      if (!opened) return new Response(null, { status: 502, headers: { "x-t3-tunnel-port-refused": "1" } });
      return server.upgrade(request, { data: { vm, tcp } }) ? undefined : new Response(null, { status: 400 });
    },

    /** Whether it was a request only this answers, over the RPC socket. */
    request(socket: ServerWebSocket<LocalSocket>, id: string, tag: string, payload: Record<string, unknown>) {
      if (tag !== "subscribeDiscoveredLocalServers") return terminalRequest(socket, id, tag, payload);
      const list = { servers: listed(socket.data.vm), scannedAt: new Date().toISOString() };
      socket.send(JSON.stringify({ _tag: "Chunk", requestId: id, values: [list] }));
      return true;
    },

    opened(socket: ServerWebSocket<LocalSocket>) {
      if (!("tcp" in socket.data)) return;
      const { tcp } = socket.data;
      tcp.on("data", (bytes) => {
        // Compressed for whoever takes it, as T3 does.
        socket.send(bytes, true);
        // T3 waits here too. Bun would drop what goes past its limit.
        if (socket.getBufferedAmount() > 1024 * 1024) tcp.pause();
      });
      // T3 ends a tunnel when either side does.
      tcp.on("end", () => socket.close(1000)).on("error", () => socket.close(1011));
      tcp.resume();
    },
    drained(socket: ServerWebSocket<LocalSocket>) {
      if ("tcp" in socket.data) socket.data.tcp.resume();
    },
    closed(socket: ServerWebSocket<LocalSocket>) {
      if ("tcp" in socket.data) socket.data.tcp.destroy();
    },
    /** The VM lost its memory, as on a provider that keeps only the disk of a sleeping VM. */
    forget(vm: string) {
      restarts.set(vm, (restarts.get(vm) ?? 0) + 1);
      for (const [threadId, terminal] of terminals) {
        if (terminal.vm !== vm) continue;
        terminal.child.kill("SIGKILL");
        terminals.delete(threadId);
      }
    },
    stop() {
      for (const { child } of terminals.values()) child.kill("SIGKILL");
    },
  };
}
