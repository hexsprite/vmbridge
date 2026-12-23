// `vmbridge claude`'s side of a launch: Claude Code runs in a terminal of the VM's T3, which `vb` attaches to.
import { isCtrl, notTyped, portableClaudeSettings } from "@vmbridge/contracts";
import { claudeCommand, claudeMarker, prepareClaude } from "../vm/claude.ts";
import type { Hub } from "./hub.ts";
import type { LaunchAgent } from "./opencode-launch.ts";
import type { Wire } from "./types.ts";

const threadPrefix = "vmbridge-claude-";

/** Whether a terminal is one Claude Code was started in here, rather than one of T3's own. */
export const isClaudeTerminal = (terminal: Wire) => String(terminal.threadId).startsWith(threadPrefix);

/** Whether a write to Claude Code's terminal is nothing a person typed. It must not wake a VM or keep it awake. */
export const isClaudeReport = (write: Wire) => isClaudeTerminal(write) && typeof write.data === "string" && notTyped.test(write.data);

/** Whether a write to Claude Code's terminal is a key that quits it. That must not wake a VM either. */
export const quitsClaude = (write: Wire) => isClaudeTerminal(write) && ["c", "d"].some((letter) => isCtrl(String(write.data), letter));

export const claudeAgent = (hub: Hub): LaunchAgent => ({
  label: "Claude Code",
  // Its terminal is T3's, and `vb` attaches to it as soon as the launch is done.
  start: async (vmId) => (await hub.fleet.ensure(vmId)).prepareViewer(),
  async address({ projectId, vmId, name, directory, settings }) {
    const pid = await prepareClaude(await hub.fleet.machine(vmId), directory, portableClaudeSettings(settings));
    const { cwd } = hub.out({ cwd: directory }, vmId) as { cwd: string };
    return {
      path: "/ws",
      password: "",
      terminal: {
        threadId: `${threadPrefix}${projectId}-${name}`,
        terminalId: "claude",
        cwd,
        command: claudeCommand(directory),
        marker: claudeMarker,
        pid,
      },
    };
  },
});
