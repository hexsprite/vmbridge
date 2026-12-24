// `vmbridge ls`, `new`, `wake`, `sleep` and `rm`: the VMs, for people and scripts. Only what a command answers goes to
// stdout. Progress, questions and errors go to stderr.
import { createInterface } from "node:readline/promises";
import type { DeviceVm, VmActionEvent, VmState } from "@vmbridge/contracts";
import { jsonLines } from "./json-lines.ts";
import { ask, Refused } from "./opencode.ts";

const path = "/api/vmbridge/vms";
const pathOf = (vm: string) => `${path}/${encodeURIComponent(vm)}`;

/** As the dashboard calls them. */
const states: Record<VmState, string> = {
  provisioning: "creating",
  starting: "starting",
  ready: "online",
  busy: "working",
  sleeping: "asleep",
  error: "error",
  gone: "gone",
};

/** Names and titles can come from a VM, whose control characters would act on this terminal. */
const plain = (text: string) => text.replace(/\p{Cc}/gu, "");

const list = (items: string[]) => new Intl.ListFormat("en", { type: "conjunction" }).format(items.map(plain));

/** Rows as lines, each column as wide as its widest cell. */
export function table(rows: string[][]) {
  const cells = rows.map((row) => row.map(plain));
  const widths = cells[0]!.map((_, column) => Math.max(...cells.map((row) => Bun.stringWidth(row[column]!))));
  return cells.map((row) => row.map((cell, column) => cell + " ".repeat(widths[column]! - Bun.stringWidth(cell))).join("  ").trimEnd());
}

export function vmTable(vms: DeviceVm[]) {
  return table([
    ["NAME", "STATE", "PROVIDER", "SIZE", "REPOSITORIES", "ID"],
    ...vms.map((vm) => [vm.name, states[vm.state], vm.providerLabel, vm.sizeLabel, vm.projects.map(({ title }) => title).join(", ") || "-", vm.id]),
  ]);
}

/** One line on stderr that says what happens now, replaced as it goes on. Only in a terminal, so scripts get none. */
export function progress(out: NodeJS.WriteStream = process.stderr) {
  let shown = false;
  const show = (text: string) => {
    if (!out.isTTY || (!shown && !text)) return;
    out.write(`\r\x1b[2K${text.slice(0, (out.columns || 80) - 1)}`);
    shown = text !== "";
  };
  let step = "";
  return {
    step(text: string) {
      step = plain(text);
      show(step);
    },
    detail: (text: string) => show(`${step}: ${plain(text)}`),
    clear: () => show(""),
  };
}

export interface VmOptions {
  json?: boolean;
  /** Go ahead while something runs on the VM. */
  force?: boolean;
  yes?: boolean;
}

function print(vm: DeviceVm, text: string, { json }: VmOptions) {
  console.log(json ? JSON.stringify(vm, null, 2) : plain(text));
}

/** Has VM Bridge do something to a VM and waits until it is done. Answers the VM. */
async function act(method: "POST" | "DELETE", to: string, body?: object) {
  const { response } = await ask(to, { method, body: body && JSON.stringify(body) });
  const shown = progress();
  try {
    for await (const event of jsonLines<VmActionEvent>(response)) {
      if ("error" in event) throw new Error(event.error);
      if ("vm" in event) return event.vm;
      if ("step" in event) shown.step(event.step);
      else shown.detail(event.detail);
    }
  } finally {
    shown.clear();
  }
  throw new Error("VM Bridge stopped answering before it was done. `vb ls` shows how it went.");
}

function named(command: string, names: string[]) {
  const [name] = names;
  if (!name || names.length > 1) throw new Error(`Usage: vb ${command} <VM name or ID>`);
  return name;
}

const stillRunning = (running: string[], vm: string, action: string) =>
  new Error(`${list(running.map((title) => `"${title}"`))} ${running.length > 1 ? "are" : "is"} still running on ${plain(vm)}. Add --force to ${action} anyway.`);

export async function listVms({ json }: VmOptions) {
  const { response } = await ask(path, { method: "GET" });
  const { vms } = (await response.json()) as { vms: DeviceVm[] };
  if (json) return console.log(JSON.stringify(vms, null, 2));
  console.log(vms.length ? vmTable(vms).join("\n") : "No VMs yet. Make one with `vb new`.");
}

export async function newVm(choice: { provider?: string; size?: string }, options: VmOptions) {
  const vm = await act("POST", path, choice);
  print(vm, `${vm.name} is online on ${vm.providerLabel}.`, options);
}

/** Wakes the one VM a command names. */
export const wakeNamed = (command: string, names: string[]) => act("POST", `${pathOf(named(command, names))}/wake`);

export async function wakeVm(names: string[], options: VmOptions) {
  const vm = await wakeNamed("wake", names);
  print(vm, `${vm.name} is online.`, options);
}

export async function sleepVm(names: string[], options: VmOptions) {
  const name = named("sleep", names);
  const vm = await act("POST", `${pathOf(name)}/sleep${options.force ? "?force=1" : ""}`).catch((error: unknown) => {
    throw error instanceof Refused && error.running.length ? stillRunning(error.running, name, "put it to sleep") : error;
  });
  print(vm, `${vm.name} is asleep.`, options);
}

export async function removeVm(names: string[], options: VmOptions) {
  const name = named("rm", names);
  const sure = options.yes || options.force;
  if (!sure && !process.stdin.isTTY) throw new Error(`Add --yes to delete ${plain(name)} without being asked.`);
  const { response } = await ask(pathOf(name), { method: "GET" });
  const { vm, running } = (await response.json()) as { vm: DeviceVm; running: string[] };
  if (running.length && !options.force) throw stillRunning(running, vm.name, "delete it");
  if (!sure && !(await confirmed(vm))) throw new Error(`${plain(vm.name)} was not deleted.`);
  await act("DELETE", `${pathOf(vm.id)}${options.force ? "?force=1" : ""}`);
  print(vm, vm.existingMachine ? `Released ${vm.name}.` : `Deleted ${vm.name}.`, options);
}

/** Asks in the dashboard's words. */
async function confirmed(vm: DeviceVm) {
  const what = vm.existingMachine
    ? "VM Bridge stops the instance and frees it for another VM. Its disk is kept, but its T3 threads are cleared when a VM uses it again."
    : `${vm.projects.length ? `It holds ${list(vm.projects.map(({ title }) => title))}. ` : ""}Its disk and any work that is not pushed are lost.`;
  const question = createInterface({ input: process.stdin, output: process.stderr });
  // Ctrl+C and Ctrl+D close it without an answer, and without ending the line.
  const closed = new Promise<null>((resolve) => question.once("close", () => resolve(null)));
  const answer = await Promise.race([question.question(`${vm.existingMachine ? "Release" : "Delete"} ${plain(vm.name)}? ${what} [y/N] `), closed]);
  if (answer === null) process.stderr.write("\n");
  question.close();
  return /^y(es)?$/i.test(answer?.trim() ?? "");
}
