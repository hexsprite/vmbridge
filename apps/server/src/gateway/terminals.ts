import { shellThreadPrefix } from "@vmbridge/contracts";
import { message, NotTrusted } from "../fleet.ts";
import type { Backend, Frame } from "../vm/backend.ts";
import type { Hub } from "./hub.ts";
import type { RpcClient } from "./rpc.ts";
import { agentIn, isAgentReport, quitsAgent } from "./terminal-launch.ts";
import { str, type Wire } from "./types.ts";

/** One terminal request from one client, as `Rpc` hands it over. */
export interface TerminalCall {
  id: string | number;
  tag: string;
  payload: Wire;
  client: RpcClient;
  /** Set to leave the request out of the traffic log. See `Rpc.handle`. */
  forwarded?: boolean;
}

/** How often a VM a terminal holds awake pushes back its provider's auto-stop timer. */
export const keepAliveMs = 60_000;
/** Terminal input counts as activity on its VM, noted at most this often. */
const touchEveryMs = 60_000;
/** Project script variables hold client paths, under names `translate` does not take for paths. */
const pathVariables = new Set(["T3CODE_PROJECT_ROOT", "T3CODE_WORKTREE_PATH"]);

/** What one VM's T3 last listed of its terminals, from its metadata stream. */
interface VmTerminals {
  /** T3's ID for its terminal manager, which changes when T3 restarts. Null until the first snapshot. */
  managerId: string | null;
  /** By `threadId` and `terminalId`, with client paths. Includes drafts still hosted on this VM. */
  terminals: Map<string, Wire>;
  stop: () => void;
  /** Set while a command runs in one of them. Releases the lease that keeps the VM awake. */
  release?: () => void;
}

/** Only routing information survives a bridge restart. */
export interface DraftOwner {
  threadId: string;
  terminalId: string;
  vmId: string;
  /** The last T3 manager that actually listed this terminal. */
  managerId?: string;
}

interface Grid {
  cols: number;
  rows: number;
}

interface Viewer {
  terminals: Map<string, { streams: number; grid?: Grid }>;
  connection?: { main: Backend; ready: Promise<Backend>; socket?: Backend };
  /** Aborts once the client is gone and did not come back. */
  leaving: AbortController;
}

function grid(payload: Wire): Grid | undefined {
  const { cols, rows } = payload;
  // Don't let an invalid resize poison every subsequent reattach.
  if (typeof cols !== "number" || !Number.isInteger(cols) || cols < 1 || cols > 1000) return;
  if (typeof rows !== "number" || !Number.isInteger(rows) || rows < 1 || rows > 500) return;
  return { cols, rows };
}

function failureFrame(error: unknown): Frame {
  return { _tag: "Exit", exit: { _tag: "Failure", cause: [{ _tag: "Die", defect: message(error) }] } };
}

const isShell = (terminal: Wire) => String(terminal.threadId).startsWith(shellThreadPrefix);
const key = (terminal: Wire | DraftOwner) => JSON.stringify([terminal.threadId, terminal.terminalId]);

/**
 * T3's terminals, for a fleet. A terminal runs on its thread's VM unless it opened on another VM before placement.
 * Every terminal stream VM Bridge passes on stays open while the VM sleeps or reconnects, and attaches
 * again once it is back from where the client is, so the client keeps its output and gets only what it missed.
 *
 * Input is never held or sent again: a write to a VM that is not connected fails. Opening or closing a terminal wakes
 * its VM, as does attaching one the client did not have attached before. Re-attaching (`resume`) and observing do not,
 * and neither does quitting an agent that `vb` started in one.
 *
 * VM Bridge keeps one metadata stream open to every awake VM, merged into one for clients. While a command runs in a
 * terminal, its VM holds a lease, so it does not sleep or restart under it.
 */
export class Terminals {
  readonly handlers: Record<string, (call: TerminalCall) => unknown> = {
    "terminal.open": (call) => this.wakeAndSend(call),
    "terminal.close": (call) => this.wakeAndSend(call),
    "terminal.attach": (call) => this.follow(call),
    "terminal.observe": (call) => this.follow(call),
    "terminal.write": (call) => this.input(call),
    "terminal.resize": (call) => this.input(call),
    "terminal.clear": (call) => this.input(call),
    subscribeTerminalMetadata: (call) => this.metadata(call),
  };
  /** Draft terminals keep their original host even when the thread is later placed elsewhere. */
  private readonly drafts = new Map<string, DraftOwner & { pending: number; confirmed: boolean }>();
  // RpcClient is rebuilt per message. Its cancellation map belongs to the socket, even across tabs of one device.
  private readonly viewers = new WeakMap<RpcClient["cancels"], Map<string, Viewer>>();
  private readonly sleeping = new Map<string, Wire[]>();
  private readonly vms = new Map<string, VmTerminals>();
  private readonly watchers = new Set<(event: Wire) => void>();
  private readonly touched = new Map<string, number>();
  /** The shells a `vb shell` shows now. Nothing else can show them, so any other is closed (see `closeShell`). */
  private readonly shells = new Set<string>();

  constructor(private readonly hub: Hub) {
    const owners = hub.settings.get("terminalOwners");
    for (const owner of owners) {
      const state = hub.store.vmState(owner.vmId);
      if (state && state !== "gone") this.drafts.set(key(owner), { ...owner, pending: 0, confirmed: true });
    }
    if (this.drafts.size !== owners.length) this.saveDrafts();
    hub.on("awake", (vmId) => this.watch(vmId));
    hub.on("offline", (vmId) => {
      this.unwatch(vmId);
      const vm = hub.store.vm(vmId);
      if (!vm || vm.state === "gone") {
        for (const terminal of this.sleeping.get(vmId) ?? []) {
          this.broadcast({ type: "remove", ...terminal });
        }
        this.sleeping.delete(vmId);
        this.touched.delete(vmId);
        this.forget(vmId);
      }
    });
    for (const vmId of hub.fleet.connected()) this.watch(vmId);
  }

  private saveDrafts() {
    const owners: DraftOwner[] = [];
    for (const { confirmed, threadId, terminalId, vmId, managerId } of this.drafts.values()) {
      if (confirmed) owners.push({ threadId, terminalId, vmId, managerId });
    }
    this.hub.settings.set("terminalOwners", owners);
  }

  private owner(terminal: Wire) {
    return this.drafts.get(key(terminal))?.vmId ?? this.hub.store.threadVm(String(terminal.threadId));
  }

  /** Reserve the draft before waking. A failed launch must not unpin another successful one. */
  private placement(payload: Wire) {
    const id = key(payload);
    let draft = this.drafts.get(id);
    if (!draft) {
      const placed = this.hub.store.threadVm(String(payload.threadId));
      if (placed) return { vmId: placed };
      const vmId = this.hub.route({ cwd: payload.cwd, worktreePath: payload.worktreePath });
      draft = { threadId: String(payload.threadId), terminalId: String(payload.terminalId), vmId, pending: 0, confirmed: false };
      this.drafts.set(id, draft);
    }
    draft.pending++;
    let settled = false;
    return {
      vmId: draft.vmId,
      settle: (confirmed: boolean) => {
        if (settled) return;
        settled = true;
        draft.pending--;
        if (this.drafts.get(id) !== draft || draft.confirmed) return;
        if (confirmed) {
          draft.confirmed = true;
          this.saveDrafts();
        } else if (!draft.pending) this.drafts.delete(id);
      },
    };
  }

  private closeHosts(payload: Wire) {
    const hosts = new Set<string>();
    const owner = payload.terminalId === undefined ? this.hub.store.threadVm(String(payload.threadId)) : this.owner(payload);
    if (owner && this.hub.store.vmState(owner) !== "gone") hosts.add(owner);
    if (payload.terminalId === undefined) {
      for (const draft of this.drafts.values()) if (draft.threadId === payload.threadId) hosts.add(draft.vmId);
    }
    return hosts;
  }

  private forget(vmId: string, terminal?: Wire) {
    let changed = false;
    for (const [id, draft] of this.drafts) {
      if (draft.vmId !== vmId || (terminal && draft.threadId !== terminal.threadId)) continue;
      if (terminal?.terminalId !== undefined && draft.terminalId !== terminal.terminalId) continue;
      this.drafts.delete(id);
      changed ||= draft.confirmed;
    }
    if (changed) this.saveDrafts();
  }

  /** A launch request with client paths made the VM's, including those in the project script variables. */
  private launch(payload: Wire, vmId: string): Wire {
    const { env, ...options } = payload;
    const input = this.hub.into(options, vmId);
    if (!env) return input;
    const paths = Object.entries(env).map(([name, value]) =>
      pathVariables.has(name) && typeof value === "string" ? [name, this.hub.into({ path: value }, vmId).path] : [name, value],
    );
    return { ...input, env: Object.fromEntries(paths) };
  }

  /**
   * `terminal.open` and `terminal.close`, which someone asked for: they wake the VM, which holds a lease until T3
   * answers. A client that interrupts or leaves while it wakes gets nothing sent for it.
   */
  private async wakeAndSend(call: TerminalCall) {
    const { client, payload } = call;
    const id = String(call.id);
    const launch = call.tag === "terminal.open" ? this.placement(payload) : undefined;
    // `vb` closes an agent's terminal as it quits. On a sleeping VM it stays, and opening its worktree shows it again.
    const quitting = !launch && agentIn(payload) !== undefined;
    const hosts = launch ? [launch.vmId] : [...this.closeHosts(payload)].filter((vmId) => !quitting || this.hub.fleet.backend(vmId));
    if (!hosts.length) {
      client.send({ _tag: "Exit", requestId: call.id, exit: { _tag: "Success", value: null } });
      return;
    }

    // A thread-wide close may span draft hosts and the placed thread. Finish every host, but reply only once.
    const pending = new Map(hosts.map((vmId) => [vmId, this.hub.fleet.lease(vmId)] as const));
    let failure: Frame | undefined;
    const cancel = () => {
      for (const stop of pending.values()) stop();
      pending.clear();
      launch?.settle?.(false);
    };
    client.cancels.set(id, cancel);
    await Promise.all(
      hosts.map(async (vmId) => {
        const release = pending.get(vmId)!;
        const finish = (frame: Frame) => {
          if (frame._tag !== "Exit" || !pending.delete(vmId)) return;
          release();
          const ok = (frame.exit as Wire)._tag === "Success";
          launch?.settle?.(ok);
          if (ok && !launch) this.forget(vmId, payload);
          const answer = this.hub.out(frame, vmId) as Frame;
          if (!ok) failure ??= answer;
          if (pending.size) return;
          client.cancels.delete(id);
          client.send({ ...(failure ?? answer), requestId: call.id });
        };
        try {
          const backend = await this.hub.fleet.ensure(vmId);
          if (!pending.has(vmId)) return;
          if (!client.open()) return cancel();
          const stop = backend.request(call.tag, launch ? this.launch(payload, vmId) : payload, finish);
          if (pending.has(vmId))
            pending.set(vmId, () => {
              release();
              stop();
            });
        } catch (error) {
          finish(failureFrame(error));
        }
      }),
    );
  }

  /**
   * `terminal.write`, `terminal.resize` and `terminal.clear`, only to a connected VM. Input for one that is not
   * connected fails rather than wait, and starts waking it when it sleeps.
   */
  private input(call: TerminalCall) {
    const { client, payload } = call;
    const vmId = this.owner(payload);
    if (!vmId) throw new Error("This terminal has no VM.");
    const main = this.hub.fleet.backend(vmId);
    const viewer = this.viewers.get(client.cancels)?.get(vmId);
    const terminal = viewer?.terminals.get(key(payload));
    const connection = viewer?.connection;
    // Never fall back to the shared socket while this viewer reconnects. That would change the
    // sender T3 uses for split writes and query replies. Clear has no viewer identity.
    let backend = main;
    if (terminal && call.tag !== "terminal.clear") backend = connection?.main === main ? connection?.socket : undefined;
    if (!backend?.open) {
      if (!main && call.tag === "terminal.write" && !isAgentReport(payload) && !quitsAgent(payload)) {
        this.hub.prewake(vmId, "terminal input", agentIn(payload) ? viewer?.leaving.signal : undefined);
      }
      throw new Error("This terminal's VM is not connected, so nothing was sent. Try again once the terminal is back.");
    }
    if (call.tag === "terminal.write" && !isAgentReport(payload)) this.touch(vmId);
    if (call.tag !== "terminal.clear") call.forwarded = true;
    const id = String(call.id);
    let done = false;
    const stop = backend.request(call.tag, payload, (frame) => {
      if (frame._tag !== "Exit") return;
      done = true;
      client.cancels.delete(id);
      const answer = (frame.exit as Wire)._tag === "Success" ? frame : (this.hub.out(frame, vmId) as Frame);
      client.send({ ...answer, requestId: call.id });
    });
    if (!done) client.cancels.set(id, stop);
    if (terminal && call.tag === "terminal.resize") terminal.grid = grid(payload) ?? terminal.grid;
  }

  private touch(vmId: string) {
    const now = Date.now();
    if (now - (this.touched.get(vmId) ?? 0) < touchEveryMs) return;
    this.touched.set(vmId, now);
    this.hub.fleet.touch(vmId, now);
  }

  /** Multiple streams of the same client share one T3 viewer and its last reported size. */
  private retain(client: RpcClient, vmId: string, payload: Wire) {
    const hosts = this.viewers.get(client.cancels) ?? new Map<string, Viewer>();
    this.viewers.set(client.cancels, hosts);
    const viewer: Viewer = hosts.get(vmId) ?? { terminals: new Map(), leaving: new AbortController() };
    hosts.set(vmId, viewer);
    const id = key(payload);
    const terminal = viewer.terminals.get(id) ?? { streams: 0 };
    terminal.streams++;
    terminal.grid ??= grid(payload);
    viewer.terminals.set(id, terminal);
    return {
      terminal,
      socket: (main: Backend) => {
        const current = viewer.connection;
        if (current?.main === main && (!current.socket || current.socket.open)) return current.ready;
        const connection: Viewer["connection"] = { main, ready: main.connectViewer() };
        viewer.connection = connection;
        void connection.ready.then(
          (socket) => {
            if (viewer.connection !== connection || !viewer.terminals.size) return socket.close();
            connection.socket = socket;
          },
          () => {
            if (viewer.connection === connection) viewer.connection = undefined;
          },
        );
        return connection.ready;
      },
      release: () => {
        if (--terminal.streams === 0) viewer.terminals.delete(id);
        if (viewer.terminals.size) return;
        hosts.delete(vmId);
        setTimeout(() => viewer.leaving.abort(), this.hub.fleet.leaveMs);
        void viewer.connection?.socket?.close();
      },
    };
  }

  /**
   * `terminal.attach` and `terminal.observe`. The client's stream outlives the VM's: when the VM sleeps or its socket
   * drops, it waits, and attaches again once the VM is back. That attach resumes the session (it does not apply a
   * fresh launch's settings again) and asks for output after the last the client got, as T3 clients do when they
   * reconnect. The stream ends when T3 ends it or the VM is removed.
   */
  private async follow(call: TerminalCall) {
    const { client, payload } = call;
    const id = String(call.id);
    const attaching = call.tag === "terminal.attach";
    const placement = attaching ? this.placement(payload) : undefined;
    const vmId = placement?.vmId ?? this.owner(payload);
    if (!vmId) throw new Error("This terminal has no VM.");
    const viewer = attaching ? this.retain(client, vmId, payload) : undefined;
    const shell = attaching && isShell(payload);
    if (shell) this.shells.add(key(payload));
    const firstAttach = attaching && payload.resume !== true;
    let release = firstAttach ? this.hub.fleet.lease(vmId) : undefined;
    const initialized = () => {
      release?.();
      release = undefined;
    };
    // An agent draws all it does here, what the person types too, which `input` leaves out of the log.
    const agent = attaching ? agentIn(payload) : undefined;
    const passed = agent && this.hub.traffic.session({ operation: `${agent.label} session`, clientId: client.clientId, vmId });
    let closed = false;
    let upstream: { main: Backend; stop?: () => void } | undefined;
    // Where the client's copy is, from what this stream passed on. T3 sends what came after while its session lives.
    let generation = str(payload.sessionGeneration) ?? null;
    let last = typeof payload.afterSequence === "number" ? payload.afterSequence : null;
    let replied = false;

    const track = (event: Wire) => {
      const snapshot = event.type === "snapshot" || event.type === "restarted" ? (event.snapshot as Wire) : undefined;
      if (snapshot) {
        const continues = event.type === "snapshot" && snapshot.incremental === true && snapshot.sessionGeneration === generation;
        if (!continues) {
          generation = str(snapshot.sessionGeneration) ?? null;
          last = null;
        }
        if (typeof snapshot.sequence === "number") last = Math.max(last ?? snapshot.sequence, snapshot.sequence);
      } else if (event.type === "cleared" || event.type === "closed") {
        generation = null;
        last = null;
      } else if (typeof event.sequence === "number") {
        last = Math.max(last ?? event.sequence, event.sequence);
      }
    };

    const request = (): Wire => {
      // Undefined drops the client's own cursor once it no longer holds, as after a clear.
      const cursor =
        generation !== null && last !== null
          ? { sessionGeneration: generation, afterSequence: last }
          : { sessionGeneration: undefined, afterSequence: undefined };
      const next = { ...payload, ...viewer?.terminal.grid, ...cursor, ...(attaching && replied ? { resume: true } : {}) };
      return attaching ? this.launch(next, vmId) : next;
    };

    const end = () => {
      if (closed) return;
      closed = true;
      placement?.settle?.(false);
      viewer?.release();
      initialized();
      this.hub.off("awake", onAwake);
      this.hub.off("offline", onOffline);
      client.cancels.delete(id);
      if (shell && this.shells.delete(key(payload))) this.closeShell(vmId, payload);
    };

    const attach = async () => {
      const main = this.hub.fleet.backend(vmId);
      if (closed || !main || upstream?.main === main) return;
      if (!client.open()) return cancel();
      upstream?.stop?.();
      const stream: typeof upstream = { main };
      upstream = stream;
      try {
        const backend = viewer ? await viewer.socket(main) : main;
        if (closed || upstream !== stream || this.hub.fleet.backend(vmId) !== main) return;
        if (!client.open()) return cancel();
        stream.stop = backend.request(call.tag, request(), (frame) => {
          if (closed || upstream !== stream) return;
          if (frame._tag === "Chunk") {
            initialized();
            passed?.();
            const events = (frame.values ?? []) as Wire[];
            for (const event of events) track(event);
            replied = true;
            const closing = events.some((event) => event.type === "closed");
            if (!closing && events.length) placement?.settle?.(true);
            // Output is most of a terminal stream and holds no paths to translate.
            const values = events.map((event) => (event.type === "output" || event.type === "activity" ? event : this.hub.out(event, vmId)));
            client.send({ _tag: "Chunk", requestId: call.id, values });
            if (closing) {
              this.forget(vmId, payload);
              cancel();
              client.send({ _tag: "Exit", requestId: call.id, exit: { _tag: "Success" } });
            }
            return;
          }
          if (frame._tag !== "Exit") return;
          if (!backend.open) {
            upstream = undefined;
            initialized();
            // A viewer socket can drop while the VM's main socket stays connected.
            if (viewer && this.hub.fleet.backend(vmId) === main && main.open) void attach();
            return;
          }
          end();
          client.send({ ...(this.hub.out(frame, vmId) as Wire), requestId: call.id });
        });
      } catch (error) {
        if (closed || upstream !== stream) return;
        upstream = undefined;
        initialized();
        if (this.hub.fleet.backend(vmId) !== main || !main.open) return;
        end();
        client.send({ ...failureFrame(error), requestId: call.id });
      }
    };
    const onAwake = (awoken: string) => {
      if (awoken === vmId) void attach();
    };

    const cancel = () => {
      upstream?.stop?.();
      end();
    };
    const onOffline = (offline: string) => {
      if (offline !== vmId || closed) return;
      const vm = this.hub.store.vm(vmId);
      if (vm && vm.distrustedAt !== null) {
        cancel();
        client.send({ ...failureFrame(new NotTrusted(vm.name)), requestId: call.id });
        return;
      }
      if (vm && vm.state !== "gone") {
        upstream?.stop?.();
        upstream = undefined;
        initialized();
        return;
      }
      cancel();
      client.send({ _tag: "Exit", requestId: call.id, exit: { _tag: "Success" } });
    };

    this.hub.on("awake", onAwake);
    this.hub.on("offline", onOffline);
    client.cancels.set(id, cancel);
    const vm = this.hub.store.vm(vmId);
    if (!vm || vm.state === "gone" || vm.distrustedAt !== null) return onOffline(vmId);
    if (this.hub.fleet.backend(vmId)) return attach();
    // Re-attaching and observing wait for the VM. A first attach means someone opened the terminal, so it wakes the VM.
    if (!firstAttach) return;
    try {
      await this.hub.fleet.ensure(vmId);
    } catch (error) {
      if (closed) return;
      end();
      throw error;
    }
    return attach();
  }

  /**
   * `subscribeTerminalMetadata`: the terminals of every awake VM, as one stream. A VM's sleep or a new T3 on it sends a
   * whole new list under a new `managerId`, which tells T3 clients the terminals missing from it may come back, so
   * they keep the tabs.
   */
  private metadata(call: TerminalCall) {
    const send = (event: Wire) => call.client.send({ _tag: "Chunk", requestId: call.id, values: [event] });
    this.watchers.add(send);
    call.client.cancels.set(String(call.id), () => this.watchers.delete(send));
    send(this.snapshot());
  }

  private snapshot(): Wire {
    const managers = [...this.vms].flatMap(([vmId, vm]) => (vm.managerId === null ? [] : [`${vmId}:${vm.managerId}`]));
    const terminals = [...this.vms.values()].flatMap((vm) => [...vm.terminals.values()]);
    return { type: "snapshot", terminals, managerId: `vmbridge/${managers.sort().join(",")}` };
  }

  private broadcast(event: Wire) {
    for (const send of this.watchers) send(event);
  }

  /** Follows a VM's terminal metadata while it is connected. */
  private watch(vmId: string) {
    this.unwatch(vmId);
    const backend = this.hub.fleet.backend(vmId);
    if (!backend) return;
    const vm: VmTerminals = { managerId: null, terminals: new Map(), stop: () => {} };
    this.vms.set(vmId, vm);
    try {
      vm.stop = backend.request("subscribeTerminalMetadata", {}, (frame) => {
        if (this.vms.get(vmId) !== vm) return;
        if (frame._tag === "Chunk") for (const event of (frame.values ?? []) as Wire[]) this.receive(vmId, vm, event);
        // The VM disconnected, or its T3 ended the stream. The next connection follows it again.
        else if (frame._tag === "Exit") this.unwatch(vmId);
      });
    } catch {
      this.vms.delete(vmId);
    }
  }

  private unwatch(vmId: string) {
    const vm = this.vms.get(vmId);
    if (!vm) return;
    this.vms.delete(vmId);
    vm.stop();
    vm.release?.();
    if (vm.managerId !== null) {
      this.sleeping.set(
        vmId,
        [...vm.terminals.values()].map(({ threadId, terminalId }) => ({ threadId, terminalId })),
      );
      this.broadcast(this.snapshot());
    }
  }

  /**
   * Ends a shell once its `vb shell` is gone, as after a dropped connection. What runs in it would hold the VM awake with
   * nobody to see it. One on a VM that is not connected is closed when the VM lists it again (see `receive`).
   */
  private closeShell(vmId: string, { threadId, terminalId }: Wire) {
    this.hub.fleet.backend(vmId)?.request("terminal.close", { threadId, terminalId, deleteHistory: true }, (frame) => {
      if (frame._tag === "Exit" && (frame.exit as Wire)._tag === "Success") this.forget(vmId, { threadId, terminalId });
    });
  }

  /** A VM can confirm an existing reservation, but cannot claim another VM's terminal. */
  private receive(vmId: string, vm: VmTerminals, event: Wire) {
    let changed = false;
    const owned = (terminal: Wire) => {
      const draft = this.drafts.get(key(terminal));
      if (!draft) return this.hub.store.threadVm(String(terminal.threadId)) === vmId;
      if (draft.vmId !== vmId) return false;
      if (!draft.confirmed || (vm.managerId && draft.managerId !== vm.managerId)) {
        draft.confirmed = true;
        draft.managerId = vm.managerId || undefined;
        changed = true;
      }
      return true;
    };
    if (event.type === "snapshot") {
      this.sleeping.delete(vmId);
      vm.managerId = str(event.managerId) ?? "";
      const listed = ((event.terminals ?? []) as Wire[]).filter(owned).map((terminal) => this.hub.out(terminal, vmId) as Wire);
      vm.terminals = new Map(listed.map((terminal) => [key(terminal), terminal]));
      // A missing session on the same manager was removed during a gap. A new manager can still resume it.
      for (const [id, draft] of this.drafts) {
        if (draft.vmId === vmId && draft.managerId === vm.managerId && !draft.pending && !vm.terminals.has(id)) {
          this.drafts.delete(id);
          changed = true;
        }
      }
      if (changed) this.saveDrafts();
      this.broadcast(this.snapshot());
      for (const terminal of (event.terminals ?? []) as Wire[]) if (isShell(terminal) && !this.shells.has(key(terminal))) this.closeShell(vmId, terminal);
    } else if (event.type === "upsert" && event.terminal && owned(event.terminal as Wire)) {
      const terminal = this.hub.out(event.terminal, vmId) as Wire;
      vm.terminals.set(key(terminal), terminal);
      if (changed) this.saveDrafts();
      this.broadcast({ type: "upsert", terminal });
    } else if (event.type === "remove") {
      const id = key(event);
      const draft = this.drafts.get(id);
      // After a restart the host may remove a saved terminal before listing it again.
      const saved = draft?.vmId === vmId && draft.confirmed;
      if (saved) this.forget(vmId, event);
      if (vm.terminals.delete(id) || saved) {
        this.broadcast({ type: "remove", threadId: event.threadId, terminalId: event.terminalId });
      }
    }
    this.hold(vmId, vm);
  }

  /**
   * Holds the VM awake while a command runs in one of its terminals, such as a build or a dev server, as an agent's
   * work does: the idle sweep skips a leased VM, so this pushes back the provider's own auto-stop timer instead. Once
   * none runs, the VM is idle from then. The terminals of agents that `vb` started do not count, as an agent stays open
   * between turns: the idle sweep asks the VM whether they work (see `programsBusy`).
   */
  private hold(vmId: string, vm: VmTerminals) {
    const busy = [...vm.terminals.values()].some(
      (terminal) => terminal.status === "running" && terminal.hasRunningSubprocess === true && !agentIn(terminal),
    );
    if (busy === Boolean(vm.release)) return;
    if (busy) {
      const release = this.hub.fleet.lease(vmId);
      const keepAlive = () => void this.hub.fleet.keepAlive(vmId).catch(() => {});
      const timer = setInterval(keepAlive, keepAliveMs);
      keepAlive();
      vm.release = () => {
        clearInterval(timer);
        release();
      };
      return;
    }
    vm.release?.();
    vm.release = undefined;
    this.hub.fleet.touch(vmId);
  }
}
