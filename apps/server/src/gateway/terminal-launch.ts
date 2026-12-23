// The launch of agents whose own app runs in a terminal of the VM's T3, such as `vmbridge claude`. `vb` attaches to it.
import { isCtrl, notTyped, type LaunchKind } from "@vmbridge/contracts";
import { commandOf, installProgram, markerOf, prepareProgram, terminalPrograms, type TerminalProgram } from "../vm/terminal-programs.ts";
import type { Hub } from "./hub.ts";
import type { LaunchAgent } from "./opencode-launch.ts";
import type { Wire } from "./types.ts";

const threadPrefix = ({ kind }: TerminalProgram) => `vmbridge-${kind}-`;

/** The agent a terminal was started for here, or undefined when it is one of T3's own. */
export const agentIn = (terminal: Wire) => terminalPrograms.find((program) => String(terminal.threadId).startsWith(threadPrefix(program)));

/** Whether a write to an agent's terminal is nothing a person typed. It must not wake a VM or keep it awake. */
export const isAgentReport = (write: Wire) => typeof write.data === "string" && notTyped.test(write.data) && agentIn(write) !== undefined;

/** Whether a write to an agent's terminal is a key that quits it. That must not wake a VM either. */
export const quitsAgent = (write: Wire) => agentIn(write) !== undefined && ["c", "d"].some((letter) => isCtrl(String(write.data), letter));

const launchAgent = (hub: Hub, program: TerminalProgram): LaunchAgent => ({
  label: program.label,
  // Its terminal is T3's, and `vb` attaches to it as soon as the launch is done.
  async start(vmId, detail) {
    await Promise.all([
      hub.fleet.ensure(vmId).then((backend) => backend.prepareViewer()),
      // T3 takes seconds to start on a new VM or one that was stopped.
      hub.fleet.machine(vmId).then((box) => installProgram(box, program, detail)),
    ]);
  },
  async address({ projectId, vmId, name, directory, settings }) {
    const pid = await prepareProgram(await hub.fleet.machine(vmId), program, directory, settings);
    const { cwd } = hub.out({ cwd: directory }, vmId) as { cwd: string };
    return {
      path: "/ws",
      password: "",
      terminal: { threadId: `${threadPrefix(program)}${projectId}-${name}`, terminalId: program.kind, cwd, command: commandOf(program, directory), marker: markerOf(program), pid },
    };
  },
});

export const terminalAgents = (hub: Hub): Partial<Record<LaunchKind, LaunchAgent>> =>
  Object.fromEntries(terminalPrograms.map((program) => [program.kind, launchAgent(hub, program)]));
