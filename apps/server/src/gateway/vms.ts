// `vb ls`, `new`, `wake`, `sleep` and `rm`: what the dashboard does with VMs, for paired devices.
import type { DeviceVm, Overview, VmActionEvent } from "@vmbridge/contracts";
import { BadRequest, body, vmChoice } from "../admin.ts";
import { mayBeAwake, message, type Fleet } from "../fleet.ts";
import { providers } from "../providers/index.ts";
import type { Store, VmRow } from "../store.ts";
import { describeOpenCodeSessions, type OpenCodeSessions } from "../vm/opencode-sessions.ts";
import type { Commands } from "./exec.ts";
import type { Hub } from "./hub.ts";
import { jsonLines } from "./json-lines.ts";
import { hasLiveWork, str, threadActivity, threadsOf, type Shell } from "./types.ts";

const vmsPath = "/api/vmbridge/vms";
const vmPath = /^\/api\/vmbridge\/vms\/([^/]+)(?:\/(wake|sleep))?$/;

class NoSuchVm extends Error {}

/** The VM with this ID, or else this name. Names can repeat, as those of AWS instances do. */
export function findVm(store: Store, reference: string): VmRow {
  const vms = store.vms().filter((vm) => vm.state !== "gone");
  const byId = vms.find((vm) => vm.id === reference);
  if (byId) return byId;
  const [vm, ...others] = vms.filter((entry) => entry.name === reference);
  if (!vm) throw new NoSuchVm(`There is no VM ${reference}. \`vb ls\` lists them.`);
  if (others.length) throw new Error(`${others.length + 1} VMs are named ${reference}. Use the ID of one: ${[vm, ...others].map(({ id }) => id).join(", ")}.`);
  return vm;
}

interface Deps {
  store: Store;
  hub: Hub;
  openCodeSessions: OpenCodeSessions;
  commands: Commands;
  overview: () => Overview;
}

/** Titles of what runs on a VM, which a sleep or delete would cut off. */
async function runningOn({ store, hub, openCodeSessions, commands }: Deps, vm: VmRow): Promise<string[]> {
  const { fleet } = hub;
  if (!mayBeAwake(vm) && !fleet.machineReady(vm.id)) return [];
  const backend = fleet.backend(vm.id);
  const [shell, openCodeBusy] = await Promise.all([
    backend?.json<Shell>("/api/orchestration/shell").catch(() => null),
    backend && fleet.openCodeBusy(vm.id),
  ]);
  // What the VM last reported stands in for one that does not answer now.
  const running = (shell ? threadsOf(shell) : hub.vmThreads(vm.id))
    // A thread that waits for a background task counts here too: the sleep would end that task.
    .filter((thread) => hasLiveWork({ threads: [thread] }) || threadActivity(thread).state === "waiting")
    .map((thread) => str(thread.title) ?? "Untitled");
  const openCode = describeOpenCodeSessions(openCodeSessions.get(vm.id), vm.id, store)
    .filter((session) => session.activity.state === "working")
    .map((session) => session.title);
  // Its sessions are read only every few seconds, so OpenCode itself says whether any agent runs now.
  if (openCodeBusy ?? openCode.length) running.push(...(openCode.length ? openCode : ["OpenCode"]));
  return [...running, ...commands.on(vm.id)];
}

/** Why a wake failed, as the dashboard shows it. */
export function wakeError(store: Store, vmId: string, error: unknown) {
  const vm = store.vm(vmId);
  return new Error((vm?.state === "error" && vm.error) || message(error));
}

/** Wakes a VM, passing on what the wake does. */
export async function wake(fleet: Fleet, store: Store, vmId: string, send: (event: { detail: string }) => void) {
  await fleet.ensureTelling(vmId, (detail) => send({ detail })).catch((error: unknown) => {
    throw wakeError(store, vmId, error);
  });
}

/** The answer to a request that was refused before anything started. */
export const refused = (error: unknown) =>
  Response.json({ error: message(error) }, { status: error instanceof BadRequest ? 400 : error instanceof NoSuchVm ? 404 : 409 });

/**
 * `/api/vmbridge/vms`: GET lists the VMs, POST makes one. `/api/vmbridge/vms/<name or ID>`: GET shows it with what runs
 * on it, DELETE deletes it, POST to `/wake` and `/sleep`. With `?force=1`, sleep and delete go ahead while something runs.
 * What takes a while answers in JSON lines (see `VmActionEvent`), once nothing speaks against starting it.
 */
export function vmRoutes(deps: Deps) {
  const { store, hub, overview } = deps;
  const { fleet } = hub;

  const listed = (): DeviceVm[] => {
    const { vms, projects } = overview();
    return vms.map((vm) => ({
      ...vm,
      projects: projects.filter(({ id }) => vm.projects.includes(id)).map(({ id, title, url }) => ({ id, title, url })),
    }));
  };
  const shown = (vmId: string) => {
    const vm = listed().find(({ id }) => id === vmId);
    if (!vm) throw new NoSuchVm("The VM was deleted meanwhile.");
    return vm;
  };

  async function route(request: Request): Promise<Response> {
    const { method } = request;
    const { pathname, searchParams } = new URL(request.url);
    if (pathname === vmsPath) {
      if (method === "GET") return Response.json({ vms: listed() });
      if (method !== "POST") return new Response("Method Not Allowed", { status: 405 });
      const choice = vmChoice(await body(request));
      return jsonLines<VmActionEvent>(request, async (send) => {
        send({ step: "Creating a VM" });
        const { id, name, provider } = await fleet.create(choice);
        send({ step: `Starting ${name} on ${providers[provider].label}` });
        await wake(fleet, store, id, send);
        send({ vm: shown(id) });
      });
    }

    const [, reference, action] = vmPath.exec(pathname) ?? [];
    if (!reference) return Response.json({ error: "Not found." }, { status: 404 });
    const vm = findVm(store, decodeURIComponent(reference));
    const { id, name } = vm;
    if (!action && method === "GET") return Response.json({ vm: shown(id), running: await runningOn(deps, vm) });
    if (action === "wake" && method === "POST") {
      fleet.checkWake(id);
      return jsonLines<VmActionEvent>(request, async (send) => {
        send({ step: `Waking ${name} on ${providers[vm.provider].label}` });
        await wake(fleet, store, id, send);
        send({ vm: shown(id) });
      });
    }
    const sleep = action === "sleep" && method === "POST";
    if (!sleep && (action || method !== "DELETE")) return new Response("Method Not Allowed", { status: 405 });
    if (sleep && !vm.sandboxId && vm.state !== "provisioning") throw new Error(`${name} was never created at ${providers[vm.provider].label}, so it cannot sleep.`);
    const running = searchParams.get("force") === "1" ? [] : await runningOn(deps, vm);
    if (running.length) return Response.json({ error: `${name} is still running something.`, running }, { status: 409 });
    return jsonLines<VmActionEvent>(request, async (send) => {
      if (sleep) {
        send({ step: `Putting ${name} to sleep` });
        await hub.sleepNow(id);
        send({ vm: shown(id) });
      } else {
        const last = shown(id);
        send({ step: `Deleting ${name}` });
        await hub.deleteVm(id);
        send({ vm: last });
      }
    });
  }

  return (request: Request) => route(request).catch(refused);
}
