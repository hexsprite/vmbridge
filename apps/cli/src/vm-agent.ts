// What the agents have in common whose own app runs in a terminal on a VM: Claude Code and Pi.
import type { TerminalAgent } from "./launch.ts";
import type { TerminalApp } from "./terminal-app.ts";

const terminalClient = () => import("./vm-terminal.ts");

export const inTerminal = (app: TerminalApp): Pick<TerminalAgent, "label" | "prompt" | "check" | "run"> => ({
  label: app.label,
  prompt: "draft",
  check() {
    if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error(`${app.label} needs a terminal. Run this in one.`);
    // Loaded while the VM gets ready.
    void terminalClient();
  },
  async run({ ready, session, view }) {
    const { showVmTerminal } = await terminalClient();
    if (!ready.terminal) throw new Error(`This VM Bridge is too old for ${app.label} in a terminal. Update it with \`vb update\`.`);
    return showVmTerminal({
      url: new URL(ready.path, session.url),
      token: session.token,
      terminal: ready.terminal,
      vm: ready.vm,
      app,
      ahead: { take: () => app.draftKeys(view.close()), cancelled: view.cancelled },
    });
  },
});
