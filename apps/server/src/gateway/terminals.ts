import type { Backend, Frame } from "../vm/backend.ts";
import type { Hub } from "./hub.ts";
import type { RpcClient } from "./rpc.ts";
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
  /** By `threadId` and `terminalId`, with client paths. Only terminals of threads on this VM. */
  terminals: Map<string, Wire>;
  stop: () => void;
  /** Set while a command runs in one of them. Releases the lease that keeps the VM awake. */
  release?: () => void;
}

const key = (terminal: Wire) => `${terminal.threadId}\u0000${terminal.terminalId}`;

/**
 * T3's terminals, for a fleet. A terminal runs on its thread's VM: requests go there by `threadId`, with client paths
 * made the VM's. Every terminal stream VM Bridge passes on stays open while the VM sleeps or reconnects, and attaches
 * again once it is back from where the client is, so the client keeps its output and gets only what it missed.
 *
 * Input is never held or sent again: a write to a VM that is not connected fails. Opening or closing a terminal wakes
 * its VM, as does attaching one the client did not have attached before. Re-attaching (`resume`) and observing do not.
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
  private readonly drafts = new Map<string, string>();
  private readonly vms = new Map<string, VmTerminals>();
  private readonly watchers = new Set<(event: Wire) => void>();
  private readonly touched = new Map<string, number>();

  constructor(private readonly hub: Hub) {
    hub.on("awake", (vmId) => this.watch(vmId));
    hub.on("offline", (vmId) => {
      this.unwatch(vmId);
      const vm = hub.store.vm(vmId);
      if (!vm || vm.state === "gone") {
        for (const [id, owner] of this.drafts) if (owner === vmId) this.drafts.delete(id);
      }
    });
    for (const vmId of hub.fleet.connected()) this.watch(vmId);
  }

  /** The VM a terminal is on: its thread's, or for a draft, the one its path points to. Throws when there is none. */
  private vmFor(payload: Wire): string {
    if (payload.terminalId === undefined) {
      // A close without an ID means every terminal in the thread.
      const hosts = new Set<string>();
      const owner = this.hub.store.threadVm(String(payload.threadId));
      if (owner) hosts.add(owner);
      for (const [id, vm] of this.drafts) if (id.startsWith(`${payload.threadId}\u0000`)) hosts.add(vm);
      if (hosts.size > 1) throw new Error("This thread has terminals on multiple VMs. Close them individually.");
      if (hosts.size === 1) return [...hosts][0]!;
    }
    const owner = this.owner(payload);
    if (owner) return owner;
    const vmId = this.hub.route({ cwd: payload.cwd, worktreePath: payload.worktreePath });
    this.drafts.set(key(payload), vmId);
    return vmId;
  }

  private owner(terminal: Wire) {
    return this.drafts.get(key(terminal)) ?? this.hub.store.threadVm(String(terminal.threadId));
  }

  private forget(terminal: Wire, vmId: string) {
    if (terminal.terminalId !== undefined) {
      if (this.drafts.get(key(terminal)) === vmId) this.drafts.delete(key(terminal));
      return;
    }
    for (const [id, owner] of this.drafts) if (owner === vmId && id.startsWith(`${terminal.threadId}\u0000`)) this.drafts.delete(id);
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
    const { client } = call;
    const id = String(call.id);
    const vmId = this.vmFor(call.payload);
    const release = this.hub.fleet.lease(vmId);
    let cancelled = false;
    client.cancels.set(id, () => {
      cancelled = true;
      release();
    });
    let backend: Backend;
    try {
      backend = await this.hub.fleet.ensure(vmId);
    } catch (error) {
      release();
      client.cancels.delete(id);
      if (cancelled) return;
      throw error;
    }
    if (cancelled || !client.open()) {
      release();
      client.cancels.delete(id);
      return;
    }
    const payload = call.tag === "terminal.open" ? this.launch(call.payload, vmId) : call.payload;
    this.send(call, vmId, backend, payload, release);
  }

  /**
   * `terminal.write`, `terminal.resize` and `terminal.clear`, only to a connected VM. Input for one that is not
   * connected fails rather than wait, and starts waking it when it sleeps.
   */
  private input(call: TerminalCall) {
    const vmId = this.vmFor(call.payload);
    const backend = this.hub.fleet.backend(vmId);
    if (!backend) {
      if (call.tag === "terminal.write") this.hub.prewake(vmId, "terminal input");
      throw new Error("This terminal's VM is not connected, so nothing was sent. Try again once the terminal is back.");
    }
    if (call.tag === "terminal.write") this.touch(vmId);
    // Each keystroke and resize is a request. Logged one by one, they would push every other request out of the log.
    if (call.tag !== "terminal.clear") call.forwarded = true;
    this.send(call, vmId, backend, call.payload);
  }

  /** Sends one request to the VM and passes T3's answer on. */
  private send(call: TerminalCall, vmId: string, backend: Backend, payload: Wire, release = () => {}) {
    const { client } = call;
    const id = String(call.id);
    let done = false;
    let stop: () => void;
    try {
      stop = backend.request(call.tag, payload, (frame) => {
        if (frame._tag !== "Exit") return;
        done = true;
        release();
        client.cancels.delete(id);
        // A void answer holds no paths; most are keystrokes.
        const result = frame.exit as Wire | undefined;
        if ((call.tag === "terminal.close" && result?._tag === "Success") || (call.tag === "terminal.open" && result?._tag === "Failure")) {
          this.forget(payload, vmId);
        }
        const answer = result?._tag === "Success" && result.value === null ? frame : (this.hub.out(frame, vmId) as Frame);
        client.send({ ...answer, requestId: call.id });
      });
    } catch (error) {
      release();
      client.cancels.delete(id);
      throw error;
    }
    if (!done) {
      client.cancels.set(id, () => {
        release();
        stop();
      });
    }
  }

  private touch(vmId: string) {
    const now = Date.now();
    if (now - (this.touched.get(vmId) ?? 0) < touchEveryMs) return;
    this.touched.set(vmId, now);
    this.hub.fleet.touch(vmId, now);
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
    const vmId = this.vmFor(payload);
    const attaching = call.tag === "terminal.attach";
    const firstAttach = attaching && payload.resume !== true;
    let release = firstAttach ? this.hub.fleet.lease(vmId) : undefined;
    const initialized = () => {
      release?.();
      release = undefined;
    };
    let closed = false;
    let upstream: { backend: Backend; stop: () => void } | undefined;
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
      } else if (event.type === "output" && typeof event.sequence === "number") {
        last = Math.max(last ?? event.sequence, event.sequence);
      }
    };

    const request = (): Wire => {
      // Undefined drops the client's own cursor once it no longer holds, as after a clear.
      const cursor =
        generation !== null && last !== null
          ? { sessionGeneration: generation, afterSequence: last }
          : { sessionGeneration: undefined, afterSequence: undefined };
      const next = { ...payload, ...cursor, ...(attaching && replied ? { resume: true } : {}) };
      return attaching ? this.launch(next, vmId) : next;
    };

    const end = () => {
      closed = true;
      initialized();
      this.hub.off("awake", onAwake);
      this.hub.off("offline", onOffline);
      client.cancels.delete(id);
    };

    const attach = () => {
      const backend = this.hub.fleet.backend(vmId);
      if (closed || (backend && upstream?.backend === backend)) return;
      if (!client.open()) return cancel();
      if (!backend) return initialized();
      upstream?.stop();
      try {
        const stop = backend.request(call.tag, request(), (frame) => {
          if (closed) return;
          if (frame._tag === "Chunk" || frame._tag === "Exit") initialized();
          if (frame._tag === "Chunk") {
            const events = (frame.values ?? []) as Wire[];
            for (const event of events) track(event);
            replied = true;
            // Output is most of a terminal stream and holds no paths to translate.
            const values = events.map((event) => (event.type === "output" || event.type === "activity" ? event : this.hub.out(event, vmId)));
            client.send({ _tag: "Chunk", requestId: call.id, values });
            return;
          }
          if (frame._tag !== "Exit") return;
          // The VM went to sleep or its socket dropped: attach again once it is back.
          if (!backend.open) {
            upstream = undefined;
            return;
          }
          end();
          client.send({ ...(this.hub.out(frame, vmId) as Wire), requestId: call.id });
        });
        upstream = { backend, stop };
      } catch {
        initialized();
        // It disconnected meanwhile. Its next connection attaches.
      }
    };
    const onAwake = (awoken: string) => awoken === vmId && attach();

    const cancel = () => {
      end();
      upstream?.stop();
    };
    const onOffline = (offline: string) => {
      if (offline !== vmId || closed) return;
      const vm = this.hub.store.vm(vmId);
      if (vm && vm.state !== "gone") return;
      cancel();
      client.send({ _tag: "Exit", requestId: call.id, exit: { _tag: "Success" } });
    };

    this.hub.on("awake", onAwake);
    this.hub.on("offline", onOffline);
    client.cancels.set(id, cancel);
    if (this.hub.fleet.backend(vmId)) return attach();
    onOffline(vmId);
    if (closed) return;
    // Re-attaching and observing wait for the VM. A first attach means someone opened the terminal, so it wakes the VM.
    if (!firstAttach) return;
    try {
      await this.hub.fleet.ensure(vmId);
    } catch (error) {
      if (closed) return;
      end();
      throw error;
    }
    attach();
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
    if (vm.managerId !== null) this.broadcast(this.snapshot());
  }

  /** One metadata event from a VM. A VM's terminals count only for its own threads; others are dropped. */
  private receive(vmId: string, vm: VmTerminals, event: Wire) {
    const owned = (terminal: Wire) => this.owner(terminal) === vmId;
    if (event.type === "snapshot") {
      vm.managerId = str(event.managerId) ?? "";
      const listed = ((event.terminals ?? []) as Wire[]).filter(owned).map((terminal) => this.hub.out(terminal, vmId) as Wire);
      vm.terminals = new Map(listed.map((terminal) => [key(terminal), terminal]));
      this.broadcast(this.snapshot());
    } else if (event.type === "upsert" && event.terminal && owned(event.terminal as Wire)) {
      const terminal = this.hub.out(event.terminal, vmId) as Wire;
      vm.terminals.set(key(terminal), terminal);
      this.broadcast({ type: "upsert", terminal });
    } else if (event.type === "remove" && vm.terminals.delete(key(event))) {
      this.forget(event, vmId);
      this.broadcast({ type: "remove", threadId: event.threadId, terminalId: event.terminalId });
    }
    this.hold(vmId, vm);
  }

  /**
   * Holds the VM awake while a command runs in one of its terminals, such as a build or a dev server, as an agent's
   * work does: the idle sweep skips a leased VM, so this pushes back the provider's own auto-stop timer instead. Once
   * none runs, the VM is idle from then.
   */
  private hold(vmId: string, vm: VmTerminals) {
    const busy = [...vm.terminals.values()].some((terminal) => terminal.status === "running" && terminal.hasRunningSubprocess === true);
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
