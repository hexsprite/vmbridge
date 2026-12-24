// `vb port`: finds the server a port on a VM belongs to. The connections then come through T3's tunnel (see
// `T3Gateway.previewTunnel`), which names the VM this answers.
import type { VmPort } from "@vmbridge/contracts";
import { message } from "../fleet.ts";
import type { Hub } from "./hub.ts";
import type { LocalServers } from "./local-servers.ts";
import { findVm } from "./vms.ts";

async function find({ fleet, store }: Hub, servers: LocalServers, port: number, reference: string | null): Promise<VmPort> {
  const named = (vmId: string) => store.vm(vmId)?.name ?? vmId;
  if (reference) {
    const { id, name } = findVm(store, reference);
    if (!fleet.backend(id)) throw new Error(`${name} is not awake. Wake it with \`vb wake ${name}\`.`);
    if (!(await servers.listening(port, [id])).length) throw new Error(`Nothing listens on port ${port} on ${name}.`);
    return { vmId: id, name, port };
  }
  const found = await servers.listening(port);
  if (found.length > 1) {
    const names = found.map(({ vmId }) => named(vmId));
    throw new Error(`${found.length} VMs have a server on port ${port}: ${names.join(", ")}. Add the name of one: vb port ${port} ${names[0]}`);
  }
  // Or the port T3 shows for a server whose own port another VM's server has too.
  const target = found[0] ?? (await servers.target(port));
  if (!target) throw new Error(`No awake VM has a server on port ${port}. \`vb ls\` shows which VMs are awake.`);
  return { vmId: target.vmId, name: named(target.vmId), port: target.vmPort };
}

/** `GET /api/vmbridge/ports/<port>`, with `?vm=<name or ID>` for that VM only. */
export async function portRequest(hub: Hub, servers: LocalServers, url: URL) {
  const port = Number(url.pathname.split("/").at(-1));
  try {
    return Response.json(await find(hub, servers, port, url.searchParams.get("vm")));
  } catch (error) {
    return Response.json({ error: message(error) }, { status: 404 });
  }
}
